import { ctx } from '../../crypto/kdf'
import { KEM_CIPHERTEXT_BYTES, KEM_PUBLIC_KEY_BYTES } from '../../crypto/kem'
import { PairingError } from './pairingError'
import { type FrameChannel, MAX_FRAME } from './peerStore'

/**
 * cursus-pair/2 (docs/pairing-protocol.md): between two devices of this version, the pairing adds a `pqbox-max` KEM
 * exchange (ML-KEM-1024 + ECDH P-384) inside the DTLS channel, binds it and both hellos into the code proofs, and
 * encrypts everything after the proofs with AES-256-GCM under keys derived from the KEM secret, the code and the
 * transcript, one per direction, with counter nonces.
 */

export const PROTOCOL_V2 = 'cursus-pair/2'

const enc = new TextEncoder()
const dec = new TextDecoder()

/** Handshake messages: binary, `'C' 'P' | type | body`. */
const MAGIC = [0x43, 0x50] as const
const HELLO = 1
const KEY = 2
const CIPHERTEXT = 3
const FAIL = 4
const PROOF = 5
/** The highest version this build speaks, carried by its hello. */
const VERSION = 2
/** FAIL reason: the KEM could not run on the sender. */
const FAIL_KEM_UNAVAILABLE = 1
const PROOF_BYTES = 32
/** Largest hello accepted: this build's 4 bytes, and room for a later build's extensions. */
export const MAX_HELLO_BYTES = 64
/** Largest handshake message (a KEM key or ciphertext): nothing larger is read before the other device's proof. */
export const MAX_HANDSHAKE_MESSAGE = 3 + Math.max(KEM_PUBLIC_KEY_BYTES, KEM_CIPHERTEXT_BYTES)

/** This build's hello: 4 bytes, so main's peerStore would drop it even if it were listening (frames under 6 bytes). */
export const HELLO_V2: Uint8Array<ArrayBuffer> = Uint8Array.of(MAGIC[0], MAGIC[1], HELLO, VERSION)

export type HandshakeMessage =
  | { type: 'hello'; version: number }
  | { type: 'key'; publicKey: Uint8Array }
  | { type: 'ciphertext'; ciphertext: Uint8Array }
  | { type: 'fail'; reason: number }
  | { type: 'proof'; proof: Uint8Array }

function message(type: number, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(3 + body.length)
  out.set([MAGIC[0], MAGIC[1], type])
  out.set(body, 3)
  return out
}

export const keyMessage = (publicKey: Uint8Array) => message(KEY, publicKey)
export const ciphertextMessage = (ciphertext: Uint8Array) => message(CIPHERTEXT, ciphertext)
export const failMessage = () => message(FAIL, Uint8Array.of(FAIL_KEM_UNAVAILABLE))
export const proofMessage = (proof: Uint8Array) => message(PROOF, proof)

/**
 * Reads a handshake message, strictly: exact sizes, nothing else. A hello may carry a higher version and bytes after
 * it (a later build's extensions, `MAX_HELLO_BYTES` in all): this build answers as version 2, and the raw hello goes
 * into the transcript.
 */
export function parseHandshake(data: string | Uint8Array): HandshakeMessage | null {
  if (typeof data === 'string' || data.length < 3 || data[0] !== MAGIC[0] || data[1] !== MAGIC[1]) return null
  const body = data.subarray(3)
  switch (data[2]) {
    case HELLO:
      return body.length >= 1 && data.length <= MAX_HELLO_BYTES && (body[0] ?? 0) >= VERSION
        ? { type: 'hello', version: body[0] ?? 0 }
        : null
    case KEY:
      return body.length === KEM_PUBLIC_KEY_BYTES ? { type: 'key', publicKey: body.slice() } : null
    case CIPHERTEXT:
      return body.length === KEM_CIPHERTEXT_BYTES ? { type: 'ciphertext', ciphertext: body.slice() } : null
    case FAIL:
      return body.length === 1 ? { type: 'fail', reason: body[0] ?? 0 } : null
    case PROOF:
      return body.length === PROOF_BYTES ? { type: 'proof', proof: body.slice() } : null
    default:
      return null
  }
}

/** Everything both devices must agree on, in pqbox's context encoding (length-prefixed fields). */
export function transcript(t: {
  offerFingerprint: Uint8Array
  answerFingerprint: Uint8Array
  hostHello: Uint8Array
  guestHello: Uint8Array
  publicKey: Uint8Array
  ciphertext: Uint8Array
}): Uint8Array<ArrayBuffer> {
  return ctx(
    'cursus-pair/2/transcript',
    t.offerFingerprint,
    t.answerFingerprint,
    t.hostHello,
    t.guestHello,
    t.publicKey,
    t.ciphertext,
  )
}

export type Role = 'host' | 'guest'
type Direction = 'host->guest' | 'guest->host'

