import { describe, expect, test } from 'bun:test'
import type { LocalStore } from '../contracts/ports'
import { argon2id } from '../crypto/argon2id'
import { seededRng } from '../ports/rng'
import {
  type DeviceState,
  DeviceStateError,
  openDeviceState,
  readDeviceState,
  restoreDeviceState,
  sealDeviceState,
} from './deviceState'
import { memoryStore } from './memoryStore'
import { secretsVault } from './secrets'

const chat = (id: string, updatedAt: number, text = id) => ({
  id,
  title: text,
  updatedAt,
  messages: [{ role: 'user', text }],
})
const chats = (...list: ReturnType<typeof chat>[]) => ({ v: 1, chats: list })
const kvOf = (s: LocalStore, key: string) => s.read(['kv'], (tx) => tx.get<unknown>('kv', key))

/** A device in use: everything it keeps outside the library, and what only belongs to it. */
async function used(): Promise<LocalStore> {
  const s = memoryStore()
  const kv: Record<string, unknown> = {
    'ai:chat:c1': chats(chat('a', 2), chat('b', 1)),
    'ai:chat:-': chats(chat('home', 3)),
    'photo-ai:p1': { photoId: 'p1', at: 1 },
    'deck:questions:s1': { drafts: [], rejected: ['old'] },
    'draft:card:x': { fields: { front: 'half written' } },
    'quiz:run': { v: 1 },
    'photos:mode': 'on-demand',
    'ui:locale': 'fr',
    deviceId: 'old-device',
    seq: 41,
    workspaceId: 'w1',
    'guard.password': { v: 1 },
    'ai:jobs': { v: 1, jobs: [] },
  }
  await s.commit(Object.entries(kv).map(([key, value]) => ({ put: 'kv' as const, key, value })))
  const vault = secretsVault(s)
  await vault.set('ai-config', { language: 'auto', providerId: 'mistral', modelId: 'm' })
  await vault.set('ai-catalog', { providers: [] })
  await vault.set('ai-device-checks', { mistral: { ok: true } })
  await vault.set('ai-key-mistral', 'sk-one')
  await vault.set('ai-key-openai', 'sk-two')
  await vault.set('dest:d1', { kind: 'dropbox', id: 'd1', label: 'Dropbox', secretName: 'dropbox:root' })
  await vault.set('dropbox:root', { refreshToken: 'r' })
  await vault.set('dest:s1', { kind: 's3', id: 's1', label: 'Bucket', secretAccessKey: 'k' })
  await vault.set('dest:k1', { kind: 'cloudkit', id: 'k1', label: 'iCloud', container: 'c', environment: 'production' })
  await vault.set('cloudkit-c-production', 'apple-token')
  await vault.set('dest:f1', { kind: 'folder', id: 'f1', label: 'Folder' })
  await vault.set('dek:s1:0011', await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']))
  await vault.set('dest-draft:zz', { kind: 's3' })
  return s
}

describe('what a device keeps outside the library', () => {
  test('goes to an empty device whole, and nothing that is this device alone does', async () => {
    const state = await readDeviceState(await used())
    expect(Object.keys(state.kv).sort()).toEqual([
      'ai:chat:-',
      'ai:chat:c1',
      'deck:questions:s1',
      'draft:card:x',
      'photo-ai:p1',
      'photos:mode',
      'quiz:run',
      'ui:locale',
    ])
    expect(Object.keys(state.secrets).sort()).toEqual([
      'ai-catalog',
      'ai-config',
      'ai-device-checks',
      'ai-key-mistral',
      'ai-key-openai',
      'cloudkit-c-production',
      'dest:d1',
      'dest:k1',
      'dest:s1',
      'dropbox:root',
    ])
    const fresh = memoryStore()
    const rng = seededRng(1)
    const bytes = await sealDeviceState(state, 'a long password', { rng, argon2id })
    const opened = (await openDeviceState(bytes, 'a long password', argon2id)) as DeviceState
    expect(await restoreDeviceState(fresh, opened)).toEqual({ chats: 3, keys: 2, destinations: ['d1', 'k1', 's1'] })
    expect(await readDeviceState(fresh)).toEqual(state)
  })

  test('the file shows nothing without the password, and a damaged one is told apart from a wrong password', async () => {
    const bytes = await sealDeviceState(await readDeviceState(await used()), 'a long password', {
      rng: seededRng(2),
      argon2id,
    })
    const text = new TextDecoder().decode(bytes)
    for (const secret of ['sk-one', 'mistral', 'half written', 'Dropbox']) expect(text).not.toContain(secret)
    expect(await openDeviceState(bytes, 'a wrong password', argon2id)).toBeNull()

    const sealed = JSON.parse(text)
    const data = atob(sealed.body.data)
    sealed.body.data = btoa(String.fromCharCode(data.charCodeAt(0) ^ 1) + data.slice(1))
    const encode = (x: unknown) => new TextEncoder().encode(typeof x === 'string' ? x : JSON.stringify(x))
    for (const bad of [encode(sealed), encode({ v: 2 }), encode('not json'), encode({ ...sealed, v: 2 })])
      expect(openDeviceState(bad, 'a long password', argon2id)).rejects.toBeInstanceOf(DeviceStateError)
  })

  test('only adds: what the device already has stays, conversations are merged', async () => {
    const s = memoryStore()
    const vault = secretsVault(s)
    await s.commit([
      { put: 'kv', key: 'ai:chat:c1', value: chats({ ...chat('a', 9), title: 'newer here' }, chat('mine', 5)) },
      { put: 'kv', key: 'ui:locale', value: 'de' },
    ])
    await vault.set('ai-key-mistral', 'sk-mine')
    await vault.set('ai-config', { language: 'fr', efforts: { 'x/y': 'low' } })
    const restored = await restoreDeviceState(s, await readDeviceState(await used()))
    expect(restored).toEqual({ chats: 2, keys: 1, destinations: ['d1', 'k1', 's1'] })
    expect(await kvOf(s, 'ai:chat:c1')).toEqual(
      chats({ ...chat('a', 9), title: 'newer here' }, chat('mine', 5), chat('b', 1)),
    )
    expect(await kvOf(s, 'ui:locale')).toBe('de')
    expect(await vault.get('ai-key-mistral')).toBe('sk-mine')
    // No provider was chosen here: the one of the file comes in, the language chosen here stays.
    expect(await vault.get('ai-config')).toEqual({
      language: 'fr',
      providerId: 'mistral',
      modelId: 'm',
      efforts: { 'x/y': 'low' },
    })
    // A second time, nothing is left to add.
    expect(await restoreDeviceState(s, await readDeviceState(await used()))).toEqual({
      chats: 0,
      keys: 0,
      destinations: [],
    })
  })

  test('a conversation continued on both sides keeps both, once', async () => {
    const said = (id: string, updatedAt: number, ...texts: string[]) => ({
      ...chat(id, updatedAt),
      messages: texts.map((text) => ({ role: 'user', text })),
    })
    const state = (...list: ReturnType<typeof said>[]): DeviceState => ({
      v: 1,
      kv: { 'ai:chat:c': chats(...list) },
      secrets: {},
    })
    const s = memoryStore()
    await s.commit([
      { put: 'kv', key: 'ai:chat:c', value: chats(said('split', 9, 'a', 'here'), said('longer', 8, 'a', 'b')) },
    ])
    const file = state(said('split', 7, 'a', 'there'), said('longer', 10, 'a'), said('other', 1, 'x'))
    expect(await restoreDeviceState(s, file)).toMatchObject({ chats: 2 })
    const merged = chats(
      said('split', 9, 'a', 'here'),
      said('longer', 8, 'a', 'b'),
      { ...said('split~1', 7, 'a', 'there'), title: 'split' },
      said('other', 1, 'x'),
    )
    expect(await kvOf(s, 'ai:chat:c')).toEqual(merged)
    expect(await restoreDeviceState(s, file)).toMatchObject({ chats: 0 })
    expect(await kvOf(s, 'ai:chat:c')).toEqual(merged)
    // A third version made at the same moment, and the same words with another answer, are kept as well.
    const again = said('split', 7, 'a', 'elsewhere')
    const answered = {
      ...said('split', 7, 'a', 'here'),
      messages: [
        { role: 'user', text: 'a' },
        { role: 'x', rich: 1 },
      ],
    }
    expect(await restoreDeviceState(s, state(again, answered as never))).toMatchObject({ chats: 2 })
    // Sent back to the device it comes from, a copy is known for what it is.
    const back = memoryStore()
    await back.commit([{ put: 'kv', key: 'ai:chat:c', value: chats(said('split', 7, 'a', 'there')) }])
    expect(await restoreDeviceState(back, { v: 1, kv: { 'ai:chat:c': merged }, secrets: {} })).toMatchObject({
      chats: 3,
    })
    // Continued on the other side only: its latest state comes in.
    await restoreDeviceState(s, state(said('longer', 11, 'a', 'b', 'c')))
    expect(await kvOf(s, 'ai:chat:c')).toMatchObject({ chats: [{ id: 'longer', updatedAt: 11 }, {}, {}, {}, {}, {}] })
  })

  test('the AI set up here keeps its list of models; the settings made here stay', async () => {
    const s = memoryStore()
    const vault = secretsVault(s)
    await vault.set('ai-config', { language: 'auto', providerId: 'local', modelId: 'small' })
    await restoreDeviceState(s, await readDeviceState(await used()))
    expect(await vault.get('ai-config')).toEqual({ language: 'auto', providerId: 'local', modelId: 'small' })
    expect(await vault.get('ai-catalog')).toBeUndefined()
  })

  test('a write that fails restores nothing at all, so trying again starts afresh', async () => {
    const s = memoryStore()
    const state = await readDeviceState(await used())
    const full: LocalStore = { ...s, update: () => Promise.reject(new Error('full')) }
    expect(restoreDeviceState(full, state)).rejects.toThrow('full')
    expect(await readDeviceState(s)).toEqual({ v: 1, kv: {}, secrets: {} })
    expect(await restoreDeviceState(s, state)).toEqual({ chats: 3, keys: 2, destinations: ['d1', 'k1', 's1'] })
  })

  test('a file cannot reach anything else of the device', async () => {
    const s = memoryStore()
    const state: DeviceState = {
      v: 1,
      kv: { deviceId: 'clone', seq: 1, workspaceId: 'other', 'guard.password': {}, 'ai:chat:c': 'nonsense' },
      secrets: {
        'dek:s1:00': 'x',
        'password-seals': ['s1'],
        'dest:a': { kind: 's3', id: 'b', label: 'Name and id differ' },
        'dest:p': { kind: 'dropbox', id: 'p', label: 'P', secretName: 'ai-key-x', extra: 1 },
      },
    }
    expect(await restoreDeviceState(s, state)).toEqual({ chats: 0, keys: 0, destinations: ['p'] })
    expect(await s.read(['kv'], (tx) => tx.getAllKeys('kv'))).toEqual([])
    expect(await secretsVault(s).names()).toEqual(['dest:p'])
  })
})
