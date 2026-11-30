import { v4 as uuid_v4 } from 'uuid'
import { getToken } from '@/utils/auth'
import request from '@/utils/request'
import {
  batchCreateEnvironments,
  batchDeleteEnvironments,
  batchUpdateEnvironmentGroup,
  createEnvironment,
  deleteEnvironment,
  fetchEnvironment,
  fetchEnvironments,
  fetchEnvironmentSiteSnapshot,
  importEnvironments,
  updateEnvironment,
  updateEnvironmentSiteSnapshot
} from '@/api/environment'
import {
  devNativeBridgeSend,
  isDevNativeBridgeMode,
  isNativeBridgeAvailable
} from './native-bridge-client'
import {
  compareEnvironmentItems,
  jddjOf,
  matchesEnvironmentQuery,
  normalizeQueryField
} from '@lib/environment-query'

/* eslint-disable */
window.cr = {}
cr.__callbacks = {}
cr.webUIResponse = function (cb, status, data) {
  const callbackFn = cr.__callbacks[cb]
  callbackFn && callbackFn(data)
}

window.updateLaunchState = function () {
  updateRuningState()
}

export async function chromeSendTimeout(name, timeout = 2000, ...params) {
  const pTimeOut = timeout => {
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        reject('timeout')
      }, timeout)
    })
  }
  const pCall = new Promise((resolve, reject) => {
    const callbackName = 'callback_' + uuid_v4()
    cr.__callbacks[callbackName] = data => {
      resolve(data)
    }

    const args = [callbackName].concat(params)
    console.log(`chrome.send("${name}", `, args, `)`)

    if (isDevNativeBridgeMode()) {
      devNativeBridgeSend(name, params)
        .then(data => {
          cr.webUIResponse(callbackName, 0, data)
        })
        .catch(reject)
      return
    }

    // Electron 桌面壳：vbDesktop.invoke 直接返回 Promise（无需 chrome.send / cr 回调）
    if (
      typeof window !== 'undefined' &&
      window.vbDesktop &&
      typeof window.vbDesktop.invoke === 'function'
    ) {
      window.vbDesktop.invoke(name, params).then(resolve).catch(reject)
      return
    }

    if (!isNativeBridgeAvailable()) {
      reject(
        new Error(
          'native bridge 不可用（vbDesktop.invoke / chrome.send）。开发二开请用 npm run dev（dev-native-bridge）；生产环境请在先富桌面客户端内运行。'
        )
      )
      return
    }

    chrome.send(name, args)
  })

  return Promise.race([pCall, pTimeOut(timeout)])
}

