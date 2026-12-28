import TurndownService from 'turndown'
import { emphasisEdges } from './strong'

// What a student copies next to the app (a web page, Word, Google Docs, a PDF) as the Markdown of a card: its words
// and their emphasis, lists and tables, without its links, colours, pictures or page layout.

/** Where bold, italic… start and end while the page is read: runs are merged before their markers are written. */
const RUNS = [
  { open: '\uE000', close: '\uE001', marker: '**' },
  { open: '\uE002', close: '\uE003', marker: '*' },
  { open: '\uE004', close: '\uE005', marker: '~~' },
  { open: '\uE006', close: '\uE007', marker: '==' },
  { open: '\uE008', close: '\uE009', marker: '!!' },
] as const
const [BOLD, ITALIC, STRIKE, HIGHLIGHT, IMPORTANT] = RUNS
type Run = (typeof RUNS)[number]
const CELL = '\uE010'
const ROW = '\uE011'
const PRIVATE = /[\uE000-\uE011]/g

const styleOf = (node: HTMLElement) => (node.getAttribute('style') ?? '').toLowerCase()
const styled = (node: HTMLElement, property: string) =>
  new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(styleOf(node))?.[1]?.trim() ?? null

/** The emphasis an element gives its text, by its tag or its style. Google Docs wraps all it copies in a plain `<b>`. */
function runsOf(node: HTMLElement): Run[] {
  const runs: Run[] = []
  const tag = node.nodeName
  const weight = styled(node, 'font-weight')
  const bold = weight === null ? tag === 'B' || tag === 'STRONG' : /^(?:bold|bolder|[6-9]00)\b/.test(weight)
  if (bold) runs.push(BOLD)
  const slant = styled(node, 'font-style')
  if (slant === null ? tag === 'I' || tag === 'EM' : /^(?:italic|oblique)/.test(slant)) runs.push(ITALIC)
  if (tag === 'S' || tag === 'DEL' || tag === 'STRIKE' || /line-through/.test(styleOf(node))) runs.push(STRIKE)
  if (tag === 'MARK' && !node.classList.contains('cloze')) {
    runs.push(node.classList.contains('important') ? IMPORTANT : HIGHLIGHT)
  }
  return runs
}

const wrap = (content: string, runs: readonly Run[]) =>
  content.trim() === '' ? content : runs.reduce((text, r) => `${r.open}${text}${r.close}`, content)

const WORD_ITEM = /^\s*(?:([·•o§▪–\uF0B7\uF0A7-])|(\d+|[a-z])[.)])[\s\u00A0]+/

const INLINE = ['B', 'STRONG', 'I', 'EM', 'S', 'DEL', 'STRIKE', 'MARK', 'SPAN', 'FONT', 'U'] as const

const RAISED: Readonly<Record<string, string>> = Object.fromEntries(
  [...'0123456789+-=()ni'].map((c, i) => [c, [...'⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ'][i] ?? c]),
)
const LOWERED: Readonly<Record<string, string>> = Object.fromEntries(
  [...'0123456789+-=()'].map((c, i) => [c, [...'₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎'][i] ?? c]),
)

/** An exponent or an index in its own characters (m², H₂O), when they all exist; as its text otherwise. */
function shifted(content: string, characters: Readonly<Record<string, string>>): string {
  const text = [...content.replace(/−/g, '-')]
  return text.every((c) => characters[c] !== undefined) ? text.map((c) => characters[c]).join('') : content
}

