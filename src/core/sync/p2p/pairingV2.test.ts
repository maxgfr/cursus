import { describe, expect, test } from 'bun:test'
import { kemDecapsulate, kemEncapsulate, kemKeygen } from 'pqbox'
import { remoteContract } from '../../../../tests/contract/remote.contract'
import { contains, FakeNetwork, type WireData } from '../../../../tests/support/fakeRtc'
import { channelKemWorker, silentKemWorker, slowKem } from '../../../../tests/support/kemWorker'
import { brokenKem, pair, settle, tick } from '../../../../tests/support/pairing'
import { KEM_CIPHERTEXT_BYTES, KEM_PUBLIC_KEY_BYTES, type Kem } from '../../crypto/kem'
import { connectKem } from '../../crypto/kemWorker'
import { pqKem } from '../../crypto/pqKem'
import { virtualClock } from '../../ports/clock'
import { MemoryBucket, memoryRemote } from '../providers/memory'
import type { PeerLink } from './pairing'
import { PairingError } from './pairingError'
import {
  ciphertextMessage,
  HELLO_V2,
  keyMessage,
  MAX_BUNDLE,
  MAX_HANDSHAKE_MESSAGE,
  MAX_RECORD_PAYLOAD,
  parseHandshake,
  RECORD_OVERHEAD,
  transcript,
} from './pairingV2'
import { MAX_FRAME, peerStore } from './peerStore'

const enc = new TextEncoder()
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n))
const hexOf = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

function codeOf(e: unknown): string | undefined {
  return e instanceof PairingError ? e.code : undefined
}

/** Wire messages after the handshake: binary, neither a handshake message nor the 4-byte hello. */
function records(wire: WireData[]): Uint8Array[] {
  return wire.filter((d): d is Uint8Array => typeof d !== 'string' && parseHandshake(d) === null)
}

