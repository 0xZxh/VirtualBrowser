const fs = require('fs')
const path = require('path')
const net = require('net')
const http = require('http')
const { spawn, execFile, execFileSync } = require('child_process')
const { URL } = require('url')
const profileSync = require('./profile-sync')
const cloudSync = require('./cloud-sync')
const crxStore = require('./crx-store')
const cdpNavigate = require('./cdp-navigate')
const { normalizeCookieEntry, fingerprintCookies } = require('./cookie-normalize')
const sessionWorker = require('./session-worker')
const { logNative, warnNative, errorNative } = require('./file-logger')
const passwordVaultInject = require('./password-vault-inject')
const chromeLoginDataExport = require('./chrome-login-data-export')
const passwordSyncBridge = require('./password-sync-bridge')
const passwordSyncExtension = require('./password-sync-extension')

const repoRoot = path.join(__dirname, '../..')
const pathsConfig = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'config/chrome-bin.paths.json'), 'utf8')
)

const {
  getWorkersRoot,
  getGlobalDatFile,
  getBrowserListFile,
  getLogsDir
} = require('../../config/vb-paths')

const innerExe = path.join(repoRoot, pathsConfig.innerExe.replace(/\//g, path.sep))
const workersRoot = getWorkersRoot()
const userDataFile = getGlobalDatFile()
const listFile = getBrowserListFile()

const DEBUG_PORT_MIN = 19200
const DEBUG_PORT_MAX = 19999

/** @type {Map<string, import('child_process').ChildProcess>} */
const running = new Map()

/** @type {Map<string, string>} */
const cloudTokenByEnv = new Map()

/** stopBrowser 已上传时，跳过紧随其后的 exit auto-pack，避免重复上传 */
/** @type {Set<string>} */
const skipNextAutoPack = new Set()

/**
 * 本次启动开始时本地没有可同步资料，且没有拉到云端快照。
 * 这种空会话可以注入表单 Cookie 来打开，但不能把 Cookie / profile 写回云端。
 * @type {Set<string>}
 */
const guestPublishBlocked = new Set()

function setGuestPublishBlocked(id, blocked) {
  const key = String(id)
  if (blocked) guestPublishBlocked.add(key)
  else guestPublishBlocked.delete(key)
}

function isGuestPublishBlocked(id) {
  return guestPublishBlocked.has(String(id))
}

/** 上次启动崩溃或 CDP 未就绪的环境，下次才扫进程并清洗扩展 */
/** @type {Set<string>} */
const uncleanLaunch = new Set()

/** 已为某个 crash-skip 版本清洗过扩展，避免每次手动打开都删一遍 */
/** @type {Map<string, number|string>} */
const purgedCrashSkip = new Map()

const APPLIED_COOKIE_REV_FILE = '.vb-cookie-rev'

/** @type {Map<string, number>} */
const envDebugPorts = new Map()

/** @type {Set<number>} */
const allocatedDebugPorts = new Set()

/** @type {((envId: string, info?: { code?: number|null, abnormal?: boolean, duringLaunch?: boolean }) => void) | null} */
let browserExitListener = null

function setBrowserExitListener(fn) {
  browserExitListener = typeof fn === 'function' ? fn : null
}

/** 正在 launchBrowser 中的 env（崩溃 exit 时勿触发 UI 关窗刷新） */
/** @type {Set<string>} */
const launchInProgress = new Set()

function isLaunchInProgress(envId) {
  return launchInProgress.has(String(envId))
}

/** 拒绝上传过小的 profile zip，避免污染云端（曾上传 22 字节空包） */
const MIN_PROFILE_UPLOAD_BYTES = 2048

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
  // compact JSON: virtual.dat / browser-list can be large (cookies); pretty-print was slow
  fs.writeFileSync(file, JSON.stringify(data), 'utf8')
}

function sanitizeEnvItemCookies(item) {
  if (!item || !item.cookie) return item
  const cookie = { ...item.cookie }
  if (Array.isArray(cookie.value)) {
    cookie.value = cookie.value.map(c => {
      if (!c || typeof c !== 'object') return c
      return normalizeCookieEntry(c)
    })
  }
  return { ...item, cookie }
}

/**
 * 本机 Worker 已有 Cookie/Storage 时不灌表单 Cookie，避免旧表单覆盖较新本地会话。
 * 空环境仍允许注入（首次导入/登录需要）。
 */
function shouldInjectFormCookies(workerDir, cookie) {
  if (
    !cookie ||
    Number(cookie.mode) !== 1 ||
    !Array.isArray(cookie.value) ||
    cookie.value.length === 0
  ) {
    return { inject: false, reason: 'no-form-cookies' }
  }
  if (profileSync.hasLocalSyncData(workerDir)) {
    return { inject: false, reason: 'local-session-present' }
  }
  return { inject: true, reason: 'empty-local-profile' }
}

function readAppliedCookieRev(workerDir) {
  try {
    return String(fs.readFileSync(path.join(workerDir, APPLIED_COOKIE_REV_FILE), 'utf8') || '').trim()
  } catch (_) {
    return ''
  }
}

function writeAppliedCookieRev(workerDir, rev) {
  if (!rev) return
  try {
    fs.writeFileSync(path.join(workerDir, APPLIED_COOKIE_REV_FILE), String(rev), 'utf8')
  } catch (err) {
    warnNative('CDP cookie rev write failed', {
      error: err && err.message ? err.message : String(err)
    })
  }
}

/**
 * 挂机：表单 Cookie 指纹变了，或旧数据从未应用过，才注入。
 * 指纹一致则信任本地会话。
 */
function sessionInjectDecision(workerDir, cookie) {
  if (
    !cookie ||
    Number(cookie.mode) !== 1 ||
    !Array.isArray(cookie.value) ||
    cookie.value.length === 0
  ) {
    return { inject: false, reason: 'no-form-cookies', rev: '' }
  }
  const rev = cookie.rev ? String(cookie.rev) : fingerprintCookies(cookie.value)
  const applied = readAppliedCookieRev(workerDir)
  if (cookie.rev) {
    if (applied && applied === String(cookie.rev)) {
      return { inject: false, reason: 'rev-match', rev }
    }
    return {
      inject: true,
      reason: applied ? 'rev-changed' : 'rev-unapplied',
      rev: String(cookie.rev)
    }
  }
  if (!applied) {
    return { inject: true, reason: 'legacy-unapplied', rev }
  }
  return { inject: false, reason: 'legacy-already-applied', rev }
}

/**
 * @returns {Promise<{ skipped: boolean, reason: string, ok?: number, fail?: number }>}
 */
async function maybeInjectFormCookies(envId, workerDir, debuggingPort, cookie, label) {
  const id = String(envId)
  const session = label === 'session'
  const decision = session
    ? sessionInjectDecision(workerDir, cookie)
    : shouldInjectFormCookies(workerDir, cookie)
  if (!decision.inject) {
    if (
      decision.reason === 'local-session-present' ||
      decision.reason === 'rev-match' ||
      decision.reason === 'legacy-already-applied'
    ) {
      logNative('CDP cookie inject skipped', {
        envId: id,
        reason: decision.reason,
        sessionMode: session
      })
    }
    return { skipped: true, reason: decision.reason }
  }
  const result = await cdpNavigate.injectCookies(debuggingPort, cookie.value, 15000)
  if (session && decision.rev && result && Number(result.ok) > 0) {
    writeAppliedCookieRev(workerDir, decision.rev)
  }
  console.log(
    `[native-runtime] ${label} CDP cookie inject envId=`,
    id,
    'ok=',
    result.ok,
    'fail=',
    result.fail
  )
  logNative('CDP cookie inject', {
    envId: id,
    ok: result.ok,
    fail: result.fail,
    sessionMode: label === 'session'
  })
  if (result.fail > 0 && result.errors && result.errors.length) {
    console.warn(
      '[native-runtime] CDP cookie inject errors:',
      result.errors.slice(0, 5).join('; ')
    )
    warnNative('CDP cookie inject errors', {
      envId: id,
      errors: result.errors.slice(0, 5)
    })
  }
  return { skipped: false, reason: decision.reason, ok: result.ok, fail: result.fail }
}

function parseGlobalDataPayload(raw) {
  if (raw == null || raw === '') {
    return {}
  }
  let data = raw
  for (let i = 0; i < 3; i++) {
    if (typeof data !== 'string') {
      break
    }
    try {
      data = JSON.parse(data)
    } catch {
      return {}
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {}
  }
  return data
}

/**
 * 未配置 apiLink / Channel 时落到自建 IP 库（cloudApiBase + /api/ip-geo）。
 * 不覆盖用户已填写的第三方 URL。
 */
function ensureIpGeoDefaults(data) {
  const next = data && typeof data === 'object' ? { ...data } : {}
  let changed = false
  if (!String(next.apiLink || '').trim()) {
    next.apiLink = cloudSync.getDefaultIpGeoApiLink()
    next.Channel = 'selfhost'
    changed = true
  } else if (!String(next.Channel || '').trim()) {
    next.Channel = 'selfhost'
    changed = true
  }
  return { data: next, changed }
}

function readGlobalDataFile() {
  const raw = fs.existsSync(userDataFile) ? fs.readFileSync(userDataFile, 'utf8') : '{}'
  const data = parseGlobalDataPayload(raw)
  const { data: withDefaults, changed } = ensureIpGeoDefaults(data)
  const normalized = JSON.stringify(withDefaults)
  if (changed || (raw.trim() && raw.trim() !== normalized)) {
    ensureDir(path.dirname(userDataFile))
    fs.writeFileSync(userDataFile, normalized, 'utf8')
  }
  return withDefaults
}

function writeGlobalDataFile(payload) {
  const data = parseGlobalDataPayload(
    typeof payload === 'string' ? payload : JSON.stringify(payload || {})
  )
  ensureDir(path.dirname(userDataFile))
  fs.writeFileSync(userDataFile, JSON.stringify(data), 'utf8')
}

function syncWorkerProfiles(data) {
  const users = (data && data.users) || []
  ensureDir(workersRoot)
  for (const item of users) {
    const safe = sanitizeEnvItemCookies(item)
    const workerDir = path.join(workersRoot, String(safe.id))
    ensureDir(workerDir)
    writeJson(path.join(workerDir, 'virtual.dat'), { users: [safe] })
  }
}

/** Only rewrite virtual.dat for given env ids (list refresh / single upsert). */
function syncWorkerProfilesByIds(data, ids) {
  const idSet = new Set((ids || []).map(id => String(id)))
  if (!idSet.size) return
  const users = ((data && data.users) || []).filter(item => idSet.has(String(item.id)))
  syncWorkerProfiles({ users })
}

/**
 * 确保本地 browser-list.json 存在该环境的完整配置；
 * 若因摘要分页 (skipBridgeSync) 或 localStorage 满额导致本地缺失，直接从云端拉取并合并落盘。
 */
async function ensureEnvInListFile(envId, req) {
  const id = String(envId)
  const data = readJson(listFile, { users: [] })
  const users = Array.isArray(data && data.users) ? data.users : []
  const existing = users.find(u => u && String(u.id) === id)
  if (existing && existing.cookie != null && existing.ua != null) {
    return existing
  }
  const token = getCloudToken(req)
  if (!token) {
    return existing || null
  }
  try {
    const base = cloudSync.getCloudApiBase()
    const res = await fetch(`${base}/api/environments/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json'
      }
    })
    if (!res.ok) return existing || null
    const body = await res.json().catch(() => null)
    const item = (body && body.data) || body
    if (!item || item.id == null) return existing || null
    const safe = sanitizeEnvItemCookies(item)
    const latestData = readJson(listFile, { users: [] })
    const latestUsers = Array.isArray(latestData && latestData.users) ? latestData.users : []
    const idx = latestUsers.findIndex(u => u && String(u.id) === id)
    if (idx >= 0) {
      latestUsers[idx] = { ...latestUsers[idx], ...safe }
    } else {
      latestUsers.push(safe)
    }
    writeJson(listFile, { users: latestUsers })
    const workerDir = path.join(workersRoot, id)
    ensureDir(workerDir)
    writeJson(path.join(workerDir, 'virtual.dat'), { users: [safe] })
    return safe
  } catch (err) {
    warnNative('ensureEnvInListFile.failed', {
      envId: id,
      error: (err && err.message) || String(err)
    })
    return existing || null
  }
}

/** 启动前从 browser-list.json 刷新该环境的 virtual.dat */
function refreshWorkerVirtualDat(envId) {
  const id = String(envId)
  const data = readJson(listFile, { users: [] })
  const item = (data.users || []).find(u => String(u.id) === id)
  if (!item) {
    const vdatPath = path.join(workersRoot, id, 'virtual.dat')
    const fallback = readJson(vdatPath, null)
    const vItem = fallback && Array.isArray(fallback.users) && fallback.users[0]
    if (vItem && String(vItem.id) === id) {
      return sanitizeEnvItemCookies(vItem)
    }
    throw new Error(
      `环境 ${id} 不在本地 browser-list.json，请先保存环境后再启动`
    )
  }
  const safe = sanitizeEnvItemCookies(item)
  const workerDir = path.join(workersRoot, id)
  ensureDir(workerDir)
  writeJson(path.join(workerDir, 'virtual.dat'), { users: [safe] })
  return safe
}

/**
 * 解析启动落地 URL：自定义主页优先；缺省默认京东到家门店页。
 * virtual-worker 仅当 homepage.mode===2（显式 IP 探测）时使用。
 */
const DEFAULT_LAUNCH_HOMEPAGE = 'https://store.jddj.com/'

function resolveLaunchStartupUrl(item) {
  const homepage = item && item.homepage
  const mode = homepage != null ? Number(homepage.mode) : NaN

  // mode=2：显式走 IP/virtual-worker 探测页
  if (mode === 2) {
    const globalData = readGlobalDataFile()
    const apiLink = String(
      (globalData && globalData.apiLink) || cloudSync.getDefaultIpGeoApiLink()
    ).trim()
    if (apiLink) {
      return `chrome://virtual-worker/?apiLink=${encodeURIComponent(apiLink)}`
    }
  }

  if (homepage && mode === 1) {
    const raw = String(homepage.value || '').trim()
    if (raw) {
      if (/^https?:\/\//i.test(raw) || /^chrome:\/\//i.test(raw)) {
        return raw
      }
      return `https://${raw}`
    }
  }

  // mode=0 / 缺省 / 空 value：产品默认主页（不再默默落到 virtual-worker）
  return DEFAULT_LAUNCH_HOMEPAGE
}

function isHttpStartupUrl(url) {
  return /^https?:\/\//i.test(String(url || ''))
}

/**
 * 启动前写入 Chromium Preferences，避免恢复会话任务留下的页面。
 */
function applyStartupPreferences(workerDir, startupUrl) {
  if (!isHttpStartupUrl(startupUrl)) return
  const prefPath = path.join(workerDir, 'Default', 'Preferences')
  ensureDir(path.dirname(prefPath))
  let prefs = {}
  try {
    if (fs.existsSync(prefPath)) {
      prefs = JSON.parse(fs.readFileSync(prefPath, 'utf8'))
    }
  } catch (err) {
    console.warn('[native-runtime] Preferences parse failed, recreating:', err.message)
    prefs = {}
  }
  if (!prefs.session || typeof prefs.session !== 'object') {
    prefs.session = {}
  }
  // 4 = Open a specific set of URLs；清掉会话恢复相关字段，避免回到刷新店铺留下的页
  prefs.session.restore_on_startup = 4
  prefs.session.startup_urls = [startupUrl]
  delete prefs.session.urls_to_restore_on_startup
  delete prefs.session.startup_urls_migration
  if (prefs.profile && typeof prefs.profile === 'object') {
    delete prefs.profile.exited_cleanly
  }
  writeJson(prefPath, prefs)
  console.log('[native-runtime] Preferences startup_urls=', startupUrl)
}

/** 会话任务结束后清理 Preferences，避免污染下次人工启动 */
function clearSessionStartupPollution(workerDir) {
  const prefPath = path.join(workerDir, 'Default', 'Preferences')
  if (!fs.existsSync(prefPath)) return
  try {
    const prefs = JSON.parse(fs.readFileSync(prefPath, 'utf8'))
    if (!prefs.session || typeof prefs.session !== 'object') return
    delete prefs.session.urls_to_restore_on_startup
    prefs.session.restore_on_startup = 4
    prefs.session.startup_urls = [DEFAULT_LAUNCH_HOMEPAGE]
    writeJson(prefPath, prefs)
  } catch (err) {
    console.warn('[native-runtime] clearSessionStartupPollution failed:', err.message)
  }
}

function getRunningIds() {
  const ids = []
  for (const [id, proc] of running.entries()) {
    if (proc.exitCode == null && !proc.killed) ids.push(id)
    else running.delete(id)
  }
  return ids
}

/** 用户手动打开的窗口（非挂机会话）。这些环境本轮跳过，其它店继续刷。 */
function listManualBrowserIds() {
  const ids = []
  for (const [id, proc] of running.entries()) {
    if (!proc || proc.exitCode != null || proc.killed) {
      running.delete(id)
      continue
    }
    if (!proc.vbSessionMode) ids.push(String(id))
  }
  return ids
}

function hasManualBrowserRunning() {
  return listManualBrowserIds().length > 0
}

function extractBearerToken(req) {
  const header = String((req && req.headers && req.headers.authorization) || '')
  const match = header.match(/^Bearer\s+(.+)$/i)
  return match ? match[1].trim() : ''
}

function getCloudToken(req) {
  const fromRequest = extractBearerToken(req)
  if (fromRequest) return fromRequest
  return process.env.CLOUD_API_TOKEN || ''
}

function allocateDebugPort() {
  for (let port = DEBUG_PORT_MIN; port <= DEBUG_PORT_MAX; port++) {
    if (!allocatedDebugPorts.has(port)) {
      allocatedDebugPorts.add(port)
      return port
    }
  }
  throw new Error(`无可用 debugging 端口（${DEBUG_PORT_MIN}-${DEBUG_PORT_MAX} 已耗尽）`)
}

function releaseDebugPort(port) {
  if (port != null) {
    allocatedDebugPorts.delete(port)
  }
}

function releaseDebugPortForEnv(envId) {
  const port = envDebugPorts.get(envId)
  if (port != null) {
    releaseDebugPort(port)
    envDebugPorts.delete(envId)
  }
}

function getEnvDebugPort(envId) {
  const id = String(envId)
  const port = envDebugPorts.get(id)
  return port != null ? port : null
}

/**
 * Resolve CDP DevTools frontend URL for a running env.
 * @returns {Promise<{ port: number|null, url: string|null, error?: string }>}
 */
async function getEnvDebugInfo(envId) {
  const id = String(envId)
  const port = getEnvDebugPort(id)
  if (port == null) {
    return { port: null, url: null, error: '环境未运行或无 debugging 端口' }
  }
  const fallback = `http://127.0.0.1:${port}/json/list`
  try {
    const targets = await cdpNavigate.listTargets(port)
    const page =
      targets.find(t => t.type === 'page' && t.devtoolsFrontendUrl) ||
      targets.find(t => t.devtoolsFrontendUrl) ||
      targets[0]
    let url = fallback
    if (page && page.devtoolsFrontendUrl) {
      const df = String(page.devtoolsFrontendUrl)
      if (/^https?:\/\//i.test(df)) {
        url = df
      } else {
        url = `http://127.0.0.1:${port}${df.startsWith('/') ? '' : '/'}${df}`
      }
    }
    return { port, url }
  } catch (err) {
    const msg = err && err.message ? err.message : String(err)
    warnNative('getEnvDebugInfo failed', { envId: id, port, error: msg })
    return { port, url: fallback, error: msg }
  }
}

/**
 * 云端较新则 pull。fail-soft：失败只打日志。
 * @param {string} id
 * @param {object} req
 * @param {{ timeoutMs?: number }} [options] 超时后中止等待（下载可能仍在后台；不阻断启动）
 */
async function pullProfileIfNeeded(id, req, options = {}) {
  const token = getCloudToken(req)
  if (!token) {
    logNative('cloud.pull', { envId: id, pulled: false, reason: 'no-token' })
    return { pulled: false, reason: 'no-token' }
  }

  const workerDir = path.join(workersRoot, id)
  const timeoutMs =
    options.timeoutMs != null && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : 0

  const doPull = async () => {
    const decision = await cloudSync.shouldPullFromCloud(id, workerDir, token)
    if (!decision.pull) {
      logNative('cloud.pull', {
        envId: id,
        pulled: false,
        reason: decision.reason,
        cloudVersion:
          decision.cloudMeta && decision.cloudMeta.version != null
            ? decision.cloudMeta.version
            : null
      })
      return { pulled: false, reason: decision.reason, cloudMeta: decision.cloudMeta }
    }

    logNative('cloud.pull', {
      envId: id,
      pulled: true,
      phase: 'download-start',
      reason: decision.reason,
      cloudVersion:
        decision.cloudMeta && decision.cloudMeta.version != null
          ? decision.cloudMeta.version
          : null
    })
    const result = await cloudSync.downloadSnapshot(id, workerDir, token)
    logNative('cloud.pull', {
      envId: id,
      pulled: true,
      phase: 'download-ok',
      reason: decision.reason,
      extracted: result && result.extracted
    })
    return {
      pulled: true,
      reason: decision.reason,
      cloudMeta: decision.cloudMeta,
      extracted: result && result.extracted
    }
  }

  try {
    if (!timeoutMs) {
      return await doPull()
    }
    let timer = null
    const result = await Promise.race([
      doPull(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`cloud pull 超时 (${timeoutMs}ms)`))
        }, timeoutMs)
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
    return result
  } catch (err) {
    console.error('[native-runtime] cloud pull failed:', err.message)
    warnNative('cloud.pull', { envId: id, pulled: false, reason: 'error', error: err.message })
    return { pulled: false, reason: 'error', error: err.message }
  }
}

async function uploadPackedSnapshot(id, zipPath, req) {
  const token = getCloudToken(req)
  if (!token) {
    throw new Error('未登录，无法上传云快照')
  }
  let size = 0
  try {
    size = fs.statSync(zipPath).size
  } catch (_) {
    size = 0
  }
  if (size < MIN_PROFILE_UPLOAD_BYTES) {
    warnNative('cloud.upload', {
      envId: String(id),
      skipped: true,
      reason: 'zip-too-small',
      size
    })
    const err = new Error(`拒绝上传过小的 profile 快照（${size} bytes），避免污染云端`)
    err.code = 'ZIP_TOO_SMALL'
    throw err
  }

  const meta = await cloudSync.uploadSnapshot(id, zipPath, token)
  console.log(
    '[native-runtime] cloud upload ok: envId=',
    id,
    'version=',
    meta.version,
    'size=',
    meta.size
  )
  // 成功上传新版本后清除 crash-skip，允许其它机器再拉
  try {
    const skip = cloudSync.readCrashSkipVersion(id)
    if (skip != null && meta && meta.version != null && Number(meta.version) !== Number(skip)) {
      cloudSync.clearCrashSkipVersion(id)
      logNative('cloud.crash-skip.clear', {
        envId: String(id),
        clearedVersion: skip,
        newVersion: meta.version
      })
    }
  } catch (_) {
    /* ignore */
  }
  return meta
}

/**
 * 把本机已有的 Cookie/存储打成快照上传。
 * 没有可打包资料或 zip 过小则跳过，不占云端版本。
 * @param {string} id
 * @param {object} req
 * @param {{ requireLoggedIn?: boolean, ignoreGuestBlock?: boolean, reason?: string, throwOnError?: boolean }} [options]
 */
async function publishLocalProfile(id, req, options = {}) {
  const envId = String(id)
  const trigger = options.reason || 'publish'
  const token = getCloudToken(req)
  if (!token) {
    logNative('profile.publish', { envId, skipped: true, reason: 'no-token', trigger })
    return { uploaded: false, reason: 'no-token' }
  }
  if (!options.ignoreGuestBlock && isGuestPublishBlocked(envId)) {
    logNative('profile.publish', {
      envId,
      skipped: true,
      reason: 'guest-no-snapshot',
      trigger
    })
    return { uploaded: false, reason: 'guest-no-snapshot' }
  }
  const workerDir = path.join(workersRoot, envId)
  if (options.requireLoggedIn !== false) {
    const loggedIn = sessionWorker.isLocalProfileLoggedIn(envId)
    if (!loggedIn) {
      logNative('profile.publish', {
        envId,
        skipped: true,
        reason: 'no-user-cookie',
        trigger
      })
      return { uploaded: false, reason: 'no-user-cookie' }
    }
  }
  if (!profileSync.hasLocalSyncData(workerDir)) {
    logNative('profile.publish', {
      envId,
      skipped: true,
      reason: 'no-local-data',
      trigger
    })
    return { uploaded: false, reason: 'no-local-data' }
  }

  try {
    const outDir = profileSync.getSnapshotsDir(envId)
    ensureDir(outDir)
    const outPath = path.join(outDir, `profile-${Date.now()}.zip`)
    const packed = profileSync.packProfile(workerDir, { outputPath: outPath })
    const size = packed && packed.size ? packed.size : 0
    if (size < MIN_PROFILE_UPLOAD_BYTES) {
      warnNative('profile.publish', {
        envId,
        skipped: true,
        reason: 'zip-too-small',
        size,
        trigger
      })
      return { uploaded: false, reason: 'zip-too-small', size }
    }
    const meta = await uploadPackedSnapshot(envId, packed.path, req)
    logNative('profile.publish', {
      envId,
      uploaded: true,
      trigger,
      size,
      version: meta && meta.version
    })
    return { uploaded: true, reason: 'ok', size, meta }
  } catch (err) {
    const gate = (err && (err.reason || err.code)) || 'error'
    warnNative('profile.publish', {
      envId,
      uploaded: false,
      trigger,
      reason: gate,
      error: err && err.message ? err.message : String(err)
    })
    if (options.throwOnError) throw err
    return {
      uploaded: false,
      reason: gate,
      error: err && err.message ? err.message : String(err)
    }
  }
}

async function getProfileSyncStatus(id, req) {
  const token = getCloudToken(req)
  const workerDir = path.join(workersRoot, id)
  const localMeta = profileSync.getProfileLocalMeta(workerDir)
  const localCloudMeta = cloudSync.readLocalCloudMeta(id)

  let cloudMeta = null
  let cloudError = null
  if (token) {
    try {
      cloudMeta = await cloudSync.getSnapshotMeta(id, token)
    } catch (err) {
      cloudError = err.message
    }
  } else {
    cloudError = '请先登录'
  }

  let status = 'unknown'
  if (!token) {
    status = 'no-auth'
  } else if (cloudError && !cloudMeta) {
    status = 'error'
  } else if (!cloudMeta) {
    status = localMeta.fileCount > 0 ? 'local-only' : 'no-cloud'
  } else if (!localMeta.fileCount && !localCloudMeta) {
    status = 'cloud-only'
  } else if (
    localMeta.fileCount > 0 &&
    (!localCloudMeta || localCloudMeta.version == null)
  ) {
    // 与 shouldPullFromCloud 的 local-without-meta 一致：有本机会话但无 meta，自动 pull 不会覆盖
    status = 'local-without-meta'
  } else if (!localCloudMeta || localCloudMeta.version == null) {
    status = 'cloud-newer'
  } else if (cloudMeta.version > localCloudMeta.version) {
    status = 'cloud-newer'
  } else if (cloudMeta.version < localCloudMeta.version) {
    status = 'local-newer'
  } else {
    status = 'synced'
  }

  return {
    envId: id,
    localFileCount: localMeta.fileCount,
    localVersion: localCloudMeta && localCloudMeta.version != null ? localCloudMeta.version : null,
    localUpdatedAt: (localCloudMeta && localCloudMeta.updatedAt) || null,
    cloudVersion: cloudMeta && cloudMeta.version != null ? cloudMeta.version : null,
    cloudUpdatedAt: (cloudMeta && cloudMeta.updatedAt) || null,
    status,
    cloudError
  }
}

async function syncProfileToCloud(id, req) {
  const runningIds = getRunningIds()
  if (runningIds.includes(id)) {
    throw new Error('请先关闭该指纹浏览器再上传')
  }

  const loggedIn = sessionWorker.isLocalProfileLoggedIn(id)
  if (!loggedIn) {
    warnNative('manual.upload', {
      envId: String(id),
      skipped: true,
      reason: 'no-user-cookie',
      loggedIn: false
    })
    throw new Error('未登录到家（缺少 Cookie user），已跳过上传到云端')
  }

  const workerDir = path.join(workersRoot, id)
  const outDir = profileSync.getSnapshotsDir(id)
  ensureDir(outDir)
  const outPath = path.join(outDir, `profile-${Date.now()}.zip`)
  const packed = profileSync.packProfile(workerDir, { outputPath: outPath })
  const meta = await uploadPackedSnapshot(id, packed.path, req)
  logNative('manual.upload', {
    envId: String(id),
    ok: true,
    loggedIn: true,
    reason: 'ok',
    version: meta && meta.version
  })
  return { action: 'upload', packed, meta }
}

function manualPullRefuseMessage(decision) {
  const reason = decision && decision.reason
  const cloudVersion =
    decision && decision.cloudMeta && decision.cloudMeta.version != null
      ? Number(decision.cloudMeta.version)
      : null
  const localVersion =
    decision && decision.localCloudMeta && decision.localCloudMeta.version != null
      ? Number(decision.localCloudMeta.version)
      : null
  if (reason === 'local-without-meta') {
    return '本机有尚未上传的登录数据，拉取会覆盖真实 Cookie。请先在这台电脑上传到云端。'
  }
  if (reason === 'cloud-snapshot-too-small') {
    return '云端快照过小，已拒绝拉取，以免覆盖本机资料。'
  }
  if (reason === 'no-cloud-snapshot') {
    return '云端无快照。请先在已登录的那台电脑打开浏览器，登录资料会自动上传。'
  }
  if (reason === 'crash-skip-version') {
    return '该云端快照曾导致启动崩溃，已拒绝拉取。'
  }
  if (
    cloudVersion != null &&
    localVersion != null &&
    cloudVersion < localVersion
  ) {
    return '本机资料比云端新，已拒绝拉取以免覆盖。'
  }
  return ''
}

async function syncProfileFromCloud(id, req) {
  const runningIds = getRunningIds()
  if (runningIds.includes(id)) {
    throw new Error('请先关闭该指纹浏览器再拉取')
  }

  const token = getCloudToken(req)
  if (!token) {
    warnNative('cloud.pull.manual', { envId: id, error: 'no-token' })
    throw new Error('请先登录')
  }

  const workerDir = path.join(workersRoot, id)
  const decision = await cloudSync.shouldPullFromCloud(id, workerDir, token)
  if (!decision.pull) {
    const message = manualPullRefuseMessage(decision)
    warnNative('cloud.pull.manual', {
      envId: id,
      pulled: false,
      reason: decision.reason,
      cloudVersion:
        decision.cloudMeta && decision.cloudMeta.version != null
          ? decision.cloudMeta.version
          : null,
      localVersion:
        decision.localCloudMeta && decision.localCloudMeta.version != null
          ? decision.localCloudMeta.version
          : null
    })
    if (message) throw new Error(message)
    return {
      action: 'pull',
      pulled: false,
      reason: decision.reason || 'up-to-date',
      cloudMeta: decision.cloudMeta || null
    }
  }

  ensureDir(workerDir)
  logNative('cloud.pull.manual', { envId: id, phase: 'start', reason: decision.reason })
  const result = await cloudSync.downloadSnapshot(id, workerDir, token)
  if (!result) {
    warnNative('cloud.pull.manual', { envId: id, result: 'no-snapshot' })
    throw new Error('云端无快照。请先在已登录的那台电脑打开浏览器，登录资料会自动上传。')
  }
  logNative('cloud.pull.manual', {
    envId: id,
    phase: 'ok',
    reason: decision.reason,
    extracted: result.extracted,
    version: result.cloudMeta && result.cloudMeta.version
  })
  return { action: 'pull', pulled: true, ...result }
}

function getEnvCrxIds(envId) {
  const data = readJson(listFile, { users: [] })
  const item = (data.users || []).find(u => String(u.id) === String(envId))
  if (!item) return []
  return (item.crxIds || []).map(String)
}

/** Windows NTSTATUS 类异常退出码（如 0xC0000005 ACCESS_VIOLATION） */
function isAbnormalExitCode(code) {
  if (code == null) return false
  const n = Number(code)
  if (!Number.isFinite(n)) return false
  // Node 在 Win 上常返回无符号值（3221225477 === 0xC0000005）
  return n < 0 || n > 255
}

const SINGLETON_LOCK_FILES = ['SingletonLock', 'SingletonCookie', 'SingletonSocket']

function hasSingletonLock(workerDir) {
  return SINGLETON_LOCK_FILES.some(name => {
    try {
      return fs.existsSync(path.join(workerDir, name))
    } catch (_) {
      return false
    }
  })
}

function shouldPurgeExtensions(envId, sessionMode) {
  const id = String(envId)
  if (uncleanLaunch.has(id)) return true
  if (sessionMode) return false
  const ver = cloudSync.readCrashSkipVersion(id)
  if (ver == null) return false
  return purgedCrashSkip.get(id) !== ver
}

function markPurgedCrashSkip(envId) {
  const id = String(envId)
  const ver = cloudSync.readCrashSkipVersion(id)
  if (ver != null) purgedCrashSkip.set(id, ver)
}

function launchNeedsProcessScan(envId, workerDir) {
  const id = String(envId)
  const tracked = running.get(id)
  if (tracked && tracked.exitCode == null && !tracked.killed) return true
  if (hasSingletonLock(workerDir)) return true
  if (uncleanLaunch.has(id)) return true
  return false
}

function clearSingletonLocks(workerDir) {
  for (const name of SINGLETON_LOCK_FILES) {
    const p = path.join(workerDir, name)
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p)
    } catch (err) {
      console.warn('[native-runtime] clear lock failed:', p, err.message)
    }
  }
}