export async function chromeSend(name, ...params) {
  return chromeSendTimeout(name, 2000, ...params)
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

export async function getGlobalData() {
  let GlobalData = {}
  try {
    GlobalData = parseGlobalDataPayload(localStorage.getItem('GlobalData'))
    const bridge = await chromeSend('getGlobalData')
    GlobalData = parseGlobalDataPayload(bridge && bridge.data)
  } catch {
    //
  }

  return GlobalData
}

export async function setGlobalData(key, value) {
  const GlobalData = await getGlobalData()
  GlobalData[key] = value

  localStorage.setItem('GlobalData', JSON.stringify(GlobalData))
  await chromeSend('setGlobalData', JSON.stringify(GlobalData)).catch(console.warn)
}

/** 自建 IP 库默认 URL：cloudApiBase + /api/ip-geo */
export async function getDefaultIpGeoApiLink() {
  try {
    const link = await chromeSend('getDefaultIpGeoApiLink')
    if (typeof link === 'string' && link.trim()) {
      return link.trim()
    }
  } catch {
    //
  }
  return 'http://localhost:3001/api/ip-geo'
}

function asBrowserListArray(raw) {
  if (Array.isArray(raw)) {
    return raw
  }
  if (raw && Array.isArray(raw.users)) {
    return raw.users
  }
  return []
}

function normalizeEnvironmentItem(item) {
  if (!item || typeof item !== 'object') {
    return item
  }

  const ua =
    item.ua && typeof item.ua === 'object'
      ? {
          ...item.ua,
          value: item.ua.value != null ? String(item.ua.value) : ''
        }
      : { mode: 0, value: '' }

  return {
    ...item,
    chrome_version: item.chrome_version != null && item.chrome_version !== '' ? item.chrome_version : '默认',
    proxy:
      item.proxy && typeof item.proxy === 'object'
        ? item.proxy
        : { mode: 0, value: '', protocol: 'HTTP', host: '', port: '', user: '', pass: '', API: '' },
    ua,
    'sec-ch-ua':
      item['sec-ch-ua'] && typeof item['sec-ch-ua'] === 'object'
        ? item['sec-ch-ua']
        : { mode: 0, value: [] }
  }
}

function normalizeBrowserList(list) {
  return asBrowserListArray(list).map(normalizeEnvironmentItem)
}

function readLocalBridgeList() {
  try {
    const cached = JSON.parse(localStorage.getItem('list'))
    return asBrowserListArray(cached)
  } catch {
    return []
  }
}

async function syncListToBridge(list, options = {}) {
  const data = { users: normalizeBrowserList(list) }
  try {
    localStorage.setItem('list', JSON.stringify(data))
  } catch (err) {
    console.warn('[native] localStorage list quota exceeded, using native bridge listFile only:', err && err.message ? err.message : err)
  }
  const syncWorkers = options.syncWorkers || 'all'
  const opt =
    syncWorkers === 'none'
      ? { syncWorkers: 'none', merge: options.merge !== false }
      : syncWorkers === 'ids'
        ? { syncWorkers: 'ids', ids: options.ids || [], merge: true }
        : { syncWorkers: 'all', merge: options.merge === true }
  // 多环境写 virtual.dat 可能超过默认 2s；失败必须抛出，避免 UI 假成功
  await chromeSendTimeout('setBrowserList', 30000, data, opt)
}

/**
 * Upsert items into local bridge cache by id (does not drop unknown ids).
 * @param {object[]} items
 * @param {{ syncWorkers?: 'all'|'ids'|'none', ids?: Array<string|number> }} [options]
 *   - list 翻页用 syncWorkers:'none'（只更新 list 缓存，启动时再写单条 virtual.dat）
 *   - 创建/更新用 syncWorkers:'ids'（只写变更环境）
 */
export async function mergeSyncToBridge(items, options = {}) {
  const incoming = normalizeBrowserList(items)
  if (!incoming.length && options.syncWorkers !== 'none') {
    return readLocalBridgeList()
  }
  const byId = new Map()
  for (const item of readLocalBridgeList()) {
    byId.set(String(item.id), item)
  }
  for (const item of incoming) {
    byId.set(String(item.id), item)
  }
  const merged = Array.from(byId.values())
  const syncWorkers = options.syncWorkers || 'ids'
  const ids =
    options.ids ||
    (syncWorkers === 'ids' ? incoming.map(item => item.id) : undefined)
  await syncListToBridge(merged, { syncWorkers, ids })
  return merged
}

function removeIdsFromBridge(ids) {
  const idSet = new Set((ids || []).map(id => String(id)))
  return readLocalBridgeList().filter(item => !idSet.has(String(item.id)))
}

function parsePagePayload(data) {
  if (Array.isArray(data)) {
    return { items: normalizeBrowserList(data), total: data.length }
  }
  if (data && typeof data === 'object') {
    const items = normalizeBrowserList(data.items || [])
    const total = Number.isFinite(Number(data.total)) ? Number(data.total) : items.length
    return { items, total }
  }
  return { items: [], total: 0 }
}

async function fetchPageFromBackend(query = {}) {
  const page = Math.max(1, Number(query.page) || 1)
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20))
  const params = { page, limit }
  if (query.group) params.group = query.group
  if (query.q) params.q = query.q
  if (query.qField) params.qField = query.qField
  if (query.sortBy) params.sortBy = query.sortBy
  if (query.sortOrder) params.sortOrder = query.sortOrder
  if (query.shopId) params.shopId = query.shopId
  if (query.ownerId) params.ownerId = query.ownerId
  if (query.view) params.view = query.view
  if (query.beforeId) params.beforeId = query.beforeId
  const res = await fetchEnvironments(params, { timeout: query.timeout })
  return parsePagePayload(res.data)
}

function normalizeListSort(query = {}) {
  const raw = query.sortBy
  const sortBy =
    raw === 'createdAt' || raw === 'name' || raw === 'shopId' ? raw : 'id'
  const sortOrder = query.sortOrder === 'desc' ? 'desc' : 'asc'
  return { sortBy, sortOrder }
}

function compareBrowserItems(a, b, sortBy, sortOrder) {
  return compareEnvironmentItems(a, b, sortBy, sortOrder)
}

function environmentQueryInput(item, query) {
  const jddj = jddjOf(item)
  return {
    q: query.q,
    field: query.qField,
    name: item && item.name,
    envId: item && item.id,
    shopId: jddj.shopId,
    shopName: jddj.shopName
  }
}

/** Fetch all pages (for group/admin helpers that still need full set). */
async function fetchAllFromBackend() {
  const pageSize = 100
  let page = 1
  let total = Infinity
  const all = []
  while (all.length < total) {
    const chunk = await fetchPageFromBackend({ page, limit: pageSize })
    total = chunk.total
    all.push(...chunk.items)
    if (!chunk.items.length) break
    page += 1
    if (page > 10000) break
  }
  return all
}

