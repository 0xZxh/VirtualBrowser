const fs = require('fs')
const path = require('path')
const profileSync = require('./profile-sync')
const { logNative, warnNative } = require('./file-logger')

function getCloudApiBase() {
  // 运行时读取：desktop-shell 可能在 require 本模块之后才写入 CLOUD_API_BASE
  return (process.env.CLOUD_API_BASE || 'http://localhost:3001').replace(/\/$/, '')
}

/** 自建 IP 地理查询默认 URL（cloudApiBase 已去尾斜杠） */
function getDefaultIpGeoApiLink() {
  return `${getCloudApiBase()}/api/ip-geo`
}

function authHeaders(token) {
  if (!token) {
    throw new Error('缺少 cloud API token')
  }
  return { Authorization: `Bearer ${token}` }
}

function getCloudMetaPath(envId) {
  return path.join(profileSync.getSnapshotsDir(envId), 'cloud-meta.json')
}

function readLocalCloudMeta(envId) {
  const file = getCloudMetaPath(envId)
  if (!fs.existsSync(file)) return null
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeLocalCloudMeta(envId, meta) {
  const dir = profileSync.getSnapshotsDir(envId)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(getCloudMetaPath(envId), JSON.stringify(meta, null, 2), 'utf8')
}

function getCrashSkipPath(envId) {
  return path.join(profileSync.getSnapshotsDir(envId), 'crash-skip-version.json')
}

/**
 * 记录曾导致 ACCESS_VIOLATION 的云端 version，避免反复 pull 同一份脏快照。
 * @returns {number|null}
 */
function readCrashSkipVersion(envId) {
  const file = getCrashSkipPath(envId)
  if (!fs.existsSync(file)) return null
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const v = Number(raw && raw.version)
    return Number.isFinite(v) ? v : null
  } catch {
    return null
  }
}

function markCrashSkipVersion(envId, version) {
  const v = Number(version)
  if (!Number.isFinite(v) || v <= 0) return null
  const dir = profileSync.getSnapshotsDir(envId)
  fs.mkdirSync(dir, { recursive: true })
  const payload = {
    envId: String(envId),
    version: v,
    markedAt: new Date().toISOString()
  }
  fs.writeFileSync(getCrashSkipPath(envId), JSON.stringify(payload, null, 2), 'utf8')
  logNative('cloud.crash-skip.mark', { envId: String(envId), version: v })
  return v
}

