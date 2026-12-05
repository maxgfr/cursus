# Nearby-device pairing protocol

Pairing copies a device's destinations and the secrets they need (OAuth grants, keys) to another device nearby,
then lets the two devices sync a library directly (`peerStore`). It is described from the code in
`src/core/sync/p2p/{pairing,pairingV2,peerStore,signal}.ts` and `src/core/crypto/{kem,pqKem,kemWorker}.ts`.

Two protocols exist:

- **cursus-pair/1**, spoken by every build before this one: the WebRTC DTLS channel, then an HMAC proof of the
  pairing code. Its key exchange is the browser's classical ECDHE.
- **cursus-pair/2**, spoken between two devices of this version: cursus-pair/1's channel, plus a post-quantum key
  exchange inside it, bound into the proofs, and everything after the proofs encrypted under the keys it gives.

Pairing has no stored data: nothing here changes the sync format (`docs/sync-format.md`).

## Signals and channel

The host shows a pairing code (13 Crockford base32 symbols, 65 bits) and an offer; the guest enters both and
returns an answer. Offer and answer are the compact signal text of `signal.ts` (`C1|…`, 7 fields): the DTLS
certificate fingerprint (SHA-256, 32 bytes), ICE credentials and host candidates. Both protocols use the same
signals; an earlier build's decoder refuses any extra field, so no capability is announced there.

The channel is a negotiated, ordered WebRTC data channel (`cursus`, id 0). No STUN or TURN server is configured:
the devices must reach each other on the local network.

## Handshake messages

Every handshake message of cursus-pair/2 is a binary data channel message:
`0x43 0x50` (`CP`) | type (1 byte) | body. A message is read strictly: anything of another size or type is
refused.

| Type | Name | Body |
|---|---|---|
| 1 | `HELLO` | the highest protocol version the sender speaks (1 byte, `2`); a later build may add bytes after it |
| 2 | `KEY` | the host's KEM public key, a `pqbox-max` object (1671 bytes) |
| 3 | `CIPHERTEXT` | the guest's KEM ciphertext, a `pqbox-max` object (1671 bytes) |
| 4 | `FAIL` | a reason (1 byte): `1` = the sender could not run the KEM |
| 5 | `PROOF` | the sender's proof (32 bytes) |

This build's hello is the 4 bytes `43 50 01 02`. A hello with a version below 2 is refused; one with a higher
version (and bytes after it, 64 bytes in all at most) is accepted, both devices speak version 2, and the hello goes
into the transcript as it was received.

The KEM is pqbox's `pqbox-max` suite: ML-KEM-1024 combined with ECDH P-384, so the shared secret (32 bytes) holds
as long as either half does. The app runs it in a dedicated module Web Worker (`src/workers/kem.worker.ts`),
started on the first KEM operation and stopped once idle with no decapsulation key held: pqbox's WebAssembly is
fetched only when two devices of this version reach the key exchange, never with the page. The decapsulation key
never leaves the worker, the shared secret is transferred out of it (no copy left behind), and each operation that
gets no answer within 20 s stops the worker.

## Negotiation

Once the channel is open, each device of this version sends its `HELLO` first. Then the first message it receives
from the other device decides:

- **A `HELLO`**: the other device is of this version too. They speak cursus-pair/2. Having seen a hello, a device
  never falls back to cursus-pair/1: any failure from then on (a message of the wrong type or size, a text
  message, a failed proof, a `FAIL`, a timeout) stops the pairing.
- **Text**: the other device runs an earlier build, which sends its cursus-pair/1 proof as soon as the channel
  opens. This device checks that proof first, and only then sends its own. They speak cursus-pair/1, byte for
  byte as the earlier build does. The link says so (`protocol: 'cursus-pair/1'`, `quantumResistant: false`), and
  the *Pair a device* screen tells the user that this pairing is not quantum-resistant and that the other device
  should be updated.
- **Anything else**: the pairing stops.

An earlier build ignores binary messages until the proofs are done, and its `peerStore` drops binary messages
shorter than 6 bytes, so the 4-byte hello never disturbs it (`src/core/sync/p2p/pairingV1.test.ts` checks this
on the frozen code of that build, `tests/fixtures/v1-pairing`).

