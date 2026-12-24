import { expect, test } from 'bun:test'
import { device, fakeKeyring, fakeSealer, world } from '../../../core/sync/harness.test'
import type { Translate } from '../../../i18n/index.ts'
import { verifyReport } from './verifyReport.ts'

const t: Translate = (key) => key

test('verifying an encrypted backup before unlocking it asks for the passphrase, never says it is intact', async () => {
  const w = world()
  const a = await device(1, w.clock, { sealer: fakeSealer })
  const id = a.engine.addDest({ remote: w.remote(), keyring: await fakeKeyring('a'), sealed: true })
  a.ws.courses.create({ title: 'Bio' })
  await a.commit()
  await a.engine.round(id)
  const b = await device(2, w.clock, { sealer: fakeSealer })
  const ring = await fakeKeyring('a', false)
  b.engine.addDest({ remote: w.remote(), keyring: ring, sealed: true })
  const report = async () => {
    const r = await b.engine.verify(id)
    return verifyReport(t, r, b.engine.status().dests[0])
  }
  expect(await report()).toEqual({ tone: 'bad', text: 'sync.statePassphrase' })
  ring.unlock()
  expect(await report()).toEqual({ tone: 'ok', text: 'sync.verifyOk' })
})

test('a verified backup says what was damaged, what was sent again, or that all is intact', () => {
  const ok = { state: 'ok' as const }
  expect(verifyReport(t, { corrupt: 1, repaired: 0 }, ok)).toEqual({ tone: 'bad', text: 'sync.verifyCorrupt' })
  expect(verifyReport(t, { corrupt: 0, repaired: 2 }, ok)).toEqual({ tone: 'warn', text: 'sync.verifyRepaired' })
  expect(verifyReport(t, { corrupt: 0, repaired: 0 }, ok)).toEqual({ tone: 'ok', text: 'sync.verifyOk' })
  expect(verifyReport(t, { corrupt: 0, repaired: 0 }, { state: 'paused', reason: 'workspace' }).text).toBe(
    'sync.stateWorkspace',
  )
})
