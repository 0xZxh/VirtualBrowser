/**
 * 列表查询：ID、门店、名称分开匹配。
 * ID 纯数字只按环境号精确或前缀，避免 2019 命中 12019 或门店号里的一段数字。
 */

function normalizeQueryField(raw) {
  const value = String(raw || '')
    .trim()
    .toLowerCase()
  if (value === 'id' || value === 'shop' || value === 'name') return value
  return 'all'
}

function matchesEnvironmentQuery(input) {
  const q = String((input && input.q) || '')
    .trim()
    .toLowerCase()
  if (!q) return true
  const field = normalizeQueryField(input && input.field)
  const name = String((input && input.name) || '').toLowerCase()
  const shopName = String((input && input.shopName) || '').toLowerCase()
  const envId = String((input && input.envId) || '').trim()
  const shopId = String((input && input.shopId) || '')
    .trim()
    .toLowerCase()
  const digits = /^\d+$/.test(q)
  const idHit = digits ? envId === q || envId.startsWith(q) : envId.toLowerCase().includes(q)
  const nameHit = name.includes(q) || shopName.includes(q)
  const shopHit = (!!shopId && shopId.includes(q)) || shopName.includes(q)
  if (field === 'id') return idHit
  if (field === 'name') return nameHit
  if (field === 'shop') return shopHit
  return idHit || nameHit || shopHit
}

function jddjOf(item) {
  return (item && item.siteSnapshot && item.siteSnapshot.jddj) || {}
}

function compareEnvironmentItems(a, b, sortBy, sortOrder) {
  const mul = sortOrder === 'desc' ? -1 : 1
  const idNum = item => {
    const n = Number(item && item.id)
    return Number.isFinite(n) ? n : 0
  }
  if (sortBy === 'createdAt') {
    const ta = Date.parse(String((a && a.createdAt) || '')) || Number(a && a.timestamp) || 0
    const tb = Date.parse(String((b && b.createdAt) || '')) || Number(b && b.timestamp) || 0
    if (ta !== tb) return (ta - tb) * mul
  } else if (sortBy === 'name') {
    const byName = String((a && a.name) || '').localeCompare(String((b && b.name) || ''), 'zh')
    if (byName !== 0) return byName * mul
  } else if (sortBy === 'shopId') {
    const byShop = String(jddjOf(a).shopId || '').localeCompare(String(jddjOf(b).shopId || ''), undefined, {
      numeric: true
    })
    if (byShop !== 0) return byShop * mul
  }
  const ia = idNum(a)
  const ib = idNum(b)
  if (ia !== ib) return (ia - ib) * mul
  return String((a && a.id) || '').localeCompare(String((b && b.id) || ''), undefined, {
    numeric: true
  }) * mul
}

module.exports = {
  normalizeQueryField,
  matchesEnvironmentQuery,
  compareEnvironmentItems,
  jddjOf
}
