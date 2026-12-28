import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Link } from 'wouter'
import { paths } from '../../app/routes.ts'
import { useWorkspace, useWorkspaceData } from '../../app/workspaceContext.tsx'
import { cardWritingOf, MAX_CARD_INSTRUCTIONS } from '../../core/ai/cardWriting'
import type { CardAnswers } from '../../core/contracts/workspace'
import { useT } from '../../i18n/react.tsx'
import shared from '../../screens/Understand/shared/ai.module.css'
import { Segmented } from '../components/Segmented.tsx'

/** What is typed is kept once it rests this long, and in any case when the field is left. */
const KEEP_AFTER_MS = 500

/**
 * The form of the answers on the cards the AI writes: one choice for the app, wherever it is offered. `onLeave`:
 * offered away from the settings, it links to them, and what holds it closes.
 */
export function CardAnswersChoice({ onSaved, onLeave }: { onSaved?: () => void; onLeave?: () => void }) {
  const t = useT()
  const ws = useWorkspace()
  const { answers, instructions } = useWorkspaceData(['prefs'], (w) => cardWritingOf(w.prefs))
  return (
    <div className={shared.tight}>
      <Segmented<CardAnswers>
        label={t('ai.cardAnswers')}
        value={answers}
        onChange={(v) => {
          ws.prefs.set('cardAnswers', v)
          onSaved?.()
        }}
        options={[
          { value: 'short', label: t('ai.cardAnswersShort') },
          { value: 'bullets', label: t('ai.cardAnswersBullets') },
        ]}
      />
      <p className={shared.hint}>
        {answers === 'bullets' ? t('ai.cardAnswersBulletsHint') : t('ai.cardAnswersShortHint')}
        {onLeave !== undefined && (
          <>
            {instructions !== '' ? ` ${t('ai.cardInstructionsActive')}` : ''}{' '}
            <Link href={paths.settingsAi} onClick={onLeave}>
              {t('ai.cardWritingChange')}
            </Link>
          </>
        )}
      </p>
    </div>
  )
}

/** How the AI writes cards: the form of the answers, and the student's own instructions. Synced. */
export function CardWritingSettings() {
  const t = useT()
  const ws = useWorkspace()
  const id = useId()
  const stored = useWorkspaceData(['prefs'], (w) => w.prefs.get('cardInstructions'))
  const [text, setText] = useState(stored)
  const [saved, setSaved] = useState(false)
  /** What is typed and not written yet; null once it is. */
  const waiting = useRef<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  // Another device's change shows, unless something is being typed here.
  useEffect(() => {
    if (waiting.current === null) setText(stored)
  }, [stored])

  const keep = useCallback((): boolean => {
    clearTimeout(timer.current)
    const next = waiting.current
    waiting.current = null
    if (next === null || next === ws.prefs.get('cardInstructions')) return false
    ws.prefs.set('cardInstructions', next)
    return true
  }, [ws])
  useEffect(() => {
    // The app may be put away, or the screen left, before the text has rested.
    const put = () => void keep()
    document.addEventListener('visibilitychange', put)
    return () => {
      document.removeEventListener('visibilitychange', put)
      put()
    }
  }, [keep])

  return (
    <>
      <CardAnswersChoice onSaved={() => setSaved(true)} />
      <div className={shared.field}>
        <label className={shared.label} htmlFor={id}>
          {t('ai.cardInstructions')}
        </label>
        <textarea
          id={id}
          className={shared.textarea}
          rows={4}
          maxLength={MAX_CARD_INSTRUCTIONS}
          value={text}
          placeholder={t('ai.cardInstructionsPlaceholder')}
          aria-describedby={`${id}-hint`}
          onChange={(e) => {
            setText(e.target.value)
            setSaved(false)
            waiting.current = e.target.value
            clearTimeout(timer.current)
            timer.current = setTimeout(() => {
              if (keep()) setSaved(true)
            }, KEEP_AFTER_MS)
          }}
          onBlur={() => {
            if (keep()) setSaved(true)
          }}
        />
        <p id={`${id}-hint`} className={shared.hint}>
          {t('ai.cardInstructionsHint')}
        </p>
      </div>
      <p className={shared.success} role="status">
        {saved ? t('ai.cardWritingSaved') : ''}
      </p>
    </>
  )
}
