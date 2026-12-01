/**
 * 到家自动刷新调度（模块级单例）：
 * - 不依赖浏览器列表页 mounted，离开列表页也不 clearInterval
 * - tick 按页拉取摘要，收集开启自动刷新的店后从上次游标续刷，绕回前面
 * - 一轮最多 30 家或 20 分钟，然后放开 running，下一轮从游标接着走
 * - 单店失败只记日志并继续下一家
 */
import store from '@/store'
import {
  chromeSend,
  ensureEnvInBridge,
  getBrowserListPage,
  getGlobalData,
  runJddjFetch,
  setGlobalData
} from '@/api/native'

const DEFAULT_INTERVAL_MS = 30 * 60 * 1000
const ENV_REFRESH_TIMEOUT_MS = 400000
const PAGE_LIMIT = 20
const LIST_TIMEOUT_MS = 60000
const CURSOR_KEY = 'jddjScheduleCursor'
const BATCH_LIMIT = 30
const BATCH_BUDGET_MS = 20 * 60 * 1000

/** 本进程内游标，全局配置写失败时仍能续刷 */
let memoryCursor = null

/** 刚抓到的店铺字段。摘要里还是空时，用它补店名、电话、地址和首次登录。 */
const jddjOverlay = new Map()
const OVERLAY_STORAGE_KEY = 'vb.jddj.overlay'

const OVERLAY_KEYS = [
  'shopName',
  'shopId',
  'phone',
  'address',
  'firstLoginAt',
  'lastRefreshAt',
  'businessStatus',
  'sessionAlive',
  'ok',
  'fetchedAt'
]

function loadJddjOverlay() {
  try {
    if (typeof localStorage === 'undefined') return
    const raw = JSON.parse(localStorage.getItem(OVERLAY_STORAGE_KEY) || '{}')
    if (!raw || typeof raw !== 'object') return
    for (const [id, value] of Object.entries(raw)) {
      if (value && typeof value === 'object') jddjOverlay.set(String(id), value)
    }
  } catch (_) {
    // 坏掉的本地缓存不影响列表
  }
}

function saveJddjOverlay() {
  try {
    if (typeof localStorage === 'undefined') return
    const raw = {}
    for (const [id, value] of jddjOverlay) raw[id] = value
    localStorage.setItem(OVERLAY_STORAGE_KEY, JSON.stringify(raw))
  } catch (_) {
    // 配额满了就只留在内存
  }
}

loadJddjOverlay()

export function rememberJddjOverlay(envId, jddj) {
  const id = String(envId || '')
  if (!id || !jddj || typeof jddj !== 'object') return
  const prev = jddjOverlay.get(id) || {}
  const next = { ...prev }
  let changed = false
  for (const key of OVERLAY_KEYS) {
    const value = jddj[key]
    if (value == null || value === '') continue
    if (next[key] === value) continue
    next[key] = value
    changed = true
  }
  if (!Object.keys(next).length) return
  if (!changed && jddjOverlay.has(id)) return
  jddjOverlay.set(id, next)
  saveJddjOverlay()
}

export function applyJddjOverlayToItems(items) {
  if (!Array.isArray(items) || !jddjOverlay.size) return items
  for (const row of items) {
    const extra = jddjOverlay.get(String(row && row.id))
    if (!extra) continue
    const prev = (row.siteSnapshot && row.siteSnapshot.jddj) || {}
    const merged = { ...prev }
    for (const key of OVERLAY_KEYS) {
      if ((merged[key] == null || merged[key] === '') && extra[key] != null && extra[key] !== '') {
        merged[key] = extra[key]
      }
    }
    row.siteSnapshot = { ...(row.siteSnapshot || {}), jddj: merged }
  }
  return items
}

let timer = null
let initialTickTimer = null
let intervalMs = DEFAULT_INTERVAL_MS
let nextAt = null
let running = false
let runningSince = 0
let currentProgress = null
let unsubPower = null

const listeners = new Set()

function readCachedRoles() {
  try {
    const cached = JSON.parse(localStorage.getItem('vb_user_roles') || '[]')
    return Array.isArray(cached) ? cached : []
  } catch (_) {
    return []
  }
}

