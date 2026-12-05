import { describe, expect, test } from 'bun:test'
import { FakeNetwork, type WireData } from '../../../../tests/support/fakeRtc'
import { pair, settle, tick } from '../../../../tests/support/pairing'
import type { Kem } from '../../crypto/kem'
import { pqKem } from '../../crypto/pqKem'
import { hostPairing, type PeerLink } from './pairing'
import { PairingError } from './pairingError'
import {
  deriveSession,
  HELLO_V2,
  MAX_HANDSHAKE_MESSAGE,
  MAX_HELLO_BYTES,
  parseHandshake,
  SEND_HIGH_WATER,
  type SessionChannel,
  secureSession,
} from './pairingV2'
import { MAX_FRAME } from './peerStore'

/**
 * The secure session's edges: the other device leaving right after sending, a large bundle on a channel with a
 * bounded send buffer, what is read before the proofs, and the timeouts.
 */

const codeOf = (e: unknown) => (e instanceof PairingError ? e.code : undefined)

/** Pairs two devices of this version; the host's records are held back for the test to deliver. */
async function pairHoldingRecords() {
  const network = new FakeNetwork()
  const held: Uint8Array[] = []
  network.tap = (m) => {
    if (m.from !== 'offerer' || typeof m.data === 'string' || parseHandshake(m.data) !== null) return [m.data]
    held.push(m.data)
    return []
  }
  const { hostLink, guestLink } = await pair({ network })
  const [host, guest] = (await Promise.all([hostLink, guestLink])) as [PeerLink, PeerLink]
  return { network, host, guest, held }
}

describe('the other device leaving right after sending', () => {
  for (const size of [100, 200 * 1024, 2 * 1024 * 1024]) {
    for (const asked of ['before', 'after'] as const) {
      test(`a ${size}-byte bundle, all its records then the close in one task, asked for ${asked}: delivered`, async () => {
        const { network, host, guest, held } = await pairHoldingRecords()
        const bundle = { destinations: [{ kind: 's3' }], secrets: { s: 'y'.repeat(size) } }
        const waiting = asked === 'before' ? guest.receiveBundle() : null
        await host.sendBundle(bundle)
        // Everything the host sent arrives, then the host leaves, all before the guest has opened a record.
        for (const r of held) network.deliver('answerer', r)
        network.hangUp('answerer')
        expect(await (waiting ?? guest.receiveBundle())).toEqual(bundle)
        // Then the session has ended: nothing more to receive.
        expect(codeOf(await guest.receiveBundle().catch((e: unknown) => e))).toBe('closed')
      })
    }
  }

  test('frames, all then the close in one task: every one delivered in order, then the close', async () => {
    const { network, host, guest, held } = await pairHoldingRecords()
    const events: string[] = []
    guest.frames.onFrame((f) => events.push(`frame ${f[0]}`))
    const closed = new Promise<void>((resolve) =>
      guest.frames.onClose(() => {
        events.push('close')
        resolve()
      }),
    )
    for (let i = 0; i < 50; i++) host.frames.send(Uint8Array.of(i, 9, 9, 9, 9, 9, 9))
    while (held.length < 50) await tick(1)
    for (const r of held) network.deliver('answerer', r)
    network.hangUp('answerer')
    await closed
    expect(events).toEqual([...Array.from({ length: 50 }, (_, i) => `frame ${i}`), 'close'])
  })

  test('an unfinished bundle when the other device leaves: refused as `closed`, never half delivered', async () => {
    const { network, host, guest, held } = await pairHoldingRecords()
    await host.sendBundle({ destinations: [], secrets: { s: 'z'.repeat(3 * MAX_FRAME) } })
    for (const r of held.slice(0, -1)) network.deliver('answerer', r)
    network.hangUp('answerer')
    expect(codeOf(await guest.receiveBundle().catch((e: unknown) => e))).toBe('closed')
  })

  test('a tampered record among them still fails closed: nothing delivered', async () => {
    const { network, host, guest, held } = await pairHoldingRecords()
    await host.sendBundle({ destinations: [], secrets: { s: 'w'.repeat(300 * 1024) } })
    const tampered = (held.at(-1) as Uint8Array).slice()
    tampered[3] = (tampered[3] ?? 0) ^ 1
    held[held.length - 1] = tampered
    for (const r of held) network.deliver('answerer', r)
    network.hangUp('answerer')
    expect(codeOf(await guest.receiveBundle().catch((e: unknown) => e))).toBe('protocol')
  })
})

