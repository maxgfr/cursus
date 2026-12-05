/**
 * The key encapsulation mechanism of nearby-device pairing (cursus-pair/2): pqbox's `pqbox-max` KEM, ML-KEM-1024
 * combined with ECDH P-384, so the shared secret holds as long as either half does. Keys and ciphertexts are pqbox
 * objects (6-byte `PQB` header). This module holds only types and sizes: the app runs pqbox in a worker
 * (`kemWorker.ts`), tests call `pqKem.ts` directly.
 */

/** Serialized `pqbox-max` KEM public key, in bytes. */
export const KEM_PUBLIC_KEY_BYTES = 1671
/** Serialized `pqbox-max` KEM ciphertext, in bytes. */
export const KEM_CIPHERTEXT_BYTES = 1671
/** Shared secret, in bytes. */
export const KEM_SHARED_SECRET_BYTES = 32

/**
 * `unavailable`: the KEM could not run on this device (pqbox did not load, its worker was blocked, stopped or
 * stuck). `invalid`: pqbox refused what it was given (a malformed key or ciphertext).
 */
export class KemError extends Error {
  constructor(
    readonly reason: 'unavailable' | 'invalid',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'KemError'
  }
}

/** A decapsulation key that never leaves the KEM's side; only its public half is handed out. */
export interface KemKeyPair {
  readonly publicKey: Uint8Array
  /** Recovers the shared secret, then erases the decapsulation key: a key pair decapsulates once. */
  decapsulate(ciphertext: Uint8Array): Promise<Uint8Array>
  /** Erases the decapsulation key without using it (a pairing that stopped early). */
  dispose(): void
}

export interface Kem {
  keygen(): Promise<KemKeyPair>
  encapsulate(publicKey: Uint8Array): Promise<{ ciphertext: Uint8Array; sharedSecret: Uint8Array }>
}
