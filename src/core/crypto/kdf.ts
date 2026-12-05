import type { Rng } from '../contracts/ports'

/** OWASP 2023 figure for PBKDF2-HMAC-SHA256 (key envelope and guard version 1). Tests inject 1 000. */
export const PBKDF2_ITERATIONS = 600_000
export const SALT_BYTES = 16

/**
 * Argon2id costs of key envelope version 2 (pqbox's defaults: 64 MiB, 3 passes, 1 lane, 32-byte key). They are
 * constants of the format version, never read from a key file: costs that come with the data come from whoever
 * wrote it. Changing any of them is a new version.
 */
export const ARGON2ID_V2 = Object.freeze({ mCost: 65_536, tCost: 3, pCost: 1, length: 32 })

/** Label of key envelope version 2: the AAD of its wrap is `ctx(KEK_V2_LABEL, keyId)`. */
export const KEK_V2_LABEL = 'cursus/v2/kek'

/**
 * Argon2id with the costs of `ARGON2ID_V2`, over the UTF-8 bytes of an already NFC-normalised passphrase: 32 bytes.
 * The app runs it in a Web Worker (`src/workers/argon2id.worker.ts`); `argon2id.ts` is the implementation.
 */
export type Argon2id = (passphrase: string, salt: Uint8Array) => Promise<Uint8Array>

/** Argon2id or its worker failed (out of memory, worker blocked): not a wrong passphrase. */
export class KdfError extends Error {
  constructor(m: string, options?: { cause?: unknown }) {
    super(m, options)
    this.name = 'KdfError'
  }
}

const enc = new TextEncoder()

/** Random bytes from the injected Rng (crypto in the app, seeded in tests). */
export function randomBytes(rng: Rng, n: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(n))
  for (let i = 0; i < n; i += 4) {
    const x = rng.u32()
    for (let j = 0; j < 4 && i + j < n; j++) out[i + j] = (x >>> (8 * j)) & 0xff
  }
  return out
}

/**
 * Key-encryption key from a passphrase: PBKDF2-SHA256 → AES-GCM 256, usable only to wrap and unwrap
 * data keys, never extractable. The passphrase is NFC-normalised so the same words typed on iPad and
 * Mac give the same key.
 */
export async function deriveKek(
  passphrase: string,
  salt: Uint8Array,
  iterations = PBKDF2_ITERATIONS,
): Promise<CryptoKey> {
  if (passphrase.length === 0) throw new RangeError('Empty passphrase')
  if (!Number.isInteger(iterations) || iterations < 1) throw new RangeError(`Invalid iterations ${iterations}`)
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase.normalize('NFC')), 'PBKDF2', false, [
    'deriveKey',
  ])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(salt), iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey'],
  )
}

/**
 * Key-encryption key of key envelope version 2: Argon2id (`ARGON2ID_V2`) over the NFC-normalised passphrase →
 * AES-GCM 256, usable only to wrap and unwrap data keys, never extractable. The raw derived bytes are wiped.
 */
export async function deriveKekV2(passphrase: string, salt: Uint8Array, argon2id: Argon2id): Promise<CryptoKey> {
  if (passphrase.length === 0) throw new RangeError('Empty passphrase')
  if (salt.length !== SALT_BYTES) throw new RangeError(`Invalid salt length ${salt.length}`)
  let raw: Uint8Array
  try {
    raw = await argon2id(passphrase.normalize('NFC'), salt)
  } catch (e) {
    throw e instanceof KdfError ? e : new KdfError('Argon2id failed', { cause: e })
  }
  try {
    if (raw.length !== ARGON2ID_V2.length) throw new KdfError(`Argon2id gave ${raw.length} bytes`)
    return await crypto.subtle.importKey('raw', new Uint8Array(raw), { name: 'AES-GCM' }, false, [
      'wrapKey',
      'unwrapKey',
    ])
  } finally {
    raw.fill(0)
  }
}

/**
 * pqbox's context encoding: `UTF-8(label) | 0x00 | for each field: u32 big-endian length | field`, so that no two
 * different inputs give the same bytes.
 */
export function ctx(label: string, ...fields: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const head = enc.encode(label)
  const out = new Uint8Array(new ArrayBuffer(head.length + 1 + fields.reduce((n, f) => n + 4 + f.length, 0)))
  out.set(head, 0)
  const view = new DataView(out.buffer)
  let i = head.length + 1
  for (const f of fields) {
    view.setUint32(i, f.length)
    out.set(f, i + 4)
    i += 4 + f.length
  }
  return out
}

export function toBase64(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}

export function fromBase64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s)
  const out = new Uint8Array(new ArrayBuffer(bin.length))
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
