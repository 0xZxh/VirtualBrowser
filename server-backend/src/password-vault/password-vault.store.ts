import * as fs from 'fs'
import * as path from 'path'
import { VaultStoredRecord } from './vault-crypto'

export class PasswordVaultStore {
  private readonly root: string

  constructor() {
    const baseDir = process.env.DATA_DIR || path.join(process.cwd(), 'data')
    this.root = path.join(baseDir, 'password-vaults')
  }

  private filePath(tenantId: string, envId: string): string {
    return path.join(this.root, tenantId, `${envId}.json`)
  }

  get(tenantId: string, envId: string): VaultStoredRecord | null {
    const file = this.filePath(tenantId, envId)
    if (!fs.existsSync(file)) return null
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!raw || typeof raw !== 'object') return null
      return raw as VaultStoredRecord
    } catch {
      return null
    }
  }

  save(record: VaultStoredRecord): void {
    const dir = path.join(this.root, record.tenantId)
    fs.mkdirSync(dir, { recursive: true })
    const file = this.filePath(record.tenantId, record.envId)
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(record), 'utf8')
    fs.renameSync(tmp, file)
  }

  delete(tenantId: string, envId: string): boolean {
    const file = this.filePath(tenantId, envId)
    if (!fs.existsSync(file)) return false
    fs.unlinkSync(file)
    return true
  }
}