export interface SessionKeys {
  /** HMAC-SHA-256 key of the proofs. */
  confirm: CryptoKey
  /** AES-256-GCM key of what this device sends. */
  send: CryptoKey
  /** AES-256-GCM key of what this device receives. */
  receive: CryptoKey
  /** SHA-256 of the transcript. */
  transcriptHash: Uint8Array<ArrayBuffer>
}

/**
 * HKDF-SHA-256 (WebCrypto) with IKM = KEM shared secret | normalised code, salt = SHA-256(transcript), one `info`
 * per key. Every derived key is a non-extractable `CryptoKey`. The shared secret and the IKM are erased here.
 */
export async function deriveSession(
  sharedSecret: Uint8Array,
  normalisedCode: string,
  role: Role,
  transcriptBytes: Uint8Array<ArrayBuffer>,
): Promise<SessionKeys> {
  const code = enc.encode(normalisedCode)
  const ikm = new Uint8Array(sharedSecret.length + code.length)
  ikm.set(sharedSecret)
  ikm.set(code, sharedSecret.length)
  sharedSecret.fill(0)
  code.fill(0)
  try {
    const salt = new Uint8Array(await crypto.subtle.digest('SHA-256', transcriptBytes))
    const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey'])
    const derive = (label: string, algorithm: HmacImportParams | AesKeyGenParams, usages: KeyUsage[]) =>
      crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt, info: ctx('cursus-pair/2/key', enc.encode(label)) },
        base,
        algorithm,
        false,
        usages,
      )
    const aes = { name: 'AES-GCM', length: 256 }
    const [confirm, hostToGuest, guestToHost] = await Promise.all([
      derive('confirm', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign', 'verify']),
      derive('host->guest', aes, role === 'host' ? ['encrypt'] : ['decrypt']),
      derive('guest->host', aes, role === 'host' ? ['decrypt'] : ['encrypt']),
    ])
    return {
      confirm,
      send: role === 'host' ? hostToGuest : guestToHost,
      receive: role === 'host' ? guestToHost : hostToGuest,
      transcriptHash: salt,
    }
  } finally {
    ikm.fill(0)
  }
}

const proofInput = (role: Role, transcriptHash: Uint8Array) =>
  ctx('cursus-pair/2/proof', enc.encode(role), transcriptHash)

/** HMAC-SHA-256(confirm key, ctx("cursus-pair/2/proof", role, SHA-256(transcript))). */
export async function proofV2(keys: SessionKeys, role: Role): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', keys.confirm, proofInput(role, keys.transcriptHash)))
}

/** Checks the other device's proof in constant time (WebCrypto's HMAC verify). */
export function checkProofV2(keys: SessionKeys, role: Role, proof: Uint8Array): Promise<boolean> {
  return crypto.subtle.verify('HMAC', keys.confirm, new Uint8Array(proof), proofInput(role, keys.transcriptHash))
}

/** Record types, the first byte of each record's plaintext. */
const BUNDLE_PART = 1
const BUNDLE_END = 2
const FRAME = 3
/** A record on the wire: AES-GCM of (type | payload), with its 16-byte tag. */
export const RECORD_OVERHEAD = 1 + 16
/** Largest payload of one record, so that every record on the wire fits in `MAX_FRAME`. */
export const MAX_RECORD_PAYLOAD = MAX_FRAME - RECORD_OVERHEAD
/** Records per direction before the session refuses to go on (far beyond any library). */
const MAX_RECORDS = 2 ** 32
/** Largest bundle a device accepts; also bounds what bundles nobody has asked for yet may hold, all together. */
export const MAX_BUNDLE = 16 * 1024 * 1024
/** Largest amount of frames held for a `peerStore` that is not listening yet. */
const MAX_EARLY_FRAMES = 64 * 1024 * 1024
/**
 * A bundle waits above this many bytes buffered (sealing or in the channel), and goes on once the channel reports
 * `SEND_LOW_WATER`, as `peerStore` does: browsers close a data channel whose send buffer overflows (16 MiB in
 * Chrome), and a bundle may be that large.
 */
export const SEND_HIGH_WATER = 1024 * 1024
const SEND_LOW_WATER = 256 * 1024

/** 96-bit nonce: 4 zero bytes | the record's 64-bit big-endian counter. Each key has its own counter. */
function nonce(counter: number): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(12)
  new DataView(iv.buffer).setBigUint64(4, BigInt(counter))
  return iv
}

const aad = (d: Direction) => ctx('cursus-pair/2/record', enc.encode(d))

/** What the secure session needs from the data channel. */
export interface SessionChannel {
  readonly bufferedAmount: number
  bufferedAmountLowThreshold: number
  send(data: Uint8Array<ArrayBuffer>): void
  addEventListener(type: 'bufferedamountlow' | 'close', listener: () => void): void
}

