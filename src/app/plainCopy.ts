import { useEffect } from 'react'
import { HTML_TYPE } from '../ui/editor/clipboardTypes.ts'

/** The selected part of the page as HTML, each drawn formula as its `$…$` source. */
function selectedHtml(selection: Selection): string {
  const box = document.createElement('div')
  for (let i = 0; i < selection.rangeCount; i++) box.append(selection.getRangeAt(i).cloneContents())
  for (const formula of box.querySelectorAll('.katex')) {
    const tex = formula.querySelector('annotation')?.textContent
    if (tex) formula.replaceWith(document.createTextNode(`$${tex}$`))
  }
  return box.innerHTML
}

/**
 * What is copied from the page (a card in review, an answer, a source) is its text: pasted elsewhere, it brings no
 * colour, link or font of the app. Pasted in the app, it keeps its bold and its lists. Fields and editors copy as
 * they do.
 */
export function usePlainCopy(): void {
  useEffect(() => {
    const onCopy = (e: ClipboardEvent) => {
      const selection = document.getSelection()
      if (e.defaultPrevented || !e.clipboardData || !selection || selection.isCollapsed) return
      const { target } = e
      if (target instanceof Element && target.closest('input, textarea, [contenteditable="true"]')) return
      const text = selection.toString()
      if (text === '') return
      e.clipboardData.setData('text/plain', text)
      e.clipboardData.setData(HTML_TYPE, selectedHtml(selection))
      e.preventDefault()
    }
    document.addEventListener('copy', onCopy)
    return () => document.removeEventListener('copy', onCopy)
  }, [])
}