function rolesKnown() {
  const roles = (store.getters && store.getters.roles) || []
  if (roles.length) return true
  return readCachedRoles().length > 0
}

function isAdmin() {
  const roles = (store.getters && store.getters.roles) || []
  if (roles.includes('admin')) return true
  return readCachedRoles().includes('admin')
}

async function manualBrowserIds() {
  try {
    const res = await chromeSend('hasManualBrowser')
    const ids = res && Array.isArray(res.ids) ? res.ids : []
    return ids.map(id => String(id)).filter(Boolean)
  } catch (_) {
    return []
  }
}

function appendNativeLog(level, message, meta) {
  chromeSend('appendNativeLog', {
    level: level || 'INFO',
    message: message || '',
    meta: meta || undefined
  }).catch(() => {})
}

function emit(event, payload) {
  const detail = { event, ...(payload || {}) }
  listeners.forEach(fn => {
    try {
      fn(detail)
    } catch (err) {
      console.warn('[jddj-schedule] listener error', err)
    }
  })
  try {
    window.dispatchEvent(new CustomEvent('vb-jddj-schedule', { detail }))
  } catch {
    //
  }
}

function isJddjAutoEnabled(item) {
  if (!item) return false
  return !!(item.autoJddj || item.jddjAutoRefresh)
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timerId = setTimeout(() => {
      reject(new Error(`${label || 'operation'} 超时 (${ms}ms)`))
    }, ms)
    Promise.resolve(promise).then(
      v => {
        clearTimeout(timerId)
        resolve(v)
      },
      err => {
        clearTimeout(timerId)
        reject(err)
      }
    )
  })
}

async function loadSchedulePage(page) {
  return getBrowserListPage({
    page,
    limit: PAGE_LIMIT,
    sortBy: 'id',
    sortOrder: 'desc',
    view: 'summary',
    skipBridgeSync: true,
    timeout: LIST_TIMEOUT_MS
  })
}

async function loadCursor() {
  try {
    const g = await getGlobalData()
    if (g && g[CURSOR_KEY]) {
      memoryCursor = String(g[CURSOR_KEY])
    }
  } catch (_) {
    // 用内存游标
  }
  return memoryCursor
}

async function saveCursor(envId) {
  const id = String(envId || '')
  if (!id) return
  memoryCursor = id
  try {
    await setGlobalData(CURSOR_KEY, id)
  } catch (err) {
    appendNativeLog('WARN', 'jddj.schedule.cursor', {
      envId: id,
      error: err && err.message ? err.message : String(err)
    })
  }
}

/**
 * 从上次完成的店之后开始，刷到末尾再绕回前面（含游标那一家，每轮每家一次）。
 */
function orderFromCursor(envs, cursorId) {
  const cursor = cursorId ? String(cursorId) : ''
  if (!cursor) return envs
  const idx = envs.findIndex(env => String(env && env.id) === cursor)
  if (idx < 0) return envs
  return envs.slice(idx + 1).concat(envs.slice(0, idx + 1))
}

/**
 * 按页收集开启自动刷新的店。某一页失败只重试该页，不把后面整段丢掉。
 */
async function collectEnabledEnvs() {
  const envs = []
  const seen = new Set()
  let page = 1
  while (page <= 500) {
    let result = null
    let lastErr = null
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        result = await loadSchedulePage(page)
        lastErr = null
        break
      } catch (err) {
        lastErr = err
        appendNativeLog('WARN', 'jddj.schedule.page', {
          page,
          attempt,
          error: err && err.message ? err.message : String(err)
        })
      }
    }
    if (!result) {
      appendNativeLog('WARN', 'jddj.schedule.page.skip', {
        page,
        error: lastErr && lastErr.message ? lastErr.message : String(lastErr || '')
      })
      page += 1
      continue
    }
    const items = (result && result.items) || []
    if (!items.length) break
    for (const env of items) {
      const envId = String(env && env.id)
      if (!envId || seen.has(envId)) continue
      seen.add(envId)
      if (!isJddjAutoEnabled(env)) continue
      envs.push(env)
    }
    if (items.length < PAGE_LIMIT) break
    page += 1
  }
  return envs
}

