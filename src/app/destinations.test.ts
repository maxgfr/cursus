import { describe, expect, test } from 'bun:test'
import { codec as v1Codec } from '../../tests/fixtures/v1-reader/codec'
import { argon2id } from '../core/crypto/argon2id'
import { blobRef } from '../core/log/blobs'
import { blobKey, bmanKey, parseKey } from '../core/log/codec'
import { addPhoto } from '../core/model/photos'
import { memoryLocks } from '../core/ports/locks'
import { seededRng } from '../core/ports/rng'
import { DEVICE_ENTRY, readDeviceState, sealDeviceState } from '../core/storage/deviceState'
import { createSyncEngine } from '../core/sync/engine'
import { device, world } from '../core/sync/harness.test'
import { DirImportStore } from '../core/sync/providers/dirImport'
import { zipStore } from '../core/sync/providers/zip'
import type { SyncScheduler } from '../core/sync/scheduler'
import { loadCatalog } from '../i18n/index.ts'
import {
  absorb,
  bootDestinations,
  commit,
  createAppEngine,
  DestinationError,
  type DestRecord,
  exportBackup,
  type Host,
  keyringFor,
  listRecords,
  restoreDevice,
  saveRecord,
  sealable,
  sealedPrefix,
  vault,
} from './destinations.ts'

async function setup(seed = 1) {
  const w = world(seed)
  const d = await device(seed, w.clock)
  const rng = seededRng(seed + 100, w.clock)
  const host: Host = { store: d.store, log: d.log, clock: w.clock, rng, seal: () => d.commit() }
  const parts = { store: d.store, log: d.log, blobs: d.blobs, locks: memoryLocks(), clock: w.clock, rng, doc: d.doc }
  return { w, d, host, parts, engine: createAppEngine({ ...parts, checkpointEvery: 0 }) }
}

const scheduler = (): SyncScheduler & { triggers: string[] } => {
  const triggers: string[] = []
  return {
    triggers,
    start() {},
    stop() {},
    trigger(r) {
      triggers.push(r)
    },
    whenIdle: async () => {},
    failures: () => 0,
  }
}

describe('sealed destinations', () => {
  test('the app engine seals uploads to a sealed destination once its key is unlocked', async () => {
    const { w, d, host, engine } = await setup()
    const ring = keyringFor(host, 'sealed-1')
    await ring.create('correct horse battery')
    const id = engine.addDest({ remote: w.remote(), id: 'sealed-1', sealed: true, keyring: ring })
    d.ws.courses.create({ title: 'Toxicology' })
    await d.commit()
    const r = await engine.round(id)
    expect(r.up).toBeGreaterThan(0)
    const st = engine.status().dests.find((x) => x.id === id)
    expect(st?.state).toBe('ok')
    // Every data object went up sealed (CRSE), never in the clear.
    const remote = w.remote()
    for await (const e of remote.list('')) {
      const kind = parseKey(e.key)?.kind
      if (kind !== 'seg') continue
      const body = (await remote.get(e)) as Uint8Array
      expect(new TextDecoder().decode(body.slice(0, 4))).toBe('CRSE')
    }
  })

  test('an engine without a sealer cannot sync a sealed destination (the bug this guards)', async () => {
    const { w, d, host, parts } = await setup(2)
    const plain = createSyncEngine({ ...parts, checkpointEvery: 0 })
    const ring = keyringFor(host, 'sealed-2')
    await ring.create('correct horse battery')
    const id = plain.addDest({ remote: w.remote(), id: 'sealed-2', sealed: true, keyring: ring })
    d.ws.courses.create({ title: 'x' })
    await d.commit()
    await plain.round(id)
    expect(plain.status().dests.find((x) => x.id === id)?.state).toBe('needs-passphrase')
  })

  test('a locked key surfaces needs-passphrase', async () => {
    const { w, d, host, engine } = await setup(3)
    const ring = keyringFor(host, 'sealed-3')
    await ring.create('correct horse battery')
    await ring.lock()
    const id = engine.addDest({ remote: w.remote(), id: 'sealed-3', sealed: true, keyring: ring })
    d.ws.courses.create({ title: 'x' })
    await d.commit()
    await engine.round(id)
    expect(engine.status().dests.find((x) => x.id === id)?.state).toBe('needs-passphrase')
  })
})