let legacyMigrateDone = false

async function maybeMigrateLegacyEnvironments(pageResult) {
  if (legacyMigrateDone || (pageResult && pageResult.total > 0)) {
    return pageResult
  }

  const roles = require('@/store').default.getters.roles || []
  if (!roles.includes('admin')) {
    return pageResult
  }

  let localItems = []
  try {
    localItems = readLocalBridgeList()
  } catch {
    //
  }

  if (!localItems.length) {
    try {
      const bridge = await chromeSend('getBrowserList')
      localItems = asBrowserListArray((bridge && bridge.data) || bridge)
    } catch {
      //
    }
  }

  if (!localItems.length) {
    return pageResult
  }

  try {
    const res = await importEnvironments(localItems)
    const imported = (res.data && res.data.imported) || 0
    if (imported > 0) {
      console.info(`[native] legacy 环境已导入 backend: ${imported} 条`)
      legacyMigrateDone = true
      return fetchPageFromBackend({ page: 1, limit: 20 })
    }
  } catch (err) {
    console.warn('[native] legacy 环境导入失败', err)
  }

  return pageResult
}

/** 登出时清空本机环境缓存，避免下一用户看到他人列表 */
export async function clearBrowserListCache() {
  localStorage.removeItem('list')
  legacyMigrateDone = false
  await chromeSend('setBrowserList', { users: [] }).catch(() => {})
}

/** 拉全量摘要后在本机按 ID / 门店 / 名称筛选和排序。 */
async function rankBrowserListLocally(query, sortBy, sortOrder) {
  const pageSize = 100
  let page = 1
  let total = Infinity
  const all = []
  while (all.length < total && page <= 50) {
    const chunk = await fetchPageFromBackend({
      page,
      limit: pageSize,
      group: query.group,
      ownerId: query.ownerId,
      view: query.view || 'summary',
      sortBy: 'id',
      sortOrder: 'desc'
    })
    total = Number(chunk.total) || 0
    const items = chunk.items || []
    all.push(...items)
    if (!items.length || items.length < pageSize) break
    page += 1
  }
  const q = query.q != null ? String(query.q).trim() : ''
  const next = q
    ? all.filter(item => matchesEnvironmentQuery(environmentQueryInput(item, query)))
    : all.slice()
  next.sort((a, b) => compareBrowserItems(a, b, sortBy, sortOrder))
  const pageNum = Math.max(1, Number(query.page) || 1)
  const limit = Math.max(1, Number(query.limit) || 20)
  const start = (pageNum - 1) * limit
  return { items: next.slice(start, start + limit), total: next.length }
}

/**
 * Server-side page for browser list UI.
 * @param {object} [query]
 * @param {string} [query.view] - 'summary' 时后端不返回 cookie
 * @param {boolean} [query.skipBridgeSync] - true 时不写本机 list 缓存（摘要列表默认 true）
 */
export async function getBrowserListPage(query = {}) {
  const view = query.view != null ? String(query.view).trim() : 'summary'
  const isSummary = view === 'summary'
  // 摘要列表禁止写 bridge，避免残缺 cookie 覆盖本地缓存
  const skipBridgeSync =
    query.skipBridgeSync === true || (query.skipBridgeSync !== false && isSummary)

  if (!getToken()) {
    const all = await getBrowserList()
    let next = all.slice()
    const group = query.group != null ? String(query.group).trim() : ''
    const q = query.q != null ? String(query.q).trim() : ''
    if (group) {
      const DEFAULT_GROUP = '默认分组'
      next = next.filter(item => {
        const g = String(item.group == null ? '' : item.group).trim()
        if (group === DEFAULT_GROUP) {
          return g === '' || g === DEFAULT_GROUP
        }
        return g === group
      })
    }
    const ownerId = query.ownerId != null ? String(query.ownerId).trim() : ''
    if (ownerId) {
      next = next.filter(item => String(item.ownerId || '') === ownerId)
    }
    const shopId = query.shopId != null ? String(query.shopId).trim() : ''
    if (shopId) {
      next = next.filter(item => {
        const sid = String(
          (item.siteSnapshot && item.siteSnapshot.jddj && item.siteSnapshot.jddj.shopId) || ''
        ).trim()
        return sid === shopId
      })
    }
    if (q) {
      next = next.filter(item => matchesEnvironmentQuery(environmentQueryInput(item, query)))
    }
    const { sortBy, sortOrder } = normalizeListSort(query)
    next.sort((a, b) => compareBrowserItems(a, b, sortBy, sortOrder))
    const page = Math.max(1, Number(query.page) || 1)
    const limit = Math.max(1, Number(query.limit) || 20)
    const start = (page - 1) * limit
    let items = next.slice(start, start + limit)
    if (isSummary) {
      items = items.map(stripToListSummary)
    }
    if (!skipBridgeSync) {
      await mergeSyncToBridge(items, { syncWorkers: 'none' })
    }
    return { items, total: next.length }
  }

  const q = query.q != null ? String(query.q).trim() : ''
  const { sortBy, sortOrder } = normalizeListSort(query)
  // 旧云端把 ID、门店号、名称糊在一次模糊查询里。搜索和按名称/门店排序在客户端按全量摘要重排。
  if (q || sortBy === 'name' || sortBy === 'shopId') {
    const ranked = await rankBrowserListLocally(
      { ...query, q, qField: normalizeQueryField(query.qField), view },
      sortBy,
      sortOrder
    )
    return ranked
  }

  let result = await fetchPageFromBackend({
    ...query,
    view: view || undefined,
    ...normalizeListSort(query)
  })
  if (
    (Number(query.page) || 1) === 1 &&
    !query.group &&
    !query.q &&
    !isSummary
  ) {
    result = await maybeMigrateLegacyEnvironments(result)
  }
  if (!skipBridgeSync) {
    await mergeSyncToBridge(result.items, { syncWorkers: 'none' })
  }
  return result
}

