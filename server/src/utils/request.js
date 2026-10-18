import axios from 'axios'
import { MessageBox, Message } from 'element-ui'
import store from '@/store'
import { getToken } from '@/utils/auth'

/**
 * 打包脚本会把 VUE_APP_BASE_API 写成完整 cloudApiBase；
 * 本地 `npm run build` 默认是相对路径 /prod-api，Electron file:// 下会 Network Error。
 * 桌面壳通过 vbDesktop.getCloudApiBase() 运行时覆盖。
 */
function resolveBaseApi() {
  const baked = String(process.env.VUE_APP_BASE_API || '').trim()
  if (/^https?:\/\//i.test(baked)) {
    return baked.replace(/\/$/, '')
  }
  try {
    if (
      typeof window !== 'undefined' &&
      window.vbDesktop &&
      typeof window.vbDesktop.getCloudApiBase === 'function'
    ) {
      const fromShell = String(window.vbDesktop.getCloudApiBase() || '').trim()
      if (/^https?:\/\//i.test(fromShell)) {
        return fromShell.replace(/\/$/, '')
      }
    }
  } catch (_) {
    /* ignore */
  }
  return baked
}

const service = axios.create({
  baseURL: resolveBaseApi(),
  timeout: 10000
})

// 若首屏时 preload 尚未就绪，下一次请求前再解析一次
service.interceptors.request.use(
  config => {
    const resolved = resolveBaseApi()
    if (resolved && config.baseURL !== resolved) {
      config.baseURL = resolved
      service.defaults.baseURL = resolved
    }
    const token = getToken()
    if (token) {
      config.headers['Authorization'] = `Bearer ${token}`
    }
    return config
  },
  error => {
    console.log(error)
    return Promise.reject(error)
  }
)

function isSuccessCode(code) {
  return code === 0 || code === 20000
}

service.interceptors.response.use(
  response => {
    const res = response.data

    if (!isSuccessCode(res.code)) {
      Message({
        message: res.message || '请求失败',
        type: 'error',
        duration: 5 * 1000
      })

      if (res.code === 401 || res.code === 50008 || res.code === 50012 || res.code === 50014) {
        MessageBox.confirm('登录状态已失效，请重新登录', '提示', {
          confirmButtonText: '重新登录',
          cancelButtonText: '取消',
          type: 'warning'
        }).then(() => {
          store.dispatch('user/resetToken').then(() => {
            location.reload()
          })
        })
      }
      return Promise.reject(new Error(res.message || '请求失败'))
    }
    return res
  },
  error => {
    const res = error.response && error.response.data
    const message = (res && res.message) || error.message || '网络错误'
    Message({
      message,
      type: 'error',
      duration: 5 * 1000
    })
    return Promise.reject(error)
  }
)

export default service
