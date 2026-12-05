import { describe, expect, test } from 'bun:test'
import { channelKemWorker, silentKemWorker } from '../../../tests/support/kemWorker'
import { KEM_CIPHERTEXT_BYTES, KEM_PUBLIC_KEY_BYTES, type Kem, KemError } from './kem'
import { connectKem, serveKem, type WorkerLike } from './kemWorker'
import { pqKem } from './pqKem'

describe('the pairing KEM in a worker', () => {
  test('agrees with pqbox, starts on demand and stops once idle with no key held', async () => {
    const log: string[] = []
    const kem = connectKem(channelKemWorker(pqKem, log), 10)
    expect(log).toEqual([])
    const pair = await kem.keygen()
    expect(pair.publicKey.length).toBe(KEM_PUBLIC_KEY_BYTES)
    const sealed = await kem.encapsulate(pair.publicKey)
    expect(sealed.ciphertext.length).toBe(KEM_CIPHERTEXT_BYTES)
    expect(await pair.decapsulate(sealed.ciphertext)).toEqual(sealed.sharedSecret)
    expect(log).toEqual(['start'])
    await Bun.sleep(50)
    expect(log).toEqual(['start', 'stop'])
  })

  test('a worker holding a decapsulation key does not stop while the other device takes its time', async () => {
    const log: string[] = []
    const kem = connectKem(channelKemWorker(pqKem, log), 10)
    const pair = await kem.keygen()
    await Bun.sleep(60) // far beyond idleMs: the key must still be there
    expect(log).toEqual(['start'])
    const sealed = await pqKem.encapsulate(pair.publicKey)
    expect(await pair.decapsulate(sealed.ciphertext)).toEqual(sealed.sharedSecret)
    await Bun.sleep(50)
    expect(log).toEqual(['start', 'stop'])
  })

  test('a key pair decapsulates once; a disposed one never; the worker then stops', async () => {
    const log: string[] = []
    const kem = connectKem(channelKemWorker(pqKem, log), 10)
    const once = await kem.keygen()
    const sealed = await pqKem.encapsulate(once.publicKey)
    await once.decapsulate(sealed.ciphertext)
    expect(await once.decapsulate(sealed.ciphertext).catch((e: unknown) => e)).toBeInstanceOf(KemError)
    const dropped = await kem.keygen()
    dropped.dispose()
    expect(await dropped.decapsulate(sealed.ciphertext).catch((e: unknown) => e)).toBeInstanceOf(KemError)
    await Bun.sleep(50)
    expect(log.at(-1)).toBe('stop')
  })

  test('input pqbox refuses is `invalid`; the worker keeps serving', async () => {
    const kem = connectKem(channelKemWorker(pqKem), 10)
    expect(await kem.encapsulate(new Uint8Array(KEM_PUBLIC_KEY_BYTES)).catch((e: unknown) => e)).toMatchObject({
      reason: 'invalid',
    })
    const pair = await kem.keygen()
    expect(await pair.decapsulate(new Uint8Array(12)).catch((e: unknown) => e)).toMatchObject({ reason: 'invalid' })
    expect((await kem.keygen()).publicKey.length).toBe(KEM_PUBLIC_KEY_BYTES)
  })

  test('a worker that never answers: every pending request is `unavailable`, the worker is stopped', async () => {
    const log: string[] = []
    const kem = connectKem(silentKemWorker(log), 10, 20)
    const [a, b] = await Promise.all([
      kem.keygen().catch((e: unknown) => e),
      kem.encapsulate(new Uint8Array(KEM_PUBLIC_KEY_BYTES)).catch((e: unknown) => e),
    ])
    for (const err of [a, b]) expect(err).toMatchObject({ name: 'KemError', reason: 'unavailable' })
    expect(log).toEqual(['start', 'stop'])
    await Bun.sleep(30)
    expect(log).toEqual(['start', 'stop'])
  })

  test('a stuck worker is replaced; a key it held is lost and says so (`unavailable`)', async () => {
    const log: string[] = []
    const stuck: Kem = { keygen: () => pqKem.keygen(), encapsulate: () => new Promise(() => undefined) }
    const spawns = [channelKemWorker(stuck, log), channelKemWorker(pqKem, log)]
    const kem = connectKem(() => (spawns.shift() as () => WorkerLike)(), 10, 50)
    const pair = await kem.keygen()
    expect(await kem.encapsulate(pair.publicKey).catch((e: unknown) => e)).toMatchObject({ reason: 'unavailable' })
    expect(log).toEqual(['start', 'stop'])
    const sealed = await pqKem.encapsulate(pair.publicKey)
    expect(await pair.decapsulate(sealed.ciphertext).catch((e: unknown) => e)).toMatchObject({ reason: 'unavailable' })
    // The next request starts a fresh worker, which serves.
    const fresh = await kem.keygen()
    const again = await kem.encapsulate(fresh.publicKey)
    expect(await fresh.decapsulate(again.ciphertext)).toEqual(again.sharedSecret)
    expect(log).toEqual(['start', 'stop', 'start'])
  })

  test('a worker that cannot start, or dies, is `unavailable`', async () => {
    const cannot = connectKem(() => {
      throw new Error('blocked by CSP')
    })
    expect(await cannot.keygen().catch((e: unknown) => e)).toMatchObject({ reason: 'unavailable' })
    let fail: ((e: Event) => void) | null = null
    const dying = connectKem(() => ({
      postMessage: () => queueMicrotask(() => fail?.(new Event('error'))),
      addEventListener: (type, fn) => {
        if (type === 'error') fail = fn
      },
      terminate() {},
    }))
    expect(await dying.encapsulate(new Uint8Array(KEM_PUBLIC_KEY_BYTES)).catch((e: unknown) => e)).toMatchObject({
      reason: 'unavailable',
    })
  })

  test('the worker always answers: an answer it cannot post becomes the error name, never key material', async () => {
    const sent: unknown[] = []
    const worker: { receive?: (e: MessageEvent) => void } = {}
    serveKem(
      {
        postMessage(message, transfer) {
          if (transfer && transfer.length > 0) throw new DOMException('cannot transfer', 'DataCloneError')
          sent.push(message)
        },
        addEventListener: (_type, fn) => {
          worker.receive = fn
        },
      },
      pqKem,
    )
    const pair = await pqKem.keygen()
    worker.receive?.(new MessageEvent('message', { data: { id: 7, op: 'encapsulate', publicKey: pair.publicKey } }))
    worker.receive?.(new MessageEvent('message', { data: { id: 8, op: 'nonsense' } }))
    while (sent.length < 2) await Bun.sleep(1)
    expect(sent).toContainEqual({ id: 7, error: 'DataCloneError', invalid: false })
    expect(sent).toContainEqual({ id: 8, error: 'TypeError', invalid: false })
  })

  test('the real worker file runs the KEM', async () => {
    const kem = connectKem(
      () => new Worker(new URL('../../workers/kem.worker.ts', import.meta.url), { type: 'module' }) as WorkerLike,
      10,
    )
    const pair = await kem.keygen()
    const sealed = await pqKem.encapsulate(pair.publicKey)
    expect(await pair.decapsulate(sealed.ciphertext)).toEqual(sealed.sharedSecret)
  }, 60_000)
})
