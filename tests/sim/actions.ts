import fc from 'fast-check'
import { RemoteError } from '../../src/core/contracts/errors'
import type { Rating, Review, Weekday } from '../../src/core/contracts/workspace'
import { createSealer, sealDestination } from '../../src/core/crypto/sealer'
import { blobRef } from '../../src/core/log/blobs'
import { DraftStateError } from '../../src/core/model/drafts'
import { EntityNotFoundError } from '../../src/core/model/repos'
import { ROOT } from '../../src/core/model/schema'
import { SectionMoveError } from '../../src/core/model/sections'
import { sessionQueue, sessionReview } from '../../src/core/model/sessions'
import { SESSION_KINDS } from '../../src/core/srs/custom'
import { memoryStore } from '../../src/core/storage/memoryStore'
import type { Fault } from '../../src/core/sync/providers/faulty'
import { memoryRemote } from '../../src/core/sync/providers/memory'
import { checkContinuous, checkFinal, InvariantError, snapshotMovement } from './invariants'
import { CrashError, type SimDevice, type SimParams, type SimTab, World } from './world'

const MIN = 60 * 1000
export const MAX_ACTIONS = 40
export const MAX_HEAL_PASSES = 8

type Field = 'body' | 'front' | 'back'

export type Action =
  | { t: 'course'; dev: number; tab: number }
  | { t: 'card'; dev: number; tab: number; course: number }
  | { t: 'source'; dev: number; tab: number; course: number }
  | { t: 'text'; dev: number; tab: number; target: number; pos: number }
  | { t: 'untext'; dev: number; tab: number; target: number; which: number }
  | { t: 'trash' | 'restore' | 'purge'; dev: number; tab: number; target: number }
  | { t: 'move'; dev: number; tab: number; card: number; course: number }
  | { t: 'review'; dev: number; tab: number; card: number; rating: Rating }
  | { t: 'void'; dev: number; tab: number; which: number }
  | { t: 'legacy'; dev: number; tab: number; card: number; rating: Rating; which: number }
  | { t: 'attach'; dev: number; tab: number; size: number }
  | { t: 'seal' | 'compact' | 'clone' | 'flush'; dev: number }
  | { t: 'round' | 'verify' | 'unlock'; dev: number; dest: number }
  | { t: 'crash'; dev: number; after: number }
  | { t: 'fresh'; links: number; unhinted?: boolean; blackout?: number }
  | { t: 'partition' | 'auth'; dev: number; dest: number; on: boolean }
  | { t: 'fault'; dev: number; dest: number; kind: Fault; n: number }
  | { t: 'skew'; dev: number; ms: number }
  | { t: 'lossy'; dev: number; on: boolean }
  | { t: 'tabsync'; dev: number; tab: number }
  | { t: 'sealDest'; dest: number; locked: number; unhinted?: number; blackout?: number }
  | { t: 'advance'; ms: number }
  | { t: 'localQuota'; dev: number; n: number }
  | { t: 'section'; dev: number; tab: number; course: number; parent: number }
  | { t: 'rename'; dev: number; tab: number; target: number }
  | { t: 'smove'; dev: number; tab: number; target: number; parent: number }
  | { t: 'sbin'; dev: number; tab: number; target: number; op: 'trash' | 'restore' | 'purge' }
  | { t: 'file'; dev: number; tab: number; item: number; section: number }
  | { t: 'swap'; dev: number; tab: number; other: number; pair: number }
  | { t: 'exchange' }
  | { t: 'sstart'; dev: number; tab: number; course: number; kind: number; practice: boolean; limit: number }
  | { t: 'send'; dev: number; tab: number; which: number }
  | { t: 'sreview'; dev: number; tab: number; which: number; card: number; rating: Rating }
  | { t: 'plan'; dev: number; tab: number; course: number; days: number; minute: number; practice: boolean }
  | { t: 'pedit'; dev: number; tab: number; target: number; op: 'rename' | 'days' | 'trash' | 'restore'; days: number }
  | { t: 'dpropose'; dev: number; tab: number; source: number; unit: number }
  | { t: 'ddecide'; dev: number; tab: number; which: number; op: 'accept' | 'reject' | 'edit' }

const ix = fc.nat({ max: 50 })
const FAULTS: Fault[] = [
  'put-before',
  'put-after',
  'put-lost',
  'put-corrupt',
  'get-corrupt',
  'get-fail',
  'list-fail',
  'list-omit',
  'list-dup',
  'rate-limit',
  'auth',
  'quota',
]

