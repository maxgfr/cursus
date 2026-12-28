import type { MarkdownConfig } from '@lezer/markdown'
import { HIGHLIGHT_MARKERS, type Highlight, matchHighlight } from '../../core/content/highlight'

/** The renderer's own reading of a highlight (`matchHighlight`), Markdown inside it included. */
function highlight(kind: Highlight, node: string): NonNullable<MarkdownConfig['parseInline']>[0] {
  const code = HIGHLIGHT_MARKERS[kind].charCodeAt(0)
  return {
    name: node,
    before: 'Emphasis',
    parse(cx, next, pos) {
      if (next !== code) return -1
      const m = matchHighlight(kind, cx.slice(pos, cx.end))
      if (m === null) return -1
      const end = pos + m.raw.length
      return cx.addElement(
        cx.elt(node, pos, end, [
          cx.elt(`${node}Mark`, pos, pos + 2),
          ...cx.parser.parseInline(m.text, pos + 2),
          cx.elt(`${node}Mark`, end - 2, end),
        ]),
      )
    },
  }
}

/** Lezer Markdown nodes for the renderer's highlights: `Highlight` and `Important`, each with its two marks. */
export const highlightSyntax: MarkdownConfig = {
  defineNodes: ['Highlight', 'HighlightMark', 'Important', 'ImportantMark'],
  parseInline: [highlight('highlight', 'Highlight'), highlight('important', 'Important')],
}
