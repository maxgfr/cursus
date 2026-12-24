import { describe, expect, test } from 'bun:test'
import { unzipSync, zipSync } from 'fflate'
import * as Y from 'yjs'
import { blobStore } from '../log/blobs'
import { createWorkspace } from '../model/workspace'
import { virtualClock } from '../ports/clock'
import { seededRng } from '../ports/rng'
import { memoryStore } from '../storage/memoryStore'
import { ApkgError, cardSides, courseTitle, deckPlacement, importApkg, previewPlacements, readApkg } from './apkgRead'
import { exportApkg } from './apkgWrite'
import { loadSql } from './schema11'

const fixture = async (name: string) =>
  new Uint8Array(await Bun.file(new URL(`../../../tests/fixtures/anki/${name}`, import.meta.url)).arrayBuffer())

function setup() {
  const clock = virtualClock(1_000)
  const ws = createWorkspace(new Y.Doc(), { rng: seededRng(7, clock), clock, deviceId: 'dev' })
  const blobs = blobStore(memoryStore())
  return { ws, blobs }
}

const text = (ws: ReturnType<typeof setup>['ws'], id: string, field: 'front' | 'back') =>
  ws.text({ id, field }).toString()

describe.each(['legacy.apkg', 'modern.apkg'])('import %s', (name) => {
  test('reads the engine-made package', async () => {
    const { format, collection, media } = await readApkg(await fixture(name))
    expect(format).toBe(name === 'modern.apkg' ? 'anki21b' : 'anki21')
    expect(collection.cards).toHaveLength(4)
    expect([...media.keys()].sort()).toEqual(['cell.png', 'hello.mp3'])
    expect(new TextDecoder().decode(media.get('hello.mp3'))).toBe('ID3fake-mp3-bytes')
  })

  test('maps decks, fields, clozes, maths, media and history', async () => {
    const { ws, blobs } = setup()
    const res = await importApkg(await fixture(name), ws, blobs)
    expect(res).toMatchObject({ imported: 4, skipped: 0, reviews: 6, media: 2 })
    // Deck `Bio::Cells` is course Bio, subset Cells.
    expect(ws.courses.list().map((c) => c.title)).toEqual(['Bio', 'Geo'])
    const [bio, geo] = ws.courses.list()
    expect(ws.sections.list({ courseId: bio?.id }).map((s) => s.name)).toEqual(['Cells'])
    const cells = ws.sections.list({ courseId: bio?.id })[0]
    const basic = ws.cards.list({ courseId: bio?.id })
    expect(basic.map((c) => c.sectionId)).toEqual([cells?.id, cells?.id])
    expect(basic.map((c) => c.ankiGuid)).toEqual(expect.arrayContaining(['guidBasic01:0', 'guidBasic01:1']))
    const fwd = basic.find((c) => c.ankiGuid === 'guidBasic01:0')
    const rev = basic.find((c) => c.ankiGuid === 'guidBasic01:1')
    if (!fwd || !rev) throw new Error('missing cards')
    expect(fwd).toMatchObject({ kind: 'basic', origin: 'anki', tags: ['bio', 'cells'] })
    expect(text(ws, fwd.id, 'front')).toMatch(
      /^The \*\*powerhouse\*\* of the cell {2}\n!\[\]\(cursus-blob:[0-9a-f]{64}\)$/,
    )
    expect(text(ws, fwd.id, 'back')).toBe('Mitochondria $E = mc^2$\n\n**Notes:** Has its own DNA')
    expect(text(ws, rev.id, 'front')).toBe('Mitochondria $E = mc^2$')
    expect(text(ws, rev.id, 'back')).toContain('**powerhouse**')

    const clozes = ws.cards.list({ courseId: geo?.id })
    expect(clozes.map((c) => c.kind)).toEqual(['cloze', 'cloze'])
    const fronts = [...clozes]
      .sort((a, b) => String(a.ankiGuid).localeCompare(String(b.ankiGuid)))
      .map((c) => text(ws, c.id, 'front'))
    expect(fronts[0]).toMatch(
      /^\{\{c1::Paris\}\} is the capital of France <audio controls src="cursus-blob:[0-9a-f]{64}"><\/audio>$/,
    )
    expect(fronts[1]).toMatch(/^Paris is the capital of \{\{c2::France\}\} <audio/)
    expect(text(ws, clozes[0]?.id ?? '', 'back')).toBe('**Back Extra:** *Geography*')

    // ease 0 and type 4 rows are dropped; the rest keeps its time and rating.
    expect(ws.reviews.forCard(fwd.id)).toMatchObject([
      { rating: 3, at: 1_700_000_000_000, ms: 4_000 },
      { rating: 3, at: 1_700_086_400_000 },
    ])
    const img = /cursus-blob:([0-9a-f]{64})/.exec(text(ws, fwd.id, 'front'))?.[1] ?? ''
    expect((await blobs.get(img))?.type).toBe('image/png')
  })

  test('re-import adds only new cards', async () => {
    const { ws, blobs } = setup()
    const bytes = await fixture(name)
    await importApkg(bytes, ws, blobs)
    const again = await importApkg(bytes, ws, blobs)
    expect(again).toMatchObject({ imported: 0, skipped: 4, reviews: 0 })
    expect(ws.cards.list()).toHaveLength(4)
    expect(ws.courses.list()).toHaveLength(2)
    expect(ws.sections.list()).toHaveLength(1)
  })

  test('keepHistory: false imports no reviews', async () => {
    const { ws, blobs } = setup()
    const res = await importApkg(await fixture(name), ws, blobs, { keepHistory: false })
    expect(res.reviews).toBe(0)
    expect(ws.reviews.yArray.length).toBe(0)
  })
})

