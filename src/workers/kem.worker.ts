/**
 * The KEM of nearby-device pairing (pqbox-max: ML-KEM-1024 + ECDH P-384) off the main thread. The page talks to it
 * with `connectKem` (src/core/crypto/kemWorker.ts); decapsulation keys never leave this worker. With the Argon2id
 * worker, this is the only place the page's code reaches pqbox, so its WebAssembly never enters the page's bundle.
 */
import { serveKem } from '../core/crypto/kemWorker'
import { pqKem } from '../core/crypto/pqKem'

serveKem(self, pqKem)