/** 本地无 token 时把完整项压成列表摘要，避免 UI 误持久化 cookie */
function stripToListSummary(item) {
  if (!item || typeof item !== 'object') return item
  const jddj =
    (item.siteSnapshot && item.siteSnapshot.jddj) || {}
  const subs = Array.isArray(jddj.subAccounts) ? jddj.subAccounts.slice(0, 5) : []
  return {
    id: item.id,
    name: item.name,
    group: item.group,
    ownerId: item.ownerId,
    tenantId: item.tenantId,
    memberIds: item.memberIds,
    members: item.members,
    ownerUsername: item.ownerUsername,
    ownerName: item.ownerName,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    autoJddj: !!item.autoJddj,
    jddjAutoRefresh: !!item.jddjAutoRefresh,
    homepage:
      item.homepage && typeof item.homepage === 'object'
        ? { mode: item.homepage.mode, value: item.homepage.value }
        : item.homepage,
    crxIds: Array.isArray(item.crxIds) ? item.crxIds : [],
    proxy:
      item.proxy && typeof item.proxy === 'object'
        ? {
            mode: item.proxy.mode,
            protocol: item.proxy.protocol,
            host: item.proxy.host,
            port: item.proxy.port
          }
        : { mode: 0 },
    siteSnapshot: {
      jddj: {
        shopId: jddj.shopId,
        shopName: jddj.shopName,
        phone: jddj.phone,
        address: jddj.address,
        businessStatus: jddj.businessStatus,
        firstLoginAt: jddj.firstLoginAt,
        lastRefreshAt: jddj.lastRefreshAt,
        sessionAlive: jddj.sessionAlive,
        ok: jddj.ok,
        error: jddj.error,
        fetchedAt: jddj.fetchedAt,
        accountName: jddj.accountName,
        subAccountCount:
          jddj.subAccountCount != null ? jddj.subAccountCount : subs.length,
        subAccounts: subs.map(a => ({
          loginName: a && a.loginName,
          accountName: a && a.accountName,
          orgCode: a && a.orgCode,
          accountId: a && a.accountId,
          phone: a && a.phone
        })),
        ruzhuOk: jddj.ruzhuOk
      }
    }
  }
}

export async function getBrowserList() {
  if (getToken()) {
    const list = await fetchAllFromBackend()
    // 全量列表仅更新缓存，不写全部 virtual.dat（启动时 refreshWorkerVirtualDat）
    await mergeSyncToBridge(list, { syncWorkers: 'none' })
    return list
  }

  let list
  try {
    list = await chromeSend('getBrowserList')
    list = list && list.data
  } catch {
    //
  }

  if (!list) {
    try {
      list = JSON.parse(localStorage.getItem('list'))
    } catch {
      //
    }
  }

  return normalizeBrowserList(list)
}