describe('what can be encrypted', () => {
  test('a destination whose encrypted copy is on this device already is not offered again', async () => {
    const { host, engine } = await setup(20)
    const s3 = { kind: 's3', id: '', label: 'b', endpoint: 'http://localhost:9000', region: 'us-east-1' } as const
    const at = { ...s3, bucket: 'b', prefix: 'cursus', accessKeyId: 'k', secretAccessKey: 's' }
    const plain = await commit(host, engine, at)
    const other = await commit(host, engine, { ...at, bucket: 'c' })
    expect(sealable([plain, other]).map((r) => r.id)).toEqual([plain.id, other.id])
    const copy = await commit(host, engine, { ...at, prefix: sealedPrefix(at), sealed: true })
    expect(sealable([plain, other, copy]).map((r) => r.id)).toEqual([other.id])
  })
})

describe('boot', () => {
  const s3: DestRecord = {
    kind: 's3',
    id: '',
    label: 'bucket · localhost:9000',
    endpoint: 'http://localhost:9000',
    region: 'us-east-1',
    bucket: 'bucket',
    prefix: 'cursus',
    accessKeyId: 'k',
    secretAccessKey: 's',
  }

  test('every remembered destination rejoins the engine at boot, and a round is asked for', async () => {
    const { host, engine } = await setup(4)
    await saveRecord(host, { ...s3, id: 'dest-a' })
    await saveRecord(host, { ...s3, id: 'dest-b', paused: true })
    const sched = scheduler()
    expect(await bootDestinations(host, engine, sched, null)).toBeNull()
    expect(engine.destIds().sort()).toEqual(['dest-a', 'dest-b'])
    expect(sched.triggers).toContain('manual')
  })

  test('an OAuth return with nothing pending is a no-op; a failed exchange is reported, not thrown', async () => {
    const { host, engine } = await setup(5)
    expect(await bootDestinations(host, engine, scheduler(), 'oauth:none')).toBeNull()
    await host.store.commit([{ put: 'kv', key: 'oauth:st', value: { params: { state: 'st' }, receivedAt: 0 } }])
    const { saveDraft } = await import('./destinations.ts')
    await saveDraft(host, 'st', { kind: 'dropbox', label: 'Dropbox', clientId: 'app', secretName: 'dbx', root: '' })
    const out = await bootDestinations(host, engine, scheduler(), 'oauth:st')
    expect(out !== null && 'error' in out).toBe(true)
  })
})

