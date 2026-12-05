import { describe, expect, test } from 'bun:test'
import * as oldPairing from '../../../../tests/fixtures/v1-pairing/pairing'
import * as oldPeerStore from '../../../../tests/fixtures/v1-pairing/peerStore'
import * as oldSignal from '../../../../tests/fixtures/v1-pairing/signal'
import { FakeNetwork } from '../../../../tests/support/fakeRtc'
import { MemoryBucket, memoryRemote } from '../providers/memory'

/**
 * What main's pairing (cursus-pair/1, frozen in tests/fixtures/v1-pairing) sends and tolerates, checked on its own
 * code: the facts the version negotiation of cursus-pair/2 relies on.
 */

const code = 'ABCD-EFGH-JKMNP'

async function pairOld(network: FakeNetwork) {
  const env = { RTCPeerConnection: network.RTCPeerConnection }
  const host = await oldPairing.hostPairing(env, code)
  const guest = await oldPairing.joinPairing(env, code, host.offer)
  const [hostLink, guestLink] = await Promise.all([host.complete(guest.answer), guest.link])
  return { hostLink, guestLink }
}

describe("main's pairing (cursus-pair/1), frozen", () => {
  test('pairs with itself on the fake network: proofs, bundle, then peerStore frames', async () => {
    const network = new FakeNetwork()
    const { hostLink, guestLink } = await pairOld(network)
    hostLink.sendBundle({ destinations: [{ kind: 's3' }], secrets: { a: 1 } })
    expect(await guestLink.receiveBundle()).toEqual({ destinations: [{ kind: 's3' }], secrets: { a: 1 } })
    oldPeerStore.peerStore(guestLink.frames, { id: 'host', serve: memoryRemote({ bucket: new MemoryBucket() }) })
    const store = oldPeerStore.peerStore(hostLink.frames, { id: 'guest' })
    await store.put('fmt/v1', new TextEncoder().encode('cursus/1\n'))
    expect(await store.get({ key: 'fmt/v1' })).toEqual(new TextEncoder().encode('cursus/1\n'))
    // On the wire: one proof each (text), the bundle (text), then binary frames only.
    const texts = network.texts()
    expect(texts.slice(0, 2).every((t) => /^[0-9a-f]{64}$/.test(t))).toBe(true)
    expect(JSON.parse(texts[2] ?? '')).toEqual({ destinations: [{ kind: 's3' }], secrets: { a: 1 } })
    expect(texts).toHaveLength(3)
    hostLink.close()
  })

  test('its signal decoder refuses any extra field, so a capability cannot ride in the signal text', async () => {
    const network = new FakeNetwork()
    const host = await oldPairing.hostPairing({ RTCPeerConnection: network.RTCPeerConnection }, code)
    expect(host.offer.split('|')).toHaveLength(7)
    expect(() => oldSignal.decodeSignal(`${host.offer}|pq2`)).toThrow(oldSignal.SignalError)
    expect(() => oldSignal.decodeSignal(host.offer.replace('C1|', 'C2|'))).toThrow(oldSignal.SignalError)
  })

  test('its link ignores binary messages until the proofs are done, and binary messages under 6 bytes after', async () => {
    const network = new FakeNetwork()
    // A device that sends 4 bytes before its proof, after it, and before each of its peerStore frames.
    const hello = new Uint8Array([0x43, 0x50, 1, 2])
    network.tap = (m) => {
      if (m.from !== 'offerer') return [m.data]
      if (typeof m.data === 'string' && /^[0-9a-f]{64}$/.test(m.data)) return [hello, m.data, hello]
      return typeof m.data === 'string' ? [m.data] : [hello, m.data]
    }
    const { hostLink, guestLink } = await pairOld(network)
    hostLink.sendBundle({ destinations: [], secrets: {} })
    expect(await guestLink.receiveBundle()).toEqual({ destinations: [], secrets: {} })
    oldPeerStore.peerStore(guestLink.frames, { id: 'host', serve: memoryRemote({ bucket: new MemoryBucket() }) })
    const store = oldPeerStore.peerStore(hostLink.frames, { id: 'guest' })
    await store.put('k', new Uint8Array([1, 2, 3]))
    expect(await store.get({ key: 'k' })).toEqual(new Uint8Array([1, 2, 3]))
    hostLink.close()
  })
})