describe('cursus-pair/2 between two devices of this version', () => {
  test('hello, KEM key, ciphertext and proofs, then the bundle, never in clear on the wire', async () => {
    const { network, hostLink, guestLink } = await pair()
    const [host, guest] = await Promise.all([hostLink, guestLink])
    expect([host.protocol, host.quantumResistant, guest.protocol, guest.quantumResistant]).toEqual([
      'cursus-pair/2',
      true,
      'cursus-pair/2',
      true,
    ])
    const token = `refresh-${hexOf(random(16))}`
    const bundle = { destinations: [{ kind: 'gdrive', id: 'd1', label: 'Drive' }], secrets: { 'gdrive:d1': { token } } }
    await host.sendBundle(bundle)
    expect(await guest.receiveBundle()).toEqual(bundle)

    // The handshake, as each side sent it.
    const kinds = (from: 'offerer' | 'answerer') =>
      network.log.filter((m) => m.from === from).map((m) => parseHandshake(m.data)?.type ?? 'record')
    expect(kinds('offerer')).toEqual(['hello', 'key', 'proof', 'record'])
    expect(kinds('answerer')).toEqual(['hello', 'ciphertext', 'proof'])
    expect(network.binary('offerer')[0]).toEqual(HELLO_V2)
    expect(network.binary('offerer')[1]?.length).toBe(3 + KEM_PUBLIC_KEY_BYTES)
    expect(network.binary('answerer')[1]?.length).toBe(3 + KEM_CIPHERTEXT_BYTES)
    // No text at all: no cursus-pair/1 proof, no bundle in JSON.
    expect(network.texts()).toEqual([])
    for (const m of network.log) {
      expect(contains(m.data, enc.encode(token))).toBe(false)
      expect(contains(m.data, enc.encode('gdrive:d1'))).toBe(false)
      expect(contains(m.data, enc.encode(JSON.stringify(bundle)))).toBe(false)
    }
    host.close()
  })

  test('a full peerStore sync both ways over the link: every frame sealed, none above MAX_FRAME', async () => {
    const { network, hostLink, guestLink } = await pair()
    const [host, guest] = await Promise.all([hostLink, guestLink])
    const hostBucket = new MemoryBucket()
    const guestBucket = new MemoryBucket()
    const fromGuest = peerStore(host.frames, { id: 'peer:guest', serve: memoryRemote({ bucket: hostBucket }) })
    const fromHost = peerStore(guest.frames, { id: 'peer:host', serve: memoryRemote({ bucket: guestBucket }) })
    const marker = enc.encode(`PLAINTEXT-${hexOf(random(8))}`)
    const big = new Uint8Array(3 * 1024 * 1024)
    for (let i = 0; i < big.length; i += marker.length) big.set(marker.subarray(0, big.length - i), i)
    const segKey = `seg/d/0000000000-${hexOf(random(8))}.seg`
    // The host stores on the guest, the guest on the host, at the same time.
    await Promise.all([fromGuest.put(segKey, big), fromHost.put('fmt/v1', enc.encode('cursus/1\n'))])
    expect(await fromGuest.get({ key: segKey })).toEqual(big)
    const listed: string[] = []
    for await (const e of fromHost.list('')) listed.push(e.key)
    expect(listed).toEqual(['fmt/v1'])
    expect(await fromHost.get({ key: 'fmt/v1' })).toEqual(enc.encode('cursus/1\n'))
    expect(await fromGuest.get({ key: 'missing' })).toBeNull()

    const sealed = records(network.log.map((m) => m.data))
    expect(sealed.length).toBeGreaterThan(48)
    expect(Math.max(...sealed.map((r) => r.length))).toBe(MAX_FRAME)
    expect(network.texts()).toEqual([])
    for (const m of network.log) {
      expect(contains(m.data, marker)).toBe(false)
      expect(contains(m.data, enc.encode(segKey))).toBe(false)
      expect(contains(m.data, enc.encode('fmt/v1'))).toBe(false)
      expect(contains(m.data, enc.encode('"op"'))).toBe(false)
    }
    host.close()
  })

  test('a bundle larger than one record crosses in several, each within MAX_FRAME', async () => {
    const { network, hostLink, guestLink } = await pair()
    const [host, guest] = await Promise.all([hostLink, guestLink])
    const bundle = { destinations: [], secrets: { big: 'x'.repeat(3 * MAX_RECORD_PAYLOAD + 5) } }
    await host.sendBundle(bundle)
    expect(await guest.receiveBundle()).toEqual(bundle)
    const sealed = records(network.binary('offerer'))
    expect(sealed).toHaveLength(4)
    expect(Math.max(...sealed.map((r) => r.length))).toBeLessThanOrEqual(MAX_FRAME)
    expect(RECORD_OVERHEAD).toBe(17)
    host.close()
  })

  test('frames sent before the other side listens are kept for it', async () => {
    const { hostLink, guestLink } = await pair()
    const [host, guest] = await Promise.all([hostLink, guestLink])
    const store = peerStore(host.frames, { id: 'peer:guest' })
    const answer = store.get({ key: 'k' })
    await tick(10)
    peerStore(guest.frames, { id: 'peer:host', serve: memoryRemote({ bucket: new MemoryBucket() }) })
    expect(await answer).toBeNull()
    host.close()
  })

  test('a wrong code is refused on both sides before anything is sent', async () => {
    const { network, hostLink, guestLink } = await pair({ guestCode: 'ZZZZ-ZZZZ-ZZZZZ' })
    const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
    expect(h.ok || g.ok).toBe(false)
    expect([h, g].some((r) => !r.ok && codeOf(r.error) === 'code-mismatch')).toBe(true)
    expect(String(!h.ok && h.error)).toContain('pairing code')
    expect(records(network.log.map((m) => m.data))).toEqual([])
  })

  test('the shared secret is erased once the session keys are derived', async () => {
    const secrets: Uint8Array[] = []
    const watching: Kem = {
      async keygen() {
        const pair = await pqKem.keygen()
        return {
          publicKey: pair.publicKey,
          dispose: () => pair.dispose(),
          async decapsulate(ct) {
            const s = await pair.decapsulate(ct)
            secrets.push(s)
            return s
          },
        }
      },
      async encapsulate(pk) {
        const r = await pqKem.encapsulate(pk)
        secrets.push(r.sharedSecret)
        return r
      },
    }
    const { hostLink, guestLink } = await pair({ hostKem: watching, guestKem: watching })
    const [host] = await Promise.all([hostLink, guestLink])
    expect(secrets).toHaveLength(2)
    for (const s of secrets) expect(s.every((b) => b === 0)).toBe(true)
    host.close()
  })
})

