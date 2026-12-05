import { describe, expect, test } from 'bun:test'
import * as oldPeerStore from '../../../../tests/fixtures/v1-pairing/peerStore'
import { FakeNetwork, type Side } from '../../../../tests/support/fakeRtc'
import { type Build, CODE, fingerprints, pair, settle, tick } from '../../../../tests/support/pairing'
import { MemoryBucket, memoryRemote } from '../providers/memory'
import { pairingProof } from './pairing'
import { PairingError } from './pairingError'
import { HELLO_V2, parseHandshake } from './pairingV2'
import { peerStore } from './peerStore'

/**
 * Devices of different versions: this build against main's frozen pairing (tests/fixtures/v1-pairing), and two
 * devices of this build that someone on the channel tries to lead into the earlier protocol.
 */

const enc = new TextEncoder()
const isProof = (t: string) => /^[0-9a-f]{64}$/.test(t)
const codeOf = (e: unknown) => (e instanceof PairingError ? e.code : undefined)

/** Each device's store module: the frozen one for an older device. */
const storeOf = (b: Build) => (b === 'old' ? oldPeerStore.peerStore : peerStore)

describe('a device of this version and one on an earlier build', () => {
  for (const [host, guest] of [
    ['old', 'new'],
    ['new', 'old'],
  ] as const) {
    test(`${host} host, ${guest} guest: cursus-pair/1, the bundle, then a sync both ways`, async () => {
      const { network, hostLink, guestLink } = await pair({ host, guest })
      const [h, g] = await Promise.all([hostLink, guestLink])
      const fresh = host === 'new' ? h : g
      const older = host === 'new' ? g : h
      expect([fresh.protocol, fresh.quantumResistant]).toEqual(['cursus-pair/1', false])
      expect([older.protocol, older.quantumResistant]).toEqual([undefined, undefined])

      const bundle = { destinations: [{ kind: 's3', id: 'b' }], secrets: { 's3:b': { secret: 'k' } } }
      await h.sendBundle(bundle)
      expect(await g.receiveBundle()).toEqual(bundle)

      const hostBucket = new MemoryBucket()
      const guestBucket = new MemoryBucket()
      const fromGuest = storeOf(host)(h.frames, { id: 'peer:guest', serve: memoryRemote({ bucket: hostBucket }) })
      const fromHost = storeOf(guest)(g.frames, { id: 'peer:host', serve: memoryRemote({ bucket: guestBucket }) })
      const big = new Uint8Array(300 * 1024).map((_, i) => i % 251)
      await Promise.all([fromGuest.put('seg/a', big), fromHost.put('fmt/v1', enc.encode('cursus/1\n'))])
      expect(await fromGuest.get({ key: 'seg/a' })).toEqual(big)
      expect(await fromHost.get({ key: 'fmt/v1' })).toEqual(enc.encode('cursus/1\n'))

      // On the wire: the new device's hello (ignored by the older one), no KEM message, the older device's proof
      // first, the new device's only after it, then the bundle.
      const newSide: Side = host === 'new' ? 'offerer' : 'answerer'
      const oldSide: Side = host === 'new' ? 'answerer' : 'offerer'
      expect(network.binary(newSide)[0]).toEqual(HELLO_V2)
      expect(
        network.log.filter((m) => parseHandshake(m.data) !== null).map((m) => parseHandshake(m.data)?.type),
      ).toEqual(['hello'])
      const proofs = network.log.filter((m) => typeof m.data === 'string' && isProof(m.data)).map((m) => m.from)
      expect(proofs).toEqual([oldSide, newSide])
      h.close()
    })
  }

  test('with a wrong code, the new device never sends its proof to the older one', async () => {
    for (const [host, guest, fresh] of [
      ['old', 'new', 'answerer'],
      ['new', 'old', 'offerer'],
    ] as const) {
      const { network, hostLink, guestLink } = await pair({ host, guest, guestCode: 'ZZZZ-ZZZZ-ZZZZZ' })
      const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
      expect([h.ok, g.ok]).toEqual([false, false])
      const freshResult = fresh === 'offerer' ? h : g
      expect(codeOf(!freshResult.ok && freshResult.error)).toBe('code-mismatch')
      expect(network.texts(fresh)).toEqual([])
    }
  })
})

describe('two devices of this version cannot be led into cursus-pair/1', () => {
  test('both hellos replaced by forged proofs: both stop, neither sends a proof', async () => {
    const network = new FakeNetwork()
    network.tap = (m) => (parseHandshake(m.data)?.type === 'hello' ? ['0'.repeat(64)] : [m.data])
    const { hostLink, guestLink } = await pair({ network })
    const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
    expect([codeOf(!h.ok && h.error), codeOf(!g.ok && g.error)]).toEqual(['code-mismatch', 'code-mismatch'])
    expect(network.texts()).toEqual([])
  })

  test("a forged proof to one, the other's hello dropped: nothing to relay, both stop", async () => {
    const network = new FakeNetwork()
    network.tap = (m) => {
      if (parseHandshake(m.data)?.type !== 'hello') return [m.data]
      return m.from === 'offerer' ? ['f'.repeat(64)] : []
    }
    const { hostLink, guestLink } = await pair({ network, handshakeTimeoutMs: 200 })
    const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
    expect(codeOf(!g.ok && g.error)).toBe('code-mismatch')
    expect(h.ok).toBe(false)
    // The guest got a "proof" first and sent nothing back that the host could be given as one.
    expect(network.texts()).toEqual([])
  })

  test('even a valid cursus-pair/1 proof is refused once a hello was seen', async () => {
    const network = new FakeNetwork()
    // The host's KEM key never arrives; in its place comes a right cursus-pair/1 proof (from someone with the code).
    network.tap = (m) => (m.from === 'offerer' && parseHandshake(m.data)?.type === 'key' ? [] : [m.data])
    const { hostLink, guestLink } = await pair({ network, handshakeTimeoutMs: 500 })
    while (!network.log.some((m) => m.from === 'offerer' && parseHandshake(m.data)?.type === 'key')) await tick(1)
    const { offer, answer } = fingerprints(network)
    network.deliver('answerer', await pairingProof(CODE, 'host', offer, answer))
    const [h, g] = await Promise.all([settle(hostLink), settle(guestLink)])
    expect(codeOf(!g.ok && g.error)).toBe('protocol')
    expect(h.ok).toBe(false)
    // The guest saw the host's hello, then a proof: it stops, and never answers with a proof of its own.
    expect(network.texts()).toEqual([])
  })
})