/** Chromium profile 内扩展相关目录（相对 Default/） */
const EXTENSION_POLLUTION_DIRS = [
  'Extensions',
  'Local Extension Settings',
  'Extension State',
  'Extension Rules',
  'Extension Scripts',
  'Extension Cookies'
]

/** 可能导致内核 ACCESS_VIOLATION 的 Cookie 相关相对路径 */
const COOKIE_STORE_REL_PATHS = [
  'Cookies',
  'Cookies-journal',
  'Network/Cookies',
  'Network/Cookies-journal',
  'Network/Cookies-wal',
  'Network/Cookies-shm',
  'Default/Cookies',
  'Default/Cookies-journal',
  'Default/Network/Cookies',
  'Default/Network/Cookies-journal',
  'Default/Network/Cookies-wal',
  'Default/Network/Cookies-shm'
]

/**
 * 清空 profile 内 Cookie 存储 + virtual.dat 中的 cookie 字段（保留其余会话文件）。
 * @returns {{ removed: string[], virtualCleared: boolean }}
 */
function stripCookieStores(workerDir) {
  const removed = []
  const root = String(workerDir)
  for (const rel of COOKIE_STORE_REL_PATHS) {
    const p = path.join(root, rel)
    try {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p)
        removed.push(rel)
      }
    } catch (err) {
      warnNative('worker.profile.strip-cookie-failed', {
        path: p,
        error: err && err.message ? err.message : String(err)
      })
    }
  }
  let virtualCleared = false
  const vdat = path.join(root, 'virtual.dat')
  try {
    if (fs.existsSync(vdat)) {
      const raw = JSON.parse(fs.readFileSync(vdat, 'utf8'))
      const users = Array.isArray(raw && raw.users) ? raw.users : []
      for (const u of users) {
        if (u && typeof u === 'object') {
          if (u.cookie) u.cookie = { mode: 0, value: [] }
          if (Array.isArray(u.cookies)) u.cookies = []
        }
      }
      writeJson(vdat, raw && typeof raw === 'object' ? raw : { users })
      virtualCleared = true
    }
  } catch (err) {
    warnNative('worker.profile.strip-virtual-cookie-failed', {
      error: err && err.message ? err.message : String(err)
    })
  }
  if (removed.length || virtualCleared) {
    logNative('worker.profile.strip-cookies', {
      removed,
      virtualCleared
    })
  }
  return { removed, virtualCleared }
}

