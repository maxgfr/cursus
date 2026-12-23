import type { Rng } from '../contracts/ports'
import type { Key } from '../contracts/remote'
import { sha256Hex } from '../log/codec'
import type { Secrets } from '../storage/secrets'
import type { DestKeyring } from '../sync/engine'
import {
  type Argon2id,
  ctx,
  deriveKek,
  deriveKekV2,
  fromBase64,
  KEK_V2_LABEL,
  PBKDF2_ITERATIONS,
  randomBytes,
  SALT_BYTES,
  toBase64,
} from './kdf'

/**
 * `keys/<sha256>.json`: the destination's data key (DEK) wrapped by a passphrase key (KEK).
 * Immutable and never deleted: a destination's key files are a union, one per (key, passphrase, version).
 * Changing the passphrase adds files; the old passphrase keeps opening the old ones.
 *
 * Version 1: KEK from PBKDF2-SHA256 (iterations in the file). Version 2: KEK from Argon2id with the costs of
 * `ARGON2ID_V2`, fixed by the version and absent from the file. Both wrap the same DEK with AES-GCM; the DEK and
 * every sealed object are the same whichever file opened it. Any other version is not read, and never rewritten.
 */
export interface KeyEnvelopeV1 {
  v: 1
  keyId: string
  kdf: { alg: 'PBKDF2-SHA256'; iterations: number; salt: string }
  wrap: { alg: 'AES-GCM'; iv: string; data: string }
}

export interface KeyEnvelopeV2 {
  v: 2
  keyId: string
  kdf: { alg: 'Argon2id'; salt: string }
  wrap: { alg: 'AES-GCM'; iv: string; data: string }
}

export type KeyEnvelope = KeyEnvelopeV1 | KeyEnvelopeV2

export interface KeyFile {
  key: Key
  body: Uint8Array
}

/** Shortest passphrase the app accepts: it is all that stands between a backup and anyone who reads it. */
export const PASSPHRASE_MIN_LENGTH = 10

/**
 * Version of the key file written for a new data key or a new passphrase. Still 1 in this release: builds before
 * version 2 read version 1 only and ignore a version-2 file, and such a build may still run on a device (an
 * installed PWA keeps its cached build until it is reopened), so a passphrase set now must open there too. Unlocking
 * already adds a version-2 file next to each version-1 file it opens (`unlock`). A later release, once every build in
 * use reads version 2, sets this to 2.
 */
export const KEY_FILE_WRITE_VERSION: 1 | 2 = 1

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true })
const KEY_ID = /^[0-9a-f]{16}$/
const B64 = /^[A-Za-z0-9+/]*={0,2}$/
const DEK_USAGES: KeyUsage[] = ['encrypt', 'decrypt']
const IV_BYTES = 12
/** Versions this build reads; a key file of any other version is reported, never opened or rewritten. */
export const KEY_FILE_VERSIONS: readonly number[] = [1, 2]

const wrapAadV1 = (keyId: string): Uint8Array<ArrayBuffer> => enc.encode(`cursus/1|key|${keyId}`)
const wrapAadV2 = (keyId: string): Uint8Array<ArrayBuffer> => ctx(KEK_V2_LABEL, enc.encode(keyId))

export function keyFileKey(body: Uint8Array): Key {
  return `keys/${sha256Hex(body)}.json`
}

/** The JSON object of a key file whose name matches its body; null otherwise. */
function jsonOf(file: KeyFile): Record<string, unknown> | null {
  if (keyFileKey(file.body) !== file.key) return null
  try {
    const x: unknown = JSON.parse(dec.decode(file.body))
    return typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : null
  } catch {
    return null // not JSON: not an envelope at all
  }
}

const b64Of = (s: unknown, bytes: number): boolean =>
  typeof s === 'string' && B64.test(s) && fromBase64(s).length === bytes