/** Ensure env config exists in local bridge before launch. */
export async function ensureEnvInBridge(envId) {
  const id = String(envId)
  const local = readLocalBridgeList()
  const existing = local.find(item => item && String(item.id) === id)
  if (existing && existing.cookie != null && existing.ua != null) {
    await chromeSendTimeout(
      'setBrowserList',
      15000,
      { users: normalizeBrowserList([existing]) },
      { syncWorkers: 'ids', ids: [id], merge: true }
    ).catch(() => {})
    return
  }
  if (!getToken()) {
    if (existing) return
    throw new Error('本地缓存中不存在该环境，无法启动')
  }
  const res = await fetchEnvironment(id)
  const item = res && res.data
  if (!item) {
    throw new Error('环境不存在')
  }
  await mergeSyncToBridge([item], { syncWorkers: 'ids', ids: [id] })
}

/** 表格/会话临时态，禁止写入云端 payload 或 localStorage */
const BROWSER_UI_TRANSIENT_KEYS = [
  'jddjLoading',
  'jddjAutoSaving',
  'runLoading',
  'groupLoading',
  'proxyLoading',
  'deleteLoading',
  'syncLoading',
  'syncActionLoading',
  'debugLoading',
  'syncStatus',
  // 站点账号走独立 Vault API，勿写入指纹 payload / virtual.dat
  'passwordVault'
]

export function stripBrowserUiFields(item) {
  if (!item || typeof item !== 'object') return item
  const out = { ...item }
  for (const key of BROWSER_UI_TRANSIENT_KEYS) {
    delete out[key]
  }
  return out
}

/** 列表加载后清掉被误持久化的 UI 脏字段，避免开关永久 disabled */
export function scrubBrowserListUiFlags(rows) {
  if (!Array.isArray(rows)) return rows || []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    for (const key of BROWSER_UI_TRANSIENT_KEYS) {
      if (key === 'syncStatus' || key === 'passwordVault') {
        if (Object.prototype.hasOwnProperty.call(row, key)) {
          delete row[key]
        }
        continue
      }
      if (row[key]) {
        row[key] = false
      }
    }
  }
  return rows
}

/** 新建且已设 Cookie 时，默认打开自动刷新（显式开关不覆盖）。 */
export function applyCreateAutoRefreshDefaults(item) {
  if (!item || typeof item !== 'object') return item
  const cookie = item.cookie
  const hasCookies =
    cookie &&
    Number(cookie.mode) === 1 &&
    Array.isArray(cookie.value) &&
    cookie.value.length > 0
  if (!hasCookies) return item
  const hasAuto = item.autoJddj != null
  const hasRefresh = item.jddjAutoRefresh != null
  if (!hasAuto && !hasRefresh) {
    item.autoJddj = true
    item.jddjAutoRefresh = true
  } else if (!hasAuto) {
    item.autoJddj = !!item.jddjAutoRefresh
  } else if (!hasRefresh) {
    item.jddjAutoRefresh = !!item.autoJddj
  }
  return item
}

export async function addBrowser(item, defaultName) {
  const cleaned = stripBrowserUiFields(item) || item
  applyCreateAutoRefreshDefaults(cleaned)
  if (getToken()) {
    const prefix = defaultName ? defaultName + ' ' : ''
    if (!cleaned.name) {
      cleaned.name = prefix + (cleaned.id || 'new')
    }
    const res = await createEnvironment(cleaned)
    const created = res.data
    const envId = String((created && created.id) || cleaned.id)
    await syncEnvCrxBindings(envId, cleaned.crxIds || []).catch(console.warn)
    if (created) {
      await mergeSyncToBridge([created], { syncWorkers: 'ids', ids: [envId] })
      // 本机已有 Cookie/存储就立刻上传，另一台才能打开。空目录或过小 zip 会跳过。
      await chromeSendTimeout('publishLocalProfile', 120000, envId, {
        requireLoggedIn: false,
        ignoreGuestBlock: true,
        reason: 'create'
      }).catch(err => {
        console.warn('[createBrowser] profile upload', err)
      })
    }
    return created
  }

  const prefix = defaultName ? defaultName + ' ' : ''
  const list = await getBrowserList()
  const maxId = Math.max(0, Math.max(...list.map(it => it.id)))
  cleaned.id = maxId + 1
  cleaned.name = cleaned.name || prefix + cleaned.id

  list.push(cleaned)

  const data = { users: list }
  localStorage.setItem('list', JSON.stringify(data))
  await chromeSendTimeout('setBrowserList', 30000, data)
  await syncEnvCrxBindings(String(cleaned.id), cleaned.crxIds || []).catch(console.warn)
  return cleaned
}
export async function updateBrowser(item) {
  const cleaned = stripBrowserUiFields(item)
  if (getToken()) {
    const res = await updateEnvironment(String(cleaned.id), cleaned)
    await syncEnvCrxBindings(String(cleaned.id), cleaned.crxIds || []).catch(console.warn)
    const updated = stripBrowserUiFields((res && res.data) || cleaned)
    await mergeSyncToBridge([updated], {
      syncWorkers: 'ids',
      ids: [String(cleaned.id)]
    })
    return updated
  }

  const list = await getBrowserList()
  const idx = list.findIndex(it => String(it.id) === String(cleaned.id))
  if (idx < 0) {
    throw new Error('本地缓存中不存在该环境，无法更新')
  }
  // 局部更新：与现有项合并，避免只传 autoJddj 时冲掉 cookie 等字段
  list[idx] = stripBrowserUiFields({ ...list[idx], ...cleaned })

  const data = { users: list }
  localStorage.setItem('list', JSON.stringify(data))
  await chromeSendTimeout('setBrowserList', 30000, data)
  await syncEnvCrxBindings(String(cleaned.id), cleaned.crxIds || []).catch(console.warn)
  return list[idx]
}
export async function deleteBrowser(id) {
  if (getToken()) {
    await deleteEnvironment(String(id))
    await chromeSend('deleteBrowser', id).catch(() => {})
    await syncListToBridge(removeIdsFromBridge([id]), { syncWorkers: 'none' })
    return
  }

  await chromeSend('deleteBrowser', id).catch(() => {})

  const list = await getBrowserList()
  const idx = list.findIndex(it => it.id === id)

  list.splice(idx, 1)

  const data = { users: list }
  localStorage.setItem('list', JSON.stringify(data))
  await chromeSendTimeout('setBrowserList', 30000, data)
}