export const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ t: fc.constant('course' as const), dev: ix, tab: ix }) },
  { weight: 5, arbitrary: fc.record({ t: fc.constant('card' as const), dev: ix, tab: ix, course: ix }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('source' as const), dev: ix, tab: ix, course: ix }) },
  { weight: 8, arbitrary: fc.record({ t: fc.constant('text' as const), dev: ix, tab: ix, target: ix, pos: ix }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('untext' as const), dev: ix, tab: ix, target: ix, which: ix }) },
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constantFrom('trash' as const, 'restore' as const, 'purge' as const),
      dev: ix,
      tab: ix,
      target: ix,
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('move' as const), dev: ix, tab: ix, card: ix, course: ix }) },
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constant('review' as const),
      dev: ix,
      tab: ix,
      card: ix,
      rating: fc.constantFrom<Rating>(1, 2, 3, 4),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('void' as const), dev: ix, tab: ix, which: ix }) },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant('attach' as const),
      dev: ix,
      tab: ix,
      size: fc.integer({ min: 0, max: 300 }),
    }),
  },
  { weight: 6, arbitrary: fc.record({ t: fc.constant('seal' as const), dev: ix }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('compact' as const), dev: ix }) },
  { weight: 8, arbitrary: fc.record({ t: fc.constant('round' as const), dev: ix, dest: ix }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('verify' as const), dev: ix, dest: ix }) },
  {
    weight: 3,
    arbitrary: fc.record({ t: fc.constant('crash' as const), dev: ix, after: fc.integer({ min: 1, max: 6 }) }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('clone' as const), dev: ix }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('fresh' as const), links: fc.integer({ min: 1, max: 15 }) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('partition' as const), dev: ix, dest: ix, on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('auth' as const), dev: ix, dest: ix, on: fc.boolean() }) },
  {
    weight: 4,
    arbitrary: fc.record({
      t: fc.constant('fault' as const),
      dev: ix,
      dest: ix,
      kind: fc.constantFrom(...FAULTS),
      n: fc.integer({ min: 1, max: 3 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant('skew' as const),
      dev: ix,
      ms: fc.integer({ min: -60 * MIN, max: 60 * MIN }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('lossy' as const), dev: ix, on: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('tabsync' as const), dev: ix, tab: ix }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('flush' as const), dev: ix }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('sealDest' as const), dest: ix, locked: fc.nat({ max: 7 }) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('unlock' as const), dev: ix, dest: ix }) },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant('advance' as const), ms: fc.integer({ min: 1000, max: 12 * MIN }) }),
  },
)

/** Unbiased: a biased index keeps picking the first section, and a section never goes under itself. */
const six = fc.noBias(fc.nat({ max: 50 }))

/** Subsets: created, renamed, moved (concurrent moves may form cycles), trashed/restored/purged; items filed. */
const sectionActionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({ t: fc.constant('section' as const), dev: six, tab: six, course: six, parent: six }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('rename' as const), dev: six, tab: six, target: six }) },
  {
    weight: 4,
    arbitrary: fc.record({ t: fc.constant('smove' as const), dev: six, tab: six, target: six, parent: six }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant('sbin' as const),
      dev: six,
      tab: six,
      target: six,
      op: fc.constantFrom('trash' as const, 'restore' as const, 'purge' as const),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('file' as const), dev: six, tab: six, item: six, section: six }) },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant('swap' as const), dev: six, tab: six, other: six, pair: six }),
  },
)

/**
 * Study sessions: started (practice or counted, any kind and scope), reviewed in, ended — concurrently on
 * every device, the same session sometimes ended twice — and planned sessions created and edited.
 */
const sessionActionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constant('sstart' as const),
      dev: six,
      tab: six,
      course: six,
      kind: six,
      practice: fc.boolean(),
      limit: fc.nat({ max: 5 }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('send' as const), dev: six, tab: six, which: six }) },
  {
    weight: 6,
    arbitrary: fc.record({
      t: fc.constant('sreview' as const),
      dev: six,
      tab: six,
      which: six,
      card: six,
      rating: fc.constantFrom<Rating>(1, 2, 3, 4),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant('plan' as const),
      dev: six,
      tab: six,
      course: six,
      days: fc.integer({ min: 1, max: 127 }),
      minute: fc.nat({ max: 24 * 60 - 1 }),
      practice: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant('pedit' as const),
      dev: six,
      tab: six,
      target: six,
      op: fc.constantFrom('rename' as const, 'days' as const, 'trash' as const, 'restore' as const),
      days: fc.integer({ min: 1, max: 127 }),
    }),
  },
)

/**
 * Proposed questions: proposed on a source (created on the spot when the tab has none), then accepted (a card
 * is created), rejected or edited — concurrently on every device, the same draft often decided twice.
 */
const draftActionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant('dpropose' as const),
      dev: six,
      tab: six,
      source: six,
      unit: fc.nat({ max: 4 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      t: fc.constant('ddecide' as const),
      dev: six,
      tab: six,
      which: six,
      op: fc.constantFrom('accept' as const, 'reject' as const, 'edit' as const),
    }),
  },
)

/**
 * An earlier version of the app on a tab: it still writes review objects (and voids) to the legacy array.
 * What those mean, as ReviewLog reads them: an earlier version had no practice mode, so its review (no `p`, no
 * `sid`) is a counted review that moves the schedule; a void applies by id wherever its target lives, and
 * voiding a practice review takes it out of the statistics while the schedule stays as it was (practice was
 * never in it). An earlier version only sees legacy reviews, yet its voids here may target any review the tab
 * knows (as a merge or a later version could): a superset that must hold as well.
 */
const legacyActionArb: fc.Arbitrary<Action> = fc.record({
  t: fc.constant('legacy' as const),
  dev: ix,
  tab: ix,
  card: ix,
  rating: fc.constantFrom<Rating>(1, 2, 3, 4),
  which: ix,
})

