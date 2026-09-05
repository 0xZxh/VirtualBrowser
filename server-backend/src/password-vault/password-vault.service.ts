import {
  Injectable,
  ServiceUnavailableException,
  BadRequestException
} from '@nestjs/common'
import { UserRecord } from '../users/user.types'
import { PasswordVaultStore } from './password-vault.store'
import {
  VaultEntry,
  decryptEntries,
  encryptEntries,
  isVaultConfigured,
  newDek,
  newEntryId,
  normalizeOrigin,
  unwrapDek,
  wrapDek
} from './vault-crypto'

export type VaultEntryInput = {
  id?: string
  origin?: string
  username?: string
  password?: string
}

@Injectable()
export class PasswordVaultService {
  private readonly store = new PasswordVaultStore()

  assertConfigured(): void {
    if (!isVaultConfigured()) {
      throw new ServiceUnavailableException({
        code: 503,
        message: '密码保险库未配置：请设置环境变量 PASSWORD_VAULT_MASTER_KEY（32 字节 base64）'
      })
    }
  }

  getStatus(): { configured: boolean } {
    return { configured: isVaultConfigured() }
  }

  getEntries(tenantId: string, envId: string): VaultEntry[] {
    this.assertConfigured()
    const record = this.store.get(tenantId, envId)
    if (!record) return []
    const dek = unwrapDek(record.wrappedDek)
    return decryptEntries(dek, record.iv, record.ciphertext)
  }

  putEntries(
    user: UserRecord,
    envId: string,
    inputs: VaultEntryInput[]
  ): { entries: VaultEntry[] } {
    this.assertConfigured()
    const entries = this.normalizeInputs(inputs)
    this.persist(user, envId, entries)
    return { entries }
  }

  patchEntry(
    user: UserRecord,
    envId: string,
    input: VaultEntryInput
  ): { entries: VaultEntry[] } {
    this.assertConfigured()
    const origin = normalizeOrigin(String(input.origin || ''))
    const username = String(input.username || '').trim()
    const password = String(input.password ?? '')
    if (!origin || !username) {
      throw new BadRequestException({ code: 400, message: 'origin 与 username 必填' })
    }
    if (!password) {
      throw new BadRequestException({ code: 400, message: 'password 必填' })
    }
    const existing = this.getEntries(user.tenantId, envId)
    const now = new Date().toISOString()
    const idx = existing.findIndex(
      (e) => e.origin === origin && e.username === username
    )
    if (idx >= 0) {
      existing[idx] = {
        ...existing[idx],
        password,
        updatedAt: now
      }
    } else {
      existing.push({
        id: newEntryId(),
        origin,
        username,
        password,
        updatedAt: now
      })
    }
    this.persist(user, envId, existing)
    return { entries: existing }
  }

  clear(user: UserRecord, envId: string): { ok: true } {
    this.assertConfigured()
    this.store.delete(user.tenantId, envId)
    return { ok: true }
  }

  rotate(user: UserRecord, envId: string): { entries: VaultEntry[] } {
    this.assertConfigured()
    const entries = this.getEntries(user.tenantId, envId)
    this.persist(user, envId, entries)
    return { entries }
  }

  private normalizeInputs(inputs: VaultEntryInput[]): VaultEntry[] {
    if (!Array.isArray(inputs)) {
      throw new BadRequestException({ code: 400, message: 'entries 必须为数组' })
    }
    const now = new Date().toISOString()
    const out: VaultEntry[] = []
    const seen = new Set<string>()
    for (const raw of inputs) {
      if (!raw || typeof raw !== 'object') continue
      const origin = normalizeOrigin(String(raw.origin || ''))
      const username = String(raw.username || '').trim()
      const password = String(raw.password ?? '')
      if (!origin || !username || !password) continue
      const key = `${origin}|${username}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        id: String(raw.id || newEntryId()),
        origin,
        username,
        password,
        updatedAt: now
      })
    }
    return out
  }

  private persist(user: UserRecord, envId: string, entries: VaultEntry[]): void {
    const dek = newDek()
    const { iv, ciphertext } = encryptEntries(dek, entries)
    this.store.save({
      tenantId: user.tenantId,
      envId: String(envId),
      version: 1,
      wrappedDek: wrapDek(dek),
      ciphertext,
      iv,
      updatedAt: new Date().toISOString(),
      updatedBy: String(user.id || user.username || '')
    })
  }
}
