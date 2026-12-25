import { noteBackup } from '../../../app/lastBackup.ts'
import type { Runtime } from '../../../app/workspaceContext.tsx'
import type { SyncEngineImpl } from '../../../core/sync/engine'
import { download, exportBackup, fileStamp, workerArgon2id } from '../Sync/registry.ts'
import { saveFile } from './saveFile.ts'

/**
 * Exports the library as one .cursus file: downloaded, or handed to the share sheet (« Save to Files » on iPhone).
 * Null when the share sheet was dismissed; otherwise how many files the library refers to were left out.
 * With a password, the file also carries what this device keeps outside the library, encrypted with it.
 */
export async function saveBackupFile(
  rt: Runtime,
  engine: SyncEngineImpl,
  share: boolean,
  password?: string,
): Promise<{ missingFiles: number } | null> {
  const { CURSUS_EXT, CURSUS_MIME } = await import('../../../core/sync/providers/zip')
  await rt.saveAll()
  const device = async (secret: string) => {
    const { readDeviceState, sealDeviceState } = await import('../../../core/storage/deviceState')
    return sealDeviceState(await readDeviceState(rt.store), secret, { rng: rt.rng, argon2id: workerArgon2id })
  }
  const { bytes, missingFiles } = await exportBackup(
    rt,
    engine,
    password === undefined ? undefined : () => device(password),
  )
  const name = `cursus-${fileStamp(rt.clock.now())}${CURSUS_EXT}`
  if (share) {
    if ((await saveFile(bytes, name, CURSUS_MIME)) === 'cancelled') return null
  } else download(bytes, name, CURSUS_MIME)
  await noteBackup(rt.store, rt.clock.now())
  return { missingFiles }
}