/**
 * Faults beyond the original model, kept out of `actionArb` so the pinned regressions replay exactly:
 * - localQuota: the next N local appends fail (the device is out of storage), then storage frees up;
 * - sealed destinations added WITHOUT the `sealed` hint (per device bit), by a seal or a fresh device,
 *   whose first listings may lose pages (`blackout`: that many pages silently missing);
 * - listing blackouts: every page of the next listings silently missing (whole `keys/` pages lost);
 * - subsets (sections) and items filed in them, edited concurrently on every device;
 * - study sessions and planned sessions;
 * - reviews written by an earlier version of the app, mixed with the compact review log;
 * - proposed questions accepted, rejected and edited concurrently.
 */
export const extendedActionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 90, arbitrary: actionArb },
  { weight: 12, arbitrary: sectionActionArb },
  { weight: 8, arbitrary: sessionActionArb },
  { weight: 4, arbitrary: legacyActionArb },
  { weight: 6, arbitrary: draftActionArb },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant('fault' as const),
      dev: ix,
      dest: ix,
      kind: fc.constant<Fault>('list-omit'),
      n: fc.integer({ min: 4, max: 12 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ t: fc.constant('localQuota' as const), dev: ix, n: fc.integer({ min: 1, max: 4 }) }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant('sealDest' as const),
      dest: ix,
      locked: fc.nat({ max: 7 }),
      unhinted: fc.integer({ min: 1, max: 15 }),
      blackout: fc.nat({ max: 12 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant('fresh' as const),
      links: fc.integer({ min: 1, max: 15 }),
      unhinted: fc.constant(true),
      blackout: fc.nat({ max: 12 }),
    }),
  },
)

export const paramsArb: fc.Arbitrary<SimParams> = fc
  .record({
    seed: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
    devices: fc.integer({ min: 2, max: 4 }),
    dests: fc.integer({ min: 1, max: 3 }),
    links: fc.array(fc.integer({ min: 0, max: 7 }), { minLength: 4, maxLength: 4 }),
    tabs: fc.array(fc.integer({ min: 1, max: 2 }), { minLength: 4, maxLength: 4 }),
    pageSize: fc.integer({ min: 1, max: 4 }),
    checkpointEvery: fc.integer({ min: 2, max: 6 }),
  })
  .map(({ devices, links, tabs, ...rest }) => ({
    ...rest,
    links: links.slice(0, devices),
    tabs: tabs.slice(0, devices),
  }))

/** Steps of 1 to 3 concurrent actions, at most 40 actions in all. */
const stepsOf = (action: fc.Arbitrary<Action>): fc.Arbitrary<Action[][]> =>
  fc
    .array(fc.array(action, { minLength: 1, maxLength: 3 }), { minLength: 4, maxLength: 20, size: 'max' })
    .map((steps) => {
      const out: Action[][] = []
      let n = 0
      for (const s of steps) {
        if (n >= MAX_ACTIONS) break
        const step = s.slice(0, MAX_ACTIONS - n)
        n += step.length
        out.push(step)
      }
      return out
    })
export const stepsArb: fc.Arbitrary<Action[][]> = stepsOf(actionArb)

export interface Simulation {
  params: SimParams
  steps: Action[][]
  scheduler: fc.Scheduler
}

export const simulationArb: fc.Arbitrary<Simulation> = fc.record({
  params: paramsArb,
  steps: stepsArb,
  scheduler: fc.scheduler(),
})

/**
 * Subsets under sync: as many section edits as everything else, so the same sections are often moved
 * concurrently on several devices (cycles, moves under purged or trashed parents) before the merge.
 */
export const sectionSimulationArb: fc.Arbitrary<Simulation> = fc.record({
  params: paramsArb,
  steps: stepsOf(
    fc.oneof(
      { weight: 2, arbitrary: actionArb },
      { weight: 3, arbitrary: sectionActionArb },
      // Frequent exchanges, so devices and tabs share sections before moving them concurrently.
      {
        weight: 1,
        arbitrary: fc.oneof(
          fc.record({ t: fc.constant('seal' as const), dev: six }),
          fc.record({ t: fc.constant('round' as const), dev: six, dest: six }),
          fc.record({ t: fc.constant('tabsync' as const), dev: six, tab: six }),
        ),
      },
      { weight: 1, arbitrary: fc.constant({ t: 'exchange' as const }) },
    ),
  ),
  scheduler: fc.scheduler(),
})

/**
 * Sessions under sync: reviews in practice and counted sessions on several devices, often of the same cards,
 * sessions ended on two devices, plans edited concurrently — exchanged often so they overlap.
 */
export const sessionSimulationArb: fc.Arbitrary<Simulation> = fc.record({
  params: paramsArb,
  steps: stepsOf(
    fc.oneof(
      { weight: 2, arbitrary: actionArb },
      { weight: 4, arbitrary: sessionActionArb },
      { weight: 1, arbitrary: legacyActionArb },
      // Cards to review: without them a session has nothing to show.
      { weight: 2, arbitrary: fc.record({ t: fc.constant('card' as const), dev: six, tab: six, course: six }) },
      {
        weight: 1,
        arbitrary: fc.oneof(
          fc.record({ t: fc.constant('seal' as const), dev: six }),
          fc.record({ t: fc.constant('round' as const), dev: six, dest: six }),
          fc.record({ t: fc.constant('tabsync' as const), dev: six, tab: six }),
        ),
      },
      { weight: 1, arbitrary: fc.constant({ t: 'exchange' as const }) },
    ),
  ),
  scheduler: fc.scheduler(),
})

