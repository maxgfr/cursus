/**
 * Why a pairing stopped. Its own module, free of dependencies, so the screens can tell the reasons apart without
 * loading the pairing code.
 *
 * - `code-format`: the typed code is not 13 letters or digits.
 * - `signal`: the invitation or reply text is not what was expected.
 * - `open`: the channel between the devices did not open.
 * - `closed`: the channel closed before the pairing finished.
 * - `code-mismatch`: the other device's proof is wrong (another code, or something between the devices changed what
 *   they exchanged).
 * - `protocol`: a message was malformed, unexpected, too large, altered, repeated, reordered or lost.
 * - `timeout`: the other device stopped answering during the handshake, or before its bundle was whole.
 * - `kem-unavailable`: this device could not run the quantum-resistant key exchange the other device asked for.
 * - `peer-kem-unavailable`: the other device could not.
 */
export type PairingErrorCode =
  | 'code-format'
  | 'signal'
  | 'open'
  | 'closed'
  | 'code-mismatch'
  | 'protocol'
  | 'timeout'
  | 'kem-unavailable'
  | 'peer-kem-unavailable'

export class PairingError extends Error {
  constructor(
    message: string,
    readonly code: PairingErrorCode = 'signal',
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'PairingError'
  }
}
