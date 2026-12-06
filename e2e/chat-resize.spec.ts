import { expect, type Page, test } from '@playwright/test'
import { chatPanel, configureAi, restoreChat } from './support/ai'
import { createHarness } from './support/harness.ts'
import { isPhone, seriousViolations, watchErrors } from './support/page.ts'

// The chat opens across the page's room; restored, it is as wide as the student makes it: its left edge is dragged
// (or moved with the keyboard), the page beside it narrows, and the width is kept on this device, as is the last
// choice between expanded and restored. On a phone the chat takes the whole screen. Whatever its size, its close
// button stays on screen.

test.use({ serviceWorkers: 'block' })

const harness = createHarness()
test.beforeAll(async () => {
  test.setTimeout(120_000)
  await harness.build()
})
test.afterAll(() => harness.dispose())

async function openChatOnCourse(page: Page, project: string) {
  await page.goto('./#/courses')
  await page
    .getByRole('main')
    .getByRole('link', { name: /Biology/ })
    .click()
  await expect(page.getByRole('heading', { level: 1, name: 'Biology' })).toBeVisible()
  const panel = chatPanel(page, project)
  // The chat may already be open (it stays so across screens): opened only if it is not.
  const ask = page.getByRole('button', { name: 'Ask about this' }).first()
  await expect(ask).toBeVisible()
  if ((await ask.getAttribute('aria-pressed')) !== 'true') await ask.click()
  await expect(panel).toBeVisible()
  return panel
}

const width = async (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((el) => Math.round(el.getBoundingClientRect().width))

test('dragging the chat’s edge widens it and narrows the page; kept after a reload; keys move it too', async ({
  page,
}, info) => {
  test.skip(isPhone(info.project.name), 'on a phone the chat takes the whole screen')
  const errors = watchErrors(page)
  await harness.seed(page, { courses: [{ title: 'Biology', notes: [{ title: 'Cells', body: 'A cell.' }] }] })
  await configureAi(page, 'https://llm.mock.test/v1')
  const panel = await openChatOnCourse(page, info.project.name)
  // The toolbar appears before the model is ready; wait for the composer's autofocus before resizing.
  await expect(panel.getByRole('textbox', { name: 'Your question' })).toBeFocused()
  await restoreChat(page, info.project.name)
  const edge = page.getByRole('separator', { name: 'Chat width' })
  await expect(edge).toBeVisible()
  // A fresh device at this viewport starts at 24rem, never at a width left by another test.
  const before = await page.evaluate(() => 24 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize))
  await expect(edge).toHaveAttribute('aria-valuenow', String(before))
  await expect.poll(async () => Math.round((await panel.boundingBox())?.width ?? 0)).toBe(before)
  const panelBefore = Math.round((await panel.boundingBox())?.width ?? 0)
  const mainBefore = await width(page, 'main')

  const box = await edge.boundingBox()
  if (!box) throw new Error('no edge')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 - 60, box.y + box.height / 2, { steps: 4 })
  await page.mouse.move(box.x + box.width / 2 - 120, box.y + box.height / 2, { steps: 4 })
  await page.mouse.up()
  // As far as dragged, unless the page would be left too narrow (a tablet): then as wide as it may be.
  const widest = Number(await edge.getAttribute('aria-valuemax'))
  const wider = Math.min(before + 120, widest)
  const gained = wider - before
  await expect.poll(async () => Number(await edge.getAttribute('aria-valuenow'))).toBe(wider)
  const docked = await page.evaluate(() => innerWidth >= 1000)
  await expect
    .poll(async () => Math.round((await panel.boundingBox())?.width ?? 0))
    .toBeGreaterThanOrEqual(panelBefore + gained - 2)
  if (docked) expect(await width(page, 'main')).toBeLessThanOrEqual(mainBefore - gained + 2)

  // Remembered on this device, the width and the column it was left as.
  await page.reload()
  const again = await openChatOnCourse(page, info.project.name)
  await expect(again.getByRole('button', { name: 'Expand chat' })).toBeVisible()
  await expect(page.getByRole('separator', { name: 'Chat width' })).toHaveAttribute('aria-valuenow', String(wider))
  await expect
    .poll(async () => Math.round((await again.boundingBox())?.width ?? 0))
    .toBeGreaterThanOrEqual(panelBefore + gained - 2)

  // The keyboard: → narrows by a step, Home and End go to its narrowest and widest, a double click resets it.
  // After reload, the late autofocus can otherwise take focus back between keyboard actions.
  await expect(again.getByRole('textbox', { name: 'Your question' })).toBeFocused()
  const handle = page.getByRole('separator', { name: 'Chat width' })
  await handle.focus()
  await expect(handle).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(handle).toHaveAttribute('aria-valuenow', String(wider - 16))
  await page.keyboard.press('Home')
  await expect(handle).toHaveAttribute('aria-valuenow', (await handle.getAttribute('aria-valuemin')) ?? '')
  await page.keyboard.press('End')
  await expect(handle).toHaveAttribute('aria-valuenow', (await handle.getAttribute('aria-valuemax')) ?? '')
  await handle.dblclick()
  await expect(handle).toHaveAttribute('aria-valuenow', String(before))
  expect(await seriousViolations(page)).toEqual([])
  expect(errors).toEqual([])
})

