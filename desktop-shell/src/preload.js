const { contextBridge, ipcRenderer } = require('electron')

const TOKEN_KEY = 'Admin-Token'

function readAuthToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || ''
  } catch {
    return ''
  }
}

function invokeNative(name, params) {
  return ipcRenderer.invoke('native-call', {
    name,
    params,
    authToken: readAuthToken()
  })
}

/**
 * 桌面壳桥接（contextIsolation 下不可覆盖 window.chrome，也不可从 preload 写 page 的 window.cr）。
 * 渲染进程应优先调用 vbDesktop.invoke(name, params) → Promise。
 */
contextBridge.exposeInMainWorld('vbDesktop', {
  invoke: (name, params = []) => invokeNative(name, params),
  /**
   * 同步返回 client.json 的 cloudApiBase（无尾斜杠）。
   * 供 axios 在 file:// 下覆盖相对路径 /prod-api。
   */
  getCloudApiBase: () => {
    try {
      const v = ipcRenderer.sendSync('desktop-get-cloud-api-base')
      return v ? String(v).replace(/\/$/, '') : ''
    } catch {
      return ''
    }
  },
  /** 同步返回 client.json 的 productVersion；缺失时为 dev */
  getProductVersion: () => {
    try {
      const v = ipcRenderer.sendSync('desktop-get-product-version')
      return v ? String(v) : 'dev'
    } catch {
      return 'dev'
    }
  },
  openExternal: url => ipcRenderer.invoke('desktop-open-external', url),
  openLogFolder: () => ipcRenderer.invoke('desktop-open-log-folder'),
  downloadLogsZip: () => ipcRenderer.invoke('desktop-download-logs'),
  openDevTools: () => ipcRenderer.invoke('desktop-open-devtools'),
  /**
   * @param {(payload: { envId: string }) => void} callback
   * @returns {() => void} unsubscribe
   */
  onBrowserExited: callback => {
    if (typeof callback !== 'function') {
      return () => {}
    }
    const handler = (_event, payload) => {
      callback(payload || {})
    }
    ipcRenderer.on('browser-exited', handler)
    return () => {
      ipcRenderer.removeListener('browser-exited', handler)
    }
  },
  /**
   * 休眠/锁屏唤醒后通知渲染进程补跑挂机刷新。
   * @param {(payload: { reason?: string }) => void} callback
   * @returns {() => void}
   */
  onPowerResume: callback => {
    if (typeof callback !== 'function') {
      return () => {}
    }
    const handler = (_event, payload) => {
      callback(payload || {})
    }
    ipcRenderer.on('desktop-power-resume', handler)
    return () => {
      ipcRenderer.removeListener('desktop-power-resume', handler)
    }
  }
})
