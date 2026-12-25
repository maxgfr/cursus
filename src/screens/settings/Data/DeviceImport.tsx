import { type FormEvent, useState } from 'react'
import { useT } from '../../../i18n/react.tsx'
import { Button } from '../../../ui/components/Button.tsx'
import { Field } from '../../../ui/components/Field.tsx'
import styles from '../Sync/settings.module.css'

/** Asks for the password of a backup file that also carries what another device keeps outside the library. */
export function DeviceImport({
  onOpen,
  onSkip,
  busy,
}: {
  /** False when the password does not open it. */
  onOpen: (password: string) => Promise<boolean>
  onSkip: () => void
  busy: boolean
}) {
  const t = useT()
  const [password, setPassword] = useState('')
  const [wrong, setWrong] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setWrong(!(await onOpen(password)))
  }
  return (
    <form className={styles.section} onSubmit={(e) => void submit(e)} aria-labelledby="data-device-import">
      <h3 id="data-device-import" className={styles.sectionTitle}>
        {t('settings.deviceImportTitle')}
      </h3>
      <p className={styles.prose}>{t('settings.deviceImportBody')}</p>
      <Field
        label={t('settings.devicePassword')}
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={(e) => {
          setPassword(e.target.value)
          setWrong(false)
        }}
        error={wrong ? t('settings.guardWrong') : undefined}
      />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" loading={busy} disabled={password === ''}>
          {t('settings.deviceRestore')}
        </Button>
        <Button onClick={onSkip} disabled={busy}>
          {t('settings.deviceSkip')}
        </Button>
      </div>
    </form>
  )
}
