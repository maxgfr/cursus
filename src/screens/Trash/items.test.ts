import { expect, test } from 'bun:test'
import * as Y from 'yjs'
import { createWorkspace } from '../../core/model/workspace'
import { virtualClock } from '../../core/ports/clock'
import { seededRng } from '../../core/ports/rng'
import { purgeable, purgeItems, trashItems } from './items.ts'

function device(seed: number) {
  const clock = virtualClock(1_000)
  const doc = new Y.Doc()
  return { doc, ws: createWorkspace(doc, { rng: seededRng(seed, clock), clock, deviceId: `dev${seed}` }) }
}

/** What each device has reaches the other, as a round of sync does. */
function sync(a: Y.Doc, b: Y.Doc): void {
  const ua = Y.encodeStateAsUpdateV2(a, Y.encodeStateVector(b))
  const ub = Y.encodeStateAsUpdateV2(b, Y.encodeStateVector(a))
  Y.applyUpdateV2(b, ua)
  Y.applyUpdateV2(a, ub)
}

test('a study sheet moved to the trash waits there and comes back with its text, on every device', () => {
  const a = device(1)
  const b = device(2)
  const courseId = a.ws.courses.create({ title: 'Law' })
  const sheet = a.ws.fiches.create({ courseId, title: 'Contracts' })
  a.ws.text({ id: sheet, field: 'body' }).insert(0, 'Offer, acceptance')
  a.ws.fiches.trash(sheet)
  sync(a.doc, b.doc)
  const [item, ...rest] = trashItems(b.ws, '')
  expect(rest).toEqual([])
  expect(item).toMatchObject({ kind: 'fiches', id: sheet, title: 'Contracts' })
  b.ws.fiches.restore(sheet)
  sync(a.doc, b.doc)
  for (const { ws } of [a, b]) {
    expect(trashItems(ws, '')).toEqual([])
    expect(ws.fiches.list({ courseId }).map((f) => f.id)).toEqual([sheet])
    expect(ws.text({ id: sheet, field: 'body' }).toString()).toBe('Offer, acceptance')
  }
})

test('emptying the trash leaves the study sheets in it', () => {
  const { ws } = device(1)
  const courseId = ws.courses.create({ title: 'Law' })
  const card = ws.cards.create({ courseId, kind: 'basic' })
  ws.fiches.trash(ws.fiches.create({ courseId, title: 'Contracts' }))
  ws.cards.trash(card)
  expect(trashItems(ws, '')).toHaveLength(2)
  expect(
    trashItems(ws, 'Empty card')
      .filter(purgeable)
      .map((i) => [i.kind, i.id, i.title]),
  ).toEqual([['cards', card, 'Empty card']])
})

test('a study sheet of a course deleted forever is not offered: it would come back to nowhere', () => {
  const { ws } = device(1)
  const courseId = ws.courses.create({ title: 'Law' })
  ws.fiches.trash(ws.fiches.create({ courseId, title: 'Contracts' }))
  ws.courses.trash(courseId)
  expect(trashItems(ws, '').map((i) => i.kind)).toEqual(['courses', 'fiches'])
  ws.courses.purge(courseId)
  expect(trashItems(ws, '')).toEqual([])
})

test('delete forever keeps what another device restored while the confirmation was open', () => {
  const a = device(1)
  const b = device(2)
  const courseId = a.ws.courses.create({ title: 'Law' })
  const sectionId = a.ws.sections.create({ courseId, name: 'Contracts' })
  const filed = a.ws.cards.create({ courseId, sectionId, kind: 'basic' })
  const single = a.ws.cards.create({ courseId, kind: 'basic' })
  const gone = a.ws.cards.create({ courseId, kind: 'basic' })
  a.ws.cards.trash(single)
  a.ws.cards.trash(gone)
  a.ws.sections.trash(sectionId)
  // The confirmation opens here, on everything the trash lists.
  const confirmed = trashItems(a.ws, '')
  sync(a.doc, b.doc)
  b.ws.sections.restore(sectionId)
  b.ws.moveItem('cards', filed, null)
  b.ws.cards.restore(single)
  sync(a.doc, b.doc)
  purgeItems(a.ws, confirmed)
  sync(a.doc, b.doc)
  for (const { ws } of [a, b]) {
    expect(new Set(ws.cards.list().map((c) => c.id))).toEqual(new Set([filed, single]))
    expect(ws.sections.list().map((s) => s.id)).toEqual([sectionId])
    expect(ws.cards.get(gone)).toBeUndefined()
  }
})

test('delete forever keeps a card moved out of a subset that is still in the trash', () => {
  const { ws } = device(1)
  const courseId = ws.courses.create({ title: 'Law' })
  const sectionId = ws.sections.create({ courseId, name: 'Contracts' })
  const moved = ws.cards.create({ courseId, sectionId, kind: 'basic' })
  const stays = ws.cards.create({ courseId, sectionId, kind: 'basic' })
  ws.sections.trash(sectionId)
  const confirmed = trashItems(ws, '')
  ws.moveItem('cards', moved, null)
  purgeItems(ws, confirmed)
  expect(ws.cards.list().map((c) => c.id)).toEqual([moved])
  expect(ws.cards.get(stays)).toBeUndefined()
  expect(ws.sections.get(sectionId)).toBeUndefined()
})