Because a device of this version never sends a cursus-pair/1 proof before it has checked one, two devices of this
version cannot be led into cursus-pair/1 by someone who does not know the code: neither of them would speak first.

The whole handshake must finish within 60 s of the channel opening (enough for two KEM operations in workers that
have to start); otherwise it stops with `timeout`. Until it is over, the other device is not trusted, and what it
sends is bounded: 32 MiB in all (whether read at once or queued, text counted in UTF-8 bytes), and, until its proof
has arrived, no message larger than the largest handshake message (1674 bytes, a KEM key or ciphertext). Anything
beyond stops the pairing with `protocol`.

## cursus-pair/2

```
host                                              guest
  HELLO  ──────────────────────────────────────▶
         ◀──────────────────────────────────────  HELLO
  (pk, sk) = KEM.keygen()
  KEY(pk) ─────────────────────────────────────▶
                                                  (ct, ss) = KEM.encapsulate(pk)
         ◀──────────────────────────────────────  CIPHERTEXT(ct)
  ss = KEM.decapsulate(sk, ct)
  derive keys                                     derive keys
  PROOF(host) ─────────────────────────────────▶
         ◀──────────────────────────────────────  PROOF(guest)
  check PROOF(guest)                              check PROOF(host)
  records (bundle, peerStore frames) ◀────────▶  records
```

If either device cannot run the KEM (pqbox did not load, its worker was blocked, stopped or stuck), it sends
`FAIL` and stops with `kem-unavailable`; the other device stops with `peer-kem-unavailable`. Nothing is sent in
clear, and neither falls back to cursus-pair/1.

### Browser baseline

cursus-pair/2 needs module Web Workers and WebAssembly compiled under the app's Content Security Policy
(`script-src 'wasm-unsafe-eval'`, `worker-src 'self'`): Safari 16 (iOS and iPadOS 16), Chrome and Edge 97,
Firefox 114, or later. pqbox's WebAssembly needs no SIMD. A browser below that baseline, or one where WebAssembly is
turned off, cannot pair with a device of this version: by design there is no fallback to cursus-pair/1 once both
devices have said hello. The Pair screen then says that the browser could not run the quantum-resistant exchange,
to reload Cursus, and if that does not help, to update the browser or the system.

### Transcript

`ctx(label, fields…)` is pqbox's context encoding: `UTF-8(label) | 0x00 | for each field: u32 big-endian length |
field`, so that no two different inputs give the same bytes.

```
transcript = ctx("cursus-pair/2/transcript",
                 offer fingerprint, answer fingerprint,   // 32 bytes each, from the signals
                 host HELLO, guest HELLO,                 // as sent and received, whole messages
                 KEM public key, KEM ciphertext)          // message bodies
th = SHA-256(transcript)
```

### Key schedule

HKDF-SHA-256 (WebCrypto), with:

- IKM = `ss | UTF-8(normalised pairing code)` (the 32-byte shared secret, then the 13 symbols);
- salt = `th`;
- info = `ctx("cursus-pair/2/key", UTF-8(label))`, one per key:

| Label | Key | Used by |
|---|---|---|
| `confirm` | HMAC-SHA-256, 256 bits | both proofs |
| `host->guest` | AES-256-GCM | records the host sends |
| `guest->host` | AES-256-GCM | records the guest sends |

Every derived key is a non-extractable `CryptoKey`; the shared secret and the IKM are erased once the keys exist,
and the decapsulation key once it was used (or the pairing stopped).

### Proofs

```
proof(role) = HMAC-SHA-256(confirm, ctx("cursus-pair/2/proof", UTF-8(role), th))    // role: "host" or "guest"
```

Each device sends its own proof and checks the other's (WebCrypto's constant-time verify). A wrong proof means
another code, or a channel on which something changed what the devices exchanged: the pairing stops with
`code-mismatch`, before anything else is sent.

### Records

Everything after the proofs is a record, one binary data channel message each:

```
record = AES-256-GCM(key of the direction,
                     iv  = 0x00000000 | u64 big-endian counter,
                     aad = ctx("cursus-pair/2/record", UTF-8("host->guest" | "guest->host")),
                     plaintext = type (1 byte) | payload)                    // ciphertext | 16-byte tag