const IMPORT_BATCH_SIZE = 25

export async function batchAddBrowsers(items, defaultName, options = {}) {
  const listItems = Array.isArray(items) ? items : []
  const skipCrx = !!(options && options.skipCrx)
  if (!listItems.length) {
    return { created: [] }
  }

  if (getToken()) {
    const prefix = defaultName ? defaultName + ' ' : ''
    const payload = listItems.map(item => {
      const next = { ...item }
      if (!next.name) {
        next.name = prefix + (next.id || 'new')
      }
      return next
    })
    const created = []
    for (let i = 0; i < payload.length; i += IMPORT_BATCH_SIZE) {
      const chunk = payload.slice(i, i + IMPORT_BATCH_SIZE)
      const res = await batchCreateEnvironments(chunk)
      const part = (res && res.data && res.data.created) || []
      created.push(...part)
      if (!skipCrx) {
        for (let j = 0; j < part.length; j++) {
          const env = part[j]
          const src = listItems[i + j] || {}
          await syncEnvCrxBindings(String(env.id), src.crxIds || []).catch(console.warn)
        }
      }
      await mergeSyncToBridge(part, {
        syncWorkers: 'ids',
        ids: part.map(env => env.id)
      })
      if (options.onProgress) {
        options.onProgress({
          phase: 'writing',
          current: Math.min(i + part.length, payload.length),
          total: payload.length,
          batchCreated: part.length
        })
      }
    }
    return { created }
  }

  const list = await getBrowserList()
  let maxId = Math.max(0, ...list.map(item => Number(item.id) || 0))
  const prefix = defaultName ? defaultName + ' ' : ''
  const created = []
  for (const item of listItems) {
    maxId += 1
    const next = { ...item, id: maxId }
    next.name = next.name || prefix + next.id
    list.push(next)
    created.push(next)
    await syncEnvCrxBindings(String(next.id), next.crxIds || []).catch(console.warn)
  }
  const data = { users: list }
  localStorage.setItem('list', JSON.stringify(data))
  await chromeSendTimeout('setBrowserList', 30000, data)
  return { created }
}

