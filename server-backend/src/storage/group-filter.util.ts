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

export type EnvironmentQueryField = 'all' | 'id' | 'shop' | 'name' | 'phone' | 'shopid' | 'sub'

export function normalizeQueryField(raw?: string): EnvironmentQueryField {
  const value = String(raw || '')
    .trim()
    .toLowerCase()
  if (
    value === 'id' ||
    value === 'shop' ||
    value === 'name' ||
    value === 'phone' ||
    value === 'shopid' ||
    value === 'sub'
  ) {
    return value
  }
  return 'all'
}

function compactPhone(value: unknown): string {
  return String(value == null ? '' : value)
    .replace(/[\s-]/g, '')
    .toLowerCase()
}

function jddjPayload(payload: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return {}
  const snap = payload.siteSnapshot
  if (!snap || typeof snap !== 'object') return {}
  const jddj = (snap as Record<string, unknown>).jddj
  if (!jddj || typeof jddj !== 'object') return {}
  return jddj as Record<string, unknown>
}

/** 店铺电话和子账号电话，供手机号检索。 */
export function extractJddjPhones(payload: Record<string, unknown> | null | undefined): string[] {
  const jddj = jddjPayload(payload)
  const phones: string[] = []
  if (jddj.phone != null && String(jddj.phone).trim()) phones.push(String(jddj.phone))
  const subs = Array.isArray(jddj.subAccounts) ? jddj.subAccounts : []
  for (const entry of subs) {
    if (!entry || typeof entry !== 'object') continue
    const phone = (entry as Record<string, unknown>).phone
    if (phone != null && String(phone).trim()) phones.push(String(phone))
  }
  return phones
}

/** 子账号登录名和账号名。 */
export function extractJddjSubAccounts(payload: Record<string, unknown> | null | undefined): string[] {
  const jddj = jddjPayload(payload)
  const labels: string[] = []
  const subs = Array.isArray(jddj.subAccounts) ? jddj.subAccounts : []
  for (const entry of subs) {
    if (!entry || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    if (row.loginName != null && String(row.loginName).trim()) labels.push(String(row.loginName))
    if (row.accountName != null && String(row.accountName).trim()) labels.push(String(row.accountName))
  }
  return labels
}

/**
 * ID：纯数字按环境号精确或前缀，避免 2019 命中 12019。
 * 门店：门店 ID 或店名。名称：环境名称或店名。
 * 手机号：店铺电话或子账号电话。店铺 id：只匹配 shopId。子账号：loginName 或 accountName。
 */
export function matchesEnvironmentQuery(input: {
  q?: string
  field?: string
  name?: string
  envId?: string
  shopId?: string
  shopName?: string
  phones?: string[]
  subAccounts?: string[]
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
  const qPhone = compactPhone(q)
  const phones = Array.isArray(input.phones) ? input.phones : []
  const subAccounts = Array.isArray(input.subAccounts) ? input.subAccounts : []
  const digits = /^\d+$/.test(q)
  const idHit = digits ? envId === q || envId.startsWith(q) : envId.toLowerCase().includes(q)
  const nameHit = name.includes(q) || shopName.includes(q)
  const shopIdHit = !!shopId && shopId.includes(q)
  const shopHit = shopIdHit || shopName.includes(q)
  const phoneHit =
    !!qPhone &&
    phones.some(phone => {
      const text = compactPhone(phone)
      return !!text && text.includes(qPhone)
    })
  const subHit = subAccounts.some(label =>
    String(label == null ? '' : label)
      .trim()
      .toLowerCase()
      .includes(q)
  )
  if (field === 'id') return idHit
  if (field === 'name') return nameHit
  if (field === 'shop') return shopHit
  if (field === 'phone') return phoneHit
  if (field === 'shopid') return shopIdHit
  if (field === 'sub') return subHit
  return idHit || nameHit || shopHit || phoneHit || subHit
}
