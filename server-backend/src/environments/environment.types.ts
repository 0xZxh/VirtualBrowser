export interface EnvironmentRecord {
  envId: string
  ownerId: string
  tenantId: string
  name: string
  group: string
  /** Extra users who may access (owner always can; not required in this list). */
  memberIds: string[]
  payload: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface BrowserEnvironmentItem {
  id: number | string
  name: string
  group?: string
  ownerId?: string
  tenantId?: string
  memberIds?: string[]
  [key: string]: unknown
}

export function normalizeMemberIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.map(x => String(x ?? '').trim()).filter(Boolean))]
}

export function isEnvironmentAccessible(record: EnvironmentRecord, userId: string): boolean {
  const uid = String(userId || '')
  if (!uid) return false
  if (String(record.ownerId) === uid) return true
  return normalizeMemberIds(record.memberIds).includes(uid)
}

export function toBrowserItem(record: EnvironmentRecord): BrowserEnvironmentItem {
  const numericId = Number(record.envId)
  return {
    ...record.payload,
    id: Number.isFinite(numericId) ? numericId : record.envId,
    name: record.name,
    group: record.group,
    ownerId: record.ownerId,
    tenantId: record.tenantId,
    memberIds: normalizeMemberIds(record.memberIds),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  }
}

/**
 * 列表摘要：不含 cookie / 指纹大对象 / 订单数组，供 UI 列表页使用。
 * 旧客户端不传 view=summary 时仍走 toBrowserItem，行为不变。
 */
export function toBrowserItemSummary(record: EnvironmentRecord): BrowserEnvironmentItem {
  const full = toBrowserItem(record)
  const snap =
    full.siteSnapshot && typeof full.siteSnapshot === 'object'
      ? (full.siteSnapshot as Record<string, unknown>)
      : {}
  const jddjRaw =
    snap.jddj && typeof snap.jddj === 'object' ? (snap.jddj as Record<string, unknown>) : {}
  const subAccountsRaw = Array.isArray(jddjRaw.subAccounts) ? jddjRaw.subAccounts : []
  const subAccounts = subAccountsRaw.slice(0, 5).map(entry => {
    const a = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}
    return {
      loginName: a.loginName,
      accountName: a.accountName,
      orgCode: a.orgCode,
      accountId: a.accountId,
      phone: a.phone,
      role: a.role,
      status: a.status
    }
  })
  const homepage =
    full.homepage && typeof full.homepage === 'object'
      ? {
          mode: (full.homepage as Record<string, unknown>).mode,
          value: (full.homepage as Record<string, unknown>).value
        }
      : full.homepage

  return {
    id: full.id,
    name: full.name,
    group: full.group,
    ownerId: full.ownerId,
    tenantId: full.tenantId,
    memberIds: full.memberIds,
    createdAt: full.createdAt,
    updatedAt: full.updatedAt,
    autoJddj: !!full.autoJddj,
    jddjAutoRefresh: !!full.jddjAutoRefresh,
    disabled: full.disabled === true,
    homepage,
    crxIds: Array.isArray(full.crxIds) ? full.crxIds : [],
    proxy:
      full.proxy && typeof full.proxy === 'object'
        ? {
            mode: (full.proxy as Record<string, unknown>).mode,
            protocol: (full.proxy as Record<string, unknown>).protocol,
            host: (full.proxy as Record<string, unknown>).host,
            port: (full.proxy as Record<string, unknown>).port
          }
        : { mode: 0 },
    siteSnapshot: {
      jddj: {
        shopId: jddjRaw.shopId,
        shopName: jddjRaw.shopName,
        phone: jddjRaw.phone,
        address: jddjRaw.address,
        businessStatus: jddjRaw.businessStatus,
        firstLoginAt: jddjRaw.firstLoginAt,
        lastRefreshAt: jddjRaw.lastRefreshAt,
        sessionAlive: jddjRaw.sessionAlive,
        ok: jddjRaw.ok,
        error: jddjRaw.error,
        fetchedAt: jddjRaw.fetchedAt,
        accountName: jddjRaw.accountName,
        subAccountCount:
          jddjRaw.subAccountCount != null ? jddjRaw.subAccountCount : subAccounts.length,
        subAccounts,
        ruzhuOk: jddjRaw.ruzhuOk
      }
    }
  }
}

export function fromBrowserItem(
  item: BrowserEnvironmentItem,
  ownerId: string,
  tenantId: string,
  envId?: string
): EnvironmentRecord {
  const now = new Date().toISOString()
  const id = envId ?? String(item.id ?? '')
  const {
    id: _id,
    name,
    group,
    ownerId: _o,
    tenantId: _t,
    memberIds: _m,
    createdAt: _c,
    updatedAt: _u,
    ...payload
  } = item

  return {
    envId: id,
    ownerId,
    tenantId,
    name: String(name || id),
    group: String(group || ''),
    memberIds: normalizeMemberIds(item.memberIds),
    payload,
    createdAt: now,
    updatedAt: now
  }
}
