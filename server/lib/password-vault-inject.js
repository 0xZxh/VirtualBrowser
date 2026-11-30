/**
 * 启动后从云端 Password Vault 取账号，经 CDP 填常见登录表单（fail-soft）。
 * 不打印明文 password / entries。
 */
const cloudSync = require('./cloud-sync')
const cdpNavigate = require('./cdp-navigate')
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

function originFromHomepage(homepage) {
  if (!homepage || Number(homepage.mode) !== 1) return ''
  return normalizeOrigin(homepage.value)
}

function pickEntry(entries, preferOrigin) {
  if (!Array.isArray(entries) || !entries.length) return null
  if (preferOrigin) {
    const hit = entries.find(e => e && e.origin === preferOrigin && e.username && e.password)
    if (hit) return hit
  }
  return entries.find(e => e && e.username && e.password) || null
}

/**
 * 填充常见登录选择器 + 到家门店后台常见字段。
 * @returns {{ ok: boolean, filledUser: boolean, filledPass: boolean, reason?: string }}
 */
function buildFillExpression(username, password) {
  const u = JSON.stringify(String(username || ''))
  const p = JSON.stringify(String(password || ''))
  return `(function () {
  var user = ${u};
  var pass = ${p};
  function visible(el) {
    if (!el) return false;
    var st = window.getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function setValue(el, value) {
    if (!el) return false;
    try {
      el.focus();
      var proto = window.HTMLInputElement && window.HTMLInputElement.prototype;
      var desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    } catch (e) {
      return false;
    }
  }
  function firstMatch(selectors) {
    for (var i = 0; i < selectors.length; i++) {
      var list = document.querySelectorAll(selectors[i]);
      for (var j = 0; j < list.length; j++) {
        if (visible(list[j])) return list[j];
      }
    }
    return null;
  }
  var pwdSelectors = [
    // 京东/到家常见
    '#nloginpwd',
    'input#nloginpwd',
    'input[placeholder*="密码"]',
    'input[placeholder*="Password"]',
    'input[placeholder*="password"]',
    // 通用
    'input[type="password"]',
    'input[name*="pass"]',
    'input[name*="Pass"]',
    'input[id*="pass"]',
    'input[id*="Pass"]',
    'input[autocomplete="current-password"]'
  ];
  var userSelectors = [
    // 京东/到家常见
    '#loginname',
    'input#loginname',
    'input[placeholder*="账号"]',
    'input[placeholder*="用户名"]',
    'input[placeholder*="手机"]',
    'input[placeholder*="账户"]',
    'input[placeholder*="Account"]',
    'input[placeholder*="account"]',
    // 通用
    'input[name*="user"]',
    'input[name*="User"]',
    'input[id*="user"]',
    'input[id*="User"]',
    'input[name*="account"]',
    'input[id*="account"]',
    'input[name*="login"]',
    'input[autocomplete="username"]',
    'input[type="tel"]',
    'input[type="email"]',
    'input[type="text"]'
  ];
  var pwdEl = firstMatch(pwdSelectors);
  var userEl = firstMatch(userSelectors);
  if (userEl && pwdEl && userEl === pwdEl) {
    userEl = null;
    for (var k = 0; k < userSelectors.length; k++) {
      var cand = document.querySelectorAll(userSelectors[k]);
      for (var m = 0; m < cand.length; m++) {
        if (visible(cand[m]) && cand[m] !== pwdEl) {
          userEl = cand[m];
          break;
        }
      }
      if (userEl) break;
    }
  }
  var filledUser = user ? setValue(userEl, user) : false;
  var filledPass = pass ? setValue(pwdEl, pass) : false;
  return {
    ok: !!(filledUser || filledPass),
    filledUser: !!filledUser,
    filledPass: !!filledPass,
    reason: !pwdEl && !userEl ? 'no-inputs' : undefined
  };
})()`
}

async function fetchVaultEntries(envId, token) {
  const apiPath = `/api/environments/${encodeURIComponent(String(envId))}/password-vault`
  const url = `${cloudSync.getCloudApiBase()}${apiPath}`
  let res
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` }
    })
  } catch (err) {
    warnNative('password-vault.fetch network', {
      envId: String(envId),
      error: err && err.message ? err.message : String(err)
    })
    return { skipped: true, reason: 'network' }
  }
  if (res.status === 503) {
    logNative('password-vault.fetch skipped', { envId: String(envId), reason: 'not-configured' })
    return { skipped: true, reason: 'not-configured' }
  }
  if (!res.ok) {
    warnNative('password-vault.fetch http', {
      envId: String(envId),
      status: res.status
    })
    return { skipped: true, reason: `http-${res.status}` }
  }
  let body
  try {
    body = await res.json()
  } catch (err) {
    warnNative('password-vault.fetch parse', { envId: String(envId) })
    return { skipped: true, reason: 'parse' }
  }
  const entries = (body && body.data && body.data.entries) || []
  return { skipped: false, entries: Array.isArray(entries) ? entries : [] }
}

/**
 * @param {object} opts
 * @param {string|number} opts.envId
 * @param {number} opts.port
 * @param {string} opts.token
 * @param {object} [opts.homepage]
 * @param {string} [opts.pageUrl]
 * @returns {Promise<{ skipped: boolean, reason?: string, filled?: boolean }>}
 */
async function maybeInjectPasswordVault(opts) {
  const envId = String(opts.envId)
  const token = opts.token
  if (!token) {
    return { skipped: true, reason: 'no-token' }
  }

  const fetched = await fetchVaultEntries(envId, token)
  if (fetched.skipped) return fetched

  const preferOrigin =
    normalizeOrigin(opts.pageUrl) || originFromHomepage(opts.homepage) || ''
  const entry = pickEntry(fetched.entries, preferOrigin)
  if (!entry) {
    logNative('password-vault.inject skipped', { envId, reason: 'no-matching-entry' })
    return { skipped: true, reason: 'no-matching-entry' }
  }

  try {
    // 给 SPA 登录页一点渲染时间
    await new Promise(r => setTimeout(r, 800))
    const preferUrlRe = preferOrigin
      ? new RegExp(preferOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      : undefined
    const result = await cdpNavigate.cdpEvaluateOn(
      opts.port,
      buildFillExpression(entry.username, entry.password),
      { timeoutMs: 12000, preferUrlRe, targetId: opts.targetId || undefined }
    )
    logNative('password-vault.inject', {
      envId,
      origin: entry.origin,
      filledUser: !!(result && result.filledUser),
      filledPass: !!(result && result.filledPass),
      ok: !!(result && result.ok)
    })
    return {
      skipped: false,
      filled: !!(result && result.ok),
      reason: result && result.reason
    }
  } catch (err) {
    warnNative('password-vault.inject failed', {
      envId,
      error: err && err.message ? err.message : String(err)
    })
    return { skipped: true, reason: 'cdp-error' }
  }
}

module.exports = {
  maybeInjectPasswordVault,
  normalizeOrigin,
  originFromHomepage,
  pickEntry,
  buildFillExpression
}
