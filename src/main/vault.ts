import { safeStorage } from 'electron'
import type { Store } from './storage'
import type { State } from '../shared/types'

export class Vault {
  private volatile = ''
  private encrypted: string
  constructor(private store: Store) {
    this.encrypted = store.read<{ civitai?: string }>('credentials.json', {}).civitai || ''
  }
  get mode(): State['keyMode'] {
    return this.volatile ? 'memory' : this.encrypted ? 'stored' : 'none'
  }
  async read(): Promise<string> {
    if (!this.encrypted) return this.volatile
    try {
      return (await safeStorage.decryptStringAsync(Buffer.from(this.encrypted, 'base64'))).result
    } catch {
      throw Error('系统无法解密密钥。请解锁系统密钥库或在设置中重新填写。')
    }
  }
  async set(raw: string): Promise<void> {
    const key = raw.trim()
    if (key && !/^[!-~]{1,512}$/.test(key)) throw Error('API Key 含有无效字符。')
    let encrypted = ''
    if (
      key &&
      (await safeStorage.isAsyncEncryptionAvailable()) &&
      !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
    ) {
      encrypted = (await safeStorage.encryptStringAsync(key)).toString('base64')
    }
    this.store.write('credentials.json', { civitai: encrypted })
    this.encrypted = encrypted
    this.volatile = encrypted ? '' : key
  }
}
