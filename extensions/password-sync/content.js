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
    'input[autocomplete="current-password"]',
    'input[autocomplete="new-password"]'
  ]
  const USER_SELECTORS = [
    '#loginname',
    'input#loginname',
    'input[placeholder*="账号"]',
    'input[placeholder*="用户名"]',
    'input[placeholder*="手机"]',
    'input[placeholder*="账户"]',
    'input[placeholder*="请输入"]',
    'input[placeholder*="Account"]',
    'input[placeholder*="account"]',
    'input[placeholder*="手机号"]',
    'input[name*="user"]',
    'input[name*="User"]',
    'input[name*="mobile"]',
    'input[name*="phone"]',
    'input[id*="user"]',
    'input[id*="User"]',
    'input[id*="mobile"]',
    'input[id*="phone"]',
    'input[name*="account"]',
    'input[id*="account"]',
    'input[name*="login"]',
    'input[autocomplete="username"]',
    'input[autocomplete="tel"]',
    'input[inputmode="numeric"]',
    'input[inputmode="tel"]',
    'input[type="tel"]',
    'input[type="email"]',
    'input[type="text"]'
  ]

  let lastUpsertKey = ''
  let lastUpsertAt = 0
  let autofillDone = false
  let vaultFetched = false
  let autofillInFlight = false
  let emptyVaultHinted = false
  let statusHinted = false
  let autofillObserver = null

  function looksLikeLoginPage() {
    try {
      const href = String(window.location.href || '')
      if (/login|signin|passport|auth/i.test(href)) return true
      if (firstMatch(PWD_SELECTORS)) return true
      return false
    } catch (_) {
      return false
    }
  }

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
      el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }))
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
          } else if (res && res.reason === 'not-configured') {
            showToast('密码同步未就绪（桥未连接）', true)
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
          'position:fixed;z-index:2147483647;right:16px;max-width:300px;' +
          'padding:10px 14px;border-radius:8px;font:13px/1.4 sans-serif;color:#fff;' +
          'box-shadow:0 4px 16px rgba(0,0,0,.2);opacity:0;transition:opacity .2s;'
        document.documentElement.appendChild(el)
      }
      const panel = document.getElementById('vb-ps-manual-panel')
      const panelOpen = panel && panel.style.display !== 'none'
      el.style.bottom = panelOpen ? '320px' : '56px'
      el.style.background = isError ? '#c45656' : '#3a8ee6'
      el.textContent = text
      el.style.opacity = '1'
      clearTimeout(el._hideTimer)
      el._hideTimer = setTimeout(function () {
        el.style.opacity = '0'
      }, 3600)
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
          'button[type="submit"], input[type="submit"], button, [role="button"], a.login, .login-btn, .btn-login'
        )
      if (!btn) return
      const label = String(btn.innerText || btn.value || btn.getAttribute('aria-label') || '')
      if (label && !/登录|登陆|signin|log\s*in|submit|确定/i.test(label) && btn.type !== 'submit') {
        // 非登录文案的普通按钮仍尝试捕获（到家部分按钮无文字）
      }
      setTimeout(function () {
        captureFromEvent(btn)
      }, 80)
      setTimeout(function () {
        captureFromEvent(btn)
      }, 400)
    },
    true
  )

  document.addEventListener(
    'keydown',
    function (ev) {
      if (!ev || (ev.key !== 'Enter' && ev.keyCode !== 13)) return
      setTimeout(function () {
        captureFromEvent(ev.target)
      }, 80)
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
      // 同站不同 origin（如 store vs passport）按 hostname 回退
      try {
        const host = new URL(preferOrigin).hostname
        const byHost = entries.find(function (e) {
          if (!e || !e.origin || !e.username || !e.password) return false
          try {
            return new URL(e.origin).hostname === host
          } catch (_) {
            return false
          }
        })
        if (byHost) return byHost
        const jddj = entries.find(function (e) {
          if (!e || !e.origin || !e.username || !e.password) return false
          return /jddj\.com$/i.test(String(e.origin)) || /jd\.com$/i.test(String(e.origin))
        })
        if (jddj && /jddj\.com|jd\.com/i.test(host)) return jddj
      } catch (_) {
        /* ignore */
      }
    }
    return (
      entries.find(function (e) {
        return e && e.username && e.password
      }) || null
    )
  }

  function stopAutofillWatch() {
    vaultFetched = true
    if (autofillObserver) {
      try {
        autofillObserver.disconnect()
      } catch (_) {
        /* ignore */
      }
      autofillObserver = null
    }
  }

  function tryAutofill() {
    if (autofillDone || vaultFetched || autofillInFlight) return
    const origin = pageOrigin()
    if (!origin || origin === 'null') return
    if (!looksLikeLoginPage()) return
    const existing = findCredentials(document)
    if (existing && existing.password && existing.username) {
      autofillDone = true
      stopAutofillWatch()
      return
    }
    const pwdEl = firstMatch(PWD_SELECTORS)
    if (!pwdEl) return
    if (!statusHinted) {
      statusHinted = true
      showToast('密码同步：正在尝试自动填充…')
    }
    // 同一页只问一次密码库。页面一直在改 DOM 时不能每次都打桥。
    autofillInFlight = true
    vaultFetched = true
    try {
      chrome.runtime.sendMessage({ type: 'password-sync-fetch', origin: origin }, function (res) {
        autofillInFlight = false
        stopAutofillWatch()
        if (chrome.runtime.lastError) {
          showToast('密码同步桥连接失败', true)
          return
        }
        if (!res || !res.ok) {
          if (res && res.reason === 'vault-not-configured') {
            showToast('云端密码库未启用（需配置 Master Key）', true)
          } else if (res && res.reason === 'not-configured') {
            showToast('密码同步未就绪', true)
          }
          return
        }
        const entry = pickEntry(res.entries, origin)
        if (!entry) {
          if (!emptyVaultHinted) {
            emptyVaultHinted = true
            showToast('密码库暂无此站账号，登录一次后会自动保存')
          }
          return
        }
        const cred = findCredentials(document)
        const userEl = cred && cred.userEl ? cred.userEl : firstMatch(USER_SELECTORS)
        const passEl = cred && cred.pwdEl ? cred.pwdEl : firstMatch(PWD_SELECTORS)
        const fu = setValue(userEl, entry.username)
        const fp = setValue(passEl, entry.password)
        if (fu || fp) {
          autofillDone = true
          showToast('已自动填充账号密码（请手动点登录）')
        }
      })
    } catch (_) {
      autofillInFlight = false
      stopAutofillWatch()
    }
  }

  function scheduleAutofill() {
    ;[400, 1200, 2500].forEach(function (ms) {
      setTimeout(tryAutofill, ms)
    })
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleAutofill)
  } else {
    scheduleAutofill()
  }

  try {
    let moTimer = null
    autofillObserver = new MutationObserver(function () {
      if (autofillDone || vaultFetched) {
        stopAutofillWatch()
        return
      }
      if (moTimer) return
      moTimer = setTimeout(function () {
        moTimer = null
        tryAutofill()
      }, 800)
    })
    autofillObserver.observe(document.documentElement, { childList: true, subtree: true })
  } catch (_) {
    /* ignore */
  }

  // —— 手动录入面板（仅顶层 frame，避免 iframe 重复）——
  if (window !== window.top) return

  function ensureManualUi() {
    if (document.getElementById('vb-ps-manual-root')) return
    const root = document.createElement('div')
    root.id = 'vb-ps-manual-root'
    root.style.cssText =
      'position:fixed;z-index:2147483646;right:16px;bottom:16px;font:13px/1.4 system-ui,sans-serif;'

    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.id = 'vb-ps-manual-toggle'
    toggle.textContent = '录入账号'
    toggle.style.cssText =
      'border:none;border-radius:20px;padding:8px 14px;cursor:pointer;color:#fff;' +
      'background:#3a8ee6;box-shadow:0 4px 14px rgba(0,0,0,.18);font:13px/1.2 system-ui,sans-serif;'

    const panel = document.createElement('div')
    panel.id = 'vb-ps-manual-panel'
    panel.style.cssText =
      'display:none;margin-bottom:8px;width:280px;padding:12px;border-radius:10px;' +
      'background:#fff;color:#303133;box-shadow:0 8px 28px rgba(0,0,0,.18);' +
      'border:1px solid #ebeef5;'

    panel.innerHTML =
      '<div style="font-weight:600;margin-bottom:8px;">手动录入到密码库</div>' +
      '<label style="display:block;font-size:12px;color:#909399;margin-bottom:2px;">站点 origin</label>' +
      '<input id="vb-ps-origin" type="text" style="width:100%;box-sizing:border-box;margin-bottom:8px;' +
      'padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;" />' +
      '<label style="display:block;font-size:12px;color:#909399;margin-bottom:2px;">账号</label>' +
      '<input id="vb-ps-user" type="text" autocomplete="username" style="width:100%;box-sizing:border-box;' +
      'margin-bottom:8px;padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;" />' +
      '<label style="display:block;font-size:12px;color:#909399;margin-bottom:2px;">密码</label>' +
      '<input id="vb-ps-pass" type="password" autocomplete="current-password" style="width:100%;' +
      'box-sizing:border-box;margin-bottom:10px;padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;" />' +
      '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
      '<button type="button" id="vb-ps-cancel" style="padding:6px 12px;border:1px solid #dcdfe6;' +
      'border-radius:4px;background:#fff;cursor:pointer;">取消</button>' +
      '<button type="button" id="vb-ps-save" style="padding:6px 12px;border:none;border-radius:4px;' +
      'background:#3a8ee6;color:#fff;cursor:pointer;">保存</button>' +
      '</div>'

    root.appendChild(panel)
    root.appendChild(toggle)

    function setOpen(open) {
      panel.style.display = open ? 'block' : 'none'
      toggle.style.display = open ? 'none' : 'inline-block'
      // 打开时抬高 toast，避免重叠
      const toast = document.getElementById('vb-password-sync-toast')
      if (toast) toast.style.bottom = open ? '320px' : '16px'
    }

    function fillFromVault() {
      const originInput = panel.querySelector('#vb-ps-origin')
      const userInput = panel.querySelector('#vb-ps-user')
      const passInput = panel.querySelector('#vb-ps-pass')
      const origin = String((originInput && originInput.value) || pageOrigin() || '').trim()
      if (originInput && !originInput.value) originInput.value = origin
      if (!origin) return
      try {
        chrome.runtime.sendMessage({ type: 'password-sync-fetch', origin: origin }, function (res) {
          if (chrome.runtime.lastError || !res || !res.ok) return
          const entry = pickEntry(res.entries, origin)
          if (!entry) return
          if (userInput && !userInput.value) userInput.value = String(entry.username || '')
          if (passInput && !passInput.value) passInput.value = String(entry.password || '')
        })
      } catch (_) {
        /* ignore */
      }
    }

    toggle.addEventListener('click', function (ev) {
      ev.preventDefault()
      ev.stopPropagation()
      const originInput = panel.querySelector('#vb-ps-origin')
      if (originInput) originInput.value = pageOrigin() || ''
      // 尝试带入当前页已填内容
      const cred = findCredentials(document)
      const userInput = panel.querySelector('#vb-ps-user')
      const passInput = panel.querySelector('#vb-ps-pass')
      if (cred) {
        if (userInput) userInput.value = cred.username || ''
        if (passInput) passInput.value = cred.password || ''
      }
      setOpen(true)
      fillFromVault()
    })

    panel.querySelector('#vb-ps-cancel').addEventListener('click', function (ev) {
      ev.preventDefault()
      setOpen(false)
    })

    panel.querySelector('#vb-ps-save').addEventListener('click', function (ev) {
      ev.preventDefault()
      const origin = String(panel.querySelector('#vb-ps-origin').value || '').trim()
      const username = String(panel.querySelector('#vb-ps-user').value || '').trim()
      const password = String(panel.querySelector('#vb-ps-pass').value || '')
      if (!origin || !username || !password) {
        showToast('请填写站点、账号和密码', true)
        return
      }
      // 手动保存：绕过自动捕获防抖
      lastUpsertKey = ''
      lastUpsertAt = 0
      try {
        chrome.runtime.sendMessage(
          {
            type: 'password-sync-upsert',
            payload: { origin, username, password }
          },
          function (res) {
            if (chrome.runtime.lastError) {
              showToast('保存失败：桥连接异常', true)
              return
            }
            if (res && res.ok) {
              showToast('已保存到云端密码库')
              setOpen(false)
            } else if (res && res.reason === 'vault-not-configured') {
              showToast('云端密码库未启用（需配置 Master Key）', true)
            } else if (res && res.reason === 'not-configured') {
              showToast('密码同步未就绪（桥未连接）', true)
            } else {
              showToast(
                '保存失败' + (res && res.message ? '：' + res.message : ''),
                true
              )
            }
          }
        )
      } catch (_) {
        showToast('保存失败', true)
      }
    })

    function mount() {
      if (!document.documentElement) return
      if (document.getElementById('vb-ps-manual-root')) return
      document.documentElement.appendChild(root)
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mount)
    } else {
      mount()
    }
  }

  ensureManualUi()
})()