test('made as wide as it goes, then expanded, the chat still shows its close button, which closes it', async ({
  page,
}, info) => {
  test.skip(isPhone(info.project.name), 'on a phone the chat takes the whole screen')
  await harness.seed(page, { courses: [{ title: 'Biology', notes: [{ title: 'Cells', body: 'A cell.' }] }] })
  await configureAi(page, 'https://llm.mock.test/v1')
  const panel = await openChatOnCourse(page, info.project.name)
  const close = panel.getByRole('button', { name: 'Close chat' })
  const edge = page.getByRole('separator', { name: 'Chat width' })
  // The question box takes the focus once the chat is ready: only then is the edge focused, or End would go there.
  await expect(panel.getByRole('textbox', { name: 'Your question' })).toBeFocused()
  await restoreChat(page, info.project.name)
  await edge.focus()
  await page.keyboard.press('End')
  await expect(edge).toHaveAttribute('aria-valuenow', (await edge.getAttribute('aria-valuemax')) ?? '')
  await expect(close).toBeInViewport({ ratio: 1 })

  // Expanded across the page's room (from 1000px; below, the chat is already the whole screen).
  const expand = panel.getByRole('button', { name: 'Expand chat' })
  if (await expand.isVisible()) {
    await expand.click()
    await expect(panel.getByRole('button', { name: 'Restore chat width' })).toBeVisible()
  }
  await expect(close).toBeInViewport({ ratio: 1 })
  await close.click()
  await expect(panel).toBeHidden()
  await expect(page.getByRole('button', { name: 'Ask about this' }).first()).toHaveAttribute('aria-pressed', 'false')
})

test('on a phone the chat takes the whole screen, with no edge to drag', async ({ page }, info) => {
  test.skip(!isPhone(info.project.name), 'phones only')
  await harness.seed(page, { courses: [{ title: 'Biology', notes: [{ title: 'Cells', body: 'A cell.' }] }] })
  await configureAi(page, 'https://llm.mock.test/v1')
  const panel = await openChatOnCourse(page, info.project.name)
  const viewport = page.viewportSize()?.width ?? 0
  expect(Math.round((await panel.boundingBox())?.width ?? 0)).toBe(viewport)
  await expect(page.getByRole('separator', { name: 'Chat width' })).toBeHidden()
})

/** The element's box lies whole inside the part of the screen visible (the visual viewport). */
const inVisualViewport = (el: Element) => {
  const r = el.getBoundingClientRect()
  const vv = window.visualViewport
  if (!vv) return false
  return (
    r.width > 0 &&
    r.top >= vv.offsetTop &&
    r.left >= vv.offsetLeft &&
    r.bottom <= vv.offsetTop + vv.height &&
    r.right <= vv.offsetLeft + vv.width
  )
}