export async function batchDeleteBrowsers(ids, options = {}) {
  const idList = (Array.isArray(ids) ? ids : []).map(id => String(id))
  const mode = options && options.mode === 'fast' ? 'fast' : 'full'
  if (!idList.length) {
    return { deleted: [], failed: [] }
  }

  const runningIds = new Set(
    ((await chromeSend('getRuningBrowser').catch(() => [])) || []).map(id => String(id))
  )

  if (getToken()) {
    const res = await batchDeleteEnvironments(idList)
    const result = (res && res.data) || { deleted: [], failed: [] }
    const deleted = result.deleted || []
    const failed = [...(result.failed || [])]

    if (mode === 'fast') {
      const fullStopIds = deleted.filter(id => runningIds.has(String(id)))
      const fastIds = deleted.filter(id => !runningIds.has(String(id)))
      for (const id of fullStopIds) {
        await chromeSend('deleteBrowser', id).catch(err => {
          failed.push({ id, message: (err && err.message) || String(err) })
        })
      }
      for (const id of fastIds) {
        await chromeSend('deleteBrowser', id, { fast: true }).catch(err => {
          failed.push({ id, message: (err && err.message) || String(err) })
        })
      }
      if (fastIds.length) {
        chromeSend('purgeBrowserProfiles', fastIds, { concurrency: 3 }).catch(() => {})
      }
    } else {
      for (const id of deleted) {
        await chromeSend('deleteBrowser', id).catch(() => {})
      }
    }

    await syncListToBridge(removeIdsFromBridge(deleted), {
      syncWorkers: 'none'
    })
    return { deleted, failed, mode }
  }

  const deleted = []
  const failed = []
  let list = await getBrowserList()
  for (const id of idList) {
    try {
      if (mode === 'fast' && !runningIds.has(id)) {
        await chromeSend('deleteBrowser', id, { fast: true }).catch(() => {})
      } else {
        await chromeSend('deleteBrowser', id).catch(() => {})
      }
      const idx = list.findIndex(it => String(it.id) === id)
      if (idx >= 0) {
        list.splice(idx, 1)
        deleted.push(id)
      } else {
        failed.push({ id, message: '环境不存在' })
      }
    } catch (err) {
      failed.push({ id, message: err && err.message ? err.message : String(err) })
    }
  }
  if (mode === 'fast') {
    const fastIds = deleted.filter(id => !runningIds.has(String(id)))
    if (fastIds.length) {
      chromeSend('purgeBrowserProfiles', fastIds, { concurrency: 3 }).catch(() => {})
    }
  }
  const data = { users: list }
  localStorage.setItem('list', JSON.stringify(data))
  await chromeSendTimeout('setBrowserList', 30000, data)
  return { deleted, failed, mode }
}

export async function batchSetBrowserGroup(ids, group) {
  const idList = (Array.isArray(ids) ? ids : []).map(id => String(id))
  const nextGroup = String(group || '').trim() || '默认分组'
  if (!idList.length) {
    return { updated: [], failed: [] }
  }

  if (getToken()) {
    const res = await batchUpdateEnvironmentGroup(idList, nextGroup)
    const result = (res && res.data) || { updated: [], failed: [] }
    if (result.updated && result.updated.length) {
      await mergeSyncToBridge(result.updated, {
        syncWorkers: 'ids',
        ids: result.updated.map(env => env.id)
      })
    }
    return result
  }

  const updated = []
  const failed = []
  const list = await getBrowserList()
  for (const id of idList) {
    const idx = list.findIndex(it => String(it.id) === id)
    if (idx < 0) {
      failed.push({ id, message: '环境不存在' })
      continue
    }
    list[idx] = { ...list[idx], group: nextGroup }
    updated.push(list[idx])
  }
  const data = { users: list }
  localStorage.setItem('list', JSON.stringify(data))
  await chromeSendTimeout('setBrowserList', 30000, data)
  return { updated, failed }
}

export async function updateRuningState() {
  const runingIds = await chromeSend('getRuningBrowser').catch(() => {})
  window._updateState && window._updateState(runingIds || [])
}

/** 订阅内核进程退出（桌面壳 IPC）；非 Electron 环境返回空卸载函数 */
export function onBrowserExited(callback) {
  if (
    typeof window !== 'undefined' &&
    window.vbDesktop &&
    typeof window.vbDesktop.onBrowserExited === 'function' &&
    typeof callback === 'function'
  ) {
    return window.vbDesktop.onBrowserExited(callback)
  }
  return () => {}
}

export async function getBrowserVersion() {
  const ret = await chromeSend('getBrowserVersion')

  return ret
}

export async function packProfile(envId) {
  return chromeSend('packProfile', envId)
}

export async function unpackProfile(envId, zipPath) {
  return chromeSend('unpackProfile', envId, zipPath)
}

export async function getProfileLocalMeta(envId) {
  return chromeSend('getProfileLocalMeta', envId)
}

export async function getProfileSyncStatus(envId) {
  return chromeSendTimeout('getProfileSyncStatus', 15000, envId)
}

export async function syncProfileToCloud(envId) {
  return chromeSendTimeout('syncProfileToCloud', 300000, envId)
}

export async function syncProfileFromCloud(envId) {
  return chromeSendTimeout('syncProfileFromCloud', 300000, envId)
}

export async function syncEnvCrxBindings(envId, crxIds) {
  return chromeSend('syncEnvCrxBindings', envId, crxIds || [])
}

export async function getLocalCrxList() {
  const ret = await chromeSend('getLocalCrxList')
  return (ret && ret.data && ret.data.list) || []
}

export async function getCrxList() {
  return getLocalCrxList()
}

export async function setCrxList(list) {
  return chromeSend('setCrxList', { list })
}

