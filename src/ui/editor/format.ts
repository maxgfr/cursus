import { syntaxTree } from '@codemirror/language'
import {
  type ChangeSpec,
  EditorSelection,
  type EditorState,
  type Extension,
  type SelectionRange,
  StateEffect,
  StateField,
  type TransactionSpec,
} from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'
import { emphasisEdges } from '../../core/content/strong'
import { clozeIndexes, clozeSpans } from '../../core/model/cloze'
import { pendingPair, type Span, tidyPair } from './livePlan.ts'

/** Inline formats the toolbar toggles, by their Markdown marker. */
export type Marker = '**' | '*' | '~~' | '==' | '!!' | '`' | '$'

/** Everything the toolbar applies, and shows as on (`aria-pressed`) where the caret is. */
export type Format =
  | 'bold'
  | 'italic'
  | 'strike'
  | 'highlight'
  | 'important'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'bullet'
  | 'numbered'
  | 'task'
  | 'quote'
  | 'link'
  | 'code'
  | 'math'
  | 'table'
  | 'cloze'

/** How many `c` sit right before `pos` (`dir` -1) or right after it (`dir` 1) on its line. */
function run(state: EditorState, pos: number, c: string, dir: -1 | 1): number {
  const line = state.doc.lineAt(pos)
  let n = 0
  for (let p = pos; dir < 0 ? p > line.from : p < line.to; p += dir) {
    const at = dir < 0 ? p - 1 : p
    if (state.doc.sliceString(at, at + 1) !== c) break
    n++
  }
  return n
}

/** Whether runs of `n` marker characters on both sides already apply `marker`. */
function applies(marker: Marker, n: number): boolean {
  if (marker === '**') return n >= 2
  if (marker === '*') return n === 1 || n >= 3
  if (marker === '~~' || marker === '==' || marker === '!!') return n === 2
  return n === 1
}

/** Formats turned on at the caret, waiting for what is typed next: nothing is written until then. */
export interface PendingFormat {
  pos: number
  markers: readonly Marker[]
}

export const setPendingFormat = StateEffect.define<PendingFormat | null>()

/**
 * The formats waiting at the caret (`toggleMarker` with nothing selected). They go once the caret moves, or with
 * what is typed (`typePending`); another device's edit only moves them.
 */
export const pendingFormat = StateField.define<PendingFormat | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setPendingFormat)) return e.value
    if (value === null || tr.selection !== undefined) return null
    return tr.docChanged ? { pos: tr.changes.mapPos(value.pos, -1), markers: value.markers } : value
  },
})

const FORMAT_OF: Readonly<Record<Marker, Format>> = {
  '**': 'bold',
  '*': 'italic',
  '~~': 'strike',
  '==': 'highlight',
  '!!': 'important',
  '`': 'code',
  $: 'math',
}

/** The parsed element a marker makes, and its marks' node. */
const NODE_OF: Readonly<Record<Marker, { node: string; mark: string }>> = {
  '**': { node: 'StrongEmphasis', mark: 'EmphasisMark' },
  '*': { node: 'Emphasis', mark: 'EmphasisMark' },
  '~~': { node: 'Strikethrough', mark: 'StrikethroughMark' },
  '==': { node: 'Highlight', mark: 'HighlightMark' },
  '!!': { node: 'Important', mark: 'ImportantMark' },
  '`': { node: 'InlineCode', mark: 'CodeMark' },
  $: { node: 'InlineMath', mark: 'InlineMathMark' },
}

/**
 * The element of `marker`'s kind the caret is right inside of, at its very end (`end`) or its very start: the caret
 * then steps out of it instead of starting a new pair there.
 */
function edgeOf(state: EditorState, head: number, marker: Marker, side: 'end' | 'start'): SyntaxNode | null {
  const { node, mark } = NODE_OF[marker]
  const tree = syntaxTree(state)
  for (let n: SyntaxNode | null = tree.resolveInner(head, side === 'end' ? 1 : -1); n; n = n.parent) {
    if (n.name !== node) continue
    const marks = n.getChildren(mark)
    const edge = side === 'end' ? marks.at(-1) : marks[0]
    if (marks.length >= 2 && edge && (side === 'end' ? edge.from === head : edge.to === head)) return n
  }
  return null
}

/** A parsed element of a marker's kind: where it is, and its opening and closing markers. */
interface Element {
  from: number
  to: number
  open: Span
  close: Span
}

