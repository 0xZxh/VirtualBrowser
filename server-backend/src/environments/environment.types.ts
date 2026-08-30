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
