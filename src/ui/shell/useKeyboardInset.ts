import { useEffect } from 'react'
import type { Span } from './keyboardReveal.ts'
import { revealCaret } from './revealCaret.ts'

/** The keyboard has settled once the viewport stops resizing for this long. */
const SETTLE_MS = 120

const EDITABLE = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]'

/** Where the caret is: the selection inside the focused field, else the field itself. */
function caretOf(el: HTMLElement): Span | null {
  const sel = document.getSelection()
  if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
    const rects = sel.getRangeAt(0).getClientRects()
    const r = rects[rects.length - 1] ?? sel.getRangeAt(0).getBoundingClientRect()
    if (r.height > 0) return { top: r.top, bottom: r.bottom }
  }
  const r = el.getBoundingClientRect()
  return r.height > 0 ? { top: r.top, bottom: Math.min(r.bottom, r.top + 3 * 24) } : null
}

/**
 * Publishes on <html> how much of the window's bottom the on-screen keyboard covers as `--kb-inset` (iOS shrinks
 * only the visual viewport), the keyboard's own height as `--kb-height`, how far iOS has moved the visible part of the page down as `--vv-top` (what is pinned to the
 * screen's top follows it, or leaves the screen), and `data-keyboard` while the keyboard is open so the tab bar
 * can step aside. Once the keyboard has settled, the caret is brought into the part of the screen it leaves
 * free: iOS scrolls while the keyboard is still rising, against the full height, and often leaves the caret
 * under it (on iPad above all). Scrolling by hand never brings the caret back.
 */
export function useKeyboardInset(): void {
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const root = document.documentElement
    let settle: ReturnType<typeof setTimeout> | undefined
    let lastKeyboard = 0

    const reveal = () => {
      const el = document.activeElement
      if (!(el instanceof HTMLElement) || !el.matches(EDITABLE) || !root.dataset.keyboard) return
      const caret = caretOf(el)
      if (caret) revealCaret(el, caret)
    }
    const later = () => {
      clearTimeout(settle)
      settle = setTimeout(reveal, SETTLE_MS)
    }
    const hold = () => clearTimeout(settle)

    const update = () => {
      // The keyboard's height does not depend on where iOS moved the visible part, which changes as the page is
      // scrolled: read with it, the keyboard would seem to close and open again under the finger. Zoomed in with
      // two fingers, the visual viewport shrinks too, with no keyboard.
      const hidden = Math.round(window.innerHeight - vv.height * (vv.scale || 1))
      const keyboard = hidden > 2 ? hidden : 0
      const inset = keyboard === 0 ? 0 : Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))
      root.style.setProperty('--kb-inset', `${inset}px`)
      root.style.setProperty('--kb-height', `${keyboard}px`)
      root.style.setProperty('--vv-top', `${Math.max(0, Math.round(vv.offsetTop))}px`)
      if (keyboard > 80) root.dataset.keyboard = 'open'
      else delete root.dataset.keyboard
      // Only when the keyboard rose or grew: a scroll of the page itself must not pull the caret back.
      if (keyboard > lastKeyboard + 40) later()
      lastKeyboard = keyboard
    }
    // Moving to another field while the keyboard stays up: iOS does not always scroll to it.
    const onFocus = () => {
      if (root.dataset.keyboard) later()
    }
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    document.addEventListener('focusin', onFocus)
    // The page is being scrolled by hand: it stays where the finger takes it.
    document.addEventListener('touchmove', hold, { passive: true })
    document.addEventListener('wheel', hold, { passive: true })
    return () => {
      clearTimeout(settle)
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
      document.removeEventListener('focusin', onFocus)
      document.removeEventListener('touchmove', hold)
      document.removeEventListener('wheel', hold)
    }
  }, [])
}