/**
 * Proposed questions under sync: drafts proposed, accepted, rejected and edited on several devices, often the
 * same draft concurrently, sources trashed meanwhile — exchanged often so the decisions overlap.
 */
export const draftSimulationArb: fc.Arbitrary<Simulation> = fc.record({
  params: paramsArb,
  steps: stepsOf(
    fc.oneof(
      { weight: 2, arbitrary: actionArb },
      { weight: 5, arbitrary: draftActionArb },
      {
        weight: 1,
        arbitrary: fc.oneof(
          fc.record({ t: fc.constant('seal' as const), dev: six }),
          fc.record({ t: fc.constant('round' as const), dev: six, dest: six }),
          fc.record({ t: fc.constant('tabsync' as const), dev: six, tab: six }),
        ),
      },
      { weight: 1, arbitrary: fc.constant({ t: 'exchange' as const }) },
    ),
  ),
  scheduler: fc.scheduler(),
})

/** The invariant suite's simulation: every original action plus the extended faults. */
export const extendedSimulationArb: fc.Arbitrary<Simulation> = fc.record({
  params: paramsArb,
  steps: stepsOf(extendedActionArb),
  scheduler: fc.scheduler(),
})

const pick = <T>(xs: readonly T[], i: number): T | undefined => (xs.length === 0 ? undefined : xs[i % xs.length])

function textRefs(tab: SimTab): { id: string; field: Field }[] {
  const refs: { id: string; field: Field }[] = []
  for (const c of [...tab.ws.cards.list(), ...tab.ws.cards.list({ trashed: true })]) {
    refs.push({ id: c.id, field: 'front' }, { id: c.id, field: 'back' })
  }
  for (const s of [...tab.ws.sources.list(), ...tab.ws.sources.list({ trashed: true })])
    refs.push({ id: s.id, field: 'body' })
  return refs.sort((a, b) => (a.id + a.field < b.id + b.field ? -1 : 1))
}

function entities(tab: SimTab) {
  const all = <T extends { id: string }>(r: { list(f?: { trashed?: boolean }): readonly T[] }) => [
    ...r.list(),
    ...r.list({ trashed: true }),
  ]
  return [
    ...all(tab.ws.courses).map((e) => ({ repo: tab.ws.courses, id: e.id })),
    ...all(tab.ws.cards).map((e) => ({ repo: tab.ws.cards, id: e.id })),
    ...all(tab.ws.sources).map((e) => ({ repo: tab.ws.sources, id: e.id })),
  ]
}

/**
 * Performs a local edit and records it in the oracle once the log acknowledged it — maybe only after
 * retries (local quota), never if the process died first. Waits until the capture settles.
 */
async function edit(tab: SimTab, fn: () => (() => void) | null): Promise<void> {
  const before = tab.lastWrite
  const onAck = fn()
  const p = tab.lastWrite
  if (onAck === null || p === before || p === null) return
  tab.whenAcked(p, onAck)
  await tab.capture.settled()
}

/** Sections that still exist on this tab (trashed ones included), in a stable order. */
function sectionsOf(tab: SimTab) {
  return tab.ws.sections
    .all()
    .filter((s) => s.purgedAt === undefined)
    .sort((a, b) => (a.id < b.id ? -1 : 1))
}

/** A move refused locally (into its own subtree) is not an edit: nothing to acknowledge. */
function unlessRefused(fn: () => void): (() => void) | null {
  try {
    fn()
  } catch (e) {
    if (e instanceof SectionMoveError) return null
    throw e
  }
  return () => {}
}

/** Drafts this tab knows (tombstones included), in a stable order. */
const draftsOf = (tab: SimTab) => [...tab.ws.drafts.all()].sort((a, b) => (a.id < b.id ? -1 : 1))

/** A decision refused locally (no longer proposed here, or its course is gone) is not an edit. */
function unlessUndecidable(fn: () => () => void): (() => void) | null {
  try {
    return fn()
  } catch (e) {
    if (e instanceof DraftStateError || e instanceof EntityNotFoundError) return null
    throw e
  }
}

/**
 * I14 (at once): a card is made from its draft as stored on the tab, never from the placeholders a half-merged edit
 * reads with. Every draft of the simulation has an answer, so the card has one too.
 */
function madeAsStored(tab: SimTab, draftId: string, cardId: string): void {
  const raw = tab.ws.drafts.yRoot.get(draftId)
  const card = tab.ws.cards.get(cardId)
  const made = {
    kind: card?.kind,
    front: tab.ws.text({ id: cardId, field: 'front' }).toString(),
    back: tab.ws.text({ id: cardId, field: 'back' }).toString(),
  }
  const stored = { kind: raw?.get('kind'), front: raw?.get('front'), back: raw?.get('back') }
  if (JSON.stringify(made) !== JSON.stringify(stored))
    throw new InvariantError(
      'I14',
      `card ${cardId} ${JSON.stringify(made)} not made from draft ${JSON.stringify(stored)}`,
    )
}

