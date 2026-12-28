import { expect, type Page, test } from '@playwright/test'
import { createHarness } from './support/harness.ts'

// Writing a card with the on-screen keyboard up, simulated as iOS does it: the visual viewport shrinks, and may sit
// lower than the layout one (`offsetTop`), which changes while the page is scrolled. The page only moves when the
// caret would be out of sight.
test.use({ serviceWorkers: 'block' })

const harness = createHarness()
test.beforeAll(async () => {
  test.setTimeout(120_000)
  await harness.build()
})
test.afterAll(() => harness.dispose())

const LONG = Array.from({ length: 25 }, (_, i) => `Line ${i + 1} about the cell and what it is made of.`).join('\n\n')

interface Viewport {
  keyboard?: number
  offsetTop?: number
  scale?: number
  /** Safari on iOS with the keyboard up: what the page measures counts from the visible part, not from `offsetTop`. */
  fromVisible?: boolean
}

/** A visual viewport the test drives. */
async function fakeViewport(page: Page) {
  await page.addInitScript(() => {
    const target = new EventTarget()
    const now = { keyboard: 0, offsetTop: 0, scale: 1, fromVisible: false }
    const vv = Object.defineProperties(target, {
      height: { get: () => (window.innerHeight - now.keyboard) / now.scale },
      width: { get: () => window.innerWidth / now.scale },
      offsetTop: { get: () => now.offsetTop },
      offsetLeft: { value: 0 },
      pageTop: { get: () => window.scrollY + (now.fromVisible ? 0 : now.offsetTop) },
      pageLeft: { get: () => window.scrollX },
      scale: { get: () => now.scale },
    })
    Object.defineProperty(window, 'visualViewport', { get: () => vv, configurable: true })
    Object.defineProperty(window, '__viewport', {
      value: (next: object, event: string) => {
        Object.assign(now, next)
        target.dispatchEvent(new Event(event))
      },
    })
  })
}

const viewport = (page: Page, next: Viewport, event: 'resize' | 'scroll') =>
  page.evaluate(([n, e]) => (window as unknown as { __viewport: (n: object, e: string) => void }).__viewport(n, e), [
    next,
    event,
  ] as const)

async function openCard(page: Page) {
  await fakeViewport(page)
  await harness.seed(page, { courses: [{ title: 'Biology', cards: [{ front: 'What is a cell?', back: LONG }] }] })
  await page.goto('./#/courses')
  await page
    .getByRole('main')
    .getByRole('link', { name: /Biology/ })
    .click()
  await page.getByRole('radio', { name: 'Cards' }).check({ force: true })
  await page.getByRole('main').getByRole('list').getByRole('link').first().click()
  const back = page.getByRole('textbox', { name: 'Back' })
  await expect(back).toContainText('Line 1 ')
  return back
}

const scrollY = (page: Page) => page.evaluate(() => Math.round(window.scrollY))
const caretTop = (page: Page) =>
  page.evaluate(() => {
    const sel = document.getSelection()
    return sel && sel.rangeCount > 0 ? (sel.getRangeAt(0).getClientRects()[0]?.top ?? -1) : -1
  })
/** Puts the caret at the end of a line of the back, `at` pixels from the top of the window. */
async function caretAt(page: Page, line: string, at: number) {
  const target = page.getByRole('textbox', { name: 'Back' }).getByText(line)
  await target.click()
  await page.keyboard.press('End')
  // Past the settling of the keyboard and of the focus.
  await page.waitForTimeout(250)
  await page.evaluate((to) => {
    const rect = document.getSelection()?.getRangeAt(0).getClientRects()[0]
    window.scrollBy(0, (rect?.top ?? 0) - to)
  }, at)
  await expect.poll(async () => Math.abs((await caretTop(page)) - at)).toBeLessThan(3)
}

test('typing where the caret is in sight never scrolls the page, however low iOS moved what it shows', async ({
  page,
}) => {
  await openCard(page)
  const height = page.viewportSize()?.height ?? 800
  const keyboard = Math.round(height * 0.4)
  await viewport(page, { keyboard }, 'resize')
  // The visible part moved down over the page: the caret, low in the window, is well above the keyboard.
  await viewport(page, { offsetTop: keyboard }, 'scroll')
  await caretAt(page, 'Line 12 ', Math.round(height * 0.72))
  const before = await scrollY(page)
  await page.keyboard.type(' more')
  await page.waitForTimeout(250)
  expect(await scrollY(page)).toBe(before)
})

// As measured on an iPhone: `offsetTop` says how far down the visible part is, and the page's own measures already
// count from there. Adding one to the other moved the page back and forth at every key.
test('on an iPhone, no key moves the page while the caret is in sight', async ({ page }) => {
  await openCard(page)
  const height = page.viewportSize()?.height ?? 800
  const keyboard = Math.round(height * 0.4)
  await viewport(page, { keyboard, fromVisible: true }, 'resize')
  await viewport(page, { offsetTop: keyboard }, 'scroll')
  await caretAt(page, 'Line 12 ', Math.round(height * 0.3))
  const before = await scrollY(page)
  // Every place the page goes to, even for a moment. The event of the scroll above may still arrive: it says no other.
  const moves = await page.evaluateHandle((start) => {
    const seen: number[] = []
    window.addEventListener('scroll', () => {
      const now = Math.round(window.scrollY)
      if (now !== start || seen.length > 0) seen.push(now)
    })
    return seen
  }, before)
  for (const key of ' bonjour') {
    await page.keyboard.type(key)
    await page.waitForTimeout(60)
  }
  await page.waitForTimeout(250)
  expect(await moves.jsonValue()).toEqual([])
  expect(await scrollY(page)).toBe(before)
  // The browser leaves room for the keyboard by itself: asking for it again counts it twice.
  const room = await page.evaluate(() => getComputedStyle(document.documentElement).scrollPaddingBottom)
  expect(Number.parseFloat(room) || 0).toBeLessThan(keyboard / 2)
})

