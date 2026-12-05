import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test'
import { decodeSignal, encodeSignal } from '../src/core/sync/p2p/signal.ts'

// Two devices are two browser contexts of the same chromium. Like content.spec.ts, the core
// modules are bundled into a throwaway harness served through Playwright routing.
const ROOT = resolve(import.meta.dirname, '..')
const HARNESS_BASE = '/cursus/__p2p-harness__/'
const ENTRY_ID = 'virtual:p2p-harness'
// The KEM is the app's own: pqbox in its module worker (src/app/pairingKem.ts), bundled by Vite as the app does.
// `old` is the pairing of the last build before cursus-pair/2 (tests/fixtures/v1-pairing), for mixed versions.
const ENTRY_CODE = `
import { workerKem } from '${ROOT}/src/app/pairingKem.ts'
import { hostPairing, joinPairing, newPairingCode } from '${ROOT}/src/core/sync/p2p/pairing.ts'
import { peerStore } from '${ROOT}/src/core/sync/p2p/peerStore.ts'
import { MemoryBucket, memoryRemote } from '${ROOT}/src/core/sync/providers/memory.ts'
import * as oldPairing from '${ROOT}/tests/fixtures/v1-pairing/pairing.ts'
import * as oldPeerStore from '${ROOT}/tests/fixtures/v1-pairing/peerStore.ts'
window.harness = {
  hostPairing, joinPairing, newPairingCode, peerStore, MemoryBucket, memoryRemote, workerKem,
  old: { hostPairing: oldPairing.hostPairing, joinPairing: oldPairing.joinPairing, peerStore: oldPeerStore.peerStore },
}
`
const MIME: Record<string, string> = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html' }

let outDir = ''
let entryFile = ''

test.use({ serviceWorkers: 'block' })

test.beforeAll(async () => {
  test.setTimeout(120_000)
  const { build } = await import('vite')
  outDir = await mkdtemp(join(tmpdir(), 'cursus-p2p-'))
  const result = await build({
    configFile: false,
    root: ROOT,
    base: HARNESS_BASE,
    logLevel: 'warn',
    build: { outDir, emptyOutDir: true, target: 'es2022', minify: false, rollupOptions: { input: ENTRY_ID } },
    plugins: [
      {
        name: 'p2p-harness',
        resolveId: (id) => (id === ENTRY_ID ? `\0${ENTRY_ID}` : null),
        load: (id) => (id === `\0${ENTRY_ID}` ? ENTRY_CODE : null),
      },
    ],
  })
  for (const output of [result].flat()) {
    if (!('output' in output)) continue
    for (const file of output.output) if (file.type === 'chunk' && file.isEntry) entryFile = file.fileName
  }
  expect(entryFile).not.toBe('')
})

test.afterAll(async () => {
  if (outDir) await rm(outDir, { recursive: true, force: true })
})

async function openHarness(context: BrowserContext): Promise<Page> {
  const page = await context.newPage()
  await page.route(
    (url) => url.pathname.startsWith(HARNESS_BASE),
    async (route) => {
      const path = new URL(route.request().url()).pathname.slice(HARNESS_BASE.length)
      if (path === '' || path === 'index.html') {
        const html = `<!doctype html><meta charset="utf-8"><title>harness</title><script type="module" src="${HARNESS_BASE}${entryFile}"></script>`
        return route.fulfill({ status: 200, contentType: 'text/html', body: html })
      }
      try {
        const body = await readFile(join(outDir, path))
        return route.fulfill({ status: 200, contentType: MIME[extname(path)] ?? 'application/octet-stream', body })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return route.fulfill({ status: 404, body: 'not found' })
      }
    },
  )
  await page.goto(HARNESS_BASE)
  await page.waitForFunction(() => 'harness' in window)
  return page
}

type Harness = {
  hostPairing: typeof import('../src/core/sync/p2p/pairing.ts').hostPairing
  joinPairing: typeof import('../src/core/sync/p2p/pairing.ts').joinPairing
  newPairingCode: typeof import('../src/core/sync/p2p/pairing.ts').newPairingCode
  peerStore: typeof import('../src/core/sync/p2p/peerStore.ts').peerStore
  MemoryBucket: typeof import('../src/core/sync/providers/memory.ts').MemoryBucket
  memoryRemote: typeof import('../src/core/sync/providers/memory.ts').memoryRemote
  workerKem: typeof import('../src/app/pairingKem.ts').workerKem
  old: {
    hostPairing: typeof import('../tests/fixtures/v1-pairing/pairing.ts').hostPairing
    joinPairing: typeof import('../tests/fixtures/v1-pairing/pairing.ts').joinPairing
    peerStore: typeof import('../tests/fixtures/v1-pairing/peerStore.ts').peerStore
  }
}
/** A link from either build; only this build's says which protocol it speaks. */
type AnyLink = Omit<
  import('../src/core/sync/p2p/pairing.ts').PeerLink,
  'protocol' | 'quantumResistant' | 'sendBundle'
