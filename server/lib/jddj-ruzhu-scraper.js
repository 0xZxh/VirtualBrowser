/**
 * 京东到家 ruzhu.jddj.com 子账号抓取：优先 getSettleStatus XHR，DOM 兜底。
 */
const cdpNavigate = require('./cdp-navigate')
const selectors = require('./jddj-ruzhu-selectors')
const { logNative, warnNative } = require('./file-logger')

function emptyResult(partial = {}) {
  return {
    subAccounts: [],
    subAccountCount: 0,
    ruzhuOk: false,
    ruzhuError: null,
    ...partial
  }
}

function pickString(...candidates) {
  for (const c of candidates) {
    if (c == null) continue
    const s = String(c).trim()
    if (s) return s
  }
  return null
}

function asArray(v) {
  if (Array.isArray(v)) return v
  if (v && typeof v === 'object') {
    for (const key of [
      'list',
      'data',
      'rows',
      'records',
      'result',
      'subAccounts',
      'subAccountList',
      'accountList',
      'accounts',
      'childAccounts',
      'items'
    ]) {
      if (Array.isArray(v[key])) return v[key]
      if (v[key] && typeof v[key] === 'object' && Array.isArray(v[key].list)) {
        return v[key].list
      }
    }
  }
  return []
}

/**
 * getSettleStatus → 单条入驻账号
 * loginName=子账号, orgCode=商家ID, phone=手机号
 */
function mapSettleStatusResult(result) {
  if (!result || typeof result !== 'object') return null
  const loginName = pickString(result.loginName, result.login_name)
  const orgCode = pickString(result.orgCode, result.org_code, result.venderId)
  const phone = pickString(result.phone, result.mobile, result.tel)
  if (!loginName && !orgCode) return null
  return {
    loginName: loginName || '',
    orgCode: orgCode || '',
    phone: phone || '',
    accountName: loginName || '',
    accountId: orgCode || '',
    role: '',
    status:
      pickString(result.finalStatusDesc, result.statusName, result.status, result.msgTitle) || ''
  }
}

function extractSettleStatusFromJson(data, urlHint) {
  if (!data || typeof data !== 'object') return null
  const url = String(urlHint || '')
  const looksSettle =
    /getSettleStatus/i.test(url) ||
    data.result != null ||
    data.success === true ||
    data.code === '0' ||
    data.code === 0

  if (!looksSettle && !data.result) return null

  const ok =
    data.success === true ||
    data.code === '0' ||
    data.code === 0 ||
    (data.result && typeof data.result === 'object')

  if (!ok && !data.result) return null

  const result = data.result && typeof data.result === 'object' ? data.result : null
  if (!result) return null
  return mapSettleStatusResult(result)
}

function mapSubAccountRow(raw) {
  if (!raw || typeof raw !== 'object') return null

  // 已是 settle 形态
  if (raw.loginName != null || raw.orgCode != null || raw.phone != null) {
    const loginName = pickString(raw.loginName, raw.accountName)
    const orgCode = pickString(raw.orgCode, raw.accountId)
    const phone = pickString(raw.phone)
    if (!loginName && !orgCode) return null
    return {
      loginName: loginName || '',
      orgCode: orgCode || '',
      phone: phone || '',
      accountName: loginName || '',
      accountId: orgCode || '',
      role: pickString(raw.role) || '',
      status: pickString(raw.status) || ''
    }
  }

  const accountId = pickString(
    raw.accountId,
    raw.account_id,
    raw.subAccountId,
    raw.orgCode,
    raw.userId,
    raw.pin,
    raw.loginName,
    raw.id
  )
  const accountName = pickString(
    raw.accountName,
    raw.loginName,
    raw.subAccountName,
    raw.userName,
    raw.name,
    raw.nickName
  )
  if (!accountId && !accountName) return null
  return {
    loginName: accountName || '',
    orgCode: accountId || '',
    phone: pickString(raw.phone, raw.mobile) || '',
    accountId: accountId ? String(accountId) : '',
    accountName: accountName ? String(accountName) : '',
    role: pickString(raw.role, raw.roleName) || '',
    status: pickString(raw.status, raw.statusName, raw.finalStatusDesc) || ''
  }
}

