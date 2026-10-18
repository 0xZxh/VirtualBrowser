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
const PAGE_LIMIT = 100

let timer = null
let intervalMs = DEFAULT_INTERVAL_MS
let nextAt = null
let running = false
let runningSince = 0
let unsubPower = null

const listeners = new Set()

function isAdmin() {
  const roles = (store.getters && store.getters.roles) || []
  return roles.includes('admin')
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

async function fetchAutoEnabledEnvs() {
  const enabled = []
  let page = 1
  let total = Infinity
  let fetched = 0
  while (fetched < total && page <= 200) {
    const result = await getBrowserListPage({
      page,
      limit: PAGE_LIMIT,
      sortBy: 'id',
      sortOrder: 'asc',
      view: 'summary',
      skipBridgeSync: true
    })
    const items = (result && result.items) || []
    total = Number(result && result.total) || 0
    fetched += items.length
    for (const item of items) {
      if (isJddjAutoEnabled(item)) enabled.push(item)
    }
    if (!items.length) break
    page += 1
  }
  return enabled
}

async function refreshOneEnv(env) {
  const envId = String(env.id)
  await ensureEnvInBridge(envId).catch(() => {})
  const result = await withTimeout(runJddjFetch(envId), ENV_REFRESH_TIMEOUT_MS, `jddj ${envId}`)
  emit('env-refreshed', { envId, result })
  const snap =
    (result && result.jddj) || (result && result.siteSnapshot && result.siteSnapshot.jddj) || null
  const ok = !(snap && snap.ok === false)
  return { envId, ok, result, snap }
}

export function getJddjScheduleState() {
  return {
    active: !!timer,
    intervalMs,
    nextAt,
    running
  }
}

export function subscribeJddjSchedule(fn) {
  if (typeof fn !== 'function') return () => {}
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function stopJddjSchedule() {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  nextAt = null
  emit('stopped', {})
}

export async function startJddjSchedule(options = {}) {
  stopJddjSchedule()
  if (!isAdmin()) {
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
    appendNativeLog('INFO', 'jddj.schedule.skip', { reason: 'not-leader' })
    return { started: false, reason: 'not-leader' }
  }

  const ms = Number(globalData.jddjScheduleMs || 0) || DEFAULT_INTERVAL_MS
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
    nextExpectedAt: nextAt
  })
  emit('started', { intervalMs: ms, nextAt })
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

  try {
    const enabled = await fetchAutoEnabledEnvs()
    const envIds = enabled.map(e => String(e.id))
    appendNativeLog('INFO', 'jddj.schedule.tick', {
      enabledCount: enabled.length,
      envIds,
      nextExpectedAt: nextAt
    })
    emit('tick', { enabledCount: enabled.length, envIds, nextAt })

    for (const env of enabled) {
      if (Date.now() - startedAt > maxRoundMs) {
        appendNativeLog('WARN', 'jddj.schedule.tick.deadline', {
          elapsedMs: Date.now() - startedAt,
          processed: ok + fail,
          remaining: enabled.length - (ok + fail)
        })
        break
      }
      const envId = String(env.id)
      if (seen.has(envId)) continue
      seen.add(envId)
      try {
        const r = await refreshOneEnv(env)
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
  } finally {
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
