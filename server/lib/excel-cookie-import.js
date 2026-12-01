/**
 * Parse Cookie Excel import: headers 店铺名称 / 店铺cookie / 启动页
 */
const XLSX = require('xlsx')

const HEADER_SHOP_NAME = '店铺名称'
const HEADER_COOKIE = '店铺cookie'
const HEADER_HOMEPAGE = '启动页'

const REQUIRED_HEADERS = [HEADER_SHOP_NAME, HEADER_COOKIE, HEADER_HOMEPAGE]

function trimCell(v) {
  if (v == null) return ''
  return String(v).trim()
}

function normalizeHeaderKey(h) {
  return trimCell(h).replace(/\s+/g, '')
}

function buildHeaderMap(headers) {
  const map = {}
  for (const h of headers || []) {
    const key = normalizeHeaderKey(h)
    if (key === normalizeHeaderKey(HEADER_SHOP_NAME)) map.shopName = h
    else if (key === normalizeHeaderKey(HEADER_COOKIE)) map.cookie = h
    else if (key === normalizeHeaderKey(HEADER_HOMEPAGE)) map.homepage = h
  }
  return map
}

function validateHeaders(headers) {
  const map = buildHeaderMap(headers)
  const missing = REQUIRED_HEADERS.filter(
    label => !Object.values(map).some(h => normalizeHeaderKey(h) === normalizeHeaderKey(label))
  )
  if (missing.length) {
    return {
      ok: false,
      message: `表头缺少列：${missing.join('、')}（需要：${REQUIRED_HEADERS.join('、')}）`
    }
  }
  return { ok: true, map }
}

/**
 * @param {ArrayBuffer} arrayBuffer
 * @returns {{ rows: Array<{ shopName: string, cookieRaw: string, homepage: string }>, errors: string[] }}
 */
function readExcelCookieRows(arrayBuffer) {
  const errors = []
  const rows = []

  let workbook
  try {
    workbook = XLSX.read(arrayBuffer, { type: 'array' })
  } catch (err) {
    return {
      rows: [],
      errors: [`无法读取 Excel：${err && err.message ? err.message : String(err)}`]
    }
  }

  const sheetName = workbook.SheetNames && workbook.SheetNames[0]
  if (!sheetName) {
    return { rows: [], errors: ['Excel 无工作表'] }
  }

  const worksheet = workbook.Sheets[sheetName]
  const headerRow = []
  const range = XLSX.utils.decode_range(worksheet['!ref'] || 'A1')
  for (let c = range.s.c; c <= range.e.c; c++) {
    const cell = worksheet[XLSX.utils.encode_cell({ c, r: range.s.r })]
    headerRow.push(cell ? trimCell(XLSX.utils.format_cell(cell)) : '')
  }

  const headerCheck = validateHeaders(headerRow)
  if (!headerCheck.ok) {
    return { rows: [], errors: [headerCheck.message] }
  }

  const map = headerCheck.map
  const jsonRows = XLSX.utils.sheet_to_json(worksheet, { defval: '' })

  jsonRows.forEach((raw, idx) => {
    const lineNo = idx + 2
    const shopName = trimCell(raw[map.shopName])
    const cookieRaw = trimCell(raw[map.cookie])
    const homepage = trimCell(raw[map.homepage])

    if (!shopName && !cookieRaw && !homepage) return

    if (!shopName) {
      errors.push(`第 ${lineNo} 行：店铺名称为空，已跳过`)
      return
    }
    if (!cookieRaw) {
      errors.push(`第 ${lineNo} 行：店铺cookie 为空，已跳过`)
      return
    }

    rows.push({ shopName, cookieRaw, homepage })
  })

  if (!rows.length && !errors.length) {
    errors.push('Excel 无有效数据行')
  }

  return { rows, errors }
}

/** Build template workbook buffer for download */
function buildCookieExcelTemplateBuffer() {
  const ws = XLSX.utils.aoa_to_sheet([
    REQUIRED_HEADERS,
    ['示例店铺', 'user=示例值; token=示例值', 'https://store.jddj.com/']
  ])
  ws['!cols'] = [{ wch: 20 }, { wch: 48 }, { wch: 32 }]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Cookie导入')
  return XLSX.write(wb, { bookType: 'xlsx', type: 'array' })
}

const SHOP_EXPORT_HEADERS = [
  '店铺名称',
  '店铺id',
  '商家ID',
  '商家id',
  '子账号',
  '电话',
  '地址'
]

function isPlaceholderSubAccount(account) {
  if (!account || typeof account !== 'object') return true
  const org = String(
    account.orgCode != null && account.orgCode !== ''
      ? account.orgCode
      : account.accountId || ''
  ).trim()
  const name = String(account.accountName || account.loginName || '').trim()
  if (org === '1' || org === '2') return true
  if (/普通实名|京东实名/.test(name)) return true
  return !org && !name
}

function joinCells(values) {
  const out = []
  const seen = new Set()
  for (const value of values) {
    const text = String(value == null ? '' : value).trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out.join(',')
}

/**
 * 图片表头对应的一行。
 * rows / source: { name, shopName, shopId, phone, address, subAccounts }
 */
function jddjShopExportCells(source) {
  const row = source || {}
  const subs = (Array.isArray(row.subAccounts) ? row.subAccounts : []).filter(
    account => !isPlaceholderSubAccount(account)
  )
  const merchantIds = []
  const merchantNames = []
  const subAccounts = []
  let subPhone = ''
  for (const account of subs) {
    const org = String(
      account.orgCode != null && account.orgCode !== ''
        ? account.orgCode
        : account.accountId || ''
    ).trim()
    const accountName = String(account.accountName || '').trim()
    const loginName = String(account.loginName || '').trim()
    if (org) merchantIds.push(org)
    if (accountName || loginName) merchantNames.push(accountName || loginName)
    if (loginName) subAccounts.push(loginName)
    if (!subPhone) {
      subPhone = String(account.phone || account.mobile || account.tel || '').trim()
    }
  }
  return {
    shopName: String(row.shopName || row.name || '').trim(),
    shopId: row.shopId != null ? String(row.shopId).trim() : '',
    merchantId: joinCells(merchantIds),
    merchantName: joinCells(merchantNames),
    subAccount: joinCells(subAccounts) || 'N/A',
    phone: String(row.phone || '').trim() || subPhone,
    address: String(row.address || '').trim()
  }
}

/** 店铺字段表格。 */
function buildJddjShopExportBuffer(rows) {
  const aoa = [SHOP_EXPORT_HEADERS]
  for (const row of rows || []) {
    const cells = jddjShopExportCells(row)
    aoa.push([
      cells.shopName,
      cells.shopId,
      cells.merchantId,
      cells.merchantName,
      cells.subAccount,
      cells.phone,
      cells.address
    ])
  }
  const ws = XLSX.utils.aoa_to_sheet(aoa)
  ws['!cols'] = [
    { wch: 28 },
    { wch: 14 },
    { wch: 14 },
    { wch: 24 },
    { wch: 18 },
    { wch: 16 },
    { wch: 36 }
  ]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, '店铺')
  return XLSX.write(wb, { bookType: 'xlsx', type: 'array' })
}

module.exports = {
  HEADER_SHOP_NAME,
  HEADER_COOKIE,
  HEADER_HOMEPAGE,
  REQUIRED_HEADERS,
  readExcelCookieRows,
  buildCookieExcelTemplateBuffer,
  buildJddjShopExportBuffer,
  jddjShopExportCells,
  isPlaceholderSubAccount
}
