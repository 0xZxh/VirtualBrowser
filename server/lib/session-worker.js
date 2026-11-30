/**
 * 后台会话队列：无头/最小化启动环境 → CDP 续 Cookie → 可选到家抓取 → 落盘/云上传。
 * 全局并发上限 1～2，避免本机卡死。
 */
const fs = require('fs')
const path = require('path')
const { Worker } = require('worker_threads')
const { getBrowserListFile, getWorkersRoot } = require('../../config/vb-paths')
const { normalizeCookieEntry } = require('./cookie-normalize')
const cdpNavigate = require('./cdp-navigate')
const jddjScraper = require('./jddj-scraper')
const jddjRuzhuScraper = require('./jddj-ruzhu-scraper')
const jddjSelectors = require('./jddj-selectors')
const { resolveJddjEntryUrl, isStoreJddjEntryUrl } = require('./jddj-entry-url')
const ruzhuSelectors = require('./jddj-ruzhu-selectors')
const { parseShopIdFromCookies } = require('./jddj-shop-id')
const profileSync = require('./profile-sync')
const cloudSync = require('./cloud-sync')
const passwordVaultInject = require('./password-vault-inject')
const { logNative, warnNative, errorNative } = require('./file-logger')

const MAX_CONCURRENT = 2
// 含导航、抓店铺、ruzhu 子账号。90s 会在落库前杀掉进程，最近刷新时间永远不变。
const DEFAULT_SESSION_TIMEOUT_MS = 240000
const DEFAULT_PULL_TIMEOUT_MS = 25000
const RUZHU_FRESH_MS = 6 * 60 * 60 * 1000

/** 挂机 profile 打包串行，且不挡下一家启动 */
let packChain = Promise.resolve()

/** @type {Array<{ run: () => Promise<any>, resolve: Function, reject: Function }>} */
const queue = []
let active = 0

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, data) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, JSON.stringify(data), 'utf8')
}

const JOB_HARD_TIMEOUT_MS = 360000

function pump() {
  while (active < MAX_CONCURRENT && queue.length) {
    const job = queue.shift()
    active += 1
    withTimeout(Promise.resolve().then(() => job.run()), JOB_HARD_TIMEOUT_MS, 'session-worker job')
      .then(job.resolve, job.reject)
      .finally(() => {
        active -= 1
        pump()
      })
  }
}

function enqueue(run) {
  return new Promise((resolve, reject) => {
    queue.push({ run, resolve, reject })
    pump()
  })
}