/**
 * A data channel with a bounded send buffer, as a browser's: `send` adds to `bufferedAmount`, which drains at
 * `rate` bytes per millisecond, and `bufferedamountlow` fires only when it crosses down to the threshold. It closes
 * itself, as Chrome does, when the buffer would exceed `limit`.
 */
function boundedChannel(limit: number, rate: number) {
  const sent: Uint8Array[] = []
  const listeners = new Map<string, (() => void)[]>()
  let peak = 0
  let overflowed = false
  const channel: SessionChannel & { bufferedAmount: number } = {
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send(data) {
      if (overflowed) throw new DOMException('closed', 'InvalidStateError')
      if (channel.bufferedAmount + data.length > limit) {
        overflowed = true
        for (const cb of listeners.get('close') ?? []) cb()
        throw new DOMException('send buffer full', 'OperationError')
      }
      channel.bufferedAmount += data.length
      peak = Math.max(peak, channel.bufferedAmount)
      sent.push(data)
    },
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener])
    },
  }
  const timer = setInterval(() => {
    const before = channel.bufferedAmount
    channel.bufferedAmount = Math.max(0, before - rate)
    if (before > channel.bufferedAmountLowThreshold && channel.bufferedAmount <= channel.bufferedAmountLowThreshold)
      for (const cb of listeners.get('bufferedamountlow') ?? []) cb()
  }, 1)
  return { channel, sent, peak: () => peak, overflowed: () => overflowed, stop: () => clearInterval(timer) }
}

/** Both ends of a session from the same key exchange; the guest reads what the host's channel sent. */
async function sessions(channel: SessionChannel, sent: Uint8Array[]) {
  const secret = crypto.getRandomValues(new Uint8Array(32))
  const transcript = new Uint8Array(64)
  const hostKeys = await deriveSession(secret.slice(), 'ABCDEFGHJKMNP', 'host', transcript)
  const guestKeys = await deriveSession(secret, 'ABCDEFGHJKMNP', 'guest', transcript)
  const host = secureSession({
    channel,
    next: () => new Promise(() => undefined),
    keys: hostKeys,
    role: 'host',
    close() {},
  })
  let read = 0
  const next = async (): Promise<Uint8Array> => {
    while (read >= sent.length) await tick(1)
    return sent[read++] as Uint8Array
  }
  const quiet: SessionChannel = {
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send() {},
    addEventListener() {},
  }
  const guest = secureSession({ channel: quiet, next, keys: guestKeys, role: 'guest', close() {} })
  return { host, guest }
}

describe('a large bundle on a channel with a bounded send buffer', () => {
  test('waits for the buffer to drain: never near the limit, delivered whole', async () => {
    const limit = 16 * 1024 * 1024
    const wire = boundedChannel(limit, 512 * 1024)
    const { host, guest } = await sessions(wire.channel, wire.sent)
    const bundle = { destinations: [], secrets: { s: 'b'.repeat(15 * 1024 * 1024) } }
    await host.sendBundle(bundle)
    expect(await guest.receiveBundle()).toEqual(bundle)
    expect(wire.overflowed()).toBe(false)
    expect(wire.peak()).toBeLessThanOrEqual(SEND_HIGH_WATER + MAX_FRAME)
    wire.stop()
  }, 60_000)
})