async function refreshOneEnv(env, index, total) {
  const envId = String(env.id)
  currentProgress = { envId, index, total }
  emit('env-refresh-start', { envId, index, total })
  try {
    await ensureEnvInBridge(envId).catch(() => {})
    const result = await withTimeout(runJddjFetch(envId), ENV_REFRESH_TIMEOUT_MS, `jddj ${envId}`)
    const snap =
      (result && result.jddj) || (result && result.siteSnapshot && result.siteSnapshot.jddj) || null
    if (snap) rememberJddjOverlay(envId, snap)
    const ok = !(snap && snap.ok === false)
    emit('env-refreshed', { envId, result, ok, index, total })
    return { envId, ok, result, snap }
  } catch (err) {
    const errorMsg = (err && err.message) || String(err)
    emit('env-refreshed', { envId, result: null, ok: false, error: errorMsg, index, total })
    throw err
  }
}

export function getJddjScheduleState() {
  return {
    active: !!timer,
    intervalMs,
    nextAt,
    running,
    currentProgress
  }
}

export function subscribeJddjSchedule(fn) {
  if (typeof fn !== 'function') return () => {}
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function stopJddjSchedule() {
  if (initialTickTimer) {
    clearTimeout(initialTickTimer)
    initialTickTimer = null
  }
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  nextAt = null
  currentProgress = null
  emit('stopped', {})
}

export async function startJddjSchedule(options = {}) {
  if (!rolesKnown()) {
    appendNativeLog('INFO', 'jddj.schedule.skip', { reason: 'roles-pending' })
    return { started: false, reason: 'roles-pending' }
  }
  if (!isAdmin()) {
    stopJddjSchedule()
    appendNativeLog('INFO', 'jddj.schedule.skip', { reason: 'not-admin' })
    return { started: false, reason: 'not-admin' }
  }

  let globalData = options.globalData
  if (!globalData) {
    try {
      globalData = await getGlobalData()
    } catch {
      appendNativeLog('INFO', 'jddj.schedule.skip', { reason: 'global-data-pending' })
      return { started: false, reason: 'global-data-pending' }
    }
  }
  if (globalData.jddjRefreshLeader !== true) {
    stopJddjSchedule()
    appendNativeLog('INFO', 'jddj.schedule.skip', { reason: 'not-leader' })
    return { started: false, reason: 'not-leader' }
  }

  const ms = Number(globalData.jddjScheduleMs || 0) || DEFAULT_INTERVAL_MS
  // 若定时器已经在运行且未显式要求强制重启，则保留现有倒计时，防止切换页面或加载列表时反复重置 30 分钟定时器
  if (timer && !options.forceRestart && intervalMs === ms) {
    if (options.immediate && !running) {
      runJddjScheduleTick().catch(() => {})
    }
    return { started: true, intervalMs, nextAt, reused: true }
  }

  stopJddjSchedule()
  intervalMs = ms
  nextAt = new Date(Date.now() + ms).toISOString()
  timer = setInterval(() => {
    nextAt = new Date(Date.now() + intervalMs).toISOString()
    emit('tick-scheduled', { nextAt })
    runJddjScheduleTick().catch(err => {
      console.warn('[jddj] schedule tick error', err)
      appendNativeLog('WARN', 'jddj.schedule.tick.error', {
        error: err && err.message ? err.message : String(err)
      })
    })
  }, ms)

  ensurePowerResumeHook()
  appendNativeLog('INFO', 'jddj.schedule.start', {
    intervalMs: ms,
    nextExpectedAt: nextAt,
    immediate: options.immediate !== false
  })
  emit('started', { intervalMs: ms, nextAt })

  // 启动责任机后立即执行首轮自动刷新（延迟 1.5s 等待首屏列表加载完毕），不再干等 30 分钟
  if (options.immediate !== false) {
    initialTickTimer = setTimeout(() => {
      initialTickTimer = null
      if (timer && !running) {
        runJddjScheduleTick().catch(err => {
          console.warn('[jddj] initial schedule tick error', err)
          appendNativeLog('WARN', 'jddj.schedule.tick.error', {
            phase: 'initial',
            error: err && err.message ? err.message : String(err)
          })
        })
      }
    }, 1500)
  }

  return { started: true, intervalMs: ms, nextAt }
}

function ensurePowerResumeHook() {
  if (unsubPower) return
  if (
    typeof window !== 'undefined' &&
    window.vbDesktop &&
    typeof window.vbDesktop.onPowerResume === 'function'
  ) {
    unsubPower = window.vbDesktop.onPowerResume(payload => {
      appendNativeLog('INFO', 'jddj.schedule.power-resume', {
        reason: (payload && payload.reason) || 'resume'
      })
      runJddjScheduleTick({ force: true }).catch(err => {
        console.warn('[jddj] power-resume tick failed', err)
      })
    })
  }
}

/**
 * @param {{ force?: boolean }} [options]
 */
export async function runJddjScheduleTick(options = {}) {
  if (!isAdmin()) return { skipped: true, reason: 'not-admin' }
  try {
    const g = await getGlobalData()
    if (g.jddjRefreshLeader !== true) return { skipped: true, reason: 'not-leader' }
  } catch {
    return { skipped: true, reason: 'global-data' }
  }

  // 一整轮要刷完所有店，可能超过刷新间隔。进行中的轮次不能被下一轮打断，否则两家会抢同一个浏览器。
  if (running) {
    appendNativeLog('INFO', 'jddj.schedule.tick.skip', {
      reason: 'busy',
      heldMs: Date.now() - runningSince,
      force: !!options.force
    })
    return { skipped: true, reason: 'busy' }
  }

  running = true
  runningSince = Date.now()
  const startedAt = Date.now()
  let ok = 0
  let fail = 0
  let enabledCount = 0
  const yielded = null
  const seen = new Set()
  const skippedOpen = []

  try {
    const cursor = await loadCursor()
    appendNativeLog('INFO', 'jddj.schedule.tick', {
      nextExpectedAt: nextAt,
      cursor: cursor || null
    })

    const enabled = await collectEnabledEnvs()
    const ordered = orderFromCursor(enabled, cursor)
    enabledCount = ordered.length
    const batchTotal = Math.min(BATCH_LIMIT, ordered.length)
    emit('tick', { nextAt, enabledCount, batchTotal })

    // 从上次完成的店之后走；一轮封顶，避免一次占住进程数小时。
    let index = 0
    for (const env of ordered) {
      if (index >= BATCH_LIMIT || Date.now() - startedAt >= BATCH_BUDGET_MS) {
        appendNativeLog('INFO', 'jddj.schedule.tick.batch', {
          done: index,
          enabledCount,
          elapsedMs: Date.now() - startedAt
        })
        break
      }
      const envId = String(env && env.id)
      if (!envId || seen.has(envId)) continue
      const openIds = await manualBrowserIds()
      if (openIds.includes(envId)) {
        seen.add(envId)
        skippedOpen.push(envId)
        appendNativeLog('INFO', 'jddj.schedule.tick.skip-open', {
          envId,
          done: index
        })
        continue
      }
      seen.add(envId)
      index += 1
      try {
        const r = await refreshOneEnv(env, index, batchTotal)
        if (r.ok) ok++
        else fail++
      } catch (err) {
        fail++
        appendNativeLog('WARN', 'jddj.schedule.env', {
          envId,
          error: err && err.message ? err.message : String(err)
        })
      }
      await saveCursor(envId)
    }
  } finally {
    currentProgress = null
    appendNativeLog('INFO', 'jddj.schedule.tick.end', {
      ok,
      fail,
      enabledCount,
      yielded,
      skippedOpen,
      elapsedMs: Date.now() - startedAt,
      nextExpectedAt: nextAt
    })
    emit('tick-end', {
      ok,
      fail,
      enabledCount,
      yielded,
      skippedOpen,
      elapsedMs: Date.now() - startedAt,
      nextAt
    })
    running = false
  }

  return { ok, fail }
}