/** 强制 virtual.dat 内 cookie.mode=0，避免表单 Cookie 再次灌入过大数据 */
function forceCookieModeOff(workerDir) {
  const vdat = path.join(String(workerDir), 'virtual.dat')
  try {
    if (!fs.existsSync(vdat)) return false
    const raw = JSON.parse(fs.readFileSync(vdat, 'utf8'))
    if (!raw || !Array.isArray(raw.users)) return false
    for (const u of raw.users) {
      if (u && typeof u === 'object') u.cookie = { mode: 0, value: [] }
    }
    writeJson(vdat, raw)
    return true
  } catch (_) {
    return false
  }
}

/**
 * 把当前本机已知的云端 version 标为 crash-skip（启动 AV 后调用）。
 */
function markLocalCloudVersionAsCrashSkip(envId) {
  try {
    const meta = cloudSync.readLocalCloudMeta(envId)
    if (meta && meta.version != null) {
      return cloudSync.markCrashSkipVersion(envId, meta.version)
    }
  } catch (_) {
    /* ignore */
  }
  return null
}

/**
 * 清洗曾 --load-extension 留下的 profile 污染，避免脏环境 CDP ECONNREFUSED / 秒退。
 * 不删 Cookies / Local Storage / IndexedDB。
 * @param {string} workerDir
 * @returns {{ removedDirs: string[], prefsCleared: boolean }}
 */