describe('what is read before the proofs', () => {
  test(`a hello is at most ${MAX_HELLO_BYTES} bytes`, () => {
    const hello = (n: number) => {
      const m = new Uint8Array(n)
      m.set(HELLO_V2)
      return m
    }
    expect(parseHandshake(hello(MAX_HELLO_BYTES))?.type).toBe('hello')
    expect(parseHandshake(hello(MAX_HELLO_BYTES + 1))).toBeNull()
  })

  test('a message larger than any handshake message, read at once, stops the pairing', async () => {
    const network = new FakeNetwork()
    // In place of the host's KEM key, which the guest is already waiting for.
    network.tap = (m) =>
      m.from === 'offerer' && parseHandshake(m.data)?.type === 'key'
        ? [new Uint8Array(MAX_HANDSHAKE_MESSAGE + 1)]
        : [m.data]
    const { guestLink } = await pair({ network })
    const g = await settle(guestLink)
    expect(codeOf(!g.ok && g.error)).toBe('protocol')
    expect(String(!g.ok && g.error)).toContain('too much')
  })

  test('a text first message is measured in UTF-8 bytes, not UTF-16 units', async () => {
    const network = new FakeNetwork()
    // 600 characters, 1800 bytes: below the limit in UTF-16 units, above it in bytes.
    const text = '€'.repeat(600)
    expect(text.length).toBeLessThan(MAX_HANDSHAKE_MESSAGE)
    network.tap = (m) => (m.from === 'offerer' && parseHandshake(m.data)?.type === 'hello' ? [text] : [m.data])
    const { guestLink } = await pair({ network, handshakeTimeoutMs: 500 })
    const g = await settle(guestLink)
    expect(codeOf(!g.ok && g.error)).toBe('protocol')
    expect(String(!g.ok && g.error)).toContain('too much')
    expect(network.texts()).toEqual([])
  })
})

describe('timeouts and loose ends', () => {
  test('a bundle that never finishes: `timeout`, and the link is closed', async () => {
    const network = new FakeNetwork()
    let records = 0
    const wire: (d: WireData) => boolean = (d) => typeof d !== 'string' && parseHandshake(d) === null
    // The host's last record (the end of its bundle) never arrives.
    network.tap = (m) => (m.from === 'offerer' && wire(m.data) && ++records === 2 ? [] : [m.data])
    const { hostLink, guestLink } = await pair({ network, bundleTimeoutMs: 100 })
    const [host, guest] = (await Promise.all([hostLink, guestLink])) as [PeerLink, PeerLink]
    await host.sendBundle({ destinations: [], secrets: { s: 'q'.repeat(MAX_FRAME) } })
    expect(codeOf(await guest.receiveBundle().catch((e: unknown) => e))).toBe('timeout')
    let closed = false
    host.frames.onClose(() => {
      closed = true
    })
    await tick(20)
    expect(closed).toBe(true)
  })

  test("the guest's shared secret is erased when its ciphertext cannot be sent", async () => {
    const network = new FakeNetwork()
    const secrets: Uint8Array[] = []
    const leaving: Kem = {
      keygen: () => pqKem.keygen(),
      async encapsulate(pk) {
        const r = await pqKem.encapsulate(pk)
        secrets.push(r.sharedSecret)
        // The channel goes before the ciphertext can be sent.
        network.hangUp('answerer')
        return r
      },
    }
    const { guestLink } = await pair({ network, guestKem: leaving })
    const g = await settle(guestLink)
    expect(codeOf(!g.ok && g.error)).toBe('closed')
    expect(secrets).toHaveLength(1)
    expect(secrets[0]?.every((b) => b === 0)).toBe(true)
  })

  test('a connection that yields no local description is an `open` failure', async () => {
    function NoDescription() {
      return {
        iceGatheringState: 'complete',
        localDescription: null,
        createDataChannel: () => ({ addEventListener() {} }),
        createOffer: async () => ({ type: 'offer', sdp: '' }),
        setLocalDescription: async () => undefined,
        addEventListener() {},
      }
    }
    const env = { RTCPeerConnection: NoDescription as unknown as typeof RTCPeerConnection, kem: pqKem }
    expect(codeOf(await hostPairing(env, 'ABCD-EFGH-JKMNP').catch((e: unknown) => e))).toBe('open')
  })
})