/** The element of `marker`'s kind around `pos` (or right next to it) that `fits`, innermost first. */
function elementAt(state: EditorState, pos: number, marker: Marker, fits: (e: Element) => boolean): Element | null {
  const { node, mark } = NODE_OF[marker]
  const tree = syntaxTree(state)
  for (const side of [-1, 1] as const) {
    for (let n: SyntaxNode | null = tree.resolveInner(pos, side); n; n = n.parent) {
      if (n.name !== node) continue
      const marks = n.getChildren(mark)
      const open = marks[0]
      const close = marks.at(-1)
      if (marks.length < 2 || !open || !close) continue
      const e = {
        from: n.from,
        to: n.to,
        open: { from: open.from, to: open.to },
        close: { from: close.from, to: close.to },
      }
      if (fits(e)) return e
    }
  }
  return null
}

/**
 * Enter right before an inline element's closing marker (or right after its opening one): the caret steps out of
 * it first, so the new line does not take the marker away from its text, leaving it unclosed and what follows in
 * its format. Null elsewhere: Enter goes on as usual.
 */
export function leaveInlineEdge(state: EditorState): TransactionSpec | null {
  const { main } = state.selection
  if (state.selection.ranges.length > 1 || !main.empty) return null
  const markers = Object.keys(NODE_OF) as Marker[]
  const step = (pos: number, end: boolean): number => {
    for (const m of markers) {
      const e = elementAt(state, pos, m, (x) => (end ? x.close.from === pos : x.open.to === pos))
      if (e) return step(end ? e.to : e.from, end)
    }
    return pos
  }
  const out = step(main.head, true)
  const at = out === main.head ? step(main.head, false) : out
  return at === main.head ? null : { selection: EditorSelection.cursor(at) }
}

/**
 * The format turned on or off at a caret, word-processor style. At the end of an element of that format the caret
 * steps out of it, as it does before one at its start; right after one (or right before it), it steps back in, so
 * what is typed adds to it. In a pair being typed into, it steps out and the pair is tidied (`tidyPair`).
 * Elsewhere nothing is written: the format waits for what is typed next (`pendingFormat`), and asking again takes
 * it back. Null for a selection, or several carets.
 */
export function toggleAtCaret(state: EditorState, marker: Marker): TransactionSpec | null {
  const { main } = state.selection
  if (state.selection.ranges.length > 1 || !main.empty) return null
  const head = main.head
  const end = edgeOf(state, head, marker, 'end')
  if (end) return { selection: EditorSelection.cursor(end.to) }
  const start = edgeOf(state, head, marker, 'start')
  if (start) return { selection: EditorSelection.cursor(start.from) }
  // Written next to it, the format would make a run of markers (`**bold****x**`) that reads as stars.
  const past = elementAt(state, head, marker, (e) => e.to === head)
  if (past) return { selection: EditorSelection.cursor(past.close.from) }
  const ahead = elementAt(state, head, marker, (e) => e.from === head)
  if (ahead) return { selection: EditorSelection.cursor(ahead.open.to) }
  const pair = pendingPair(state, head)
  if (pair && state.doc.sliceString(pair.open.from, pair.open.to) === marker) {
    const tidy = tidyPair(state, pair) ?? []
    const changes = state.changes(tidy)
    return { changes, selection: EditorSelection.cursor(changes.mapPos(pair.close.to, 1)) }
  }
  const pending = state.field(pendingFormat, false) ?? null
  const markers = pending !== null && pending.pos === head ? pending.markers : []
  const next = markers.includes(marker) ? markers.filter((m) => m !== marker) : [...markers, marker]
  return { effects: setPendingFormat.of(next.length === 0 ? null : { pos: head, markers: next }) }
}

/**
 * Typing at the caret with formats waiting there: the text typed is written inside their markers, the caret before
 * the closing ones, so what follows is in the format too. White space typed first goes before the markers, and the
 * formats keep waiting. Null when nothing waits there: the text goes in as typed.
 */
export function typePending(state: EditorState, from: number, to: number, text: string): TransactionSpec | null {
  const pending = state.field(pendingFormat, false) ?? null
  if (pending === null || from !== to || from !== pending.pos || text === '' || text.includes('\n')) return null
  const body = text.trimStart()
  const space = text.slice(0, text.length - body.length)
  if (body === '') {
    return {
      changes: { from, insert: text },
      selection: EditorSelection.cursor(from + text.length),
      effects: setPendingFormat.of({ pos: from + text.length, markers: pending.markers }),
    }
  }
  const open = pending.markers.join('')
  const close = [...pending.markers].reverse().join('')
  return {
    changes: { from, insert: `${space}${open}${body}${close}` },
    selection: EditorSelection.cursor(from + space.length + open.length + body.length),
    effects: setPendingFormat.of(null),
  }
}