function purgeExtensionPollution(workerDir) {
  const removedDirs = []
  const defaultDir = path.join(String(workerDir), 'Default')
  for (const name of EXTENSION_POLLUTION_DIRS) {
    const p = path.join(defaultDir, name)
    try {
      if (fs.existsSync(p)) {
        fs.rmSync(p, { recursive: true, force: true })
        removedDirs.push(name)
      }
    } catch (err) {
      warnNative('password-sync.purge.dir-failed', {
        path: name,
        error: err && err.message ? err.message : String(err)
      })
    }
  }
  // 历史误放在 user-data-dir 内的扩展目录
  try {
    passwordSyncExtension.cleanupLegacyWorkerExtDir(workerDir)
  } catch (_) {
    /* ignore */
  }

  let prefsCleared = false
  for (const prefName of ['Preferences', 'Secure Preferences']) {
    const prefPath = path.join(defaultDir, prefName)
    if (!fs.existsSync(prefPath)) continue
    try {
      const prefs = JSON.parse(fs.readFileSync(prefPath, 'utf8'))
      if (prefs && typeof prefs === 'object' && prefs.extensions != null) {
        delete prefs.extensions
        writeJson(prefPath, prefs)
        prefsCleared = true
      }
    } catch (err) {
      warnNative('password-sync.purge.prefs-failed', {
        file: prefName,
        error: err && err.message ? err.message : String(err)
      })
    }
  }

  if (removedDirs.length || prefsCleared) {
    logNative('password-sync.purge', {
      workerDir: String(workerDir),
      removedDirs,
      prefsCleared
    })
  }
  return { removedDirs, prefsCleared }
}

/**
 * 备份并重建 Workers/{envId}（内核无扩展仍 ACCESS_VIOLATION 时用）。
 * 备份目录：Workers/{id}.corrupt-{timestamp}，不立即删除以便人工排查。
 * @returns {{ backupPath: string | null, reset: boolean }}
 */
async function backupAndResetWorkerProfile(envId, workerDir) {
  const id = String(envId)
  const dir = String(workerDir)
  let backupPath = null
  try {
    await killStaleWorkerProcesses(id, dir)
  } catch (_) {
    /* ignore */
  }
  clearSingletonLocks(dir)
  if (fs.existsSync(dir)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    backupPath = `${dir}.corrupt-${stamp}`
    try {
      // 若目标已存在则加后缀
      let dest = backupPath
      let n = 0
      while (fs.existsSync(dest)) {
        n += 1
        dest = `${backupPath}-${n}`
      }
      backupPath = dest
      fs.renameSync(dir, backupPath)
      logNative('worker.profile.backup', { envId: id, backupPath })
    } catch (err) {
      warnNative('worker.profile.backup-failed', {
        envId: id,
        error: err && err.message ? err.message : String(err)
      })
      // rename 失败则尝试 rm（仍继续重建）
      removeDirSafe(dir)
      backupPath = null
    }
  }
  ensureDir(dir)
  try {
    refreshWorkerVirtualDat(id)
  } catch (err) {
    warnNative('worker.profile.refresh-virtual', {
      envId: id,
      error: err && err.message ? err.message : String(err)
    })
  }
  logNative('worker.profile.reset', { envId: id, backupPath })
  return { backupPath, reset: true }
}

/**
 * 强制从云端拉取 profile（本地已清空后）。
 * 若云端 version 已标记为 crash-skip，则跳过，避免把崩溃快照再解压回来。
 */
async function forcePullWorkerProfile(envId, req, options = {}) {
  const id = String(envId)
  const token = getCloudToken(req)
  if (!token) {
    logNative('cloud.pull', { envId: id, pulled: false, reason: 'no-token', force: true })
    return { pulled: false, reason: 'no-token' }
  }
  const workerDir = path.join(workersRoot, id)
  ensureDir(workerDir)
  const timeoutMs =
    options.timeoutMs != null && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : 60000

  const crashSkip = cloudSync.readCrashSkipVersion(id)
  if (crashSkip != null) {
    try {
      const cloudMeta = await cloudSync.getSnapshotMeta(id, token)
      if (cloudMeta && cloudMeta.version != null && Number(cloudMeta.version) === Number(crashSkip)) {
        warnNative('cloud.pull', {
          envId: id,
          pulled: false,
          reason: 'crash-skip-version',
          force: true,
          crashSkipVersion: crashSkip
        })
        return { pulled: false, reason: 'crash-skip-version', crashSkipVersion: crashSkip }
      }
    } catch (err) {
      warnNative('cloud.pull', {
        envId: id,
        force: true,
        phase: 'crash-skip-meta-check',
        error: err && err.message ? err.message : String(err)
      })
    }
  }

  try {
    let timer = null
    const result = await Promise.race([
      cloudSync.downloadSnapshot(id, workerDir, token),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`cloud force-pull 超时 (${timeoutMs}ms)`))
        }, timeoutMs)
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
    if (!result) {
      logNative('cloud.pull', { envId: id, pulled: false, reason: 'no-cloud-snapshot', force: true })
      return { pulled: false, reason: 'no-cloud-snapshot' }
    }
    const bytes = Number(result.bytes) || 0
    logNative('cloud.pull', {
      envId: id,
      pulled: true,
      reason: 'force-after-reset',
      force: true,
      bytes,
      extracted: result && result.extracted
    })
    return {
      pulled: true,
      reason: 'force-after-reset',
      bytes,
      extracted: result && result.extracted
    }
  } catch (err) {
    const tooSmall = err && err.code === 'CLOUD_SNAPSHOT_TOO_SMALL'
    warnNative('cloud.pull', {
      envId: id,
      pulled: false,
      reason: tooSmall ? 'cloud-snapshot-too-small' : 'force-error',
      force: true,
      bytes: err && err.bytes,
      error: err && err.message ? err.message : String(err)
    })
    return {
      pulled: false,
      reason: tooSmall ? 'cloud-snapshot-too-small' : 'force-error',
      bytes: err && err.bytes,
      error: err && err.message ? err.message : String(err)
    }
  }
}

/**
 * Windows：按 PID 杀进程树（Chromium 会拉起多个同名子进程）。
 */
function execFileAsync(file, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(file, args, opts, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout)
    })
  })
}

function killPidTree(pid) {
  const n = Number(pid)
  if (!Number.isFinite(n) || n <= 0) return false
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill.exe', ['/F', '/T', '/PID', String(n)], {
        stdio: 'ignore',
        windowsHide: true
      })
      return true
    } catch {
      try {
        process.kill(n)
        return true
      } catch {
        return false
      }
    }
  }
  try {
    process.kill(n)
    return true
  } catch {
    return false
  }
}

/**
 * 杀掉占用该环境 user-data-dir / worker-id 的残留内核进程（不含桌面壳本身）。
 * 桌面壳与内核同名 VirtualBrowser.exe，必须用命令行参数区分。
 * @param {{ exceptPids?: Iterable<number|string> }} [options]
 */
async function killStaleWorkerProcesses(envId, workerDir, options = {}) {
  if (process.platform !== 'win32') return { killed: 0 }
  const id = String(envId)
  const workerMarker = `--worker-id=${id}`
  const dirNorm = path.resolve(workerDir).toLowerCase()
  const except = new Set()
  for (const p of options.exceptPids || []) {
    const n = Number(p)
    if (Number.isFinite(n) && n > 0) except.add(n)
  }
  let killed = 0
  try {
    const raw = String(
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          "Get-CimInstance Win32_Process -Filter \"Name='VirtualBrowser.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 15000 }
      ) || ''
    ).trim()
    if (!raw) return { killed: 0 }
    const rows = JSON.parse(raw)
    const list = Array.isArray(rows) ? rows : [rows]
    for (const row of list) {
      const cmd = String((row && row.CommandLine) || '')
      const pid = Number(row && row.ProcessId)
      if (!pid || !cmd) continue
      if (except.has(pid)) continue
      const cmdLower = cmd.toLowerCase()
      const matchWorker = cmd.includes(workerMarker)
      const matchDir =
        cmdLower.includes('--user-data-dir=') && cmdLower.includes(dirNorm)
      // 桌面壳不会带 --worker-id / Workers user-data-dir；助手进程常只有 --type=
      if (!(matchWorker || matchDir)) continue
      if (killPidTree(pid)) {
        killed += 1
        console.log(
          '[native-runtime] killed stale kernel tree pid=',
          pid,
          'envId=',
          id
        )
      }
    }
  } catch (err) {
    console.warn('[native-runtime] list stale processes failed:', err.message)
  }
  return { killed }
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 结束所有指纹内核（管理端退出时用；不杀桌面壳 Electron） */
function killAllWorkerKernels() {
  if (process.platform !== 'win32') return { killed: 0 }
  const workersRootNorm = path.resolve(workersRoot).toLowerCase()
  let killed = 0
  try {
    const raw = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='VirtualBrowser.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 }
    ).trim()
    if (!raw) return { killed: 0 }
    const rows = JSON.parse(raw)
    const list = Array.isArray(rows) ? rows : [rows]
    for (const row of list) {
      const cmd = String((row && row.CommandLine) || '')
      const pid = Number(row && row.ProcessId)
      if (!pid || !cmd) continue
      const cmdLower = cmd.toLowerCase()
      // 内核：worker-id / Workers 目录 / Chrome-bin；桌面壳均不具备
      const looksLikeKernel =
        cmd.includes('--worker-id=') ||
        (cmdLower.includes('--user-data-dir=') &&
          cmdLower.includes(workersRootNorm)) ||
        (/chrome-bin/i.test(cmd) &&
          (cmd.includes('--type=') ||
            cmd.includes('--remote-debugging-port=') ||
            cmd.includes('--worker-id=')))
      if (!looksLikeKernel) continue
      if (killPidTree(pid)) {
        killed += 1
        console.log('[native-runtime] killAllWorkerKernels pid=', pid)
      }
    }
  } catch (err) {
    console.warn('[native-runtime] killAllWorkerKernels failed:', err.message)
  }
  return { killed }
}

/**
 * 启动前：仅在残留进程、Singleton 锁或上次崩溃时扫进程。
 * 扩展目录只在崩溃 / CDP 未就绪时清洗。
 */
async function prepareWorkerForLaunch(envId, workerDir, options = {}) {
  const id = String(envId)
  const tracked = running.get(id)
  const killedPids = []
  const needScan = options.forceScan === true || launchNeedsProcessScan(id, workerDir)
  if (tracked && tracked.exitCode == null && !tracked.killed) {
    const pid = tracked.pid
    try {
      tracked.kill()
    } catch (_) {
      /* ignore */
    }
    if (pid) {
      killPidTree(pid)
      killedPids.push(pid)
    }
    // 仅当仍是该 proc 时才删，避免与并发 relaunch 打架
    if (running.get(id) === tracked) {
      running.delete(id)
      releaseDebugPortForEnv(id)
    }
    // 给旧进程 exit 回调一点时间，降低误杀新 spawn 的窗口
    await sleepMs(250)
  }
  let killed = 0
  if (needScan) {
    const swept = await killStaleWorkerProcesses(envId, workerDir, {
      exceptPids: killedPids
    })
    killed = swept.killed
  }
  clearSingletonLocks(workerDir)
  if (options.purgeExtensions) {
    try {
      purgeExtensionPollution(workerDir)
    } catch (err) {
      warnNative('password-sync.purge.unexpected', {
        envId: id,
        error: err && err.message ? err.message : String(err)
      })
    }
  }
  return { killed, scanned: needScan }
}

