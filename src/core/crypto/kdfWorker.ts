import { type Argon2id, KdfError } from './kdf'

/**
 * Argon2id off the page: the app runs it in a dedicated Web Worker (`src/workers/argon2id.worker.ts`), so 64 MiB
 * and a few hundred milliseconds of WebAssembly never block the interface. The worker is started on the first
 * derivation and stopped once idle, which returns its memory. Structural types, so tests join both sides with a
 * `MessageChannel`.
 */
interface Request {
  id: number
  passphrase: string
  salt: Uint8Array
}
type Reply = { id: number; key: Uint8Array } | { id: number; error: string }

interface Port {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void
}

export interface WorkerLike {
  postMessage(message: unknown): void
  addEventListener(type: 'message' | 'error' | 'messageerror', listener: (e: Event) => void): void
  terminate(): void
}

/** The worker side: answers each request with the derived key, or the error's name (never the passphrase). */
export function serveArgon2id(scope: Port, argon2id: Argon2id): void {
  scope.addEventListener('message', (e: MessageEvent) => {
    const { id, passphrase, salt } = e.data as Request
    argon2id(passphrase, salt).then(
      (key) => scope.postMessage({ id, key } satisfies Reply, [key.buffer as ArrayBuffer]),
      (err: unknown) => scope.postMessage({ id, error: err instanceof Error ? err.name : 'Error' } satisfies Reply),
    )
  })
}

/** The page side: one worker at a time, started on demand, stopped `idleMs` after its last answer. */
export function connectArgon2id(spawn: () => WorkerLike, idleMs = 2_000): Argon2id {
  let worker: WorkerLike | null = null
  let next = 1
  let idle: ReturnType<typeof setTimeout> | undefined
  const pending = new Map<number, { resolve(k: Uint8Array): void; reject(e: unknown): void }>()

  const stop = (): void => {
    worker?.terminate()
    worker = null
  }
  const failAll = (why: string): void => {
    stop()
    for (const p of pending.values()) p.reject(new KdfError(why))
    pending.clear()
  }
  const start = (): WorkerLike => {
    const w = spawn()
    w.addEventListener('message', (e) => {
      const reply = (e as MessageEvent).data as Reply
      const p = pending.get(reply.id)
      if (!p) return
      pending.delete(reply.id)
      if ('key' in reply) p.resolve(reply.key)
      else p.reject(new KdfError(`Argon2id failed in its worker (${reply.error})`))
      if (pending.size === 0) idle = setTimeout(stop, idleMs)
    })
    w.addEventListener('error', () => failAll('The Argon2id worker stopped'))
    w.addEventListener('messageerror', () => failAll('The Argon2id worker sent an unreadable answer'))
    return w
  }

  return (passphrase, salt) =>
    new Promise<Uint8Array>((resolve, reject) => {
      clearTimeout(idle)
      let w: WorkerLike
      try {
        worker ??= start()
        w = worker
      } catch (e) {
        reject(new KdfError('The Argon2id worker could not start', { cause: e }))
        return
      }
      const id = next++
      pending.set(id, { resolve, reject })
      w.postMessage({ id, passphrase, salt: new Uint8Array(salt) } satisfies Request)
    })
}
