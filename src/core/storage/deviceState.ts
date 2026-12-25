import type { LocalStore, Rng, WriteOp } from '../contracts/ports'
import { type Argon2id, ctx, deriveKekV2, fromBase64, randomBytes, SALT_BYTES, toBase64 } from '../crypto/kdf'
import { cloudkitSecretName } from '../sync/providers/cloudkitAuth'
import { secretKey, secretsVault } from './secrets'

/**
 * What stays on a device and that no backup of the library carries: the conversations with the AI, what it read on
 * photos, unsaved card drafts, questions of an older version not moved into the library yet, the quiz under way, the AI provider with its keys, and the sync destinations with
 * their sign-ins. The browser keeps all of it per address, so it does not follow the app to another one. A backup
 * file can carry it next to the library, encrypted with a password chosen for that file (docs/moving-address.md).
 *
 * Never carried: this device's identity and place in the sync log (two devices must not share them), the app
 * password, AI work under way (both devices would do it, and pay for it), encryption keys of sealed destinations (they cannot leave the browser: the passphrase is asked again) and
 * folders picked on this device (the browser grants them per address).
 */
export interface DeviceState {
  v: 1
  kv: Record<string, unknown>
  secrets: Record<string, unknown>
}

/** Name of the entry in a `.cursus` file. Not a sync key: builds that do not know it leave it out of an import. */
export const DEVICE_ENTRY = 'device/v1.json'

const CHAT = 'ai:chat:'
const KV_PREFIXES = [CHAT, 'photo-ai:', 'draft:card:', 'deck:questions:']
const KV_KEYS = new Set(['quiz:run', 'photos:mode', 'ui:locale'])
const carriedKv = (key: string): boolean => KV_KEYS.has(key) || KV_PREFIXES.some((p) => key.startsWith(p))

const AI_CONFIG = 'ai-config'
/** The refreshed list of models and what was checked of them: without these the model chosen may look unavailable. */
const AI_CATALOG = 'ai-catalog'
const AI_REST = new Set([AI_CATALOG, 'ai-device-checks'])
const AI_KEY = 'ai-key-'
const DEST = 'dest:'
/** Destinations that are a folder of this device: the browser would have to grant them again. */
const FOLDERS = new Set(['folder', 'icloud'])

interface DestLike {
  id: string
  kind: string
  secretName?: string
  container?: string
  environment?: string
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const isDest = (name: string, x: unknown): x is DestLike =>
  isObject(x) && typeof x.kind === 'string' && typeof x.label === 'string' && name === DEST + String(x.id)

/** Names of the secrets that may be carried: the AI's, the destinations, and the sign-ins these point to. */
function carriedSecrets(secrets: Readonly<Record<string, unknown>>): Set<string> {
  const names = new Set<string>()
  for (const [name, value] of Object.entries(secrets)) {
    if (name === AI_CONFIG || AI_REST.has(name) || name.startsWith(AI_KEY)) names.add(name)
    if (!name.startsWith(DEST) || !isDest(name, value) || FOLDERS.has(value.kind)) continue
    names.add(name)
    // Only a sign-in: never a name this app uses for something else.
    if (typeof value.secretName === 'string' && isObject(secrets[value.secretName])) names.add(value.secretName)
    // CloudKit's is a token under a name of its own.
    if (value.kind === 'cloudkit') {
      const name = cloudkitSecretName(String(value.container), String(value.environment))
      if (typeof secrets[name] === 'string') names.add(name)
    }
  }
  return names
}

const pick = (from: Readonly<Record<string, unknown>>, keep: (name: string) => boolean): Record<string, unknown> =>
  Object.fromEntries(Object.entries(from).filter(([name, value]) => value !== undefined && keep(name)))

export async function readDeviceState(store: LocalStore): Promise<DeviceState> {
  const vault = secretsVault(store)
  const secrets: Record<string, unknown> = {}
  for (const name of await vault.names()) secrets[name] = await vault.get(name)
  const names = carriedSecrets(secrets)
  const kv = await store.read(['kv'], async (tx) => {
    const keys = (await tx.getAllKeys('kv')).filter((k): k is string => typeof k === 'string' && carriedKv(k))
    const values = await Promise.all(keys.map((k) => tx.get<unknown>('kv', k)))
    return Object.fromEntries(keys.map((k, i) => [k, values[i]]))
  })
  return { v: 1, kv, secrets: pick(secrets, (n) => names.has(n)) }
}

interface Chat {
  id: string
  updatedAt: number
  messages: unknown[]
}

const isChat = (c: unknown): c is Chat =>
  isObject(c) && typeof c.id === 'string' && typeof c.updatedAt === 'number' && Array.isArray(c.messages)
const chatsOf = (x: unknown): Chat[] => (isObject(x) && Array.isArray(x.chats) ? x.chats.filter(isChat) : [])

/** Whether `a` begins with the whole of `b`, answers and photos included: then it is the same conversation, further on. */
const continues = (a: Chat, b: Chat): boolean =>
  b.messages.length <= a.messages.length &&
  b.messages.every((m, i) => JSON.stringify(m) === JSON.stringify(a.messages[i]))

/** The copies of a conversation continued differently on two devices: `<id>~1`, `<id>~2`… An id holds no `~` itself. */
const rootOf = (id: string): string => id.split('~')[0] as string

/**
 * Both sides' conversations. One that only went further on a side is kept as it is there; one that differs is kept
 * twice. Copies are recognised by what they say, so importing again, or back and forth, adds nothing.
 */
function mergeChats(here: unknown, there: unknown): { chats: Chat[]; added: number } {
  const mine = chatsOf(here)
  const chats = new Map(mine.map((c) => [c.id, c]))
  for (const c of chatsOf(there)) {
    const root = rootOf(c.id)
    const versions = [...chats.values()].filter((k) => rootOf(k.id) === root)
    if (versions.some((k) => continues(k, c))) continue
    const earlier = versions.find((k) => continues(c, k))
    if (earlier) {
      chats.set(earlier.id, { ...c, id: earlier.id })
      continue
    }
    let id = c.id
    for (let n = 1; chats.has(id); n++) id = `${root}~${n}`
    chats.set(id, { ...c, id })
  }
  return { chats: [...chats.values()].sort((a, b) => b.updatedAt - a.updatedAt), added: chats.size - mine.length }
}

/** The AI settings of both: the provider and model of the file where none was chosen here, the choices made here first. */
function mergeConfig(here: Record<string, unknown>, there: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...there, ...here }
  if (isObject(there.efforts) && isObject(here.efforts)) merged.efforts = { ...there.efforts, ...here.efforts }
  return merged
}

