/**
 * 本机 Password Sync 桥：仅监听 127.0.0.1，把扩展请求代理到云端 Password Vault。
 * 日志禁止打印 password / 明文 entries。
 */
const http = require('http')
const crypto = require('crypto')
const { URL } = require('url')
const cloudSync = require('./cloud-sync')
const { logNative, warnNative } = require('./file-logger')

/** @type {import('http').Server | null} */
let server = null
/** @type {number} */
let listenPort = 0

/**
 * sessionKey -> { envId, token, createdAt }
 * @type {Map<string, { envId: string, token: string, createdAt: number }>}
 */
const sessions = new Map()

const SESSION_TTL_MS = 24 * 60 * 60 * 1000
/** envId -> 上次记下的 status:entryCount，状态没变就不再刷日志 */
const lastBridgeGetLog = new Map()

function pruneSessions() {
  const now = Date.now()
  for (const [key, val] of sessions) {
    if (!val || now - (val.createdAt || 0) > SESSION_TTL_MS) {
      sessions.delete(key)
    }
  }
}

function createSessionKey() {
  return crypto.randomBytes(24).toString('hex')
}

/**
 * @param {string} envId
 * @param {string} token
 * @returns {Promise<{ sessionKey: string, bridgeUrl: string, port: number }>}
 */
async function registerEnvSession(envId, token) {
  pruneSessions()
  const id = String(envId)
  for (const [key, val] of sessions) {
    if (val && String(val.envId) === id) sessions.delete(key)
  }
  const sessionKey = createSessionKey()
  sessions.set(sessionKey, {
    envId: id,
    token: String(token || ''),
    createdAt: Date.now()
  })
  const port = await ensureStarted()
  return {
    sessionKey,
    bridgeUrl: `http://127.0.0.1:${port}`,
    port
  }
}

function getSession(sessionKey) {
  pruneSessions()
  const s = sessions.get(String(sessionKey || ''))
  if (!s || !s.token) return null
  return s
}

function sendJson(res, status, body) {
  const raw = JSON.stringify(body || {})
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(raw),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-VB-Session-Key',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  })
  res.end(raw)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > 256 * 1024) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

