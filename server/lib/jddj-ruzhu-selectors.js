/**
 * 京东到家入驻/子账号页 ruzhu.jddj.com：URL / XHR / DOM 匹配。
 */

const DEFAULT_RUZHU_URL = 'https://ruzhu.jddj.com/'

const LOGIN_HINTS = [
  '请登录',
  '重新登录',
  '登录已过期',
  '账号登录',
  '扫码登录',
  '用户名登录'
]

/** XHR URL 子串 / 正则：优先 getSettleStatus（入驻状态） */
const XHR_URL_PATTERNS = [
  /getSettleStatus/i,
  /settle\.getSettle/i,
  /vender\.settle/i,
  /sff\.jddj\.com/i,
  /ruzhu/i,
  /subAccount/i,
  /sub-account/i,
  /childAccount/i,
  /child-account/i,
  /subUser/i,
  /sub-user/i,
  /accountList/i,
  /account\/list/i,
  /queryAccount/i,
  /querySub/i,
  /employee/i,
  /staff/i,
  /operator/i,
  /子账号/,
  /子账户/
]

module.exports = {
  DEFAULT_RUZHU_URL,
  LOGIN_HINTS,
  XHR_URL_PATTERNS
}
