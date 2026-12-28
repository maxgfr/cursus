import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, type Locator, type Page, test } from '@playwright/test'
import { showMarkdown, sourceText } from './support/editor.ts'
import { createCourse, watchErrors } from './support/page.ts'

// Cards written next to a course: what is copied there arrives readable, what is copied here leaves as plain text.
test.use({ serviceWorkers: 'block' })

async function newCard(page: Page): Promise<Locator> {
  await page.goto('./#/')
  await createCourse(page, 'Biology')
  await page.getByRole('radio', { name: 'Cards' }).check()
  await page.getByRole('main').getByRole('button', { name: 'New card' }).first().click()
  const front = page.getByRole('textbox', { name: 'Front' })
  await expect(front).toBeFocused()
  return front
}

const paste = (editor: Locator, data: Record<string, string>) =>
  editor.evaluate((el, kinds) => {
    const clipboardData = new DataTransfer()
    for (const [kind, value] of Object.entries(kinds)) clipboardData.setData(kind, value)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, data)

/** What a copy (or a cut) started on `target` puts in the clipboard. */
const copy = (target: Locator, type: 'copy' | 'cut' = 'copy') =>
  target.evaluate((el, kind) => {
    const clipboardData = new DataTransfer()
    el.dispatchEvent(new ClipboardEvent(kind, { clipboardData, bubbles: true, cancelable: true }))
    return Object.fromEntries([...clipboardData.types].map((t) => [t, clipboardData.getData(t)]))
  }, type)

test('a bold term with its full stop, copied from Google Docs, is bold in the editor and in review', async ({
  page,
}) => {
  const errors = watchErrors(page)
  const front = await newCard(page)
  await paste(front, {
    'text/html':
      '<b style="font-weight:normal;" id="docs-internal-guid-1"><p><span style="font-weight:700">Cellule.</span><span>Unité du </span><a href="https://e.com"><span style="color:#1155cc">vivant</span></a></p></b>',
    'text/plain': 'Cellule.Unité du vivant',
  })
  await expect(front.locator('.cm-md-strong')).toHaveText('Cellule.')
  await expect(front).toHaveText('Cellule.Unité du vivant')
  await expect(front.locator('.cm-md-link')).toHaveCount(0)
  await page.getByRole('textbox', { name: 'Back' }).click()
  await page.keyboard.type('Oui')
  await page.keyboard.press('ControlOrMeta+s')
  await expect(page.getByText('Card added.')).toBeVisible()
  await page.goto('./#/review')
  const shown = page.locator('strong', { hasText: 'Cellule.' })
  await expect(shown).toBeVisible()
  await expect(page.getByRole('main')).not.toContainText('**')
  // Copied from the card in review: its words for other apps, no colour nor font.
  await shown.evaluate((el) => document.getSelection()?.selectAllChildren(el))
  const data = await copy(shown)
  expect(data['text/plain']).toBe('Cellule.')
  expect(data['text/html']).toBeUndefined()
  expect(errors).toEqual([])
})

test('text of a PDF: its cut lines are joined; one undo gives them back, a second one takes the paste away', async ({
  page,
}) => {
  const front = await newCard(page)
  const pdf = 'La mitochondrie est un organite présent dans la plu-\npart des cellules eucaryotes.'
  await paste(front, { 'text/plain': pdf })
  await expect(front).toHaveText('La mitochondrie est un organite présent dans la plupart des cellules eucaryotes.')
  await page.keyboard.type(' Oui')
  const undo = page.getByRole('region', { name: 'Front' }).getByRole('button', { name: 'Undo' })
  await undo.click()
  await undo.click()
  expect(await sourceText(page, front)).toBe(pdf)
  await undo.click()
  await expect(front).toHaveText('')
})

test('with nothing selected, the line of the caret is copied and cut as it reads', async ({ page }) => {
  const front = await newCard(page)
  await page.keyboard.type('Un **mot** ici')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Une **suite**')
  expect((await copy(front))['text/plain']).toBe('Une suite')
  await page.keyboard.press('ArrowUp')
  expect((await copy(front, 'cut'))['text/plain']).toBe('Un mot ici')
  await expect(front).toHaveText('Une suite')
})

test('copied from the editor: plain text for other apps, its formatting kept in the app', async ({ page }) => {
  const front = await newCard(page)
  await page.keyboard.type('Un **mot** ici')
  await page.keyboard.press('ControlOrMeta+a')
  const data = await copy(front)
  expect(data['text/plain']).toBe('Un mot ici')
  expect(data['text/html']).toBeUndefined()
  const back = page.getByRole('textbox', { name: 'Back' })
  await back.click()
  await paste(back, data)
  await expect(back.locator('.cm-md-strong')).toHaveText('mot')
  await page.keyboard.press('ControlOrMeta+a')
  expect((await copy(back, 'cut'))['text/plain']).toBe('Un mot ici')
  await expect(back).toHaveText('')
  // The Markdown view copies what it shows.
  await showMarkdown(page, front, true)
  await front.click()
  await page.keyboard.press('ControlOrMeta+a')
  expect((await copy(front))['text/plain']).toBe('Un **mot** ici')
})

test('a screenshot pasted in a card goes into it', async ({ page }) => {
  const front = await newCard(page)
  const png = (await readFile(join(import.meta.dirname, 'fixtures', 'large.png'))).toString('base64')
  await front.evaluate((el, base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([bytes], 'image.png', { type: 'image/png' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, png)
  await expect(front.locator('.cm-photoPreview img')).toBeVisible({ timeout: 20_000 })
})

test('the whole white area takes a tap; what is typed after a pasted table is not in it', async ({ page }) => {
  await newCard(page)
  const back = page.getByRole('textbox', { name: 'Back' })
  const box = await back.boundingBox()
  if (box === null) throw new Error('the back has no box')
  expect(box.height).toBeGreaterThanOrEqual(150)
  await back.click({ position: { x: box.width / 2, y: box.height - 12 } })
  await expect(back).toBeFocused()
  await paste(back, {
    'text/html': '<table><tr><td>Part</td><td>Role</td></tr><tr><td>Matrix</td><td>Krebs</td></tr></table>',
    'text/plain': 'Part Role Matrix Krebs',
  })
  await expect(back.getByRole('table')).toBeVisible()
  await page.keyboard.type('After')
  await expect(back.getByRole('table')).not.toContainText('After')
  await expect(back.locator('.cm-line', { hasText: 'After' })).toBeVisible()
})
