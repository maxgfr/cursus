import { useEffect, useRef, useState } from 'react'
import { paths } from '../../../app/routes.ts'
import type { PeerLink, RtcEnv } from '../../../core/sync/p2p/pairing'
import { PairingError, type PairingErrorCode } from '../../../core/sync/p2p/pairingError'
import { SignalError } from '../../../core/sync/p2p/signal'
import type { Key, Translate } from '../../../i18n/index.ts'
import { useT } from '../../../i18n/react.tsx'
import { Button } from '../../../ui/components/Button.tsx'
import { Field } from '../../../ui/components/Field.tsx'
import { Segmented } from '../../../ui/components/Segmented.tsx'
import { Screen } from '../../../ui/shell/Screen.tsx'
import { noteError } from '../Diagnostic/recent.ts'
import { useAction, useDestinations } from '../Sync/hooks.tsx'
import { attach, type DestRecord, saveRecord, syncNow, vault } from '../Sync/registry.ts'
import styles from '../Sync/settings.module.css'

type Role = 'host' | 'guest'

/** The browser's WebRTC and the post-quantum KEM in its worker, loaded with the pairing code (never with the page). */
async function env(): Promise<RtcEnv> {
  const { workerKem } = await import('../../../app/pairingKem')
  return { RTCPeerConnection, kem: workerKem }
}

const PAIRING_ERRORS = {
  'code-format': 'sync.pairErrCodeFormat',
  signal: 'sync.pairErrSignal',
  open: 'sync.pairErrOpen',
  closed: 'sync.pairErrClosed',
  'code-mismatch': 'sync.pairErrCodeMismatch',
  protocol: 'sync.pairErrProtocol',
  timeout: 'sync.pairErrTimeout',
  'kem-unavailable': 'sync.pairErrKemUnavailable',
  'peer-kem-unavailable': 'sync.pairErrPeerKemUnavailable',
} as const satisfies Record<PairingErrorCode, Key>

/** Why a pairing stopped, in the user's language; null for any other failure (the generic message says it). */
function pairingErrorText(t: Translate, e: unknown): string | null {
  if (e instanceof PairingError) return t(PAIRING_ERRORS[e.code])
  if (e instanceof SignalError) return t('sync.pairErrSignal')
  return null
}

/** Secrets a destination record points to (OAuth grants), handed over with it. */
const secretNames = (r: DestRecord): string[] =>
  r.kind === 'gdrive' || r.kind === 'dropbox' || r.kind === 'onedrive' ? [r.secretName] : []

function isRecord(x: unknown): x is DestRecord {
  return typeof x === 'object' && x !== null && 'kind' in x && 'id' in x && 'label' in x
}