```

| Type | Payload |
|---|---|
| 1 | a part of the bundle (UTF-8 JSON), more to come |
| 2 | the last part of the bundle |
| 3 | one `peerStore` frame |

Each direction has its own key and its own counter, from 0, one per record, so a nonce is never used twice under
a key (and the keys are new for every pairing). A record is at most 64 KiB (`MAX_FRAME`) on the wire: payloads are
at most 65 519 bytes, the bundle is split into as many records as it needs, and `peerStore` is told the smaller
frame size (`maxFrame`). A direction carries at most 2³² records.

A bundle (up to 16 MiB) is not handed to the channel at once: above 1 MiB buffered (being sealed or in the
channel's send buffer) the sender waits for the channel to drain to 256 KiB, as `peerStore` does, since browsers
close a data channel whose send buffer overflows (16 MiB in Chrome). `sendBundle` resolves once every record is
handed to the channel.

Records are opened strictly in order, each under the next expected counter: a record altered, repeated, reordered
or lost fails to open. The first record that fails closes the channel for good (fail closed): nothing received
after it is delivered, nor a bundle not yet asked for, and every pending `peerStore` request fails. A device holds
at most 16 MiB of bundles nobody asked for yet, and 64 MiB of frames before its `peerStore` listens.

The other device closing the channel is not a failure of the records: everything it sent before is still opened
and delivered, in order (a host may leave as soon as its bundle is handed to the channel), then the session ends
with `closed`; a bundle whose last part never came is not delivered. A device waits at most 60 s for a bundle it
asks for (`timeout`, and the link is closed), whichever protocol is spoken.

## cursus-pair/1

Kept exactly as earlier builds speak it, for pairing with them:

```
proof(role) = hex(HMAC-SHA-256(UTF-8(normalised code),
                               "cursus-pair/1|" role "|" hex(offer fingerprint) "|" hex(answer fingerprint)))
```

Each proof is a text message. Then the bundle is one text message (JSON), and `peerStore` frames are binary
messages, protected by DTLS only.

## Threat model

**Recording now, decrypting later.** Someone records the pairing on the local network and, once a quantum
computer exists, breaks the DTLS key exchange (ECDHE) and reads what it protected. Between two devices of this
version, that reveals the cursus-pair/2 handshake only: the hellos, the KEM public key and ciphertext, the proofs
and the encrypted records. The record keys come from the KEM's shared secret, which ML-KEM-1024 keeps from a
quantum computer; knowing the pairing code does not help without it. The bundle (destinations, OAuth grants,
keys) and every `peerStore` frame stay unreadable.

**An active attacker on the copy-paste.** Someone who swaps the offer or the answer while it is copied between
the devices ends each DTLS connection themselves. The two devices then see different fingerprints, and the
proofs, keyed by the code and bound to both fingerprints, the hellos and the KEM messages, fail on both sides:
nothing is handed over. A proof they obtain lets them test guesses of the 65-bit code offline, as in
cursus-pair/1.

**An active attacker on the channel** (who could alter DTLS records, for instance with a quantum computer at the
time of pairing). Swapping the KEM key or ciphertext, altering or stripping a hello, or answering a hello with a
cursus-pair/1 proof (even a right one) stops the pairing. Two devices of this version cannot be brought to
cursus-pair/1, since neither sends a cursus-pair/1 proof before checking one. An altered, repeated, reordered or
dropped record closes the session. Such an attacker can always stop a pairing (as by cutting the network); `FAIL`
is not authenticated for that reason only: it stops a pairing, it never lowers its protection.

**Not covered.**

- A browser below the baseline above cannot pair with a device of this version at all (no fallback).
- A device on an earlier build pairs with cursus-pair/1: the bundle and the library cross under DTLS only, and a
  recording of that pairing could be decrypted once a quantum computer exists. The app says so after pairing;
  updating the other device and pairing again is the remedy.
- Sizes, timing and addresses of the messages are not hidden.
- The pairing code is shown on screen: whoever reads it can pair.
- A compromised device, and the destinations themselves once paired (each provider's own TLS).
