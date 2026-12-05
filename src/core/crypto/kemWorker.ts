import { type Kem, KemError, type KemKeyPair } from './kem'

/**
 * The pairing KEM off the page: the app runs pqbox in a dedicated Web Worker (`src/workers/kem.worker.ts`), so its
 * WebAssembly never enters the page's bundle and is compiled where browsers allow it. Decapsulation keys stay in the
 * worker: the page only ever holds a number naming one. The worker starts on the first request and stops once idle
 * with no key held. Structural types, so tests join both sides with a `MessageChannel`.
 */
type Request =
  | { id: number; op: 'keygen' }
  | { id: number; op: 'decapsulate'; key: number; ciphertext: Uint8Array }
  | { id: number; op: 'encapsulate'; publicKey: Uint8Array }
  | { id: number; op: 'dispose'; key: number }

/** A request before it gets its id. */
type Unsent = Request extends infer R ? (R extends Request ? Omit<R, 'id'> : never) : never

type Reply =
  | { id: number; key: number; publicKey: Uint8Array }
  | { id: number; sharedSecret: Uint8Array }
  | { id: number; ciphertext: Uint8Array; sharedSecret: Uint8Array }
  | { id: number; disposed: true }
  | { id: number; error: string; invalid: boolean }

interface Port {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void
}

export interface WorkerLike {
  postMessage(message: unknown): void
  addEventListener(type: 'message' | 'error' | 'messageerror', listener: (e: Event) => void): void
  terminate(): void
}

/** A fresh copy whose buffer can be transferred; the original is erased. */
function detach(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes)
  bytes.fill(0)
  return copy
}

/**
 * The worker side: holds the decapsulation keys it generated, answers every request (with the error's name and
 * whether pqbox refused the input, never key material), and transfers shared secrets so no copy stays behind.
 */
export function serveKem(scope: Port, kem: Kem): void {
  const held = new Map<number, KemKeyPair>()
  let nextKey = 1
  const nameOf = (err: unknown): string => (err instanceof Error ? err.name : 'Error')
  const answer = async (r: Request): Promise<[Reply, Transferable[]]> => {
    switch (r.op) {
      case 'keygen': {
        const pair = await kem.keygen()
        const key = nextKey++
        held.set(key, pair)
        return [{ id: r.id, key, publicKey: pair.publicKey }, []]
      }
      case 'decapsulate': {
        const pair = held.get(r.key)
        held.delete(r.key)
        if (!pair) throw new Error('Unknown decapsulation key')
        const sharedSecret = detach(await pair.decapsulate(r.ciphertext))
        return [{ id: r.id, sharedSecret }, [sharedSecret.buffer]]
      }
      case 'encapsulate': {
        const { ciphertext, sharedSecret } = await kem.encapsulate(r.publicKey)
        const secret = detach(sharedSecret)
        return [{ id: r.id, ciphertext, sharedSecret: secret }, [secret.buffer]]
      }
      case 'dispose':
        held.get(r.key)?.dispose()
        held.delete(r.key)
        return [{ id: r.id, disposed: true }, []]
      default:
        throw new TypeError('Unknown KEM request')
    }
  }
  scope.addEventListener('message', (e: MessageEvent) => {
    const r = e.data as Request
    answer(r).then(
      ([reply, transfer]) => {
        try {
          scope.postMessage(reply, transfer)
        } catch (err) {
          scope.postMessage({ id: r.id, error: nameOf(err), invalid: false } satisfies Reply)
        }
      },
      (err: unknown) =>
        scope.postMessage({
          id: r.id,
          error: nameOf(err),
          invalid: err instanceof KemError && err.reason === 'invalid',
        } satisfies Reply),
    )
  })
}

type Pending = { resolve(r: Reply): void; reject(e: unknown): void; timer: ReturnType<typeof setTimeout> }

/**
 * The page side: one worker at a time, started on demand, stopped `idleMs` after its last answer once it holds no
 * key. A request with no answer after `timeoutMs` stops the worker: every pending request rejects with an
 * `unavailable` `KemError`, and so does any key pair it held.
 */
export function connectKem(spawn: () => WorkerLike, idleMs = 2_000, timeoutMs = 20_000): Kem {
  let worker: WorkerLike | null = null
  let generation = 0
  let next = 1
  let keysHeld = 0
  let idle: ReturnType<typeof setTimeout> | undefined
  const pending = new Map<number, Pending>()

  const stop = (): void => {
    clearTimeout(idle)
    idle = undefined
    worker?.terminate()
    worker = null
    keysHeld = 0
    generation++
  }
  const idleWhenDone = (): void => {
    clearTimeout(idle)
    if (pending.size === 0 && keysHeld === 0) idle = setTimeout(stop, idleMs)
  }
  const failAll = (why: string): void => {
    stop()
    const all = [...pending.values()]
    pending.clear()
    for (const p of all) {
      clearTimeout(p.timer)
      p.reject(new KemError('unavailable', why))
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
      if ('error' in reply)
        p.reject(
          new KemError(reply.invalid ? 'invalid' : 'unavailable', `The KEM failed in its worker (${reply.error})`),
        )
      else {
        // Counted here, before the idle check: a worker holding a decapsulation key must not stop while the other
        // device takes its time to answer.
        if ('key' in reply) keysHeld++
        p.resolve(reply)
      }
      idleWhenDone()
    })
    // A worker already stopped (timed out, replaced) never fails the requests of the one after it.
    w.addEventListener('error', () => {
      if (worker === w) failAll('The KEM worker stopped')
    })
    w.addEventListener('messageerror', () => {
      if (worker === w) failAll('The KEM worker sent an unreadable answer')
    })
    return w
  }

  const request = (message: Unsent): Promise<Reply> =>
    new Promise<Reply>((resolve, reject) => {
      clearTimeout(idle)
      idle = undefined
      let w: WorkerLike
      try {
        worker ??= start()
        w = worker
      } catch (e) {
        reject(new KemError('unavailable', 'The KEM worker could not start', { cause: e }))
        return
      }
      const id = next++
      const timer = setTimeout(() => failAll(`The KEM worker did not answer within ${timeoutMs} ms`), timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        w.postMessage({ ...message, id })
      } catch (e) {
        pending.delete(id)
        clearTimeout(timer)
        reject(new KemError('unavailable', 'The KEM worker could not be reached', { cause: e }))
        idleWhenDone()
      }
    })

  return {
    async keygen() {
      const reply = (await request({ op: 'keygen' })) as Extract<Reply, { key: number }>
      const gen = generation
      const key = reply.key
      let live = true
      const release = (): boolean => {
        if (!live) return false
        live = false
        if (gen === generation) keysHeld--
        return gen === generation
      }
      return {
        publicKey: reply.publicKey,
        async decapsulate(ciphertext) {
          if (!release()) throw new KemError('unavailable', 'The KEM worker stopped and lost the decapsulation key')
          const r = (await request({ op: 'decapsulate', key, ciphertext: new Uint8Array(ciphertext) })) as Extract<
            Reply,
            { sharedSecret: Uint8Array }
          >
          return r.sharedSecret
        },
        dispose() {
          if (release()) request({ op: 'dispose', key }).catch(() => undefined)
        },
      }
    },
    async encapsulate(publicKey) {
      const r = (await request({ op: 'encapsulate', publicKey: new Uint8Array(publicKey) })) as Extract<
        Reply,
        { ciphertext: Uint8Array }
      >
      return { ciphertext: r.ciphertext, sharedSecret: r.sharedSecret }
    },
  }
}
