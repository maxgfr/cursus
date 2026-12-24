import { describe, expect, test } from 'bun:test'
import * as Y from 'yjs'
import { virtualClock } from '../ports/clock'
import { seededRng } from '../ports/rng'
import { fold } from './search'
import { createWorkspace } from './workspace'

function make() {
  const doc = new Y.Doc()
  return createWorkspace(doc, { rng: seededRng(9), clock: virtualClock(), deviceId: 'd' })
}

describe('search', () => {
  test('fold strips accents', () => {
    expect(fold('Élève Größe')).toBe('eleve große')
  })

  test('indexes titles and texts with accent folding, updated per transaction', async () => {
    const w = make()
    const c = w.courses.create({ title: 'Économie' })
    const s = w.sources.create({ courseId: c, kind: 'note', title: 'Notes' })
    expect((await w.search.search('economie')).map((h) => h.id)).toEqual([c])
    w.text({ id: s, field: 'body' }).insert(0, 'La photosynthèse des plantes')
    expect((await w.search.search('photosynthese')).map((h) => h.id)).toEqual([s])
    w.sources.trash(s)
    expect(await w.search.search('photosynthese')).toEqual([])
    w.sources.restore(s)
    expect((await w.search.search('photo', { kind: 'sources', courseId: c })).map((h) => h.id)).toEqual([s])
    w.sources.update(s, { title: 'Résumé' })
    expect((await w.search.search('resume')).map((h) => h.id)).toEqual([s])
  })

  test('index built from existing doc and remote updates', async () => {
    const a = make()
    const c = a.courses.create({ title: 'Chimie' })
    const doc = new Y.Doc()
    Y.applyUpdateV2(doc, Y.encodeStateAsUpdateV2(a.doc))
    const b = createWorkspace(doc, { rng: seededRng(1), clock: virtualClock(), deviceId: 'b' })
    expect((await b.search.search('chimie')).map((h) => h.id)).toEqual([c])
    const k = a.cards.create({ courseId: c, kind: 'basic' })
    a.text({ id: k, field: 'front' }).insert(0, 'molécule')
    Y.applyUpdateV2(doc, Y.encodeStateAsUpdateV2(a.doc, Y.encodeStateVector(doc)))
    expect((await b.search.search('molecule')).map((h) => h.id)).toEqual([k])
  })

  test('what a trashed course holds is hidden with it, back when it is restored, gone when it is deleted forever', async () => {
    const w = make()
    const kept = w.courses.create({ title: 'Kept' })
    const other = w.sources.create({ courseId: kept, kind: 'note', title: 'Photosynthesis at sea' })
    const c = w.courses.create({ title: 'Biology' })
    const sectionId = w.sections.create({ courseId: c, name: 'Plants' })
    const note = w.sources.create({ courseId: c, sectionId, kind: 'note', title: 'Photosynthesis' })
    const sheet = w.fiches.create({ courseId: c, title: 'Photosynthesis in short' })
    const card = w.cards.create({ courseId: c, kind: 'basic' })
    w.text({ id: card, field: 'front' }).insert(0, 'What does photosynthesis make?')
    const found = async () => (await w.search.search('photosynthesis')).map((h) => h.id).sort()
    const all = [other, note, sheet, card].sort()
    expect(await found()).toEqual(all)
    w.courses.trash(c)
    expect(await found()).toEqual([other])
    // Edited meanwhile on another device: still hidden.
    w.sources.update(note, { title: 'Photosynthesis, again' })
    expect(await found()).toEqual([other])
    w.courses.restore(c)
    expect(await found()).toEqual(all)
    w.courses.purge(c)
    expect(await found()).toEqual([other])
    // Nothing was written: only what the search shows changed.
    expect(w.sources.get(note)?.deletedAt).toBeUndefined()
  })

  test('a library already holding a course deleted forever: a new index leaves its content out, on every device', async () => {
    const a = make()
    const c = a.courses.create({ title: 'Biology' })
    a.sources.create({ courseId: c, kind: 'note', title: 'Photosynthesis' })
    const doc = new Y.Doc()
    const b = createWorkspace(doc, { rng: seededRng(2), clock: virtualClock(), deviceId: 'b' })
    expect(await b.search.search('photosynthesis')).toEqual([])
    Y.applyUpdateV2(doc, Y.encodeStateAsUpdateV2(a.doc))
    expect(await b.search.search('photosynthesis')).toHaveLength(1)
    a.courses.purge(c)
    Y.applyUpdateV2(doc, Y.encodeStateAsUpdateV2(a.doc))
    expect(await b.search.search('photosynthesis')).toEqual([])
    const saved = new Y.Doc()
    Y.applyUpdateV2(saved, Y.encodeStateAsUpdateV2(doc))
    const reopened = createWorkspace(saved, { rng: seededRng(3), clock: virtualClock(), deviceId: 'b' })
    expect(await reopened.search.search('photosynthesis')).toEqual([])
  })
})