/** The formats waiting at the caret, and what typed text does with them (in the live view's text). */
export function pendingFormats(): Extension {
  return [
    pendingFormat,
    EditorView.inputHandler.of((view, from, to, text) => {
      // A composition (an IME, a dictation) is left as it comes.
      if (view.composing) return false
      const spec = typePending(view.state, from, to, text)
      if (spec === null) return false
      view.dispatch(spec, { scrollIntoView: true, userEvent: 'input.type' })
      return true
    }),
  ]
}

/** What starts a line and is no text: quotes, indentation, then a heading's, an item's or a task's marker. */
const LINE_START = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:#{1,6}[ \t]+|(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/
/** Lines a marker would break: code, a formula, a table. */
const NOT_TEXT = new Set(['FencedCode', 'CodeBlock', 'BlockMath', 'Table', 'HorizontalRule'])

/**
 * The stretches of text a selection covers, line by line: an inline format never spans two blocks, nor starts or
 * ends on white space (`**word **` reads as stars), nor takes a line's own marker in (`**- item**`).
 */
function textOf(state: EditorState, range: Span, marker: Marker): Span[] {
  const out: Span[] = []
  for (let pos = range.from; pos <= range.to; ) {
    const line = state.doc.lineAt(pos)
    pos = line.to + 1
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(line.from, 1)
    while (node && !NOT_TEXT.has(node.name)) node = node.parent
    if (node) continue
    const start = line.from + (LINE_START.exec(line.text)?.[0].length ?? 0)
    // A selection that starts inside the line's marker (`*` of `**bold**` is none) starts after it.
    let from = Math.max(range.from, Math.min(start, line.to))
    let to = Math.min(range.to, line.to)
    const text = state.doc.sliceString(from, to)
    if (text.trim() === '') continue
    from += text.length - text.trimStart().length
    to -= text.length - text.trimEnd().length
    if (marker === '*' || marker === '~~') {
      const [a, b] = emphasisEdges(
        state.doc.sliceString(from, to),
        state.doc.sliceString(line.from, from),
        state.doc.sliceString(to, line.to),
      )
      to = from + b
      from += a
    }
    out.push({ from, to })
  }
  return out
}

/** Whether all of `span` is in `marker`'s format: inside an element of it, or its markers right at its edges. */
function isFormatted(state: EditorState, span: Span, marker: Marker): boolean {
  const c = marker.charAt(0)
  const outside = Math.min(run(state, span.from, c, -1), run(state, span.to, c, 1))
  return (
    applies(marker, outside) ||
    elementAt(state, span.from, marker, (e) => e.from <= span.from && span.to <= e.to) !== null
  )
}

/**
 * Bold, italic, code or maths on the selection: applied by wrapping it, or taken off when it is already there, the
 * markers being around the selection or its first and last characters. A star run counts once for each: italic on
 * bold text makes it bold and italic. Inside an element of that format, the selection comes out of it; next to
 * one, the element grows over it. Over several lines, each line's text gets the format, or loses it when all of them
 * have it. At a caret, see `toggleAtCaret`; an empty pair there is taken off.
 */
export function toggleMarker(state: EditorState, marker: Marker): TransactionSpec {
  const c = marker.charAt(0)
  const { main } = state.selection
  if (state.selection.ranges.length === 1 && main.empty) {
    const around = Math.min(run(state, main.head, c, -1), run(state, main.head, c, 1))
    if (!applies(marker, around)) {
      const caret = toggleAtCaret(state, marker)
      if (caret !== null) return caret
    }
  }
  return state.changeByRange((range) => {
    if (range.empty) return toggleRange(state, marker, range)
    const spans = textOf(state, range, marker)
    const [only] = spans
    if (only === undefined) return { range }
    if (spans.length === 1) return toggleRange(state, marker, EditorSelection.range(only.from, only.to))
    const missing = spans.filter((s) => !isFormatted(state, s, marker))
    const changes = (missing.length > 0 ? missing : spans).map(
      (s) => toggleRange(state, marker, EditorSelection.range(s.from, s.to)).changes,
    )
    const set = state.changes(changes)
    return { changes: set, range: EditorSelection.range(set.mapPos(range.from, -1), set.mapPos(range.to, 1)) }
  })
}