function service(): TurndownService {
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' })
  // Word and web pages carry their style sheets along: never text.
  td.remove(['style', 'script', 'title', 'noscript', 'button'])
  td.addRule('runs', {
    filter: (node) => (INLINE as readonly string[]).includes(node.nodeName),
    replacement: (content, node) => wrap(content, runsOf(node)),
  })
  td.addRule('exponent', { filter: 'sup', replacement: (content) => shifted(content, RAISED) })
  td.addRule('index', { filter: 'sub', replacement: (content) => shifted(content, LOWERED) })
  td.addRule('link', { filter: 'a', replacement: (content) => content })
  td.addRule('picture', {
    filter: 'img',
    // The app's own photos stay; a picture of a page is an address, which reads as Markdown and breaks offline.
    replacement: (_content, node) => {
      const src = node.getAttribute('src') ?? ''
      const alt = (node.getAttribute('alt') ?? '').replace(/[[\]\n]/g, ' ')
      return src.startsWith('cursus-blob:') ? `![${alt}](${src})` : ''
    },
  })
  td.addRule('item', {
    filter: 'li',
    replacement: (content, node) => {
      const parent = node.parentNode as HTMLElement | null
      const items = [...(parent?.childNodes ?? [])].filter((n) => n.nodeName === 'LI')
      const first = Number.parseInt(parent?.getAttribute?.('start') ?? '1', 10) || 1
      const marker = parent?.nodeName === 'OL' ? `${first + items.indexOf(node)}. ` : '- '
      const text = content.trim().replace(/\n{2,}(?=\s*(?:-|\d+\.) )/g, '\n')
      return `${marker}${text.replace(/\n(?=[^\n])/g, `\n${' '.repeat(marker.length)}`)}\n`
    },
  })
  td.addRule('wordItem', {
    filter: (node) =>
      node.nodeName === 'P' && (/MsoListParagraph/.test(node.className) || /mso-list:\s*l\d/.test(styleOf(node))),
    replacement: (content) => {
      const m = WORD_ITEM.exec(content.replace(PRIVATE, ''))
      const text = m ? content.replace(WORD_ITEM, '') : content.trim()
      const number = m?.[2] !== undefined && /\d/.test(m[2]) ? `${m[2]}. ` : '- '
      return `\n${number}${text.trim()}\n`
    },
  })
  td.addRule('cell', {
    filter: ['td', 'th'],
    // A cell is one line: its list's items follow one another.
    replacement: (content) =>
      `${content
        .trim()
        .replace(/^- /, '')
        .replace(/\s*\n\s*- /g, ' • ')
        .replace(/\s*\n\s*/g, ' ')}${CELL}`,
  })
  td.addRule('row', { filter: 'tr', replacement: (content) => `${content.trim()}${ROW}` })
  td.addRule('table', {
    filter: 'table',
    replacement: (content) => {
      const rows = content
        .split(ROW)
        .filter((r) => r.includes(CELL))
        .map((r) =>
          r
            .split(CELL)
            .slice(0, -1)
            .map((c) => c.trim()),
        )
      const width = Math.max(0, ...rows.map((r) => r.length))
      // One column, or one row: a layout, not a table.
      if (width < 2 || rows.length < 2) return `\n\n${rows.map((r) => r.join(' ')).join('\n\n')}\n\n`
      const line = (r: readonly string[]) =>
        `| ${Array.from({ length: width }, (_, i) => (r[i] ?? '').replace(/(?<!\\)\|/g, '\\|')).join(' | ')} |`
      const [head = [], ...body] = rows
      return `\n\n${[line(head), `| ${Array(width).fill('---').join(' | ')} |`, ...body.map(line)].join('\n')}\n\n`
    },
  })
  return td
}