/** Strict parse; null for anything that is not a v1 or v2 envelope matching its file name. */
export function parseEnvelope(file: KeyFile): KeyEnvelope | null {
  const x = jsonOf(file)
  if (!x) return null
  const e = x as unknown as KeyEnvelope
  const common =
    typeof e.keyId === 'string' &&
    KEY_ID.test(e.keyId) &&
    e.wrap?.alg === 'AES-GCM' &&
    typeof e.wrap.iv === 'string' &&
    typeof e.wrap.data === 'string'
  if (!common) return null
  if (e.v === 1) {
    // Exactly what version 1 always accepted: never stricter, so no file a device once opened stops opening.
    const ok = e.kdf?.alg === 'PBKDF2-SHA256' && Number.isInteger(e.kdf.iterations) && typeof e.kdf.salt === 'string'
    return ok ? e : null
  }
  if (e.v === 2) {
    const ok =
      e.kdf?.alg === 'Argon2id' &&
      b64Of(e.kdf.salt, SALT_BYTES) &&
      b64Of(e.wrap.iv, IV_BYTES) &&
      B64.test(e.wrap.data) &&
      fromBase64(e.wrap.data).length === 32 + 16
    return ok ? e : null
  }
  return null
}

/**
 * The version of a key file this build does not read (a newer build wrote it); null for a file it reads, and for
 * anything that is not a key envelope at all (renamed, not JSON, no integer version).
 */
export function unsupportedVersion(file: KeyFile): number | null {
  const v = jsonOf(file)?.v
  return Number.isInteger(v) && !KEY_FILE_VERSIONS.includes(v as number) ? (v as number) : null
}

function fileOf(env: KeyEnvelope): KeyFile {
  const body = enc.encode(JSON.stringify(env))
  return { key: keyFileKey(body), body }
}

async function wrapV1(dek: CryptoKey, keyId: string, passphrase: string, rng: Rng, iterations: number) {
  const salt = randomBytes(rng, SALT_BYTES)
  const iv = randomBytes(rng, IV_BYTES)
  const kek = await deriveKek(passphrase, salt, iterations)
  const data = await crypto.subtle.wrapKey('raw', dek, kek, { name: 'AES-GCM', iv, additionalData: wrapAadV1(keyId) })
  return fileOf({
    v: 1,
    keyId,
    kdf: { alg: 'PBKDF2-SHA256', iterations, salt: toBase64(salt) },
    wrap: { alg: 'AES-GCM', iv: toBase64(iv), data: toBase64(new Uint8Array(data)) },
  })
}

async function wrapV2(dek: CryptoKey, keyId: string, passphrase: string, rng: Rng, argon2id: Argon2id) {
  const salt = randomBytes(rng, SALT_BYTES)
  const iv = randomBytes(rng, IV_BYTES)
  const kek = await deriveKekV2(passphrase, salt, argon2id)
  const data = await crypto.subtle.wrapKey('raw', dek, kek, { name: 'AES-GCM', iv, additionalData: wrapAadV2(keyId) })
  return fileOf({
    v: 2,
    keyId,
    kdf: { alg: 'Argon2id', salt: toBase64(salt) },
    wrap: { alg: 'AES-GCM', iv: toBase64(iv), data: toBase64(new Uint8Array(data)) },
  })
}

/** The KEK of an envelope (Argon2id errors surface as `KdfError`, never as a wrong passphrase). */
function kekOf(env: KeyEnvelope, passphrase: string, argon2id: Argon2id): Promise<CryptoKey> {
  return env.v === 1
    ? deriveKek(passphrase, fromBase64(env.kdf.salt), env.kdf.iterations)
    : deriveKekV2(passphrase, fromBase64(env.kdf.salt), argon2id)
}

/** Unwraps a DEK with a KEK; null when it does not open (wrong passphrase: the AES-GCM tag does not verify). */
async function unwrapWith(env: KeyEnvelope, kek: CryptoKey, extractable: boolean): Promise<CryptoKey | null> {
  try {
    return await crypto.subtle.unwrapKey(
      'raw',
      fromBase64(env.wrap.data),
      kek,
      {
        name: 'AES-GCM',
        iv: fromBase64(env.wrap.iv),
        additionalData: env.v === 1 ? wrapAadV1(env.keyId) : wrapAadV2(env.keyId),
      },
      { name: 'AES-GCM', length: 256 },
      extractable,
      DEK_USAGES,
    )
  } catch (e) {
    if (e instanceof DOMException && e.name === 'OperationError') return null // wrong passphrase
    throw e
  }
}