describe('an active attacker between two devices of this version', () => {
  test('a swapped KEM key is refused by both', async () => {
    const network = new FakeNetwork()
    const attacker = kemKeygen('pqbox-max')
    network.tap = (m) =>
      m.from === 'offerer' && parseHandshake(m.data)?.type === 'key' ? [keyMessage(attacker.publicKey)] : [m.data]
    const { hostLink, guestLink } = await pair({ network })
    const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
    expect([h.ok, g.ok]).toEqual([false, false])
    expect([codeOf(!h.ok && h.error), codeOf(!g.ok && g.error)]).toContain('code-mismatch')
    expect(records(network.log.map((m) => m.data))).toEqual([])
  })

  test('a swapped ciphertext is refused by both', async () => {
    const network = new FakeNetwork()
    let hostKey: Uint8Array | null = null
    network.tap = (m) => {
      const parsed = parseHandshake(m.data)
      if (parsed?.type === 'key') hostKey = parsed.publicKey
      if (parsed?.type === 'ciphertext' && hostKey) return [ciphertextMessage(kemEncapsulate(hostKey).ciphertext)]
      return [m.data]
    }
    const { hostLink, guestLink } = await pair({ network })
    const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
    expect([h.ok, g.ok]).toEqual([false, false])
    expect([codeOf(!h.ok && h.error), codeOf(!g.ok && g.error)]).toContain('code-mismatch')
    expect(records(network.log.map((m) => m.data))).toEqual([])
  })

  test('an attacker running its own KEM with each side (knowing both secrets) still fails the proofs', async () => {
    const network = new FakeNetwork()
    const attacker = kemKeygen('pqbox-max')
    let hostKey: Uint8Array | null = null
    const learned: Uint8Array[] = []
    network.tap = (m) => {
      const parsed = parseHandshake(m.data)
      if (parsed?.type === 'key') {
        hostKey = parsed.publicKey
        return [keyMessage(attacker.publicKey)]
      }
      if (parsed?.type === 'ciphertext' && hostKey) {
        learned.push(kemDecapsulate(attacker.secretKey, parsed.ciphertext))
        const toHost = kemEncapsulate(hostKey)
        learned.push(toHost.sharedSecret)
        return [ciphertextMessage(toHost.ciphertext)]
      }
      return [m.data]
    }
    const { hostLink, guestLink } = await pair({ network })
    const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
    expect(learned).toHaveLength(2)
    expect([h.ok, g.ok]).toEqual([false, false])
    expect(records(network.log.map((m) => m.data))).toEqual([])
  })

  test('a stripped hello stops the pairing: no fallback, no cursus-pair/1 proof', async () => {
    for (const side of ['offerer', 'answerer'] as const) {
      const network = new FakeNetwork()
      network.tap = (m) => (m.from === side && parseHandshake(m.data)?.type === 'hello' ? [] : [m.data])
      const { hostLink, guestLink } = await pair({ network, handshakeTimeoutMs: 200 })
      const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
      expect([h.ok, g.ok]).toEqual([false, false])
      // The host's hello stripped: the guest reads a KEM key first (`protocol`). The guest's: the host waits for
      // a first message that never comes, and the guest for a key the host never sends (`timeout`, both).
      const expected = side === 'offerer' ? 'protocol' : 'timeout'
      expect([codeOf(!h.ok && h.error), codeOf(!g.ok && g.error)]).toContain(expected)
      expect(network.texts()).toEqual([])
    }
  })

  test('both hellos stripped: each device keeps waiting, neither ever sends a cursus-pair/1 proof', async () => {
    const network = new FakeNetwork()
    network.tap = (m) => (parseHandshake(m.data)?.type === 'hello' ? [] : [m.data])
    const { hostLink, guestLink } = await pair({ network })
    let settled = 0
    hostLink.then(
      () => settled++,
      () => settled++,
    )
    guestLink.then(
      () => settled++,
      () => settled++,
    )
    await tick(50)
    expect(settled).toBe(0)
    expect(network.texts()).toEqual([])
    for (const pc of network.connections.values()) pc.close()
    const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
    expect([codeOf(!h.ok && h.error), codeOf(!g.ok && g.error)]).toEqual(['closed', 'closed'])
  })

  test('an altered hello is bound into the proofs and refused', async () => {
    const network = new FakeNetwork()
    network.tap = (m) =>
      m.from === 'answerer' && parseHandshake(m.data)?.type === 'hello' ? [Uint8Array.of(0x43, 0x50, 1, 3)] : [m.data]
    const { hostLink, guestLink } = await pair({ network })
    const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
    expect([h.ok, g.ok]).toEqual([false, false])
    expect([codeOf(!h.ok && h.error), codeOf(!g.ok && g.error)]).toContain('code-mismatch')
  })

  test('a hello turned into a forged cursus-pair/1 proof is refused (it takes the code)', async () => {
    const network = new FakeNetwork()
    network.tap = (m) =>
      m.from === 'offerer' && parseHandshake(m.data)?.type === 'hello' ? ['0'.repeat(64)] : [m.data]
    const { hostLink, guestLink } = await pair({ network })
    const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
    expect([h.ok, g.ok]).toEqual([false, false])
    expect(codeOf(!g.ok && g.error)).toBe('code-mismatch')
  })

  /** Pairs, then lets `attack` rewrite the host's records after the first `skip` of them. */
  async function afterProofs(attack: (record: Uint8Array, held: Uint8Array[]) => WireData[], skip = 0) {
    const network = new FakeNetwork()
    let seen = 0
    const held: Uint8Array[] = []
    network.tap = (m) => {
      if (m.from !== 'offerer' || typeof m.data === 'string' || parseHandshake(m.data) !== null) return [m.data]
      return seen++ < skip ? [m.data] : attack(m.data, held)
    }
    const { hostLink, guestLink } = await pair({ network })
    const [host, guest] = await Promise.all([hostLink, guestLink])
    // Both run this build: their links are cursus-pair/2 links.
    return { network, host: host as PeerLink, guest: guest as PeerLink }
  }

  const bundle = { destinations: [], secrets: { s: 'secret' } }

  test('a tampered record closes the link: the bundle is refused', async () => {
    const { host, guest } = await afterProofs((r) => {
      const t = r.slice()
      t[5] = (t[5] ?? 0) ^ 1
      return [t]
    })
    await host.sendBundle(bundle)
    const got = await settle(guest.receiveBundle())
    expect(got.ok).toBe(false)
    expect(codeOf(!got.ok && got.error)).toBe('protocol')
  })

  test('a replayed record closes the link', async () => {
    const { host, guest } = await afterProofs((r) => [r, r])
    await host.sendBundle(bundle)
    expect(await guest.receiveBundle()).toEqual(bundle)
    await tick(10)
    await expect(guest.receiveBundle()).rejects.toMatchObject({ code: 'protocol' })
  })

  test('reordered records close the link and nothing after them is delivered', async () => {
    const { host, guest } = await afterProofs((r, held) => {
      if (held.length === 0) {
        held.push(r)
        return []
      }
      return [r, ...held.splice(0)]
    })
    void host.sendBundle(bundle).catch(() => undefined)
    void host.sendBundle(bundle).catch(() => undefined)
    await expect(guest.receiveBundle()).rejects.toMatchObject({ code: 'protocol' })
  })

  test('a lost record closes the link', async () => {
    let dropped = false
    const { host, guest } = await afterProofs((r) => {
      if (dropped) return [r]
      dropped = true
      return []
    })
    void host.sendBundle(bundle).catch(() => undefined)
    void host.sendBundle(bundle).catch(() => undefined)
    await expect(guest.receiveBundle()).rejects.toMatchObject({ code: 'protocol' })
  })

  test('text injected after the proofs closes the link', async () => {
    const { host, guest } = await afterProofs(() => [JSON.stringify(bundle)])
    void host.sendBundle(bundle).catch(() => undefined)
    await expect(guest.receiveBundle()).rejects.toMatchObject({ code: 'protocol' })
  })

  test('after a tampered record, nothing that follows is delivered, even records that are intact', async () => {
    let n = 0
    const { host, guest } = await afterProofs((r) => {
      if (n++ !== 3) return [r]
      const t = r.slice()
      t[2] = (t[2] ?? 0) ^ 4
      return [t]
    })
    const got: number[] = []
    guest.frames.onFrame((f) => got.push(f[0] ?? -1))
    const closed = new Promise<void>((resolve) => guest.frames.onClose(resolve))
    for (let i = 0; i < 10; i++) host.frames.send(Uint8Array.of(i, 1, 2, 3, 4, 5, 6))
    await closed
    await tick(20) // the intact records sent after the tampered one have had time to arrive
    expect(got).toEqual([0, 1, 2])
    await expect(guest.receiveBundle()).rejects.toMatchObject({ code: 'protocol' })
  })

  test('a tampered peerStore frame fails the pending request and closes the store', async () => {
    const { host, guest } = await afterProofs((r) => {
      const t = r.slice()
      t[t.length - 1] = (t[t.length - 1] ?? 0) ^ 0x80
      return [t]
    })
    peerStore(guest.frames, { id: 'peer:host', serve: memoryRemote({ bucket: new MemoryBucket() }) })
    const store = peerStore(host.frames, { id: 'peer:guest' })
    await expect(store.put('k', new Uint8Array([1, 2, 3]))).rejects.toMatchObject({ kind: 'network' })
    await expect(store.get({ key: 'k' })).rejects.toMatchObject({ kind: 'network' })
  })
})