test('on a wide screen the chat opens across the page’s room, its close button on screen; it opens again as last left, expanded or restored', async ({
  page,
}, info) => {
  test.skip(isPhone(info.project.name), 'on a phone the chat takes the whole screen')
  const errors = watchErrors(page)
  await harness.seed(page, { courses: [{ title: 'Biology', notes: [{ title: 'Cells', body: 'A cell.' }] }] })
  await configureAi(page, 'https://llm.mock.test/v1')
  const panel = await openChatOnCourse(page, info.project.name)
  const close = panel.getByRole('button', { name: 'Close chat' })
  const heading = page.getByRole('heading', { level: 1, name: 'Biology' })
  // Expanded: the page is set aside, no edge to drag, the close button whole on screen, even while typing.
  await expect(panel.getByRole('button', { name: 'Restore chat width' })).toBeVisible()
  await expect(heading).toBeHidden()
  await expect(page.getByRole('separator', { name: 'Chat width' })).toBeHidden()
  await expect(close).toBeInViewport({ ratio: 1 })
  await panel.getByRole('textbox', { name: 'Your question' }).fill('What is a cell?')
  await expect(close).toBeInViewport({ ratio: 1 })
  expect(await close.evaluate(inVisualViewport)).toBe(true)
  await close.click()
  await expect(panel).toBeHidden()
  await expect(heading).toBeVisible()

  // Opened again: expanded again. Restored, the page comes back beside it, the close button still on screen.
  await page.getByRole('button', { name: 'Ask about this' }).first().click()
  await expect(panel.getByRole('button', { name: 'Restore chat width' })).toBeVisible()
  await expect(heading).toBeHidden()
  await restoreChat(page, info.project.name)
  await expect(heading).toBeVisible()
  await expect(page.getByRole('separator', { name: 'Chat width' })).toBeVisible()
  await expect(close).toBeInViewport({ ratio: 1 })
  await close.click()
  await expect(panel).toBeHidden()

  // Restored last time, it opens as the column again, from the page, with the shortcut or after a reload.
  const opensRestored = async () => {
    await expect(panel.getByRole('button', { name: 'Expand chat' })).toBeVisible()
    await expect(heading).toBeVisible()
    await expect(page.getByRole('separator', { name: 'Chat width' })).toBeVisible()
    await expect(close).toBeInViewport({ ratio: 1 })
  }
  await page.getByRole('button', { name: 'Ask about this' }).first().click()
  await opensRestored()
  await close.click()
  await expect(panel).toBeHidden()
  await page.keyboard.press('ControlOrMeta+j')
  await expect(panel).toBeVisible()
  await opensRestored()
  await close.click()
  await expect(panel).toBeHidden()
  await page.reload()
  await openChatOnCourse(page, info.project.name)
  await opensRestored()

  // Expanded again, it opens expanded again, from the page, with the shortcut or after a reload.
  const opensExpanded = async () => {
    await expect(panel.getByRole('button', { name: 'Restore chat width' })).toBeVisible()
    await expect(heading).toBeHidden()
    await expect(page.getByRole('separator', { name: 'Chat width' })).toBeHidden()
    await expect(close).toBeInViewport({ ratio: 1 })
  }
  await panel.getByRole('button', { name: 'Expand chat' }).click()
  await opensExpanded()
  await close.click()
  await expect(panel).toBeHidden()
  await expect(heading).toBeVisible()
  await page.getByRole('button', { name: 'Ask about this' }).first().click()
  await opensExpanded()
  await close.click()
  await expect(panel).toBeHidden()
  await page.keyboard.press('ControlOrMeta+j')
  await expect(panel).toBeVisible()
  await opensExpanded()
  await close.click()
  await expect(panel).toBeHidden()
  await page.reload()
  await openChatOnCourse(page, info.project.name)
  await opensExpanded()
  await close.click()
  await expect(panel).toBeHidden()
  expect(errors).toEqual([])
})

test('on a phone, the question box focused and typed in, the close button stays on the visible screen and closes the chat', async ({
  page,
}, info) => {
  test.skip(!isPhone(info.project.name), 'phones only')
  const errors = watchErrors(page)
  await harness.seed(page, { courses: [{ title: 'Biology', notes: [{ title: 'Cells', body: 'A cell.' }] }] })
  await configureAi(page, 'https://llm.mock.test/v1')
  const panel = await openChatOnCourse(page, info.project.name)
  const close = panel.getByRole('button', { name: 'Close chat' })
  const box = panel.getByRole('textbox', { name: 'Your question' })
  await expect(box).toBeFocused()
  await box.pressSequentially('What is a cell, and where is it found?')
  await expect(box).toHaveValue('What is a cell, and where is it found?')
  await expect(close).toBeInViewport({ ratio: 1 })
  expect(await close.evaluate(inVisualViewport)).toBe(true)
  await close.click()
  await expect(panel).toBeHidden()
  await expect(page.getByRole('button', { name: 'Ask about this' }).first()).toHaveAttribute('aria-pressed', 'false')
  expect(errors).toEqual([])
})

test('with the keyboard up and the screen’s top moved down, the chat’s close button and composer stay on screen', async ({
  page,
}, info) => {
  await harness.seed(page, { courses: [{ title: 'Biology', notes: [{ title: 'Cells', body: 'A cell.' }] }] })
  await configureAi(page, 'https://llm.mock.test/v1')
  const panel = await openChatOnCourse(page, info.project.name)
  const close = panel.getByRole('button', { name: 'Close chat' })
  const box = panel.getByRole('textbox', { name: 'Your question' })
  await expect(box).toBeFocused()
  await box.fill('What is a cell?')

  // As iOS reports it (useKeyboardInset): a 300 px keyboard, and the visible part of the screen moved 120 px down.
  const KEYBOARD = 300
  const TOP = 120
  await page.evaluate(
    ([inset, top]) => {
      document.documentElement.style.setProperty('--kb-inset', `${inset}px`)
      document.documentElement.style.setProperty('--vv-top', `${top}px`)
      document.documentElement.dataset.keyboard = 'open'
    },
    [KEYBOARD, TOP],
  )
  const viewport = page.viewportSize()
  if (!viewport) throw new Error('no viewport')
  const visible = { top: TOP, bottom: viewport.height - KEYBOARD }
  await expect.poll(async () => Math.round((await close.boundingBox())?.y ?? -1)).toBeGreaterThanOrEqual(visible.top)
  const x = await close.boundingBox()
  const composer = await box.boundingBox()
  if (!x || !composer) throw new Error('not laid out')
  expect(x.y + x.height).toBeLessThanOrEqual(visible.bottom)
  expect(composer.y).toBeGreaterThanOrEqual(visible.top)
  expect(composer.y + composer.height).toBeLessThanOrEqual(visible.bottom + 1)
  await close.click()
  await expect(panel).toBeHidden()
})