function attachExitHandler(proc, id, workerDir, req) {
  proc.on('exit', async code => {
    const current = running.get(id)
    const isCurrent = current === proc
    if (!isCurrent) {
      console.log(
        '[native-runtime] exit ignored (superseded) envId=',
        id,
        'oldPid=',
        proc.pid,
        'currentPid=',
        current && current.pid
      )
      skipNextAutoPack.delete(id)
      // 仍清扫孤儿，但保护 Map 里正在跑的新进程
      const except = []
      if (current && current.pid) except.push(current.pid)
      if (proc.pid) except.push(proc.pid)
      killStaleWorkerProcesses(id, workerDir, { exceptPids: except }).catch(err => {
        console.warn('[native-runtime] superseded exit sweep failed:', err.message)
      })
      return
    }

    running.delete(id)
    releaseDebugPortForEnv(id)
    // 主进程退出后 Chromium 助手进程常残留，扫一遍同 env 的内核树
    try {
      const except = []
      if (proc.pid) except.push(proc.pid)
      const still = running.get(id)
      if (still && still.pid) except.push(still.pid)
      const swept = await killStaleWorkerProcesses(id, workerDir, { exceptPids: except })
      if (swept.killed > 0) {
        console.log(
          '[native-runtime] exit sweep killed=',
          swept.killed,
          'envId=',
          id
        )
      }
    } catch (err) {
      console.warn('[native-runtime] exit sweep failed:', err.message)
    }
    clearSessionStartupPollution(workerDir)
    if (browserExitListener) {
      try {
        const abnormal = isAbnormalExitCode(code)
        const duringLaunch = launchInProgress.has(id)
        browserExitListener(id, {
          code: code == null ? null : Number(code),
          abnormal,
          duringLaunch
        })
      } catch (err) {
        console.error('[native-runtime] browserExitListener failed:', err.message)
      }
    }
    if (isAbnormalExitCode(code)) {
      console.error(
        '[native-runtime] browser crashed, skip auto cloud upload envId=',
        id,
        'code=',
        code
      )
      warnNative('exit.upload', { envId: id, skipped: true, reason: 'abnormal-exit', code })
      cloudTokenByEnv.delete(id)
      skipNextAutoPack.delete(id)
      return
    }
    if (skipNextAutoPack.has(id)) {
      skipNextAutoPack.delete(id)
      cloudTokenByEnv.delete(id)
      logNative('exit.upload', { envId: id, skipped: true, reason: 'stop-already-uploaded' })
      return
    }
    if (isGuestPublishBlocked(id)) {
      cloudTokenByEnv.delete(id)
      logNative('exit.upload', { envId: id, skipped: true, reason: 'guest-no-snapshot' })
      return
    }
    const exitToken = cloudTokenByEnv.get(id)
    cloudTokenByEnv.delete(id)
    const exitReq = exitToken
      ? { headers: { authorization: `Bearer ${exitToken}` } }
      : null
    ;(async () => {
      try {
        const loggedIn = sessionWorker.isLocalProfileLoggedIn(id)
        const outDir = profileSync.getSnapshotsDir(id)
        ensureDir(outDir)
        const outPath = path.join(outDir, `profile-${Date.now()}.zip`)
        const packed = profileSync.packProfile(workerDir, { outputPath: outPath })
        console.log(
          '[native-runtime] profile auto-pack:',
          packed.path,
          'size=',
          packed.size
        )
        if (!exitToken) {
          warnNative('exit.upload', {
            envId: id,
            skipped: true,
            reason: 'no-token',
            loggedIn,
            path: packed.path,
            size: packed.size
          })
          return
        }
        if (!loggedIn) {
          warnNative('exit.upload', {
            envId: id,
            skipped: true,
            reason: 'no-user-cookie',
            loggedIn: false,
            path: packed.path,
            size: packed.size
          })
          return
        }
        const meta = await uploadPackedSnapshot(id, packed.path, exitReq)
        logNative('exit.upload', {
          envId: id,
          ok: true,
          loggedIn: true,
          reason: 'ok',
          path: packed.path,
          size: packed.size,
          version: meta && meta.version
        })
      } catch (err) {
        console.error('[native-runtime] profile auto-pack failed:', err.message)
        warnNative('exit.upload', { envId: id, error: err.message })
      }
    })()
  })
}

/**
 * 会话/无头启动：尽量 headless；指纹内核若不吃 --headless=new 则用离屏+最小化降级。
 */
function buildSessionLaunchArgs(options = {}) {
  const args = []
  if (options.minimize || options.headlessHint || options.sessionMode) {
    // 指纹内核不吃 --headless=new，挂机只用离屏窗口，避免多一段无效初始化
    args.push('--window-position=-32000,-32000')
    args.push('--window-size=1280,800')
  }
  if (Array.isArray(options.tempLaunchArgs)) {
    args.push(...options.tempLaunchArgs)
  }
  return args
}

async function launchBrowser(envId, req, options = {}) {
  const id = String(envId)
  launchInProgress.add(id)
  try {
    return await launchBrowserInner(id, req, options)
  } finally {
    launchInProgress.delete(id)
  }
}