/** Version 2 first: once a passphrase has a version-2 file, its version-1 file is no longer needed to unlock. */
const byVersionDesc = (a: KeyEnvelope, b: KeyEnvelope): number => b.v - a.v

export interface KeyringOptions {
  secrets: Secrets
  destId: string
  rng: Rng
  /** Argon2id for version-2 key files: a Web Worker in the app, `argon2id.ts` in tests. */
  argon2id: Argon2id
  /** PBKDF2 iterations of version-1 files written here: 600 000 in the app, 1 000 in tests. */
  iterations?: number
  /** Overrides `KEY_FILE_WRITE_VERSION` (tests of the release that writes version 2). */
  writeVersion?: 1 | 2
}

export interface DestinationKeyring extends DestKeyring {
  learn(files: KeyFile[]): Promise<void>
  /**
   * A new data key for a destination being sealed; returns the key file to write there FIRST. It is then the only
   * unlocked key: one left by an earlier, unfinished attempt could otherwise seal the copy (`current()` takes the
   * smallest key id), and the passphrase just chosen would not open it on another device.
   */
  create(passphrase: string): Promise<KeyFile & { keyId: string }>
  /**
   * Unlocks every known key file this passphrase opens; returns how many keys became available. A key opened
   * through a version-1 file only also gets a version-2 file for the same passphrase, added to the known files in
   * one write (the sync round uploads it); nothing is removed, and if that fails the unlock still stands.
   * Throws `KdfError` when Argon2id could not run and nothing opened.
   */
  unlock(passphrase: string): Promise<number>
  /** New key file for the same data key under a new passphrase (needs the current one). */
  changePassphrase(current: string, next: string): Promise<KeyFile>
  /** Key files known for this destination. */
  files(): Promise<KeyFile[]>
  /** How many of the destination's key files are of a version this build does not read (a newer build's). */
  unreadable(): Promise<number>
  keyIdOf(file: KeyFile): string | null
  /** Forgets the unlocked keys on this device (the key files stay on the destination). */
  lock(): Promise<void>
}

/**
 * Per-destination keyring. Unlocked DEKs are stored as NON-extractable CryptoKeys in the device-only
 * `secrets` store, so a session restart does not ask the passphrase again and the raw key never
 * leaves WebCrypto. New uploads use the smallest unlocked keyId, so every device converges on one key.
 */
