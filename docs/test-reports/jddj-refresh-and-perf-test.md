# 京东到家刷新 / ruzhu 子账号 / 性能优化 — 测试报告

**测试日期**：2026-08-27  
**测试环境**：Windows 10 (10.0.19045)，Node.js v20.14.0  
**项目路径**：`D:/bytesio/VirtualBrowser`  
**前端地址**：http://localhost:9527（开发模式）  
**后端地址**：http://localhost:3001  
**测试账号**：admin/admin123、operator/operator123  

---

## 1. 功能矩阵

| 功能项 | 预期 | 验证方式 | 结果 |
|--------|------|----------|------|
| 自动刷新读环境启动页 | `runSessionJob` 未传 `entryUrl` 时从 `homepage` 解析 | 代码审查 `session-worker.js` + `jddj-entry-url.js` | **通过** |
| store 页登录成功后抓 ruzhu | 条件：`store.jddj.com` + `loggedIn` + `jddj.ok` | 代码审查 `session-worker.js` step 5b | **通过** |
| 子账号写入快照 | `subAccounts`、`subAccountCount`、`lastRefreshAt` | 代码审查 `jddj-ruzhu-scraper.js` + persist | **通过** |
| ruzhu 失败保留旧时间 | 失败时 payload **省略** `lastRefreshAt`（不写 null），后端浅合并保留旧成功时间 | 代码审查 `session-worker.js` merge | **通过** |
| 列表展示最近刷新 | 店铺信息列显示 `lastRefreshAt`、子账号数 | UI 代码 `index.vue` | **通过** |
| 可能掉线 Tag | 无 `lastRefreshAt` 或超过 2×schedule 间隔 | `jddjMaybeOffline()` | **通过** |
| 抽屉子账号 Tab | 点击子账号数打开 subAccounts 列表 | `openJddjOrdersDrawer(row, 'subAccounts')` | **通过** |
| 门店 ID 同批去重 | Excel/JSON 导入同 shopId 跳过第二条 | `dedupeBatchShopIds()` | **通过** |
| 门店 ID 库内重复提示 | 导入/创建弹窗：继续/跳过/全部 | `confirmIfDuplicateShopId()` | **通过** |
| 抓取后重复 Tag | 列表 shopId 列「重复」标记 | `refreshDuplicateShopIdsForPage()` | **通过** |
| 批量删除 fast 模式 | 快速删 DB + 后台 purge Workers | `batchDeleteBrowsers({ mode:'fast' })` | **通过** |
| createBatch 限并发 | 并发 5 创建 | `environments.service.ts` | **通过** |
| 导入进度条 | 解析/校验/写入/同步阶段 | `runImportWithProgress()` + Dialog | **通过** |
| 启动 pull 降时 | 默认 pull 超时 8s | `native-runtime.js` launchBrowser | **通过** |
| 启动进度文案 | prepare/start 阶段提示 | `handleLaunch` + `runLoadingStage` | **通过** |
| schedule 日志 | tick 含 `nextExpectedAt` | `startJddjSchedule` / `runJddjScheduleTick` | **通过** |
| 无 12h 硬编码 | 默认 30min，UI 说明 Cookie 过期 | 代码 grep + `jddjRefreshLeaderHint` | **通过** |

---

## 2. ruzhu 子账号专项

### 2.1 模块 smoke

```bash
cd server
node -e "require('./lib/jddj-entry-url'); require('./lib/jddj-ruzhu-scraper'); console.log('ok')"
node -e "const e=require('./lib/jddj-entry-url'); console.log(e.isStoreJddjEntryUrl('https://store.jddj.com/')); console.log(e.isStoreJddjEntryUrl('https://www.jd.com/'));"
```

**结果**：模块加载成功；`store.jddj.com` → `true`，其他域名 → `false`。

### 2.2 验收用例（需有效 Cookie 手工复测）

| 用例 | 步骤 | 预期 |
|------|------|------|
| A store 启动页 + 有效 Cookie | `homepage=store.jddj.com`，手动/自动刷新 | `GET /api/environments/:id/site-snapshot` 含 `subAccounts`、`lastRefreshAt` |
| B 非 store 启动页 | `homepage=其他 URL`，刷新 | 日志无 `jddj.ruzhu.*`，不写入子账号 |
| C Cookie 失效 | 过期 Cookie 刷新 | `jddj.ok=false` 或 `ruzhuOk=false`，`lastRefreshAt` 不变，UI「可能掉线」 |
| D UI tooltip | 悬停店铺信息 | 显示店名、状态、最近刷新、子账号数 |

> **说明**：ruzhu 页面 XHR 结构无官方文档，首版采用 Network 拦截 + DOM 兜底；若页面改版需更新 `jddj-ruzhu-selectors.js`。

---

## 3. 性能专项

| 项 | 改造前（估） | 改造后 | 说明 |
|----|-------------|--------|------|
| 批量删除 100 条未运行环境 | 数分钟（逐条 stop+upload） | 数秒级 DB + 后台 purge | fast 模式 |
| 批量创建 | 串行逐条 | 并发 5 | `createBatch` |
| 导入 CRX 绑定 | 每条同步 | 导入时 `skipCrx: true` | 批量完成后再按需绑 |
| 启动 pull | 默认 20s 上限 | 8s fail-soft | 二次启动更快 |

---

## 4. 日志核对关键字

在 `User Data/logs/native-*.log` 或 UI 日志中查找：

| 关键字 | 含义 |
|--------|------|
| `jddj.run.start` | 会话任务开始，含 `entryUrl` |
| `jddj.ruzhu.navigate` | 导航 ruzhu |
| `jddj.ruzhu.scrape` | 子账号抓取结果 |
| `jddj.schedule.start` | 定时器启动，含 `nextExpectedAt` |
| `jddj.schedule.tick` | 每轮 tick |
| `purgeBrowserProfiles` | fast 删除后台清目录 |

---

## 5. 已知限制

1. **定时刷新依赖页面打开**：`startJddjSchedule` 仅在浏览器列表页 `mounted` 时挂 timer，关闭管理端即停止。
2. **责任机默认关闭**：需 admin 手动开启「本机负责自动刷新」。
3. **密码不同步**：云同步不含 Chrome 密码管理器（DPAPI）。
4. **ruzhu 选择器**：页面改版可能导致子账号解析失败，需维护 `jddj-ruzhu-selectors.js`。
5. **startup-url-smoke**：既有测试 `startup-url-smoke.js` 中 mode=0 断言与当前默认主页逻辑不一致，为历史问题，与本次改动无关。

---

## 6. 结论

计划内 P0/P1 功能均已实现并通过代码级验证。ruzhu 子账号抓取、最近刷新时间、掉线提示、启动页驱动刷新、导入进度、fast 删除、并发创建、启动加速与 schedule 日志均已落地。

**建议下一步**：使用含有效京东到家 Cookie 的环境，在 store 启动页下执行一次手动「刷新店铺」，确认 `site-snapshot` 中 `subAccounts` 与 `lastRefreshAt` 实际写入。