async function proxyGetEntries(session, preferOrigin) {
  const apiPath = `/api/environments/${encodeURIComponent(session.envId)}/password-vault`
  const url = `${cloudSync.getCloudApiBase()}${apiPath}`
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${session.token}` }
  })
  if (res.status === 503) {
    return { status: 503, body: { ok: false, message: '云端密码库未启用（PASSWORD_VAULT_MASTER_KEY）' } }
  }
  if (!res.ok) {
    return { status: res.status, body: { ok: false, message: `vault http ${res.status}` } }
  }
  const json = await res.json().catch(() => ({}))
  let entries = (json && json.data && json.data.entries) || []
  if (!Array.isArray(entries)) entries = []
  if (preferOrigin) {
    const origin = String(preferOrigin)
    const matched = entries.filter(e => e && e.origin === origin)
    if (matched.length) entries = matched
  }
  // 返回给扩展填表需要明文；仅本机环回
  return { status: 200, body: { ok: true, entries } }
}

async function proxyUpsert(session, entry) {
  const apiPath = `/api/environments/${encodeURIComponent(session.envId)}/password-vault`
  const url = `${cloudSync.getCloudApiBase()}${apiPath}`
  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${session.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      origin: entry.origin,
      username: entry.username,
      password: entry.password
    })
  })
  if (res.status === 503) {
    return { status: 503, body: { ok: false, message: '云端密码库未启用（PASSWORD_VAULT_MASTER_KEY）' } }
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    return {
      status: res.status,
      body: { ok: false, message: text || `vault http ${res.status}` }
    }
  }
  return { status: 200, body: { ok: true, origin: entry.origin } }
}

function handleRequest(req, res) {
  if (req.method === 'OPTIONS') {
    sendJson(res, 204, {})
    return
  }

  const host = String(req.headers.host || '')
  if (!host.startsWith('127.0.0.1') && !host.startsWith('localhost')) {
    sendJson(res, 403, { ok: false, message: 'forbidden host' })
    return
  }

  let url
  try {
    url = new URL(req.url || '/', `http://127.0.0.1`)
  } catch {
    sendJson(res, 400, { ok: false, message: 'bad url' })
    return
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, { ok: true, port: listenPort })
    return
  }

  ;(async () => {
    if (req.method === 'GET' && url.pathname === '/vault/entries') {
      const sessionKey =
        url.searchParams.get('sessionKey') || req.headers['x-vb-session-key'] || ''
      const envId = url.searchParams.get('envId') || ''
      const session = getSession(sessionKey)
      if (!session) {
        sendJson(res, 401, { ok: false, message: 'invalid session' })
        return
      }
      if (envId && String(envId) !== String(session.envId)) {
        sendJson(res, 403, { ok: false, message: 'env mismatch' })
        return
      }
      const result = await proxyGetEntries(session, url.searchParams.get('origin') || '')
      const entryCount =
        (result.body && result.body.entries && result.body.entries.length) || 0
      const sig = `${result.status}:${entryCount}`
      const prevSig = lastBridgeGetLog.get(String(session.envId))
      if (result.status >= 400 || prevSig !== sig) {
        lastBridgeGetLog.set(String(session.envId), sig)
        logNative('password-sync.bridge.get', {
          envId: session.envId,
          status: result.status,
          entryCount
        })
      }
      sendJson(res, result.status, result.body)
      return
    }

    if (req.method === 'POST' && url.pathname === '/vault/upsert') {
      const body = await readBody(req)
      const sessionKey = body.sessionKey || req.headers['x-vb-session-key'] || ''
      const session = getSession(sessionKey)
      if (!session) {
        sendJson(res, 401, { ok: false, message: 'invalid session' })
        return
      }
      if (body.envId && String(body.envId) !== String(session.envId)) {
        sendJson(res, 403, { ok: false, message: 'env mismatch' })
        return
      }
      const origin = String(body.origin || '').trim()
      const username = String(body.username || '').trim()
      const password = String(body.password || '')
      if (!origin || !username || !password) {
        sendJson(res, 400, { ok: false, message: 'origin/username/password required' })
        return
      }
      const result = await proxyUpsert(session, { origin, username, password })
      logNative('password-sync.bridge.upsert', {
        envId: session.envId,
        origin,
        status: result.status,
        ok: !!(result.body && result.body.ok)
      })
      sendJson(res, result.status, result.body)
      return
    }

    sendJson(res, 404, { ok: false, message: 'not found' })
  })().catch(err => {
    warnNative('password-sync.bridge error', {
      error: err && err.message ? err.message : String(err)
    })
    sendJson(res, 500, { ok: false, message: 'internal error' })
  })
}

/** @type {Promise<number> | null} */
let startingPromise = null

/**
 * @returns {Promise<number>}
 */
function ensureStarted() {
  if (server && listenPort) return Promise.resolve(listenPort)
  if (startingPromise) return startingPromise

  startingPromise = new Promise((resolve, reject) => {
    server = http.createServer(handleRequest)
    server.once('error', err => {
      startingPromise = null
      server = null
      listenPort = 0
      warnNative('password-sync.bridge.server-error', {
        error: err && err.message ? err.message : String(err)
      })
      reject(err)
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      listenPort = addr && typeof addr === 'object' ? addr.port : 0
      logNative('password-sync.bridge.listen', { port: listenPort })
      if (!listenPort) {
        startingPromise = null
        reject(new Error('password-sync bridge failed to bind port'))
        return
      }
      resolve(listenPort)
    })
  })

  return startingPromise
}

function getBridgeUrl() {
  if (!listenPort) return ''
  return `http://127.0.0.1:${listenPort}`
}

function stopBridge() {
  if (server) {
    try {
      server.close()
    } catch (_) {
      /* ignore */
    }
  }
  server = null
  listenPort = 0
  startingPromise = null
  sessions.clear()
}

module.exports = {
  ensureStarted,
  registerEnvSession,
  getBridgeUrl,
  stopBridge
}
