import type { Draft, DraftEdit } from '../../core/model/drafts'

/** A suggestion as changed in the editor before it is added: only what the student changed. */
export type DraftCardEdit = Pick<DraftEdit, 'front' | 'back' | 'kind' | 'type'>

/** What the editor holds when the student adds the card (texts trimmed). */
export interface EditorValues {
  front: string
  back: string
  kind: Draft['kind']
}

/**
 * The fields the student changed, nothing else: a field left as shown is not written, so a value edited on another
 * device meanwhile is never overwritten with what this one showed. The type follows a changed kind (a basic card is
 * no fill-in-the-blank, a cloze is one). `undefined` when nothing changed.
 */
export function changedFields(
  draft: Pick<Draft, 'front' | 'back' | 'kind' | 'type'>,
  next: EditorValues,
): DraftCardEdit | undefined {
  const edit: DraftCardEdit = {}
  if (next.front.trim() !== draft.front.trim()) edit.front = next.front.trim()
  if (next.back.trim() !== draft.back.trim()) edit.back = next.back.trim()
  if (next.kind !== draft.kind) {
    edit.kind = next.kind
    const type = next.kind === 'cloze' ? 'cloze' : draft.type === 'cloze' ? 'qa' : draft.type
    if (type !== draft.type) edit.type = type
  }
  return Object.keys(edit).length > 0 ? edit : undefined
}