describe('backup export', () => {
  test('carries every local segment, and counts files this device never received', async () => {
    const { d, host, engine } = await setup(6)
    const course = d.ws.courses.create({ title: 'Histology' })
    // A PDF added on another device: the note refers to it, its bytes have not reached this one.
    const absent = 'ab'.repeat(32)
    d.ws.sources.create({ courseId: course, kind: 'pdf', title: 'iPad scan', blobId: blobRef(absent) })
    const present = await d.attach(new TextEncoder().encode('a file this device holds'))
    await d.commit()
    const backup = await exportBackup(host, engine)
    const keys = new Set<string>()
    for await (const e of zipStore({ bytes: backup.bytes }).list('')) keys.add(e.key)
    for (const k of await d.log.keys()) expect(keys.has(k)).toBe(true)
    expect(keys.has(bmanKey(present))).toBe(true)
    expect(keys.has(bmanKey(absent))).toBe(false)
    expect(backup.missingFiles).toBe(1)
  })

  test('a photo kept on demand counts as missing when its bytes cannot be fetched (offline), fetched when they can', async () => {
    // Device A takes a photo and syncs it; device B (an iPad keeping photos on demand) gets its manifest only.
    const w = world(8)
    const a = await device(81, w.clock)
    const da = a.engine.addDest({ remote: w.remote() })
    const photo = await a.blobs.put(new Uint8Array(300).fill(5), 'image/jpeg')
    const course = a.ws.courses.create({ title: 'Bio' })
    addPhoto(a.ws, { courseId: course, title: 'Board', blobId: photo })
    await a.commit()
    await a.engine.round(da)
    const b = await device(82, w.clock, { onDemand: (mime) => mime.startsWith('image/') })
    const db = b.engine.addDest({ remote: w.remote() })
    await b.engine.round(db)
    expect(await b.blobs.read(bmanKey(photo))).not.toBeNull()
    expect(await b.blobs.get(photo)).toBeNull()
    const host: Host = {
      store: b.store,
      log: b.log,
      clock: w.clock,
      rng: seededRng(83, w.clock),
      seal: () => b.commit(),
    }
    const keysOf = async (bytes: Uint8Array) => {
      const keys = new Set<string>()
      for await (const e of zipStore({ bytes }).list('')) keys.add(e.key)
      return keys
    }
    const chunks = (await b.blobs.manifest(photo))?.chunks.map(blobKey) ?? []
    expect(chunks.length).toBeGreaterThan(0)

    // Offline: no destination can be reached. The archive holds the manifest but not the photo's bytes.
    b.engine.removeDest(db)
    const offline = await exportBackup(host, b.engine)
    const offlineKeys = await keysOf(offline.bytes)
    expect(chunks.some((c) => offlineKeys.has(c))).toBe(false)
    expect(offline.missingFiles).toBe(1)

    // Online: the photo is fetched from the destination first, and the archive is complete.
    b.engine.addDest({ remote: w.remote() })
    const online = await exportBackup(host, b.engine)
    const onlineKeys = await keysOf(online.bytes)
    for (const c of chunks) expect(onlineKeys.has(c)).toBe(true)
    expect(online.missingFiles).toBe(0)
  })

  test('a backup made by this build is kept as needs-upgrade by the previous build, never half applied', async () => {
    const { w, d, host, engine } = await setup(9)
    const course = d.ws.courses.create({ title: 'Anatomy' })
    const card = d.ws.cards.create({ courseId: course, kind: 'basic' })
    d.ws.reviews.record({ cardId: card, rating: 3, at: w.clock.now(), ms: 1_000 })
    await d.commit()
    const backup = await exportBackup(host, engine)
    const prev = await device(91, w.clock, { codec: v1Codec })
    const prevHost: Host = {
      store: prev.store,
      log: prev.log,
      clock: w.clock,
      rng: seededRng(92, w.clock),
      seal: () => prev.commit(),
    }
    await absorb(prevHost, prev.engine, zipStore({ bytes: backup.bytes }))
    expect(prev.engine.status().needsUpgrade).toBeGreaterThan(0)
    expect(prev.ws.cards.list()).toEqual([])
    // This build reads its own backup whole.
    const next = await device(93, w.clock)
    const nextHost: Host = {
      store: next.store,
      log: next.log,
      clock: w.clock,
      rng: seededRng(94, w.clock),
      seal: () => next.commit(),
    }
    await absorb(nextHost, next.engine, zipStore({ bytes: backup.bytes }))
    expect(next.ws.reviews.forCard(card)).toHaveLength(1)
  })

  test('a complete library exports with nothing missing', async () => {
    const { d, host, engine } = await setup(7)
    d.ws.courses.create({ title: 'Anatomy' })
    await d.commit()
    const backup = await exportBackup(host, engine)
    expect(backup.missingFiles).toBe(0)
  })
})

