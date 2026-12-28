import { syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import { parseTable } from './format.ts'
import { planLive } from './livePlan.ts'

/** A stretch of the text as it reads on screen: no Markdown, links as their words, a table's cells apart by tabs. */
export function visibleText(state: EditorState, from: number, to: number, cloze: boolean): string {
  const cuts: { from: number; to: number; insert: string }[] = []
  for (const item of planLive(state, false, { cloze })) {
    if (item.kind === 'line' || item.kind === 'mark' || item.kind === 'math') continue
    let insert = ''
    if (item.kind === 'listMark') insert = `${'  '.repeat(item.depth - 1)}${item.label} `
    else if (item.kind === 'task') insert = item.checked ? '☑ ' : '☐ '
    else if (item.kind === 'table') {
      insert = parseTable(item.source)
        .map((r) => r.join('\t'))
        .join('\n')
    }
    cuts.push({ from: item.from, to: item.to, insert })
  }
  cuts.sort((a, b) => a.from - b.from || b.to - a.to)
  let out = ''
  let at = from
  for (const cut of cuts) {
    if (cut.to <= at || cut.from >= to || (cut.from < at && cut.from >= from)) continue
    out += state.sliceDoc(at, Math.max(at, cut.from))
    if (cut.from >= from) out += cut.insert
    at = Math.min(to, cut.to)
  }
  return out + state.sliceDoc(at, to)
}

/** Whether `pos` is in code, where what is pasted is kept to the letter. */
export function inCode(state: EditorState, pos: number): boolean {
  for (let n = syntaxTree(state).resolveInner(pos, -1); ; ) {
    if (n.name === 'FencedCode' || n.name === 'CodeBlock' || n.name === 'InlineCode') return true
    if (n.parent === null) return false
    n = n.parent
  }
}