function clearCrashSkipVersion(envId) {
  const file = getCrashSkipPath(envId)
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file)
  } catch (_) {
    /* ignore */
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`cloud API 超时 (${timeoutMs}ms): ${url}`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

async function getSnapshotMeta(envId, token) {
  const apiPath = `/api/profiles/${encodeURIComponent(envId)}/snapshot/meta`
  const url = `${getCloudApiBase()}${apiPath}`
  const t0 = Date.now()
  const res = await fetchWithTimeout(url, { headers: authHeaders(token) })
  const elapsedMs = Date.now() - t0

  if (res.status === 404) {
    logNative('cloud.api', {
      method: 'GET',
      path: apiPath,
      status: 404,
      elapsedMs,
      envId: String(envId),
      result: 'no-snapshot'
    })
    return null
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    warnNative('cloud.api', {
      method: 'GET',
      path: apiPath,
      status: res.status,
      elapsedMs,
      envId: String(envId),
      error: text.slice(0, 200)
    })
    throw new Error(`获取云端 meta 失败 (${res.status}): ${text}`)
  }

  const json = await res.json()
  logNative('cloud.api', {
    method: 'GET',
    path: apiPath,
    status: res.status,
    elapsedMs,
    envId: String(envId)
  })
  return json.data || json
}

/**
 * 上传前版本闸门。
 * 云端已有快照但本机没有对齐过的 cloud-meta：拒绝（unaligned-local），避免另一台空会话抢先占版本。
 * 云端还没有快照：允许本机第一次发布。
 * 云端 version 高于本机：拒绝（stale-local）。
 * @returns {{ ok: true, reason: string, cloudMeta: object|null, localCloudMeta: object|null } | { ok: false, reason: string, cloudMeta: object|null, localCloudMeta: object|null }}
 */
async function shouldUploadToCloud(envId, token) {
  let cloudMeta = null
  try {
    cloudMeta = await getSnapshotMeta(envId, token)
  } catch (err) {
    warnNative('cloud.upload.version-check', {
      envId: String(envId),
      error: (err && err.message) || String(err)
    })
    // meta 查询失败时不阻断上传（避免误伤）
    return { ok: true, reason: 'meta-check-failed', cloudMeta: null, localCloudMeta: null }
  }
  const localCloudMeta = readLocalCloudMeta(envId)
  const cloudVersion =
    cloudMeta && cloudMeta.version != null ? Number(cloudMeta.version) : null
  const localVersion =
    localCloudMeta && localCloudMeta.version != null
      ? Number(localCloudMeta.version)
      : null
  if (cloudVersion != null && !Number.isFinite(localVersion)) {
    return {
      ok: false,
      reason: 'unaligned-local',
      cloudMeta,
      localCloudMeta
    }
  }
  if (
    cloudVersion != null &&
    localVersion != null &&
    cloudVersion > localVersion
  ) {
    return {
      ok: false,
      reason: 'stale-local',
      cloudMeta,
      localCloudMeta
    }
  }
  return {
    ok: true,
    reason: cloudVersion == null ? 'first-publish' : 'ok',
    cloudMeta,
    localCloudMeta
  }
}

async function uploadSnapshot(envId, zipPath, token) {
  if (!fs.existsSync(zipPath)) {
    throw new Error(`zip 不存在: ${zipPath}`)
  }

  const gate = await shouldUploadToCloud(envId, token)
  if (!gate.ok) {
    warnNative('cloud.upload skipped', {
      envId: String(envId),
      reason: gate.reason || 'stale-local',
      localVersion: gate.localCloudMeta && gate.localCloudMeta.version,
      cloudVersion: gate.cloudMeta && gate.cloudMeta.version
    })
    const unaligned = gate.reason === 'unaligned-local'
    const err = new Error(
      unaligned
        ? '本机还没有对齐过云端快照，不能上传，以免覆盖另一台电脑上的资料。'
        : `本地快照版本落后于云端（本地 v${
            gate.localCloudMeta && gate.localCloudMeta.version
          } / 云端 v${gate.cloudMeta && gate.cloudMeta.version}），请先拉取再上传`
    )
    err.code = unaligned ? 'unaligned-local' : 'stale-local'
    err.reason = gate.reason || 'stale-local'
    err.cloudMeta = gate.cloudMeta
    err.localCloudMeta = gate.localCloudMeta
    throw err
  }

  const buffer = fs.readFileSync(zipPath)
  const apiPath = `/api/profiles/${encodeURIComponent(envId)}/snapshot`
  const url = `${getCloudApiBase()}${apiPath}`
  const t0 = Date.now()
  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: {
        ...authHeaders(token),
        'Content-Type': 'application/zip',
        'Content-Length': String(buffer.length)
      },
      body: buffer
    },
    300000
  )
  const elapsedMs = Date.now() - t0

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    warnNative('cloud.api', {
      method: 'POST',
      path: apiPath,
      status: res.status,
      elapsedMs,
      envId: String(envId),
      bytes: buffer.length,
      error: text.slice(0, 200)
    })
    throw new Error(`上传快照失败 (${res.status}): ${text}`)
  }

  const json = await res.json()
  const meta = json.data || json
  writeLocalCloudMeta(envId, meta)
  logNative('cloud.api', {
    method: 'POST',
    path: apiPath,
    status: res.status,
    elapsedMs,
    envId: String(envId),
    bytes: buffer.length,
    version: meta && meta.version
  })
  return meta
}

