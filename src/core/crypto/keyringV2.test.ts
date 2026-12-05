import { describe, expect, test } from 'bun:test'
import { createKeyring as v1Keyring } from '../../../tests/fixtures/v1-keyring/keyring'
import { SEALED_V1, sealedV1KeyFiles, sealedV1Snapshot } from '../../../tests/support/sealedV1'
import type { Key } from '../contracts/remote'
import { seededRng } from '../ports/rng'
import { memoryStore } from '../storage/memoryStore'
import { type Secrets, secretsVault } from '../storage/secrets'
import { device, world } from '../sync/harness.test'
import { hashMatches } from '../sync/verify'
import { argon2id } from './argon2id'
import { ARGON2ID_V2, type Argon2id, ctx, KdfError, KEK_V2_LABEL } from './kdf'
import { connectArgon2id } from './kdfWorker'
import {
  createKeyring,
  type DestinationKeyring,
  KEY_FILE_WRITE_VERSION,
  type KeyFile,
  keyFileKey,
  parseEnvelope,
  unsupportedVersion,
} from './keyring'
import { createSealer } from './sealer'

const { first: FIRST, second: SECOND, keyId: KEY_ID } = SEALED_V1
const enc = new TextEncoder()
const dec = new TextDecoder()

const newRing = (o: { secrets?: Secrets; seed?: number; kdf?: Argon2id; writeVersion?: 1 | 2 } = {}) =>
  createKeyring({
    secrets: o.secrets ?? secretsVault(memoryStore()),
    destId: 'fixture',
    rng: seededRng(o.seed ?? 3),
    argon2id: o.kdf ?? argon2id,
    writeVersion: o.writeVersion,
  })
/** The device that was not updated: the keyring of the version-1 build, frozen. */
const oldRing = (seed = 4) =>
  v1Keyring({ secrets: secretsVault(memoryStore()), destId: 'fixture', rng: seededRng(seed) })

type Ring = Pick<DestinationKeyring, 'byId' | 'current'>

/** Opens every sealed object of the frozen root and checks it against its content address. */
async function opensEverything(ring: Ring): Promise<number> {
  const sealer = createSealer(seededRng(1))
  let n = 0
  for (const [key, body] of sealedV1Snapshot()) {
    if (key.startsWith('keys/') || key === 'fmt/v1') continue
    const plain = await sealer.open(ring, key, body)
    if (!key.startsWith('ws/')) expect(hashMatches(key, plain)).toBe(true)
    n++
  }
  return n
}

const v2Of = (files: KeyFile[]): KeyFile[] => files.filter((f) => parseEnvelope(f)?.v === 2)
const json = (f: KeyFile): Record<string, unknown> => JSON.parse(dec.decode(f.body))
const fileOf = (x: unknown): KeyFile => {
  const body = enc.encode(JSON.stringify(x))
  return { key: keyFileKey(body), body }
}

/** A secrets store whose writes of the known key files fail: the one write a migration makes. */
function failingFilesWrite(inner: Secrets): Secrets & { failing: boolean } {
  const s = {
    failing: true,
    get: inner.get,
    names: inner.names,
    delete: inner.delete,
    async set(name: string, value: unknown) {
      if (s.failing && name.startsWith('keyfiles:')) throw new Error('quota exceeded')
      await inner.set(name, value)
    },
  }
  return s
}