describe('backup import', () => {
  /** The app's view of a test device. */
  const hostOf = (w: ReturnType<typeof world>, d: Awaited<ReturnType<typeof device>>, seed: number): Host => ({
    store: d.store,
    log: d.log,
    clock: w.clock,
    rng: seededRng(seed, w.clock),
    seal: () => d.commit(),
  })

  test('a device that keeps photos on demand takes those of a backup: nothing else may hold them', async () => {
    const { w, d, host, engine } = await setup(10)
    const photo = await d.blobs.put(new Uint8Array(300).fill(5), 'image/jpeg')
    const course = d.ws.courses.create({ title: 'Bio' })
    addPhoto(d.ws, { courseId: course, title: 'Board', blobId: photo })
    await d.commit()
    const backup = await exportBackup(host, engine)
    expect(backup.missingFiles).toBe(0)

    const b = await device(101, w.clock, { onDemand: (mime) => mime.startsWith('image/') })
    const r = await absorb(hostOf(w, b, 102), b.engine, zipStore({ bytes: backup.bytes }))
    expect(r.error).toBeUndefined()
    expect(b.ws.sources.list().map((s) => s.title)).toEqual(['Board'])
    expect(await (await b.blobs.get(photo))?.arrayBuffer()).toEqual(new Uint8Array(300).fill(5).buffer)
  })

  /** A backup of two edits, and its objects by key. */
  async function twoEdits(seed: number) {
    const { w, d, host, engine } = await setup(seed)
    d.ws.courses.create({ title: 'Bio' })
    await d.commit()
    d.ws.courses.create({ title: 'Law' })
    await d.commit()
    const zip = zipStore({ bytes: (await exportBackup(host, engine)).bytes })
    const objects = new Map<string, Uint8Array>()
    for await (const e of zip.list('')) objects.set(e.key, (await zip.get(e)) as Uint8Array)
    return { w, objects }
  }

  test('says how much of a damaged backup could not be read, instead of done', async () => {
    const { w, objects } = await twoEdits(11)
    const segs = [...objects.keys()].filter((k) => parseKey(k)?.kind === 'seg').sort()
    expect(segs).toHaveLength(2)
    const damaged = zipStore({ label: 'damaged' })
    for (const [key, body] of objects) {
      const bytes = body.slice()
      if (key === segs[1]) bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1
      await damaged.put(key, bytes)
    }
    const b = await device(111, w.clock)
    expect(await absorb(hostOf(w, b, 112), b.engine, damaged)).toEqual({ added: 1, left: 1 })
    expect(b.ws.courses.list().map((c) => c.title)).toEqual(['Bio'])
    // The intact file, imported next, brings the rest; imported twice, it changes nothing more.
    for (const [label, added] of [
      ['first', 1],
      ['again', 0],
    ] as const) {
      const intact = zipStore({ label })
      for (const [key, body] of objects) await intact.put(key, body)
      expect(await absorb(hostOf(w, b, 113), b.engine, intact)).toEqual({ added, left: 0 })
    }
    expect(b.ws.courses.list().map((c) => c.title)).toEqual(['Bio', 'Law'])
  })

  test('a folder declined at first is imported whole when picked again', async () => {
    const { w, objects } = await twoEdits(13)
    const folder = () =>
      new DirImportStore(
        [...objects].map(([key, body]) => ({
          name: key.split('/').at(-1) as string,
          webkitRelativePath: `Cursus/${key}`,
          size: body.length,
          lastModified: 0,
          arrayBuffer: async () => body.slice().buffer,
        })),
      )
    const answers = [false, true]
    const b = await device(131, w.clock, { confirmWorkspace: async () => answers.shift() === true })
    b.ws.courses.create({ title: 'Mine' })
    await b.commit()
    expect((await absorb(hostOf(w, b, 132), b.engine, folder())).error).toBe('workspace')
    expect(b.ws.courses.list().map((c) => c.title)).toEqual(['Mine'])
    expect((await absorb(hostOf(w, b, 133), b.engine, folder())).error).toBeUndefined()
    expect(new Set(b.ws.courses.list().map((c) => c.title))).toEqual(new Set(['Mine', 'Bio', 'Law']))
  })

  test('says so when the picked folder is an encrypted backup this device cannot open', async () => {
    const { w, d, host, engine } = await setup(12)
    const ring = keyringFor(host, 'sealed-12')
    await ring.create('correct horse battery')
    const id = engine.addDest({ remote: w.remote('sealed'), id: 'sealed-12', sealed: true, keyring: ring })
    d.ws.courses.create({ title: 'Toxicology' })
    await d.commit()
    await engine.round(id)
    const b = await device(121, w.clock)
    const r = await absorb(hostOf(w, b, 122), b.engine, w.remote('sealed'))
    expect(r.added).toBe(0)
    expect(r.left).toBeGreaterThan(0)
  })
})

