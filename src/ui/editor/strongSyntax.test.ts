import { describe, expect, test } from 'bun:test'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { Marked } from 'marked'
import { markdownToAnki } from '../../core/anki/mdToAnki'
import { highlightExtension } from '../../core/content/highlight'
import { strongTokenizer } from '../../core/content/strong'
import { liveMarkdown } from './livePlan.ts'

// One text, read three times: by the renderer, by the Anki export and by the live editor. What is bold or
// highlighted is the same everywhere, or the editor shows asterisks the review does not.
const marked = new Marked({ gfm: true, async: false }).use({
  tokenizer: strongTokenizer,
  extensions: [highlightExtension('highlight', '<mark>'), highlightExtension('important', '<mark class="important">')],
})

const textOf = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"')
const inHtml = (html: string, tag: string) =>
  [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>(.*?)</${tag}>`, 'gs'))].map((m) => textOf(m[1] ?? ''))

function inEditor(doc: string, names: readonly string[], mark: string): string[] {
  const state = EditorState.create({ doc, extensions: [liveMarkdown()] })
  const tree = ensureSyntaxTree(state, doc.length, 5000)
  const out: string[] = []
  tree?.iterate({
    enter: ({ node }) => {
      if (!names.includes(node.name)) return
      const marks = node.getChildren(mark)
      out.push(doc.slice(marks[0]?.to, marks.at(-1)?.from).replace(/\*\*|\*|`|==/g, ''))
    },
  })
  return out
}

const BOLD: readonly [doc: string, bold: readonly string[]][] = [
  ['**Définition.**La suite', ['Définition.']],
  ['**Définition :**la suite', ['Définition :']],
  ['**(a)**b', ['(a)']],
  ['mot**« cité »**suite', ['« cité »']],
  ['the**"word"**here', ['"word"']],
  ['**A.**b puis **C.**d et **e** f', ['A.', 'C.', 'e']],
  ['- **Cellule.**Unité du vivant', ['Cellule.']],
  ['**Le `code`.**Suite', ['Le code.']],
  ['**100 %**de', ['100 %']],
  ['**a**"b"**c**', ['a', 'c']],
  ['**ab***c*', ['ab']],
  // Already read as bold, or not bold at all: as before.
  ['**Fin.** Suite', ['Fin.']],
  ['un **mot** simple', ['mot']],
  ['2 ** 3 et 4 ** 5', []],
  ['** pas gras.**x', []],
  ['**pas gras. **x', []],
  ['`**code.**x`', []],
  ['\\*\\*échappé.\\*\\*x', []],
  ['**jamais fermé.', []],
  ['**un.\n\nautre**x', []],
]

describe('bold next to punctuation', () => {
  for (const [doc, bold] of BOLD) {
    test(JSON.stringify(doc), () => {
      expect(inHtml(marked.parse(doc, { async: false }), 'strong')).toEqual([...bold])
      expect(
        inHtml(
          markdownToAnki(doc, () => null),
          'strong',
        ),
      ).toEqual([...bold])
      expect(inEditor(doc, ['StrongEmphasis'], 'EmphasisMark')).toEqual([...bold])
    })
  }

  test('Markdown inside is read too', () => {
    expect(marked.parseInline('**Le ==mot==.**Suite', { async: false })).toBe(
      '<strong>Le <mark>mot</mark>.</strong>Suite',
    )
  })
})

describe('highlights read alike in the editor and in review', () => {
  for (const [doc, shown] of [
    ['==Fin.==Suite', ['Fin.']],
    ['a ==b== c', ['b']],
    ['mot==« cité »==suite', ['« cité »']],
    ['a == b == c', []],
    ['==a', []],
  ] as const) {
    test(JSON.stringify(doc), () => {
      expect(inHtml(marked.parse(doc, { async: false }), 'mark')).toEqual([...shown])
      expect(inEditor(doc, ['Highlight'], 'HighlightMark')).toEqual([...shown])
    })
  }
})