> & {
  protocol?: string
  quantumResistant?: boolean
  sendBundle(b: import('../src/core/sync/p2p/pairing.ts').PairingBundle): void | Promise<void>
}
type Build = 'new' | 'old'
type Device = Window & {
  harness: Harness
  host?: { offer: string; complete(answer: string): Promise<AnyLink> }
  link?: Promise<AnyLink>
  store?: import('../src/core/sync/p2p/peerStore.ts').PeerStore
}

// Stands in for the LAN's Bonjour resolver: Playwright's WebKit only offers mDNS `<uuid>.local`
// host candidates and cannot resolve another page's names, so the relay maps them to loopback.
// Signals without .local candidates (Chromium) come back unchanged.
function resolveMdns(signal: string): string {
  const m = decodeSignal(signal)
  const candidates = m.candidates.map((c) => (c.address.endsWith('.local') ? { ...c, address: '127.0.0.1' } : c))
  return encodeSignal({ ...m, candidates })
}

async function pair(hostPage: Page, guestPage: Page, o: { guestCode?: string; host?: Build; guest?: Build } = {}) {
  const { code, offer } = await hostPage.evaluate(async (build) => {
    const w = window as unknown as Device
    const code = w.harness.newPairingCode()
    w.host =
      build === 'old'
        ? await w.harness.old.hostPairing({ RTCPeerConnection }, code)
        : await w.harness.hostPairing({ RTCPeerConnection, kem: w.harness.workerKem }, code)
    return { code, offer: w.host.offer }
  }, o.host ?? 'new')
  const answer = await guestPage.evaluate(
    async ([offer, code, build]) => {
      const w = window as unknown as Device
      const joined =
        build === 'old'
          ? await w.harness.old.joinPairing({ RTCPeerConnection }, code, offer)
          : await w.harness.joinPairing({ RTCPeerConnection, kem: w.harness.workerKem }, code, offer)
      w.link = joined.link
      w.link.catch(() => undefined)
      return joined.answer
    },
    [resolveMdns(offer), o.guestCode ?? code, o.guest ?? 'new'] as const,
  )
  return { offer, answer: resolveMdns(answer) }
}

/**
 * Pairs a host and a guest of the given builds, hands the bundle over, then the host stores on the guest and reads
 * back through a PeerStore (each device with its own build's). Returns what each link says it speaks.
 */
async function pairAndSync(browser: Browser, host: Build, guest: Build) {
  const [ctxA, ctxB] = [await browser.newContext(), await browser.newContext()]
  const [a, b] = [await openHarness(ctxA), await openHarness(ctxB)]
  const { offer, answer } = await pair(a, b, { host, guest })
  expect(offer.length).toBeLessThan(400)
  expect(answer.length).toBeLessThan(400)

  const guestDone = b.evaluate(async (build) => {
    const w = window as unknown as Device
    const link = await (w.link as NonNullable<Device['link']>)
    const bundle = await link.receiveBundle()
    const bucket = new w.harness.MemoryBucket()
    const open = build === 'old' ? w.harness.old.peerStore : w.harness.peerStore
    w.store = open(link.frames, { id: 'peer:host', serve: w.harness.memoryRemote({ bucket }) })
    return { bundle, protocol: link.protocol ?? null, quantumResistant: link.quantumResistant ?? null }
  }, guest)
  const hostLink = await a.evaluate(
    async ([answer, build]) => {
      const w = window as unknown as Device
      const link = await (w.host as NonNullable<Device['host']>).complete(answer)
      await link.sendBundle({ destinations: [{ kind: 's3', bucket: 'b' }], secrets: { 's3:b': 'token' } })
      const open = build === 'old' ? w.harness.old.peerStore : w.harness.peerStore
      w.store = open(link.frames, { id: 'peer:guest' })
      return { protocol: link.protocol ?? null, quantumResistant: link.quantumResistant ?? null }
    },
    [answer, host] as const,
  )
  const { bundle, ...guestLink } = await guestDone
  expect(bundle).toEqual({ destinations: [{ kind: 's3', bucket: 'b' }], secrets: { 's3:b': 'token' } })

  const result = await a.evaluate(async () => {
    const w = window as unknown as Device
    const store = w.store as NonNullable<Device['store']>
    const big = new Uint8Array(1024 * 1024).map((_, i) => i % 253)
    await store.put('seg/d/0000000000-0123456789abcdef.seg', big)
    await store.put('fmt/v1', new TextEncoder().encode('cursus/1\n'))
    const keys: string[] = []
    for await (const e of store.list('')) keys.push(e.key)
    const back = await store.get({ key: 'seg/d/0000000000-0123456789abcdef.seg' })
    const same = back !== null && back.length === big.length && back.every((v, i) => v === big[i])
    return { keys, same, missing: await store.get({ key: 'nope' }) }
  })
  expect(result).toEqual({ keys: ['fmt/v1', 'seg/d/0000000000-0123456789abcdef.seg'], same: true, missing: null })
  await ctxA.close()
  await ctxB.close()
  return { host: hostLink, guest: guestLink }
}