describe('registry errors', () => {
  test('are typed, and every code reads in the sync namespace', async () => {
    const { host, engine } = await setup(8)
    const err = await commit(host, engine, { kind: 'folder', label: 'Gone', id: 'no-handle' }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(DestinationError)
    expect((err as DestinationError).code).toBe('errUnavailable')
    for (const locale of ['en', 'de', 'fr'] as const) {
      const { sync } = await loadCatalog(locale)
      for (const code of ['errUnavailable', 'errNoState', 'errNoFolders'] as const) expect(sync[code]).toBeTruthy()
    }
  })
})

describe('a backup that carries the device it comes from', () => {
  const PASSWORD = 'a long password'

  test('moves everything to an empty device, whose library, conversations, keys and destinations work', async () => {
    const { w, d, host, engine } = await setup(140)
    d.ws.courses.create({ title: 'Toxicology' })
    await d.commit()
    const chats = { v: 1, chats: [{ id: 'a', title: 'Q', messages: [{ role: 'user', text: 'Q' }], updatedAt: 1 }] }
    await host.store.commit([{ put: 'kv', key: 'ai:chat:-', value: chats }])
    await vault(host).set('ai-key-mistral', 'sk-one')
    await commit(host, engine, {
      kind: 's3',
      label: 'bucket',
      endpoint: 'http://localhost:9000',
      region: 'us-east-1',
      bucket: 'b',
      prefix: 'cursus',
      accessKeyId: 'k',
      secretAccessKey: 's',
    })
    const rng = seededRng(141)
    const entry = await sealDeviceState(await readDeviceState(host.store), PASSWORD, { rng, argon2id })
    const backup = zipStore({ bytes: (await exportBackup(host, engine, async () => entry)).bytes })

    const b = await device(142, w.clock)
    const next: Host = { ...host, store: b.store, log: b.log, rng: seededRng(143, w.clock), seal: () => b.commit() }
    // The entry is not an object of the library: an import neither stores it nor counts it as unreadable.
    expect(await absorb(next, b.engine, backup)).toMatchObject({ left: 0 })
    expect(b.ws.courses.list().map((c) => c.title)).toEqual(['Toxicology'])
    const carried = (await backup.get({ key: DEVICE_ENTRY, size: 0, handle: DEVICE_ENTRY })) as Uint8Array
    expect(await restoreDevice(next, b.engine, carried, 'not the password', argon2id)).toBeNull()
    expect(await listRecords(next)).toEqual([])
    const restored = await restoreDevice(next, b.engine, carried, PASSWORD, argon2id)
    expect(restored).toMatchObject({ chats: 1, keys: 1 })
    expect(await vault(next).get('ai-key-mistral')).toBe('sk-one')
    expect(b.engine.destIds()).toEqual((await listRecords(host)).map((r) => r.id))
    // Two devices never write the sync log under one name.
    const id = (h: Host) => h.store.read(['kv'], (tx) => tx.get<string>('kv', 'deviceId'))
    b.ws.courses.create({ title: 'Virology' })
    await b.commit()
    expect(await id(next)).not.toBe(await id(host))
  })

  test('without the option, a backup holds the library alone', async () => {
    const { host, engine } = await setup(150)
    const zip = zipStore({ bytes: (await exportBackup(host, engine)).bytes })
    expect(await zip.get({ key: DEVICE_ENTRY, size: 0, handle: DEVICE_ENTRY })).toBeNull()
  })
})