function extractSubAccountsFromJson(data, urlHint) {
  const settle = extractSettleStatusFromJson(data, urlHint)
  if (settle) return [settle]

  const found = []
  const seen = new Set()

  const pushRow = raw => {
    const row = mapSubAccountRow(raw)
    if (!row) return
    const key = `${row.orgCode || row.accountId}|${row.loginName || row.accountName}`
    if (seen.has(key)) return
    seen.add(key)
    found.push(row)
  }

  const dig = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 8) return
    if (Array.isArray(obj)) {
      for (const item of obj) {
        if (item && typeof item === 'object') {
          const mapped = mapSubAccountRow(item)
          if (mapped && (mapped.loginName || mapped.orgCode || mapped.accountId)) {
            pushRow(item)
          } else {
            dig(item, depth + 1)
          }
        }
      }
      return
    }
    const rows = asArray(obj)
    if (rows.length) {
      for (const row of rows) pushRow(row)
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object') dig(v, depth + 1)
    }
  }

  dig(data)
  return found.slice(0, 200)
}

function tryParseJson(text) {
  const s = String(text || '').trim()
  if (!s) return null
  try {
    return JSON.parse(s)
  } catch {
    const m = s.match(/^[^{[]*(\{[\s\S]*\}|\[[\s\S]*\])[^}\]]*$/)
    if (m) {
      try {
        return JSON.parse(m[1])
      } catch {
        return null
      }
    }
    return null
  }
}

function buildDomEvalScript() {
  const loginHints = JSON.stringify(selectors.LOGIN_HINTS)
  return `(function(){
    var text = (document.body && document.body.innerText) || '';
    var looksLogin = ${loginHints}.some(function(h){ return text.indexOf(h) >= 0; });
    var accounts = [];
    var rows = document.querySelectorAll('table tbody tr, .account-list li, [class*="account"] tr, [class*="sub-account"]');
    for (var i = 0; i < rows.length && accounts.length < 100; i++) {
      var row = rows[i];
      var cells = row.querySelectorAll('td, span, div');
      var parts = [];
      for (var j = 0; j < cells.length; j++) {
        var t = (cells[j].textContent || '').trim();
        if (t) parts.push(t);
      }
      if (parts.length >= 2) {
        accounts.push({
          loginName: parts[1] || parts[0] || '',
          orgCode: parts[0] || '',
          phone: parts[2] || '',
          accountId: parts[0] || '',
          accountName: parts[1] || '',
          status: parts[3] || ''
        });
      }
    }
    return {
      looksLogin: looksLogin,
      href: location.href || '',
      pageTitle: document.title || '',
      subAccounts: accounts
    };
  })()`
}

function bodyHasSubAccounts(body, url) {
  const href = String(url || '')
  const text = String(body || '')
  if (text.length < 20) return false
  if (!/getSettleStatus|accountList|subAccount|sub-account|loginName|子账号/i.test(href + text)) {
    return false
  }
  try {
    const rows = extractSubAccountsFromJson(JSON.parse(text), href)
    return Array.isArray(rows) && rows.length > 0
  } catch (_) {
    return false
  }
}

/**
 * @param {number} port CDP debugging port
 * @param {{ entryUrl?: string, collectMs?: number, navigateOnce?: boolean, skipNavigate?: boolean, targetId?: string, logContext?: { runId?: string, envId?: string } }} [options]
 */