/** What came back: conversations, AI keys, and the ids of the destinations to attach. */
export interface DeviceRestored {
  chats: number
  keys: number
  destinations: string[]
}

/**
 * Adds what a file carried to this device. Like an import of the library it only adds: what this device already has
 * under the same name stays, and conversations are merged. It reads and writes in one transaction, so nothing another
 * tab saves meanwhile is lost, and everything lands or nothing does. Names this build does not carry are left out, so
 * a file cannot touch anything else of the device.
 */
export async function restoreDeviceState(store: LocalStore, state: DeviceState): Promise<DeviceRestored> {
  let out: DeviceRestored = { chats: 0, keys: 0, destinations: [] }
  const names = carriedSecrets(state.secrets)
  await store.update(['kv', 'secrets'], async (tx) => {
    out = { chats: 0, keys: 0, destinations: [] }
    const ops: WriteOp[] = []
    for (const [key, value] of Object.entries(pick(state.kv, carriedKv))) {
      const here = await tx.get<unknown>('kv', key)
      if (key.startsWith(CHAT)) {
        const { chats, added } = mergeChats(here, value)
        out.chats += added
        if (chats.length > 0) ops.push({ put: 'kv', key, value: { v: 1, chats } })
      } else if (here === undefined) ops.push({ put: 'kv', key, value })
    }
    const config = await tx.get<unknown>('secrets', secretKey(AI_CONFIG))
    const chosen = isObject(config) && Boolean(config.providerId)
    for (const [name, value] of Object.entries(pick(state.secrets, (n) => names.has(n)))) {
      // The list of models goes with the model of the file: the one chosen here may not be on it.
      if (name === AI_CATALOG && chosen) continue
      const key = secretKey(name)
      const here = await tx.get<unknown>('secrets', key)
      if (name === AI_CONFIG && isObject(here) && isObject(value) && !chosen)
        ops.push({ put: 'secrets', key, value: mergeConfig(here, value) })
      if (here !== undefined) continue
      ops.push({ put: 'secrets', key, value })
      if (name.startsWith(AI_KEY)) out.keys++
      if (name.startsWith(DEST)) out.destinations.push(name.slice(DEST.length))
    }
    return ops
  })
  return out
}

