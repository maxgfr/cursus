import type { Kem } from '../../src/core/crypto/kem'
import { serveKem, type WorkerLike } from '../../src/core/crypto/kemWorker'

/** The page and a KEM worker joined by a MessageChannel, as `new Worker` would; logs starts and stops. */
export function channelKemWorker(kem: Kem, log: string[] = []): () => WorkerLike {
  return () => {
    const { port1, port2 } = new MessageChannel()
    serveKem(port2, kem)
    port2.start()
    log.push('start')
    return {
      postMessage: (m) => port1.postMessage(m),
      addEventListener: (type, fn) => {
        if (type === 'message') port1.addEventListener('message', fn)
        port1.start()
      },
      terminate() {
        log.push('stop')
        port1.close()
        port2.close()
      },
    }
  }
}

/** A worker that takes every request and never answers (stuck WebAssembly, a lost message). */
export function silentKemWorker(log: string[] = []): () => WorkerLike {
  return () => {
    log.push('start')
    return {
      postMessage() {},
      addEventListener() {},
      terminate() {
        log.push('stop')
      },
    }
  }
}

/** `kem`, each operation answered `ms` later (a slow device, a worker that takes its time to start). */
export function slowKem(kem: Kem, ms: number): Kem {
  const later = () => new Promise((r) => setTimeout(r, ms))
  return {
    keygen: async () => {
      await later()
      return kem.keygen()
    },
    encapsulate: async (pk) => {
      await later()
      return kem.encapsulate(pk)
    },
  }
}
