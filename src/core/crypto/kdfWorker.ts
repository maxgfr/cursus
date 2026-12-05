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

/**
 * The worker side: answers each request with the derived key, or the error's name (never the passphrase). It always
 * answers: if the key cannot be posted back, it posts that error's name instead.
 */
export function serveArgon2id(scope: Port, argon2id: Argon2id): void {
  const nameOf = (err: unknown): string => (err instanceof Error ? err.name : 'Error')
  scope.addEventListener('message', (e: MessageEvent) => {
    const { id, passphrase, salt } = e.data as Request
    new Promise<Uint8Array>((resolve) => resolve(argon2id(passphrase, salt))).then(
      (key) => {
        try {
          scope.postMessage({ id, key } satisfies Reply, [key.buffer as ArrayBuffer])
        } catch (err) {
          scope.postMessage({ id, error: nameOf(err) } satisfies Reply)
        }
      },
      (err: unknown) => scope.postMessage({ id, error: nameOf(err) } satisfies Reply),
    )
  })
}

/**
 * The page side: one worker at a time, started on demand, stopped `idleMs` after its last answer. A request with no
 * answer after `timeoutMs` means the worker is stuck, and every request queued behind it would wait too: the worker
 * is stopped and every pending request rejects with `KdfError`; the next request starts a fresh worker.
 */
export function connectArgon2id(spawn: () => WorkerLike, idleMs = 2_000, timeoutMs = 60_000): Argon2id {
  let worker: WorkerLike | null = null
  let next = 1
  let idle: ReturnType<typeof setTimeout> | undefined
  const pending = new Map<
    number,
    { resolve(k: Uint8Array): void; reject(e: unknown): void; timer: ReturnType<typeof setTimeout> }
  >()

  const stop = (): void => {
    clearTimeout(idle)
    idle = undefined
    worker?.terminate()
    worker = null
  }
  const idleWhenDone = (): void => {
    clearTimeout(idle)
    if (pending.size === 0) idle = setTimeout(stop, idleMs)
  }
  const failAll = (why: string): void => {
    stop()
    const all = [...pending.values()]
    pending.clear()
    for (const p of all) {
      clearTimeout(p.timer)
      p.reject(new KdfError(why))
    }
  }
  const start = (): WorkerLike => {
    const w = spawn()
    w.addEventListener('message', (e) => {
      const reply = (e as MessageEvent).data as Reply
      const p = pending.get(reply.id)
      if (!p) return // a late answer to a request that already timed out
      pending.delete(reply.id)
      clearTimeout(p.timer)
      if ('key' in reply) p.resolve(reply.key)
      else p.reject(new KdfError(`Argon2id failed in its worker (${reply.error})`))
      idleWhenDone()
    })
    // A worker already stopped (timed out, replaced) never fails the requests of the one after it.
    w.addEventListener('error', () => {
      if (worker === w) failAll('The Argon2id worker stopped')
    })
    w.addEventListener('messageerror', () => {
      if (worker === w) failAll('The Argon2id worker sent an unreadable answer')
    })
    return w
  }

  return (passphrase, salt) =>
    new Promise<Uint8Array>((resolve, reject) => {
      clearTimeout(idle)
      idle = undefined
      let w: WorkerLike
      try {
        worker ??= start()
        w = worker
      } catch (e) {
        reject(new KdfError('The Argon2id worker could not start', { cause: e }))
        return
      }
      const id = next++
      const timer = setTimeout(() => failAll(`The Argon2id worker did not answer within ${timeoutMs} ms`), timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        w.postMessage({ id, passphrase, salt: new Uint8Array(salt) } satisfies Request)
      } catch (e) {
        pending.delete(id)
        clearTimeout(timer)
        reject(new KdfError('The Argon2id worker could not be reached', { cause: e }))
        idleWhenDone()
      }
    })
}
