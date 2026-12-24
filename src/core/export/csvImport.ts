import type { Id } from '../contracts/workspace'
import type { ModelWorkspace } from '../model/workspace'

/**
 * Parses delimited text (RFC 4180 quoting). The separator is the Anki `#separator:` header
 * when present, else tab, semicolon or comma, whichever the first data line holds (the comma before the semicolon
 * when only the comma splits every line).
 * Anki header lines (`#key:value`) are skipped.
 */
export function parseDelimited(text: string): string[][] {
  const lines = text.replace(/^\uFEFF/, '')
  let sep: string | undefined
  let body = ''
  for (const line of lines.split(/(?<=\n)/)) {
    const m = /^#([\w ]+):(.*?)\r?\n?$/.exec(line)
    if (m && body === '') {
      if (m[1] === 'separator') sep = ANKI_SEPARATORS[m[2]?.toLowerCase() ?? ''] ?? m[2]
      continue
    }
    body += line
  }
  return split(body, sep ?? detect(body))
}

function split(body: string, sep: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') {
        field += '"'
        i++
      } else if (ch === '"') quoted = false
      else field += ch
    } else if (ch === '"' && field === '') quoted = true
    else if (ch === sep) {
      row.push(field)
      field = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && body[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else field += ch
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ''))
}

const ANKI_SEPARATORS: Record<string, string> = { tab: '\t', comma: ',', semicolon: ';', pipe: '|', space: ' ' }

function detect(body: string): string {
  const first = body.split('\n', 1)[0] ?? ''
  if (first.includes('\t')) return '\t'
  if (!first.includes(';')) return first.includes(',') ? ',' : '\t'
  // Both may stand in the first line, one of them inside a text: the comma only when it alone splits every line.
  const everyLine = (sep: string): boolean => split(body, sep).every((r) => r.length > 1)
  return first.includes(',') && !everyLine(';') && everyLine(',') ? ',' : ';'
}

/** The chosen subset is gone or belongs to another course. */
export class CsvTargetError extends Error {
  constructor(
    readonly courseId: Id,
    readonly sectionId: Id,
  ) {
    super(`subset ${sectionId} is not a live subset of course ${courseId}`)
    this.name = 'CsvTargetError'
  }
}

/**
 * Imports Anki "Notes in plain text" or Quizlet exports as basic cards of `courseId`, filed in the subset
 * `sectionId` when given (else at the course root): column 1 = front, 2 = back, 3 = space-separated tags.
 * A `front,back` header row is skipped.
 */
export function importCards(
  w: ModelWorkspace,
  courseId: Id,
  text: string,
  sectionId?: Id,
): { created: number; skipped: number } {
  if (sectionId !== undefined) {
    const tree = w.sections.tree()
    const target = tree.get(sectionId)
    if (!target || target.courseId !== courseId || tree.hidden(sectionId)) throw new CsvTargetError(courseId, sectionId)
  }
  const rows = parseDelimited(text)
  const head = rows[0]
  if (head && head[0]?.trim().toLowerCase() === 'front' && head[1]?.trim().toLowerCase() === 'back') rows.shift()
  let created = 0
  let skipped = 0
  w.batch(() => {
    for (const r of rows) {
      const front = (r[0] ?? '').trim()
      const back = (r[1] ?? '').trim()
      if (!front || !back) {
        skipped++
        continue
      }
      const tags = (r[2] ?? '').split(/\s+/).filter((t) => t.length > 0)
      const id = w.cards.create({
        courseId,
        ...(sectionId === undefined ? {} : { sectionId }),
        kind: 'basic',
        tags: tags.length ? tags : undefined,
        origin: 'manual',
      })
      w.text({ id, field: 'front' }).insert(0, front)
      w.text({ id, field: 'back' }).insert(0, back)
      created++
    }
  })
  return { created, skipped }
}