describe('key envelope version 2: format', () => {
  test('constants of the format: Argon2id 64 MiB, t=3, p=1, 32 bytes; label cursus/v2/kek; pqbox ctx encoding', () => {
    expect(ARGON2ID_V2).toEqual({ mCost: 65_536, tCost: 3, pCost: 1, length: 32 })
    expect(Object.isFrozen(ARGON2ID_V2)).toBe(true)
    expect(KEK_V2_LABEL).toBe('cursus/v2/kek')
    // pqbox's test vector for ctx("demo/v1/record", "id-42").
    expect(Buffer.from(ctx('demo/v1/record', enc.encode('id-42'))).toString('hex')).toBe(
      '64656d6f2f76312f7265636f7264000000000569642d3432',
    )
    // Still version 1 for new passphrases in this release: a device on an earlier build must open them.
    expect(KEY_FILE_WRITE_VERSION).toBe(1)
  })

  test('the version-2 file names its version, its KDF and salt, and no costs', async () => {
    const ring = newRing()
    await ring.learn(sealedV1KeyFiles())
    expect(await ring.unlock(FIRST)).toBe(1)
    const [v2] = v2Of(await ring.files())
    if (!v2) throw new Error('no version-2 file')
    const x = json(v2)
    expect(Object.keys(x)).toEqual(['v', 'keyId', 'kdf', 'wrap'])
    expect(x).toMatchObject({ v: 2, keyId: KEY_ID, kdf: { alg: 'Argon2id' }, wrap: { alg: 'AES-GCM' } })
    expect(Object.keys(x.kdf as object)).toEqual(['alg', 'salt'])
    expect(v2.key).toBe(keyFileKey(v2.body))
    expect(unsupportedVersion(v2)).toBeNull()
  }, 60_000)

  test('costs are never read from a file: one claiming cheaper costs still derives with the constants', async () => {
    const ring = newRing()
    await ring.learn(sealedV1KeyFiles())
    await ring.unlock(FIRST)
    const [v2] = v2Of(await ring.files())
    if (!v2) throw new Error('no version-2 file')
    const x = json(v2)
    const forged = fileOf({ ...x, kdf: { ...(x.kdf as object), mCost: 8, tCost: 1, iterations: 1 } })
    const seen: Uint8Array[] = []
    const spy: Argon2id = async (p, s) => {
      seen.push(s)
      return argon2id(p, s)
    }
    const other = newRing({ kdf: spy })
    await other.learn([forged])
    expect(await other.unlock(FIRST)).toBe(1) // opens: the costs it claims were ignored, the constants used
    expect(seen.length).toBe(1)
  }, 60_000)

  test('strict parse: a damaged or incomplete version-2 file is not an envelope; another version is reported', () => {
    const base = {
      v: 2,
      keyId: KEY_ID,
      kdf: { alg: 'Argon2id', salt: Buffer.alloc(16).toString('base64') },
      wrap: { alg: 'AES-GCM', iv: Buffer.alloc(12).toString('base64'), data: Buffer.alloc(48).toString('base64') },
    }
    expect(parseEnvelope(fileOf(base))?.v).toBe(2)
    for (const bad of [
      { ...base, kdf: { alg: 'scrypt', salt: base.kdf.salt } },
      { ...base, kdf: { alg: 'Argon2id', salt: Buffer.alloc(8).toString('base64') } },
      { ...base, wrap: { ...base.wrap, iv: Buffer.alloc(16).toString('base64') } },
      { ...base, wrap: { ...base.wrap, data: Buffer.alloc(40).toString('base64') } },
      { ...base, wrap: { ...base.wrap, data: 'not base64!' } },
      { ...base, keyId: 'ABCDEF0123456789' },
    ]) {
      expect(parseEnvelope(fileOf(bad))).toBeNull()
      expect(unsupportedVersion(fileOf(bad))).toBeNull() // a known version, damaged: not "newer"
    }
    expect(unsupportedVersion(fileOf({ ...base, v: 3 }))).toBe(3)
    expect(parseEnvelope(fileOf({ ...base, v: 3 }))).toBeNull()
    expect(unsupportedVersion(fileOf({ v: '3' }))).toBeNull()
    expect(unsupportedVersion(fileOf([1]))).toBeNull()
    const renamed = fileOf({ ...base, v: 3 })
    expect(unsupportedVersion({ key: keyFileKey(new Uint8Array([1])), body: renamed.body })).toBeNull()
  })

  test('the version-2 wrap is bound to its key id (AAD): a key file moved to another key id does not open', async () => {
    const ring = newRing()
    await ring.learn(sealedV1KeyFiles())
    await ring.unlock(FIRST)
    const [v2] = v2Of(await ring.files())
    if (!v2) throw new Error('no version-2 file')
    const moved = fileOf({ ...json(v2), keyId: '0123456789abcdef' })
    const other = newRing()
    await other.learn([moved])
    expect(await other.unlock(FIRST)).toBe(0)
  }, 60_000)
})