async function launchBrowserInner(envId, req, options = {}) {
  const id = String(envId)
  if (process.platform !== 'win32') {
    throw new Error(
      `当前为 ${process.platform}：指纹内核 VirtualBrowser.exe 仅支持 Windows。` +
        `Mac/Linux 可继续创建/编辑环境与云同步，启动请在 Windows 实机或装包环境验证。`
    )
  }
  if (!fs.existsSync(innerExe)) {
    throw new Error(`内核不存在: ${innerExe}，请安装 Chrome-bin`)
  }
  const workerDir = path.join(workersRoot, id)
  ensureDir(workerDir)
  const launchStarted = Date.now()
  let prepareMs = 0
  let pullMs = 0
  let cdpReadyMs = 0
  const token = getCloudToken(req)
  if (token) {
    cloudTokenByEnv.set(id, token)
  }

  const passwordSyncExtDisabled =
    String(process.env.VB_PASSWORD_SYNC_EXT || '').trim() === '0'
  const passwordPromise = (async () => {
    if (passwordSyncExtDisabled || options.sessionMode || !token) {
      logNative('password-sync.ext.skipped', {
        envId: id,
        reason: passwordSyncExtDisabled
          ? 'disabled-by-env'
          : options.sessionMode
            ? 'session-mode'
            : 'no-token'
      })
      return null
    }
    try {
      const session = await passwordSyncBridge.registerEnvSession(id, token)
      return passwordSyncExtension.preparePasswordSyncExtension(
        id,
        {
          bridgeUrl: session.bridgeUrl,
          envId: id,
          sessionKey: session.sessionKey
        },
        { workerDir }
      )
    } catch (err) {
      warnNative('password-sync.ext.launch', {
        envId: id,
        error: err && err.message ? err.message : String(err)
      })
      return null
    }
  })()

  const pullTimeoutMs =
    options.pullTimeoutMs != null ? Number(options.pullTimeoutMs) : 8000
  // 在拉取之前记下来。会话模式的 pull 发生在 launch 之前，这里看到的就是拉取结果。
  const hadLocalBeforePull = profileSync.hasLocalSyncData(workerDir)
  setGuestPublishBlocked(id, !hadLocalBeforePull)
  const purgeFirst = shouldPurgeExtensions(id, !!options.sessionMode)
  // 没有残留进程时，云端比对与进程清理并行。有残留则先清再拉，避免解压到还被占用的目录。
  const pullParallel = !options.skipCloudPull && !launchNeedsProcessScan(id, workerDir)
  const prepareStarted = Date.now()
  const preparePromise = prepareWorkerForLaunch(id, workerDir, {
    purgeExtensions: purgeFirst
  })
  let pullPromise = null
  if (pullParallel) {
    console.log(
      '[native-runtime] launchBrowser: pullProfileIfNeeded envId=',
      id,
      'timeoutMs=',
      pullTimeoutMs,
      'parallel=true'
    )
    const pullStarted = Date.now()
    pullPromise = pullProfileIfNeeded(id, req, { timeoutMs: pullTimeoutMs }).finally(() => {
      pullMs += Date.now() - pullStarted
    })
  }

  const prepared = await preparePromise
  prepareMs = Date.now() - prepareStarted
  if (purgeFirst) markPurgedCrashSkip(id)
  if (prepared.killed > 0) {
    console.log(
      '[native-runtime] cleared stale kernels before launch envId=',
      id,
      'killed=',
      prepared.killed
    )
    await sleepMs(400)
  }

  if (!options.skipCloudPull && !pullPromise) {
    console.log(
      '[native-runtime] launchBrowser: pullProfileIfNeeded envId=',
      id,
      'timeoutMs=',
      pullTimeoutMs
    )
    const pullStarted = Date.now()
    pullPromise = pullProfileIfNeeded(id, req, { timeoutMs: pullTimeoutMs }).finally(() => {
      pullMs += Date.now() - pullStarted
    })
  } else if (options.skipCloudPull) {
    console.log('[native-runtime] launchBrowser: skip cloud pull envId=', id)
  }

  const [passwordSyncExtDir, pullResult] = await Promise.all([
    passwordPromise,
    pullPromise || Promise.resolve(null)
  ])
  const pulledSnapshot = !!(pullResult && pullResult.pulled)
  const guestPublish = !hadLocalBeforePull && !pulledSnapshot
  setGuestPublishBlocked(id, guestPublish)
  logNative('launch.guest-publish', {
    envId: id,
    blocked: guestPublish,
    hadLocalBeforePull,
    pulledSnapshot,
    pullReason: (pullResult && pullResult.reason) || null
  })

  await ensureEnvInListFile(id, req).catch(() => {})
  const item = refreshWorkerVirtualDat(id)

  const userCrxPaths = crxStore.getEnabledExtensionPathsForEnv(id, getEnvCrxIds(id))

  const skipUiNavigate = !!options.skipUiNavigate || !!options.sessionMode
  let startupUrl = resolveLaunchStartupUrl(item)
  if (skipUiNavigate) {
    // 会话任务自行导航到到家后台，避免先打开自定义主页抢焦点
    startupUrl = null
  } else if (startupUrl) {
    // 每次正常启动都写 Preferences，避免会话任务留下的恢复页
    if (isHttpStartupUrl(startupUrl)) {
      applyStartupPreferences(workerDir, startupUrl)
    }
  }

  const sessionArgs = buildSessionLaunchArgs(options)
  const windowsHide = !!(options.minimize || options.headlessHint || options.sessionMode)
  const CDP_READY_MS = 20000

  /**
   * @param {{ includeExtensions: boolean }} launchOpts
   * @returns {Promise<{ proc: import('child_process').ChildProcess, debuggingPort: number, loadedExtCount: number, passwordSyncExtLoaded: boolean }>}
   */
  async function spawnAndWaitCdp(launchOpts) {
    const includeExtensions = !!launchOpts.includeExtensions
    /** 恢复后补加载时只挂 password-sync，降低用户 CRX 干扰 */
    const passwordSyncOnly = !!launchOpts.passwordSyncOnly
    const extPaths = []
    let syncLoaded = false
    if (includeExtensions) {
      if (!passwordSyncOnly) {
        for (const p of userCrxPaths) {
          if (p && !extPaths.includes(p)) extPaths.push(p)
        }
      }
      if (passwordSyncExtDir && !extPaths.includes(passwordSyncExtDir)) {
        extPaths.unshift(passwordSyncExtDir)
        syncLoaded = true
      }
    }

    // 外层刚清理过则跳过第二次扫描。重试时再清残留，并在上次 CDP 失败时洗扩展。
    if (!launchOpts.skipPrepare) {
      const preparedRetry = await prepareWorkerForLaunch(id, workerDir, {
        purgeExtensions: uncleanLaunch.has(id)
      })
      if (uncleanLaunch.has(id)) markPurgedCrashSkip(id)
      if (preparedRetry.killed > 0) {
        await sleepMs(300)
      }
    }

    const debuggingPort = allocateDebugPort()
    envDebugPorts.set(id, debuggingPort)

    const spawnArgs = [
      `--worker-id=${id}`,
      `--user-data-dir=${workerDir}`,
      `--remote-debugging-port=${debuggingPort}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-component-update'
    ]
    if (!options.sessionMode) {
      spawnArgs.push(
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding'
      )
    }

    if (sessionArgs.length) {
      spawnArgs.push(...sessionArgs)
      console.log('[native-runtime] session launch args=', sessionArgs)
    } else if (options.tempLaunchArgs && Array.isArray(options.tempLaunchArgs)) {
      spawnArgs.push(...options.tempLaunchArgs)
    }

    if (extPaths.length) {
      // 只 load-extension，不用 disable-extensions-except（易与 Preferences 扩展态冲突秒退）
      const joined = extPaths.join(',')
      spawnArgs.push(`--load-extension=${joined}`)
      console.log('[native-runtime] load-extension envId=', id, 'paths=', extPaths)
    }

    if (startupUrl) {
      spawnArgs.push(startupUrl)
      console.log('[native-runtime] startupUrl=', startupUrl)
    }

    const proc = spawn(innerExe, spawnArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide
    })
    let cdpWaitStarted = Date.now()
    proc.unref()
    proc.vbSessionMode = !!options.sessionMode
    running.set(id, proc)
    attachExitHandler(proc, id, workerDir, req)
    console.log('[native-runtime] launchBrowser id=', id, 'debuggingPort=', debuggingPort)
    logNative('launchBrowser', {
      envId: id,
      debuggingPort,
      sessionMode: !!options.sessionMode,
      extCount: extPaths.length,
      passwordSyncExt: syncLoaded
    })

    let exitWatcher = null
    try {
      await Promise.race([
        cdpNavigate.waitForCdpReady(debuggingPort, CDP_READY_MS),
        new Promise((_, reject) => {
          const fail = (code, signal) => {
            const n = Number(code)
            const isAccessViolation =
              n === 3221225477 ||
              n === -1073741819 ||
              (Number.isFinite(n) && (n >>> 0) === 0xc0000005)
            const codeLabel = isAccessViolation
              ? `ACCESS_VIOLATION / 0xC0000005 (code=${code})`
              : `code=${code}${signal ? ` signal=${signal}` : ''}`
            let hint
            if (item && item.os && /mac|linux/i.test(String(item.os))) {
              hint = `当前指纹 OS 为「${item.os}」，在 Windows 内核上易崩溃，请先改为 Win 10/11。`
            } else {
              hint =
                '排查：①删除该环境 Workers/<id> 后重试；②检查杀毒是否拦截 / Chrome-bin 是否完整；③环境数据异常（含 virtual.dat 内过大或异常 Cookie）时可先关闭 Cookie 模式或清空 Cookie 后再试。'
            }
            const err = new Error(
              `内核进程异常退出 (${codeLabel})，启动未完成（CDP 未就绪）。${hint}`
            )
            err.isAccessViolation = isAccessViolation
            err.cdpNotReady = true
            reject(err)
          }
          if (proc.exitCode != null || proc.killed) {
            fail(proc.exitCode, proc.signalCode)
            return
          }
          exitWatcher = (code, signal) => fail(code, signal)
          proc.once('exit', exitWatcher)
        })
      ])
    } catch (err) {
      if (proc.exitCode == null && !proc.killed) {
        try {
          proc.kill()
        } catch (_) {
          /* ignore */
        }
      }
      running.delete(id)
      releaseDebugPortForEnv(id)
      const msg = String((err && err.message) || err)
      errorNative('launchBrowser CDP ready failed', {
        envId: id,
        error: msg,
        extCount: extPaths.length
      })
      if (
        !err.cdpNotReady &&
        /CDP|未就绪|timeout|ECONNREFUSED/i.test(msg)
      ) {
        err.cdpNotReady = true
      }
      err.loadedExtCount = extPaths.length
      uncleanLaunch.add(id)
      throw err
    } finally {
      if (exitWatcher) {
        proc.removeListener('exit', exitWatcher)
      }
      if (cdpWaitStarted) cdpReadyMs += Date.now() - cdpWaitStarted
    }

    return {
      proc,
      debuggingPort,
      loadedExtCount: extPaths.length,
      passwordSyncExtLoaded: syncLoaded,
      cdpReadyMs
    }
  }

  const wantExtensionsFirst =
    userCrxPaths.length > 0 || !!passwordSyncExtDir

  function isLaunchCrashErr(err) {
    if (!err) return false
    if (err.isAccessViolation || err.cdpNotReady) return true
    return /CDP|未就绪|timeout|ECONNREFUSED|ACCESS_VIOLATION/i.test(
      String(err && err.message ? err.message : err)
    )
  }

  function wrapCdpFail(err) {
    if (isLaunchCrashErr(err)) {
      return new Error(
        `指纹内核未在规定时间内就绪（${err && err.message ? err.message : err}）。请关闭残留的指纹窗口后重试；启动前会自动清理占用该环境的内核进程。`
      )
    }
    return err instanceof Error ? err : new Error(String(err))
  }

  let debuggingPort
  let proc
  let passwordSyncExtLoaded = false
  /** @type {Error | null} */
  let lastLaunchErr = null

  /**
   * 裸启成功后补一次仅 password-sync 的加载；失败则重新裸启并保留，不拖垮整次启动。
   * @param {string} reason
   */
  async function tryUpgradeWithPasswordSync(reason) {
    if (!passwordSyncExtDir || passwordSyncExtLoaded || !proc || lastLaunchErr) {
      return
    }
    logNative('launch.ext.upgrade-attempt', { envId: id, reason })
    try {
      try {
        purgeExtensionPollution(workerDir)
      } catch (_) {
        /* ignore */
      }
      const upgraded = await spawnAndWaitCdp({
        includeExtensions: true,
        passwordSyncOnly: true
      })
      proc = upgraded.proc
      debuggingPort = upgraded.debuggingPort
      passwordSyncExtLoaded = !!upgraded.passwordSyncExtLoaded
      logNative('launch.ext.upgrade-ok', {
        envId: id,
        reason,
        passwordSyncExtLoaded
      })
    } catch (upErr) {
      warnNative('launch.ext.upgrade-failed', {
        envId: id,
        reason,
        error: upErr && upErr.message ? upErr.message : String(upErr)
      })
      try {
        const bareAgain = await spawnAndWaitCdp({ includeExtensions: false })
        proc = bareAgain.proc
        debuggingPort = bareAgain.debuggingPort
        passwordSyncExtLoaded = false
        logNative('launch.ext.upgrade-fallback-bare', { envId: id, reason })
      } catch (bareErr) {
        lastLaunchErr = bareErr
        warnNative('launch.ext.upgrade-fallback-bare-failed', {
          envId: id,
          reason,
          error: bareErr && bareErr.message ? bareErr.message : String(bareErr)
        })
      }
    }
  }

  try {
    const first = await spawnAndWaitCdp({
      includeExtensions: wantExtensionsFirst,
      skipPrepare: true
    })
    proc = first.proc
    debuggingPort = first.debuggingPort
    passwordSyncExtLoaded = first.passwordSyncExtLoaded
  } catch (err) {
    lastLaunchErr = err
    // 带扩展失败：再 purge 一次后无扩展重试
    const canRetryBare =
      wantExtensionsFirst &&
      Number(err.loadedExtCount) > 0 &&
      isLaunchCrashErr(err)
    if (canRetryBare) {
      warnNative('launch.ext.disabled-after-crash', {
        envId: id,
        loadedExtCount: err.loadedExtCount,
        error: err && err.message ? err.message : String(err)
      })
      try {
        purgeExtensionPollution(workerDir)
      } catch (_) {
        /* ignore */
      }
      logNative('launch.ext.retry-without', { envId: id })
      try {
        const second = await spawnAndWaitCdp({ includeExtensions: false })
        proc = second.proc
        debuggingPort = second.debuggingPort
        passwordSyncExtLoaded = false
        lastLaunchErr = null
        await tryUpgradeWithPasswordSync('after-bare-retry')
      } catch (err2) {
        lastLaunchErr = err2
      }
    }
  }

  // 无扩展 AV（插件关 / 裸启仍崩）：先原地剥 Cookie 再启，避免直接大重置
  // 注意：后台 sessionMode 静默任务若超时/失败，绝不剥离 Cookie 或重置目录，避免挂机时误杀登录态
  if (
    lastLaunchErr &&
    isLaunchCrashErr(lastLaunchErr) &&
    !options.sessionMode &&
    !options._cookieStripDone &&
    !options.skipCookieStrip
  ) {
    markLocalCloudVersionAsCrashSkip(id)
    warnNative('worker.profile.strip-before-reset', {
      envId: id,
      error:
        lastLaunchErr && lastLaunchErr.message
          ? lastLaunchErr.message
          : String(lastLaunchErr),
      loadedExtCount: lastLaunchErr.loadedExtCount
    })
    try {
      await prepareWorkerForLaunch(id, workerDir)
      stripCookieStores(workerDir)
      forceCookieModeOff(workerDir)
      purgeExtensionPollution(workerDir)
      const stripped = await spawnAndWaitCdp({ includeExtensions: false })
      proc = stripped.proc
      debuggingPort = stripped.debuggingPort
      passwordSyncExtLoaded = false
      lastLaunchErr = null
      logNative('worker.profile.strip-launch-ok', { envId: id })
      await tryUpgradeWithPasswordSync('after-strip-in-place')
    } catch (errStripInPlace) {
      lastLaunchErr = errStripInPlace
    }
  }

  // 无扩展仍崩（或一开始就无扩展崩）：备份 Workers → 强制云端 pull → 再启一次
  if (
    lastLaunchErr &&
    isLaunchCrashErr(lastLaunchErr) &&
    !options.sessionMode &&
    !options.skipWorkerReset &&
    !options._workerResetDone
  ) {
    warnNative('worker.profile.reset-after-crash', {
      envId: id,
      error: lastLaunchErr && lastLaunchErr.message ? lastLaunchErr.message : String(lastLaunchErr),
      loadedExtCount: lastLaunchErr.loadedExtCount
    })
    markLocalCloudVersionAsCrashSkip(id)
    try {
      await prepareWorkerForLaunch(id, workerDir)
      const reset = await backupAndResetWorkerProfile(id, workerDir)
      logNative('worker.profile.reset-done', {
        envId: id,
        backupPath: reset.backupPath
      })
      // 重置后强制 pull；云端空包时：先「备份去 Cookie 恢复」，再失败则空目录启动
      const pulled = await forcePullWorkerProfile(id, req, { timeoutMs: 60000 })
      let recovered = !!(pulled && pulled.pulled)
      if (recovered) {
        // 崩溃恢复已经拿到云端快照，这次会话可以按对齐后的资料回写
        setGuestPublishBlocked(id, false)
      }
      if (
        !recovered &&
        reset.backupPath &&
        fs.existsSync(reset.backupPath)
      ) {
        warnNative('worker.profile.restore-stripped', {
          envId: id,
          backupPath: reset.backupPath,
          pullReason: pulled.reason
        })
        try {
          removeDirSafe(workerDir)
          // 复制而非 rename：保留完整 corrupt 备份供人工排查
          fs.cpSync(reset.backupPath, workerDir, { recursive: true })
          purgeExtensionPollution(workerDir)
          stripCookieStores(workerDir)
          refreshWorkerVirtualDat(id)
          forceCookieModeOff(workerDir)
          recovered = true
        } catch (restoreErr) {
          warnNative('worker.profile.restore-stripped-failed', {
            envId: id,
            error: restoreErr && restoreErr.message ? restoreErr.message : String(restoreErr)
          })
        }
      }
      try {
        const third = await spawnAndWaitCdp({ includeExtensions: false })
        proc = third.proc
        debuggingPort = third.debuggingPort
        passwordSyncExtLoaded = false
        lastLaunchErr = null
        await tryUpgradeWithPasswordSync('after-strip-recover')
      } catch (errStrip) {
        lastLaunchErr = errStrip
        // 去 Cookie 仍崩：空 Workers 验证内核（需重新登录）
        if (isLaunchCrashErr(errStrip)) {
          warnNative('worker.profile.empty-after-crash', {
            envId: id,
            error: errStrip && errStrip.message ? errStrip.message : String(errStrip)
          })
          removeDirSafe(workerDir)
          ensureDir(workerDir)
          try {
            refreshWorkerVirtualDat(id)
            forceCookieModeOff(workerDir)
          } catch (_) {
            /* ignore */
          }
          const fourth = await spawnAndWaitCdp({ includeExtensions: false })
          proc = fourth.proc
          debuggingPort = fourth.debuggingPort
          passwordSyncExtLoaded = false
          lastLaunchErr = null
          logNative('worker.profile.empty-launch-ok', { envId: id })
          await tryUpgradeWithPasswordSync('after-empty-recover')
        }
      }
    } catch (err3) {
      lastLaunchErr = err3
    }
  }

  if (lastLaunchErr) {
    const failedMs = Date.now() - launchStarted
    warnNative('launch.timing', {
      envId: id,
      prepareMs,
      pullMs,
      cdpReadyMs,
      totalMs: failedMs,
      failed: true,
      sessionMode: !!options.sessionMode
    })
    throw wrapCdpFail(lastLaunchErr)
  }

  uncleanLaunch.delete(id)
  const totalMs = Date.now() - launchStarted
  const timing = {
    envId: id,
    prepareMs,
    pullMs,
    cdpReadyMs,
    totalMs,
    sessionMode: !!options.sessionMode
  }
  logNative('launch.timing', timing)
  if (totalMs > 8000) {
    warnNative('launch.slow', timing)
  }
  logNative('launchBrowser.done', {
    envId: id,
    debuggingPort,
    passwordSyncExtLoaded,
    sessionMode: !!options.sessionMode,
    totalMs
  })

  const autoCloseMs =
    options.autoCloseMs != null
      ? Number(options.autoCloseMs)
      : options.autoClose
        ? Number(options.autoClose) || 90000
        : 0
  if (autoCloseMs > 0) {
    setTimeout(() => {
      const still = running.get(id)
      if (still && still.exitCode == null && !still.killed) {
        console.log(
          '[native-runtime] autoClose kill envId=',
          id,
          'afterMs=',
          autoCloseMs
        )
        try {
          still.kill()
        } catch (_) {
          /* ignore */
        }
      }
    }, autoCloseMs)
  }

  // CDP 已就绪：后台导航 + Cookie 注入（不阻塞 IPC）；会话模式由 session-worker 自行导航
  if (!skipUiNavigate) {
    ;(async () => {
      if (isHttpStartupUrl(startupUrl)) {
        try {
          const nav = await cdpNavigate.navigateToUrl(debuggingPort, startupUrl, 20000)
          console.log('[native-runtime] CDP navigate ok:', nav.method, startupUrl)
        } catch (err) {
          console.error('[native-runtime] CDP navigate failed:', err.message)
        }
      }

      // Cookie 表单 mode=1：仅空本地会话时 CDP 注入；已有本地会话则跳过，避免旧表单覆盖
      try {
        await maybeInjectFormCookies(
          id,
          workerDir,
          debuggingPort,
          item && item.cookie,
          'launch'
        )
      } catch (err) {
        console.error('[native-runtime] CDP cookie inject failed:', err.message)
        errorNative('CDP cookie inject failed', {
          envId: id,
          error: err && err.message ? err.message : String(err)
        })
      }

      // 跨机密码：插件优先；未加载则 CDP Vault 兜底
      try {
        if (passwordSyncExtLoaded) {
          logNative('password-vault.inject skipped', {
            envId: id,
            reason: 'password-sync-extension'
          })
        } else if (sessionWorker.isLocalProfileLoggedIn(id)) {
          logNative('password-vault.inject skipped', {
            envId: id,
            reason: 'local-logged-in'
          })
        } else if (token) {
          await passwordVaultInject.maybeInjectPasswordVault({
            envId: id,
            port: debuggingPort,
            token,
            homepage: item && item.homepage,
            pageUrl: startupUrl
          })
        }
      } catch (err) {
        warnNative('password-vault.inject unexpected', {
          envId: id,
          error: err && err.message ? err.message : String(err)
        })
      }

      // 启动成功后回写最新 cookie（续期）。空会话只注入、不 PUT，也不上传 profile。
      try {
        await new Promise(r => setTimeout(r, 1500))
        const still = running.get(id)
        if (still && still.exitCode == null && !still.killed) {
          const guestPublish = isGuestPublishBlocked(id)
          const synced = await sessionWorker.syncCookiesFromCdp(id, debuggingPort, token, {
            timeoutMs: 12000,
            skipCloudPut: guestPublish
          })
          logNative('launch cookie sync-out', {
            envId: id,
            cookieCount: synced.cookieCount,
            loggedIn: !!synced.loggedIn,
            cloudPut: synced.cloudPut || null,
            guestPublish
          })
          if (synced.loggedIn && !guestPublish) {
            await publishLocalProfile(id, req, {
              requireLoggedIn: true,
              reason: 'launch-logged-in'
            })
          }
        }
      } catch (err) {
        warnNative('launch cookie sync-out failed', {
          envId: id,
          error: err && err.message ? err.message : String(err)
        })
      }
    })()
  } else {
    // 挂机：返回调试端口前等 Cookie 注入完成，避免导航抢在新 Cookie 前面
    try {
      await maybeInjectFormCookies(
        id,
        workerDir,
        debuggingPort,
        item && item.cookie,
        'session'
      )
    } catch (err) {
      console.error('[native-runtime] session cookie inject failed:', err.message)
      errorNative('session cookie inject failed', {
        envId: id,
        error: err && err.message ? err.message : String(err)
      })
    }
  }

  return {
    ok: true,
    debuggingPort,
    envId: id,
    startupUrl: startupUrl || null,
    sessionMode: !!options.sessionMode,
    passwordSyncExtLoaded
  }
}

/**
 * @param {string|number} envId
 * @param {object} req
 * @param {{ skipProfileUpload?: boolean }} [options] 会话任务已上传时可跳过，避免重复
 */
async function stopBrowser(envId, req, options = {}) {
  const id = String(envId)
  const workerDir = path.join(workersRoot, id)
  const proc = running.get(id)
  const debugPort = getEnvDebugPort(id)
  const token = getCloudToken(req) || cloudTokenByEnv.get(id)
  const skipProfileUpload = options.skipProfileUpload === true
  const guestPublish = isGuestPublishBlocked(id)

  // 关闭前 CDP 回写 cookie（续期），失败不阻断关闭；有 user 才上云。空会话不 PUT。
  let cookieLoggedIn = null
  if (proc && proc.exitCode == null && !proc.killed && debugPort) {
    try {
      const synced = await sessionWorker.syncCookiesFromCdp(id, debugPort, token, {
        timeoutMs: 8000,
        skipCloudPut: guestPublish
      })
      cookieLoggedIn = !!synced.loggedIn
      logNative('stop.cookie', {
        envId: id,
        cookieCount: synced.cookieCount,
        loggedIn: cookieLoggedIn,
        cloudPut: synced.cloudPut || null
      })
    } catch (err) {
      warnNative('stop.cookie', {
        envId: id,
        error: err && err.message ? err.message : String(err)
      })
    }
  }

  let wasRunning = false
  if (proc && proc.exitCode == null && !proc.killed) {
    wasRunning = true
    const pid = proc.pid
    try {
      proc.kill()
    } catch (_) {
      /* ignore */
    }
    if (pid) {
      killPidTree(pid)
    }
  }
  // 标记已由 stop 负责上传，避免 exit 重复（若 exit 仍走到 upload）
  skipNextAutoPack.add(id)
  running.delete(id)
  releaseDebugPortForEnv(id)
  // 无论是否在 running Map：扫同 env 的残留子进程（关窗后常见）
  const swept = await killStaleWorkerProcesses(id, workerDir)
  clearSessionStartupPollution(workerDir)

  // 杀进程后再 pack+upload：stop 会删 running，exit auto-pack 常被当成 superseded 跳过
  if (skipProfileUpload) {
    logNative('stop.upload', { envId: id, skipped: true, reason: 'already-uploaded-by-session' })
  } else if (guestPublish) {
    logNative('stop.upload', { envId: id, skipped: true, reason: 'guest-no-snapshot' })
  } else {
    try {
      await new Promise(r => setTimeout(r, 400))
      const loggedIn =
        cookieLoggedIn != null ? cookieLoggedIn : sessionWorker.isLocalProfileLoggedIn(id)
      ensureDir(workerDir)
      const outDir = profileSync.getSnapshotsDir(id)
      ensureDir(outDir)
      const outPath = path.join(outDir, `profile-stop-${Date.now()}.zip`)
      const packed = profileSync.packProfile(workerDir, { outputPath: outPath })
      if (!token) {
        warnNative('stop.upload', {
          envId: id,
          skipped: true,
          reason: 'no-token',
          loggedIn,
          path: packed.path,
          size: packed.size
        })
      } else if (!loggedIn) {
        warnNative('stop.upload', {
          envId: id,
          skipped: true,
          reason: 'no-user-cookie',
          loggedIn: false,
          path: packed.path,
          size: packed.size
        })
      } else {
        const stopReq =
          req && req.headers && req.headers.authorization
            ? req
            : { headers: { authorization: `Bearer ${token}` } }
        const meta = await uploadPackedSnapshot(id, packed.path, stopReq)
        logNative('stop.upload', {
          envId: id,
          ok: true,
          loggedIn: true,
          reason: 'ok',
          path: packed.path,
          size: packed.size,
          version: meta && meta.version
        })
      }
    } catch (err) {
      warnNative('stop.upload', {
        envId: id,
        error: err && err.message ? err.message : String(err)
      })
    }
  }

  console.log(
    '[native-runtime] stopBrowser envId=',
    id,
    'wasRunning=',
    wasRunning,
    'swept=',
    swept.killed
  )
  return { ok: true, envId: id, wasRunning, swept: swept.killed }
}

/** 停止所有已跟踪环境并清扫全部 worker 内核（管理端退出） */
function stopAllBrowsers() {
  const ids = [...running.keys()]
  for (const id of ids) {
    try {
      const proc = running.get(id)
      if (proc && proc.pid) {
        try {
          proc.kill()
        } catch (_) {
          /* ignore */
        }
        killPidTree(proc.pid)
      }
      running.delete(id)
      releaseDebugPortForEnv(id)
    } catch (err) {
      console.warn('[native-runtime] stopAllBrowsers item failed', id, err.message)
    }
  }
  const all = killAllWorkerKernels()
  console.log('[native-runtime] stopAllBrowsers killedKernels=', all.killed)
  return { ok: true, tracked: ids.length, killedKernels: all.killed }
}

/**
 * TCP 连通检测（host:port）。
 */
function tcpConnect(host, port, timeoutMs) {
  return new Promise(resolve => {
    let settled = false
    const done = ok => {
      if (settled) return
      settled = true
      resolve(!!ok)
    }
    const socket = net.connect({ host, port }, () => {
      socket.destroy()
      done(true)
    })
    socket.setTimeout(timeoutMs)
    socket.on('timeout', () => {
      socket.destroy()
      done(false)
    })
    socket.on('error', () => done(false))
  })
}

/**
 * HTTP 代理轻量探测：对代理发 CONNECT；有 HTTP 状态码即视为响应。
 * 失败时不覆盖 TCP 成功结论（部分代理禁用 CONNECT）。
 */
function httpProxyProbe(host, port, timeoutMs, authHeader) {
  return new Promise(resolve => {
    const headers = {
      Host: 'example.com:443',
      Connection: 'close'
    }
    if (authHeader) {
      headers['Proxy-Authorization'] = authHeader
    }
    const req = http.request(
      {
        host,
        port,
        method: 'CONNECT',
        path: 'example.com:443',
        timeout: timeoutMs,
        headers
      },
      res => {
        resolve((res.statusCode || 0) > 0)
        res.resume()
      }
    )
    req.on('connect', () => resolve(true))
    req.on('error', () => resolve(false))
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.end()
  })
}

/**
 * 基础代理检测：对 proxy.url 做 TCP 连通；HTTP(S) 再尝试 CONNECT 探测。
 * @param {string} proxyUrl
 * @param {number} [timeoutMs=8000]
 * @returns {Promise<boolean>}
 */
async function checkProxy(proxyUrl, timeoutMs = 8000) {
  if (!proxyUrl || typeof proxyUrl !== 'string') {
    return false
  }
  let parsed
  try {
    parsed = new URL(proxyUrl.includes('://') ? proxyUrl : `http://${proxyUrl}`)
  } catch {
    return false
  }

  const host = parsed.hostname
  if (!host) {
    return false
  }
  const protocol = (parsed.protocol || 'http:').toLowerCase()
  const port =
    Number(parsed.port) ||
    (protocol === 'https:' ? 443 : protocol.startsWith('socks') ? 1080 : 80)

  const tcpOk = await tcpConnect(host, port, timeoutMs)
  if (!tcpOk) {
    return false
  }
  if (protocol.startsWith('socks')) {
    return true
  }

  let authHeader = ''
  if (parsed.username || parsed.password) {
    const token = Buffer.from(
      `${decodeURIComponent(parsed.username || '')}:${decodeURIComponent(parsed.password || '')}`,
      'utf8'
    ).toString('base64')
    authHeader = `Basic ${token}`
  }
  // TCP 已通即算基础通过；HTTP 探测仅作增强（失败不降级）
  await httpProxyProbe(host, port, Math.min(timeoutMs, 5000), authHeader).catch(() => false)
  return true
}

/**
 * 从本机 Login Data 导出匹配主页的账号；可选自动 PATCH 到云端 Vault。
 * 环境须已关闭（避免 SQLite 文件锁）。
 */
async function exportLocalPasswords(envId, req, options = {}) {
  const id = String(envId)
  if (running.has(id)) {
    const proc = running.get(id)
    if (proc && proc.exitCode == null && !proc.killed) {
      throw new Error('请先关闭该环境后再导出本机密码')
    }
  }
  const workerDir = path.join(workersRoot, id)
  if (!fs.existsSync(workerDir)) {
    throw new Error(`Worker 目录不存在: ${id}`)
  }

  let homepage = options.homepage || ''
  if (!homepage) {
    try {
      const list = readJson(listFile, { users: [] })
      const item = (list.users || []).find(u => String(u.id) === id)
      if (item && item.homepage && item.homepage.value) {
        homepage = String(item.homepage.value)
      }
    } catch (_) {
      /* ignore */
    }
  }

  const result = chromeLoginDataExport.exportLocalPasswordsFromWorker(workerDir, {
    homepage
  })
  if (!result.ok) {
    const err = new Error(result.error || '导出失败')
    err.reason = result.reason
    throw err
  }

  const token = getCloudToken(req)
  const shouldUpload = options.upload !== false && !!token
  let uploaded = 0
  if (shouldUpload && result.entries.length) {
    for (const entry of result.entries) {
      try {
        const url = `${cloudSync.getCloudApiBase()}/api/environments/${encodeURIComponent(id)}/password-vault`
        const res = await fetch(url, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            origin: entry.origin,
            username: entry.username,
            password: entry.password
          })
        })
        if (res.ok) {
          uploaded += 1
        } else if (res.status === 503) {
          warnNative('login-data.vault-upload skipped', { envId: id, reason: 'not-configured' })
          break
        } else {
          warnNative('login-data.vault-upload http', { envId: id, status: res.status })
        }
      } catch (err) {
        warnNative('login-data.vault-upload failed', {
          envId: id,
          error: err && err.message ? err.message : String(err)
        })
      }
    }
  }

  logNative('exportLocalPasswords', {
    envId: id,
    count: result.entries.length,
    uploaded
  })
  return {
    ok: true,
    entries: result.entries,
    uploaded,
    homepage: homepage || null
  }
}

