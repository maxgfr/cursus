import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test'
import { createCourse, go, returningDevice, typeInto } from './support/page.ts'
import { addS3, bucketKeys, newBucket } from './support/s3.ts'

// The app is removed from a device, which erases everything it kept there, then installed again and connected to
// the same backup (S3 emulator: run under `bun scripts/with-s3.ts`). The whole library has to come back, and the
// nearly empty device must not take anything out of the backup.
test.use({ serviceWorkers: 'block' })

/** An installation of the app on the running project's device: its storage goes away with its context. */
async function install(browser: Browser, baseURL: string | undefined): Promise<{ app: BrowserContext; page: Page }> {
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = test.info().project.use
  const app = await browser.newContext({
    baseURL,
    serviceWorkers: 'block',
    storageState: returningDevice(baseURL ?? ''),
    viewport,
    userAgent,
    deviceScaleFactor,
    isMobile,
    hasTouch,
  })
  const page = await app.newPage()
  await page.goto('./#/')
  await expect(page.getByRole('heading', { level: 1, name: /Today/ })).toBeVisible()
  return { app, page }
}

const save = (page: Page) => page.getByRole('button', { name: /^Save( ⌘S| Ctrl\+S)?$/ }).first()
const cardRows = (page: Page) => page.getByRole('main').getByRole('list').getByRole('link')

async function addCard(page: Page, front: string, back: string) {
  await page.getByRole('radio', { name: 'Cards' }).check()
  await page.getByRole('main').getByRole('button', { name: 'New card' }).first().click()
  await typeInto(page, 'Front', front)
  await typeInto(page, 'Back', back)
  await save(page).click()
  await expect(page.getByText('Card added.')).toBeVisible()
}

/** Syncs until everything on the device is confirmed in the backup. */
async function syncUntilProtected(page: Page) {
  await expect(async () => {
    await go(page, '#/settings/sync', 'Sync & backup')
    const button = page.getByRole('button', { name: 'Sync now' })
    await button.click()
    await expect(button).toBeEnabled()
    await expect(page.locator('[data-sync]').first()).toHaveAttribute('data-sync', 'protected', { timeout: 2_000 })
  }).toPass({ timeout: 45_000 })
}

async function openCourse(page: Page, title: string) {
  await go(page, '#/courses', 'Courses')
  await page
    .getByRole('main')
    .getByRole('link', { name: new RegExp(title) })
    .first()
    .click()
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible()
}

test('the app removed then installed again gets its whole library back from the backup', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(150_000)
  const bucket = await newBucket('reinstall')

  const before = await install(browser, baseURL)
  await addS3(before.page, bucket)
  await go(before.page, '#/courses', 'Courses')
  await createCourse(before.page, 'Botany')
  await addCard(before.page, 'Xylem carries?', 'Water and minerals')
  await addCard(before.page, 'Phloem carries?', 'Sugars')
  // One card is reviewed: its schedule is part of what must come back.
  await go(before.page, '#/review', 'Review')
  await expect(before.page.getByTestId('question')).toContainText('Xylem carries?')
  await before.page.getByRole('button', { name: /^Show answer/ }).click()
  await before.page.getByRole('button', { name: /^Easy/ }).click()
  await expect(before.page.getByTestId('question')).toContainText('Phloem carries?')
  await syncUntilProtected(before.page)
  const backedUp = await bucketKeys(bucket)
  expect(backedUp.length).toBeGreaterThan(0)
  await before.app.close()

  const after = await install(browser, baseURL)
  try {
    const { page } = after
    // Nothing is left on the device, and something is written before the backup is connected.
    await go(page, '#/courses', 'Courses')
    await expect(page.getByRole('main').getByRole('link', { name: /Botany/ })).toHaveCount(0)
    await createCourse(page, 'Zoology')
    await addS3(page, bucket)
    // Two libraries meet: the app asks first, naming the backup as the settings do, and says nothing is lost.
    const question = page.getByRole('dialog', { name: 'Merge two libraries?' })
    await expect(question).toContainText(`“${bucket} · localhost:9000” already holds a library.`)
    await expect(question).toContainText('everything in the backup and everything here is kept')
    await question.getByRole('button', { name: 'Merge libraries' }).click()
    await syncUntilProtected(page)

    await openCourse(page, 'Zoology')
    await openCourse(page, 'Botany')
    await page.getByRole('radio', { name: 'Cards' }).check()
    await expect(cardRows(page)).toHaveText([/Xylem carries\?/, /Phloem carries\?/])
    // The reviewed card is not asked again; the other one is, with its answer.
    await go(page, '#/review', 'Review')
    await expect(page.getByTestId('question')).toContainText('Phloem carries?')
    await page.getByRole('button', { name: /^Show answer/ }).click()
    await expect(page.getByText('Sugars')).toBeVisible()
    await page.getByRole('button', { name: /^Easy/ }).click()
    await expect(page.getByTestId('question')).toHaveCount(0)

    // The backup only grew: every object the first installation wrote is still there.
    expect(await bucketKeys(bucket)).toEqual(expect.arrayContaining(backedUp))
  } finally {
    await after.app.close()
  }
})

test('answering « Cancel » to the merge changes neither the backup nor the device, and it can be merged later', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(150_000)
  const bucket = await newBucket('reinstall')
  const before = await install(browser, baseURL)
  await addS3(before.page, bucket)
  await go(before.page, '#/courses', 'Courses')
  await createCourse(before.page, 'Botany')
  await syncUntilProtected(before.page)
  const backedUp = (await bucketKeys(bucket)).sort()
  await before.app.close()

  const after = await install(browser, baseURL)
  try {
    const { page } = after
    await go(page, '#/courses', 'Courses')
    await createCourse(page, 'Zoology')
    await addS3(page, bucket)
    const question = page.getByRole('dialog', { name: 'Merge two libraries?' })
    await question.getByRole('button', { name: 'Cancel' }).click()
    await expect(question).toBeHidden()
    expect((await bucketKeys(bucket)).sort()).toEqual(backedUp)
    await openCourse(page, 'Zoology')

    await go(page, '#/settings/sync', 'Sync & backup')
    await page.getByRole('button', { name: 'Sync now' }).click()
    await question.getByRole('button', { name: 'Merge libraries' }).click()
    await syncUntilProtected(page)
    await openCourse(page, 'Botany')
    await openCourse(page, 'Zoology')
  } finally {
    await after.app.close()
  }
})