export default function PairSettings() {
  const t = useT()
  const { rt, engine, scheduler, records, reload } = useDestinations()
  const { busy, error, setError, run } = useAction()
  const [role, setRole] = useState<Role>('host')
  const [code, setCode] = useState('')
  const [offer, setOffer] = useState('')
  const [answer, setAnswer] = useState('')
  const [done, setDone] = useState<string | null>(null)
  /** Set once linked to a device on an earlier build: that pairing has no post-quantum protection. */
  const [classical, setClassical] = useState(false)
  const host = useRef<{ complete(answer: string): Promise<PeerLink> } | null>(null)
  const link = useRef<PeerLink | null>(null)

  useEffect(() => () => link.current?.close(), [])

  const reset = (r: Role) => {
    setRole(r)
    setCode('')
    setOffer('')
    setAnswer('')
    setDone(null)
    setClassical(false)
    host.current = null
  }

  /** Runs a pairing step; a pairing failure gets its own message, the rest the generic one. */
  const pairingStep = (name: string, fn: () => Promise<void>) =>
    run(name, async () => {
      try {
        await fn()
      } catch (e) {
        const text = pairingErrorText(t, e)
        if (text === null) throw e
        noteError('sync', e)
        setError(text)
      }
    })

  const linked = (l: PeerLink) => {
    link.current = l
    setClassical(!l.quantumResistant)
  }

  const start = () =>
    pairingStep('start', async () => {
      const { hostPairing, newPairingCode } = await import('../../../core/sync/p2p/pairing')
      const c = newPairingCode()
      const h = await hostPairing(await env(), c)
      host.current = h
      setCode(c)
      setOffer(h.offer)
    })

  const finishHost = () =>
    pairingStep('finish', async () => {
      if (!host.current) return
      const l = await host.current.complete(answer.trim())
      linked(l)
      const list = records ?? []
      const secrets: Record<string, unknown> = {}
      for (const r of list) for (const n of secretNames(r)) secrets[n] = await vault(rt).get(n)
      await l.sendBundle({ destinations: list, secrets })
      setDone(t('sync.pairSent', { count: list.length }))
    })

  const join = () =>
    pairingStep('join', async () => {
      const { joinPairing } = await import('../../../core/sync/p2p/pairing')
      const j = await joinPairing(await env(), code, offer.trim())
      setAnswer(j.answer)
      const l = await j.link
      linked(l)
      const bundle = await l.receiveBundle()
      const got = bundle.destinations.filter(isRecord)
      for (const [name, value] of Object.entries(bundle.secrets))
        if (value !== undefined) await vault(rt).set(name, value)
      for (const r of got) {
        await saveRecord(rt, r)
        if (engine) await attach(rt, engine, r)
      }
      reload()
      if (engine && scheduler) await syncNow(rt, engine, scheduler)
      setDone(t('sync.pairReceived', { count: got.length }))
    })

  return (
    <Screen title={t('sync.pairDevice')} back={paths.settings}>
      <div className={styles.stack}>
        <p className={styles.prose}>{t('sync.pairBody')}</p>
        <Segmented<Role>
          label={t('sync.pairRole')}
          value={role}
          onChange={reset}
          options={[
            { value: 'host', label: t('sync.pairHost') },
            { value: 'guest', label: t('sync.pairGuest') },
          ]}
        />

        {role === 'host' ? (
          <section className={styles.card} aria-label={t('sync.pairHost')}>
            {!offer ? (
              <div className={styles.actions}>
                <Button variant="primary" onClick={start} loading={busy === 'start'}>
                  {t('sync.pairStart')}
                </Button>
              </div>
            ) : (
              <>
                <p className={styles.label}>{t('sync.pairCode')}</p>
                <p className={styles.codeWord}>{code}</p>
                <label className={styles.section}>
                  <span className={styles.label}>{t('sync.pairOffer')}</span>
                  <textarea className={styles.textarea} readOnly value={offer} onFocus={(e) => e.target.select()} />
                </label>
                <label className={styles.section}>
                  <span className={styles.label}>{t('sync.pairAnswer')}</span>
                  <textarea className={styles.textarea} value={answer} onChange={(e) => setAnswer(e.target.value)} />
                </label>
                <div className={styles.actions}>
                  <Button
                    variant="primary"
                    onClick={finishHost}
                    loading={busy === 'finish'}
                    disabled={!answer.trim() || done !== null}
                  >
                    {t('sync.pairSend')}
                  </Button>
                </div>
              </>
            )}
          </section>
        ) : (
          <section className={styles.card} aria-label={t('sync.pairGuest')}>
            <Field
              label={t('sync.pairCode')}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <label className={styles.section}>
              <span className={styles.label}>{t('sync.pairOffer')}</span>
              <textarea className={styles.textarea} value={offer} onChange={(e) => setOffer(e.target.value)} />
            </label>
            <div className={styles.actions}>
              <Button
                variant="primary"
                onClick={join}
                loading={busy === 'join'}
                disabled={!code.trim() || !offer.trim() || answer !== ''}
              >
                {t('sync.pairJoin')}
              </Button>
            </div>
            {answer && (
              <label className={styles.section}>
                <span className={styles.label}>{t('sync.pairAnswerBack')}</span>
                <textarea className={styles.textarea} readOnly value={answer} onFocus={(e) => e.target.select()} />
              </label>
            )}
          </section>
        )}

        {done && (
          <p className={styles.ok} role="status">
            {done}
          </p>
        )}
        {classical && (
          <p className={styles.warn} role="note" data-testid="pair-classical">
            {t('sync.pairClassical')}
          </p>
        )}
        {error && (
          <p className={styles.bad} role="alert">
            {error}
          </p>
        )}
        <p className={styles.note}>{t('sync.pairPrivacy')}</p>
      </div>
    </Screen>
  )
}
