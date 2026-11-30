/** Canonical name for the default browser group in UI / catalog. */
export const DEFAULT_GROUP_NAME = '默认分组'

/** Whether the list filter refers to the default group (also matches empty group). */
export function isDefaultGroupFilter(group?: string): boolean {
  return String(group || '').trim() === DEFAULT_GROUP_NAME
}

/** Match row.group against filter.group;「默认分组」also matches '' / unset. */
export function matchesGroupFilter(
  rowGroup: string | undefined | null,
  filterGroup: string
): boolean {
  if (!filterGroup) return true
  if (isDefaultGroupFilter(filterGroup)) {
    const g = String(rowGroup || '').trim()
    return g === '' || g === DEFAULT_GROUP_NAME
  }
  return String(rowGroup || '') === filterGroup
}

/** Read jddj shopId from environment payload (if present). */
export function extractJddjShopId(payload: Record<string, unknown> | null | undefined): string {
  if (!payload || typeof payload !== 'object') return ''
  const snap = payload.siteSnapshot
  if (!snap || typeof snap !== 'object') return ''
  const jddj = (snap as Record<string, unknown>).jddj
  if (!jddj || typeof jddj !== 'object') return ''
  const id = (jddj as Record<string, unknown>).shopId
  return id != null ? String(id).trim() : ''
}

export function extractJddjShopName(payload: Record<string, unknown> | null | undefined): string {
  if (!payload || typeof payload !== 'object') return ''
  const snap = payload.siteSnapshot
  if (!snap || typeof snap !== 'object') return ''
  const jddj = (snap as Record<string, unknown>).jddj
  if (!jddj || typeof jddj !== 'object') return ''
  const name = (jddj as Record<string, unknown>).shopName
  return name != null ? String(name).trim() : ''
}

export type EnvironmentQueryField = 'all' | 'id' | 'shop' | 'name'

export function normalizeQueryField(raw?: string): EnvironmentQueryField {
  const value = String(raw || '')
    .trim()
    .toLowerCase()
  if (value === 'id' || value === 'shop' || value === 'name') return value
  return 'all'
}

/**
 * ID：纯数字按环境号精确或前缀，避免 2019 命中 12019。
 * 门店：门店 ID 或店名。名称：环境名称或店名。
 */
export function matchesEnvironmentQuery(input: {
  q?: string
  field?: string
  name?: string
  envId?: string
  shopId?: string
  shopName?: string
}): boolean {
  const q = String(input.q || '')
    .trim()
    .toLowerCase()
  if (!q) return true
  const field = normalizeQueryField(input.field)
  const name = String(input.name || '').toLowerCase()
  const shopName = String(input.shopName || '').toLowerCase()
  const envId = String(input.envId || '').trim()
  const shopId = String(input.shopId || '')
    .trim()
    .toLowerCase()
  const digits = /^\d+$/.test(q)
  const idHit = digits
    ? envId === q || envId.startsWith(q)
    : envId.toLowerCase().includes(q)
  const nameHit = name.includes(q) || shopName.includes(q)
  const shopHit = (!!shopId && shopId.includes(q)) || shopName.includes(q)
  if (field === 'id') return idHit
  if (field === 'name') return nameHit
  if (field === 'shop') return shopHit
  return idHit || nameHit || shopHit
}