/** The entry is damaged, or of a version this build does not read: no password would open it. */
export class DeviceStateError extends Error {
  constructor(m: string, options?: { cause?: unknown }) {
    super(m, options)
    this.name = 'DeviceStateError'
  }
}

interface Sealed {
  v: 1
  kdf: { alg: 'Argon2id'; salt: string }
  wrap: { alg: 'AES-GCM'; iv: string; data: string }
  body: { alg: 'AES-GCM'; iv: string; data: string }
}

const IV_BYTES = 12
const AAD_KEY = ctx('cursus/v1/device-key')
const AAD_BODY = ctx('cursus/v1/device-body')
const gcm = (iv: Uint8Array, additionalData: Uint8Array<ArrayBuffer>) => ({
  name: 'AES-GCM',
  iv: new Uint8Array(iv),
  additionalData,
})

/**
 * Encrypts the state with a password: a random AES-256-GCM key, itself wrapped by a key from the password (Argon2id,
 * the costs of key envelope version 2, `kdf.ts`).
 */
export async function sealDeviceState(
  state: DeviceState,
  password: string,
  o: { rng: Rng; argon2id: Argon2id },
): Promise<Uint8Array> {
  const salt = randomBytes(o.rng, SALT_BYTES)
  const kek = await deriveKekV2(password, salt, o.argon2id)
  const key = await crypto.subtle.importKey('raw', randomBytes(o.rng, 32), { name: 'AES-GCM' }, true, ['encrypt'])
  const [wrapIv, bodyIv] = [randomBytes(o.rng, IV_BYTES), randomBytes(o.rng, IV_BYTES)]
  const wrapped = await crypto.subtle.wrapKey('raw', key, kek, gcm(wrapIv, AAD_KEY))
  const plain = new TextEncoder().encode(JSON.stringify(state))
  const body = await crypto.subtle.encrypt(gcm(bodyIv, AAD_BODY), key, plain)
  const sealed: Sealed = {
    v: 1,
    kdf: { alg: 'Argon2id', salt: toBase64(salt) },
    wrap: { alg: 'AES-GCM', iv: toBase64(wrapIv), data: toBase64(new Uint8Array(wrapped)) },
    body: { alg: 'AES-GCM', iv: toBase64(bodyIv), data: toBase64(new Uint8Array(body)) },
  }
  return new TextEncoder().encode(JSON.stringify(sealed))
}

function parseSealed(bytes: Uint8Array): { salt: Uint8Array; wrap: Uint8Array[]; body: Uint8Array[] } {
  try {
    const x = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Sealed
    if (x.v !== 1 || x.kdf.alg !== 'Argon2id' || x.wrap.alg !== 'AES-GCM' || x.body.alg !== 'AES-GCM')
      throw new Error('unknown version')
    const salt = fromBase64(x.kdf.salt)
    const wrap = [fromBase64(x.wrap.iv), fromBase64(x.wrap.data)]
    const body = [fromBase64(x.body.iv), fromBase64(x.body.data)]
    if (salt.length !== SALT_BYTES || wrap[0]?.length !== IV_BYTES || body[0]?.length !== IV_BYTES)
      throw new Error('wrong lengths')
    return { salt, wrap, body }
  } catch (e) {
    throw new DeviceStateError('The device part of this backup cannot be read', { cause: e })
  }
}

/** The state of a file; null when the password is wrong. Throws `DeviceStateError` when the entry itself is unreadable. */
export async function openDeviceState(
  bytes: Uint8Array,
  password: string,
  argon2id: Argon2id,
): Promise<DeviceState | null> {
  const { salt, wrap, body } = parseSealed(bytes)
  const kek = await deriveKekV2(password, salt, argon2id)
  const key = await crypto.subtle
    .unwrapKey(
      'raw',
      new Uint8Array(wrap[1] as Uint8Array),
      kek,
      gcm(wrap[0] as Uint8Array, AAD_KEY),
      { name: 'AES-GCM' },
      false,
      ['decrypt'],
    )
    .catch(() => null)
  if (key === null) return null
  try {
    const plain = await crypto.subtle.decrypt(
      gcm(body[0] as Uint8Array, AAD_BODY),
      key,
      new Uint8Array(body[1] as Uint8Array),
    )
    const state = JSON.parse(new TextDecoder().decode(plain)) as DeviceState
    if (state.v !== 1 || !isObject(state.kv) || !isObject(state.secrets)) throw new Error('unknown shape')
    return state
  } catch (e) {
    throw new DeviceStateError('The device part of this backup is damaged', { cause: e })
  }
}