/** What the bundle is, as `pairing.ts` defines it. */
export interface Bundle {
  destinations: unknown[]
  secrets: Record<string, unknown>
}

export interface SecureSession {
  frames: FrameChannel
  sendBundle(b: Bundle): Promise<void>
  receiveBundle(): Promise<Bundle>
}

/**
 * Everything after the proofs. Records go out in the order they were handed over, each sealed under the next
 * counter; records come in strictly in order and each must open under the next expected counter, so an altered,
 * repeated, reordered or missing record fails to open. The first failure closes the channel for good (fail
 * closed): nothing after it is delivered, nor anything received before it and not yet handed over.
 *
 * The other device leaving is not a failure: what it sent before is still opened and delivered, in order (a host
 * may leave as soon as its bundle is handed to the channel); then the session ends, `closed`.
 */
export function secureSession(o: {
  channel: SessionChannel
  next(): Promise<string | Uint8Array>
  keys: SessionKeys
  role: Role
  close(): void
}): SecureSession {
  const { channel, keys } = o
  const sending: Direction = o.role === 'host' ? 'host->guest' : 'guest->host'
  const receiving: Direction = o.role === 'host' ? 'guest->host' : 'host->guest'
  let sent = 0
  let received = 0
  /** Set once the session has ended: failed, or closed with everything received delivered. */
  let dead: Error | null = null
  /** Set once nothing more can be sent (the channel closed, or the session ended). */
  let stopped: Error | null = null
  let chain: Promise<void> = Promise.resolve()
  /** Bytes handed over and not yet given to the channel (being sealed). */
  let queued = 0
  let threshold = SEND_LOW_WATER
  channel.bufferedAmountLowThreshold = threshold
  const frameListeners: ((f: Uint8Array) => void)[] = []
  const lowListeners: (() => void)[] = []
  /** Bundle senders waiting for the buffer to drain. */
  let drained: (() => void)[] = []
  const closeListeners: (() => void)[] = []
  let early: Uint8Array[] = []
  let earlyBytes = 0
  const bundles: { bundle: Bundle; size: number }[] = []
  /** Bytes of the bundles received and not yet asked for. */
  let heldBundleBytes = 0
  let bundleWaiter: { resolve(b: Bundle): void; reject(e: Error): void } | null = null
  let parts: Uint8Array[] = []
  let partBytes = 0

  const wakeSenders = (): void => {
    const waiting = drained
    drained = []
    for (const cb of waiting) cb()
    for (const cb of [...lowListeners]) cb()
  }
  const maybeLow = (): void => {
    if (channel.bufferedAmount + queued <= threshold) wakeSenders()
  }
  /** Nothing more is sent; what was received is still opened and delivered. */
  const stopSending = (err: Error): void => {
    stopped ??= err
    wakeSenders()
  }
  const end = (err: Error): void => {
    dead = err
    stopped ??= err
    bundleWaiter?.reject(err)
    bundleWaiter = null
    for (const cb of closeListeners) cb()
    wakeSenders()
  }
  /** An altered or unexpected record: nothing is delivered from now on, not even a bundle that arrived whole. */
  const fail = (err: Error): void => {
    if (dead) return
    early = []
    parts = []
    bundles.length = 0
    heldBundleBytes = 0
    o.close()
    end(err)
  }
  /** The channel closed and everything received before was delivered; an unfinished bundle is dropped. */
  const finish = (err: Error): void => {
    if (dead) return
    parts = []
    partBytes = 0
    end(err)
  }
  channel.addEventListener('close', () => stopSending(new PairingError('The other device left', 'closed')))
  channel.addEventListener('bufferedamountlow', maybeLow)

  function seal(type: number, payload: Uint8Array): Promise<void> {
    if (stopped) return Promise.reject(stopped)
    if (sent >= MAX_RECORDS) {
      fail(new PairingError('Too many messages for one session', 'protocol'))
      return Promise.reject(dead)
    }
    const counter = sent++
    const plain = new Uint8Array(1 + payload.length)
    plain[0] = type
    plain.set(payload, 1)
    const size = plain.length + 16
    queued += size
    // WebCrypto copies its input when called: sealing starts now, records still leave in order.
    const sealed = crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce(counter), additionalData: aad(sending) },
      keys.send,
      plain,
    )
    sealed.catch(() => undefined)
    const done = chain
      .then(async () => {
        const record = new Uint8Array(await sealed)
        if (stopped) throw stopped
        channel.send(record)
      })
      .finally(() => {
        queued -= size
        maybeLow()
      })
    // A record that cannot be sent: the channel is going (or gone). Stop sending, and close it so that what was
    // received still drains and the session ends.
    chain = done.catch((e: unknown) => {
      if (stopped) return
      stopSending(e instanceof PairingError ? e : new PairingError('Sending failed', 'closed', { cause: e }))
      o.close()
    })
    return done
  }

  function dispatch(plain: Uint8Array): void {
    const type = plain[0]
    const payload = plain.subarray(1)
    if (type === FRAME) {
      if (frameListeners.length > 0) for (const cb of frameListeners) cb(payload)
      else {
        earlyBytes += payload.length
        if (earlyBytes > MAX_EARLY_FRAMES) throw new PairingError('Too much data before anyone listened', 'protocol')
        early.push(payload)
      }
      return
    }
    if (type !== BUNDLE_PART && type !== BUNDLE_END) throw new PairingError('Unknown record', 'protocol')
    partBytes += payload.length
    if (partBytes + heldBundleBytes > MAX_BUNDLE) throw new PairingError('Bundle too large', 'protocol')
    parts.push(payload)
    if (type === BUNDLE_PART) return
    const whole = new Uint8Array(partBytes)
    let at = 0
    for (const p of parts) {
      whole.set(p, at)
      at += p.length
    }
    parts = []
    partBytes = 0
    let bundle: Bundle
    try {
      bundle = JSON.parse(dec.decode(whole)) as Bundle
    } catch (e) {
      throw new PairingError('Unreadable bundle', 'protocol', { cause: e })
    }
    if (bundleWaiter) {
      const w = bundleWaiter
      bundleWaiter = null
      w.resolve(bundle)
    } else {
      bundles.push({ bundle, size: whole.length })
      heldBundleBytes += whole.length
    }
  }

  void (async () => {
    try {
      for (;;) {
        let m: string | Uint8Array
        try {
          m = await o.next()
        } catch (e) {
          // The channel closed and every message received before was handled: the session ends here.
          finish(e instanceof Error ? e : new PairingError('The other device left', 'closed'))
          return
        }
        if (dead) return
        if (typeof m === 'string') throw new PairingError('Unencrypted text after the proofs', 'protocol')
        if (m.length < RECORD_OVERHEAD || m.length > MAX_FRAME) throw new PairingError('Malformed record', 'protocol')
        if (received >= MAX_RECORDS) throw new PairingError('Too many messages for one session', 'protocol')
        const counter = received++
        let plain: Uint8Array
        try {
          plain = new Uint8Array(
            await crypto.subtle.decrypt(
              { name: 'AES-GCM', iv: nonce(counter), additionalData: aad(receiving) },
              keys.receive,
              new Uint8Array(m),
            ),
          )
        } catch (e) {
          throw new PairingError('A message was altered, repeated, reordered or lost', 'protocol', { cause: e })
        }
        if (dead) return
        dispatch(plain)
      }
    } catch (e) {
      fail(e instanceof Error ? e : new PairingError(String(e), 'protocol'))
    }
  })()

  const frames: FrameChannel = {
    get bufferedAmount() {
      return channel.bufferedAmount + queued
    },
    get bufferedAmountLowThreshold() {
      return threshold
    },
    set bufferedAmountLowThreshold(v: number) {
      threshold = v
      channel.bufferedAmountLowThreshold = v
    },
    maxFrame: MAX_RECORD_PAYLOAD,
    send(frame) {
      if (frame.length > MAX_RECORD_PAYLOAD) throw new RangeError('Frame larger than the channel carries')
      seal(FRAME, frame).catch(() => undefined)
    },
    onFrame(cb) {
      frameListeners.push(cb)
      const held = early
      early = []
      earlyBytes = 0
      for (const f of held) cb(f)
    },
    onBufferedLow: (cb) => lowListeners.push(cb),
    onClose(cb) {
      closeListeners.push(cb)
      if (dead) queueMicrotask(cb)
    },
    close: () => o.close(),
  }

  return {
    frames,
    async sendBundle(b) {
      const bytes = enc.encode(JSON.stringify(b))
      const sends: Promise<void>[] = []
      for (let at = 0; at < bytes.length || at === 0; at += MAX_RECORD_PAYLOAD) {
        while (!stopped && frames.bufferedAmount > SEND_HIGH_WATER)
          await new Promise<void>((resolve) => drained.push(resolve))
        const last = at + MAX_RECORD_PAYLOAD >= bytes.length
        const sending = seal(last ? BUNDLE_END : BUNDLE_PART, bytes.subarray(at, at + MAX_RECORD_PAYLOAD))
        sending.catch(() => undefined)
        sends.push(sending)
        if (last) break
      }
      await Promise.all(sends)
    },
    receiveBundle() {
      const held = bundles.shift()
      if (held) {
        heldBundleBytes -= held.size
        return Promise.resolve(held.bundle)
      }
      if (dead) return Promise.reject(dead)
      return new Promise<Bundle>((resolve, reject) => {
        bundleWaiter = { resolve, reject }
      })
    },
  }
}