/** `toggleMarker` on one stretch of a line. */
function toggleRange(
  state: EditorState,
  marker: Marker,
  range: SelectionRange,
): { changes: ChangeSpec; range: SelectionRange } {
  const c = marker.charAt(0)
  const k = marker.length
  const outside = Math.min(run(state, range.from, c, -1), run(state, range.to, c, 1))
  if (applies(marker, outside)) {
    return {
      changes: [
        { from: range.from - k, to: range.from },
        { from: range.to, to: range.to + k },
      ],
      range: EditorSelection.range(range.from - k, range.to - k),
    }
  }
  if (range.to - range.from > 2 * k) {
    const inside = Math.min(run(state, range.from, c, 1), run(state, range.to, c, -1))
    if (applies(marker, inside) && range.to - range.from > 2 * inside) {
      return {
        changes: [
          { from: range.from, to: range.from + k },
          { from: range.to - k, to: range.to },
        ],
        range: EditorSelection.range(range.from, range.to - 2 * k),
      }
    }
  }
  if (range.empty) {
    return {
      changes: [
        { from: range.from, insert: marker },
        { from: range.to, insert: marker },
      ],
      range: EditorSelection.cursor(range.from + k),
    }
  }
  // Within an element of that format (its hidden markers taken along, maybe): the format comes off the text
  // selected only, the element closed before it and opened again after it, white space kept outside the markers.
  const held = elementAt(
    state,
    range.from,
    marker,
    (e) =>
      e.from <= range.from && range.to <= e.to && Math.max(range.from, e.open.to) < Math.min(range.to, e.close.from),
  )
  // Next to one, or overlapping it: it grows over the selection instead of a second element touching it.
  const left = held
    ? null
    : elementAt(state, range.from, marker, (e) => e.open.to <= range.from && range.from <= e.to && range.to > e.to)
  const right = held
    ? null
    : elementAt(state, range.to, marker, (e) => range.from < e.from && e.from <= range.to && range.to <= e.close.from)
  const changes: ChangeSpec[] = []
  if (held) {
    const before = state.doc.sliceString(held.open.to, Math.max(range.from, held.open.to))
    const after = state.doc.sliceString(Math.min(range.to, held.close.from), held.close.from)
    changes.push(
      before.trim() === ''
        ? { from: held.open.from, to: held.open.to }
        : { from: held.open.to + before.trimEnd().length, insert: marker },
      after.trim() === ''
        ? { from: held.close.from, to: held.close.to }
        : { from: held.close.from - after.trimStart().length, insert: marker },
    )
  } else {
    changes.push(
      left ? { from: left.close.from, to: left.close.to } : { from: range.from, insert: marker },
      right ? { from: right.open.from, to: right.open.to } : { from: range.to, insert: marker },
    )
  }
  const set = state.changes(changes)
  return { changes: set, range: EditorSelection.range(set.mapPos(range.from, 1), set.mapPos(range.to, -1)) }
}

/**
 * Prefixes every selected line with `prefix` (takes it off when all lines have it). A caret at a line's start ends
 * up after the prefix, so what is typed next goes into the heading or the list item.
 */
export function prefixLines(state: EditorState, prefix: string): TransactionSpec {
  const numbers = new Set<number>()
  for (const r of state.selection.ranges) {
    for (let pos = r.from; pos <= r.to; ) {
      const line = state.doc.lineAt(pos)
      numbers.add(line.number)
      pos = line.to + 1
    }
  }
  const lines = [...numbers].map((n) => state.doc.line(n))
  const remove = lines.every((l) => l.text.startsWith(prefix))
  const changes = state.changes(
    lines.map((l) => (remove ? { from: l.from, to: l.from + prefix.length } : { from: l.from, insert: prefix })),
  )
  return { changes, selection: state.selection.map(changes, 1) }
}

const TASK = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])\]/