describe('key envelope version 2: lossless migration of the frozen version-1 destination', () => {
  test('unlocking adds one version-2 file per passphrase, leaves every version-1 file as it was', async () => {
    const v1 = sealedV1KeyFiles()
    for (const pass of [FIRST, SECOND]) {
      const ring = newRing()
      await ring.learn(v1)
      expect(await ring.unlock(pass)).toBe(1)
      const files = await ring.files()
      expect(files.length).toBe(3)
      // The version-1 files, byte for byte, still known (and so still uploaded and confirmed by every round).
      for (const f of v1) expect(files.find((g) => g.key === f.key)?.body).toEqual(f.body)
      expect(v2Of(files).length).toBe(1)
      expect(await opensEverything(ring)).toBe(5)
      // Same data key whichever file opens it: a device that only has the version-2 file opens every object.
      const fresh = newRing({ seed: 8 })
      await fresh.learn(v2Of(files))
      expect(await fresh.unlock('not the passphrase')).toBe(0)
      expect(await fresh.unlock(pass)).toBe(1)
      expect((await fresh.current())?.id).toBe(KEY_ID)
      expect(await opensEverything(fresh)).toBe(5)
    }
  }, 120_000)

  test('a device that learns the version-2 file unlocks through it and adds nothing more', async () => {
    const a = newRing()
    await a.learn(sealedV1KeyFiles())
    await a.unlock(FIRST)
    const all = await a.files()
    const calls: string[] = []
    const b = newRing({
      seed: 9,
      kdf: async (p, s) => {
        calls.push('argon2id')
        return argon2id(p, s)
      },
    })
    await b.learn(all)
    expect(await b.unlock(FIRST)).toBe(1)
    expect(calls).toEqual(['argon2id']) // version 2 first: the version-1 file was not needed
    expect((await b.files()).map((f) => f.key).sort()).toEqual(all.map((f) => f.key).sort())
  }, 60_000)

  test('reading never rewrites: learning, a wrong passphrase and a locked keyring add nothing', async () => {
    const secrets = secretsVault(memoryStore())
    const ring = newRing({ secrets })
    await ring.learn(sealedV1KeyFiles())
    const before = await secrets.get('keyfiles:fixture')
    expect(await ring.unlock('not the passphrase')).toBe(0)
    expect(await secrets.get('keyfiles:fixture')).toEqual(before)
    expect(await ring.files()).toHaveLength(2)
  }, 60_000)

  test('interrupted migration: Argon2id failing leaves the unlock standing and the files untouched; next time it upgrades', async () => {
    const secrets = secretsVault(memoryStore())
    let broken = true
    const flaky: Argon2id = async (p, s) => {
      if (broken) throw new RangeError('memory access out of bounds')
      return argon2id(p, s)
    }
    const ring = newRing({ secrets, kdf: flaky })
    await ring.learn(sealedV1KeyFiles())
    const before = await secrets.get('keyfiles:fixture')
    expect(await ring.unlock(FIRST)).toBe(1)
    expect(await opensEverything(ring)).toBe(5)
    expect(await secrets.get('keyfiles:fixture')).toEqual(before)
    broken = false
    await ring.lock()
    expect(await ring.unlock(FIRST)).toBe(1)
    expect(v2Of(await ring.files())).toHaveLength(1)
  }, 60_000)

  test('interrupted migration: the single write failing leaves the unlock standing and the files untouched', async () => {
    const inner = secretsVault(memoryStore())
    await inner.set('keyfiles:fixture', sealedV1KeyFiles())
    const secrets = failingFilesWrite(inner)
    const ring = newRing({ secrets })
    expect(await ring.unlock(FIRST)).toBe(1)
    expect(await opensEverything(ring)).toBe(5)
    expect(await inner.get('keyfiles:fixture')).toEqual(sealedV1KeyFiles())
    secrets.failing = false
    await ring.lock()
    expect(await ring.unlock(FIRST)).toBe(1)
    expect(await ring.files()).toHaveLength(3)
  }, 60_000)

  test('a passphrase change from a version-2 file writes a version-1 file the old build opens', async () => {
    const a = newRing()
    await a.learn(sealedV1KeyFiles())
    await a.unlock(FIRST)
    // Only the version-2 file left to this device: the change goes through it.
    const b = newRing({ seed: 10 })
    await b.learn(v2Of(await a.files()))
    const next = await b.changePassphrase(FIRST, 'a third passphrase')
    expect(parseEnvelope(next)).toMatchObject({
      v: 1,
      keyId: KEY_ID,
      kdf: { alg: 'PBKDF2-SHA256', iterations: 600_000 },
    })
    await expect(b.changePassphrase('not the passphrase', 'x')).rejects.toThrow(RangeError)
    const old = oldRing()
    await old.learn([next])
    expect(await old.unlock('a third passphrase')).toBe(1)
    expect(await opensEverything(old)).toBe(5)
  }, 60_000)
})

