import { join } from 'node:path'
import { expect, type Page, type Route, test } from '@playwright/test'
import { configureAi, submitCardGeneration } from './support/ai'
import { createCourse } from './support/page'
import { expectSourcePersisted } from './support/persistence.ts'

test.use({ serviceWorkers: 'block' })

const LLM = 'https://llm.mock.test/v1'
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
}
const DECKS = join(import.meta.dirname, '..', 'tests', 'fixtures', 'content')

interface Part {
  type: string
  text?: string
  image_url?: { url: string }
}
interface Body {
  messages: { role: string; content: string | Part[] }[]
  stream?: boolean
}

const textOf = (body: Body) =>
  body.messages
    .map((m) => (typeof m.content === 'string' ? m.content : m.content.map((c) => c.text ?? '').join('\n')))
    .join('\n')

const hasImage = (body: Body) =>
  body.messages.some((m) => typeof m.content !== 'string' && m.content.some((c) => c.type === 'image_url'))

/** Two questions per unit given (a question and a cloze), named after the unit's title. */
function questionsFor(prompt: string) {
  const questions: Record<string, unknown>[] = []
  for (const m of prompt.matchAll(/<<<UNIT n="(\d+)"[^>]*>>>\n([\s\S]*?)\n<<<END UNIT>>>/g)) {
    const unit = Number(m[1])
    const title = /Title: (.*)/.exec(m[2] ?? '')?.[1]?.trim() ?? `unit ${unit}`
    questions.push(
      { unit, type: 'qa', difficulty: 'easy', front: `What is ${title} about?`, back: `The ${title} slide.` },
      { unit, type: 'cloze', difficulty: 'medium', front: `This unit is about {{c1::${title}}}.`, back: '' },
    )
  }
  return { questions }
}

function completion(content: string) {
  return {
    id: 'cmpl-1',
    object: 'chat.completion',
    created: 1,
    model: 'claude-haiku-5-5',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1200, completion_tokens: 400 },
  }
}

/** Streams `content` in small deltas, as an OpenAI-compatible server would. */
function sse(content: string): string {
  const base = { id: 'cmpl-1', object: 'chat.completion.chunk', created: 1, model: 'claude-haiku-5-5' }
  const events: Record<string, unknown>[] = []
  for (let i = 0; i < content.length; i += 24) {
    const delta =
      i === 0 ? { role: 'assistant', content: content.slice(i, i + 24) } : { content: content.slice(i, i + 24) }
    events.push({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })
  }
  events.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
  events.push({ ...base, choices: [], usage: { prompt_tokens: 1200, completion_tokens: 400 } })
  return `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`
}

interface Calls {
  questions: Body[]
}

/** An OpenAI-compatible provider answering the deck-questions call; `hold` keeps those calls pending. */
async function mockProvider(page: Page, o: { hold?: Promise<void>; vision?: boolean } = {}): Promise<Calls> {
  const calls: Calls = { questions: [] }
  await page.route(`${LLM}/**`, async (route: Route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS })
    const body = req.postDataJSON() as Body
    const text = textOf(body)
    if (!text.includes('spaced-repetition questions on course material')) {
      return route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', json: completion('OK') })
    }
    calls.questions.push(body)
    if (o.hold) await o.hold
    const out = JSON.stringify(questionsFor(text))
    // Streamed when asked: the suggestions of an online model stream (see FeatureCtx.stream).
    if (body.stream) {
      return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream' }, body: sse(out) })
    }
    return route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', json: completion(out) })
  })
  // A refreshed catalog where this route reads text only.
  await page.route('https://models.dev/api.json', (route) =>
    route.fulfill({
      status: 200,
      headers: CORS,
      contentType: 'application/json',
      json: {
        '302ai': {
          id: '302ai',
          name: '302.AI',
          npm: '@ai-sdk/openai-compatible',
          api: 'https://api.302.ai/v1',
          models: {
            'claude-haiku-5-5': {
              id: 'claude-haiku-5-5',
              name: 'Claude Haiku 5.5',
              limit: { context: 1_000_000, output: 128_000 },
              cost: { input: 0.1, output: 0.5 },
              modalities: { input: o.vision ? ['text', 'image'] : ['text'] },
              structured_output: true,
              release_date: '2026-10-07',
            },
          },
        },
      },
    }),
  )
  return calls
}

