import { describe, expect, test } from 'bun:test'
import { argon2id } from './argon2id'
import { type Argon2id, KdfError } from './kdf'
import { connectArgon2id, serveArgon2id, type WorkerLike } from './kdfWorker'

/** The page and a worker joined by a MessageChannel, as `new Worker` would; counts starts and stops. */
function channelWorker(serve: Argon2id, log: string[]): () => WorkerLike {
  return () => {
    const { port1, port2 } = new MessageChannel()
    serveArgon2id(port2, serve)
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
function silentWorker(log: string[]): () => WorkerLike {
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

const salt = new Uint8Array(16).fill(7)

describe('Argon2id in a worker', () => {
  test('gives what the direct derivation gives, starts on demand and stops once idle', async () => {
    const log: string[] = []
    const remote = connectArgon2id(channelWorker(argon2id, log), 10)
    expect(log).toEqual([])
    const [a, b] = await Promise.all([remote('correct horse', salt), remote('battery staple', salt)])
    expect(a).toEqual(await argon2id('correct horse', salt))
    expect(b).toEqual(await argon2id('battery staple', salt))
    expect(log).toEqual(['start'])
    await Bun.sleep(50)
    expect(log).toEqual(['start', 'stop'])
    expect(await remote('correct horse', salt)).toEqual(a)
    expect(log).toEqual(['start', 'stop', 'start'])
  }, 60_000)

  test('a failure in the worker is a KdfError carrying the error name only', async () => {
    const log: string[] = []
    const remote = connectArgon2id(
      channelWorker(async () => {
        throw new RangeError('secret passphrase must not leak')
      }, log),
      10,
    )
    const err = await remote('secret passphrase', salt).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(KdfError)
    expect(String((err as Error).message)).toContain('RangeError')
    expect(String((err as Error).message)).not.toContain('secret')
  })

  test('a worker that cannot start, or dies, rejects with KdfError', async () => {
    const cannot = connectArgon2id(() => {
      throw new Error('blocked by CSP')
    })
    await expect(cannot('p', salt)).rejects.toBeInstanceOf(KdfError)
    let fail: ((e: Event) => void) | null = null
    const dying = connectArgon2id(() => ({
      postMessage: () => queueMicrotask(() => fail?.(new Event('error'))),
      addEventListener: (type, fn) => {
        if (type === 'error') fail = fn
      },
      terminate() {},
    }))
    await expect(dying('p', salt)).rejects.toBeInstanceOf(KdfError)
  })

  test('a worker that never answers: every pending request rejects with KdfError and the worker is stopped', async () => {
    const log: string[] = []
    const remote = connectArgon2id(silentWorker(log), 10, 20)
    const [a, b] = await Promise.all([
      remote('secret passphrase', salt).catch((e: unknown) => e),
      remote('other passphrase', salt).catch((e: unknown) => e),
    ])
    for (const err of [a, b]) {
      expect(err).toBeInstanceOf(KdfError)
      expect(String((err as Error).message)).not.toContain('secret')
    }
    expect(log).toEqual(['start', 'stop'])
    await Bun.sleep(30) // no idle timer left to stop a worker again
    expect(log).toEqual(['start', 'stop'])
  })

  test('after a timeout, the next request starts a new worker and succeeds', async () => {
    const log: string[] = []
    const fake: Argon2id = async (p) => new Uint8Array(32).fill(p.length)
    const spawns = [silentWorker(log), channelWorker(fake, log)]
    const remote = connectArgon2id(() => (spawns.shift() as () => WorkerLike)(), 10, 50)
    await expect(remote('stuck', salt)).rejects.toBeInstanceOf(KdfError)
    expect(log).toEqual(['start', 'stop'])
    expect(await remote('answered', salt)).toEqual(new Uint8Array(32).fill(8))
    expect(log).toEqual(['start', 'stop', 'start'])
    await Bun.sleep(30)
    expect(log).toEqual(['start', 'stop', 'start', 'stop'])
  })

  test('a key the worker cannot post back still gets an answer: the error name, never the passphrase', async () => {
    let toPage: ((e: Event) => void) | null = null
    let toWorker: ((e: MessageEvent) => void) | null = null
    const sent: unknown[] = []
    serveArgon2id(
      {
        postMessage(message, transfer) {
          if (transfer) throw new DOMException('cannot transfer', 'DataCloneError')
          sent.push(message)
          toPage?.(new MessageEvent('message', { data: message }))
        },
        addEventListener: (_type, fn) => {
          toWorker = fn
        },
      },
      async () => new Uint8Array(32),
    )
    const remote = connectArgon2id(
      () => ({
        postMessage: (m) => toWorker?.(new MessageEvent('message', { data: m })),
        addEventListener: (type, fn) => {
          if (type === 'message') toPage = fn
        },
        terminate() {},
      }),
      10,
      50,
    )
    const err = await remote('secret passphrase', salt).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(KdfError)
    expect(String((err as Error).message)).toContain('DataCloneError')
    expect(sent).toEqual([{ id: 1, error: 'DataCloneError' }])
    expect(JSON.stringify(sent)).not.toContain('secret')
  })

  test('the real worker file derives the same key', async () => {
    const remote = connectArgon2id(
      () => new Worker(new URL('../../workers/argon2id.worker.ts', import.meta.url), { type: 'module' }) as WorkerLike,
      10,
    )
    expect(await remote('correct horse', salt)).toEqual(await argon2id('correct horse', salt))
  }, 60_000)
})
