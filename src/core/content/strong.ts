import type { Tokens } from 'marked'

const MARKER = '**'
const SPACE = /\s/
const PUNCTUATION = /[\p{P}\p{S}]/u

/** The character that ends at `at`, or starts there: a pair of surrogates counts as one. */
const before = (text: string, at: number) => [...text.slice(Math.max(0, at - 2), at)].at(-1) ?? ''
const after = (text: string, at: number) => [...text.slice(at, at + 2)][0] ?? ''

const isWord = (c: string) => c !== '' && !SPACE.test(c) && !PUNCTUATION.test(c)
/** Punctuation that ends a term (`.`, `:`, `)`, `»`), and that starts one (`(`, `«`); a straight quote does both. */
const ends = (c: string) => PUNCTUATION.test(c) && !/[\p{Ps}\p{Pi}]/u.test(c)
const starts = (c: string) => PUNCTUATION.test(c) && !/[\p{Pe}\p{Pf}]/u.test(c)

/** What is literal in a text: escapes, code, formulas, a link's address. */
const LITERAL = /\\[\s\S]|(`+)(?!`)[\s\S]*?[^`]\1(?!`)|\$(?!\$)(?:\\.|[^\\$\n])+?\$(?!\d)|\]\([^()\n]*\)/g

/** The text with what is literal blanked out, position by position. */
const mask = (text: string) => text.replace(LITERAL, (m) => 'x'.repeat(m.length))

/**
 * Bold that CommonMark leaves as asterisks only because punctuation touches a marker from the inside and a word
 * from the outside: `**Definition.**The rest`, `the**“word”**here`. That is how a bold term and its text come out
 * of a page or a PDF, and how a student types them. `src` starts at the opening marker, `previous` is the text
 * before it. Null for anything else, bold that CommonMark reads included.
 */
export function matchStrong(src: string, previous = ''): { raw: string; text: string } | null {
  const outside = before(previous, previous.length)
  if (!src.startsWith(MARKER) || src.charAt(2) === '*' || outside === '*') return null
  const first = after(src, 2)
  if (first === '' || SPACE.test(first)) return null
  const run = /\*+|\n[ \t]*\n/g
  run.lastIndex = 3
  const at = run.exec(mask(src))
  // Emphasis inside is left to the usual rules, which pair its markers.
  if (at === null || at[0] !== MARKER) return null
  const last = before(src, at.index)
  if (SPACE.test(last)) return null
  const end = at.index + 2
  const opens = starts(first) && isWord(outside)
  const closes = ends(last) && isWord(after(src, end))
  if (!opens && !closes) return null
  return { raw: src.slice(0, end), text: src.slice(2, at.index) }
}

/**
 * Whether a `**` that follows `text` would close bold opened there, rather than open some: an editor that reads
 * markers one by one asks, `marked` has already taken what comes before.
 */
export function strongOpen(text: string): boolean {
  let open = false
  const masked = mask(text)
  for (const m of masked.matchAll(/\*+/g)) {
    if (m[0] !== MARKER) continue
    const next = after(text, m.index + 2)
    const last = before(text, m.index)
    if (open) open = SPACE.test(last)
    else open = next !== '' && !SPACE.test(next)
  }
  return open
}

/** What `marked` hands its tokenizers: the lexer reads the text inside. */
interface TokenizerThis {
  lexer: { inlineTokens(src: string): Tokens.Generic[] }
}

/** The `marked` tokenizer that reads `matchStrong`'s bold; `false` leaves the rest to `marked` itself. */
export const strongTokenizer = {
  emStrong(this: TokenizerThis, src: string, _masked: string, prevChar = ''): Tokens.Strong | false {
    const m = matchStrong(src, prevChar)
    if (m === null) return false
    return { type: 'strong', raw: m.raw, text: m.text, tokens: this.lexer.inlineTokens(m.text) }
  },
}

/**
 * Where to put the markers of an italic or struck text so that CommonMark reads them: punctuation at its edges goes
 * outside them when a word touches it there (`*Term*.The rest`). Offsets in `text`.
 */
export function emphasisEdges(text: string, previous: string, next: string): [from: number, to: number] {
  let from = 0
  let to = text.length
  if (isWord(before(previous, previous.length))) {
    while (from < to && PUNCTUATION.test(after(text, from))) from += after(text, from).length
  }
  if (isWord(after(next, 0))) while (to > from && PUNCTUATION.test(before(text, to))) to -= before(text, to).length
  return from < to ? [from, to] : [0, text.length]
}
