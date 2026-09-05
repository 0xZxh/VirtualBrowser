import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'

const ALGO = 'aes-256-gcm'
const IV_LEN = 12

export type VaultEntry = {
  id: string
  origin: string
  username: string
  password: string
  updatedAt: string
}

export type VaultStoredRecord = {
  tenantId: string
  envId: string
  version: number
  wrappedDek: string
  ciphertext: string
  iv: string
  updatedAt: string
  updatedBy: string
}

function requireMasterKey(): Buffer {
  const raw = (process.env.PASSWORD_VAULT_MASTER_KEY || '').trim()
  if (!raw) {
    throw new Error('PASSWORD_VAULT_MASTER_KEY_MISSING')
  }
  let key: Buffer
  try {
    key = Buffer.from(raw, 'base64')
  } catch {
    throw new Error('PASSWORD_VAULT_MASTER_KEY_INVALID')
  }
  if (key.length !== 32) {
    throw new Error('PASSWORD_VAULT_MASTER_KEY_INVALID')
  }
  return key
}

export function isVaultConfigured(): boolean {
  try {
    requireMasterKey()
    return true
  } catch {
    return false
  }
}

function aesGcmEncrypt(key: Buffer, plaintext: Buffer): { iv: Buffer; ciphertext: Buffer; tag: Buffer } {
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv(ALGO, key, iv)
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return { iv, ciphertext: enc, tag }
}

function aesGcmDecrypt(key: Buffer, iv: Buffer, ciphertext: Buffer, tag: Buffer): Buffer {
  const decipher = createDecipheriv(ALGO, key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/** Pack ciphertext||tag for storage */
function packCt(ciphertext: Buffer, tag: Buffer): Buffer {
  return Buffer.concat([ciphertext, tag])
}

function unpackCt(packed: Buffer): { ciphertext: Buffer; tag: Buffer } {
  if (packed.length < 16) throw new Error('VAULT_CIPHERTEXT_CORRUPT')
  return {
    ciphertext: packed.subarray(0, packed.length - 16),
    tag: packed.subarray(packed.length - 16)
  }
}

export function wrapDek(dek: Buffer): string {
  const mk = requireMasterKey()
  const { iv, ciphertext, tag } = aesGcmEncrypt(mk, dek)
  return Buffer.concat([iv, packCt(ciphertext, tag)]).toString('base64')
}

export function unwrapDek(wrappedDek: string): Buffer {
  const mk = requireMasterKey()
  const buf = Buffer.from(wrappedDek, 'base64')
  if (buf.length < IV_LEN + 16 + 1) throw new Error('VAULT_WRAPPED_DEK_CORRUPT')
  const iv = buf.subarray(0, IV_LEN)
  const { ciphertext, tag } = unpackCt(buf.subarray(IV_LEN))
  return aesGcmDecrypt(mk, iv, ciphertext, tag)
}

export function encryptEntries(dek: Buffer, entries: VaultEntry[]): { iv: string; ciphertext: string } {
  const plain = Buffer.from(JSON.stringify(entries), 'utf8')
  const { iv, ciphertext, tag } = aesGcmEncrypt(dek, plain)
  return {
    iv: iv.toString('base64'),
    ciphertext: packCt(ciphertext, tag).toString('base64')
  }
}

export function decryptEntries(dek: Buffer, ivB64: string, ciphertextB64: string): VaultEntry[] {
  const iv = Buffer.from(ivB64, 'base64')
  const packed = Buffer.from(ciphertextB64, 'base64')
  const { ciphertext, tag } = unpackCt(packed)
  const plain = aesGcmDecrypt(dek, iv, ciphertext, tag)
  const parsed = JSON.parse(plain.toString('utf8'))
  if (!Array.isArray(parsed)) return []
  return parsed.filter(
    (e) => e && typeof e === 'object' && typeof e.origin === 'string' && typeof e.username === 'string'
  ) as VaultEntry[]
}

export function newDek(): Buffer {
  return randomBytes(32)
}

export function newEntryId(): string {
  return randomBytes(16).toString('hex')
}

export function normalizeOrigin(raw: string): string {
  const s = String(raw || '').trim()
  if (!s) return ''
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`)
    return u.origin
  } catch {
    return s.replace(/\/$/, '')
  }
}