export function createKeyring(o: KeyringOptions): DestinationKeyring {
  const iterations = o.iterations ?? PBKDF2_ITERATIONS
  const writeVersion = o.writeVersion ?? KEY_FILE_WRITE_VERSION
  const dekName = (keyId: string): string => `dek:${o.destId}:${keyId}`
  const filesName = `keyfiles:${o.destId}`
  const newerName = `keyfiles-newer:${o.destId}`

  const knownFiles = async (): Promise<KeyFile[]> => (await o.secrets.get<KeyFile[]>(filesName)) ?? []
  /** One write of the known files: either every new file is known afterwards, or none is. */
  const remember = async (files: KeyFile[]): Promise<void> => {
    const known = await knownFiles()
    const keys = new Set(known.map((f) => f.key))
    const fresh = files.filter((f) => !keys.has(f.key) && parseEnvelope(f) !== null)
    if (fresh.length > 0) await o.secrets.set(filesName, [...known, ...fresh])
    const newer = files.filter((f) => unsupportedVersion(f) !== null).map((f) => f.key)
    if (newer.length > 0) {
      const seen = (await o.secrets.get<Key[]>(newerName)) ?? []
      const all = [...new Set([...seen, ...newer])].sort()
      if (all.length !== seen.length) await o.secrets.set(newerName, all)
    }
  }
  const unlockedIds = async (): Promise<string[]> => {
    const prefix = `dek:${o.destId}:`
    return (await o.secrets.names())
      .filter((n) => n.startsWith(prefix))
      .map((n) => n.slice(prefix.length))
      .sort()
  }
  const envelopes = async (): Promise<KeyEnvelope[]> =>
    (await knownFiles())
      .map(parseEnvelope)
      .filter((e): e is KeyEnvelope => e !== null)
      .sort(byVersionDesc)

  /** The key file a new passphrase gets for `dek`, checked to open again; with the data key it opens, non-extractable. */
  const wrapNew = async (
    dek: CryptoKey,
    keyId: string,
    passphrase: string,
  ): Promise<{ file: KeyFile; stored: CryptoKey }> => {
    const file =
      writeVersion === 1
        ? await wrapV1(dek, keyId, passphrase, o.rng, iterations)
        : await wrapV2(dek, keyId, passphrase, o.rng, o.argon2id)
    const env = parseEnvelope(file) as KeyEnvelope
    const stored = await unwrapWith(env, await kekOf(env, passphrase, o.argon2id), false)
    if (!stored) throw new Error('Freshly wrapped key does not unwrap')
    return { file, stored }
  }

  /** A version-2 file for a key a version-1 file just opened; the version-1 file is left exactly as it is. */
  const upgrade = async (dek: CryptoKey, keyId: string, passphrase: string): Promise<void> => {
    const file = await wrapV2(dek, keyId, passphrase, o.rng, o.argon2id)
    const env = parseEnvelope(file) as KeyEnvelope
    if (!(await unwrapWith(env, await kekOf(env, passphrase, o.argon2id), false))) return
    await remember([file])
  }

  const ring: DestinationKeyring = {
    async current() {
      for (const id of await unlockedIds()) {
        const key = await o.secrets.get<CryptoKey>(dekName(id))
        if (key) return { id, key }
      }
      return null
    },
    async byId(id) {
      return (await o.secrets.get<CryptoKey>(dekName(id))) ?? null
    },
    learn: remember,
    async files() {
      return knownFiles()
    },
    async unreadable() {
      return ((await o.secrets.get<Key[]>(newerName)) ?? []).length
    },
    keyIdOf(file) {
      return parseEnvelope(file)?.keyId ?? null
    },
    async create(passphrase) {
      const keyId = Array.from(randomBytes(o.rng, 8), (b) => b.toString(16).padStart(2, '0')).join('')
      const raw = randomBytes(o.rng, 32)
      const extractable = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, DEK_USAGES)
      raw.fill(0)
      const { file, stored } = await wrapNew(extractable, keyId, passphrase)
      await ring.lock()
      await o.secrets.set(dekName(keyId), stored)
      await remember([file])
      return { ...file, keyId }
    },
    async unlock(passphrase) {
      let n = 0
      let failure: unknown = null
      const upgrades: { dek: CryptoKey; keyId: string }[] = []
      for (const env of await envelopes()) {
        if (await ring.byId(env.keyId)) continue
        let kek: CryptoKey
        try {
          kek = await kekOf(env, passphrase, o.argon2id)
        } catch (e) {
          failure ??= e // Argon2id could not run here: another file (version 1) may still open the key
          continue
        }
        const dek = await unwrapWith(env, kek, false)
        if (!dek) continue
        await o.secrets.set(dekName(env.keyId), dek)
        n++
        if (env.v === 1) {
          // Best effort, like the upgrade itself: the key is stored and stays stored whatever happens here.
          const copy = await unwrapWith(env, kek, true).catch(() => null)
          if (copy) upgrades.push({ dek: copy, keyId: env.keyId })
        }
      }
      // Bounded: Argon2id in its worker times out (`connectArgon2id`), so a stuck worker never holds the unlock.
      for (const u of upgrades) {
        try {
          await upgrade(u.dek, u.keyId, passphrase)
        } catch {
          // The version-1 file still opens the key: the next unlock tries again.
        }
      }
      if (n === 0 && failure !== null) throw failure
      return n
    },
    async changePassphrase(current, next) {
      let failure: unknown = null
      for (const env of await envelopes()) {
        let kek: CryptoKey
        try {
          kek = await kekOf(env, current, o.argon2id)
        } catch (e) {
          failure ??= e
          continue
        }
        const dek = await unwrapWith(env, kek, true)
        if (!dek) continue
        const { file } = await wrapNew(dek, env.keyId, next)
        await remember([file])
        return file
      }
      if (failure !== null) throw failure
      throw new RangeError('The current passphrase opens none of the key files')
    },
    async lock() {
      for (const id of await unlockedIds()) await o.secrets.delete(dekName(id))
    },
  }
  return ring
}
