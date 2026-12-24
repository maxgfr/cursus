import type { Id } from '../../core/contracts/workspace'
import type { ModelWorkspace } from '../../core/model/workspace'
import { purgeSection, type TrashedSection, trashedSections } from './sections.ts'

export type TrashKind = 'courses' | 'sources' | 'fiches' | 'cards' | 'sections'

export interface TrashItem {
  kind: TrashKind
  id: Id
  title: string
  deletedAt: number
  /** For a subset: what it holds, which restore brings back and "delete forever" removes with it. */
  section?: TrashedSection
}

/** Everything waiting in the trash, most recent first; `emptyCard` names a card without a front. */
export function trashItems(w: ModelWorkspace, emptyCard: string): TrashItem[] {
  const out: TrashItem[] = [
    ...w.courses.list({ trashed: true }).map((c) => ({ kind: 'courses' as const, id: c.id, title: c.title, at: c })),
    ...w.sources.list({ trashed: true }).map((s) => ({ kind: 'sources' as const, id: s.id, title: s.title, at: s })),
    // A sheet of a course deleted forever went with it: there is no place left to bring it back to.
    ...w.fiches
      .list({ trashed: true })
      .filter((f) => w.courses.get(f.courseId) !== undefined)
      .map((f) => ({ kind: 'fiches' as const, id: f.id, title: f.title, at: f })),
    ...w.cards.list({ trashed: true }).map((c) => ({
      kind: 'cards' as const,
      id: c.id,
      title: w.text({ id: c.id, field: 'front' }).toString().split('\n')[0] || emptyCard,
      at: c,
    })),
  ].map(({ at, ...rest }) => ({ ...rest, deletedAt: at.deletedAt ?? at.updatedAt }))
  for (const s of trashedSections(w)) {
    out.push({ kind: 'sections', id: s.id, title: s.path, deletedAt: s.deletedAt, section: s })
  }
  return out.sort((a, b) => b.deletedAt - a.deletedAt)
}

/** What "delete forever" and "empty the trash" may remove: a study sheet can only be brought back from here. */
export const purgeable = (i: TrashItem): boolean => i.kind !== 'fiches'

/** Deletes the confirmed items forever, except those restored since they were listed (on another device, then synced). */
export function purgeItems(ws: ModelWorkspace, list: readonly TrashItem[]): void {
  ws.batch(() => {
    for (const i of list) {
      if (i.section) purgeSection(ws, i.section)
      else if (ws[i.kind].get(i.id)?.deletedAt !== undefined) ws[i.kind].purge(i.id)
    }
  })
}
