/**
 * An in-memory stand-in for `RTCPeerConnection`, enough for `pairing.ts` (and main's frozen copy in
 * tests/fixtures/v1-pairing): each connection makes an SDP with a random DTLS fingerprint, and two connections join
 * once each holds the other's fingerprint as its remote description, as DTLS would. A swapped fingerprint never
 * connects. Messages keep their type (text or binary), arrive asynchronously and in order, and every one is logged
 * and passes through `tap`, so a test can read the wire or play an attacker that drops, rewrites, repeats or
 * reorders messages.
 */

export type Side = 'offerer' | 'answerer'
export type WireData = string | Uint8Array

export interface WireMessage {
  from: Side
  data: WireData
}

/** What the network delivers for a message sent: the message itself by default. */
export type Tap = (m: WireMessage) => WireData[]

const MAX_MESSAGE = 262144

let nextAddress = 10

function randomHex(n: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('')
}

function fingerprintOf(sdp: string): string {
  const line = sdp.split(/\r?\n/).find((l) => l.startsWith('a=fingerprint:'))
  return (line ?? '').split(' ')[1]?.toUpperCase() ?? ''
}

type Listener = (e: { data?: unknown }) => void

class FakeDataChannel {
  readyState: RTCDataChannelState = 'connecting'
  binaryType: BinaryType = 'arraybuffer'
  bufferedAmount = 0
  bufferedAmountLowThreshold = 0
  peer: FakeDataChannel | null = null
  private listeners = new Map<string, Listener[]>()

  constructor(
    private network: FakeNetwork,
    readonly side: () => Side,
  ) {}

  addEventListener(type: string, cb: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb])
  }

  emit(type: string, e: { data?: unknown } = {}): void {
    for (const cb of this.listeners.get(type) ?? []) cb(e)
  }

  open(): void {
    if (this.readyState !== 'connecting') return
    this.readyState = 'open'
    this.emit('open')
  }

  send(data: string | ArrayBufferView | ArrayBuffer): void {
    if (this.readyState !== 'open') throw new DOMException('The data channel is not open', 'InvalidStateError')
    const copy: WireData =
      typeof data === 'string'
        ? data
        : data instanceof ArrayBuffer
          ? new Uint8Array(data.slice(0))
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
    const size = typeof copy === 'string' ? copy.length : copy.length
    if (size > MAX_MESSAGE) throw new TypeError('Message too large')
    const m: WireMessage = { from: this.side(), data: copy }
    this.network.log.push(m)
    const out = this.network.tap ? this.network.tap(m) : [copy]
    this.bufferedAmount += size
    setTimeout(() => {
      this.bufferedAmount -= size
      const peer = this.peer
      if (peer && peer.readyState === 'open' && this.readyState === 'open')
        for (const d of out) peer.emit('message', { data: typeof d === 'string' ? d : d.slice().buffer })
      if (this.bufferedAmount <= this.bufferedAmountLowThreshold) this.emit('bufferedamountlow')
    }, 0)
  }

  close(): void {
    for (const dc of [this, this.peer]) {
      if (!dc || dc.readyState === 'closed') continue
      dc.readyState = 'closed'
      setTimeout(() => dc.emit('close'), 0)
    }
  }
}

