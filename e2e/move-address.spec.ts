import { type BrowserContext, expect, type Page, test } from '@playwright/test'
import { chatPanel, completionReply, configureAi } from './support/ai'
import { type OwnApp, serveCopy } from './support/own-app.ts'
import { createCourse, go, returningDevice } from './support/page.ts'

// The browser keeps a library per address. If the app ever moves to another one, everything must follow: the old
// address then redirects, yet the installed app still opens there, exports a file, and the new address takes in all
// of it (docs/moving-address.md).

const PASSWORD = 'moving to a new address'
const LLM = 'https://llm.mock.test/v1'

const openAt = async (context: BrowserContext, app: OwnApp, hash: string, heading: string): Promise<Page> => {
  const page = await context.newPage()
  await page.goto(`${app.url}${hash}`)
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
  return page
}

const openCourseChat = async (page: Page, project: string) => {
  const panel = chatPanel(page, project)
  const ask = page.getByRole('button', { name: 'Ask about this' }).first()
  await expect(ask).toBeVisible()
  if ((await ask.getAttribute('aria-pressed')) !== 'true') await ask.click()
  await expect(panel).toBeVisible()
  return panel
}

test('moving the app to another address loses nothing: library, conversations and AI key follow in one file', async ({
  browser,
}, info) => {
  test.setTimeout(120_000)
  const project = info.project.name
  const [before, after] = await Promise.all([serveCopy(), serveCopy()])
  const context = await browser.newContext({
    ...info.project.use,
    baseURL: before.url,
    storageState: returningDevice(before.url),
    acceptDownloads: true,
  })
  try {
    await context.route(`${LLM}/**`, (route) =>
      route.fulfill(
        completionReply(route.request(), 'The left ventricle.', { 'access-control-allow-origin': '*' }, undefined),
      ),
    )
    // In use at the old address: a course, an AI key, a conversation.
    const page = await openAt(context, before, '#/courses', 'Courses')
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready
    })
    await createCourse(page, 'Cardiology')
    await configureAi(page, LLM, 'sk-moves-with-me')
    await go(page, '#/courses', 'Courses')
    await page
      .getByRole('main')
      .getByRole('link', { name: /Cardiology/ })
      .click()
    const panel = await openCourseChat(page, project)
    await panel.getByRole('textbox').fill('Which chamber pumps into the aorta?')
    await panel.getByRole('textbox').press('Enter')
    await expect(panel.getByText('The left ventricle.')).toBeVisible()

    // The address moves. The installed app still opens where it was, with everything in it.
    before.moveTo(after.url)
    await page.goto(`${before.url}#/courses`)
    await page.reload()
    expect(new URL(page.url()).origin).toBe(new URL(before.url).origin)
    await expect(page.getByRole('main').getByRole('link', { name: /Cardiology/ })).toBeVisible()

    await go(page, '#/settings/data', 'Import & export')
    await page.getByRole('switch', { name: 'Also take what only this device keeps' }).check()
    const exportButton = page.getByRole('button', { name: 'Export backup' })
    // A password typed once, or too short, writes no file.
    await page.getByLabel('Password of the backup file').fill('short')
    await exportButton.click()
    await expect(page.getByText('Use at least 10 characters.')).toBeVisible()
    await page.getByLabel('Password of the backup file').fill(PASSWORD)
    await page.getByLabel('Confirm the password').fill(PASSWORD)
    const saved = page.waitForEvent('download')
    await exportButton.click()
    const file = await (await saved).path()
    await page.close()

    // The new address knows nothing of it until the file is imported.
    const next = await openAt(context, after, '#/settings/data', 'Import & export')
    await next.getByLabel('Import a backup file (.cursus)').setInputFiles(file)
    await expect(next.getByText(/new items? merged into this library/)).toBeVisible({ timeout: 20_000 })
    const password = next.getByLabel('Password of the backup file')
    const restore = next.getByRole('button', { name: 'Restore them' })
    await next.getByRole('heading', { name: 'This file holds more than the library' }).scrollIntoViewIfNeeded()
    const typed = next.getByRole('form', { name: 'This file holds more than the library' })
    await typed.getByLabel('Password of the backup file').fill('not the password')
    await restore.click()
    await expect(typed.getByRole('alert')).toBeVisible({ timeout: 20_000 })
    await password.last().fill(PASSWORD)
    await restore.click()
    await expect(
      next.getByText('Restored on this device: conversations 1, API keys 1, connected backups 0.'),
    ).toBeVisible({ timeout: 20_000 })

    // All of it is there after a restart: the course, the key, the conversation.
    await next.goto(`${after.url}#/settings/ai`)
    await next.reload()
    await expect(next.getByLabel('API key')).toHaveValue('sk-moves-with-me')
    await go(next, '#/courses', 'Courses')
    await next
      .getByRole('main')
      .getByRole('link', { name: /Cardiology/ })
      .click()
    const chat = await openCourseChat(next, project)
    await chat.getByRole('button', { name: 'Earlier chats' }).click()
    await expect(chat.getByText('Which chamber pumps into the aorta?').first()).toBeVisible()
  } finally {
    await context.close()
    await Promise.all([before.close(), after.close()])
  }
})
