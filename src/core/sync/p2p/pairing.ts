import { type Kem, KemError } from '../../crypto/kem'
import { PairingError } from './pairingError'
import {
  checkProofV2,
  ciphertextMessage,
  deriveSession,
  failMessage,
  type HandshakeMessage,
  HELLO_V2,
  keyMessage,
  MAX_HANDSHAKE_MESSAGE,
  PROTOCOL_V2,
  parseHandshake,
  proofMessage,
  proofV2,
  secureSession,
  transcript,
} from './pairingV2'
import { dataChannelFrames, type FrameChannel } from './peerStore'
import { decodeSignal, encodeSignal, minimiseSdp, rebuildSdp } from './signal'

export { PairingError } from './pairingError'

/**
 * Pairing a nearby device. The host shows a pairing code and an offer (text); the guest enters both and returns an
 * answer. Once the DTLS channel is open, each side proves it knows the code by an HMAC bound to both DTLS
 * fingerprints, so a swapped offer or answer (a man in the middle of the copy-paste) is refused. Only then do
 * destinations and secrets cross the channel.
 *
 * Two protocols (docs/pairing-protocol.md). Each device of this version first sends a 4-byte binary hello on the
 * channel, which earlier builds ignore; then the first message from the other side decides:
 * - a hello: the other device is of this version too, and they speak cursus-pair/2 (`pairingV2.ts`): a `pqbox-max`
 *   KEM exchange bound into the proofs, then everything AES-256-GCM-encrypted under keys a quantum computer cannot
 *   recover from a recording. Having seen a hello, a device never falls back: any failure stops the pairing.
 * - a proof (text): the other device runs an earlier build, and they speak cursus-pair/1, byte for byte as that
 *   build does. The link says so (`quantumResistant: false`).
 *
 * LAN only: no STUN or TURN server is configured, so the devices must reach each other directly
 * (Wi-Fi client isolation blocks it; iOS asks for the "Local Network" permission).
 */

/** Crockford base32: no I, L, O, U. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
/** 13 symbols of 5 bits = 65 bits, above the 60 bits a typed code needs. */
export const CODE_LENGTH = 13
export const CODE_BITS = CODE_LENGTH * 5
const GATHER_TIMEOUT_MS = 3000
/** Covers two KEM operations in workers that may have to start (each bounded by `connectKem`'s own timeout). */
const HANDSHAKE_TIMEOUT_MS = 60_000
/** How long a device waits for the bundle once it asks for it, so a device that stops sending never holds it. */
const BUNDLE_TIMEOUT_MS = 60_000
/**
 * The most the other device may send before the handshake is over (whether it was read at once or queued). Before
 * its proof is checked it is not trusted: this bounds what it can make this device hold. Generous, since a device
 * that has checked this one's proof may send its bundle (at most `MAX_BUNDLE` in `pairingV2.ts`) while this one is
 * still checking its proof. Until its proof has arrived, no message may be larger than a handshake message.
 */
const MAX_HANDSHAKE_INBOX = 32 * 1024 * 1024
const PROOF_TAG = 'cursus-pair/1'
/** How long a device that has to stop waits for its last message (a FAIL) to leave before closing. */
const FLUSH_MS = 1000

