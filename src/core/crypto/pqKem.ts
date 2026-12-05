import { kemDecapsulate, kemEncapsulate, kemKeygen } from 'pqbox'
import { type Kem, KemError } from './kem'

/**
 * The `pqbox-max` KEM through pqbox (WebAssembly, instantiated when this module loads). The app only loads it in
 * `src/workers/kem.worker.ts`, never on the page; tests call it directly. pqbox reads `pqbox-max` objects only, so a
 * key or ciphertext of another suite is refused.
 */

const invalid = (e: unknown): KemError =>
  new KemError('invalid', `pqbox refused the KEM input (${e instanceof Error ? e.message : String(e)})`, { cause: e })

export const pqKem: Kem = {
  async keygen() {
    const { publicKey, secretKey } = kemKeygen('pqbox-max')
    let used = false
    return {
      publicKey,
      async decapsulate(ciphertext) {
        if (used) throw new KemError('invalid', 'This decapsulation key was already used')
        used = true
        try {
          return kemDecapsulate(secretKey, ciphertext)
        } catch (e) {
          throw invalid(e)
        } finally {
          secretKey.fill(0)
        }
      },
      dispose() {
        used = true
        secretKey.fill(0)
      },
    }
  },
  async encapsulate(publicKey) {
    try {
      return kemEncapsulate(publicKey)
    } catch (e) {
      throw invalid(e)
    }
  },
}
