import { expect, test } from 'bun:test'
import * as Y from 'yjs'
import { captureUpdates, saveAll, UnsavedEditsError } from '../../core/log/origins'
import { idbStore } from '../../core/storage/idbStore'
import { draftKey, keepDraft, newCardCourse, newCardId, readDraft, sameFields, saveThenDropDraft } from './draft.ts'

test('a new card is only a route id until Save: it names its course', () => {
  expect(newCardCourse(newCardId('c1'))).toBe('c1')
  expect(newCardCourse('card-123')).toBeNull()
  expect(draftKey('x')).toBe('draft:card:x')
})

test('a draft is unsaved while any field differs', () => {
  const a = { kind: 'basic' as const, front: 'a', back: 'b' }
  expect(sameFields(a, { ...a })).toBe(true)
  expect(sameFields(a, { ...a, kind: 'cloze' })).toBe(false)
  expect(sameFields(a, { ...a, back: '' })).toBe(false)
})

test('on a full disk Save keeps the draft, the only copy a reload would leave, until the card is saved', async () => {
  const store = idbStore({ name: `cursus-test-draft-${crypto.randomUUID()}` })
  const doc = new Y.Doc()
  const listeners = new Set<() => void>()
  let full = true
  let written = 0
  const capture = captureUpdates(
    doc,
    async () => {
      if (full) throw new DOMException('full', 'QuotaExceededError')
      written++
    },
    { onChange: () => listeners.forEach((fn) => void fn()), setTimer: () => () => {} },
  )
  const rt = {
    store,
    capture,
    saveAll: () => saveAll(capture, () => capture.settled()),
    subscribeSave: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  const empty = { kind: 'basic' as const, front: '', back: '' }
  const card = { ...empty, front: 'Xylem carries?' }
  const errors: unknown[] = []
  const save = () => saveThenDropDraft(rt, 'c1', card, empty, (e) => errors.push(e))

  doc.getMap('m').set('front', card.front)
  await expect(save()).rejects.toBeInstanceOf(UnsavedEditsError)
  expect((await readDraft(store, 'c1'))?.fields).toEqual(card)

  // Space freed: the edit is saved after all, and its draft goes, so the card is not saved a second time.
  full = false
  await capture.retry()
  expect(written).toBe(1)
  for (let i = 0; i < 100 && (await readDraft(store, 'c1')) !== null; i++) await Bun.sleep(2)
  expect(await readDraft(store, 'c1')).toBeNull()

  // With room on the disk, Save drops the draft at once.
  await keepDraft(store, 'c1', card, empty)
  doc.getMap('m').set('front', 'again')
  await save()
  expect(await readDraft(store, 'c1')).toBeNull()
  expect(errors).toEqual([])
  store.close()
})
