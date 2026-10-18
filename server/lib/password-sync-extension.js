/**
 * 为每个环境准备内置 password-sync 扩展目录（写入 bridge config）。
 * 必须放在 Workers/{envId}（user-data-dir）之外，否则指纹内核易 ACCESS_VIOLATION。
 */
const fs = require('fs')
const path = require('path')
const { getExtensionsRoot } = require('../../config/vb-paths')
const { logNative, warnNative } = require('./file-logger')

const repoRoot = path.join(__dirname, '../..')
const TEMPLATE_DIR = path.join(repoRoot, 'extensions', 'password-sync')

const COPY_FILES = ['manifest.json', 'background.js', 'content.js']

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function copyFile(src, dest) {
  fs.copyFileSync(src, dest)
}

/**
 * @param {string|number} envId
 * @returns {string}
 */
function getPasswordSyncExtDir(envId) {
  return path.join(getExtensionsRoot(), 'builtin', 'password-sync', String(envId))
}

/**
 * 清理误放在 Workers 内的旧扩展目录（曾导致启动崩溃）。
 * @param {string} workerDir
 */
function cleanupLegacyWorkerExtDir(workerDir) {
  const legacy = path.join(String(workerDir), '.password-sync-ext')
  try {
    if (fs.existsSync(legacy)) {
      fs.rmSync(legacy, { recursive: true, force: true })
      logNative('password-sync.ext.legacy-removed', { path: legacy })
    }
  } catch (err) {
    warnNative('password-sync.ext.legacy-remove-failed', {
      path: legacy,
      error: err && err.message ? err.message : String(err)
    })
  }
}

/**
 * @param {string|number} envId
 * @param {{ bridgeUrl: string, envId: string, sessionKey: string }} cfg
 * @param {{ workerDir?: string }} [opts]
 * @returns {string | null} unpacked extension path（在 Extensions/ 下，非 Workers）
 */
function preparePasswordSyncExtension(envId, cfg, opts = {}) {
  if (!fs.existsSync(TEMPLATE_DIR)) {
    warnNative('password-sync.ext missing-template', { path: TEMPLATE_DIR })
    return null
  }
  if (opts.workerDir) {
    cleanupLegacyWorkerExtDir(opts.workerDir)
  }
  const id = String((cfg && cfg.envId) || envId)
  const outDir = getPasswordSyncExtDir(id)
  // 硬拒绝：扩展绝不能落在 Workers（user-data-dir）内
  const workersNeedle = `${path.sep}Workers${path.sep}`
  if (outDir.includes(workersNeedle) || /[\\/]Workers[\\/]/i.test(outDir)) {
    warnNative('password-sync.ext.reject-workers-path', { outDir })
    return null
  }
  try {
    ensureDir(outDir)
    for (const name of COPY_FILES) {
      const src = path.join(TEMPLATE_DIR, name)
      if (!fs.existsSync(src)) {
        warnNative('password-sync.ext missing-file', { file: name })
        return null
      }
      copyFile(src, path.join(outDir, name))
    }
    const config = {
      bridgeUrl: String((cfg && cfg.bridgeUrl) || ''),
      envId: id,
      sessionKey: String((cfg && cfg.sessionKey) || ''),
      enabled: !!(cfg && cfg.bridgeUrl && cfg.envId && cfg.sessionKey)
    }
    fs.writeFileSync(path.join(outDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
    logNative('password-sync.ext.prepared', {
      envId: config.envId,
      enabled: config.enabled,
      outDir
    })
    return outDir
  } catch (err) {
    warnNative('password-sync.ext.prepare-failed', {
      error: err && err.message ? err.message : String(err)
    })
    return null
  }
}

function getTemplateDir() {
  return TEMPLATE_DIR
}

module.exports = {
  preparePasswordSyncExtension,
  getPasswordSyncExtDir,
  cleanupLegacyWorkerExtDir,
  getTemplateDir
}
