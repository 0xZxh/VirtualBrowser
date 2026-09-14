# 模块 06 — 跨机密码 Vault

> **状态：** 🟢 M1–M3 + 内置密码同步插件已落地  
> **相关：** [05-profile-cloud-sync](05-profile-cloud-sync.md)（Cookie/Storage zip；**不含** Login Data）  
> **最后更新：** 2026-09-14

## 1. 目标与边界

**负责：**

- 按环境存储「站点账号」（origin + username + password），供**跨机**填表
- **主路径：** 内置 MV3 扩展 `extensions/password-sync`（登录提交时捕获 → 本机桥 → Vault；下次打开登录页自动填表）
- 服务端：Master Key（MK）包裹 DEK，AES-GCM 加密整条 entries JSON
- 客户端兜底：表单手填；同机可从 Chromium `Login Data`（Windows DPAPI）导出后上传
- 会话无头任务：CDP Vault 填表兜底（普通窗口启动优先走插件，跳过 CDP）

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
| **Password Vault + 插件（本模块）** | 账号密码 | 无会话时填登录表单，用户手动登录 |

本地已有到家 `user` cookie（`isLocalProfileLoggedIn`）时，CDP 路径会跳过；插件仍可能在登录页尝试填表（若页面已有密码则跳过）。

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

### 4.1 内置密码同步插件（主路径）

| 项 | 说明 |
|----|------|
| 模板 | [`extensions/password-sync/`](../../extensions/password-sync/)（MV3） |
| 本机桥 | [`server/lib/password-sync-bridge.js`](../../server/lib/password-sync-bridge.js) — 仅 `127.0.0.1`，代理 GET/PATCH Vault |
| 环境扩展目录 | `Workers/{envId}/.password-sync-ext/`（启动时拷贝模板并写入 `config.json`：bridgeUrl / envId / sessionKey） |
| 启动注入 | [`native-runtime.js`](../../server/lib/native-runtime.js) 普通 `launchBrowser` 合并进 `--load-extension`（含 `--disable-extensions-except`） |
| 捕获 | content script：form submit / 登录按钮点击 → upsert |
| 填表 | 页面出现密码框时 GET entries → 填用户名密码，**不点登录** |

流程：登录提交 → 扩展 → 本机桥（sessionKey）→ 云端 Vault；换机启动 → 扩展自动填表。

### 4.2 表单（兜底）

- 可选字段 `passwordVault.username` / `passwordVault.password`
- origin 默认取 `form.homepage.value`
- `stripBrowserUiFields` 剔除 `passwordVault`，不进环境指纹
- 创建/更新成功且已登录云端 → `patchPasswordVault`
- 编辑打开 → `getPasswordVault` 回填匹配 homepage origin 的条目
- 「从本机导出」→ IPC `exportLocalPasswords`（M3，需先关环境）

### 4.3 CDP 填表（兜底）

- **普通启动且插件已加载：** 跳过 CDP Vault（`reason: password-sync-extension`）
- **会话模式 / 插件未加载：** 若本地未登录 → GET Vault → `cdpEvaluateOn` 填常见选择器（含 `#loginname` / `#nloginpwd`）
- 503 / 网络错误只打日志，不抛

### 4.4 本机导出（M3，兜底）

- 环境须已关闭；读 `Workers/{id}/Default/Login Data`（先 copy 再读）+ `Local State` DPAPI
- 解密 `v10`/`v11`；匹配 homepage；可选自动 PATCH Vault
- SQLite：优先 `server-backend/node_modules/better-sqlite3`

---

## 5. 安全说明

- 传输依赖现有 Bearer token +（生产）HTTPS
- 静态落盘为 AES-GCM 密文；MK 丢失则无法解密（需重新录入或本机导出）
- UI / native / 桥日志只记 `origin`、是否 filled、条目数量等，**不记密码**
- 本机桥仅绑定 `127.0.0.1`，请求需带启动时下发的 `sessionKey`（与 envId 绑定）
- 同租户可访问该环境的用户可读 Vault 明文（与环境权限一致）— 勿把高敏环境随意共享成员
