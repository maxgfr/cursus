import type { MarkdownConfig } from '@lezer/markdown'
import { matchStrong, strongOpen } from '../../core/content/strong'

const STAR = 42

/** The renderer's bold next to punctuation (`**Definition.**The rest`, see `matchStrong`), as CommonMark's own. */
export const strongSyntax: MarkdownConfig = {
  parseInline: [
    {
      name: 'StrongNextToPunctuation',
      before: 'Emphasis',
      parse(cx, next, pos) {
        if (next !== STAR || cx.char(pos + 1) !== STAR) return -1
        const previous = cx.slice(cx.offset, pos)
        const m = matchStrong(cx.slice(pos, cx.end), previous)
        if (m === null || strongOpen(previous)) return -1
        const end = pos + m.raw.length
        return cx.addElement(
          cx.elt('StrongEmphasis', pos, end, [
            cx.elt('EmphasisMark', pos, pos + 2),
            ...cx.parser.parseInline(m.text, pos + 2),
            cx.elt('EmphasisMark', end - 2, end),
          ]),
        )
      },
    },
  ],
}
