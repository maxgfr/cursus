import { expect, type Page } from '@playwright/test'
import { loadReplica } from '../../src/app/workspaceContext.tsx'
import type { IdbKey, StoreName, WriteOp } from '../../src/core/contracts/ports.ts'
import type { ModelWorkspace } from '../../src/core/model/workspace.ts'
import { systemClock } from '../../src/core/ports/clock.ts'
import { memoryLocks } from '../../src/core/ports/locks.ts'
import { seededRng } from '../../src/core/ports/rng.ts'
import { memoryStore } from '../../src/core/storage/memoryStore.ts'

/** Read the committed rows, in one readonly transaction (a seal cannot move pending edits between reads). */
async function readRows(page: Page, stores: StoreName[], key?: IdbKey): Promise<WriteOp[]> {
  return page.evaluate(
    ({ names, key }) =>
      new Promise<WriteOp[]>((resolve, reject) => {
        const open = indexedDB.open('cursus-v1')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const tx = db.transaction(names, 'readonly')
          const reads = names.map((name) => {
            const store = tx.objectStore(name)
            return { name, keys: store.getAllKeys(key), values: store.getAll(key) }
          })
          tx.oncomplete = () => {
            db.close()
            resolve(
              reads.flatMap(({ name, keys, values }) =>
                keys.result.map((key, i) => ({ put: name, key: key as IdbKey, value: values.result[i] })),
              ),
            )
          }
          tx.onabort = () => {
            db.close()
            reject(tx.error)
          }
        }
      }),
    { names: stores, key },
  )
}

/** Inspect only durable library state using the normal replay path, never the live workspace or a second writer. */
export async function persisted<T>(page: Page, read: (ws: ModelWorkspace) => T): Promise<T> {
  const store = { ...memoryStore(), close() {}, dispose() {} }
  await store.commit(await readRows(page, ['pending', 'segments', 'snapshot']))
  const { ws, doc } = await loadReplica({
    store,
    locks: memoryLocks(),
    clock: systemClock,
    rng: seededRng(1),
    readReplays: async () => null,
  })
  try {
    return read(ws)
  } finally {
    doc.destroy()
  }
}

function routeId(page: Page, kind: 'card' | 'source'): string {
  const path = new URL(page.url()).hash.split('?')[0] ?? ''
  const prefix = `#/${kind}/`
  if (!path.startsWith(prefix) || path === prefix) throw new Error(`Expected a ${kind} editor, got ${path}`)
  return decodeURIComponent(path.slice(prefix.length))
}

/** The source's complete text is on disk, not merely its latest keystrokes visible in the editor. */
export async function expectSourcePersisted(page: Page, body: string) {
  const id = routeId(page, 'source')
  await expect
    .poll(() => persisted(page, (ws) => (ws.sources.get(id) ? ws.text({ id, field: 'body' }).toString() : null)))
    .toBe(body)
}

/** The debounced device-only card draft has committed, even on a busy browser. */
export async function expectCardDraftPersisted(page: Page, front: string) {
  const key = `draft:card:${routeId(page, 'card')}`
  await expect.poll(async () => (await readRows(page, ['kv'], key))[0]).toMatchObject({ value: { fields: { front } } })
}
