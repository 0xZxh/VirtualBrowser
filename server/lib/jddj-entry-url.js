/**
 * 京东到家抓取入口 URL：读取环境 homepage，与手动启动逻辑对齐。
 */
const jddjSelectors = require('./jddj-selectors')

const DEFAULT_ENTRY_URL = jddjSelectors.DEFAULT_ENTRY_URL
const STORE_HOST = 'store.jddj.com'

/**
 * @param {object} [item] browser-list 环境项
 * @returns {string} http(s) 入口 URL
 */
function resolveJddjEntryUrl(item) {
  const homepage = item && item.homepage
  const mode = homepage != null ? Number(homepage.mode) : NaN

  // mode=1：自定义主页
  if (homepage && mode === 1) {
    const raw = String(homepage.value || '').trim()
    if (raw) {
      if (/^https?:\/\//i.test(raw)) return raw
      return `https://${raw}`
    }
  }

  // mode=0 / mode=2(virtual-worker) / 缺省：回退默认 store 页
  return DEFAULT_ENTRY_URL
}

/**
 * @param {string} url
 * @returns {boolean}
 */
function isStoreJddjEntryUrl(url) {
  try {
    const u = new URL(String(url || '').trim())
    return u.hostname === STORE_HOST
  } catch {
    return false
  }
}

module.exports = {
  DEFAULT_ENTRY_URL,
  resolveJddjEntryUrl,
  isStoreJddjEntryUrl
}