describe('what a device holds for the other is bounded', () => {
  test('before the proofs: a flood of messages, each of a handshake message size, stops the pairing', async () => {
    const network = new FakeNetwork()
    const junk = new Uint8Array(MAX_HANDSHAKE_MESSAGE)
    const count = Math.ceil((32 * 1024 * 1024) / MAX_HANDSHAKE_MESSAGE) + 10
    network.tap = (m) =>
      m.from === 'answerer' && parseHandshake(m.data)?.type === 'hello'
        ? [m.data, ...Array.from({ length: count }, () => junk)]
        : [m.data]
    // The host is busy with its KEM (for far longer than the flood takes to arrive) while the flood arrives.
    const { hostLink } = await pair({ network, hostKem: slowKem(pqKem, 1000) })
    const h = await settle(hostLink)
    expect(codeOf(!h.ok && h.error)).toBe('protocol')
    expect(String(!h.ok && h.error)).toContain('too much')
  }, 20_000)

  test('bundles nobody asked for: past MAX_BUNDLE in all, the session fails and none is delivered', async () => {
    const { hostLink, guestLink } = await pair()
    const [host, guest] = (await Promise.all([hostLink, guestLink])) as [PeerLink, PeerLink]
    const half = { destinations: [], secrets: { s: 'x'.repeat(MAX_BUNDLE / 2 + 1024) } }
    // Asked for only once the session has failed: the first bundle, whole before the failure, is not delivered.
    const failed = new Promise<void>((resolve) => guest.frames.onClose(resolve))
    await host.sendBundle(half)
    await host.sendBundle(half)
    await failed
    await expect(guest.receiveBundle()).rejects.toMatchObject({ code: 'protocol' })
  }, 30_000)
})

