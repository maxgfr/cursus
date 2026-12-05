/**
 * Builds the sealed-destination fixtures with the code of the last build that wrote only version-1 key files
 * (PBKDF2-SHA256, 600 000 iterations), through the app's own paths: `keyringFor`, `sealDestination`, the app
 * engine and `changePassword`'s `changePassphrase`. Seeded and on a virtual clock, so a rerun on that build gives
 * the same bytes. It was run once, at git 768446c; the files it wrote are frozen and never rewritten: a later
 * build that fails to read them is wrong, not the fixtures. `bun tests/fixtures/sealed-v1/build.ts` (that commit).
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as Y from 'yjs'
import { createAppEngine, type Host, keyringFor } from '../../../src/app/destinations'
import { createSealer, sealDestination } from '../../../src/core/crypto/sealer'
import { blobRef, blobStore } from '../../../src/core/log/blobs'
import { createLocalLog } from '../../../src/core/log/localLog'
import { shouldCapture } from '../../../src/core/log/origins'
import { createWorkspace } from '../../../src/core/model/workspace'
import { virtualClock } from '../../../src/core/ports/clock'
import { memoryLocks } from '../../../src/core/ports/locks'
import { seededRng } from '../../../src/core/ports/rng'
import { memoryStore } from '../../../src/core/storage/memoryStore'
import { MemoryBucket, memoryRemote } from '../../../src/core/sync/providers/memory'

export const FIRST_PASSPHRASE = 'fixture passphrase one'
export const SECOND_PASSPHRASE = 'fixture passphrase two'
export const COURSE_TITLE = 'Fixture pharmacology'
export const FILE_BYTES = new TextEncoder().encode('fixture file: a scanned page')

const here = dirname(new URL(import.meta.url).pathname)
const clock = virtualClock(1_700_000_000_000)
const bucket = new MemoryBucket(clock)
const store = memoryStore()
const locks = memoryLocks()
const rng = seededRng(4242, clock)
const log = createLocalLog({ store, locks, clock, rng })
const blobs = blobStore(store)
const doc = new Y.Doc()
doc.clientID = 4242
const writes: Promise<void>[] = []
doc.on('updateV2', (u: Uint8Array, origin: unknown) => {
  if (shouldCapture(origin)) writes.push(log.appendLocal(u))
})
const ws = createWorkspace(doc, { rng, clock, deviceId: await log.deviceId() })
const commit = async () => {
  await Promise.all(writes)
  await log.seal()
}
const host: Host = { store, log, clock, rng, seal: commit }
const engine = createAppEngine({ store, log, blobs, locks, clock, rng, doc, checkpointEvery: 0 })

// A plaintext backup with a course and a file, then sealed to a new prefix as Settings › Encryption does.
const course = ws.courses.create({ title: COURSE_TITLE })
const fileId = await blobs.put(FILE_BYTES, 'application/pdf')
ws.sources.create({ courseId: course, kind: 'pdf', title: 'Scan', blobId: blobRef(fileId) })
await commit()
const plain = engine.addDest({ remote: memoryRemote({ bucket, prefix: 'plain' }), id: 'plain' })
await engine.round(plain)

const target = memoryRemote({ bucket, prefix: 'sealed' })
const ring = keyringFor(host, 'sealed')
const keyFile = await ring.create(FIRST_PASSPHRASE)
const report = await sealDestination({
  source: memoryRemote({ bucket, prefix: 'plain' }),
  target,
  keyring: ring,
  sealer: createSealer(rng),
  keyFile,
})
if (!report.ok) throw new Error(`Sealing failed: ${JSON.stringify(report)}`)

// Then the sealed destination is synced, an edit sealed by the engine, and the passphrase changed.
const sealed = engine.addDest({ remote: target, id: 'sealed', sealed: true, keyring: ring })
ws.cards.create({ courseId: course, kind: 'basic' })
await commit()
await ring.learn([await ring.changePassphrase(FIRST_PASSPHRASE, SECOND_PASSPHRASE)])
const round = await engine.round(sealed)
if (engine.status().dests.find((d) => d.id === sealed)?.state !== 'ok') throw new Error('Sealed round failed')

const out = join(here, 'remote')
rmSync(out, { recursive: true, force: true })
for (const full of bucket.keys('sealed/')) {
  const key = full.slice('sealed/'.length)
  const body = bucket.read(full)
  if (!body) throw new Error(`Unreadable ${key}`)
  mkdirSync(dirname(join(out, key)), { recursive: true })
  writeFileSync(join(out, key), body)
}
console.log(
  JSON.stringify(
    {
      keyId: keyFile.keyId,
      keyFiles: (await ring.files()).map((f) => f.key),
      fileId,
      up: round.up,
      objects: bucket.keys('sealed/').length,
    },
    null,
    2,
  ),
)
