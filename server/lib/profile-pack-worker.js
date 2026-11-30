/**
 * 在独立线程里打包 profile，避免 AdmZip 堵住主线程。
 */
const { parentPort, workerData } = require('worker_threads')
const profileSync = require('./profile-sync')

try {
  const packed = profileSync.packProfile(workerData.workerDir, {
    outputPath: workerData.outputPath
  })
  parentPort.postMessage({ ok: true, path: packed.path, size: packed.size })
} catch (err) {
  parentPort.postMessage({
    ok: false,
    error: (err && err.message) || String(err)
  })
}