/** Ticks (or unticks) the task items on the selected lines; null when there is none. */
export function toggleTask(state: EditorState): TransactionSpec | null {
  const changes: { from: number; to: number; insert: string }[] = []
  const seen = new Set<number>()
  for (const r of state.selection.ranges) {
    for (let pos = r.from; pos <= r.to; ) {
      const line = state.doc.lineAt(pos)
      pos = line.to + 1
      if (seen.has(line.number)) continue
      seen.add(line.number)
      const m = TASK.exec(line.text)
      if (!m) continue
      const at = line.from + (m[1] ?? '').length
      changes.push({ from: at, to: at + 1, insert: m[2] === ' ' ? 'x' : ' ' })
    }
  }
  return changes.length > 0 ? { changes } : null
}

/** The lines the selection covers, each once, in order. */
function selectedLines(state: EditorState) {
  const numbers = new Set<number>()
  for (const r of state.selection.ranges) {
    for (let pos = r.from; pos <= r.to; ) {
      const line = state.doc.lineAt(pos)
      numbers.add(line.number)
      pos = line.to + 1
    }
  }
  return [...numbers].sort((a, b) => a - b).map((n) => state.doc.line(n))
}

/** Rewrites the start of each line (`[from, to)` relative to it, as `prefixOf` finds it) with `insert`. */
function rewriteStarts(
  state: EditorState,
  edits: readonly { line: { from: number }; to: number; insert: string }[],
): TransactionSpec {
  const changes = state.changes(edits.map((e) => ({ from: e.line.from, to: e.line.from + e.to, insert: e.insert })))
  return { changes, selection: state.selection.map(changes, 1) }
}

const HEADING = /^(#{1,6})[ \t]+/

/** Makes the selected lines headings of `level`; lines already at that level go back to text. */
export function setHeading(state: EditorState, level: 1 | 2 | 3): TransactionSpec {
  const lines = selectedLines(state)
  const all = lines.every((l) => HEADING.exec(l.text)?.[1]?.length === level)
  return rewriteStarts(
    state,
    lines.map((l) => ({
      line: l,
      to: HEADING.exec(l.text)?.[0].length ?? 0,
      insert: all ? '' : `${'#'.repeat(level)} `,
    })),
  )
}

/** A list item's start: indentation, marker and, for a task, its box. */
const ITEM = /^([ \t]*)(?:([-*+])|(\d+)[.)])[ \t]+(\[[ xX]\][ \t]+)?/

export type ListKind = 'bullet' | 'numbered' | 'task'

function kindOf(m: RegExpExecArray | null): ListKind | null {
  if (!m) return null
  if (m[4]) return 'task'
  return m[2] ? 'bullet' : 'numbered'
}

/**
 * Makes the selected lines items of a bulleted, numbered or task list (numbered 1, 2, 3…), keeping their
 * indentation; when they all already are, they go back to text.
 */
export function toggleList(state: EditorState, kind: ListKind): TransactionSpec {
  const lines = selectedLines(state)
  const all = lines.every((l) => kindOf(ITEM.exec(l.text)) === kind)
  return rewriteStarts(
    state,
    lines.map((l, i) => {
      const m = ITEM.exec(l.text)
      const indent = m?.[1] ?? ''
      const marker = kind === 'numbered' ? `${i + 1}. ` : kind === 'task' ? '- [ ] ' : '- '
      return { line: l, to: m?.[0].length ?? 0, insert: all ? indent : `${indent}${marker}` }
    }),
  )
}

/** Quotes the selected lines, or unquotes them when they all are. */
export function toggleQuote(state: EditorState): TransactionSpec {
  const lines = selectedLines(state)
  const all = lines.every((l) => /^>/.test(l.text))
  return rewriteStarts(
    state,
    lines.map((l) => ({ line: l, to: all ? (/^> ?/.exec(l.text)?.[0].length ?? 0) : 0, insert: all ? '' : '> ' })),
  )
}

/**
 * What a typed character turns into, word-processor style, when Markdown alone would not do it: `[]` or `[ ]`
 * followed by a space at a line's start (or after a list marker) becomes a task. Null: type it as is.
 */
export function inputRule(state: EditorState, from: number, to: number, text: string): TransactionSpec | null {
  if (text !== ' ' || from !== to) return null
  const line = state.doc.lineAt(from)
  const before = state.doc.sliceString(line.from, from)
  const m = /^([ \t]*)(?:([-*+]|\d+[.)])[ \t]+)?\[ ?\]$/.exec(before)
  if (!m) return null
  const insert = `${m[1] ?? ''}${m[2] ?? '-'} [ ] `
  return {
    changes: { from: line.from, to: from, insert },
    selection: EditorSelection.cursor(line.from + insert.length),
  }
}

