/**
 * 为每个环境准备内置 password-sync 扩展目录（写入 bridge config）。
 */
const fs = require('fs')
const path = require('path')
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
 * @param {string} workerDir Workers/{envId}
 * @param {{ bridgeUrl: string, envId: string, sessionKey: string }} cfg
 * @returns {string | null} unpacked extension path
 */
function preparePasswordSyncExtension(workerDir, cfg) {
  if (!fs.existsSync(TEMPLATE_DIR)) {
    warnNative('password-sync.ext missing-template', { path: TEMPLATE_DIR })
    return null
  }
  const outDir = path.join(String(workerDir), '.password-sync-ext')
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
      envId: String((cfg && cfg.envId) || ''),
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
  getTemplateDir
}