async function scrapeJddjRuzhu(port, options = {}) {
  const entryUrl = String(options.entryUrl || selectors.DEFAULT_RUZHU_URL).trim()
  const collectMs = options.collectMs != null ? Number(options.collectMs) : 12000
  const logCtx = options.logContext && typeof options.logContext === 'object' ? options.logContext : {}
  const targetId = options.targetId || null
  const navigateOnce = !!options.navigateOnce
  const skipNavigate = !!options.skipNavigate
  const fetchedAt = new Date().toISOString()
  let subAccounts = []

  try {
    await cdpNavigate.waitForCdpReady(port, 15000)
    if (!skipNavigate && !navigateOnce) {
      const navAt = Date.now()
      await cdpNavigate.navigateToUrl(port, entryUrl, 20000, { targetId })
      await new Promise(r => setTimeout(r, 1500))
      logNative('jddj.ruzhu.navigate', {
        runId: logCtx.runId || null,
        envId: logCtx.envId || null,
        url: entryUrl,
        elapsedMs: Date.now() - navAt
      })
    }

    let net = { bodies: [], urls: [] }
    let parsedBodies = 0
    try {
      net = await cdpNavigate.collectNetworkResponses(port, {
        urlPatterns: selectors.XHR_URL_PATTERNS,
        navigateUrl: skipNavigate ? undefined : entryUrl,
        collectMs,
        preferUrlRe: /sff\.jddj\.com|ruzhu\.jddj\.com|jddj\.com/i,
        maxBodies: 40,
        targetId,
        stopWhen: (body, meta) => bodyHasSubAccounts(body, meta && meta.url)
      })
      logNative('jddj.ruzhu.network', {
        runId: logCtx.runId || null,
        envId: logCtx.envId || null,
        urlCount: Array.isArray(net.urls) ? net.urls.length : 0,
        bodyCount: Array.isArray(net.bodies) ? net.bodies.length : 0,
        pageUrl: net.pageUrl || null
      })
    } catch (err) {
      warnNative('jddj.ruzhu.network', {
        runId: logCtx.runId || null,
        envId: logCtx.envId || null,
        error: err.message
      })
    }

    const seen = new Set()
    for (const item of net.bodies || []) {
      const json = tryParseJson(item.body)
      if (!json) continue
      parsedBodies += 1
      const urlHint = (item && (item.url || item.requestUrl)) || ''
      for (const row of extractSubAccountsFromJson(json, urlHint)) {
        const key = `${row.orgCode || row.accountId}|${row.loginName || row.accountName}`
        if (seen.has(key)) continue
        seen.add(key)
        subAccounts.push(row)
      }
    }

    let dom = null
    try {
      dom = await cdpNavigate.cdpEvaluateOn(port, buildDomEvalScript(), {
        preferUrlRe: /ruzhu\.jddj\.com|jddj\.com/i,
        timeoutMs: 15000,
        targetId
      })
      logNative('jddj.ruzhu.dom', {
        runId: logCtx.runId || null,
        envId: logCtx.envId || null,
        href: (dom && dom.href) || null,
        looksLogin: !!(dom && dom.looksLogin),
        domAccountCount: dom && Array.isArray(dom.subAccounts) ? dom.subAccounts.length : 0
      })
    } catch (err) {
      warnNative('jddj.ruzhu.dom', {
        runId: logCtx.runId || null,
        envId: logCtx.envId || null,
        error: err.message
      })
    }

    if (dom && dom.looksLogin && !subAccounts.length) {
      const fail = emptyResult({
        ruzhuOk: false,
        ruzhuError: 'ruzhu 登录失效或未登录',
        ruzhuFetchedAt: fetchedAt
      })
      warnNative('jddj.ruzhu.scrape', {
        runId: logCtx.runId || null,
        envId: logCtx.envId || null,
        ok: false,
        looksLogin: true,
        parsedBodies
      })
      return fail
    }

    if (dom && Array.isArray(dom.subAccounts) && dom.subAccounts.length) {
      for (const row of dom.subAccounts) {
        const mapped = mapSubAccountRow(row)
        if (!mapped) continue
        const key = `${mapped.orgCode || mapped.accountId}|${mapped.loginName || mapped.accountName}`
        if (seen.has(key)) continue
        seen.add(key)
        subAccounts.push(mapped)
      }
    }

    if (subAccounts.length > 0) {
      const okResult = {
        subAccounts,
        subAccountCount: subAccounts.length,
        lastRefreshAt: fetchedAt,
        ruzhuOk: true,
        ruzhuError: null,
        ruzhuFetchedAt: fetchedAt
      }
      logNative('jddj.ruzhu.scrape', {
        runId: logCtx.runId || null,
        envId: logCtx.envId || null,
        ok: true,
        subAccountCount: subAccounts.length,
        loginName: (subAccounts[0] && subAccounts[0].loginName) || null,
        orgCode: (subAccounts[0] && subAccounts[0].orgCode) || null,
        parsedBodies
      })
      return okResult
    }

    const noSignal = emptyResult({
      ruzhuOk: false,
      ruzhuError: '未能解析子账号（可能未登录或 getSettleStatus 未返回）',
      ruzhuFetchedAt: fetchedAt
    })
    warnNative('jddj.ruzhu.scrape', {
      runId: logCtx.runId || null,
      envId: logCtx.envId || null,
      ok: false,
      parsedBodies,
      looksLogin: !!(dom && dom.looksLogin)
    })
    return noSignal
  } catch (err) {
    const fail = emptyResult({
      ruzhuOk: false,
      ruzhuError: (err && err.message) || String(err),
      ruzhuFetchedAt: fetchedAt
    })
    warnNative('jddj.ruzhu.scrape', {
      runId: logCtx.runId || null,
      envId: logCtx.envId || null,
      ok: false,
      error: fail.ruzhuError
    })
    return fail
  }
}

module.exports = {
  scrapeJddjRuzhu,
  emptyResult,
  extractSubAccountsFromJson,
  extractSettleStatusFromJson,
  mapSettleStatusResult,
  mapSubAccountRow
}
