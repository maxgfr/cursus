import { describe, expect, test } from 'bun:test'
import { computeStatus, type EngineStatus } from '../core/sync/status'
import { summarize } from './syncSummary.ts'

const protectedOnOne: EngineStatus = {
  dests: [{ id: 'd', label: 'D', state: 'ok', unconfirmed: 0, incoming: 0, corrupt: 0 }],
  unsealed: 0,
  needsUpgrade: 0,
  safe: true,
  alarm: false,
  protectedOn: 1,
  unsaved: 0,
}
const saved = { unsaved: 0, blocked: false, versionChanged: false }

describe('summarize', () => {
  test('verified and nothing local since: protected', () => {
    expect(summarize(protectedOnOne, saved, true, null, false)).toEqual({ kind: 'protected', count: 1 })
  })

  test('an edit waiting for the local log is never protected', () => {
    expect(summarize(protectedOnOne, { ...saved, unsaved: 1 }, true, null, false).kind).not.toBe('protected')
  })

  test('a local change newer than the cached status is never protected', () => {
    expect(summarize(protectedOnOne, saved, true, null, true)).toEqual({ kind: 'syncing' })
  })

  test('offline with a newer local change says offline, not protected', () => {
    expect(summarize(protectedOnOne, saved, false, null, true)).toEqual({ kind: 'offline' })
  })

  test('a library split over two backups, complete in neither, is not protected yet', () => {
    const half = (id: string, key: string) => ({
      runtime: { id, label: id, state: 'ok' as const, incoming: 0, corrupt: 0 },
      confirmed: new Set([key]),
    })
    const i = { now: 0, local: new Set(['a', 'b']), seen: {}, unsealed: 0, needsUpgrade: 0 }
    const split = computeStatus({ ...i, dests: [half('d1', 'a'), half('d2', 'b')] })
    expect(summarize(split, saved, true, null, false)).toEqual({ kind: 'syncing' })
    const whole = computeStatus({ ...i, dests: [half('d1', 'a'), { ...half('d2', 'b'), confirmed: i.local }] })
    expect(summarize(whole, saved, true, null, false)).toEqual({ kind: 'protected', count: 1 })
  })
})