export function newPairingCode(
  random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
): string {
  const bytes = random(CODE_LENGTH)
  let s = ''
  for (const b of bytes) s += ALPHABET[b & 31]
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`
}

/** Canonical form of a typed code: case, dashes, spaces and look-alike letters forgiven. */
export function normalisePairingCode(text: string): string {
  const s = text.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  if (s.length !== CODE_LENGTH || [...s].some((c) => !ALPHABET.includes(c)))
    throw new PairingError('Pairing code must be 13 letters or digits', 'code-format')
  return s
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** cursus-pair/1 proof: HMAC-SHA256(code, tag | role | offer fingerprint | answer fingerprint). */
export async function pairingProof(
  code: string,
  role: 'host' | 'guest',
  offerFingerprint: Uint8Array,
  answerFingerprint: Uint8Array,
): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(normalisePairingCode(code)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const msg = enc.encode(`${PROOF_TAG}|${role}|${hex(offerFingerprint)}|${hex(answerFingerprint)}`)
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, msg)))
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}

/** What the host hands over: sync destinations and the secrets they need (tokens, keys). */
export interface PairingBundle {
  destinations: unknown[]
  secrets: Record<string, unknown>
}

export interface PeerLink {
  /** Binary frames for `peerStore`. */
  frames: FrameChannel
  /** `cursus-pair/2` between two devices of this version, `cursus-pair/1` with a device on an earlier build. */
  readonly protocol: 'cursus-pair/1' | 'cursus-pair/2'
  /**
   * Whether everything after the proofs is encrypted under keys from the post-quantum KEM, so that a recording of
   * the exchange cannot be decrypted later by a quantum computer. False with a device on an earlier build.
   */
  readonly quantumResistant: boolean
  /** Resolves once the bundle is handed to the channel. */
  sendBundle(b: PairingBundle): Promise<void>
  receiveBundle(): Promise<PairingBundle>
  close(): void
}

export interface RtcEnv {
  RTCPeerConnection: typeof RTCPeerConnection
  /** The KEM of cursus-pair/2; only used when the other device speaks it. */
  kem: Kem
  gatherTimeoutMs?: number
  /** How long the handshake may take once the channel is open (it covers starting the KEM worker). */
  handshakeTimeoutMs?: number
  /** How long `receiveBundle` waits for the bundle. */
  bundleTimeoutMs?: number
}

/** Waits for complete ICE gathering, or settles for what was gathered after the timeout. */
async function gathered(pc: RTCPeerConnection, timeoutMs: number): Promise<string> {
  if (pc.iceGatheringState !== 'complete')
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs)
      pc.addEventListener('icegatheringstatechange', () => {
        if (pc.iceGatheringState !== 'complete') return
        clearTimeout(timer)
        resolve()
      })
    })
  const sdp = pc.localDescription?.sdp
  if (!sdp) throw new PairingError('No local description', 'open')
  return sdp
}

type Message = string | Uint8Array

/** Size of a message in bytes: a text message counts in UTF-8, as it crossed the channel. */
function byteLength(m: Message): number {
  if (typeof m !== 'string') return m.length
  let n = 0
  for (let i = 0; i < m.length; i++) {
    const c = m.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < m.length) {
      n += 4
      i++
    } else n += 3
  }
  return n
}

function openLink(
  pc: RTCPeerConnection,
  dc: RTCDataChannel,
  code: string,
  role: 'host' | 'guest',
  offerFp: Uint8Array,
  answerFp: Uint8Array,
  env: RtcEnv,
): Promise<PeerLink> {
  const kem = env.kem
  dc.binaryType = 'arraybuffer'
  const inbox: Message[] = []
  let waiter: { resolve(m: Message): void; reject(e: Error): void } | null = null
  let gone: PairingError | null = null
  /** Binary messages belong to the handshake until the other device turns out to speak cursus-pair/1. */
  let binaryToInbox = true
  /** Until the link is handed over, what the other device sends is bounded (`MAX_HANDSHAKE_INBOX`). */
  let handshaking = true
  let handshakeBytes = 0
  /** Whether the other device's proof has arrived (after it, records may follow, larger than any handshake message). */
  let proofArrived = false
  const stop = (err: PairingError): void => {
    gone ??= err
    waiter?.reject(gone)
    waiter = null
  }
  dc.addEventListener('message', (e) => {
    let m: Message
    if (typeof e.data === 'string') m = e.data
    else if (e.data instanceof ArrayBuffer && binaryToInbox) m = new Uint8Array(e.data)
    else return
    if (gone) return
    if (handshaking) {
      const size = byteLength(m)
      handshakeBytes += size
      if (handshakeBytes > MAX_HANDSHAKE_INBOX || (!proofArrived && size > MAX_HANDSHAKE_MESSAGE)) {
        inbox.length = 0
        stop(new PairingError('The other device sent too much during pairing', 'protocol'))
        return
      }
      // A cursus-pair/1 proof is text; a cursus-pair/2 one, a PROOF message.
      if (typeof m === 'string' || parseHandshake(m)?.type === 'proof') proofArrived = true
    }
    if (waiter) {
      const w = waiter
      waiter = null
      w.resolve(m)
    } else inbox.push(m)
  })
  dc.addEventListener('close', () => stop(new PairingError('Channel closed during pairing', 'closed')))
  const next = (): Promise<Message> => {
    const m = inbox.shift()
    if (m !== undefined) return Promise.resolve(m)
    if (gone) return Promise.reject(gone)
    return new Promise((resolve, reject) => {
      waiter = { resolve, reject }
    })
  }
  const nextText = async (): Promise<string> => {
    const m = await next()
    if (typeof m !== 'string') throw new PairingError('Expected text', 'protocol')
    return m
  }
  const close = () => {
    dc.close()
    pc.close()
  }
  /** Closes once what was sent has left (or after `FLUSH_MS`), so the other device reads why. */
  const closeSoon = () => {
    const started = Date.now()
    const tick = () => {
      if (dc.bufferedAmount === 0 || Date.now() - started > FLUSH_MS) close()
      else setTimeout(tick, 20)
    }
    setTimeout(tick, 20)
  }
  const other = role === 'host' ? 'guest' : 'host'

  /**
   * cursus-pair/1, as earlier builds speak it; `first` is the other device's proof. An earlier build sends its proof
   * as soon as the channel opens, so this device checks it before sending its own: a device of this version never
   * sends a cursus-pair/1 proof to a device that has not proved the code first. Two devices of this version thus
   * cannot be led into cursus-pair/1 by someone who does not know the code (neither speaks first), and a forged
   * first message gets nothing back to guess the code from.
   */
  const classical = async (first: string): Promise<PeerLink> => {
    binaryToInbox = false
    const expected = await pairingProof(code, other, offerFp, answerFp)
    if (!sameText(first, expected)) {
      close()
      throw new PairingError('The other device does not know the pairing code', 'code-mismatch')
    }
    dc.send(await pairingProof(code, role, offerFp, answerFp))
    return {
      frames: dataChannelFrames(dc),
      protocol: 'cursus-pair/1',
      quantumResistant: false,
      sendBundle: async (b) => dc.send(JSON.stringify(b)),
      receiveBundle: async () => JSON.parse(await nextText()) as PairingBundle,
      close,
    }
  }

  const want = <K extends HandshakeMessage['type']>(m: Message, type: K): Extract<HandshakeMessage, { type: K }> => {
    const parsed = parseHandshake(m)
    if (parsed?.type === 'fail')
      throw new PairingError(
        'The other device could not start the quantum-resistant key exchange',
        'peer-kem-unavailable',
      )
    if (parsed?.type !== type) throw new PairingError(`Expected a ${type} message`, 'protocol')
    return parsed as Extract<HandshakeMessage, { type: K }>
  }
  const kemFailed = (e: unknown): PairingError => {
    if (e instanceof KemError && e.reason === 'invalid')
      return new PairingError('The other device sent an unusable key exchange message', 'protocol', { cause: e })
    try {
      dc.send(failMessage())
    } catch {
      // The channel is already gone; the other device sees it close.
    }
    return new PairingError('This device could not start the quantum-resistant key exchange', 'kem-unavailable', {
      cause: e,
    })
  }

  /** cursus-pair/2; `first` is the other device's hello. */
  const quantumResistant = async (first: Uint8Array): Promise<PeerLink> => {
    const hostHello = role === 'host' ? HELLO_V2 : first
    const guestHello = role === 'host' ? first : HELLO_V2
    let sharedSecret: Uint8Array
    let publicKey: Uint8Array
    let ciphertext: Uint8Array
    if (role === 'host') {
      const pair = await kem.keygen().catch((e: unknown) => {
        throw kemFailed(e)
      })
      try {
        publicKey = pair.publicKey
        dc.send(keyMessage(publicKey))
        ciphertext = want(await next(), 'ciphertext').ciphertext
        sharedSecret = await pair.decapsulate(ciphertext).catch((e: unknown) => {
          throw kemFailed(e)
        })
      } finally {
        pair.dispose()
      }
    } else {
      publicKey = want(await next(), 'key').publicKey
      const sealed = await kem.encapsulate(publicKey).catch((e: unknown) => {
        throw kemFailed(e)
      })
      ciphertext = sealed.ciphertext
      sharedSecret = sealed.sharedSecret
      try {
        dc.send(ciphertextMessage(ciphertext))
      } catch (e) {
        sharedSecret.fill(0)
        throw e
      }
    }
    const keys = await deriveSession(
      sharedSecret,
      normalisePairingCode(code),
      role,
      transcript({
        offerFingerprint: offerFp,
        answerFingerprint: answerFp,
        hostHello,
        guestHello,
        publicKey,
        ciphertext,
      }),
    )
    dc.send(proofMessage(await proofV2(keys, role)))
    const proof = want(await next(), 'proof').proof
    if (!(await checkProofV2(keys, other, proof)))
      throw new PairingError('The other device does not know the pairing code', 'code-mismatch')
    const session = secureSession({ channel: dc, next, keys, role, close })
    return {
      frames: session.frames,
      protocol: PROTOCOL_V2,
      quantumResistant: true,
      sendBundle: session.sendBundle,
      receiveBundle: session.receiveBundle,
      close,
    }
  }

  return new Promise<void>((resolve, reject) => {
    if (dc.readyState === 'open') return resolve()
    dc.addEventListener('open', () => resolve())
    dc.addEventListener('error', () => reject(new PairingError('Channel failed to open', 'open')))
  }).then(async () => {
    // A device of either version answers at once; one that goes silent mid-handshake must not hold the pairing.
    const timer = setTimeout(
      () => stop(new PairingError('The other device stopped answering during pairing', 'timeout')),
      env.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
    )
    try {
      dc.send(HELLO_V2)
      const first = await next()
      const link = await (async () => {
        if (typeof first === 'string') return classical(first)
        try {
          if (parseHandshake(first)?.type !== 'hello') throw new PairingError('Expected a hello', 'protocol')
          return await quantumResistant(first)
        } catch (e) {
          // Having seen a hello, never fall back: stop, after the other device had the chance to read a FAIL.
          if (e instanceof PairingError && e.code === 'kem-unavailable') closeSoon()
          else close()
          throw e
        }
      })()
      handshaking = false
      return withBundleTimeout(link, env.bundleTimeoutMs ?? BUNDLE_TIMEOUT_MS)
    } catch (e) {
      if (gone?.code === 'protocol' || gone?.code === 'timeout') close()
      // Every failure is a PairingError, so the screens can say why (a send on a channel that just closed throws).
      throw e instanceof PairingError ? e : new PairingError('Channel closed during pairing', 'closed', { cause: e })
    } finally {
      clearTimeout(timer)
    }
  })
}

/** `receiveBundle` gives up after `ms`, and closes the link: the other device stopped before its bundle was whole. */
function withBundleTimeout(link: PeerLink, ms: number): PeerLink {
  return {
    ...link,
    receiveBundle() {
      return new Promise<PairingBundle>((resolve, reject) => {
        const timer = setTimeout(() => {
          link.close()
          reject(new PairingError('The other device stopped before sending everything', 'timeout'))
        }, ms)
        link.receiveBundle().then(
          (b) => {
            clearTimeout(timer)
            resolve(b)
          },
          (e: unknown) => {
            clearTimeout(timer)
            reject(e)
          },
        )
      })
    },
  }
}

function newConnection(env: RtcEnv): { pc: RTCPeerConnection; dc: RTCDataChannel } {
  // No iceServers: LAN only by default.
  const pc = new env.RTCPeerConnection({ iceServers: [] })
  const dc = pc.createDataChannel('cursus', { negotiated: true, id: 0, ordered: true })
  return { pc, dc }
}

/** Host side: returns the offer text to show, and completes once the guest's answer is entered. */
export async function hostPairing(
  env: RtcEnv,
  code: string,
): Promise<{ offer: string; complete(answer: string): Promise<PeerLink> }> {
  normalisePairingCode(code)
  const { pc, dc } = newConnection(env)
  await pc.setLocalDescription(await pc.createOffer())
  const offer = minimiseSdp('offer', await gathered(pc, env.gatherTimeoutMs ?? GATHER_TIMEOUT_MS))
  return {
    offer: encodeSignal(offer),
    async complete(answerText) {
      const answer = decodeSignal(answerText)
      if (answer.type !== 'answer') throw new PairingError('Expected an answer')
      const link = openLink(pc, dc, code, 'host', offer.fingerprint, answer.fingerprint, env)
      await pc.setRemoteDescription(rebuildSdp(answer))
      return link
    },
  }
}

/** Guest side: takes the host's offer, returns the answer text and the link once open. */
export async function joinPairing(
  env: RtcEnv,
  code: string,
  offerText: string,
): Promise<{ answer: string; link: Promise<PeerLink> }> {
  normalisePairingCode(code)
  const offer = decodeSignal(offerText)
  if (offer.type !== 'offer') throw new PairingError('Expected an offer')
  const { pc, dc } = newConnection(env)
  await pc.setRemoteDescription(rebuildSdp(offer))
  await pc.setLocalDescription(await pc.createAnswer())
  const answer = minimiseSdp('answer', await gathered(pc, env.gatherTimeoutMs ?? GATHER_TIMEOUT_MS))
  const link = openLink(pc, dc, code, 'guest', offer.fingerprint, answer.fingerprint, env)
  return { answer: encodeSignal(answer), link }
}
