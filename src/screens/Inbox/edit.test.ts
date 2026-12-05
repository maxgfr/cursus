import { describe, expect, test } from 'bun:test'
import { changedFields } from './edit'

const draft = { front: 'What pumps blood?', back: 'The heart', kind: 'basic', type: 'qa' } as const

describe('changedFields', () => {
  test('nothing changed: no edit', () => {
    expect(changedFields(draft, { front: 'What pumps blood?', back: 'The heart', kind: 'basic' })).toBeUndefined()
    expect(changedFields(draft, { front: ' What pumps blood? ', back: 'The heart\n', kind: 'basic' })).toBeUndefined()
  })

  test('only the question changed: only the question is sent', () => {
    expect(changedFields(draft, { front: 'What does the heart pump?', back: 'The heart', kind: 'basic' })).toEqual({
      front: 'What does the heart pump?',
    })
  })

  test('only the answer changed: only the answer is sent, trimmed, an empty one included', () => {
    expect(changedFields(draft, { front: 'What pumps blood?', back: ' The left ventricle ', kind: 'basic' })).toEqual({
      back: 'The left ventricle',
    })
    expect(changedFields(draft, { front: 'What pumps blood?', back: '', kind: 'basic' })).toEqual({ back: '' })
  })

  test('the kind changed: the kind and the type that follows it, with the text that changed', () => {
    expect(changedFields(draft, { front: 'The {{c1::heart}} pumps blood', back: 'The heart', kind: 'cloze' })).toEqual({
      front: 'The {{c1::heart}} pumps blood',
      kind: 'cloze',
      type: 'cloze',
    })
    const cloze = { front: 'The {{c1::heart}} pumps blood', back: '', kind: 'cloze', type: 'cloze' } as const
    expect(changedFields(cloze, { front: cloze.front, back: '', kind: 'basic' })).toEqual({ kind: 'basic', type: 'qa' })
    // An « explain » question keeps its type as a basic card.
    const explain = { ...draft, type: 'explain' } as const
    expect(
      changedFields({ ...explain, kind: 'cloze' }, { front: draft.front, back: draft.back, kind: 'basic' }),
    ).toEqual({ kind: 'basic' })
  })
})