/** Sessions this tab knows, in a stable order. */
const sessionsOf = (tab: SimTab) => [...tab.ws.sessions.list()].sort((a, b) => (a.id < b.id ? -1 : 1))

/** Bit i of `mask` set ⇒ ISO weekday i + 1. */
const weekdaysOf = (mask: number): Weekday[] => ([1, 2, 3, 4, 5, 6, 7] as const).filter((d) => (mask >> (d - 1)) & 1)

function courseOf(tab: SimTab, i: number, w: World): string {
  const c = pick(tab.ws.courses.list(), i)
  if (c) return c.id
  const title = w.oracle.token('c')
  let id = ''
  tab.ws.batch(() => {
    id = tab.ws.courses.create({ title })
  })
  return id
}

async function runAction(w: World, a: Action): Promise<void> {
  const o = w.oracle
  const devs = w.devices
  if (a.t === 'advance') {
    w.clock.advance(a.ms)
    return
  }
  if (a.t === 'exchange') {
    // Every live device seals, runs a round with each destination, and its tabs catch up.
    for (const dev of devs) {
      if (dev.dead) continue
      const rec = await dev.log.seal()
      if (rec) dev.hint(rec.arrival)
      for (const d of [...dev.dests].sort()) await dev.engine.round(d)
      for (const t of dev.tabs) await t.sync()
    }
    return
  }
  if (a.t === 'fresh') {
    if (devs.length >= 4) return
    const names = w.destList.filter((d, i) => d.ready && (a.links >> i) & 1).map((d) => d.name)
    const chosen = names.length > 0 ? names : ['d0']
    const unhinted = a.unhinted === true ? chosen.filter((n) => w.dest(n).sealed) : []
    const dev = await w.addDevice(memoryStore(), 1, chosen, unhinted)
    for (const d of unhinted) if (a.blackout) dev.faultsFor(d).inject('list-omit', a.blackout)
    for (const d of dev.dests) await unlockFor(w, dev, d)
    return
  }
  if (a.t === 'sealDest') {
    if (w.sealedCount >= 1) return
    const src = pick(
      w.destList.filter((d) => !d.sealed && d.ready),
      a.dest,
    )
    if (!src) return
    const owner = devs.find((d) => d.dests.has(src.name) && !d.dead)
    if (!owner) return
    w.sealedCount++
    const name = `s${w.sealedCount}`
    const passphrase = `pass ${w.params.seed}`
    const sim = { name, prefix: `${src.prefix}-sealed`, sealed: true, ready: false, passphrase }
    w.destList.push(sim)
    try {
      const ring = owner.keyringFor(name)
      const keyFile = await ring.create(passphrase)
      Object.assign(sim, { keyFile })
      await sealDestination({
        source: owner.faultsFor(src.name),
        target: memoryRemote({ bucket: w.bucket, prefix: sim.prefix }),
        keyring: ring,
        sealer: createSealer(w.rng),
        keyFile,
        pageSize: w.params.pageSize,
      })
    } catch (e) {
      // Sealing did not complete: the new root is never adopted (it only holds sealed objects).
      owner.keyrings.delete(name)
      throw e
    }
    sim.ready = true
    for (const [i, dev] of devs.entries()) {
      if (!dev.dests.has(src.name) || dev.dests.has(name) || dev.dead) continue
      const hinted = a.unhinted === undefined || ((a.unhinted >> i) & 1) === 0
      dev.addDest(name, hinted)
      if (!hinted && a.blackout) dev.faultsFor(name).inject('list-omit', a.blackout)
      if (dev !== owner && !((a.locked >> i) & 1)) await unlockFor(w, dev, name)
    }
    return
  }
  const dev = pick(devs, a.dev)
  if (!dev) return
  const destNames = [...dev.dests].sort()
  switch (a.t) {
    case 'seal': {
      const rec = await dev.log.seal()
      if (rec) dev.hint(rec.arrival)
      return
    }
    case 'flush':
      await dev.flushWrites()
      return
    case 'compact':
      await dev.log.compact()
      await dev.engine.checkpoint()
      return
    case 'round': {
      const d = pick(destNames, a.dest)
      if (d) await dev.engine.round(d)
      return
    }
    case 'verify': {
      const d = pick(destNames, a.dest)
      if (d) await dev.engine.verify(d)
      return
    }
    case 'crash':
      dev.crashIn = a.after
      return
    case 'clone': {
      if (devs.length >= 4 || dev.dead) return
      const copy = await World.copyStore(dev.base)
      await w.addDevice(copy, 1, dev.dests, dev.unhinted)
      return
    }
    case 'partition':
    case 'auth': {
      const d = pick(destNames, a.dest)
      if (!d) return
      const f = dev.faultsFor(d)
      if (a.t === 'partition') f.offline = a.on
      else f.authExpired = a.on
      return
    }
    case 'fault': {
      const d = pick(destNames, a.dest)
      if (d) dev.faultsFor(d).inject(a.kind, a.n)
      return
    }
    case 'skew':
      dev.offset = a.ms
      return
    case 'lossy':
      dev.lossy = a.on
      return
    case 'localQuota':
      dev.localQuota += a.n
      return
    case 'unlock': {
      const d = pick(destNames, a.dest)
      if (d) await unlockFor(w, dev, d)
      return
    }
    default:
      break
  }
  const tab = pick(dev.tabs, a.tab)
  if (!tab) return
  switch (a.t) {
    case 'tabsync':
      await tab.sync()
      return
    case 'course': {
      const title = o.token('c')
      await edit(tab, () => {
        const id = tab.ws.courses.create({ title })
        return () => o.courses.set(id, title)
      })
      return
    }
    case 'card':
    case 'source': {
      const course = courseOf(tab, a.course, w)
      const tok = o.token('k')
      await edit(tab, () => {
        let ref: { id: string; field: Field }
        tab.ws.batch(() => {
          const id =
            a.t === 'card'
              ? tab.ws.cards.create({ courseId: course, kind: 'basic' })
              : tab.ws.sources.create({ courseId: course, kind: 'note', title: 'n' })
          ref = { id, field: a.t === 'card' ? 'front' : 'body' }
          tab.ws.text(ref).insert(0, `${tok} `)
        })
        return () => o.tokens.set(tok, ref)
      })
      return
    }
    case 'text': {
      const ref = pick(textRefs(tab), a.target)
      if (!ref) return
      const t = tab.ws.text(ref)
      const s = t.toString()
      const bounds = [0, ...[...s].flatMap((ch, i) => (ch === ' ' ? [i + 1] : []))]
      const at = bounds[a.pos % bounds.length] ?? 0
      const tok = o.token('k')
      await edit(tab, () => {
        t.insert(at, `${tok} `)
        return () => o.tokens.set(tok, ref)
      })
      return
    }
    case 'untext': {
      const ref = pick(textRefs(tab), a.target)
      if (!ref) return
      const t = tab.ws.text(ref)
      const s = t.toString()
      const toks = s.split(' ').filter((x) => x.length > 0)
      const tok = pick(toks, a.which)
      if (!tok) return
      let at = -1
      for (let i = s.indexOf(`${tok} `); i >= 0; i = s.indexOf(`${tok} `, i + 1)) {
        if (i === 0 || s[i - 1] === ' ') {
          at = i
          break
        }
      }
      if (at < 0) return
      await edit(tab, () => {
        t.delete(at, tok.length + 1)
        return () => o.deleted.add(tok)
      })
      return
    }
    case 'trash':
    case 'restore':
    case 'purge': {
      const e = pick(entities(tab), a.target)
      if (!e) return
      await edit(tab, () => {
        e.repo[a.t](e.id)
        return () => {}
      })
      return
    }
    case 'move': {
      const card = pick(tab.ws.cards.list(), a.card)
      const course = pick(tab.ws.courses.list(), a.course)
      if (!card || !course) return
      await edit(tab, () => {
        tab.ws.cards.move(card.id, course.id)
        return () => {}
      })
      return
    }
    case 'review': {
      const card = pick(tab.ws.cards.list(), a.card)
      if (!card) return
      await edit(tab, () => {
        const id = tab.ws.reviews.record({ cardId: card.id, rating: a.rating, at: dev.clock.now(), ms: 1500 })
        return () => o.reviews.set(id, card.id)
      })
      return
    }
    case 'legacy': {
      const legacy = tab.doc.getArray<Review>(ROOT.reviews)
      const known = [...o.reviews.keys()].filter((id) => tab.ws.reviews.yArray.toArray().some((r) => r.id === id))
      const voided = a.which % 3 === 0 ? pick(known.sort(), a.which) : undefined
      if (voided !== undefined) {
        await edit(tab, () => {
          legacy.push([{ id: dev.world.rng.id(), voids: voided }])
          return () => o.voids.add(voided)
        })
        return
      }
      const card = pick(tab.ws.cards.list(), a.card)
      if (!card) return
      await edit(tab, () => {
        const id = dev.world.rng.id()
        legacy.push([{ id, cardId: card.id, rating: a.rating, at: dev.clock.now(), ms: 1500, dev: `old-${a.dev}` }])
        return () => o.reviews.set(id, card.id)
      })
      return
    }
    case 'void': {
      const known = [...o.reviews.keys()].filter((id) => tab.ws.reviews.yArray.toArray().some((r) => r.id === id))
      const id = pick(known.sort(), a.which)
      if (!id) return
      await edit(tab, () => {
        tab.ws.reviews.void(id)
        return () => o.voids.add(id)
      })
      return
    }
    case 'section': {
      const course = courseOf(tab, a.course, w)
      const parent = pick(
        sectionsOf(tab).filter((x) => x.courseId === course),
        a.parent,
      )
      const name = o.token('s')
      await edit(tab, () => {
        const parentId = a.parent % 3 === 0 ? undefined : parent?.id
        const id = tab.ws.sections.create({ courseId: course, name, ...(parentId ? { parentId } : {}) })
        return () => o.sections.set(id, name)
      })
      return
    }
    case 'rename': {
      const s = pick(sectionsOf(tab), a.target)
      if (!s) return
      const name = o.token('s')
      await edit(tab, () => {
        tab.ws.sections.update(s.id, { name })
        return () => {}
      })
      return
    }
    case 'smove': {
      const s = pick(sectionsOf(tab), a.target)
      if (!s) return
      const parent = pick(
        sectionsOf(tab).filter((x) => x.courseId === s.courseId),
        a.parent,
      )
      await edit(tab, () =>
        unlessRefused(() => tab.ws.sections.move(s.id, a.parent % 4 === 0 || !parent ? null : parent.id)),
      )
      return
    }
    case 'sbin': {
      const s = pick(sectionsOf(tab), a.target)
      if (!s) return
      await edit(tab, () => {
        tab.ws.sections[a.op](s.id)
        return () => {}
      })
      return
    }
    case 'file': {
      const items = [
        ...tab.ws.cards.all().map((e) => ({ kind: 'cards' as const, id: e.id })),
        ...tab.ws.sources.all().map((e) => ({ kind: 'sources' as const, id: e.id })),
      ].filter((e) => tab.ws[e.kind].get(e.id) !== undefined)
      const item = pick(items, a.item)
      if (!item) return
      const section = pick(sectionsOf(tab), a.section)
      await edit(tab, () => {
        tab.ws.moveItem(item.kind, item.id, a.section % 4 === 0 || !section ? null : section.id)
        return () => {}
      })
      return
    }
    case 'swap': {
      // Another replica (tab of any device) that knows two sections A and B of one course this tab knows too:
      // A goes under B here, B under A there — a cycle once they merge.
      const mine = sectionsOf(tab)
      const candidates = devs
        .flatMap((d) => d.tabs)
        .filter((t) => t !== tab)
        .map((t) => {
          const known = new Set(sectionsOf(t).map((x) => x.id))
          return { t, shared: mine.filter((x) => known.has(x.id)) }
        })
        .filter((c) => c.shared.some((x) => c.shared.some((y) => y.id !== x.id && y.courseId === x.courseId)))
      const there = pick(candidates, a.other)
      if (!there) return
      const first = pick(
        there.shared.filter((x) => there.shared.some((y) => y.id !== x.id && y.courseId === x.courseId)),
        a.pair,
      ) as (typeof mine)[number]
      const second = pick(
        there.shared.filter((x) => x.id !== first.id && x.courseId === first.courseId),
        a.pair,
      ) as (typeof mine)[number]
      await edit(tab, () => unlessRefused(() => tab.ws.sections.move(first.id, second.id)))
      await edit(there.t, () => unlessRefused(() => there.t.ws.sections.move(second.id, first.id)))
      return
    }
    case 'sstart': {
      const course = pick(tab.ws.courses.list(), a.course)
      const scope = a.course % 3 === 0 || !course ? {} : { courseId: course.id }
      const kind = SESSION_KINDS[a.kind % SESSION_KINDS.length] ?? 'due'
      // What the student would be shown first: building it reads only.
      sessionQueue(tab.ws, { scope, kind, now: dev.clock.now(), practice: a.practice, tzOffsetMin: 0 })
      await edit(tab, () => {
        const id = tab.ws.sessions.start({
          scope,
          kind,
          practice: a.practice,
          ...(a.limit > 0 ? { limit: a.limit } : {}),
        })
        return () => o.sessions.set(id, { kind, practice: a.practice })
      })
      return
    }
    case 'send': {
      const s = pick(sessionsOf(tab), a.which)
      if (!s || s.endedAt !== undefined) return
      await edit(tab, () => {
        tab.ws.sessions.end(s.id)
        return () => o.ended.add(s.id)
      })
      return
    }
    case 'sreview': {
      const known = pick(sessionsOf(tab), a.which)
      const card = pick(tab.ws.cards.list(), a.card)
      if (!card) return
      await edit(tab, () => {
        // No session known here yet: the student starts one (practice every other time) and answers in it.
        const practice = known?.practice ?? a.which % 2 === 0
        const sid = known?.id ?? tab.ws.sessions.start({ scope: {}, kind: 'all', practice })
        const r = sessionReview(
          { id: sid, practice },
          { cardId: card.id, rating: a.rating, at: dev.clock.now(), ms: 1200 },
        )
        const id = tab.ws.reviews.record(r)
        return () => {
          if (!known) o.sessions.set(sid, { kind: 'all', practice })
          o.reviews.set(id, card.id)
          if (practice) o.practice.set(id, sid)
        }
      })
      return
    }
    case 'plan': {
      const course = pick(tab.ws.courses.list(), a.course)
      const name = o.token('p')
      const time = `${String(Math.floor(a.minute / 60)).padStart(2, '0')}:${String(a.minute % 60).padStart(2, '0')}`
      const kind = SESSION_KINDS[a.minute % SESSION_KINDS.length] ?? 'due'
      await edit(tab, () => {
        const id = tab.ws.plans.create({
          name,
          kind,
          weekdays: weekdaysOf(a.days),
          time,
          practice: a.practice,
          ...(course && a.course % 2 === 0 ? { courseId: course.id } : {}),
        })
        return () => o.plans.set(id, name)
      })
      return
    }
    case 'pedit': {
      const p = pick(tab.ws.plans.all(), a.target)
      if (!p) return
      await edit(tab, () => {
        if (a.op === 'rename') tab.ws.plans.update(p.id, { name: o.token('p') })
        else if (a.op === 'days') tab.ws.plans.update(p.id, { weekdays: weekdaysOf(a.days) })
        else tab.ws.plans[a.op](p.id)
        return () => {}
      })
      return
    }
    case 'dpropose': {
      const src = pick(tab.ws.sources.list(), a.source)
      const courseId = src ? src.courseId : courseOf(tab, a.source, w)
      const tok = o.token('q')
      await edit(tab, () => {
        let id = ''
        tab.ws.batch(() => {
          const sourceId = src?.id ?? tab.ws.sources.create({ courseId, kind: 'note', title: 'n' })
          id = tab.ws.drafts.propose([
            { sourceId, courseId, unit: a.unit, kind: 'basic', type: 'qa', front: `${tok}?`, back: 'a' },
          ])[0] as string
        })
        return () => o.drafts.set(id, tok)
      })
      return
    }
    case 'ddecide': {
      const d = pick(draftsOf(tab), a.which)
      if (!d) return
      await edit(tab, () =>
        unlessUndecidable(() => {
          if (a.op === 'accept') {
            const card = tab.ws.drafts.accept(d.id)
            madeAsStored(tab, d.id, card)
            return () => o.accepted.set(d.id, [...(o.accepted.get(d.id) ?? []), card])
          }
          if (a.op === 'reject') {
            tab.ws.drafts.reject(d.id)
            return () => o.rejected.add(d.id)
          }
          // The field edited follows the token's counter, so the generator (and every pinned path) is unchanged:
          // the question, the answer, or the kind. Every question written has a blank, so whichever kind a merge
          // keeps, the draft stays a valid card (a basic card may hold cloze markup).
          const tok = o.token('q')
          const turn = Number.parseInt(tok.slice(1), 10) % 3
          if (turn === 0) tab.ws.drafts.edit(d.id, { front: `{{c1::${tok}}}?` })
          else if (turn === 1) tab.ws.drafts.edit(d.id, { back: tok })
          else if (d.kind === 'cloze') tab.ws.drafts.edit(d.id, { kind: 'basic', type: 'qa' })
          else tab.ws.drafts.edit(d.id, { kind: 'cloze', type: 'cloze', front: `{{c1::${tok}}}?` })
          return () => {}
        }),
      )
      return
    }
    case 'attach': {
      const data = Uint8Array.from({ length: a.size }, () => w.rng.u32() & 0xff)
      const id = await dev.blobs.put(data, 'application/pdf')
      const course = courseOf(tab, 0, w)
      await edit(tab, () => {
        const sid = tab.ws.sources.create({ courseId: course, kind: 'pdf', title: 'file', blobId: blobRef(id) })
        return () => o.files.set(sid, id)
      })
      return
    }
  }
}

