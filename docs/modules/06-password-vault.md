# 模块 06 — 跨机密码 Vault

> **状态：** 🟢 M1–M3 + 内置密码同步插件（默认开；`VB_PASSWORD_SYNC_EXT=0` 可关）  
> **相关：** [05-profile-cloud-sync](05-profile-cloud-sync.md)（Cookie/Storage zip；**不含** Login Data）  
> **最后更新：** 2026-09-15

## 1. 目标与边界

**负责：**

- **主路径：** 内置 MV3 扩展 `extensions/password-sync`（登录捕获 → 本机桥 → Vault；下次登录页自动填表）
- 服务端：Master Key（MK）包裹 DEK，AES-GCM 加密整条 entries JSON
- 客户端兜底：插件内「录入账号」面板、Windows `Login Data` 导出（IPC）；插件未加载时 CDP Vault 填表
- 启动前 `purgeExtensionPollution`：清洗 Workers 内扩展残留（修复曾加载插件后 CDP ECONNREFUSED 的脏环境）
- 无扩展仍 ACCESS_VIOLATION / CDP 失败：自动备份 `Workers/{id}.corrupt-*`、重建目录并强制云端 pull 后再启一次
- 会话无头任务：CDP Vault 填表

**不负责 / 不做：**

- 不把密码写入指纹 payload / `virtual.dat` / profile zip
- 不把 `Login Data` / `Web Data` 纳入 [05](05-profile-cloud-sync.md) 白名单
- 不做浏览器密码管理器云同步（Google/Chromium 账号体系）
- 不做非 Windows 的本机 DPAPI 导出（M3 明确报错）
- 不自动点击登录按钮
- 日志**禁止**打印 password 或明文 entries

**与 Cookie 云同步的边界：**

| 通道 | 内容 | 跨机效果 |
|------|------|----------|
| Profile zip（05） | Cookies / Storage 等 | 已登录会话直接恢复 |
| 表单 Cookie | 配置注入用 | 空本地会话时 CDP 注入 |
| **Password Vault + 插件（本模块）** | 账号密码 | 无会话时填登录表，用户手动登录 |

本地已有到家 `user` cookie（`isLocalProfileLoggedIn`）时，CDP Vault 填表会跳过；插件已加载时亦跳过 CDP 避免双填。

---

## 2. Master Key 配置

环境变量：`PASSWORD_VAULT_MASTER_KEY`

- 值：32 字节的 **base64**
- 生成：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

- 写入 `server-backend/.env`（参考 `.env.example`）
- **缺失或非法** → Vault API 返回 **503**（`GET .../password-vault/status` 仍可用，返回 `{ configured: false }`）
- MK 轮换：调用 `POST .../password-vault/rotate`（用当前 MK 读出再重新包裹）；换新 MK 前需确保旧数据已 rotate 或可接受清空

存储路径：`DATA_DIR/password-vaults/{tenantId}/{envId}.json`（仅密文 + wrappedDek）。

---

## 3. API

鉴权：`AuthGuard` + `EnvironmentsService.assertCanAccess`。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/environments/password-vault/status` | `{ configured: boolean }`（无 `:envId`，避免与路由冲突） |
| GET | `/api/environments/:envId/password-vault` | `{ entries: [{ id, origin, username, password, updatedAt }] }` |
| PUT | `/api/environments/:envId/password-vault` | body `{ entries: [...] }` 整表覆盖 |
| PATCH | `/api/environments/:envId/password-vault` | body `{ origin, username, password }` 按 origin+username upsert |
| DELETE | `/api/environments/:envId/password-vault` | 清空 |
| POST | `/api/environments/:envId/password-vault/rotate` | 用当前 MK 重新加密 |

前端封装：`server/src/api/environment.js` → `getPasswordVault` / `putPasswordVault` / `patchPasswordVault` / `deletePasswordVault` / `getPasswordVaultStatus`。

---

## 4. 前端、插件与启动行为

### 4.1 内置密码同步插件（主路径，默认开启）

| 项 | 说明 |
|----|------|
| 开关 | **默认开启**；设 **`VB_PASSWORD_SYNC_EXT=0`** 关闭 |
| 模板 | [`extensions/password-sync/`](../../extensions/password-sync/)（MV3） |
| 本机桥 | [`server/lib/password-sync-bridge.js`](../../server/lib/password-sync-bridge.js) — 仅 `127.0.0.1` |
| 环境扩展目录 | `%LOCALAPPDATA%/VirtualBrowser/Extensions/builtin/password-sync/{envId}/`（**不在** Workers 内） |
| 启动清洗 | `purgeExtensionPollution`：删 `Default/Extensions*` 等目录，清 Preferences/`Secure Preferences` 顶层 `extensions` |
| 启动注入 | 仅 `--load-extension=`（**不用** `--disable-extensions-except`）；崩/CDP 失败则再 purge + **无扩展重试**，回退 CDP Vault |
| 恢复后补加载 | 裸启 / 去 Cookie / 空目录成功后，再尝试 **仅 password-sync** 加载一次；失败则保留裸启（日志 `launch.ext.upgrade-*`） |
| content scripts | `all_frames: true`（登录 iframe）；顶层提供「录入账号」面板 |
| 捕获 / 填表 | content script：submit 上报；登录页自动填表，**不点登录**；右下角「录入账号」可手动写入 Vault |
| 壳编辑页 | **不再**提供「站点账号」手填（改由插件录入） |

### 4.2 录入与启动提示

- **主录入：** 指纹窗口插件「录入账号」面板 → 桥 `POST /vault/upsert`
- **自动捕获：** 登录提交 / 点击登录按钮时上报
- 壳侧启动成功 toast：插件已加载 / 已降级
- `stripBrowserUiFields` 仍剔除遗留 `passwordVault` 字段，不进环境指纹

### 4.3 CDP 填表（兜底）

- **插件已加载：** 跳过 CDP（`reason: password-sync-extension`）
- **插件未加载 / 降级无扩展 / 会话模式：** 若本地未登录 → GET Vault → `cdpEvaluateOn`
- 503 / 网络错误只打日志，不抛

### 4.4 本机导出（M3，可选 IPC）

- 环境须已关闭；读 `Workers/{id}/Default/Login Data`（先 copy 再读）+ `Local State` DPAPI
- 解密 `v10`/`v11`；匹配 homepage；可选自动 PATCH Vault
- SQLite：优先 `server-backend/node_modules/better-sqlite3`（壳编辑页已不再暴露入口）

### 4.5 验收（实机）

1. 健康 Workers：启动日志 `passwordSyncExt: true` 且 `launchBrowser.done` 中 `passwordSyncExtLoaded: true`
2. 页面右下角「录入账号」保存 → toast 成功；或登录提交自动上报
3. 再开环境 → 自动填账号密码（仍需手动点登录）
4. 故意脏环境：仍可裸启；`upgrade-failed` 后不整次失败

---

## 5. 安全说明

- 传输依赖现有 Bearer token +（生产）HTTPS
- 静态落盘为 AES-GCM 密文；MK 丢失则无法解密（需重新录入或本机导出）
- UI / native / 桥日志只记 `origin`、是否 filled、条目数量等，**不记密码**
- 本机桥仅绑定 `127.0.0.1`，请求需带启动时下发的 `sessionKey`（与 envId 绑定）
- 扩展目录禁止落在 `Workers/`（`password-sync-extension` 硬拒绝）
- 同租户可访问该环境的用户可读 Vault 明文（与环境权限一致）— 勿把高敏环境随意共享成员