function withTimeout(promise, ms, label) {
  const timeoutMs = Math.max(1000, Number(ms) || 0)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label || 'operation'} 超时 (${timeoutMs}ms)`))
    }, timeoutMs)
    Promise.resolve(promise).then(
      v => {
        clearTimeout(timer)
        resolve(v)
      },
      err => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

function getCloudToken(req) {
  const header = String((req && req.headers && req.headers.authorization) || '')
  const match = header.match(/^Bearer\s+(.+)$/i)
  if (match) return match[1].trim()
  return process.env.CLOUD_API_TOKEN || ''
}

/** @type {{ runId: string, envId: string } | null} */
let activeRunContext = null

function topCookieDomains(cookies, limit = 8) {
  const map = Object.create(null)
  for (const c of Array.isArray(cookies) ? cookies : []) {
    const d = String((c && c.domain) || '')
      .replace(/^\./, '')
      .trim()
    if (!d) continue
    map[d] = (map[d] || 0) + 1
  }
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([domain, count]) => ({ domain, count }))
}

async function cloudApiJson(method, apiPath, token, body, timeoutMs = 20000) {
  if (!token) throw new Error('未登录，无法调用云端 API')
  const url = `${cloudSync.getCloudApiBase()}${apiPath}`
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json'
  }
  const opts = { method, headers }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    opts.body = JSON.stringify(body)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const t0 = Date.now()
  try {
    const res = await fetch(url, { ...opts, signal: controller.signal })
    const text = await res.text().catch(() => '')
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    const elapsedMs = Date.now() - t0
    const meta = {
      runId: activeRunContext && activeRunContext.runId,
      envId: activeRunContext && activeRunContext.envId,
      method,
      path: apiPath,
      status: res.status,
      elapsedMs
    }
    if (!res.ok) {
      warnNative('jddj.api.cloud', { ...meta, error: text.slice(0, 200) })
      throw new Error(
        `cloud API ${method} ${apiPath} failed (${res.status}): ${text.slice(0, 200)}`
      )
    }
    logNative('jddj.api.cloud', meta)
    return json && json.data !== undefined ? json.data : json
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 写回本地 browser-list + virtual.dat 的 cookie（mode=1）。
 * 不在 list 中新增残缺环境项（避免冲掉 homepage 等字段）。
 */
function writeCookiesToLocalProfile(envId, cookies) {
  const listFile = getBrowserListFile()
  const workersRoot = getWorkersRoot()
  const id = String(envId)
  const data = readJson(listFile, { users: [] })
  const users = Array.isArray(data.users) ? data.users : []
  const idx = users.findIndex(u => String(u.id) === id)
  const normalized = (Array.isArray(cookies) ? cookies : [])
    .map(c => normalizeCookieEntry(c))
    .filter(c => c && c.name != null)

  if (idx < 0) {
    // 本地 list 无完整项：只更新已有 virtual.dat（若存在），避免写入 {id,name,cookie} 残缺项
    const workerDir = path.join(workersRoot, id)
    const datPath = path.join(workerDir, 'virtual.dat')
    let item = null
    try {
      if (fs.existsSync(datPath)) {
        const dat = readJson(datPath, { users: [] })
        item = Array.isArray(dat.users) && dat.users[0] ? dat.users[0] : null
      }
    } catch {
      item = null
    }
    if (!item) {
      console.warn(
        '[session-worker] skip cookie list write: env not in browser-list.json',
        id
      )
      return { cookieCount: normalized.length, item: null, skippedList: true }
    }
    item = {
      ...item,
      cookie: { mode: 1, value: normalized, ...cookieRevFields(item.cookie) }
    }
    ensureDir(workerDir)
    writeJson(datPath, { users: [item] })
    return { cookieCount: normalized.length, item, skippedList: true }
  }

  const prevCookie = users[idx] && users[idx].cookie
  users[idx] = {
    ...users[idx],
    cookie: { mode: 1, value: normalized, ...cookieRevFields(prevCookie) }
  }
  writeJson(listFile, { users })

  const workerDir = path.join(workersRoot, id)
  ensureDir(workerDir)
  const item = users[idx]
  writeJson(path.join(workerDir, 'virtual.dat'), { users: [item] })
  return { cookieCount: normalized.length, item }
}

/**
 * 到家登录判定：存在 name===user 且 value 非空的 cookie。
 */
function hasJddjUserCookie(cookies) {
  return (Array.isArray(cookies) ? cookies : []).some(
    c => c && String(c.name) === 'user' && String(c.value != null ? c.value : '').trim() !== ''
  )
}

/** 从本地 browser-list / virtual.dat 读取环境 cookie.value */
function readCookiesFromLocalProfile(envId) {
  const id = String(envId)
  const listFile = getBrowserListFile()
  const data = readJson(listFile, { users: [] })
  const users = Array.isArray(data.users) ? data.users : []
  const item = users.find(u => String(u.id) === id)
  if (item && item.cookie && Array.isArray(item.cookie.value)) {
    return item.cookie.value
  }
  try {
    const datPath = path.join(getWorkersRoot(), id, 'virtual.dat')
    const dat = readJson(datPath, { users: [] })
    const u = Array.isArray(dat.users) && dat.users[0] ? dat.users[0] : null
    if (u && u.cookie && Array.isArray(u.cookie.value)) {
      return u.cookie.value
    }
  } catch {
    // ignore
  }
  return []
}

function isLocalProfileLoggedIn(envId) {
  return hasJddjUserCookie(readCookiesFromLocalProfile(envId))
}

function cookieRevFields(cookie) {
  if (!cookie || cookie.rev == null || cookie.rev === '') return {}
  const out = { rev: cookie.rev }
  if (cookie.revAt) out.revAt = cookie.revAt
  return out
}

function readStoredCookieMeta(envId) {
  const id = String(envId)
  try {
    const data = readJson(getBrowserListFile(), { users: [] })
    const item = (data.users || []).find(u => u && String(u.id) === id)
    if (item && item.cookie) return item.cookie
  } catch (_) {
    // ignore
  }
  return null
}

function ruzhuIsFresh(snap) {
  if (!snap || !snap.ruzhuOk || !snap.ruzhuFetchedAt) return false
  const t = Date.parse(String(snap.ruzhuFetchedAt))
  return Number.isFinite(t) && Date.now() - t < RUZHU_FRESH_MS
}

async function loadPrevJddj(envId, token) {
  let local = null
  try {
    const data = readJson(getBrowserListFile(), { users: [] })
    const item = (data.users || []).find(u => u && String(u.id) === String(envId))
    local = item && item.siteSnapshot && item.siteSnapshot.jddj
  } catch (_) {
    local = null
  }
  if (local && local.ruzhuOk && local.ruzhuFetchedAt) return local
  if (!token) return local
  try {
    const data = await cloudApiJson(
      'GET',
      `/api/environments/${encodeURIComponent(String(envId))}/site-snapshot`,
      token,
      undefined,
      8000
    )
    const snap = data && data.siteSnapshot && data.siteSnapshot.jddj
    return snap || local
  } catch (_) {
    return local
  }
}

function fillShopPhoneFromSubs(jddj) {
  if (!jddj || jddj.phone) return jddj
  const subs = Array.isArray(jddj.subAccounts) ? jddj.subAccounts : []
  const phone = subs.map(a => a && (a.phone || a.mobile || a.tel)).find(Boolean)
  if (phone) jddj.phone = String(phone)
  return jddj
}

/**
 * 读已保存的首次登录时间。云端读失败且本地也没有时 known=false，避免用新时间盖掉旧值。
 */
async function resolveStoredFirstLoginAt(envId, token) {
  let localAt = null
  try {
    const data = readJson(getBrowserListFile(), { users: [] })
    const item = (data.users || []).find(u => u && String(u.id) === String(envId))
    const prev = item && item.siteSnapshot && item.siteSnapshot.jddj
    if (prev && prev.firstLoginAt) localAt = prev.firstLoginAt
  } catch (_) {
    localAt = null
  }
  if (!token) return { known: true, firstLoginAt: localAt }
  try {
    const data = await cloudApiJson(
      'GET',
      `/api/environments/${encodeURIComponent(String(envId))}/site-snapshot`,
      token,
      undefined,
      8000
    )
    const prev = data && data.siteSnapshot && data.siteSnapshot.jddj
    const remoteAt = prev && prev.firstLoginAt ? prev.firstLoginAt : null
    return { known: true, firstLoginAt: remoteAt || localAt || null }
  } catch (_) {
    if (localAt) return { known: true, firstLoginAt: localAt }
    return { known: false, firstLoginAt: null }
  }
}

function applyLoginBookkeeping(jddj, stored, loggedIn) {
  if (!jddj || typeof jddj !== 'object') return jddj
  if (stored && stored.firstLoginAt) jddj.firstLoginAt = stored.firstLoginAt
  const loginDead = /登录失效|未登录|请登录|登录已过期|重新登录/i.test(String(jddj.error || ''))
  const statusKnown = !!jddj.businessStatus && jddj.businessStatus !== '未知'
  const sessionOk = jddj.sessionAlive === true || jddj.ok === true
  const loggedInWithShop = !!loggedIn && !!jddj.shopId
  if (!loginDead && (statusKnown || sessionOk || loggedInWithShop)) {
    jddj.lastRefreshAt = jddj.fetchedAt || new Date().toISOString()
    if (stored && stored.known && !jddj.firstLoginAt) {
      jddj.firstLoginAt = jddj.lastRefreshAt
    }
  }
  fillShopPhoneFromSubs(jddj)
  return jddj
}

function snapshotForPersist(jddj) {
  if (!jddj || typeof jddj !== 'object') return jddj
  const out = { ...jddj }
  for (const key of ['phone', 'address', 'firstLoginAt', 'shopName', 'shopId']) {
    if (out[key] == null || out[key] === '') delete out[key]
  }
  return out
}

function isLoginDead(jddj) {
  if (!jddj || typeof jddj !== 'object') return false
  if (jddj.sessionAlive === false) return true
  return /登录失效|未登录|请登录|登录已过期|重新登录/.test(String(jddj.error || ''))
}

function packProfileOffThread(workerDir, outputPath) {
  return new Promise((resolve, reject) => {
    let settled = false
    const worker = new Worker(path.join(__dirname, 'profile-pack-worker.js'), {
      workerData: { workerDir, outputPath }
    })
    const finish = (err, value) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve(value)
    }
    worker.once('message', msg => {
      if (msg && msg.ok) finish(null, msg)
      else finish(new Error((msg && msg.error) || 'pack failed'))
    })
    worker.once('error', err => finish(err))
    worker.once('exit', code => {
      if (!settled && code !== 0) finish(new Error(`pack worker exit ${code}`))
    })
  })
}

/**
 * Cookie 已回写后，整包上传放到后台队列，不挡住下一家启动。
 */
function enqueueBackgroundProfileUpload(runtime, envId, workerDir, req) {
  const id = String(envId)
  packChain = packChain
    .then(async () => {
      await new Promise(r => setTimeout(r, 400))
      const token = getCloudToken(req)
      const outDir = profileSync.getSnapshotsDir(id)
      ensureDir(outDir)
      const outPath = path.join(outDir, `profile-session-${Date.now()}.zip`)
      const packed = await packProfileOffThread(workerDir, outPath)
      if (!token) {
        warnNative('jddj.profile.pack', {
          envId: id,
          skipped: true,
          reason: 'no-token',
          background: true,
          path: packed.path,
          size: packed.size
        })
        return
      }
      const meta = await runtime.uploadPackedSnapshot(id, packed.path, req)
      logNative('jddj.profile.pack', {
        envId: id,
        ok: true,
        background: true,
        loggedIn: true,
        path: packed.path,
        size: packed.size,
        version: meta && meta.version
      })
    })
    .catch(err => {
      warnNative('jddj.profile.pack', {
        envId: id,
        background: true,
        error: (err && err.message) || String(err)
      })
    })
}

async function clickLoginSubmit(port, targetId) {
  await cdpNavigate.cdpEvaluateOn(
    port,
    `(function () {
      var sels = [
        '#loginsubmit',
        '#paipaiLoginSubmit',
        'button[type="submit"]',
        'input[type="submit"]',
        '.login-btn',
        '.btn-login',
        'a.btn'
      ];
      function visible(el) {
        if (!el) return false;
        var st = window.getComputedStyle(el);
        if (!st || st.display === 'none' || st.visibility === 'hidden') return false;
        var r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }
      for (var i = 0; i < sels.length; i++) {
        var list = document.querySelectorAll(sels[i]);
        for (var j = 0; j < list.length; j++) {
          if (visible(list[j])) {
            list[j].click();
            return true;
          }
        }
      }
      var nodes = document.querySelectorAll('button, a, input');
      for (var k = 0; k < nodes.length; k++) {
        var t = (nodes[k].innerText || nodes[k].value || '').replace(/\\s/g, '');
        if (t === '登录' && visible(nodes[k])) {
          nodes[k].click();
          return true;
        }
      }
      return false;
    })()`,
    { timeoutMs: 8000, targetId, preferUrlRe: /login|jddj|jd\.com/i }
  )
}

/**
 * 掉线时用密码库填表并再抓一次。没有可用账号则保持原失败结果。
 */
async function recoverLoginIfDead(runtime, port, token, entryUrl, jddj, options = {}) {
  if (!isLoginDead(jddj)) return jddj
  const id = String(options.envId || '')
  let homepage = null
  try {
    if (runtime && typeof runtime.refreshWorkerVirtualDat === 'function') {
      const item = runtime.refreshWorkerVirtualDat(id)
      homepage = item && item.homepage
    }
  } catch (_) {
    homepage = null
  }
  let vault = null
  try {
    vault = await passwordVaultInject.maybeInjectPasswordVault({
      envId: id,
      port,
      token,
      homepage,
      pageUrl: entryUrl,
      targetId: options.targetId || undefined
    })
  } catch (err) {
    warnNative('jddj.relogin', {
      envId: id,
      error: (err && err.message) || String(err)
    })
    return jddj
  }
  if (!vault || vault.skipped || !vault.filled) {
    logNative('jddj.relogin.skip', {
      envId: id,
      reason: (vault && vault.reason) || 'not-filled'
    })
    return jddj
  }
  try {
    await clickLoginSubmit(port, options.targetId || undefined)
  } catch (err) {
    warnNative('jddj.relogin.click', {
      envId: id,
      error: (err && err.message) || String(err)
    })
  }
  await new Promise(r => setTimeout(r, 1500))
  try {
    const again = await jddjScraper.scrapeJddj(port, {
      entryUrl,
      navigateOnce: true,
      targetId: options.targetId || null,
      collectMs: options.collectMs,
      logContext: { runId: options.runId, envId: id }
    })
    logNative('jddj.relogin', {
      envId: id,
      sessionAlive: !!(again && again.sessionAlive),
      ok: !!(again && again.ok)
    })
    if (again && !again.shopId && jddj && jddj.shopId) {
      return {
        ...again,
        shopId: jddj.shopId,
        shopIdSource: jddj.shopIdSource || again.shopIdSource
      }
    }
    return again || jddj
  } catch (err) {
    warnNative('jddj.relogin.scrape', {
      envId: id,
      error: (err && err.message) || String(err)
    })
    return jddj
  }
}

async function persistCookiesToBackend(envId, cookies, token) {
  if (!token) return { skipped: true, reason: 'no-token' }
  const normalized = (Array.isArray(cookies) ? cookies : [])
    .map(c => normalizeCookieEntry(c))
    .filter(c => c && c.name != null)
  const revFields = cookieRevFields(readStoredCookieMeta(envId))
  await cloudApiJson(
    'PUT',
    `/api/environments/${encodeURIComponent(String(envId))}`,
    token,
    { cookie: { mode: 1, value: normalized, ...revFields } }
  )
  return { ok: true, cookieCount: normalized.length }
}

/**
 * CDP 读 cookie → 写本地 profile；仅登录态（有 user cookie）才 PUT 上云。
 * @returns {{ cookieCount: number, cookies: object[], loggedIn: boolean, cloudPut: string }}
 */
async function syncCookiesFromCdp(envId, port, token, options = {}) {
  const timeoutMs = options.timeoutMs != null ? Number(options.timeoutMs) : 15000
  const all = await cdpNavigate.getAllCookies(port, timeoutMs)
  const cookies = all.cookies || []
  const loggedIn = hasJddjUserCookie(cookies)
  const local = writeCookiesToLocalProfile(envId, cookies)
  let cloudPut = 'skipped'
  if (!token) {
    cloudPut = 'skipped-no-token'
    logNative('cookie.sync', {
      envId: String(envId),
      loggedIn,
      cloudPut,
      reason: 'no-token',
      cookieCount: local.cookieCount
    })
  } else if (!loggedIn) {
    cloudPut = 'skipped-no-user-cookie'
    warnNative('cookie.sync skipped cloud', {
      envId: String(envId),
      loggedIn: false,
      reason: 'no-user-cookie',
      cookieCount: local.cookieCount
    })
  } else if (options.skipCloudPut) {
    cloudPut = 'skipped-guest'
    logNative('cookie.sync', {
      envId: String(envId),
      loggedIn: true,
      cloudPut,
      reason: 'guest-no-snapshot',
      cookieCount: local.cookieCount
    })
  } else {
    try {
      await persistCookiesToBackend(envId, cookies, token)
      cloudPut = 'ok'
      logNative('cookie.sync', {
        envId: String(envId),
        loggedIn: true,
        cloudPut,
        reason: 'ok',
        cookieCount: local.cookieCount
      })
    } catch (err) {
      cloudPut = 'error'
      warnNative('persist cookies to backend failed', {
        envId: String(envId),
        loggedIn: true,
        error: (err && err.message) || String(err)
      })
    }
  }
  return { cookieCount: local.cookieCount, cookies, loggedIn, cloudPut }
}

async function persistSiteSnapshot(envId, jddj, token) {
  if (!token) return { skipped: true, reason: 'no-token' }
  const body = { jddj: snapshotForPersist(jddj) }
  const apiPath = `/api/environments/${encodeURIComponent(String(envId))}/site-snapshot`
  try {
    return await cloudApiJson('PUT', apiPath, token, body)
  } catch (err) {
    warnNative('jddj.api.site-snapshot.retry', {
      envId: String(envId),
      error: (err && err.message) || String(err)
    })
    return cloudApiJson('PUT', apiPath, token, body)
  }
}

/**
 * @param {object} runtime — native-runtime module (injected to avoid circular require)
 * @param {string|number} envId
 * @param {object} req
 * @param {{
 *   scrape?: boolean,
 *   entryUrl?: string,
 *   sessionTimeoutMs?: number,
 *   pullTimeoutMs?: number,
 *   collectMs?: number
 * }} [options]
 */
async function runSessionJob(runtime, envId, req, options = {}) {
  const id = String(envId)
  const startedAt = Date.now()
  const runId = `jddj-${id}-${startedAt}`
  const token = getCloudToken(req)
  const sessionTimeoutMs =
    options.sessionTimeoutMs != null
      ? Number(options.sessionTimeoutMs)
      : DEFAULT_SESSION_TIMEOUT_MS
  const pullTimeoutMs =
    options.pullTimeoutMs != null ? Number(options.pullTimeoutMs) : DEFAULT_PULL_TIMEOUT_MS
  const scrape = !!options.scrape

  // 若该环境正在手动启动过程中，等待其启动完毕再决定走运行态抓取，避免并发互杀进程
  if (typeof runtime.isLaunchInProgress === 'function' && runtime.isLaunchInProgress(id)) {
    const waitUntil = Date.now() + 22000
    while (runtime.isLaunchInProgress(id) && Date.now() < waitUntil) {
      await new Promise(r => setTimeout(r, 400))
    }
  }

  if (typeof runtime.ensureEnvInListFile === 'function') {
    await runtime.ensureEnvInListFile(id, req).catch(() => {})
  }

  let entryUrl = options.entryUrl != null ? String(options.entryUrl).trim() : ''
  if (!entryUrl) {
    try {
      const item = runtime.refreshWorkerVirtualDat(id)
      entryUrl = resolveJddjEntryUrl(item)
    } catch (err) {
      warnNative('jddj.entryUrl.resolve', {
        runId,
        envId: id,
        error: (err && err.message) || String(err),
        fallback: jddjSelectors.DEFAULT_ENTRY_URL
      })
      entryUrl = jddjSelectors.DEFAULT_ENTRY_URL
    }
  }

  const prevCtx = activeRunContext
  activeRunContext = { runId, envId: id }

  const queueDepth = queue.length
  logNative('jddj.run.start', {
    runId,
    envId: id,
    scrape,
    entryUrl,
    queueDepth,
    active,
    hasToken: !!token,
    trigger: options.trigger || (scrape ? 'jddj-fetch' : 'session-keepalive')
  })

  const runningIds = runtime.getRunningIds()
  if (runningIds.includes(id)) {
    activeRunContext = prevCtx
    return runInFlightSessionJob(runtime, envId, req, options)
  }

  // 1) 云端较新则 pull（超时 fail-soft）
  let pull = { attempted: false, ok: false, error: null, result: null }
  try {
    pull.attempted = true
    pull.result = await withTimeout(
      runtime.pullProfileIfNeeded(id, req, { timeoutMs: pullTimeoutMs }),
      pullTimeoutMs + 2000,
      'pullProfileIfNeeded'
    )
    pull.ok = true
    logNative('jddj.pull', {
      runId,
      envId: id,
      pulled: !!(pull.result && pull.result.pulled),
      reason: (pull.result && pull.result.reason) || null,
      cloudVersion:
        pull.result && pull.result.cloudMeta && pull.result.cloudMeta.version != null
          ? pull.result.cloudMeta.version
          : null
    })
  } catch (err) {
    pull.error = (err && err.message) || String(err)
    warnNative('jddj.pull', { runId, envId: id, error: pull.error, failSoft: true })
  }

  let launchResult = null
  let killTimer = null
  let cookiesResult = { cookieCount: 0, loggedIn: false, cloudPut: null }
  let upload = { ok: false, skipped: false, error: null }
  let jddj = null
  let runError = null
  let port = null
  let stoppedEarly = false

  try {
    // 2) 启动（最小化 / headless 降级；跳过默认 startup 导航）
    const launchAt = Date.now()
    launchResult = await runtime.launchBrowser(id, req, {
      headlessHint: true,
      minimize: true,
      skipUiNavigate: true,
      skipCloudPull: true, // 上面已单独 pull
      sessionMode: true,
      autoCloseMs: sessionTimeoutMs
    })

    port = launchResult && launchResult.debuggingPort
    logNative('jddj.launch', {
      runId,
      envId: id,
      debuggingPort: port || null,
      sessionMode: true,
      elapsedMs: Date.now() - launchAt
    })
    if (!port) {
      throw new Error('会话启动成功但无 debuggingPort')
    }

    // 强制超时杀进程
    killTimer = setTimeout(() => {
      warnNative('session timeout kill', { runId, envId: id, sessionTimeoutMs })
      runtime.stopBrowser(id, req).catch(() => {})
    }, sessionTimeoutMs)

    // 3) Cookie 写回（有 user cookie 才上云）。页面只在随后的抓取里打开一次。
    let cookies = []
    try {
      const synced = await syncCookiesFromCdp(id, port, token, {
        timeoutMs: 15000,
        skipCloudPut: !!(runtime.isGuestPublishBlocked && runtime.isGuestPublishBlocked(id))
      })
      cookiesResult = {
        cookieCount: synced.cookieCount,
        loggedIn: !!synced.loggedIn,
        cloudPut: synced.cloudPut || null
      }
      cookies = synced.cookies || []
      logNative('jddj.cookie.sync', {
        runId,
        envId: id,
        cookieCount: synced.cookieCount,
        loggedIn: !!synced.loggedIn,
        domains: topCookieDomains(cookies),
        backendPut: synced.cloudPut || null
      })
    } catch (err) {
      warnNative('jddj.cookie.sync', {
        runId,
        envId: id,
        error: (err && err.message) || String(err)
      })
    }

    // 5) 抓取（可选）
    if (scrape) {
      jddj = await jddjScraper.scrapeJddj(port, {
        entryUrl,
        navigateOnce: true,
        collectMs: options.collectMs,
        logContext: { runId, envId: id }
      })
      // 抓取仍无 shopId 时，用 cookie 补全
      let cookieFallbackAttempted = false
      if (jddj && !jddj.shopId && cookies.length) {
        cookieFallbackAttempted = true
        const found = parseShopIdFromCookies(cookies)
        if (found.shopId) {
          jddj = {
            ...jddj,
            shopId: found.shopId,
            shopIdSource: found.shopIdSource || 'cookie'
          }
        }
      }
      const jddjMeta = {
        runId,
        envId: id,
        hasShopId: !!(jddj && jddj.shopId),
        shopId: (jddj && jddj.shopId) || null,
        shopIdSource: (jddj && jddj.shopIdSource) || null,
        ok: !!(jddj && jddj.ok),
        error: (jddj && jddj.error) || null,
        businessStatus: (jddj && jddj.businessStatus) || null,
        cookieCount: cookies.length,
        cookieFallbackAttempted
      }
      if (jddj && jddj.shopId) {
        logNative('[jddj] shopId resolved after scrape+cookie', jddjMeta)
      } else {
        warnNative('[jddj] shopId missing after scrape+cookie', jddjMeta)
      }
      jddj = await recoverLoginIfDead(runtime, port, token, entryUrl, jddj, {
        runId,
        envId: id,
        collectMs: options.collectMs
      })

      // 5b) store 启动页且登录+抓取成功 → 访问 ruzhu 获取子账号
      if (
        isStoreJddjEntryUrl(entryUrl) &&
        cookiesResult.loggedIn &&
        jddj &&
        jddj.ok
      ) {
        const prevJddj = await loadPrevJddj(id, token)
        if (ruzhuIsFresh(prevJddj)) {
          logNative('jddj.ruzhu.skip', {
            runId,
            envId: id,
            ruzhuFetchedAt: prevJddj.ruzhuFetchedAt
          })
        } else try {
          const ruzhu = await jddjRuzhuScraper.scrapeJddjRuzhu(port, {
            entryUrl: ruzhuSelectors.DEFAULT_RUZHU_URL,
            navigateOnce: true,
            collectMs: options.ruzhuCollectMs,
            logContext: { runId, envId: id }
          })
          if (ruzhu && typeof ruzhu === 'object') {
            // 勿在此写入 lastRefreshAt：由下方「状态已知才推进」统一处理，失败/半成功不覆盖旧时间
            jddj = {
              ...jddj,
              subAccounts: ruzhu.ruzhuOk
                ? ruzhu.subAccounts || []
                : jddj.subAccounts || [],
              subAccountCount: ruzhu.ruzhuOk
                ? ruzhu.subAccountCount != null
                  ? ruzhu.subAccountCount
                  : (ruzhu.subAccounts && ruzhu.subAccounts.length) || 0
                : jddj.subAccountCount != null
                  ? jddj.subAccountCount
                  : (jddj.subAccounts && jddj.subAccounts.length) || 0,
              ruzhuOk: !!ruzhu.ruzhuOk,
              ruzhuError: ruzhu.ruzhuError || null,
              ruzhuFetchedAt: ruzhu.ruzhuFetchedAt || null
            }
          }
        } catch (err) {
          warnNative('jddj.ruzhu.scrape', {
            runId,
            envId: id,
            error: (err && err.message) || String(err)
          })
          if (jddj && typeof jddj === 'object') {
            jddj = {
              ...jddj,
              ruzhuOk: false,
              ruzhuError: (err && err.message) || String(err)
            }
          }
        }
      }

      // 登录还在就推进最近刷新；首次登录时间只写一次。明确未登录不覆盖旧时间。
      if (jddj && typeof jddj === 'object') {
        const stored = await resolveStoredFirstLoginAt(id, token)
        jddj = applyLoginBookkeeping(jddj, stored, cookiesResult.loggedIn)
      }

      try {
        await persistSiteSnapshot(id, jddj, token)
        logNative('jddj.api.site-snapshot', {
          runId,
          envId: id,
          ok: !!token,
          skipped: !token,
          reason: token ? null : 'no-token',
          subAccountCount: (jddj && jddj.subAccountCount) || 0,
          lastRefreshAt: (jddj && jddj.lastRefreshAt) || null
        })
      } catch (err) {
        warnNative('jddj.api.site-snapshot', {
          runId,
          envId: id,
          error: err.message
        })
        if (jddj && typeof jddj === 'object') {
          jddj = {
            ...jddj,
            persistError: err.message
          }
        }
      }
    }

    // 6) 先关闭后台会话浏览器以释放 Default/Network/Cookies 文件锁（修复 EBUSY），再打包上传
    if (killTimer) {
      clearTimeout(killTimer)
      killTimer = null
    }
    try {
      await runtime.stopBrowser(id, req, { skipProfileUpload: true })
      stoppedEarly = true
      logNative('jddj.stop', {
        runId,
        envId: id,
        ok: true,
        phase: 'before-pack',
        skipProfileUpload: true
      })
    } catch (stopErr) {
      warnNative('jddj.stop', {
        runId,
        envId: id,
        phase: 'before-pack',
        error: stopErr && stopErr.message ? stopErr.message : String(stopErr)
      })
    }

    if (runtime.isGuestPublishBlocked && runtime.isGuestPublishBlocked(id)) {
      upload = { ok: false, skipped: true, reason: 'guest-no-snapshot' }
      warnNative('jddj.profile.pack', {
        runId,
        envId: id,
        skipped: true,
        reason: 'guest-no-snapshot'
      })
    } else if (cookiesResult.loggedIn && token) {
      enqueueBackgroundProfileUpload(runtime, id, path.join(getWorkersRoot(), id), req)
      upload = { ok: false, skipped: true, reason: 'background' }
      logNative('jddj.profile.pack', {
        runId,
        envId: id,
        queued: true,
        reason: 'background'
      })
    } else if (!cookiesResult.loggedIn) {
      upload = { ok: false, skipped: true, reason: 'no-user-cookie' }
      warnNative('jddj.profile.pack', {
        runId,
        envId: id,
        skipped: true,
        reason: 'no-user-cookie',
        loggedIn: false
      })
    } else {
      upload = { ok: false, skipped: true, reason: 'no-token' }
      warnNative('jddj.profile.pack', {
        runId,
        envId: id,
        skipped: true,
        reason: 'no-token'
      })
    }

    return {
      ok: true,
      runId,
      envId: id,
      scrape,
      pull,
      cookieCount: cookiesResult.cookieCount,
      upload,
      jddj,
      elapsedMs: Date.now() - startedAt,
      debuggingPort: port
    }
  } catch (err) {
    runError = (err && err.message) || String(err)
    errorNative('session-worker failed', {
      runId,
      envId: id,
      error: runError
    })
    throw err
  } finally {
    if (killTimer) clearTimeout(killTimer)
    if (!stoppedEarly) {
      try {
        await runtime.stopBrowser(id, req, {
          // 已成功上传则跳过；启动/会话失败也跳过，避免把空 Workers 污染云端
          skipProfileUpload: !!(upload && upload.ok) || !!runError
        })
        logNative('jddj.stop', {
          runId,
          envId: id,
          ok: true,
          skipProfileUpload: !!(upload && upload.ok) || !!runError
        })
      } catch (err) {
        warnNative('jddj.stop', {
          runId,
          envId: id,
          error: err.message
        })
      }
    }
    logNative('jddj.run.end', {
      runId,
      envId: id,
      ok: !runError,
      error: runError,
      totalMs: Date.now() - startedAt,
      shopId: (jddj && jddj.shopId) || null,
      shopIdSource: (jddj && jddj.shopIdSource) || null,
      uploadOk: !!(upload && upload.ok),
      uploadSkipped: !!(upload && upload.skipped)
    })
    // 给 exit handler 一点时间做 auto-pack（若尚未上传）
    await new Promise(r => setTimeout(r, 300))
    activeRunContext = prevCtx
  }
}

/**
 * 运行态后台标签页无感刷新模式：当某个店铺的指纹浏览器窗口已在桌面打开时，
 * 通过 CDP Target.createTarget({ background: true }) 创建独立的后台临时标签页，
 * 完整执行页面导航 + sff.jddj.com 网络包拦截 + DOM 解析 + Cookie 同步，并在结束后关闭临时标签页。
 * 既不抢占用户焦点、不跳走用户当前页面，又能真实续期 Cookie 并更新列表状态与订单。
 */
async function runInFlightSessionJob(runtime, envId, req, options = {}) {
  const id = String(envId)
  const startedAt = Date.now()
  const runId = `jddj-live-${id}-${startedAt}`
  const token = getCloudToken(req)
  const scrape = !!options.scrape

  if (typeof runtime.ensureEnvInListFile === 'function') {
    await runtime.ensureEnvInListFile(id, req).catch(() => {})
  }

  let entryUrl = options.entryUrl != null ? String(options.entryUrl).trim() : ''
  if (!entryUrl) {
    try {
      const item = runtime.refreshWorkerVirtualDat(id)
      entryUrl = resolveJddjEntryUrl(item)
    } catch (_) {
      entryUrl = jddjSelectors.DEFAULT_ENTRY_URL
    }
  }

  const prevCtx = activeRunContext
  activeRunContext = { runId, envId: id }

  const port = runtime.getEnvDebugPort(id)
  logNative('jddj.run.live.start', {
    runId,
    envId: id,
    scrape,
    entryUrl,
    debuggingPort: port,
    hasToken: !!token,
    trigger: options.trigger || 'jddj-live-fetch'
  })

  if (!port) {
    activeRunContext = prevCtx
    throw new Error(`环境 ${id} 正在运行但未找到可用调试端口`)
  }

  let cookiesResult = { cookieCount: 0, loggedIn: false, cloudPut: null }
  let jddj = null
  let runError = null
  let tempTabId = null

  try {
    await cdpNavigate.waitForCdpReady(port, 10000)

    // 1) 创建独立后台标签页用于完整加载与拦截 XHR，不干扰用户正在查看的标签页
    const newTab = await cdpNavigate.openNewTab(port, 'about:blank', { background: true }).catch(() => null)
    tempTabId = (newTab && (newTab.targetId || newTab.id)) || null

    // 2) Cookie 同步写回本地与云端。后台标签只在抓取时导航一次。
    let cookies = []
    try {
      const synced = await syncCookiesFromCdp(id, port, token, {
        timeoutMs: 12000,
        skipCloudPut: !!(runtime.isGuestPublishBlocked && runtime.isGuestPublishBlocked(id))
      })
      cookiesResult = {
        cookieCount: synced.cookieCount,
        loggedIn: !!synced.loggedIn,
        cloudPut: synced.cloudPut || null
      }
      cookies = synced.cookies || []
      logNative('jddj.cookie.sync.live', {
        runId,
        envId: id,
        cookieCount: synced.cookieCount,
        loggedIn: !!synced.loggedIn,
        domains: topCookieDomains(cookies),
        backendPut: synced.cloudPut || null
      })
    } catch (err) {
      warnNative('jddj.cookie.sync.live', {
        runId,
        envId: id,
        error: (err && err.message) || String(err)
      })
    }

    // 3) 在后台临时标签页中执行完整抓取（含 sff.jddj.com XHR 拦截与 DOM 解析）
    if (scrape) {
      jddj = await jddjScraper.scrapeJddj(port, {
        entryUrl,
        navigateOnce: !!tempTabId,
        skipNavigate: !tempTabId,
        targetId: tempTabId,
        collectMs: options.collectMs || 10000,
        logContext: { runId, envId: id }
      })

      let cookieFallbackAttempted = false
      if (jddj && !jddj.shopId && cookies.length) {
        cookieFallbackAttempted = true
        const found = parseShopIdFromCookies(cookies)
        if (found.shopId) {
          jddj = {
            ...jddj,
            shopId: found.shopId,
            shopIdSource: found.shopIdSource || 'cookie'
          }
        }
      }

      jddj = await recoverLoginIfDead(runtime, port, token, entryUrl, jddj, {
        runId,
        envId: id,
        targetId: tempTabId,
        collectMs: options.collectMs || 10000
      })

      if (
        isStoreJddjEntryUrl(entryUrl) &&
        cookiesResult.loggedIn &&
        jddj &&
        jddj.ok &&
        tempTabId
      ) {
        const prevJddj = await loadPrevJddj(id, token)
        if (ruzhuIsFresh(prevJddj)) {
          logNative('jddj.ruzhu.skip', {
            runId,
            envId: id,
            live: true,
            ruzhuFetchedAt: prevJddj.ruzhuFetchedAt
          })
        } else try {
          const ruzhu = await jddjRuzhuScraper.scrapeJddjRuzhu(port, {
            entryUrl: ruzhuSelectors.DEFAULT_RUZHU_URL,
            navigateOnce: true,
            targetId: tempTabId,
            collectMs: options.ruzhuCollectMs || 8000,
            logContext: { runId, envId: id }
          })
          if (ruzhu && typeof ruzhu === 'object') {
            jddj = {
              ...jddj,
              subAccounts: ruzhu.ruzhuOk
                ? ruzhu.subAccounts || []
                : jddj.subAccounts || [],
              subAccountCount: ruzhu.ruzhuOk
                ? ruzhu.subAccountCount != null
                  ? ruzhu.subAccountCount
                  : (ruzhu.subAccounts && ruzhu.subAccounts.length) || 0
                : jddj.subAccountCount != null
                  ? jddj.subAccountCount
                  : (jddj.subAccounts && jddj.subAccounts.length) || 0,
              ruzhuOk: !!ruzhu.ruzhuOk,
              ruzhuError: ruzhu.ruzhuError || null,
              ruzhuFetchedAt: ruzhu.ruzhuFetchedAt || null
            }
          }
        } catch (err) {
          warnNative('jddj.ruzhu.scrape.live', {
            runId,
            envId: id,
            error: (err && err.message) || String(err)
          })
        }
      }

      if (jddj && typeof jddj === 'object') {
        const stored = await resolveStoredFirstLoginAt(id, token)
        jddj = applyLoginBookkeeping(jddj, stored, cookiesResult.loggedIn)
      }

      try {
        await persistSiteSnapshot(id, jddj, token)
        logNative('jddj.api.site-snapshot.live', {
          runId,
          envId: id,
          ok: !!token,
          subAccountCount: (jddj && jddj.subAccountCount) || 0,
          lastRefreshAt: (jddj && jddj.lastRefreshAt) || null
        })
      } catch (err) {
        warnNative('jddj.api.site-snapshot.live', {
          runId,
          envId: id,
          error: err.message
        })
        if (jddj && typeof jddj === 'object') {
          jddj = { ...jddj, persistError: err.message }
        }
      }
    }

    // 4) 对桌面已打开的可见门店标签页做空闲保活：若用户超过 3 分钟未操作且不在登录/编辑态，自动软刷新保持桌面页面常新
    try {
      const targets = await cdpNavigate.listTargets(port).catch(() => [])
      const mainTab = targets.find(
        t =>
          t.type === 'page' &&
          String(t.id) !== String(tempTabId || '') &&
          /store\.jddj\.com/i.test(String(t.url || '')) &&
          !/login| passport/i.test(String(t.url || ''))
      )
      if (mainTab && mainTab.id) {
        await cdpNavigate.cdpEvaluateOn(
          port,
          `(function(){
            try {
              if (!window.__vbIdleTrackerInstalled) {
                window.__vbIdleTrackerInstalled = true;
                window.__vbLastInputAt = Date.now();
                var upd = function(){ window.__vbLastInputAt = Date.now(); };
                window.addEventListener('mousemove', upd, { passive: true });
                window.addEventListener('keydown', upd, { passive: true });
                window.addEventListener('mousedown', upd, { passive: true });
              }
              var idleMs = Date.now() - (window.__vbLastInputAt || 0);
              var activeEl = document.activeElement;
              var isTyping = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable);
              if (idleMs > 180000 && !isTyping) {
                window.__vbLastInputAt = Date.now();
                location.reload();
              }
            } catch (e) {}
          })()`,
          { targetId: mainTab.id, timeoutMs: 5000 }
        ).catch(() => {})
      }
    } catch (_) {}

    return {
      ok: true,
      runId,
      envId: id,
      live: true,
      scrape,
      cookieCount: cookiesResult.cookieCount,
      jddj,
      elapsedMs: Date.now() - startedAt,
      debuggingPort: port
    }
  } catch (err) {
    runError = (err && err.message) || String(err)
    warnNative('session-worker.live failed', {
      runId,
      envId: id,
      error: runError
    })
    throw err
  } finally {
    if (tempTabId) {
      await cdpNavigate.closeTab(port, tempTabId).catch(() => {})
    }
    logNative('jddj.run.live.end', {
      runId,
      envId: id,
      ok: !runError,
      error: runError,
      totalMs: Date.now() - startedAt,
      shopId: (jddj && jddj.shopId) || null
    })
    activeRunContext = prevCtx
  }
}

function runSessionKeepalive(runtime, envId, req, options = {}) {
  return enqueue(() =>
    runSessionJob(runtime, envId, req, { ...options, scrape: false })
  )
}

function runJddjFetch(runtime, envId, req, options = {}) {
  return enqueue(() =>
    runSessionJob(runtime, envId, req, { ...options, scrape: true })
  )
}

module.exports = {
  hasJddjUserCookie,
  readCookiesFromLocalProfile,
  isLocalProfileLoggedIn,
  MAX_CONCURRENT,
  DEFAULT_SESSION_TIMEOUT_MS,
  enqueue,
  runSessionKeepalive,
  runJddjFetch,
  runSessionJob,
  writeCookiesToLocalProfile,
  persistSiteSnapshot,
  persistCookiesToBackend,
  syncCookiesFromCdp,
  getQueueStats: () => ({ active, pending: queue.length })
}
