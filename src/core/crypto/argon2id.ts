import { passwordDeriveKey } from 'pqbox'
import { ARGON2ID_V2, type Argon2id } from './kdf'

/**
 * Argon2id through pqbox (WebAssembly, instantiated when this module loads), with the costs of key envelope
 * version 2. Synchronous and memory-hungry (64 MiB): the app only calls it from `src/workers/argon2id.worker.ts`,
 * never on the page; tests call it directly.
 */
export const argon2id: Argon2id = async (passphrase, salt) =>
  passwordDeriveKey(passphrase, salt, {
    length: ARGON2ID_V2.length,
    mCost: ARGON2ID_V2.mCost,
    tCost: ARGON2ID_V2.tCost,
    pCost: ARGON2ID_V2.pCost,
  })
