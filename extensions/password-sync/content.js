/**
 * Password Sync — content script: capture login submit + autofill.
 * Does not click login; does not log passwords.
 */
;(function () {
  const PWD_SELECTORS = [
    '#nloginpwd',
    'input#nloginpwd',
    'input[placeholder*="密码"]',
    'input[placeholder*="Password"]',
    'input[placeholder*="password"]',
    'input[type="password"]',
    'input[name*="pass"]',
    'input[name*="Pass"]',
    'input[id*="pass"]',
    'input[id*="Pass"]',
    'input[autocomplete="current-password"]'
  ]
  const USER_SELECTORS = [
    '#loginname',
    'input#loginname',
    'input[placeholder*="账号"]',
    'input[placeholder*="用户名"]',
    'input[placeholder*="手机"]',
    'input[placeholder*="账户"]',
    'input[placeholder*="Account"]',
    'input[placeholder*="account"]',
    'input[name*="user"]',
    'input[name*="User"]',
    'input[id*="user"]',
    'input[id*="User"]',
    'input[name*="account"]',
    'input[id*="account"]',
    'input[name*="login"]',
    'input[autocomplete="username"]',
    'input[type="tel"]',
    'input[type="email"]',
    'input[type="text"]'
  ]

  let lastUpsertKey = ''
  let lastUpsertAt = 0
  let autofillDone = false

  function visible(el) {
    if (!el) return false
    const st = window.getComputedStyle(el)
    if (!st || st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') {
      return false
    }
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }

  function firstMatch(selectors, root) {
    const scope = root || document
    for (let i = 0; i < selectors.length; i++) {
      let list
      try {
        list = scope.querySelectorAll(selectors[i])
      } catch (_) {
        continue
      }
      for (let j = 0; j < list.length; j++) {
        if (visible(list[j])) return list[j]
      }
    }
    return null
  }

  function setValue(el, value) {
    if (!el) return false
    try {
      el.focus()
      const proto = window.HTMLInputElement && window.HTMLInputElement.prototype
      const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value')
      if (desc && desc.set) desc.set.call(el, value)
      else el.value = value
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    } catch (_) {
      return false
    }
  }

  function pageOrigin() {
    try {
      return window.location.origin || ''
    } catch (_) {
      return ''
    }
  }

  function findCredentials(root) {
    const pwdEl = firstMatch(PWD_SELECTORS, root)
    if (!pwdEl) return null
    let userEl = firstMatch(USER_SELECTORS, root)
    if (userEl && userEl === pwdEl) {
      userEl = null
      for (let i = 0; i < USER_SELECTORS.length; i++) {
        let list
        try {
          list = (root || document).querySelectorAll(USER_SELECTORS[i])
        } catch (_) {
          continue
        }
        for (let j = 0; j < list.length; j++) {
          if (visible(list[j]) && list[j] !== pwdEl) {
            userEl = list[j]
            break
          }
        }
        if (userEl) break
      }
    }
    const username = userEl ? String(userEl.value || '').trim() : ''
    const password = String(pwdEl.value || '')
    if (!username || !password) return null
    return { username, password, userEl, pwdEl }
  }

  function sendUpsert(origin, username, password) {
    const key = origin + '\n' + username + '\n' + password
    const now = Date.now()
    if (key === lastUpsertKey && now - lastUpsertAt < 8000) return
    lastUpsertKey = key
    lastUpsertAt = now
    try {
      chrome.runtime.sendMessage(
        {
          type: 'password-sync-upsert',
          payload: { origin, username, password }
        },
        function (res) {
          if (chrome.runtime.lastError) return
          if (res && res.ok) {
            showToast('账号已同步到云端密码库')
          } else if (res && res.reason === 'vault-not-configured') {
            showToast('云端密码库未启用（需配置 Master Key）', true)
          }
        }
      )
    } catch (_) {
      /* ignore */
    }
  }

  function showToast(text, isError) {
    try {
      const id = 'vb-password-sync-toast'
      let el = document.getElementById(id)
      if (!el) {
        el = document.createElement('div')
        el.id = id
        el.style.cssText =
          'position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:280px;' +
          'padding:10px 14px;border-radius:8px;font:13px/1.4 sans-serif;color:#fff;' +
          'box-shadow:0 4px 16px rgba(0,0,0,.2);opacity:0;transition:opacity .2s;'
        document.documentElement.appendChild(el)
      }
      el.style.background = isError ? '#c45656' : '#3a8ee6'
      el.textContent = text
      el.style.opacity = '1'
      clearTimeout(el._hideTimer)
      el._hideTimer = setTimeout(function () {
        el.style.opacity = '0'
      }, 3200)
    } catch (_) {
      /* ignore */
    }
  }

  function captureFromEvent(target) {
    const origin = pageOrigin()
    if (!origin || origin === 'null') return
    const form = target && target.closest ? target.closest('form') : null
    const cred = findCredentials(form || document)
    if (!cred) return
    sendUpsert(origin, cred.username, cred.password)
  }

  document.addEventListener(
    'submit',
    function (ev) {
      captureFromEvent(ev.target)
    },
    true
  )

  document.addEventListener(
    'click',
    function (ev) {
      const t = ev.target
      if (!t) return
      const btn =
        t.closest &&
        t.closest(
          'button[type="submit"], input[type="submit"], button, [role="button"], a.login, .login-btn'
        )
      if (!btn) return
      // 延迟读取，兼容先改 value 再点登录的 SPA
      setTimeout(function () {
        captureFromEvent(btn)
      }, 50)
    },
    true
  )

  function pickEntry(entries, preferOrigin) {
    if (!Array.isArray(entries) || !entries.length) return null
    if (preferOrigin) {
      const hit = entries.find(function (e) {
        return e && e.origin === preferOrigin && e.username && e.password
      })
      if (hit) return hit
    }
    return (
      entries.find(function (e) {
        return e && e.username && e.password
      }) || null
    )
  }

  function tryAutofill() {
    if (autofillDone) return
    const origin = pageOrigin()
    if (!origin || origin === 'null') return
    const existing = findCredentials(document)
    if (existing && existing.password) {
      autofillDone = true
      return
    }
    const pwdEl = firstMatch(PWD_SELECTORS)
    if (!pwdEl) return
    try {
      chrome.runtime.sendMessage({ type: 'password-sync-fetch', origin: origin }, function (res) {
        if (chrome.runtime.lastError || !res || !res.ok) return
        const entry = pickEntry(res.entries, origin)
        if (!entry) return
        const cred = findCredentials(document)
        const userEl = cred && cred.userEl ? cred.userEl : firstMatch(USER_SELECTORS)
        const passEl = cred && cred.pwdEl ? cred.pwdEl : firstMatch(PWD_SELECTORS)
        const fu = setValue(userEl, entry.username)
        const fp = setValue(passEl, entry.password)
        if (fu || fp) {
          autofillDone = true
        }
      })
    } catch (_) {
      /* ignore */
    }
  }

  function scheduleAutofill() {
    setTimeout(tryAutofill, 600)
    setTimeout(tryAutofill, 1800)
    setTimeout(tryAutofill, 4000)
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleAutofill)
  } else {
    scheduleAutofill()
  }

  try {
    const mo = new MutationObserver(function () {
      if (!autofillDone) tryAutofill()
    })
    mo.observe(document.documentElement, { childList: true, subtree: true })
  } catch (_) {
    /* ignore */
  }
})()
