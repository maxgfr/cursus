import { describe, expect, test } from 'bun:test'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { inCode, visibleText } from './clipboard.ts'
import { liveMarkdown } from './livePlan.ts'

function parsed(doc: string) {
  const s = EditorState.create({ doc, extensions: [liveMarkdown()] })
  ensureSyntaxTree(s, doc.length, 5000)
  return s
}
const copied = (doc: string, from = 0, to = doc.length, cloze = false) => visibleText(parsed(doc), from, to, cloze)

describe('what is copied from the editor for other apps', () => {
  test('the words, without their Markdown', () => {
    expect(copied('## Titre\n\nUn **mot.**suivi d’un [lien](https://e.com), `code` et ==clé==.')).toBe(
      'Titre\n\nUn mot.suivi d’un lien, code et clé.',
    )
    expect(copied('> dit')).toBe('dit')
    expect(copied('a\\*b')).toBe('a*b')
  })

  test('lists, tasks and tables read as such', () => {
    expect(copied('- un\n  - deux\n- [x] fait')).toBe('• un\n  • deux\n• ☑ fait')
    expect(copied('3. trois\n4. quatre')).toBe('3. trois\n4. quatre')
    expect(copied('| a | b |\n| --- | --- |\n| 1 | 2 |')).toBe('a\tb\n1\t2')
  })

  test('a part of a bold text', () => {
    expect(copied('**deux mots**', 2, 6)).toBe('deux')
    expect(copied('**deux mots**', 0, 6)).toBe('deux')
    expect(copied('x **deux mots** y', 4, 17)).toBe('deux mots y')
  })

  test('a blank as its answer on a cloze card, as typed elsewhere', () => {
    expect(copied('La {{c1::cellule}}', 0, 18, true)).toBe('La cellule')
    expect(copied('La {{c1::cellule}}')).toBe('La {{c1::cellule}}')
  })
})

test('code is where pasted text is kept to the letter', () => {
  expect(inCode(parsed('```\nab\n```'), 5)).toBe(true)
  expect(inCode(parsed('a `b` c'), 4)).toBe(true)
  expect(inCode(parsed('a `b` c'), 7)).toBe(false)
})
