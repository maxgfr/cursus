import { revealDelta, type Span } from './keyboardReveal.ts'

/** Room kept above the caret (a sticky header) and under it (the keyboard, or a bar at the bottom). */
const TOP_ROOM = 72
const BOTTOM_ROOM = 16

/** What covers the bottom of the screen: the tab bar, and buttons that stick there (`data-bottom-bar`). */
const BOTTOM_BARS = '[data-tabbar], [data-bottom-bar]'

/** The element that scrolls `el` into view: its nearest scrolling ancestor, else the page. */
function scrollerOf(el: Element): Element {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p)
    if ((overflowY === 'auto' || overflowY === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return document.scrollingElement ?? document.documentElement
}

/**
 * The part of the window where a caret can be read: what the keyboard leaves of it, wherever iOS moved the visible
 * part (`offsetTop`), less `top` pixels covered at the top and the bars at the bottom.
 */
function freeSpan(top: number): Span {
  const vv = window.visualViewport
  const from = vv?.offsetTop ?? 0
  const height = vv?.height ?? window.innerHeight
  let bottom = from + height
  for (const bar of document.querySelectorAll(BOTTOM_BARS)) {
    const r = bar.getBoundingClientRect()
    // A bar that is shown, in the lower half (the sidebar of a wide window is no bottom bar).
    if (r.height > 0 && r.top > from + height / 2) bottom = Math.min(bottom, r.top)
  }
  return { top: Math.max(from + TOP_ROOM, top), bottom: bottom - BOTTOM_ROOM }
}

/**
 * Scrolls just enough for `caret` (in window pixels, inside `el`) to be read; not at all when it already is.
 * `top`: where what covers the top of `el` ends (an editor's own toolbar).
 */
export function revealCaret(el: Element, caret: Span, top = 0): void {
  const delta = revealDelta(caret, freeSpan(top))
  if (delta !== 0) scrollerOf(el).scrollBy({ top: delta })
}