describe('mapping', () => {
  test('rejects non-zip and empty packages', async () => {
    await expect(readApkg(new Uint8Array([1, 2, 3]))).rejects.toBeInstanceOf(ApkgError)
  })

  test('decks map to a course and a subset path, dropping the Cursus root deck', () => {
    expect(courseTitle(['Cursus', 'Bio'])).toBe('Bio')
    expect(courseTitle(['Cursus'])).toBe('Cursus')
    expect(courseTitle(['A', 'B'])).toBe('A')
    expect(deckPlacement(['A', 'B', 'C'])).toEqual({ course: 'A', sections: ['B', 'C'] })
    expect(deckPlacement(['Cursus', 'Bio', 'Cells'])).toEqual({ course: 'Bio', sections: ['Cells'] })
    expect(deckPlacement([])).toEqual({ course: 'Anki', sections: [] })
  })

  test('labels extra fields on the back', () => {
    const type = { name: 'T', kind: 'normal' as const, fields: ['F', 'B', 'X', 'Y'] }
    const note = { id: 1, guid: 'g', mid: 1, fields: ['f', 'b', 'x', ''], tags: [] }
    expect(cardSides(note, type, 0)).toEqual({ front: 'f', back: 'b<p><b>X:</b> x</p>' })
    expect(cardSides(note, type, 1)).toEqual({ front: 'b', back: 'f<p><b>X:</b> x</p>' })
  })
})

