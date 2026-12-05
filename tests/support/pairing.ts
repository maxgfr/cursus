import { type Kem, KemError } from '../../src/core/crypto/kem'
import { pqKem } from '../../src/core/crypto/pqKem'
import * as current from '../../src/core/sync/p2p/pairing'
import * as old from '../fixtures/v1-pairing/pairing'
import { FakeNetwork } from './fakeRtc'

/** Pairs two devices on a fake network: each side runs this build or main's frozen one (tests/fixtures/v1-pairing). */

export const CODE = 'ABCD-EFGH-JKMNP'

export type Build = 'new' | 'old'

/** A KEM that cannot run, as when pqbox's worker is blocked or its WebAssembly does not load. */
export const brokenKem: Kem = {
  keygen: () => Promise.reject(new KemError('unavailable', 'The KEM worker could not start')),
  encapsulate: () => Promise.reject(new KemError('unavailable', 'The KEM worker could not start')),
}

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown }

export function settle<T>(p: Promise<T>): Promise<Settled<T>> {
  return p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
}

/** Any link, from either build: what both share. */
export interface AnyLink {
  frames: current.PeerLink['frames']
  protocol?: string
  quantumResistant?: boolean
  sendBundle(b: current.PairingBundle): unknown
  receiveBundle(): Promise<current.PairingBundle>
  close(): void
}

export async function pair(
  o: {
    network?: FakeNetwork
    host?: Build
    guest?: Build
    hostKem?: Kem
    guestKem?: Kem
    hostCode?: string
    guestCode?: string
    handshakeTimeoutMs?: number
    bundleTimeoutMs?: number
  } = {},
): Promise<{ network: FakeNetwork; hostLink: Promise<AnyLink>; guestLink: Promise<AnyLink> }> {
  const network = o.network ?? new FakeNetwork()
  const impl = (b: Build | undefined) => (b === 'old' ? old : current)
  const env = (kem: Kem | undefined) => ({
    RTCPeerConnection: network.RTCPeerConnection,
    kem: kem ?? pqKem,
    handshakeTimeoutMs: o.handshakeTimeoutMs,
    bundleTimeoutMs: o.bundleTimeoutMs,
  })
  const host = await impl(o.host).hostPairing(env(o.hostKem), o.hostCode ?? CODE)
  const guest = await impl(o.guest).joinPairing(env(o.guestKem), o.guestCode ?? CODE, host.offer)
  const hostLink: Promise<AnyLink> = host.complete(guest.answer)
  const guestLink: Promise<AnyLink> = guest.link
  hostLink.catch(() => undefined)
  guestLink.catch(() => undefined)
  return { network, hostLink, guestLink }
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

/** The DTLS fingerprints of the offer and the answer on `network`, as the signals carry them (32 bytes each). */
export function fingerprints(network: FakeNetwork): { offer: Uint8Array; answer: Uint8Array } {
  const bytes = (side: 'offerer' | 'answerer') => {
    const pc = [...network.connections.values()].find((c) => c.side === side && c.dc.peer !== null)
    if (!pc) throw new Error(`No connected ${side}`)
    return Uint8Array.from(pc.fingerprint.split(':'), (h) => Number.parseInt(h, 16))
  }
  return { offer: bytes('offerer'), answer: bytes('answerer') }
}