/** What precedes the caret when it sits right after a line's formatting: quotes, indentation, then one marker. */
const LINE_FORMAT = /^((?:[ \t]*>[ \t]?)*)([ \t]*)(#{1,6}[ \t]+|(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?$/

/**
 * Backspace right after a line's formatting takes the formatting off, as a word processor does: a heading, a list
 * item or a task becomes text (inside a quote, the quote stays), then a quote's `>` goes. Null elsewhere.
 */
export function unformatLine(state: EditorState): TransactionSpec | null {
  const { main } = state.selection
  if (state.selection.ranges.length > 1 || !main.empty) return null
  const line = state.doc.lineAt(main.head)
  const before = state.doc.sliceString(line.from, main.head)
  if (before === '') return null
  const m = LINE_FORMAT.exec(before)
  if (!m) return null
  const quotes = m[1] ?? ''
  if (m[3]) {
    const from = line.from + quotes.length
    return { changes: { from, to: main.head }, selection: EditorSelection.cursor(from) }
  }
  if (quotes === '') return null
  const last = /[ \t]*>[ \t]?$/.exec(quotes)
  const from = line.from + quotes.length - (last?.[0].length ?? 0)
  return { changes: { from, to: main.head }, selection: EditorSelection.cursor(from) }
}

/** A list item or a task with nothing written in it yet (inside quotes, maybe). */
const EMPTY_ITEM = /^((?:[ \t]*>[ \t]?)*)[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]*)?$/

/**
 * Enter on an empty list item or task leaves the list: the item goes, and a blank line sets what is typed next
 * apart from the list (inside a quote, the quote stays). Null elsewhere.
 */
export function leaveEmptyItem(state: EditorState): TransactionSpec | null {
  const { main } = state.selection
  if (state.selection.ranges.length > 1 || !main.empty) return null
  const line = state.doc.lineAt(main.head)
  if (main.head !== line.to) return null
  const m = EMPTY_ITEM.exec(line.text)
  if (!m) return null
  const quotes = m[1] ?? ''
  const before = line.number > 1 ? state.doc.line(line.number - 1).text : ''
  const insert = quotes === '' && before.trim() !== '' ? '\n' : quotes
  return {
    changes: { from: line.from, to: line.to, insert },
    selection: EditorSelection.cursor(line.from + insert.length),
  }
}

const NODE_FORMATS: Readonly<Record<string, Format>> = {
  StrongEmphasis: 'bold',
  Emphasis: 'italic',
  Strikethrough: 'strike',
  Highlight: 'highlight',
  Important: 'important',
  InlineCode: 'code',
  InlineMath: 'math',
  BlockMath: 'math',
  Link: 'link',
  Table: 'table',
  ATXHeading1: 'h1',
  ATXHeading2: 'h2',
  ATXHeading3: 'h3',
  SetextHeading1: 'h1',
  SetextHeading2: 'h2',
  Blockquote: 'quote',
}

const INLINE_FORMATS: ReadonlySet<Format> = new Set([
  'bold',
  'italic',
  'strike',
  'highlight',
  'important',
  'code',
  'math',
  'link',
])

/** The formats in effect where the caret is (at the selection's start). */
export function activeFormats(state: EditorState): Set<Format> {
  const out = new Set<Format>()
  const pos = state.selection.main.from
  const tree = syntaxTree(state)
  const seen = (n: SyntaxNode | null) => {
    for (; n; n = n.parent) {
      const f = NODE_FORMATS[n.name]
      // An inline element holds the caret only between its markers: right after one, what is typed is plain.
      if (f && (!INLINE_FORMATS.has(f) || (pos > n.from && pos < n.to))) out.add(f)
      if (n.name === 'ListItem') {
        const list = n.parent?.name
        if (n.getChild('Task')) out.add('task')
        else if (list === 'OrderedList') out.add('numbered')
        else if (list === 'BulletList') out.add('bullet')
      }
    }
  }
  seen(tree.resolveInner(pos, -1))
  seen(tree.resolveInner(pos, 1))
  // A list item holds the task, the bullet or the number only once: the innermost one counts.
  const item = [tree.resolveInner(pos, -1), tree.resolveInner(pos, 1)]
    .map((n) => {
      for (let p: SyntaxNode | null = n; p; p = p.parent) if (p.name === 'ListItem') return p
      return null
    })
    .find((n) => n !== null)
  if (item) {
    out.delete('task')
    out.delete('bullet')
    out.delete('numbered')
    if (item.getChild('Task')) out.add('task')
    else if (item.parent?.name === 'OrderedList') out.add('numbered')
    else out.add('bullet')
  }
  // A deletion holds the caret between its braces (the caret's line only: the toolbar follows every move).
  const line = state.doc.lineAt(pos)
  if (clozeSpans(line.text).some((c) => pos > line.from + c.from && pos < line.from + c.to)) out.add('cloze')
  // A format waiting at the caret turns it on for what is typed next, or off inside an element of its kind.
  const pending = state.field(pendingFormat, false) ?? null
  if (pending !== null && pending.pos === pos) {
    for (const m of pending.markers) {
      const f = FORMAT_OF[m]
      if (out.has(f)) out.delete(f)
      else out.add(f)
    }
  }
  return out
}

