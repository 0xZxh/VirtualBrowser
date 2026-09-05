/**
 * Windows：从本机 Workers/{envId} 的 Chromium Login Data + Local State
 * 经 DPAPI 解出 AES key，解密 v10/v11 密码，匹配 homepage origin。
 * fail-soft；非 Windows 返回明确错误。日志禁止打印明文密码。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { execFileSync } = require('child_process')
const { logNative, warnNative } = require('./file-logger')

function normalizeOrigin(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`)
    return u.origin
  } catch {
    return ''
  }
}

function hostOf(raw) {
  try {
    const o = normalizeOrigin(raw)
    return o ? new URL(o).hostname.replace(/^www\./i, '') : ''
  } catch {
    return ''
  }
}

function tryRequireBetterSqlite3() {
  const candidates = [
    path.join(__dirname, '../../server-backend/node_modules/better-sqlite3'),
    path.join(__dirname, '../node_modules/better-sqlite3'),
    'better-sqlite3'
  ]
  for (const c of candidates) {
    try {
      // eslint-disable-next-line import/no-dynamic-require, global-require
      return require(c)
    } catch (_) {
      /* try next */
    }
  }
  return null
}

function copyToTemp(srcPath, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-login-'))
  const dest = path.join(dir, label || path.basename(srcPath))
  fs.copyFileSync(srcPath, dest)
  return { dir, dest }
}

function cleanupTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch (_) {
    /* ignore */
  }
}

/**
 * Local State os_crypt.encrypted_key → AES-256 key via DPAPI (CurrentUser).
 */
function unwrapChromeKeyWindows(localStatePath) {
  const raw = JSON.parse(fs.readFileSync(localStatePath, 'utf8'))
  const b64 = raw && raw.os_crypt && raw.os_crypt.encrypted_key
  if (!b64 || typeof b64 !== 'string') {
    throw new Error('Local State 缺少 os_crypt.encrypted_key')
  }
  const encryptedKey = Buffer.from(b64, 'base64')
  // Chromium prefixes with ASCII "DPAPI"
  if (encryptedKey.length < 5 || encryptedKey.subarray(0, 5).toString('ascii') !== 'DPAPI') {
    throw new Error('encrypted_key 非 DPAPI 前缀')
  }
  const dpapiBlob = encryptedKey.subarray(5)
  const blobB64 = dpapiBlob.toString('base64')
  const ps = `
Add-Type -AssemblyName System.Security
$bytes = [Convert]::FromBase64String('${blobB64}')
$plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
  $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($plain)
`.trim()
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', ps],
    { encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 }
  )
  const keyB64 = String(out || '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .pop()
  if (!keyB64) throw new Error('DPAPI 解包失败（空输出）')
  const key = Buffer.from(keyB64, 'base64')
  if (key.length !== 32) throw new Error(`DPAPI 解出的 key 长度异常: ${key.length}`)
  return key
}

/**
 * Decrypt Chromium password_value (v10 / v11 AES-GCM).
 */
function decryptPasswordBlob(aesKey, blob) {
  if (!blob || !Buffer.isBuffer(blob) || blob.length < 3 + 12 + 16) {
    return ''
  }
  const prefix = blob.subarray(0, 3).toString('utf8')
  if (prefix !== 'v10' && prefix !== 'v11') {
    // 极旧 DPAPI 直存：本模块不处理
    return ''
  }
  const nonce = blob.subarray(3, 15)
  const tag = blob.subarray(blob.length - 16)
  const ciphertext = blob.subarray(15, blob.length - 16)
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, nonce)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  } catch (_) {
    return ''
  }
}

function matchesHomepage(originUrl, homepageOrigin, homepageHost) {
  if (!originUrl) return false
  if (!homepageOrigin && !homepageHost) return true
  try {
    const u = new URL(originUrl)
    if (homepageOrigin && u.origin === homepageOrigin) return true
    if (homepageHost) {
      const h = u.hostname.replace(/^www\./i, '')
      return h === homepageHost || h.endsWith(`.${homepageHost}`)
    }
  } catch (_) {
    /* ignore */
  }
  return false
}

/**
 * @param {string} workerDir — Workers/{envId}
 * @param {{ homepage?: string }} [options]
 * @returns {{ ok: boolean, entries: Array<{origin,username,password}>, error?: string, reason?: string }}
 */
function exportLocalPasswordsFromWorker(workerDir, options = {}) {
  if (process.platform !== 'win32') {
    return {
      ok: false,
      entries: [],
      error: '仅支持 Windows（Chromium Login Data 使用 DPAPI）',
      reason: 'not-windows'
    }
  }

  const loginDataPath = path.join(workerDir, 'Default', 'Login Data')
  const localStatePath = path.join(workerDir, 'Local State')
  if (!fs.existsSync(loginDataPath)) {
    return { ok: false, entries: [], error: '未找到 Login Data（环境可能从未保存过密码）', reason: 'no-login-data' }
  }
  if (!fs.existsSync(localStatePath)) {
    return { ok: false, entries: [], error: '未找到 Local State', reason: 'no-local-state' }
  }

  const Database = tryRequireBetterSqlite3()
  if (!Database) {
    return {
      ok: false,
      entries: [],
      error: 'better-sqlite3 不可用（请确保 server-backend 已 npm install）',
      reason: 'no-sqlite'
    }
  }

  const homepageOrigin = normalizeOrigin(options.homepage || '')
  const homepageHost = hostOf(options.homepage || '')

  let tmpLogin = null
  try {
    const aesKey = unwrapChromeKeyWindows(localStatePath)
    tmpLogin = copyToTemp(loginDataPath, 'Login Data')
    const db = new Database(tmpLogin.dest, { readonly: true, fileMustExist: true })
    let rows
    try {
      rows = db
        .prepare(
          `SELECT origin_url, username_value, password_value
           FROM logins
           WHERE username_value IS NOT NULL AND username_value != ''
           ORDER BY date_last_used DESC`
        )
        .all()
    } finally {
      try {
        db.close()
      } catch (_) {
        /* ignore */
      }
    }

    const entries = []
    const seen = new Set()
    for (const row of rows || []) {
      const originUrl = String(row.origin_url || '')
      if (!matchesHomepage(originUrl, homepageOrigin, homepageHost)) continue
      const username = String(row.username_value || '').trim()
      if (!username) continue
      const blob = Buffer.isBuffer(row.password_value)
        ? row.password_value
        : Buffer.from(row.password_value || '')
      const password = decryptPasswordBlob(aesKey, blob)
      if (!password) continue
      const origin = normalizeOrigin(originUrl)
      const key = `${origin}|${username}`
      if (seen.has(key)) continue
      seen.add(key)
      entries.push({ origin, username, password })
    }

    logNative('login-data.export', {
      workerDir: path.basename(workerDir),
      matched: entries.length,
      homepageOrigin: homepageOrigin || null
    })
    return { ok: true, entries }
  } catch (err) {
    warnNative('login-data.export failed', {
      workerDir: path.basename(workerDir),
      error: err && err.message ? err.message : String(err)
    })
    return {
      ok: false,
      entries: [],
      error: err && err.message ? err.message : String(err),
      reason: 'export-error'
    }
  } finally {
    if (tmpLogin) cleanupTemp(tmpLogin.dir)
  }
}

module.exports = {
  exportLocalPasswordsFromWorker,
  normalizeOrigin,
  decryptPasswordBlob
}