async function handleNativeCall(name, params = [], req) {
  switch (name) {
    case 'getBrowserList': {
      const data = readJson(listFile, { users: [] })
      return { data }
    }
    case 'setBrowserList': {
      const data = params[0] || { users: [] }
      const opt = params[1] || {}
      const mode = opt.syncWorkers || 'all'
      let finalData = data
      // 局部增量同步（mode === 'ids' 或 opt.merge === true）时与磁盘现有 browser-list.json 合并，避免单条覆盖整表
      if (mode === 'ids' || opt.merge === true) {
        const existing = readJson(listFile, { users: [] })
        const byId = new Map()
        for (const u of (existing && existing.users) || []) {
          if (u && u.id != null) byId.set(String(u.id), u)
        }
        for (const u of (data && data.users) || []) {
          if (u && u.id != null) {
            const prev = byId.get(String(u.id)) || {}
            byId.set(String(u.id), { ...prev, ...u })
          }
        }
        finalData = { users: Array.from(byId.values()) }
      }
      writeJson(listFile, finalData)
      // syncWorkers: 'all' (default) | 'ids' | 'none'
      // 列表翻页只更新 list 文件、不写全部 virtual.dat，避免环境多时卡死
      if (mode === 'none') {
        // list cache only
      } else if (mode === 'ids') {
        syncWorkerProfilesByIds(finalData, opt.ids || [])
      } else {
        syncWorkerProfiles(finalData)
      }
      return { ok: true }
    }
    case 'getGlobalData': {
      const data = readGlobalDataFile()
      return { data: JSON.stringify(data) }
    }
    case 'setGlobalData': {
      writeGlobalDataFile(params[0] || '{}')
      return { ok: true }
    }
    case 'purgeBrowserProfiles':
      return purgeBrowserProfiles(params[0] || [], params[1] || {})
    case 'deleteBrowser': {
      const id = String(params[0])
      const fast = params[1] && params[1].fast === true
      if (fast) {
        const workerDir = path.join(workersRoot, id)
        removeDirSafe(workerDir)
        return { ok: true, fast: true }
      }
      await stopBrowser(id, req)
      return { ok: true }
    }
    case 'stopBrowser':
      return stopBrowser(params[0], req, params[1] || {})
    case 'getRuningBrowser':
      return getRunningIds()
    case 'hasManualBrowser': {
      const ids = listManualBrowserIds()
      return { open: ids.length > 0, ids }
    }
    case 'getEnvDebugPort':
      return getEnvDebugPort(params[0])
    case 'getEnvDebugInfo':
      return getEnvDebugInfo(params[0])
    case 'getLogsDir':
      return getLogsDir()
    case 'downloadLogsZip': {
      const { packLogsZip } = require('./file-logger')
      return packLogsZip()
    }
    case 'appendUiLog': {
      const level = String((params[0] && params[0].level) || 'INFO').toUpperCase()
      const message = String((params[0] && params[0].message) || '')
      const meta = params[0] && params[0].meta
      const { appendLog } = require('./file-logger')
      appendLog('ui', level, message, meta)
      return { ok: true }
    }
    case 'appendNativeLog': {
      const level = String((params[0] && params[0].level) || 'INFO').toUpperCase()
      const message = String((params[0] && params[0].message) || '')
      const meta = params[0] && params[0].meta
      const fl = require('./file-logger')
      if (level === 'ERROR') {
        fl.errorNative(message, meta)
      } else if (level === 'WARN' || level === 'WARNING') {
        fl.warnNative(message, meta)
      } else {
        fl.logNative(message, meta)
      }
      return { ok: true }
    }
    case 'getBrowserVersion':
      return pathsConfig.chromeVersion || '146.0.7680.72'
    case 'packProfile': {
      const id = String(params[0])
      const workerDir = path.join(workersRoot, id)
      const outDir = profileSync.getSnapshotsDir(id)
      ensureDir(outDir)
      const outPath = path.join(outDir, `profile-${Date.now()}.zip`)
      return profileSync.packProfile(workerDir, { outputPath: outPath })
    }
    case 'unpackProfile': {
      const id = String(params[0])
      const zipPath = params[1]
      if (!zipPath) {
        throw new Error('unpackProfile 需要 zipPath 参数')
      }
      const workerDir = path.join(workersRoot, id)
      return profileSync.unpackProfile(workerDir, zipPath)
    }
    case 'getProfileLocalMeta': {
      const id = String(params[0])
      const workerDir = path.join(workersRoot, id)
      return profileSync.getProfileLocalMeta(workerDir)
    }
    case 'getProfileSyncStatus': {
      const id = String(params[0])
      return getProfileSyncStatus(id, req)
    }
    case 'syncProfileToCloud': {
      const id = String(params[0])
      return syncProfileToCloud(id, req)
    }
    case 'publishLocalProfile': {
      const id = String(params[0])
      const opt = params[1] && typeof params[1] === 'object' ? params[1] : {}
      return publishLocalProfile(id, req, opt)
    }
    case 'syncProfileFromCloud': {
      const id = String(params[0])
      return syncProfileFromCloud(id, req)
    }
    case 'syncEnvCrxBindings': {
      const envId = String(params[0])
      const crxIds = params[1] || []
      return crxStore.syncEnvCrxBindings(envId, crxIds)
    }
    case 'launchBrowser': {
      const id = String(params[0])
      const options = params[1] && typeof params[1] === 'object' ? params[1] : {}
      return launchBrowser(id, req, options)
    }
    case 'runSessionKeepalive': {
      const id = String(params[0])
      const options = params[1] && typeof params[1] === 'object' ? params[1] : {}
      const sessionWorker = require('./session-worker')
      return sessionWorker.runSessionKeepalive(module.exports, id, req, options)
    }
    case 'runJddjFetch': {
      const id = String(params[0])
      const options = params[1] && typeof params[1] === 'object' ? params[1] : {}
      const sessionWorker = require('./session-worker')
      return sessionWorker.runJddjFetch(module.exports, id, req, options)
    }
    case 'getSessionQueueStats': {
      const sessionWorker = require('./session-worker')
      return sessionWorker.getQueueStats()
    }
    case 'getLocalCrxList':
    case 'getCrxList':
      return crxStore.getCrxList()
    case 'setCrxList': {
      const data = params[0] || { list: [] }
      return crxStore.setCrxList(data)
    }
    case 'addLocalCrx':
      return crxStore.addLocalCrx(params[0])
    case 'deleteLocalCrx':
      return crxStore.deleteLocalCrx(params[0])
    case 'enableLocalCrx':
      return crxStore.enableLocalCrx(params[0], params[1])
    case 'updateCrx':
      return crxStore.updateCrx(params[0])
    case 'getCrxEnvironments':
      return crxStore.getCrxEnvironments(params[0])
    case 'updateCrxEnvironments':
      return crxStore.updateCrxEnvironments(params[0], params[1])
    case 'checkProxy': {
      const proxyUrl = params[0]
      const timeoutMs =
        typeof params[1] === 'number' && params[1] > 0 ? params[1] : 8000
      return checkProxy(proxyUrl, timeoutMs)
    }
    case 'getCloudApiBase':
      return cloudSync.getCloudApiBase()
    case 'getDefaultIpGeoApiLink':
      return cloudSync.getDefaultIpGeoApiLink()
    case 'exportLocalPasswords': {
      const id = String(params[0])
      const options = params[1] && typeof params[1] === 'object' ? params[1] : {}
      return exportLocalPasswords(id, req, options)
    }
    default:
      console.warn('[native-runtime] unhandled:', name, params)
      return null
  }
}

function removeDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
    return true
  } catch (err) {
    warnNative('purgeBrowserProfiles.rm', {
      dir,
      error: (err && err.message) || String(err)
    })
    return false
  }
}

/**
 * 后台并发删除 Workers/{id} 目录（快速批量删除用，无 pack/upload）。
 * @param {Array<string|number>} ids
 * @param {{ concurrency?: number }} [options]
 */
async function purgeBrowserProfiles(ids, options = {}) {
  const idList = (Array.isArray(ids) ? ids : []).map(id => String(id)).filter(Boolean)
  if (!idList.length) return { purged: [], failed: [] }
  const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 3))
  const purged = []
  const failed = []
  let idx = 0

  async function worker() {
    while (idx < idList.length) {
      const i = idx++
      const id = idList[i]
      const workerDir = path.join(workersRoot, id)
      if (!fs.existsSync(workerDir)) {
        purged.push(id)
        continue
      }
      const ok = removeDirSafe(workerDir)
      if (ok) purged.push(id)
      else failed.push({ id, message: '删除 Workers 目录失败' })
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, idList.length) }, worker))
  logNative('purgeBrowserProfiles', {
    total: idList.length,
    purged: purged.length,
    failed: failed.length
  })
  return { purged, failed }
}

module.exports = {
  innerExe,
  pathsConfig,
  allocateDebugPort,
  releaseDebugPort,
  launchBrowser,
  stopBrowser,
  stopAllBrowsers,
  killAllWorkerKernels,
  checkProxy,
  handleNativeCall,
  getRunningIds,
  hasManualBrowserRunning,
  isLaunchInProgress,
  ensureEnvInListFile,
  getEnvDebugPort,
  getEnvDebugInfo,
  setBrowserExitListener,
  refreshWorkerVirtualDat,
  purgeBrowserProfiles,
  resolveLaunchStartupUrl,
  resolveJddjEntryUrl: require('./jddj-entry-url').resolveJddjEntryUrl,
  isStoreJddjEntryUrl: require('./jddj-entry-url').isStoreJddjEntryUrl,
  pullProfileIfNeeded,
  uploadPackedSnapshot,
  publishLocalProfile,
  isGuestPublishBlocked,
  getCloudToken
}
