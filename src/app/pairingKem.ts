import { connectKem } from '../core/crypto/kemWorker'

/**
 * The KEM pairing uses (cursus-pair/2), in a Web Worker started when two new devices reach the key exchange and
 * stopped once idle: pqbox's WebAssembly is fetched only then, never with the page.
 */
export const workerKem = connectKem(
  () => new Worker(new URL('../workers/kem.worker.ts', import.meta.url), { type: 'module', name: 'cursus-kem' }),
)
