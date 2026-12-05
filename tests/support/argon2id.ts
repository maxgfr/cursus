import { passwordDeriveKey } from 'pqbox'
import { ARGON2ID_V2, type Argon2id } from '../../src/core/crypto/kdf'

/**
 * Argon2id through pqbox with the smallest costs it accepts, for the simulations, as `PBKDF2_TEST_ITERATIONS` is for
 * version 1: same code path, a few hundred times faster. Version-2 key files are only ever read with
 * `ARGON2ID_V2`; tests of the format itself use the real `argon2id` (src/core/crypto/argon2id.ts).
 */
export const cheapArgon2id: Argon2id = async (passphrase, salt) =>
  passwordDeriveKey(passphrase, salt, { length: ARGON2ID_V2.length, mCost: 8, tCost: 1, pCost: 1 })
