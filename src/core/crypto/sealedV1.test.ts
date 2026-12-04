import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createKeyring as v1Keyring } from '../../../tests/fixtures/v1-keyring/keyring'
import type { Key } from '../contracts/remote'
import { blobRef } from '../log/blobs'
import { seededRng } from '../ports/rng'
import { memoryStore } from '../storage/memoryStore'
import { secretsVault } from '../storage/secrets'
import { device, world } from '../sync/harness.test'
import { hashMatches } from '../sync/verify'
import { argon2id } from './argon2id'
import { createKeyring, type DestinationKeyring, type KeyFile } from './keyring'
import { createSealer } from './sealer'

/** Frozen fixtures written by the last build that wrote only version-1 key files (tests/fixtures/sealed-v1). */
const ROOT = join(import.meta.dir, '../../../tests/fixtures/sealed-v1/remote')
const FIRST = 'fixture passphrase one'
const SECOND = 'fixture passphrase two'
const KEY_ID = '51da211cda1d91c6'
const FILE_ID = '559e12b340829766420ceac5a9c21f27af7896a412d326ab0836744454058819'
const FILE_TEXT = 'fixture file: a scanned page'

function snapshot(): Map<Key, Uint8Array> {
  const out = new Map<Key, Uint8Array>()
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path, `${prefix}${name}/`)
      else out.set(`${prefix}${name}`, new Uint8Array(readFileSync(path)))
    }
  }
  walk(ROOT, '')
  return out
}

const keyFiles = (): KeyFile[] =>
  [...snapshot()].filter(([k]) => k.startsWith('keys/')).map(([key, body]) => ({ key, body }))

/** Loads the frozen destination into a fresh in-memory bucket, as a remote root. */
function remoteOf(w: ReturnType<typeof world>, prefix: string) {
  for (const [key, body] of snapshot()) w.bucket.write(`${prefix}/${key}`, body)
  return w.remote(prefix)
}

type Ring = Pick<DestinationKeyring, 'learn' | 'unlock' | 'current' | 'byId'>

async function opensEverything(ring: Ring): Promise<number> {
  const sealer = createSealer(seededRng(1))
  let n = 0
  for (const [key, body] of snapshot()) {
    if (key.startsWith('keys/') || key === 'fmt/v1') continue
    const plain = await sealer.open(ring, key, body)
    if (!key.startsWith('ws/')) expect(hashMatches(key, plain)).toBe(true)
    n++
  }
  return n
}

describe('sealed destination written by the version-1 build (frozen fixtures)', () => {
  test('the fixtures are what the README says', () => {
    const files = keyFiles()
    expect(files.length).toBe(2)
    for (const f of files) {
      const env = JSON.parse(new TextDecoder().decode(f.body))
      expect(env).toMatchObject({ v: 1, keyId: KEY_ID, kdf: { alg: 'PBKDF2-SHA256', iterations: 600_000 } })
    }
    expect([...snapshot().keys()].filter((k) => !k.startsWith('keys/')).length).toBe(6)
  })

  for (const [name, make] of [
    [
      'this build',
      (destId: string) => createKeyring({ secrets: secretsVault(memoryStore()), destId, rng: seededRng(3), argon2id }),
    ],
    [
      'the version-1 build',
      (destId: string) => v1Keyring({ secrets: secretsVault(memoryStore()), destId, rng: seededRng(3) }),
    ],
  ] as const) {
    test(`${name}: a wrong passphrase opens nothing; both passphrases open every sealed object`, async () => {
      for (const pass of [FIRST, SECOND]) {
        const ring = make('fixture')
        await ring.learn(keyFiles())
        expect(await ring.unlock('not the passphrase')).toBe(0)
        expect(await ring.current()).toBeNull()
        expect(await ring.unlock(pass)).toBe(1)
        expect((await ring.current())?.id).toBe(KEY_ID)
        expect(await opensEverything(ring)).toBe(5)
      }
    }, 60_000)
  }

  test('a new device restores the library from the destination through the engine', async () => {
    const w = world(11)
    const remote = remoteOf(w, 'fixture')
    const d = await device(11, w.clock, { sealer: createSealer(seededRng(12)) })
    const ring = createKeyring({ secrets: secretsVault(d.store), destId: 'fixture', rng: seededRng(13), argon2id })
    const id = d.engine.addDest({ remote, id: 'fixture', sealed: true, keyring: ring })
    await d.engine.round(id)
    // Locked: the engine learned the key files and asks for the passphrase, nothing was sent or taken.
    expect(d.engine.status().dests.find((x) => x.id === id)?.state).toBe('needs-passphrase')
    expect(await ring.unlock(SECOND)).toBe(1)
    await d.engine.round(id)
    // The first round listed the destination while locked; the next full listing takes what it skipped.
    w.clock.advance(31 * 60_000)
    await d.engine.round(id)
    expect(d.engine.status().dests.find((x) => x.id === id)?.state).toBe('ok')
    expect(d.ws.courses.list().map((c) => c.title)).toContain('Fixture pharmacology')
    expect(d.ws.cards.list().length).toBe(1)
    const source = d.ws.sources.list().find((s) => s.blobId === blobRef(FILE_ID))
    expect(source).toBeDefined()
    const file = await d.blobs.get(FILE_ID)
    expect(file).not.toBeNull()
    expect(new TextDecoder().decode(new Uint8Array(await (file as Blob).arrayBuffer()))).toBe(FILE_TEXT)
  }, 60_000)
})
