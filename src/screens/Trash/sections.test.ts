import { expect, test } from 'bun:test'
import * as Y from 'yjs'
import { createWorkspace } from '../../core/model/workspace'
import { virtualClock } from '../../core/ports/clock'
import { seededRng } from '../../core/ports/rng'
import { purgeSection, trashedSections } from './sections.ts'

function library() {
  const clock = virtualClock(1_000)
  const ws = createWorkspace(new Y.Doc(), { rng: seededRng(5, clock), clock, deviceId: 'dev' })
  const law = ws.courses.create({ title: 'Law' })
  const contracts = ws.sections.create({ courseId: law, name: 'Contracts' })
  const formation = ws.sections.create({ courseId: law, parentId: contracts, name: 'Formation' })
  const a = ws.cards.create({ courseId: law, sectionId: contracts, kind: 'basic' })
  const b = ws.cards.create({ courseId: law, sectionId: formation, kind: 'basic' })
  const root = ws.cards.create({ courseId: law, kind: 'basic' })
  return { ws, contracts, formation, a, b, root }
}

test('a trashed subset is listed with its path and what it contains', () => {
  const { ws, contracts } = library()
  expect(trashedSections(ws)).toEqual([])
  ws.sections.trash(contracts)
  const [t, ...rest] = trashedSections(ws)
  expect(rest).toEqual([])
  expect(t).toMatchObject({ path: 'Law › Contracts', contents: { sections: 1, cards: 2, sources: 0, fiches: 0 } })
})

test('delete forever removes the subset and everything still filed in it, nothing else', () => {
  const { ws, contracts, formation, a, b, root } = library()
  ws.sections.trash(contracts)
  const [t] = trashedSections(ws)
  if (!t) throw new Error('not listed')
  purgeSection(ws, t)
  expect(trashedSections(ws)).toEqual([])
  expect(ws.sections.get(contracts)).toBeUndefined()
  expect(ws.sections.get(formation)).toBeUndefined()
  expect(ws.cards.get(a)).toBeUndefined()
  expect(ws.cards.get(b)).toBeUndefined()
  // Never resurfacing at the course root once its subset is gone.
  expect(ws.cards.list().map((c) => c.id)).toEqual([root])
})

test('a subset trashed on its own keeps what it holds when the one above it is deleted forever', () => {
  const { ws, contracts, formation, a, b, root } = library()
  const clauses = ws.sections.create({ courseId: ws.courses.list()[0]?.id ?? '', parentId: formation, name: 'Clauses' })
  const c = ws.cards.create({ courseId: ws.courses.list()[0]?.id ?? '', sectionId: clauses, kind: 'basic' })
  ws.sections.trash(formation)
  ws.sections.trash(contracts)
  const above = trashedSections(ws).find((t) => t.id === contracts)
  if (!above) throw new Error('not listed')
  expect(above.contents).toEqual({ sections: 0, cards: 1, sources: 0, fiches: 0 })
  purgeSection(ws, above)
  expect(ws.cards.get(a)).toBeUndefined()
  // Still in the trash, whole: restoring it brings its cards back.
  expect(trashedSections(ws)).toMatchObject([{ id: formation, contents: { sections: 1, cards: 2 } }])
  ws.sections.restore(formation)
  expect(new Set(ws.cards.list().map((x) => x.id))).toEqual(new Set([b, root, c]))
})