describe('the KEM in its worker, during a pairing', () => {
  test('two devices with worker KEMs pair, even when the other device is slow past the idle delay', async () => {
    const log: string[] = []
    const hostKem = connectKem(channelKemWorker(pqKem, log), 10)
    const guestKem = slowKem(connectKem(channelKemWorker(pqKem), 10), 60)
    const { hostLink, guestLink } = await pair({ hostKem, guestKem })
    const [host, guest] = await Promise.all([hostLink, guestLink])
    expect([host.quantumResistant, guest.quantumResistant]).toEqual([true, true])
    host.close()
  })

  for (const stuckSide of ['host', 'guest'] as const) {
    test(`a ${stuckSide} KEM worker that never answers: \`kem-unavailable\` there, \`peer-kem-unavailable\` on the other`, async () => {
      const stuck = connectKem(silentKemWorker(), 10, 50)
      const { network, hostLink, guestLink } = await pair(
        stuckSide === 'host' ? { hostKem: stuck } : { guestKem: stuck },
      )
      const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
      const [mine, theirs] = stuckSide === 'host' ? [h, g] : [g, h]
      expect(codeOf(!mine.ok && mine.error)).toBe('kem-unavailable')
      expect(codeOf(!theirs.ok && theirs.error)).toBe('peer-kem-unavailable')
      expect(network.texts()).toEqual([])
      expect(records(network.log.map((m) => m.data))).toEqual([])
    })
  }
})