class FakePeerConnection {
  side: Side = 'offerer'
  localDescription: { type: RTCSdpType; sdp: string } | null = null
  remoteFingerprint = ''
  readonly iceGatheringState = 'complete'
  readonly fingerprint = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).toUpperCase().padStart(2, '0'),
  ).join(':')
  readonly dc: FakeDataChannel

  constructor(private network: FakeNetwork) {
    this.dc = new FakeDataChannel(network, () => this.side)
    network.connections.set(this.fingerprint, this)
  }

  createDataChannel(): FakeDataChannel {
    return this.dc
  }

  private description(type: RTCSdpType, setup: string): { type: RTCSdpType; sdp: string } {
    const lines = [
      'v=0',
      'o=- 1 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      `a=candidate:1 1 udp 2122260223 192.168.1.${nextAddress++} 50000 typ host`,
      `a=ice-ufrag:${randomHex(4)}`,
      `a=ice-pwd:${randomHex(12)}`,
      `a=fingerprint:sha-256 ${this.fingerprint}`,
      `a=setup:${setup}`,
    ]
    return { type, sdp: `${lines.join('\r\n')}\r\n` }
  }

  async createOffer() {
    this.side = 'offerer'
    return this.description('offer', 'actpass')
  }

  async createAnswer() {
    this.side = 'answerer'
    return this.description('answer', 'active')
  }

  async setLocalDescription(d: { type: RTCSdpType; sdp: string }): Promise<void> {
    this.localDescription = d
    this.connect()
  }

  async setRemoteDescription(d: { type: RTCSdpType; sdp: string }): Promise<void> {
    this.remoteFingerprint = fingerprintOf(d.sdp)
    this.connect()
  }

  addEventListener(): void {}

  /** DTLS succeeds only when each side expects the other's certificate. */
  private connect(): void {
    if (!this.localDescription || !this.remoteFingerprint) return
    const other = this.network.connections.get(this.remoteFingerprint)
    if (!other || other === this || other.remoteFingerprint !== this.fingerprint || !other.localDescription) return
    if (this.dc.peer) return
    this.dc.peer = other.dc
    other.dc.peer = this.dc
    setTimeout(() => {
      this.dc.open()
      other.dc.open()
    }, 0)
  }

  close(): void {
    this.dc.close()
  }
}

/** A constructor `new` can call that builds a fake connection on `network`. */
function constructorFor(network: FakeNetwork): typeof RTCPeerConnection {
  function FakeRTCPeerConnection() {
    return new FakePeerConnection(network)
  }
  return FakeRTCPeerConnection as unknown as typeof RTCPeerConnection
}

export class FakeNetwork {
  readonly log: WireMessage[] = []
  readonly connections = new Map<string, FakePeerConnection>()
  tap: Tap | null = null

  /** The `RTCPeerConnection` constructor of this network, for an `RtcEnv`. */
  readonly RTCPeerConnection: typeof RTCPeerConnection = constructorFor(this)

  /** Hands `data` to the `to` side as if its peer had sent it: an attacker writing on the channel. */
  deliver(to: Side, data: WireData): void {
    const dc = [...this.connections.values()].find((c) => c.side === to && c.dc.peer !== null)?.dc
    if (dc?.readyState !== 'open') throw new Error(`No open channel on the ${to} side`)
    dc.emit('message', { data: typeof data === 'string' ? data : data.slice().buffer })
  }

  /** Closes the channel on the `side` side at once, in the current task: the other device leaving. */
  hangUp(side: Side): void {
    const dc = [...this.connections.values()].find((c) => c.side === side && c.dc.peer !== null)?.dc
    if (dc?.readyState !== 'open') throw new Error(`No open channel on the ${side} side`)
    dc.readyState = 'closed'
    dc.emit('close')
    dc.peer?.close()
  }

  /** Every binary message on the wire, in order. */
  binary(from?: Side): Uint8Array[] {
    return this.log
      .filter((m) => (from === undefined || m.from === from) && typeof m.data !== 'string')
      .map((m) => m.data as Uint8Array)
  }

  /** Every text message on the wire, in order. */
  texts(from?: Side): string[] {
    return this.log
      .filter((m) => (from === undefined || m.from === from) && typeof m.data === 'string')
      .map((m) => m.data as string)
  }
}

/** Whether `needle` occurs anywhere in `hay`. */
export function contains(hay: WireData, needle: Uint8Array): boolean {
  const h = typeof hay === 'string' ? new TextEncoder().encode(hay) : hay
  outer: for (let i = 0; i + needle.length <= h.length; i++) {
    for (let j = 0; j < needle.length; j++) if (h[i + j] !== needle[j]) continue outer
    return true
  }
  return false
}