/** Writes the runs of one kind as their marker: nested and touching ones merged, one pair per block, spaces outside. */
function writeRun(text: string, { open, close, marker }: Run): string {
  let depth = 0
  let flat = ''
  for (const c of text) {
    if (c === open) {
      if (depth++ === 0) flat += c
    } else if (c === close) {
      if (--depth === 0) flat += c
    } else flat += c
  }
  const merged = flat.replace(new RegExp(`${close}([ \\t\\u00A0]*)${open}`, 'g'), '$1')
  return merged.replace(new RegExp(`${open}([^${close}]*)${close}`, 'g'), (whole, inside: string, at: number) =>
    inside
      .split(/(\n[ \t]*\n\s*)/)
      .map((part, i, parts) => {
        const body = part.trim()
        if (i % 2 === 1 || body.replace(PRIVATE, '') === '') return part
        const lead = part.slice(0, part.length - part.trimStart().length)
        const trail = part.slice(part.trimEnd().length)
        const previous = i === 0 && lead === '' ? (merged.slice(0, at).replace(PRIVATE, '').at(-1) ?? '') : ' '
        const rest = merged.slice(at + whole.length).replace(PRIVATE, '')
        const next = i === parts.length - 1 && trail === '' ? (rest[0] ?? '') : ' '
        const [from, to] = marker === '*' || marker === '~~' ? emphasisEdges(body, previous, next) : [0, body.length]
        // A heading, an item or a table row keeps its own marker first.
        const prefix = /^(?:#{1,6} |- |\d+\. |> )/.exec(body)?.[0].length ?? 0
        const start = Math.max(from, prefix)
        return `${lead}${body.slice(0, start)}${marker}${body.slice(start, to)}${marker}${body.slice(to)}${trail}`
      })
      .join(''),
  )
}

let reading: TurndownService | null = null
let literal: TurndownService | null = null

/** Bold written as Markdown in the words themselves (a page that shows its source, an AI's answer as text). */
const WRITTEN = /\*\*(?=\S)[^*\n]*[^*\s]\*\*/

/** Copied HTML as Markdown, see above. Words that are Markdown already are taken as such, not escaped. */
export function pastedHtml(html: string): string {
  const body = html.replace(/<!\[(?:if|endif)[^>]*>/gi, '')
  const words = body.replace(/<(pre|code)\b[\s\S]*?<\/\1>/gi, '').replace(/<[^>]*>/g, '')
  if (literal === null || reading === null) {
    reading = service()
    literal = service()
    literal.escape = (s) => s
  }
  const read = (WRITTEN.test(words) ? literal : reading).turndown(body)
  return (
    RUNS.reduce(writeRun, read)
      .replace(PRIVATE, '')
      // An address is not Markdown: escaped, it would lead elsewhere.
      .replace(/https?:\/\/\S+/g, (url) => url.replace(/\\(?=[_*~[\]`])/g, ''))
      .replace(/[ \t]+$/gm, (spaces) => (spaces === '  ' ? spaces : ''))
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  )
}

const LIGATURES: Readonly<Record<string, string>> = { ﬀ: 'ff', ﬁ: 'fi', ﬂ: 'fl', ﬃ: 'ffi', ﬄ: 'ffl', ﬅ: 'st', ﬆ: 'st' }
const BULLET = /^([ \t]*)[•◦▪●○■▸‣⁃∙·\uF0B7\uF0A7][ \t\u00A0]*/
/** A line that starts something of its own: an item, a heading, a quote, a table row, code. */
const STARTS = /^(?:\s*(?:[-*+]|\d+[.)]|[a-z]\))\s|#{1,6}\s|>|\||```|\t| {4})/
const CODE = /[{};]\s*$|^\s*(?:\/\/|<\/?\w|```)/
/** Compound words keep their hyphen where a line broke on it (« peut-être », « celui-ci », « well-known »). */
const COMPOUND_START =
  /(?:^|[^\p{L}])(?:peut|celui|celle|ceux|celles|moi|toi|lui|elle|nous|vous|eux|non|sous|demi|semi|avant|après|arrière|vis|grand|c'est|est|self|well|non|ex|quasi|pseudo)-$/iu
const COMPOUND_END = /^(?:être|même|mêmes|ci|là|il|elle|on|ils|elles|je|tu|nous|vous|t|ce|dire)(?!\p{L})/iu
/** Shorter than this, no line was cut by the width of a page. */
const MIN_WIDTH = 38

/** One paragraph's lines, joined where the page's width cut them; as they are when that is not clear. */
function joinLines(lines: readonly string[]): string[] {
  if (lines.length < 2 || lines.some((l) => CODE.test(l))) return [...lines]
  const width = Math.max(...lines.map((l) => l.length))
  if (width < MIN_WIDTH) return [...lines]
  const goesOn = (l: string) => /^\s*[\p{Ll}\p{N}(«“"]/u.test(l) && !STARTS.test(l)
  // Verses and lists of short sentences start every line with a capital: prose has lines that carry on.
  const prose = lines.some((l, i) => i > 0 && goesOn(l) && !/[.!?:]\s*$/.test(lines[i - 1] ?? ''))
  if (!prose) return [...lines]
  const out: string[] = []
  let last = ''
  for (const line of lines) {
    const current = out.at(-1)
    const cut = !STARTS.test(line) && (goesOn(line) ? last.length >= width * 0.6 : last.length >= width * 0.85)
    if (current === undefined || !cut) out.push(line)
    else {
      const next = line.trimStart()
      const hyphen = /\p{L}[-\u2010]$/u.test(current) && /^\p{Ll}/u.test(next)
      const kept = hyphen && (COMPOUND_START.test(current) || COMPOUND_END.test(next))
      out[out.length - 1] = hyphen ? `${kept ? current : current.slice(0, -1)}${next}` : `${current.trimEnd()} ${next}`
    }
    last = line
  }
  return out
}

/**
 * Copied plain text (a PDF, mostly) as it was meant to be read: lines the page cut joined again, words cut by a
 * hyphen whole, bullets as list items. In doubt (verses, code, short lines) a line stays a line.
 */
export function pastedText(text: string): string {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u00AD\u200B\uFEFF]/g, '')
    .replace(/[ﬀ-ﬆ]/g, (c) => LIGATURES[c] ?? c)
    .split('\n')
  if (lines.length === 1) return (lines[0] ?? '').replace(BULLET, '$1- ')
  const code = lines.some((l) => l.startsWith('```'))
  if (code) return lines.join('\n')
  const items: string[] = []
  for (const line of lines) {
    const alone = items.at(-1)
    // A PDF often gives the bullet a line of its own.
    if (alone !== undefined && /^\s*- $/.test(alone) && line.trim() !== '')
      items[items.length - 1] = alone + line.trim()
    else items.push(line.replace(BULLET, '$1- '))
  }
  const out: string[] = []
  let block: string[] = []
  for (const line of [...items, '']) {
    if (line.trim() !== '') block.push(line)
    else {
      out.push(...joinLines(block), line)
      block = []
    }
  }
  return out.slice(0, -1).join('\n')
}

/** A heading, an item, a quote, a table or code: read as such only at the start of a line. */
const BLOCK_START = /^(?:#{1,6} |[-*+] |\d+[.)] |> |\||```)/
const TABLE_ROW = /^\|.*\|$/

/**
 * What is pasted between `before` and `after` (the rest of its line), on lines of its own where it needs them: a list
 * pasted after a word is still a list, and what is typed after a table does not go into it.
 */
export function setApart(text: string, before: string, after: string): string {
  const first = text.split('\n', 1)[0] ?? ''
  const last = text.slice(text.lastIndexOf('\n') + 1)
  const several = text.includes('\n') || TABLE_ROW.test(first)
  const lead = several && BLOCK_START.test(first) && before.trim() !== '' ? '\n\n' : ''
  const closed = several && (TABLE_ROW.test(last) || last.startsWith('```'))
  return `${lead}${text}${closed ? '\n\n' : several && lead !== '' && after.trim() !== '' ? '\n\n' : ''}`
}