describe('the KEM cannot run on one of two devices of this version', () => {
  test("the guest's KEM fails: both stop with a reason each, nothing in clear, no fallback", async () => {
    const { network, hostLink, guestLink } = await pair({ guestKem: brokenKem })
    const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
    expect(codeOf(!g.ok && g.error)).toBe('kem-unavailable')
    expect(codeOf(!h.ok && h.error)).toBe('peer-kem-unavailable')
    expect(network.texts()).toEqual([])
    expect(records(network.log.map((m) => m.data))).toEqual([])
  })

  test("the host's KEM fails: both stop with a reason each, nothing in clear, no fallback", async () => {
    const { network, hostLink, guestLink } = await pair({ hostKem: brokenKem })
    const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
    expect(codeOf(!h.ok && h.error)).toBe('kem-unavailable')
    expect(codeOf(!g.ok && g.error)).toBe('peer-kem-unavailable')
    expect(network.texts()).toEqual([])
  })
})

describe('cursus-pair/2 messages', () => {
  test('are parsed strictly', () => {
    expect(parseHandshake(HELLO_V2)).toEqual({ type: 'hello', version: 2 })
    expect(parseHandshake(Uint8Array.of(0x43, 0x50, 1, 3, 9))).toEqual({ type: 'hello', version: 3 })
    expect(parseHandshake(Uint8Array.of(0x43, 0x50, 1, 1))).toBeNull()
    expect(parseHandshake(Uint8Array.of(0x43, 0x50, 1))).toBeNull()
    expect(parseHandshake('CP')).toBeNull()
    expect(parseHandshake(keyMessage(new Uint8Array(KEM_PUBLIC_KEY_BYTES)))?.type).toBe('key')
    expect(parseHandshake(keyMessage(new Uint8Array(KEM_PUBLIC_KEY_BYTES - 1)))).toBeNull()
    expect(parseHandshake(ciphertextMessage(new Uint8Array(KEM_CIPHERTEXT_BYTES + 1)))).toBeNull()
    expect(parseHandshake(Uint8Array.of(0x43, 0x50, 9, 0))).toBeNull()
  })

  test('pqbox-max sizes match the constants', async () => {
    const pair = await pqKem.keygen()
    const { ciphertext, sharedSecret } = await pqKem.encapsulate(pair.publicKey)
    expect([pair.publicKey.length, ciphertext.length, sharedSecret.length]).toEqual([
      KEM_PUBLIC_KEY_BYTES,
      KEM_CIPHERTEXT_BYTES,
      32,
    ])
    expect(await pair.decapsulate(ciphertext)).toEqual(sharedSecret)
    await expect(pair.decapsulate(ciphertext)).rejects.toMatchObject({ reason: 'invalid' })
  })

  test('the transcript separates every field (length-prefixed)', () => {
    const f = (n: number) => new Uint8Array(n).fill(n)
    const base = { offerFingerprint: f(32), answerFingerprint: f(31), hostHello: f(4), guestHello: f(5) }
    const a = transcript({ ...base, publicKey: f(2), ciphertext: f(3) })
    const b = transcript({ ...base, publicKey: Uint8Array.of(2, 2, 3), ciphertext: Uint8Array.of(3, 3) })
    expect(a).not.toEqual(b)
  })
})

remoteContract('peer(memory) over a cursus-pair/2 link', async () => {
  const clock = virtualClock(1_000)
  const bucket = new MemoryBucket(clock)
  const { hostLink, guestLink } = await pair()
  const [host, guest] = await Promise.all([hostLink, guestLink])
  peerStore(guest.frames, { id: 'peer:host', serve: memoryRemote({ bucket }) })
  const store = peerStore(host.frames, { id: 'peer:guest' })
  return {
    store,
    duplicate: async (key, body) => {
      bucket.duplicate(key, body)
    },
    goOffline: () => host.close(),
    now: () => clock.now(),
    advance: (ms) => clock.advance(ms),
  }
})