async function openImport(page: Page, course: string) {
  await page.goto('./#/')
  await createCourse(page, course)
  await page.getByRole('radio', { name: 'Sources' }).check({ force: true })
  // One « Add files » for every format: slides and documents are read in the app.
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(
    page.getByRole('dialog', { name: 'Add a source' }).getByRole('button', { name: 'Add files' }),
  ).toBeVisible()
  await page.keyboard.press('Escape')
}

test('slides: cards from one slide, or with some slides skipped, at a difficulty following the content', async ({
  page,
}) => {
  const calls = await mockProvider(page)
  await configureAi(page, LLM)
  await openImport(page, 'Biology')
  await page.getByLabel('Add files').setInputFiles(join(DECKS, 'slides.pptx'))
  await expect(page.getByRole('heading', { level: 1, name: 'Cell Biology 101' })).toBeVisible()

  // From the slide itself: that slide alone, everything else left to the content.
  await page.getByRole('main').getByRole('button', { name: 'Cards: Slide 2' }).click()
  const sheet = page.getByRole('dialog', { name: 'Create cards' })
  await expect(sheet.getByText('1 selected')).toBeVisible()
  await expect(sheet.getByRole('radio', { name: 'Auto', exact: true })).toBeChecked()

  await sheet.getByRole('button', { name: 'Select all' }).click()
  await expect(sheet.getByText('3 selected')).toBeVisible()
  await sheet.getByText('Choose one by one').click()
  await sheet.getByRole('button', { name: 'Only Slide 1' }).click()
  await expect(sheet.getByText('1 selected')).toBeVisible()
  await sheet.getByRole('button', { name: 'Select all' }).click()

  // A slide skipped is neither priced nor sent.
  await sheet.getByRole('checkbox', { name: 'Slide 3 · Transport compared' }).uncheck()
  await expect(sheet.getByText('2 selected')).toBeVisible()
  await expect(sheet.getByTestId('deck-estimate')).toHaveText(/ · 2 slides · /)
  await submitCardGeneration(sheet)

  await expect(page.getByRole('heading', { level: 1, name: 'Suggested cards' })).toBeVisible()
  await expect(page.getByRole('main').getByRole('region', { name: /^Slide 2 \(2\)$/ })).toBeVisible()
  expect(calls.questions).toHaveLength(1)
  const sent = textOf(calls.questions.at(-1) as Body)
  expect(sent).toContain('Title: Osmosis')
  expect(sent).not.toContain('Title: Transport compared')
  expect(sent).toContain('cover both ends')
})

test('cards written as the student asks: bullet points and own instructions, set once, in the settings or as cards are made', async ({
  page,
}) => {
  const calls = await mockProvider(page)
  await configureAi(page, LLM)
  const cards = page.getByRole('region', { name: 'Cards written by AI' })
  await expect(cards.getByRole('radio', { name: 'Short answer' })).toBeChecked()
  await cards.getByRole('radio', { name: 'Bullet points' }).check({ force: true })
  await cards.getByLabel('Your instructions').fill('Always end with an example.')
  await expect(cards.getByText(/^Saved\. The next cards follow it/)).toBeVisible()
  await page.reload()
  await expect(cards.getByRole('radio', { name: 'Bullet points' })).toBeChecked()
  await expect(cards.getByLabel('Your instructions')).toHaveValue('Always end with an example.')

  await openImport(page, 'Biology')
  await page.getByLabel('Add files').setInputFiles(join(DECKS, 'slides.pptx'))
  await expect(page.getByRole('heading', { level: 1, name: 'Cell Biology 101' })).toBeVisible()
  await page.getByRole('main').getByRole('button', { name: 'Cards: Slide 2' }).click()
  const sheet = page.getByRole('dialog', { name: 'Create cards' })
  await expect(sheet.getByRole('radio', { name: 'Bullet points' })).toBeChecked()
  await expect(sheet.getByText('Your own instructions apply too.')).toBeVisible()
  await submitCardGeneration(sheet)
  await expect(page.getByRole('heading', { level: 1, name: 'Suggested cards' })).toBeVisible()
  await expect(page.getByRole('main').getByRole('region', { name: /^Slide 2 \(2\)$/ })).toBeVisible()
  const sent = textOf(calls.questions.at(-1) as Body)
  expect(sent).toContain('Markdown bullet list')
  expect(sent).toContain('Always end with an example.')
})