test('with the keyboard up, the Save buttons take one row', async ({ page }, info) => {
  test.skip(info.project.use.hasTouch !== true, 'the buttons are in the header without a touch screen')
  await fakeViewport(page)
  await harness.seed(page, { courses: [{ title: 'Biology', cards: [{ front: 'What is a cell?', back: 'A unit' }] }] })
  await page.goto('./#/courses')
  await page
    .getByRole('main')
    .getByRole('link', { name: /Biology/ })
    .click()
  await page.getByRole('radio', { name: 'Cards' }).check({ force: true })
  await page.getByRole('button', { name: 'New card', exact: true }).first().click()
  await expect(page.getByRole('textbox', { name: 'Front' })).toBeFocused()
  await viewport(page, { keyboard: Math.round((page.viewportSize()?.height ?? 800) * 0.4) }, 'resize')
  const save = page.getByRole('button', { name: 'Save', exact: true })
  const next = page.getByRole('button', { name: 'Save and add another', exact: true })
  await expect
    .poll(async () => {
      const [a, b] = await Promise.all([save.boundingBox(), next.boundingBox()])
      return a !== null && b !== null && Math.abs(a.y - b.y) < 1 && Math.min(a.height, b.height) >= 44
    })
    .toBe(true)
  // Nothing runs out of the screen.
  const width = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(width).toBeLessThanOrEqual(0)
})

test('scrolling with the caret in the text goes where the finger goes: the caret never pulls the page back', async ({
  page,
}) => {
  const back = await openCard(page)
  const height = page.viewportSize()?.height ?? 800
  const keyboard = Math.round(height * 0.4)
  await viewport(page, { keyboard }, 'resize')
  await caretAt(page, 'Line 12 ', Math.round(height * 0.3))
  await viewport(page, { offsetTop: keyboard }, 'scroll')
  // The keyboard is still up: what makes room for it stays.
  await expect(page.locator('html')).toHaveAttribute('data-keyboard', 'open')
  await page.evaluate(() => window.scrollBy(0, 400))
  await viewport(page, { offsetTop: 0 }, 'scroll')
  const before = await scrollY(page)
  await page.waitForTimeout(400)
  expect(await scrollY(page)).toBe(before)
  await expect(page.locator('html')).toHaveAttribute('data-keyboard', 'open')
  await expect(back).toBeFocused()
  // Typing again brings the caret back in sight, below the editor's own toolbar.
  await page.keyboard.type('!')
  await expect
    .poll(() =>
      page.evaluate(() => {
        const caret = document.getSelection()?.getRangeAt(0).getClientRects()[0]
        const bar = document.querySelector('[aria-labelledby="card-back"] [class*="toolbar"]')?.getBoundingClientRect()
        return caret !== undefined && bar !== undefined && caret.top >= bar.bottom
      }),
    )
    .toBe(true)
})

test('a page zoomed in with two fingers is not a keyboard', async ({ page }) => {
  await openCard(page)
  await viewport(page, { scale: 2 }, 'resize')
  await expect(page.locator('html')).not.toHaveAttribute('data-keyboard')
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--kb-inset'))).toBe('0px')
})

test('on a touch screen, a face comes up when it is entered, not again when its toolbar is used', async ({
  page,
}, info) => {
  test.skip(info.project.use.hasTouch !== true, 'only a touch screen has a keyboard to make room for')
  const back = await openCard(page)
  await back.getByText('Line 1 ').first().click()
  await page.waitForTimeout(250)
  await page.evaluate(() => {
    const side = document.querySelector('[aria-labelledby="card-back"]')
    if (side) window.scrollBy(0, side.getBoundingClientRect().top - window.innerHeight * 0.6)
  })
  const before = await scrollY(page)
  await page.getByRole('region', { name: 'Back' }).getByRole('button', { name: 'Bold', exact: true }).click()
  await page.waitForTimeout(250)
  expect(await scrollY(page)).toBe(before)
})

test('on a device too busy to draw, a scroll made just after typing is not taken back', async ({ page }) => {
  // The frames wait while `__busy` is set, as on a device that stops drawing for a moment.
  await page.addInitScript(() => {
    const w = window as unknown as { __busy: boolean }
    const draw = window.requestAnimationFrame.bind(window)
    window.requestAnimationFrame = (run) => draw((at) => (w.__busy ? void window.requestAnimationFrame(run) : run(at)))
  })
  await openCard(page)
  const height = page.viewportSize()?.height ?? 800
  await caretAt(page, 'Line 12 ', Math.round(height * 0.3))
  const busy = (on: boolean) =>
    page.evaluate((v) => {
      ;(window as unknown as { __busy: boolean }).__busy = v
    }, on)
  await busy(true)
  await page.keyboard.type('!')
  await page.evaluate(() => window.scrollBy(0, 400))
  const before = await scrollY(page)
  await busy(false)
  await page.waitForTimeout(400)
  expect(await scrollY(page)).toBe(before)
})