export async function addLocalCrx(payload) {
  return chromeSend('addLocalCrx', payload)
}

export async function deleteLocalCrx(id) {
  return chromeSend('deleteLocalCrx', id)
}

export async function enableLocalCrx(id, enabled) {
  return chromeSend('enableLocalCrx', id, enabled)
}

export async function updateCrx(id) {
  return chromeSend('updateCrx', id)
}

export async function getCrxEnvironments(crxId) {
  return chromeSend('getCrxEnvironments', crxId)
}

export async function updateCrxEnvironments(crxId, envIds) {
  return chromeSend('updateCrxEnvironments', crxId, envIds)
}

/**
 * 后台会话保活：无头/最小化启动 → CDP 续 Cookie → 落盘并可选云上传。
 * 超时建议 ≥ 120s（单环境会话约 90s）。
 */
export async function runSessionKeepalive(envId, options = {}) {
  return chromeSendTimeout('runSessionKeepalive', 120000, envId, options)
}

/**
 * 到家刷新：保活 + 抓取店铺名/营业状态/订单，并写入 site-snapshot。
 */
export async function runJddjFetch(envId, options = {}) {
  // 须大于 session-worker 的整单超时（拉配置 + 抓取 + 落库），否则界面先超时，最近刷新时间不会更新
  return chromeSendTimeout('runJddjFetch', 380000, envId, options)
}

export async function getSessionQueueStats() {
  return chromeSend('getSessionQueueStats')
}

/**
 * 从本机 Workers/{envId}/Default/Login Data 导出匹配主页的账号密码（Windows DPAPI）。
 * @param {string|number} envId
 * @param {{ homepage?: string, upload?: boolean }} [options]
 */
export async function exportLocalPasswords(envId, options = {}) {
  return chromeSendTimeout('exportLocalPasswords', 60000, envId, options)
}

/** 读取后端 siteSnapshot（含 jddj） */
export async function getEnvironmentSiteSnapshot(envId) {
  if (!getToken()) {
    return { siteSnapshot: {} }
  }
  const res = await fetchEnvironmentSiteSnapshot(String(envId))
  return (res && res.data) || { siteSnapshot: {} }
}

/**
 * 写入 / 合并 siteSnapshot.jddj
 * @param {string|number} envId
 * @param {object} jddj — { shopName, businessStatus, orders, fetchedAt, ok, error }
 */
export async function saveEnvironmentJddjSnapshot(envId, jddj) {
  if (!getToken()) {
    throw new Error('未登录，无法保存到家快照')
  }
  const res = await updateEnvironmentSiteSnapshot(String(envId), { jddj })
  return (res && res.data) || res
}

/** 通用 siteSnapshot 合并写入 */
export async function saveEnvironmentSiteSnapshot(envId, data) {
  if (!getToken()) {
    throw new Error('未登录，无法保存站点快照')
  }
  const res = await updateEnvironmentSiteSnapshot(String(envId), data || {})
  return (res && res.data) || res
}

export async function getGroupList() {
  if (getToken()) {
    const res = await request({
      url: '/api/groups',
      method: 'get'
    })
    return (res && res.data) || []
  }

  let list
  try {
    list = JSON.parse(localStorage.getItem('group'))
  } catch {
    //
  }

  return list || []
}
export async function addGroup(item, defaultName) {
  if (getToken()) {
    let name = String((item && item.name) || '').trim()
    if (!name) {
      const list = await getGroupList()
      const maxId = Math.max(0, ...list.map(g => Number(g.id) || 0))
      name = (defaultName || '分组') + ' ' + (maxId + 1)
    }
    const res = await request({
      url: '/api/groups',
      method: 'post',
      data: { name }
    })
    return (res && res.data) || { name }
  }

  const list = await getGroupList()
  const maxId = Math.max(0, Math.max(...list.map(it => it.id)))
  item.id = maxId + 1
  item.name = item.name || defaultName + ' ' + item.id

  list.push(item)

  localStorage.setItem('group', JSON.stringify(list))
}
export async function updateGroup(item) {
  if (getToken()) {
    await request({
      url: `/api/groups/${item.id}`,
      method: 'put',
      data: { name: item.name }
    })
    return item
  }

  const list = await getGroupList()
  const idx = list.findIndex(it => it.id === item.id)
  list[idx] = item

  localStorage.setItem('group', JSON.stringify(list))
}
export async function deleteGroup(id) {
  if (getToken()) {
    await request({
      url: `/api/groups/${id}`,
      method: 'delete'
    })
    return
  }

  const list = await getGroupList()
  const idx = list.findIndex(it => it.id === id)

  list.splice(idx, 1)

  localStorage.setItem('group', JSON.stringify(list))
}
