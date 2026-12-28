/**
 * Makes a text area exactly as tall as its text (up to its `max-height`). Its scroll height only shrinks once its own
 * height is let go, and for that moment what holds it would be shorter: a page or a list scrolled near its end is then
 * pushed back by the browser, at every key. The holder keeps its height while the text is measured.
 */
export function fitHeight(el: HTMLTextAreaElement): void {
  const holder = el.parentElement
  const before = holder?.style.minHeight ?? ''
  if (holder) holder.style.minHeight = `${holder.offsetHeight}px`
  el.style.height = 'auto'
  // The box is `border-box`: the text's height plus the borders.
  el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`
  if (holder) holder.style.minHeight = before
}
