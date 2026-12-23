import type { Runtime } from '../../app/workspaceContext.tsx'
import type { IdbStore } from '../../core/storage/idbStore.ts'

/** The fields a card draft edits before Save. */
export interface CardFields {
  kind: 'basic' | 'cloze'
  front: string
  back: string
}

/** Route id of a card not created yet: `new.<courseId>` or `new.<courseId>.<sectionId>`. It is created only on Save. */
const NEW = 'new.'
export const newCardId = (courseId: string, sectionId?: string): string =>
  sectionId ? `${NEW}${courseId}.${sectionId}` : NEW + courseId
export const newCardCourse = (id: string): string | null =>
  id.startsWith(NEW) ? (id.slice(NEW.length).split('.')[0] ?? null) : null
/** The section a new card lands in, if it was started inside one. */
export const newCardSection = (id: string): string | null =>
  id.startsWith(NEW) ? (id.slice(NEW.length).split('.')[1] ?? null) : null

/** Device-only key of a card's unsaved draft (never in the workspace doc). */
export const draftKey = (id: string): string => `draft:card:${id}`

export const sameFields = (a: CardFields, b: CardFields): boolean =>
  a.kind === b.kind && a.front === b.front && a.back === b.back

export const EMPTY: CardFields = { kind: 'basic', front: '', back: '' }

function isFields(v: unknown): v is CardFields {
  return (
    typeof v === 'object' &&
    v !== null &&
    'kind' in v &&
    (v.kind === 'basic' || v.kind === 'cloze') &&
    'front' in v &&
    typeof v.front === 'string' &&
    'back' in v &&
    typeof v.back === 'string'
  )
}

/** A kept draft and the card values it was seeded from (its base, for a three-way Save). */
export interface KeptDraft {
  fields: CardFields
  /** Null for a draft kept before bases were stored: the caller takes the saved card. */
  base: CardFields | null
}

export async function readDraft(store: IdbStore, id: string): Promise<KeptDraft | null> {
  const v = await store.read(['kv'], (tx) => tx.get<unknown>('kv', draftKey(id)))
  if (typeof v === 'object' && v !== null && 'fields' in v && isFields(v.fields))
    return { fields: v.fields, base: 'base' in v && isFields(v.base) ? v.base : null }
  return isFields(v) ? { fields: v, base: null } : null
}

/** Keeps the draft and its base while the draft differs from the base; drops it once they match. */
export async function keepDraft(store: IdbStore, id: string, draft: CardFields, base: CardFields): Promise<void> {
  await store.commit(
    sameFields(draft, base)
      ? [{ delete: 'kv', key: draftKey(id) }]
      : [{ put: 'kv', key: draftKey(id), value: { fields: draft, base } }],
  )
}

export const dropDraft = (store: IdbStore, id: string): Promise<void> =>
  store.commit([{ delete: 'kv', key: draftKey(id) }])

/**
 * Saves a card's edits to disk, then drops its draft. While the disk refuses the edits (it is full), the draft is the
 * only copy a reload would leave: it stays, this rejects, and it goes once the edits are saved after all (unless
 * another card was started in its place meanwhile).
 */
export async function saveThenDropDraft(
  rt: Pick<Runtime, 'saveAll' | 'subscribeSave' | 'store'> & { capture: Pick<Runtime['capture'], 'unsaved'> },
  id: string,
  saved: CardFields,
  base: CardFields,
  onError: (e: unknown) => void,
): Promise<void> {
  try {
    await rt.saveAll()
  } finally {
    if (rt.capture.unsaved() === 0) await dropDraft(rt.store, id)
    else {
      // The last keystrokes may not be in it yet.
      await keepDraft(rt.store, id, saved, base).catch(onError)
      const off = rt.subscribeSave(() => {
        if (rt.capture.unsaved() > 0) return
        off()
        readDraft(rt.store, id)
          .then((d) => (d !== null && sameFields(d.fields, saved) ? dropDraft(rt.store, id) : undefined))
          .catch(onError)
      })
    }
  }
}