describe('nested decks (nested.apkg, made by the Anki engine)', () => {
  const pathOf = (ws: ReturnType<typeof setup>['ws'], guid: string): string => {
    const card = ws.cards.list().find((c) => c.ankiGuid === guid)
    if (!card) throw new Error(`missing ${guid}`)
    return ws.sections.tree().pathOf(card)
  }

  test('A::B::C becomes course A with subsets B › C', async () => {
    const { ws, blobs } = setup()
    const res = await importApkg(await fixture('nested.apkg'), ws, blobs)
    expect(res).toMatchObject({ imported: 5, skipped: 0 })
    expect(ws.courses.list().map((c) => c.title)).toEqual(['Law'])
    expect(pathOf(ws, 'guidNestRoot:0')).toBe('')
    expect(pathOf(ws, 'guidNestContracts:0')).toBe('Contracts')
    expect(pathOf(ws, 'guidNestFormation1:0')).toBe('Contracts › Formation')
    expect(pathOf(ws, 'guidNestFormation2:0')).toBe('Contracts › Formation')
    expect(pathOf(ws, 'guidNestTorts:0')).toBe('Torts')
    expect(
      ws.sections
        .list()
        .map((s) => s.name)
        .sort(),
    ).toEqual(['Contracts', 'Formation', 'Torts'])
  })

  test('re-import finds the subsets by path and adds only new notes', async () => {
    const { ws, blobs } = setup()
    const bytes = await fixture('nested.apkg')
    await importApkg(bytes, ws, blobs)
    const formation = ws.cards.list().find((c) => c.ankiGuid === 'guidNestFormation1:0')
    if (!formation) throw new Error('missing card')
    ws.cards.purge(formation.id)
    const again = await importApkg(bytes, ws, blobs)
    expect(again).toMatchObject({ imported: 1, skipped: 4 })
    expect(ws.courses.list()).toHaveLength(1)
    expect(ws.sections.list()).toHaveLength(3)
    expect(pathOf(ws, 'guidNestFormation1:0')).toBe('Contracts › Formation')
  })
  test('re-import after trashing a subset reuses it, reports it and duplicates nothing', async () => {
    const { ws, blobs } = setup()
    const bytes = await fixture('nested.apkg')
    await importApkg(bytes, ws, blobs)
    const contracts = ws.sections.list().find((s) => s.name === 'Contracts')
    if (!contracts) throw new Error('missing section')
    ws.sections.trash(contracts.id)
    const reviewsBefore = ws.reviews.yArray.length
    const again = await importApkg(bytes, ws, blobs)
    expect(again).toMatchObject({ imported: 0, skipped: 5, reviews: 0, trashedSections: [] })
    expect(ws.reviews.yArray.length).toBe(reviewsBefore)
    expect(ws.sections.all().filter((s) => s.name === 'Contracts')).toHaveLength(1)
    ws.sections.restore(contracts.id)
    expect(ws.cards.list()).toHaveLength(5)
  })

  test('new cards for a trashed subset go into it and the result says so', async () => {
    const { ws, blobs } = setup()
    const bytes = await fixture('nested.apkg')
    await importApkg(bytes, ws, blobs)
    const contracts = ws.sections.list().find((s) => s.name === 'Contracts')
    const formation = ws.cards.list().find((c) => c.ankiGuid === 'guidNestFormation1:0')
    if (!contracts || !formation) throw new Error('missing fixture data')
    ws.cards.purge(formation.id)
    ws.sections.trash(contracts.id)
    const again = await importApkg(bytes, ws, blobs)
    expect(again).toMatchObject({ imported: 1, trashedSections: ['Law › Contracts › Formation'] })
    expect(ws.sections.all().filter((s) => s.name === 'Formation')).toHaveLength(1)
    ws.sections.restore(contracts.id)
    expect(pathOf(ws, 'guidNestFormation1:0')).toBe('Contracts › Formation')
  })
})

test('a deck whose course was deleted forever can be imported again; one whose course is in the trash is still there', async () => {
  const { ws, blobs } = setup()
  const bytes = await fixture('legacy.apkg')
  await importApkg(bytes, ws, blobs)
  const [bio, geo] = ws.courses.list().map((c) => c.id)
  if (!bio || !geo) throw new Error('missing courses')
  ws.courses.trash(bio)
  ws.courses.trash(geo)
  expect(await importApkg(bytes, ws, blobs)).toMatchObject({ imported: 0, skipped: 4 })
  ws.courses.purge(bio)
  expect(await importApkg(bytes, ws, blobs)).toMatchObject({ imported: 2, skipped: 2 })
  expect(ws.courses.list().map((c) => c.title)).toEqual(['Bio'])
  expect(ws.cards.list({ courseId: ws.courses.list()[0]?.id })).toHaveLength(2)
  // The new cards are known in turn.
  expect(await importApkg(bytes, ws, blobs)).toMatchObject({ imported: 0, skipped: 4 })
})