describe('mixed versions: a device still on the version-1 build', () => {
  test('keeps unlocking a destination whose key files this build migrated, and ignores the version-2 file', async () => {
    const ring = newRing()
    await ring.learn(sealedV1KeyFiles())
    await ring.unlock(FIRST)
    const synced = await ring.files()
    expect(synced).toHaveLength(3)
    for (const pass of [FIRST, SECOND]) {
      const old = oldRing()
      await old.learn(synced)
      expect(await old.files()).toHaveLength(2) // the version-2 file is not kept, not an error
      expect(await old.unlock('not the passphrase')).toBe(0)
      expect(await old.unlock(pass)).toBe(1)
      expect(await opensEverything(old)).toBe(5)
    }
  }, 60_000)

  test('in another tab of the same device (same storage) it keeps working after this build migrated', async () => {
    const secrets = secretsVault(memoryStore())
    const ring = newRing({ secrets })
    await ring.learn(sealedV1KeyFiles())
    expect(await ring.unlock(FIRST)).toBe(1)
    const known = await ring.files()
    expect(v2Of(known)).toHaveLength(1)
    // The earlier build reads the same `secrets` store: it lists the version-2 file (and so uploads it unchanged),
    // gives it no key id, and unlocks through the version-1 files.
    const old = v1Keyring({ secrets, destId: 'fixture', rng: seededRng(15) })
    expect((await old.files()).map((f) => f.key)).toEqual(known.map((f) => f.key))
    expect(known.map((f) => old.keyIdOf(f))).toEqual([KEY_ID, KEY_ID, null])
    await old.lock()
    expect(await old.unlock(SECOND)).toBe(1)
    expect(await opensEverything(old)).toBe(5)
    const changed = await old.changePassphrase(SECOND, 'set in the older tab')
    expect(parseEnvelope(changed)?.v).toBe(1)
    // And this build reads what the older tab wrote.
    await ring.lock()
    expect(await ring.unlock('set in the older tab')).toBe(1)
  }, 60_000)

  test('opens a destination this build creates, and a passphrase this build sets (version 1 still written)', async () => {
    const ring = newRing()
    const made = await ring.create('created by the new build')
    const changed = await ring.changePassphrase('created by the new build', 'changed by the new build')
    const sealer = createSealer(seededRng(5))
    const sealed = await sealer.seal(ring, 'blob/ab/x', new Uint8Array([7]))
    for (const [file, pass] of [
      [made, 'created by the new build'],
      [changed, 'changed by the new build'],
    ] as const) {
      const old = oldRing()
      await old.learn([file])
      expect(await old.unlock(pass)).toBe(1)
      expect(await sealer.open(old, 'blob/ab/x', sealed)).toEqual(new Uint8Array([7]))
    }
  }, 60_000)

  test('why version 2 is not written for new passphrases yet: the version-1 build cannot open such a file', async () => {
    const later = newRing({ writeVersion: 2 })
    const f = await later.create('a later release')
    expect(parseEnvelope(f)?.v).toBe(2)
    const old = oldRing()
    await old.learn([f])
    expect(await old.files()).toHaveLength(0)
    expect(await old.unlock('a later release')).toBe(0)
    // This build reads what the later release will write.
    const now = newRing({ seed: 11 })
    await now.learn([f])
    expect(await now.unlock('a later release')).toBe(1)
  }, 60_000)

  test('engine: the old build and this build share a migrated destination, both ways', async () => {
    const w = world(21)
    for (const [key, body] of sealedV1Snapshot()) w.bucket.write(`mix/${key}`, body)
    const v1Bytes = [...sealedV1Snapshot()].filter(([k]) => k.startsWith('keys/'))

    // This build: unlocks with the first passphrase, which adds a version-2 file, synced like any key file.
    const n = await device(21, w.clock, { sealer: createSealer(seededRng(22)) })
    const nRing = createKeyring({ secrets: secretsVault(n.store), destId: 'mix', rng: seededRng(23), argon2id })
    const nId = n.engine.addDest({ remote: w.remote('mix'), id: 'mix', sealed: true, keyring: nRing })
    await n.engine.round(nId)
    expect(await nRing.unlock(FIRST)).toBe(1)
    await n.engine.round(nId)
    w.clock.advance(31 * 60_000)
    await n.engine.round(nId)
    n.ws.courses.create({ title: 'From this build' })
    await n.commit()
    await n.engine.round(nId)
    expect(n.engine.status().dests[0]?.state).toBe('ok')
    const remoteKeys = w.bucket.keys('mix/keys/')
    expect(remoteKeys).toHaveLength(3)
    for (const [k, body] of v1Bytes) expect(w.bucket.read(`mix/${k}`)).toEqual(body) // never rewritten

    // The version-1 build, on a new device: learns, unlocks with either passphrase, reads and writes.
    const o = await device(31, w.clock, { sealer: createSealer(seededRng(32)) })
    const oRing = v1Keyring({ secrets: secretsVault(o.store), destId: 'mix', rng: seededRng(33) })
    const oId = o.engine.addDest({ remote: w.remote('mix'), id: 'mix', sealed: true, keyring: oRing })
    await o.engine.round(oId)
    expect(o.engine.status().dests[0]?.state).toBe('needs-passphrase')
    expect(await oRing.unlock(SECOND)).toBe(1)
    await o.engine.round(oId)
    w.clock.advance(31 * 60_000)
    await o.engine.round(oId)
    expect(o.engine.status().dests[0]?.state).toBe('ok')
    expect(
      o.ws.courses
        .list()
        .map((c) => c.title)
        .sort(),
    ).toEqual([SEALED_V1.course, 'From this build'])
    o.ws.courses.create({ title: 'From the version-1 build' })
    await o.commit()
    await o.engine.round(oId)
    expect(o.engine.status().dests[0]?.state).toBe('ok')
    expect(w.bucket.keys('mix/keys/')).toEqual(remoteKeys) // it added and removed no key file

    // And back: this build reads what the old one wrote.
    w.clock.advance(31 * 60_000)
    await n.engine.round(nId)
    expect(
      n.ws.courses
        .list()
        .map((c) => c.title)
        .sort(),
    ).toEqual([SEALED_V1.course, 'From the version-1 build', 'From this build'].sort())
  }, 120_000)
})

