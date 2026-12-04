import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Key } from '../../src/core/contracts/remote'
import type { KeyFile } from '../../src/core/crypto/keyring'

/** The frozen sealed destination of the version-1 key file build (tests/fixtures/sealed-v1, see its README). */
export const SEALED_V1 = {
  root: join(import.meta.dir, '../fixtures/sealed-v1/remote'),
  first: 'fixture passphrase one',
  second: 'fixture passphrase two',
  keyId: '51da211cda1d91c6',
  fileId: '559e12b340829766420ceac5a9c21f27af7896a412d326ab0836744454058819',
  fileText: 'fixture file: a scanned page',
  course: 'Fixture pharmacology',
} as const

/** Every object of the frozen root, by key, bytes as stored. */
export function sealedV1Snapshot(): Map<Key, Uint8Array> {
  const out = new Map<Key, Uint8Array>()
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path, `${prefix}${name}/`)
      else out.set(`${prefix}${name}`, new Uint8Array(readFileSync(path)))
    }
  }
  walk(SEALED_V1.root, '')
  return out
}

export const sealedV1KeyFiles = (): KeyFile[] =>
  [...sealedV1Snapshot()].filter(([k]) => k.startsWith('keys/')).map(([key, body]) => ({ key, body }))
