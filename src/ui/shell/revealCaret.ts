import { revealDelta, type Span } from './keyboardReveal.ts'

/** Room kept under the caret, above the keyboard or a bar at the bottom. */
const ROOM = 16

/** Room kept under what covers the top: the line must not touch it. */
const GAP = 4

/** What covers the bottom of the screen: the tab bar, and buttons that stick there (`data-bottom-bar`). */
const BOTTOM_BARS = '[data-tabbar], [data-bottom-bar]'
/** What covers the top of a dialog as its content scrolls: its header. */
const TOP_BAR = '[data-top-bar]'

/** The element that scrolls `el` into view: its nearest scrolling ancestor, else the page. */
function scrollerOf(el: Element): Element {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p)
    if ((overflowY === 'auto' || overflowY === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return document.scrollingElement ?? document.documentElement
}

/**
 * Where the visible part of the page starts, in the coordinates of `getBoundingClientRect`. By the standard those start
 * at the top of the layout viewport, `offsetTop` above it; Safari on iOS counts them from the visible part itself while
 * the keyboard is up. The page's own coordinates say the same on both. Taking `offsetTop` for it, as this did, found
 * the caret off the screen when it was in plain view, and moved the page back and forth at every key.
 */
export function visibleTop(): number {
  const vv = window.visualViewport
  return vv ? vv.pageTop - window.scrollY : 0
}

/**
 * Down to where a sticky bar covers what scrolls under it; undefined while it still sits in its own place, above the
 * text, where it covers nothing.
 */
export function coveredBy(bar: Element): number | undefined {
  const r = bar.getBoundingClientRect()
  return r.top <= visibleTop() + 1 ? r.bottom : undefined
}

/** The part of the window where a caret of `el` can be read: neither the keyboard nor a bar covers it. */
function freeSpan(el: Element, top = Number.NEGATIVE_INFINITY): Span {
  const from = visibleTop()
  const height = window.visualViewport?.height ?? window.innerHeight
  let bottom = from + height
  for (const bar of document.querySelectorAll(BOTTOM_BARS)) {
    const r = bar.getBoundingClientRect()
    // A bar that is shown, in the lower half (the sidebar of a wide window is no bottom bar).
    if (r.height > 0 && r.top > from + height / 2) bottom = Math.min(bottom, r.top)
  }
  const header = el.closest('dialog')?.querySelector(TOP_BAR)?.getBoundingClientRect().bottom ?? from
  return { top: Math.max(from, header, top) + GAP, bottom: bottom - ROOM }
}

/**
 * Scrolls just enough for `caret` (in window pixels, inside `el`) to be read; not at all when it already is.
 * `top`: where what covers the top of `el` ends (an editor's own toolbar).
 */
export function revealCaret(el: Element, caret: Span, top?: number): void {
  const delta = revealDelta(caret, freeSpan(el, top))
  // Under a pixel is a rounding, not a caret out of sight.
  if (Math.abs(delta) >= 1) scrollerOf(el).scrollBy({ top: delta })
}