test('slides: preview, cards for a range of slides, reviewed by slide in Suggested cards, then added with their citations', async ({
  page,
}) => {
  const calls = await mockProvider(page)
  await configureAi(page, LLM)
  await openImport(page, 'Biology')

  await page.getByLabel('Add files').setInputFiles(join(DECKS, 'slides.pptx'))
  await expect(page.getByRole('heading', { level: 1, name: 'Cell Biology 101' })).toBeVisible()
  await expect(page.getByText('4 slides')).toBeVisible()
  // Saved as a source of this course, shown first by its content; the original stays one tap away.
  await expect(page.getByRole('link', { name: 'Open the original' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Slide 2 Osmosis' })).toBeVisible()
  await expect(page.getByText('Speaker notes', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('Stress that water moves, not solutes.')).toBeVisible()
  await expect(page.getByText('Hidden slide')).toBeVisible()
  await expect(page.getByRole('img', { name: 'Diagram of osmosis' })).toBeVisible()

  // « Create cards »: hidden slides are left out unless asked for; the range narrows to slides 2–3.
  await page.getByRole('main').getByRole('button', { name: 'Create cards' }).click()
  const sheet = page.getByRole('dialog', { name: 'Create cards' })
  await expect(sheet.getByText('3 selected')).toBeVisible()
  await sheet.getByLabel('From', { exact: true }).selectOption({ label: 'Slide 2 · Osmosis' })
  await sheet.getByLabel('To', { exact: true }).selectOption({ label: 'Slide 3 · Transport compared' })
  await expect(sheet.getByText('2 selected')).toBeVisible()
  await expect(sheet.getByLabel('Language of the cards')).toHaveValue('')
  await expect(sheet.getByTestId('deck-estimate')).toHaveText(
    /^Estimated cost: \$[\d.]+ · 2 slides · Claude Haiku 5\.5$/,
  )
  // This model sees pictures: no text-only notice.
  await expect(sheet.getByText(/^This model can’t see pictures/)).toHaveCount(0)
  expect(calls.questions).toHaveLength(0)
  await submitCardGeneration(sheet)

  // They arrive in « Suggested cards », by slide; one request for the slides chosen.
  await expect(page.getByRole('heading', { level: 1, name: 'Suggested cards' })).toBeVisible()
  const main = page.getByRole('main')
  const slide2 = main.getByRole('region', { name: /^Slide 2 \(2\)$/ })
  await expect(slide2).toBeVisible()
  await expect(main.getByRole('region', { name: /^Slide 3 \(2\)$/ })).toBeVisible()
  expect(calls.questions).toHaveLength(1)
  const sent = textOf(calls.questions.at(-1) as Body)
  expect(sent).toContain('Title: Osmosis')
  expect(sent).toContain('Speaker notes: Stress that water moves, not solutes.')
  expect(sent).not.toContain('Title: Backup')
  expect(hasImage(calls.questions.at(-1) as Body)).toBe(true)

  // The slide opens in the source, cited.
  await slide2.getByRole('link', { name: 'Open in the source' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Cell Biology 101' })).toBeVisible()
  await expect(page.getByText('Cited: Slide 2')).toBeVisible()
  await expect(page.locator('li[aria-current="location"]')).toContainText('Osmosis')
  await page.goBack()

  // One by one, or a slide at once: nothing is a card before it is added.
  await main.getByRole('button', { name: 'Reject card 1, Slide 2' }).click()
  await page.getByRole('button', { name: 'Dismiss' }).click()
  await main.getByRole('button', { name: 'Add all 2 cards of Slide 3' }).click()
  await page.getByRole('button', { name: 'Dismiss' }).click()
  await main.getByRole('button', { name: 'Add card 1, Slide 2' }).click()
  await page.getByRole('button', { name: 'Dismiss' }).click()
  await expect(page.getByRole('heading', { name: 'No suggested cards' })).toBeVisible()
  await page.goto('./#/courses')
  await main.getByRole('link', { name: /Biology/ }).click()
  await expect(main.getByText('This unit is about Transport compared.')).toBeVisible()
  await expect(main.getByText('What is Transport compared about?')).toBeVisible()
  await expect(main.getByText('What is Osmosis about?')).toHaveCount(0)
})

test('a study sheet reads the slides of a deck source and cites the slide, opening it in the source', async ({
  page,
}) => {
  await mockProvider(page)
  const prompts: string[] = []
  // Registered last, so it answers first: the explanation call, cited at slide 2; the rest falls through.
  await page.route(`${LLM}/**`, async (route: Route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fallback()
    const body = req.postDataJSON() as Body & { stream?: boolean }
    const text = textOf(body)
    if (!text.includes('patient tutor')) return route.fallback()
    prompts.push(text)
    const deck = /<<<SOURCE id="([^"]+)" page="2">>>/.exec(text)?.[1] ?? 'missing-deck'
    const out = JSON.stringify({
      title: 'Osmosis',
      summary: 'Water moves across a membrane.',
      points: [{ heading: 'Water moves', explanation: 'Not the solutes.', sourceRef: { sourceId: deck, page: 2 } }],
    })
    if (body.stream) {
      return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream' }, body: sse(out) })
    }
    return route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', json: completion(out) })
  })
  await configureAi(page, LLM)
  await openImport(page, 'Biology')
  await page.getByLabel('Add files').setInputFiles(join(DECKS, 'slides.pptx'))
  await expect(page.getByRole('heading', { level: 1, name: 'Cell Biology 101' })).toBeVisible()

  await page.goto('./#/understand')
  await page.getByRole('main').getByRole('button', { name: 'New study sheet' }).click()
  const panel = page.getByRole('region', { name: 'Write with AI' })
  await panel.getByText('Sources: all of Biology').click()
  await expect(panel.getByRole('checkbox', { name: 'Cell Biology 101' })).toBeChecked()
  await panel.getByLabel('What should the sheet cover?').fill('osmosis')
  await panel.getByRole('button', { name: 'Write with AI' }).click()
  const fiche = page.getByRole('textbox', { name: 'Study sheet' })
  await expect(fiche.getByRole('heading', { name: 'Water moves' })).toBeVisible()
  expect(prompts.at(-1)).toContain('Topic: osmosis')
  // The model read the deck slide by slide, each slide numbered for citations.
  expect(prompts.at(-1)).toMatch(/<<<SOURCE id="[^"]+" page="2">>>\nOsmosis\n/)
  expect(prompts.at(-1)).toContain('Speaker notes: Stress that water moves, not solutes.')
  await fiche.locator('.cm-md-link', { hasText: 'Cell Biology 101 · Slide 2' }).click()
  const open = page.getByRole('link', { name: 'Open the link' })
  await expect(open).toHaveAttribute('href', /#\/source\/[^?]+\?page=2$/)
  await open.click()
  await expect(page.getByText('Cited: Slide 2')).toBeVisible()
  await expect(page.locator('li[aria-current="location"]')).toContainText('Osmosis')
})

test('a document is saved and readable section by section even without a model; a damaged file saves nothing', async ({
  page,
}) => {
  await openImport(page, 'Physiology')

  await page.getByLabel('Add files').setInputFiles({
    name: 'broken.pptx',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('PK\u0003\u0004 not a deck'),
  })
  await expect(
    page.getByText('This file is damaged and can’t be read. Nothing was saved.', { exact: false }),
  ).toBeVisible()

  await page.getByLabel('Add files').setInputFiles(join(DECKS, 'notes.docx'))
  await expect(page.getByRole('heading', { level: 1, name: 'Physiology notes' })).toBeVisible()
  await expect(page.getByText('6 sections')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Section 1.1 Osmosis' })).toBeVisible()

  // Without a model nothing of the AI shows: the document is saved and read, nothing offers to create cards.
  await page.waitForLoadState('networkidle')
  await expect(page.getByRole('button', { name: 'Create cards' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Suggest cards' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Open AI settings' })).toHaveCount(0)

  // The source stayed: one document in the course, read section by section.
  await page.goto('./#/courses')
  await page
    .getByRole('main')
    .getByRole('link', { name: /Physiology/ })
    .first()
    .click()
  await page.getByRole('radio', { name: 'Sources' }).check({ force: true })
  await expect(page.getByRole('main').getByRole('link', { name: /broken/ })).toHaveCount(0)
  await page
    .getByRole('main')
    .getByRole('link', { name: /Physiology notes/ })
    .click()
  await expect(page.getByRole('heading', { level: 2, name: 'Section 1.2 Diffusion' })).toBeVisible()
  await expect(page.getByRole('img', { name: 'Sodium pump' })).toBeVisible()
  await expect(page.getByText('6 sections')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create cards' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Suggest cards' })).toHaveCount(0)
})

test('a PDF of slides with a text-only model: notice, offline state, stop and resume, then added', async ({
  page,
  context,
}) => {
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const calls = await mockProvider(page, { hold: held })
  await configureAi(page, LLM)
  await page.getByRole('button', { name: 'Refresh catalog' }).click()
  await expect(page.getByText('Catalog updated.')).toBeVisible()
  await openImport(page, 'Cells')

  await page.getByLabel('Add files').setInputFiles(join(DECKS, 'slides.pdf'))
  await expect(page.getByRole('heading', { level: 1, name: 'Cell Biology slides' })).toBeVisible()
  await expect(page.getByText('3 slides')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Slide 3 Active transport' })).toBeVisible()

  await page.getByRole('main').getByRole('button', { name: 'Create cards' }).click()
  const sheet = page.getByRole('dialog', { name: 'Create cards' })
  await expect(sheet.getByText(/^This model can’t see pictures: the cards come from the text/)).toBeVisible()
  // Finish loading the estimate and its lazy modules before deliberately going offline.
  await expect(sheet.getByTestId('deck-estimate')).toBeVisible()

  // Offline: the document is there, creating cards waits for a connection.
  await context.setOffline(true)
  await expect(sheet.getByText(/^You’re offline\. Your document is saved/)).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Create cards' })).toBeDisabled()
  await context.setOffline(false)
  await expect(sheet.getByRole('button', { name: 'Create cards' })).toBeEnabled()
  await submitCardGeneration(sheet)

  // Followed in « Suggested cards »: stopped, it waits to be resumed, even after a reload.
  const line = page.getByTestId('job-line')
  await expect.poll(() => calls.questions.length).toBe(1)
  expect(hasImage(calls.questions.at(-1) as Body)).toBe(false)
  expect(textOf(calls.questions.at(-1) as Body)).toContain('Title: Active transport')
  await line.getByRole('button', { name: 'Stop' }).click()
  await expect(line.getByText(/^Stopped/)).toBeVisible()
  // The stopped call is dropped; a fresh provider answers from now on.
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  release()
  await mockProvider(page)
  await page.reload()
  await line.getByRole('button', { name: 'Resume' }).click()
  const main = page.getByRole('main')
  await expect(main.getByRole('region', { name: /^Slide 3 \(2\)$/ })).toBeVisible()
  for (const n of [1, 2, 3]) {
    await main.getByRole('button', { name: `Add all 2 cards of Slide ${n}` }).click()
    await page.getByRole('button', { name: 'Dismiss' }).click()
  }
  await expect(page.getByRole('heading', { name: 'No suggested cards' })).toBeVisible()
})

test('a PDF reads in a browser without the newest JavaScript APIs, as in shipping Safari', async ({ page }) => {
  // What pdf.js 6 calls that shipping Safari may lack: async iteration of a ReadableStream, Map upsert, sumPrecise.
  await page.addInitScript(() => {
    const drop = (target: object, key: PropertyKey) => Reflect.deleteProperty(target, key)
    drop(ReadableStream.prototype, Symbol.asyncIterator)
    drop(ReadableStream.prototype, 'values')
    drop(Map.prototype, 'getOrInsertComputed')
    drop(Map.prototype, 'getOrInsert')
    drop(WeakMap.prototype, 'getOrInsertComputed')
    drop(WeakMap.prototype, 'getOrInsert')
    drop(Math, 'sumPrecise')
  })
  await openImport(page, 'Cells')
  await page.getByLabel('Add files').setInputFiles(join(DECKS, 'slides.pdf'))
  await expect(page.getByRole('heading', { level: 1, name: 'Cell Biology slides' })).toBeVisible()
  await expect(page.getByText('3 slides')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Slide 3 Active transport' })).toBeVisible()
})

test('a PDF of JPEG 2000, CCITT and JBIG2 scans and an unembedded font: read, and every page drawn for the model', async ({
  page,
}) => {
  const calls = await mockProvider(page, { vision: true })
  await configureAi(page, LLM)
  await page.getByRole('button', { name: 'Refresh catalog' }).click()
  await expect(page.getByText('Catalog updated.')).toBeVisible()
  await openImport(page, 'Scans')

  await page.getByLabel('Add files').setInputFiles(join(import.meta.dirname, 'fixtures', 'hard-pdf.pdf'))
  await expect(page.getByText('日本語の講義').first()).toBeVisible()
  await page.getByRole('main').getByRole('button', { name: 'Create cards' }).click()
  const sheet = page.getByRole('dialog', { name: 'Create cards' })
  await submitCardGeneration(sheet)
  await expect.poll(() => calls.questions.length).toBe(1)

  const urls = (calls.questions[0] as Body).messages.flatMap((m) =>
    typeof m.content === 'string' ? [] : m.content.flatMap((c) => (c.image_url ? [c.image_url.url] : [])),
  )
  expect(urls).toHaveLength(4)
  for (const url of urls) {
    const ink = await page.evaluate(async (src) => {
      const bitmap = await createImageBitmap(await (await fetch(src)).blob())
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D
      context.drawImage(bitmap, 0, 0)
      const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height)
      let dark = 0
      for (let i = 0; i < data.length; i += 4) if ((data[i] ?? 255) < 128) dark++
      return dark / (data.length / 4)
    }, url)
    expect(ink).toBeGreaterThan(0.002)
  }
})

test('a PDF kept as a mere file is read in the app in place: same source, notes kept', async ({ page }) => {
  await openImport(page, 'Anatomy')
  // The PDF reader fails to load at import: the PDF is still kept, as a file to open in the system viewer.
  await page.route('**/pdf.worker*', (route) => route.abort())
  await page.getByLabel('Add files').setInputFiles(join(DECKS, 'slides.pdf'))
  await expect(page.getByRole('heading', { level: 1, name: 'slides' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Open PDF' })).toBeVisible()
  const notes = page.getByRole('textbox', { name: 'Notes' })
  await notes.click()
  await page.keyboard.type('Pumps need ATP.')
  // The reader loads again on a fresh page (a failed module load is remembered by the page).
  await page.unroute('**/pdf.worker*')
  await expectSourcePersisted(page, 'Pumps need ATP.')
  await page.reload()
  await expect(page.getByRole('textbox', { name: 'Notes' })).toContainText('Pumps need ATP.')

  await page.getByRole('button', { name: 'Read this PDF in the app' }).click()
  await expect(page.getByText('3 slides')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Slide 3 Active transport' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Open the original' })).toHaveAttribute('href', /^blob:/)
  await expect(page.getByRole('button', { name: 'Read this PDF in the app' })).toHaveCount(0)
  await expect(page.getByText('My notes')).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Notes' })).toContainText('Pumps need ATP.')

  // Converted in place: still one source in the course.
  await page.getByRole('link', { name: 'Back' }).click()
  await page.getByRole('radio', { name: 'Sources' }).check({ force: true })
  await expect(page.getByRole('main').getByRole('link', { name: /slides/ })).toHaveCount(1)
})