test('two nearby devices pair quantum-resistantly (cursus-pair/2), hand over secrets and sync through a PeerStore', async ({
  browser,
}) => {
  const quantumResistant = { protocol: 'cursus-pair/2', quantumResistant: true }
  expect(await pairAndSync(browser, 'new', 'new')).toEqual({ host: quantumResistant, guest: quantumResistant })
})

test('a device on an earlier build still pairs and syncs with this one, classically (cursus-pair/1)', async ({
  browser,
}) => {
  const classical = { protocol: 'cursus-pair/1', quantumResistant: false }
  const older = { protocol: null, quantumResistant: null }
  expect(await pairAndSync(browser, 'old', 'new')).toEqual({ host: older, guest: classical })
  expect(await pairAndSync(browser, 'new', 'old')).toEqual({ host: classical, guest: older })
})

test('a guest with the wrong code is refused', async ({ browser }) => {
  const [ctxA, ctxB] = [await browser.newContext(), await browser.newContext()]
  const [a, b] = [await openHarness(ctxA), await openHarness(ctxB)]
  const { answer } = await pair(a, b, { guestCode: 'ZZZZ-ZZZZ-ZZZZZ' })
  const [hostErr, guestErr] = await Promise.all([
    a.evaluate(async (answer) => {
      const w = window as unknown as Device
      try {
        await (w.host as NonNullable<Device['host']>).complete(answer)
        return 'paired'
      } catch (e) {
        return String(e)
      }
    }, answer),
    b.evaluate(async () => {
      const w = window as unknown as Device
      try {
        await w.link
        return 'paired'
      } catch (e) {
        return String(e)
      }
    }),
  ])
  expect(hostErr).toContain('pairing code')
  expect(guestErr).not.toBe('paired')
  await ctxA.close()
  await ctxB.close()
})

/** Opens the Pair screen of the built app on two devices; collects worker starts and CSP or WebAssembly errors. */
async function pairScreens(browser: Browser) {
  const [ctxA, ctxB] = [await browser.newContext(), await browser.newContext()]
  const [a, b] = [await ctxA.newPage(), await ctxB.newPage()]
  const problems: string[] = []
  const workers: string[] = []
  for (const page of [a, b]) {
    page.on('console', (m) => {
      if (m.type() === 'error' && /Content.Security.Policy|WebAssembly|worker/i.test(m.text())) problems.push(m.text())
    })
    page.on('pageerror', (e) => problems.push(e.message))
    page.on('worker', (w) => workers.push(w.url()))
    await page.goto('./#/settings/pair')
    await expect(page.getByRole('heading', { level: 1, name: 'Pair a device' })).toBeVisible()
  }
  return { a, b, problems, workers, close: () => Promise.all([ctxA.close(), ctxB.close()]) }
}

/** The host starts, the guest joins with `code` (the host's when absent), the host takes the reply and sends. */
async function pairOnScreens(a: Page, b: Page, code?: string) {
  await a.getByRole('button', { name: 'Start pairing' }).click()
  const offer = a.getByRole('textbox', { name: 'Invitation (copy it to the other device)' })
  await expect(offer).not.toHaveValue('')
  const shown = (await a.getByText(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{5}$/).textContent()) ?? ''

  await b.getByRole('radio', { name: 'Receives them' }).check()
  await b.getByRole('textbox', { name: 'Pairing code' }).fill(code ?? shown)
  await b
    .getByRole('textbox', { name: 'Invitation (copy it to the other device)' })
    .fill(resolveMdns(await offer.inputValue()))
  await b.getByRole('button', { name: 'Join' }).click()
  const reply = b.getByRole('textbox', { name: 'Reply (copy it back to the first device)' })
  await expect(reply).not.toHaveValue('')

  await a.getByRole('textbox', { name: 'Reply from the other device' }).fill(resolveMdns(await reply.inputValue()))
  await a.getByRole('button', { name: 'Send backups' }).click()
}

test('the Pair screen pairs two devices of this build quantum-resistantly, its KEM worker under the app’s CSP', async ({
  browser,
}) => {
  const { a, b, problems, workers, close } = await pairScreens(browser)
  await pairOnScreens(a, b)
  await expect(a.getByRole('status')).toHaveText('0 backups sent.')
  await expect(b.getByRole('status')).toHaveText(/^0 backups received/)
  for (const page of [a, b]) {
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(page.getByTestId('pair-classical')).toHaveCount(0)
  }
  expect(workers.filter((url) => /\/assets\/kem\.worker-[\w-]+\.js$/.test(url))).toHaveLength(2)
  expect(problems).toEqual([])
  await close()
})

test('the Pair screen says, in words, why a pairing with the wrong code stopped', async ({ browser }) => {
  const { a, b, problems, close } = await pairScreens(browser)
  await pairOnScreens(a, b, 'ZZZZ-ZZZZ-ZZZZZ')
  const why = /doesn’t have the same pairing code|left before pairing finished/
  await expect(a.getByRole('alert')).toHaveText(why)
  await expect(b.getByRole('alert')).toHaveText(why)
  await expect(a.getByRole('status')).toHaveCount(0)
  await expect(b.getByRole('status')).toHaveCount(0)
  expect(problems).toEqual([])
  await close()
})
