/**
 * Password Sync — background service worker.
 * Talks to local vault bridge (127.0.0.1); never logs passwords.
 */

let cachedConfig = null

async function loadConfig() {
  if (cachedConfig && cachedConfig.enabled) return cachedConfig
  try {
    const url = chrome.runtime.getURL('config.json')
    const res = await fetch(url)
    const cfg = await res.json()
    cachedConfig = cfg && typeof cfg === 'object' ? cfg : null
  } catch (err) {
    console.warn('[password-sync] load config failed', err && err.message ? err.message : err)
    cachedConfig = null
  }
  return cachedConfig
}

function bridgeHeaders(sessionKey) {
  return {
    'Content-Type': 'application/json',
    'X-VB-Session-Key': String(sessionKey || '')
  }
}

async function upsertCredential(payload) {
  const cfg = await loadConfig()
  if (!cfg || !cfg.enabled || !cfg.bridgeUrl || !cfg.envId || !cfg.sessionKey) {
    return { ok: false, reason: 'not-configured' }
  }
  const origin = String(payload.origin || '').trim()
  const username = String(payload.username || '').trim()
  const password = String(payload.password || '')
  if (!origin || !username || !password) {
    return { ok: false, reason: 'invalid-payload' }
  }
  try {
    const res = await fetch(`${String(cfg.bridgeUrl).replace(/\/$/, '')}/vault/upsert`, {
      method: 'POST',
      headers: bridgeHeaders(cfg.sessionKey),
      body: JSON.stringify({
        envId: cfg.envId,
        sessionKey: cfg.sessionKey,
        origin,
        username,
        password
      })
    })
    let body = null
    try {
      body = await res.json()
    } catch (_) {
      body = null
    }
    if (res.status === 503) {
      return { ok: false, reason: 'vault-not-configured', message: body && body.message }
    }
    if (!res.ok) {
      return {
        ok: false,
        reason: `http-${res.status}`,
        message: body && body.message
      }
    }
    return { ok: true, origin }
  } catch (err) {
    return {
      ok: false,
      reason: 'network',
      message: err && err.message ? err.message : String(err)
    }
  }
}

async function fetchEntries(preferOrigin) {
  const cfg = await loadConfig()
  if (!cfg || !cfg.enabled || !cfg.bridgeUrl || !cfg.envId || !cfg.sessionKey) {
    return { ok: false, reason: 'not-configured', entries: [] }
  }
  try {
    const q = new URLSearchParams({
      envId: cfg.envId,
      sessionKey: cfg.sessionKey
    })
    if (preferOrigin) q.set('origin', preferOrigin)
    const res = await fetch(
      `${String(cfg.bridgeUrl).replace(/\/$/, '')}/vault/entries?${q.toString()}`,
      { headers: bridgeHeaders(cfg.sessionKey) }
    )
    let body = null
    try {
      body = await res.json()
    } catch (_) {
      body = null
    }
    if (res.status === 503) {
      return { ok: false, reason: 'vault-not-configured', entries: [], message: body && body.message }
    }
    if (!res.ok) {
      return {
        ok: false,
        reason: `http-${res.status}`,
        entries: [],
        message: body && body.message
      }
    }
    const entries = (body && body.entries) || []
    return { ok: true, entries: Array.isArray(entries) ? entries : [] }
  } catch (err) {
    return {
      ok: false,
      reason: 'network',
      entries: [],
      message: err && err.message ? err.message : String(err)
    }
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const type = message && message.type
  if (type === 'password-sync-upsert') {
    upsertCredential(message.payload || {}).then(sendResponse)
    return true
  }
  if (type === 'password-sync-fetch') {
    fetchEntries(message.origin || '').then(sendResponse)
    return true
  }
  if (type === 'password-sync-status') {
    loadConfig().then(cfg => {
      sendResponse({
        ok: true,
        enabled: !!(cfg && cfg.enabled && cfg.bridgeUrl && cfg.envId),
        envId: cfg && cfg.envId ? String(cfg.envId) : ''
      })
    })
    return true
  }
  return false
})
