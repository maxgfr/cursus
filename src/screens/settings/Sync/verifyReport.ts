import type { EngineDestStatus } from '../../../core/sync/status'
import type { Translate } from '../../../i18n/index.ts'

export interface VerifyReport {
  tone: 'ok' | 'warn' | 'bad'
  text: string
}

/**
 * What « Verify » says once done; `after` is where the destination stands then. A destination that could not be read
 * (its passphrase not given here, paused…) reports nothing damaged: it is never said to be intact.
 */
export function verifyReport(
  t: Translate,
  r: { corrupt: number; repaired: number },
  after: Pick<EngineDestStatus, 'state' | 'reason'> | undefined,
): VerifyReport {
  if (after?.state === 'needs-passphrase') return { tone: 'bad', text: t('sync.statePassphrase') }
  if (after?.reason === 'workspace') return { tone: 'bad', text: t('sync.stateWorkspace') }
  if (after?.state === 'paused') return { tone: 'warn', text: t('sync.statePaused') }
  if (after?.reason === 'seal-unknown') return { tone: 'bad', text: t('sync.errUnavailable') }
  if (r.corrupt > 0) return { tone: 'bad', text: t('sync.verifyCorrupt', { count: r.corrupt }) }
  if (r.repaired > 0) return { tone: 'warn', text: t('sync.verifyRepaired', { count: r.repaired }) }
  return { tone: 'ok', text: t('sync.verifyOk') }
}