async function downloadSnapshot(envId, workerDir, token) {
  const apiPath = `/api/profiles/${encodeURIComponent(envId)}/snapshot`
  const url = `${getCloudApiBase()}${apiPath}`
  const t0 = Date.now()
  const res = await fetchWithTimeout(url, { headers: authHeaders(token) }, 300000)
  const elapsedMs = Date.now() - t0

  if (res.status === 404) {
    logNative('cloud.api', {
      method: 'GET',
      path: apiPath,
      status: 404,
      elapsedMs,
      envId: String(envId),
      result: 'no-snapshot'
    })
    return null
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    warnNative('cloud.api', {
      method: 'GET',
      path: apiPath,
      status: res.status,
      elapsedMs,
      envId: String(envId),
      error: text.slice(0, 200)
    })
    throw new Error(`下载快照失败 (${res.status}): ${text}`)
  }

  const buffer = Buffer.from(await res.arrayBuffer())
  const version = res.headers.get('x-profile-version')
  const updatedAt = res.headers.get('x-profile-updated-at')

  // 拒绝过小快照，避免把空 zip 解压进 Workers（污染本机会话）
  const MIN_BYTES = 2048
  if (buffer.length < MIN_BYTES) {
    warnNative('cloud.api', {
      method: 'GET',
      path: apiPath,
      status: res.status,
      elapsedMs,
      envId: String(envId),
      bytes: buffer.length,
      error: 'snapshot-too-small'
    })
    const err = new Error(
      `云端 profile 快照过小（${buffer.length} bytes），已拒绝拉取以免覆盖本地`
    )
    err.code = 'CLOUD_SNAPSHOT_TOO_SMALL'
    err.bytes = buffer.length
    throw err
  }

  const tmpDir = profileSync.getSnapshotsDir(envId)
  fs.mkdirSync(tmpDir, { recursive: true })
  const tmpZip = path.join(tmpDir, `cloud-pull-${Date.now()}.zip`)
  fs.writeFileSync(tmpZip, buffer)

  const result = profileSync.unpackProfile(workerDir, tmpZip)

  const meta = {
    envId: String(envId),
    version: version ? Number(version) : undefined,
    updatedAt: updatedAt || new Date().toISOString(),
    pulledAt: new Date().toISOString(),
    zipPath: tmpZip
  }
  writeLocalCloudMeta(envId, meta)

  logNative('cloud.api', {
    method: 'GET',
    path: apiPath,
    status: res.status,
    elapsedMs,
    envId: String(envId),
    bytes: buffer.length,
    version: meta.version,
    extracted: result && result.extracted
  })
  return { ...result, cloudMeta: meta, bytes: buffer.length }
}

async function shouldPullFromCloud(envId, workerDir, token) {
  const cloudMeta = await getSnapshotMeta(envId, token)
  if (!cloudMeta) return { pull: false, reason: 'no-cloud-snapshot', cloudMeta: null }

  const localCloudMeta = readLocalCloudMeta(envId)
  const hasLocal = profileSync.hasLocalSyncData(workerDir)

  // 曾用该 version 启动导致内核 AV：不要再拉同一份盖回 Workers
  const crashSkip = readCrashSkipVersion(envId)
  if (
    crashSkip != null &&
    cloudMeta.version != null &&
    Number(cloudMeta.version) === Number(crashSkip)
  ) {
    return {
      pull: false,
      reason: 'crash-skip-version',
      cloudMeta,
      localCloudMeta,
      crashSkipVersion: crashSkip
    }
  }

  // 云端已被空包污染时不要覆盖本机
  const cloudSize = Number(cloudMeta.size)
  if (Number.isFinite(cloudSize) && cloudSize > 0 && cloudSize < 2048 && hasLocal) {
    return { pull: false, reason: 'cloud-snapshot-too-small', cloudMeta, localCloudMeta }
  }

  if (!hasLocal) {
    // 无本地数据且云端过小：也不拉，交给上层重建/提示
    if (Number.isFinite(cloudSize) && cloudSize > 0 && cloudSize < 2048) {
      return { pull: false, reason: 'cloud-snapshot-too-small', cloudMeta, localCloudMeta }
    }
    // 无本地但云端是已知崩溃版本：也不拉
    if (crashSkip != null && cloudMeta.version != null && Number(cloudMeta.version) === Number(crashSkip)) {
      return { pull: false, reason: 'crash-skip-version', cloudMeta, localCloudMeta, crashSkipVersion: crashSkip }
    }
    return { pull: true, reason: 'no-local-data', cloudMeta, localCloudMeta }
  }

  // 本地已有 profile 但尚无 cloud meta：保留本机数据，避免被云端 zip 覆盖导致「无缓存」
  if (!localCloudMeta || localCloudMeta.version == null) {
    return { pull: false, reason: 'local-without-meta', cloudMeta, localCloudMeta }
  }

  if (cloudMeta.version > localCloudMeta.version) {
    return { pull: true, reason: 'cloud-newer', cloudMeta, localCloudMeta }
  }

  return { pull: false, reason: 'up-to-date', cloudMeta, localCloudMeta }
}

module.exports = {
  getCloudApiBase,
  getDefaultIpGeoApiLink,
  getSnapshotMeta,
  uploadSnapshot,
  downloadSnapshot,
  shouldPullFromCloud,
  shouldUploadToCloud,
  readLocalCloudMeta,
  writeLocalCloudMeta,
  readCrashSkipVersion,
  markCrashSkipVersion,
  clearCrashSkipVersion
}