export async function unlockFor(w: World, dev: SimDevice, dest: string): Promise<void> {
  const d = w.dest(dest)
  if (!d.sealed || !d.keyFile || !d.passphrase) return
  const ring = dev.keyringFor(dest)
  await ring.learn([d.keyFile])
  await ring.unlock(d.passphrase)
}

/** Expected failures are absorbed (the engine already recorded them in its status); anything else fails. */
async function guarded(w: World, a: Action): Promise<void> {
  try {
    await runAction(w, a)
  } catch (e) {
    if (e instanceof RemoteError || e instanceof CrashError) w.absorbed++
    else throw e
  }
}

/** Lifts every fault, then rounds + verify until a whole pass moves nothing (at most 8 passes). */
export async function heal(w: World): Promise<number> {
  w.scheduler = null
  for (const dev of w.devices) {
    if (dev.dead) await dev.boot()
    dev.crashIn = null
    dev.localQuota = 0
    for (const f of dev.faults.values()) f.heal()
    dev.lossy = false
    for (const d of dev.dests) await unlockFor(w, dev, d)
  }
  for (let pass = 1; pass <= MAX_HEAL_PASSES; pass++) {
    const before = await snapshotMovement(w)
    // Rewrites (a damaged marker or key file put back) move nothing countable: count what was sent too.
    let repaired = 0
    for (const dev of w.devices) {
      await dev.flushWrites()
      const rec = await dev.log.seal()
      if (rec) dev.hint(rec.arrival)
      for (const d of [...dev.dests].sort()) {
        repaired += (await dev.engine.round(d)).up
        repaired += (await dev.engine.verify(d)).repaired
      }
    }
    w.clock.advance(11 * MIN)
    const after = await snapshotMovement(w)
    if (repaired === 0 && before === after) {
      for (const dev of w.devices) for (const t of dev.tabs) await t.sync()
      return pass
    }
  }
  throw new Error(`heal: still moving objects after ${MAX_HEAL_PASSES} passes`)
}

export async function simulate(sim: Simulation): Promise<{ world: World; passes: number }> {
  const w = await World.create(sim.params)
  await checkContinuous(w)
  for (const step of sim.steps) {
    w.scheduler = sim.scheduler
    const all = Promise.all(step.map((a) => guarded(w, a)))
    await sim.scheduler.waitFor(all)
    await sim.scheduler.waitIdle()
    w.scheduler = null
    for (const dev of w.devices) {
      await dev.flushWrites()
      if (dev.dead) await dev.boot()
    }
    if (w.errors.length > 0) throw w.errors[0]
    await checkContinuous(w)
  }
  const passes = await heal(w)
  if (w.errors.length > 0) throw w.errors[0]
  await checkFinal(w)
  return { world: w, passes }
}