/**
 * Hides the selection, or the word at the caret, as the text's next `{{cN::…}}` deletion; on a deletion, shows it
 * again (its answer stays, a hint goes). Null when there is nothing to hide.
 */
export function toggleCloze(state: EditorState): TransactionSpec | null {
  const { from, to } = state.selection.main
  const doc = state.doc.toString()
  // The deletion the selection touches, or that holds the caret strictly inside it.
  const at = clozeSpans(doc).find((c) => from < c.to && to > c.from)
  if (at) {
    const answer = doc.slice(at.answerFrom, at.answerTo)
    return {
      changes: { from: at.from, to: at.to, insert: answer },
      selection: EditorSelection.range(at.from, at.from + answer.length),
    }
  }
  const range = from === to ? state.wordAt(from) : { from, to }
  if (range === null) return null
  const picked = doc.slice(range.from, range.to)
  const answer = picked.trim()
  if (answer === '') return null
  const start = range.from + (picked.length - picked.trimStart().length)
  const insert = `{{c${(clozeIndexes(doc).at(-1) ?? 0) + 1}::${answer}}}`
  return {
    changes: { from: start, to: start + answer.length, insert },
    selection: EditorSelection.cursor(start + insert.length),
  }
}

/** A link's address as Markdown writes it: in angle brackets when it holds spaces or parentheses. */
export function linkAddress(url: string): string {
  return /[\s()<>]/.test(url) ? `<${url.replace(/[<>]/g, encodeURIComponent)}>` : url
}

/** A link's Markdown: its text kept as typed (brackets escaped), then its address. */
export function linkMarkdown(text: string, url: string): string {
  return `[${text.replace(/[[\]]/g, (c) => `\\${c}`)}](${linkAddress(url)})`
}

/** A formula's Markdown: `$…$` in a line, `$$` lines around a displayed one. */
export function mathMarkdown(latex: string, block: boolean): string {
  const tex = latex.trim()
  return block ? `$$\n${tex}\n$$` : `$${tex}$`
}

/** The cells of a table's source, row by row: the header first, the delimiter line left out. */
export function parseTable(source: string): string[][] {
  const rows: string[][] = []
  source.split('\n').forEach((text, i) => {
    if (i === 1) return
    let row = text.trim()
    if (row.startsWith('|')) row = row.slice(1)
    if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1)
    const cells: string[] = []
    let cell = ''
    for (let k = 0; k < row.length; k++) {
      const c = row.charAt(k)
      if (c === '\\' && row.charAt(k + 1) === '|') {
        cell += '|'
        k++
      } else if (c === '|') {
        cells.push(cell.trim())
        cell = ''
      } else cell += c
    }
    cells.push(cell.trim())
    rows.push(cells)
  })
  const width = Math.max(1, ...rows.map((r) => r.length))
  return rows.map((r) => Array.from({ length: width }, (_, k) => r[k] ?? ''))
}

/** A table's Markdown from its cells (the first row is the header); a `|` in a cell is escaped. */
export function tableMarkdown(rows: readonly (readonly string[])[]): string {
  const width = Math.max(1, ...rows.map((r) => r.length))
  const line = (r: readonly string[]) =>
    `| ${Array.from({ length: width }, (_, k) => (r[k] ?? '').replace(/\n/g, ' ').replace(/\|/g, '\\|').trim()).join(' | ')} |`
  const [header = [], ...body] = rows
  return [line(header), `| ${Array.from({ length: width }, () => '---').join(' | ')} |`, ...body.map(line)].join('\n')
}