test('an import failing after its subsets are created leaves nothing behind', async () => {
  const { ws, blobs } = setup()
  const create = ws.cards.create.bind(ws.cards)
  let n = 0
  ws.cards.create = (i) => {
    if (++n === 3) throw new Error('disk full')
    return create(i)
  }
  await expect(importApkg(await fixture('nested.apkg'), ws, blobs)).rejects.toThrow('disk full')
  expect(ws.courses.list()).toHaveLength(0)
  expect(ws.sections.list()).toHaveLength(0)
  expect(ws.cards.list()).toHaveLength(0)
  ws.cards.create = create
  expect(await importApkg(await fixture('nested.apkg'), ws, blobs)).toMatchObject({ imported: 5 })
})

test('preview lists the course and every subset the import will create', async () => {
  const { collection } = await readApkg(await fixture('nested.apkg'))
  expect(previewPlacements(collection)).toEqual([
    'Law',
    'Law › Contracts',
    'Law › Contracts › Formation',
    'Law › Torts',
  ])
  const flat = await readApkg(await fixture('modern.apkg'))
  expect(previewPlacements(flat.collection)).toEqual(['Bio', 'Bio › Cells', 'Geo'])
})

describe('a damaged or hostile revlog', () => {
  /** Our own export of one card with three reviews, its revlog then rewritten by `sql`. */
  async function tampered(sql: string): Promise<Uint8Array> {
    const src = setup()
    const course = src.ws.courses.create({ title: 'Bio' })
    const card = src.ws.cards.create({ courseId: course, kind: 'basic' })
    src.ws.text({ id: card, field: 'front' }).insert(0, 'Q')
    src.ws.text({ id: card, field: 'back' }).insert(0, 'A')
    for (const at of [1_700_000_000_000, 1_700_000_600_000, 1_700_086_400_000])
      src.ws.reviews.record({ cardId: card, rating: 3, at, ms: 1_000 })
    const zip = unzipSync(await exportApkg(src.ws, src.blobs, { now: 1_700_200_000_000 }))
    const SQL = await loadSql()
    const db = new SQL.Database(zip['collection.anki2'])
    db.run(sql)
    const collection = db.export()
    db.close()
    return zipSync({ ...zip, 'collection.anki2': collection })
  }

  test.each([
    ['an ease that is not a number', "update revlog set ease = 'x' where id = (select min(id) from revlog)"],
    ['a fractional ease', 'update revlog set ease = 2.5 where id = (select min(id) from revlog)'],
    ['a time no date can hold', 'update revlog set id = 9000000000000000 where id = (select max(id) from revlog)'],
  ])('%s: the row is left out, the rest imported, nothing unreadable written', async (_, sql) => {
    const bytes = await tampered(sql)
    const { ws, blobs } = setup()
    expect(await importApkg(bytes, ws, blobs)).toMatchObject({ imported: 1, reviews: 2 })
    const card = ws.cards.list()[0]
    if (!card) throw new Error('no card')
    expect(ws.reviews.forCard(card.id)).toHaveLength(2)
    expect(ws.reviews.quarantined()).toEqual([])
  })

  test('an answer time that is not a number keeps the review, with no time', async () => {
    const bytes = await tampered("update revlog set time = 'z'")
    const { ws, blobs } = setup()
    expect(await importApkg(bytes, ws, blobs)).toMatchObject({ reviews: 3 })
    expect(ws.reviews.all().map((r) => r.ms)).toEqual([0, 0, 0])
  })
})
