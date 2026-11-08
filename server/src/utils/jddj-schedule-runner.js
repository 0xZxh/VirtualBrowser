/**
 * 到家自动刷新调度（模块级单例）：
 * - 不依赖浏览器列表页 mounted，离开列表页也不 clearInterval
 * - tick 用摘要分页拉取开启自动刷新的环境，避免全量 Cookie
 * - 单环境失败/超时继续下一店；整轮超时强制释放锁
 */
import store from '@/store'
import {
  chromeSend,
  ensureEnvInBridge,
  getBrowserListPage,
  getGlobalData,
  runJddjFetch
} from '@/api/native'

const DEFAULT_INTERVAL_MS = 30 * 60 * 1000
const ENV_REFRESH_TIMEOUT_MS = 130000
const PAGE_LIMIT = 20
const LIST_TIMEOUT_MS = 60000
const CURSOR_KEY = 'vb.jddj.scheduleCursor'

let timer = null
let initialTickTimer = null
let intervalMs = DEFAULT_INTERVAL_MS
let nextAt = null
let running = false
let runningSince = 0
let currentProgress = null
let unsubPower = null

const listeners = new Set()

function isAdmin() {
  const roles = (store.getters && store.getters.roles) || []
  if (roles.includes('admin')) return true
  try {
    const cached = JSON.parse(localStorage.getItem('vb_user_roles') || '[]')
    if (Array.isArray(cached) && cached.includes('admin')) return true
  } catch (_) {
    // ignore
  }
  return false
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

function loadCursor() {
  try {
    return String(localStorage.getItem(CURSOR_KEY) || '').trim()
  } catch (_) {
    return ''
  }
}

function saveCursor(id) {
  try {
    if (!id) localStorage.removeItem(CURSOR_KEY)
    else localStorage.setItem(CURSOR_KEY, String(id))
  } catch (_) {
    //
  }
}

function idNum(id) {
  const n = Number(id)
  return Number.isFinite(n) ? n : NaN
}

/** a 的数字 id 是否严格小于 b（倒序续刷：下一店要比游标更小） */
function idLess(a, b) {
  const na = idNum(a)
  const nb = idNum(b)
  if (Number.isFinite(na) && Number.isFinite(nb)) return na < nb
  return String(a) < String(b)
}

async function loadSchedulePage(query) {
  return getBrowserListPage({
    page: query.page || 1,
    limit: PAGE_LIMIT,
    sortBy: 'id',
    sortOrder: 'desc',
    view: 'summary',
    skipBridgeSync: true,
    timeout: LIST_TIMEOUT_MS,
    beforeId: query.beforeId || undefined
  })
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
      globalData = {}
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

  const maxRoundMs = Math.max(intervalMs * 2, ENV_REFRESH_TIMEOUT_MS * 3)
  if (running) {
    if (options.force || Date.now() - runningSince > maxRoundMs) {
      appendNativeLog('WARN', 'jddj.schedule.lock.force-release', {
        heldMs: Date.now() - runningSince,
        maxRoundMs
      })
      running = false
    } else {
      return { skipped: true, reason: 'busy' }
    }
  }

  running = true
  runningSince = Date.now()
  const startedAt = Date.now()
  let ok = 0
  let fail = 0
  const seen = new Set()
  // 本轮时间预算：留出下一轮间隔，但至少够刷完一家。到点记下游标，下轮接着刷，不再每次从最老的店重来。
  const budgetMs = Math.max(ENV_REFRESH_TIMEOUT_MS + 20000, Math.floor(intervalMs * 0.85))

  try {
    let cursor = loadCursor()
    let useBeforeId = !!cursor
    let page = 1
    let wrapped = false
    let listFailures = 0
    let idx = 0
    appendNativeLog('INFO', 'jddj.schedule.tick', {
      cursor: cursor || null,
      nextExpectedAt: nextAt,
      budgetMs
    })
    emit('tick', { cursor: cursor || null, nextAt, budgetMs })

    for (let step = 0; step < 500; step += 1) {
      if (ok + fail > 0 && Date.now() - startedAt > budgetMs) {
        appendNativeLog('INFO', 'jddj.schedule.tick.budget', {
          elapsedMs: Date.now() - startedAt,
          ok,
          fail,
          cursor: cursor || null
        })
        break
      }

      let result
      try {
        result = await loadSchedulePage({
          page: useBeforeId ? 1 : page,
          beforeId: useBeforeId ? cursor : undefined
        })
        listFailures = 0
      } catch (err) {
        listFailures += 1
        appendNativeLog('WARN', 'jddj.schedule.page', {
          page: useBeforeId ? 1 : page,
          beforeId: useBeforeId ? cursor : null,
          error: err && err.message ? err.message : String(err)
        })
        if (listFailures >= 2) break
        continue
      }

      const items = (result && result.items) || []
      if (!items.length) {
        if (!wrapped) {
          wrapped = true
          cursor = ''
          saveCursor('')
          useBeforeId = false
          page = 1
          if (ok + fail > 0) break
          continue
        }
        break
      }

      const firstId = String(items[0].id)
      if (useBeforeId && cursor && !idLess(firstId, cursor)) {
        appendNativeLog('INFO', 'jddj.schedule.beforeId.fallback', { cursor, firstId })
        useBeforeId = false
        page = 1
        continue
      }

      let stopRound = false
      for (const env of items) {
        if (ok + fail > 0 && Date.now() - startedAt > budgetMs) {
          stopRound = true
          break
        }
        const envId = String(env.id)
        if (cursor && !idLess(envId, cursor) && !useBeforeId) continue
        if (seen.has(envId)) continue
        seen.add(envId)
        cursor = envId
        saveCursor(envId)
        if (!isJddjAutoEnabled(env)) continue
        idx += 1
        try {
          const r = await refreshOneEnv(env, idx, 0)
          if (r.ok) ok++
          else fail++
        } catch (err) {
          fail++
          appendNativeLog('WARN', 'jddj.schedule.env', {
            envId,
            error: err && err.message ? err.message : String(err)
          })
        }
      }
      if (stopRound) break

      if (items.length < PAGE_LIMIT) {
        if (!wrapped) {
          wrapped = true
          cursor = ''
          saveCursor('')
          useBeforeId = false
          page = 1
          if (ok + fail > 0) break
          continue
        }
        break
      }
      if (!useBeforeId) page += 1
    }
  } finally {
    currentProgress = null
    appendNativeLog('INFO', 'jddj.schedule.tick.end', {
      ok,
      fail,
      elapsedMs: Date.now() - startedAt,
      nextExpectedAt: nextAt
    })
    emit('tick-end', { ok, fail, elapsedMs: Date.now() - startedAt, nextAt })
    running = false
  }

  return { ok, fail }
}