describe('key envelope version 2: errors are told apart, nothing is reset', () => {
  test('a key file of a newer version is reported, never opened, kept or uploaded', async () => {
    const newer = fileOf({ v: 3, keyId: KEY_ID, kdf: { alg: 'Argon3' }, wrap: { alg: 'AEGIS' } })
    const ring = newRing()
    await ring.learn([newer])
    expect(await ring.unreadable()).toBe(1)
    expect(await ring.files()).toHaveLength(0)
    expect(await ring.unlock(FIRST)).toBe(0)
    await ring.learn([newer, ...sealedV1KeyFiles()])
    expect(await ring.unreadable()).toBe(1)
    expect(await ring.unlock('not the passphrase')).toBe(0)
    expect(await ring.unlock(FIRST)).toBe(1)
  }, 60_000)

  test('Argon2id unavailable: KdfError when nothing opened, never a wrong passphrase; version 1 still opens', async () => {
    const a = newRing()
    await a.learn(sealedV1KeyFiles())
    await a.unlock(FIRST)
    const v2 = v2Of(await a.files())
    const broken: Argon2id = async () => {
      throw new RangeError('memory access out of bounds')
    }
    const onlyV2 = newRing({ kdf: broken, seed: 12 })
    await onlyV2.learn(v2)
    await expect(onlyV2.unlock(FIRST)).rejects.toBeInstanceOf(KdfError)
    expect(await onlyV2.current()).toBeNull()
    await expect(onlyV2.changePassphrase(FIRST, 'whatever passphrase')).rejects.toBeInstanceOf(KdfError)
    expect(await onlyV2.files()).toHaveLength(1)
    const both = newRing({ kdf: broken, seed: 13 })
    await both.learn(await a.files())
    expect(await both.unlock(FIRST)).toBe(1)
    const short: Argon2id = async () => new Uint8Array(16)
    const wrongLength = newRing({ kdf: short, seed: 14 })
    await wrongLength.learn(v2)
    await expect(wrongLength.unlock(FIRST)).rejects.toBeInstanceOf(KdfError)
  }, 60_000)

  test('Argon2id worker that never answers: it times out, the version-1 file opens the key and the unlock stands', async () => {
    const a = newRing()
    await a.learn(sealedV1KeyFiles())
    await a.unlock(FIRST)
    const all = await a.files()
    const stops: string[] = []
    const stuck = connectArgon2id(
      () => ({
        postMessage() {},
        addEventListener() {},
        terminate() {
          stops.push('stop')
        },
      }),
      10,
      20,
    )
    const both = newRing({ kdf: stuck, seed: 15 })
    await both.learn(all)
    expect(await both.unlock(FIRST)).toBe(1) // version 2 tried first, timed out; version 1 opened the key
    expect((await both.current())?.id).toBe(KEY_ID)
    expect(await opensEverything(both)).toBe(5)
    expect((await both.files()).map((f) => f.key).sort()).toEqual(all.map((f) => f.key).sort())
    expect(stops.length).toBeGreaterThan(0)
    const onlyV2 = newRing({ kdf: stuck, seed: 16 })
    await onlyV2.learn(v2Of(all))
    await expect(onlyV2.unlock(FIRST)).rejects.toBeInstanceOf(KdfError)
    expect(await onlyV2.current()).toBeNull()
  }, 60_000)

  test('p2p and sync paths: the engine relays a version-2 file byte for byte, like any key file', async () => {
    const w = world(41)
    const a = newRing()
    await a.learn(sealedV1KeyFiles())
    await a.unlock(FIRST)
    const keys: Key[] = (await a.files()).map((f) => f.key)
    const d = await device(41, w.clock, { sealer: createSealer(seededRng(42)) })
    const ring = createKeyring({ secrets: secretsVault(d.store), destId: 'relay', rng: seededRng(43), argon2id })
    await ring.learn(await a.files())
    expect(await ring.unlock(FIRST)).toBe(1)
    const id = d.engine.addDest({ remote: w.remote('relay'), id: 'relay', sealed: true, keyring: ring })
    d.ws.courses.create({ title: 'x' })
    await d.commit()
    await d.engine.round(id)
    expect(d.engine.status().dests[0]?.state).toBe('ok')
    expect(w.bucket.keys('relay/keys/').map((k) => k.slice('relay/'.length))).toEqual([...keys].sort())
    for (const f of await a.files()) expect(w.bucket.read(`relay/${f.key}`)).toEqual(f.body)
  }, 60_000)
})
