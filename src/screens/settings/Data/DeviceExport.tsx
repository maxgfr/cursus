import { useState } from 'react'
import { PASSPHRASE_MIN_LENGTH } from '../../../core/crypto/keyring'
import { useT } from '../../../i18n/react.tsx'
import { Field } from '../../../ui/components/Field.tsx'
import { SwitchRow } from '../../../ui/components/Switch.tsx'

/**
 * What an export takes along beside the library: nothing, or what this device alone keeps (conversations, AI keys,
 * connected backups), encrypted with a password typed twice, since a typo would lock it for good.
 */
export function useDeviceExport() {
  const [on, setOn] = useState(false)
  const [password, setPassword] = useState('')
  const [again, setAgain] = useState('')
  const [tried, setTried] = useState(false)
  const short = password.length < PASSPHRASE_MIN_LENGTH
  const different = password !== again
  return {
    on,
    password,
    again,
    tried,
    short,
    different,
    setOn: (next: boolean) => {
      setOn(next)
      setPassword('')
      setAgain('')
      setTried(false)
    },
    setPassword,
    setAgain,
    /** The password of the export, `undefined` for a library alone, or null when the fields are not right yet. */
    take(): string | undefined | null {
      if (!on) return undefined
      setTried(true)
      return short || different ? null : password
    },
  }
}

export function DeviceExportFields({ state }: { state: ReturnType<typeof useDeviceExport> }) {
  const t = useT()
  return (
    <>
      <SwitchRow
        label={t('settings.deviceExport')}
        hint={t('settings.deviceExportHint')}
        checked={state.on}
        onChange={state.setOn}
      />
      {state.on && (
        <>
          <Field
            label={t('settings.devicePassword')}
            hint={t('settings.devicePasswordHint')}
            type="password"
            autoComplete="new-password"
            value={state.password}
            onChange={(e) => state.setPassword(e.target.value)}
            error={state.tried && state.short ? t('sync.sealTooShort', { count: PASSPHRASE_MIN_LENGTH }) : undefined}
          />
          <Field
            label={t('settings.guardAgain')}
            type="password"
            autoComplete="new-password"
            value={state.again}
            onChange={(e) => state.setAgain(e.target.value)}
            error={state.tried && !state.short && state.different ? t('settings.guardMismatch') : undefined}
          />
        </>
      )}
    </>
  )
}
