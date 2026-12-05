/**
 * Derives the key-encryption keys of version-2 key files (Argon2id through pqbox, 64 MiB) off the main thread. The
 * page talks to it with `connectArgon2id` (src/core/crypto/kdfWorker.ts). With the pairing KEM worker
 * (`kem.worker.ts`), this is the only place the page's code reaches pqbox, so its WebAssembly never enters the
 * page's bundle.
 */
import { argon2id } from '../core/crypto/argon2id'
import { serveArgon2id } from '../core/crypto/kdfWorker'

serveArgon2id(self, argon2id)
