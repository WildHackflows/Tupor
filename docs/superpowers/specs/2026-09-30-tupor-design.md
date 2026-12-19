# Tupor 多平台 Todo — 设计文档

日期：2026-09-30
状态：待用户审阅
产品域名：`https://tupor.wildcreator.top`
client_id：`tupor`　Android 包名：`top.wildcreator.tupor`　深链 scheme：`tupor://`

---

## 1. 定位

WildCommunity 全家桶中的一个新应用。任何持有 WildAccount 账号的用户登录后拥有**自己独立的**任务数据，用户之间不共享、不协作、不指派。登录仅用于身份与跨设备同步。

三端交付：Web（部署上线）、Windows exe（安装包 + 自建更新源）、Android apk（侧载 + 华为推送）。

## 2. 已确认决策

| # | 议题 | 决定 |
|---|---|---|
| 1 | 使用者范围 | WildCommunity 全家桶之一，按 user_id 隔离，无协作 |
| 2 | 功能范围 | 基础盘 + 提醒 + 子任务/重复/日历/搜索/回收站 + 番茄钟/统计/导入导出/快捷键（全选，分期实施） |
| 3 | 同步模型 | 本地优先 + 写队列重放 |
| 4 | 桌面/移动壳 | Electron（Windows）+ Capacitor（Android） |
| 5 | 部署 | 新增独立后端服务，进现有 WildCommunity 服务器 |
| 6 | 提醒 | 本地通知 + 服务端邮件 + Android 厂商推送 |
| 7 | 推送分期 | HMS 一期（P3）接入，前提是华为开发者账号已就绪 |
| 8 | 标识 | `tupor.wildcreator.top` / `tupor` / `top.wildcreator.tupor` / `tupor://` |
| 9 | 分发 | NSIS 安装包 + electron-updater 指向自建 `/releases`；apk 走网页下载 |
| 10 | 端专属 | 安卓小组件 + 快捷添加 + 分享接收；Win 托盘 + 全局快捷键 + 开机自启；移动端深色跟随系统 |
| 11 | 实施切法 | 纵向切片：P1 Web 上线 → P2 桌面 → P3 安卓 → P4 增值功能 |
| 12 | 验收 | TDD + 真实 SQLite 集成测试 + Playwright 端到端 |
| 13 | 版本管理 | GitHub 私有仓库，浏览器授权推送 |

**同步协议选型**：整行 Last-Write-Wins + 服务器 seq 水位线（放弃字段级 change-log 合并与第三方同步服务）。理由：单用户多设备场景下并发编辑同一任务的概率极低，LWW 实现风险最低、可完整测试；数据模型保留 `rev` 字段，将来升级字段级合并不改表结构。

## 3. 仓库结构与依赖方向

单 monorepo，npm workspaces。依赖严格单向：平台壳 → core/ui → 无平台依赖。

```
Tupor/
  apps/server      Node + Express + better-sqlite3，唯一真相源，Docker 部署
  apps/web         Vue 3 + Vite SPA，PWA 可安装
  apps/desktop     Electron 主进程 + preload，复用 apps/web 构建产物
  apps/android     Capacitor 壳 + Kotlin 原生（小组件、分享接收、HMS Push）
  packages/core    TS：数据模型、校验、同步客户端、视图计算、导入导出、StorageAdapter
  packages/ui      Vue 组件库，三端共用
  docs/superpowers/specs/
```

`packages/core` 同时被 server 与三个客户端使用：校验规则只写一遍，杜绝"本地存得进去、上传被拒"这类前后端规则漂移。

## 4. 认证链路

WildAccount 事实（已读 `workspace2/server/index.js` 核实）：无 PKCE、无 refresh token、`/api/token` 签发的 access_token 有效期 1 小时、`redirectPrefix` 用 `startsWith` 明文比对、自助注册接口限制 `^https?://` 但手工编辑 `clients.json` 不受限。

因此 Tupor 后端必须自建长效会话。

```
客户端 → 系统浏览器 → https://tupor.wildcreator.top/auth/start?relay=<uuid>
      → WildAccount /authorize?client_id=tupor&redirect_uri=https://tupor.wildcreator.top/auth/callback
      → 用户登录并同意 → 带 sso_code 回跳
      → 前端把 sso_code POST 给 apps/server /api/sso/exchange
      → server 用 code + client_secret 调 POST /api/token（secret 只在服务器环境变量）
      → 取得 user{id, username, email, role}，落/更新本地 users 表
      → server 签发 Tupor 自有会话：
           Web     ：httpOnly + SameSite=Lax cookie（前端 JS 读不到 token）
           exe/apk ：深链 tupor://auth#access_token=&refresh_token= 回传
                     refresh token 60 天滚动轮转，服务端可吊销
                     Electron 用 safeStorage(DPAPI) 加密存 %APPDATA%
                     Android 存 Keystore 支撑的 EncryptedSharedPreferences
```

角色一律以 `/api/token` 返回的 `user.role` 为准，不信任任何前端输入。

## 5. 数据模型

所有业务表共有列：`rev`（INTEGER，服务器分配的 per-user 单调递增）、`client_updated_at`（INTEGER，客户端毫秒时钟）、`updated_at`、`deleted_at`（可空，墓碑）。
主键为客户端离线生成的 UUID v7，服务器不做自增——避免离线行同步时的 ID 重映射。

| 表 | 列 |
|---|---|
| `users` | id(=WildAccount id) PK、username、email、role、timezone(IANA)、created_at、last_login_at、push_opt_in |
| `lists` | id PK、user_id、name、color、icon、sort_order、archived_at |
| `tasks` | id PK、user_id、list_id FK、parent_id(子任务，可空)、title、note、due_at、all_day、priority(none/1/2/3/4)、done_at、sort_order、repeat_rule(P4)、repeat_from(P4) |
| `tags` | id PK、user_id、name、color |
| `task_tags` | task_id、tag_id（复合主键） |
| `reminders` | id PK、user_id、task_id、remind_at、delivered_at、channel(local/email/push) |
| `devices` | id PK、user_id、platform(web/windows/android)、push_token、app_version、last_seen_at |
| `user_seq` | user_id PK、next_rev（服务器写锁行） |

索引：`tasks(user_id, rev)`、`tasks(user_id, deleted_at, due_at)`、`tasks(user_id, parent_id)`、`lists(user_id, rev)`。

时间一律 UTC epoch 毫秒；"今日"边界按 `users.timezone` 计算；设备时区变化时重算并重排今日视图。

回收站保留 30 天，之后由服务器定时任务物理清除；账号注销时连墓碑全部物理删除。

**配额**（防单人误用撑爆服务器，超限 push 返回 413 并在界面提示）：每用户 20,000 行任务、1,000 个清单、500 个标签。`GET /api/me` 返回当前用量。

**登出行为**：三端一致——登出即清空该端本地库（服务器数据不动），因为公用电脑上"本地优先"不能变成"上一人的任务还留在机器上"。断网但未登出时本地数据完整保留、照常可写。

## 6. 同步协议

**唯一写路径**：所有数据写入走 `POST /api/sync/push`，不提供 REST CRUD 端点。Web 端同样是本地优先（IndexedDB + 后台同步循环），三端跑同一份 core 代码。

```
一轮同步：
1. push：客户端提交本地 dirty 行（单次上限 500 行，超出自动分批）
   服务器逐行判定：
     行不存在 或 服务器行 client_updated_at <= 提交值  → 接受，分配新 rev
     否则（服务器版本更新）                            → 拒绝，响应 conflicts 带回服务器行
2. pull：GET /api/sync/pull?since=<客户端水位线>，返回 rev > since 的行（含墓碑），
   分页 1000，响应带 next_rev
3. 客户端应用远端行：本地非 dirty 的行直接覆盖；dirty 行保持，下轮再争
4. 落盘新水位线
5. 冲突记录写本地 sync_log（用户可在设置里查看"以服务器版本为准"的历史）
```

**时钟保护**（必须进测试用例）：若 `|client_updated_at - server_now| > 24h`，判定该客户端时钟异常，本次改用服务器 `received_at` 参与比较。防止某设备手动改时间后永久压制其他设备。

**删除与编辑冲突**：二者都视为对该行的一次更新，按 LWW 比较。恢复 = 将 `deleted_at` 置空后 push。

**失败分类与行为**

| 情况 | 客户端行为 | 界面表现 |
|---|---|---|
| 断网 | 本地照常读写，指数退避 5s→10s→30s→1m→5m 封顶 | 顶栏"离线，N 条待同步" |
| 401 | 自动用 refresh token 续期，失败才跳登录 | 静默 |
| 登录失效 | 绝不清空本地数据，仅暂停同步 | "重新登录" |
| conflicts | 按 LWW 采纳服务器版本并记 sync_log | "1 条任务以服务器版本为准" |
| 413 | 自动分批重发 | 无感 |
| 5xx | 退避重试，队列不动 | "服务器繁忙，稍后自动重试" |

dirty 行数超 5000 触发本地快照压缩。本地库带 `user_version` 迁移，服务器带 migration 脚本。

## 7. API 面

```
POST /api/sso/exchange     sso_code → Tupor 会话
POST /api/auth/refresh     滚动续期
POST /api/auth/logout      吊销当前 refresh token
GET  /api/me               当前用户、角色、数据量
POST /api/sync/push        唯一写入口
GET  /api/sync/pull        增量；since=0 返回全量首屏快照
POST /api/trash/purge      清空回收站（物理删除）
GET  /api/export           全量 JSON（P4 补 CSV / Markdown）
POST /api/import           导入（P4）
POST /api/devices          注册设备与 push token（P3）
GET  /api/health           部署探活
```

归属校验在 repository 层强制注入 `WHERE user_id = ?`，不依赖各 handler 自觉。越权访问他人 id 返回 404（不是 403，避免泄漏"该记录存在"）。

## 8. 三端形态

### 8.1 本地存储

`packages/core` 定义 `StorageAdapter`（get / put / delete / byIndex / tx / changesSince 六个方法），三个实现：

| 端 | 实现 | 原因 |
|---|---|---|
| Web | IndexedDB | 浏览器唯一选项 |
| Windows | SQLite（better-sqlite3，主进程持有，渲染进程走 IPC） | 与安卓同构，同步逻辑一份 |
| Android | SQLite 文件，置于原生可读目录 | 小组件是原生 Kotlin 进程，读不到 WebView 的 IndexedDB |

### 8.2 Electron

- `appUserModelId` 必须设置，否则 Windows 通知一条都不弹
- 深链：`setAsDefaultProtocolClient('tupor')` + `second-instance` 事件转交主窗口
- 托盘常驻、关窗口=最小化、开机自启（`setLoginItemSettings`）、全局快捷键（默认 `Ctrl+Alt+N`）弹快速添加小窗、窗口位置尺寸记忆
- `contextIsolation: true`、`nodeIntegration: false`、不加载远程 URL
- `electron-updater`，feed URL = `https://tupor.wildcreator.top/releases/latest.yml`；无代码签名证书时 SmartScreen 会警告"未知发布者"，属预期，安装与更新不受影响

### 8.3 Capacitor + Kotlin

- 深链 `intent-filter` 收 `tupor://`；华为浏览器可能弹"允许打开该应用"，属正常
- 本地通知：`POST_NOTIFICATIONS`（Android 13+ 动态申请）+ `AlarmManager.setExactAndAllowWhileIdle`（12+ 需 `SCHEDULE_EXACT_ALARM`）+ 引导用户加入电池优化白名单（不做则提醒在国产 ROM 上不可靠）
- 桌面小组件：只读查询 SQLite，渲染今日前 N 条，点击深链进任务详情
- 分享接收：`ShareActivity` 收文本 → 写本地 `outbox` 表 → WebView 启动后消费建任务。原生绝不直接调 API（保持单一写路径）

## 9. 提醒链路

三条通道，去重规则集中在 `reminders` 表与本地 `notified_keys`：

- **本地通知**：客户端按 `reminders.remind_at` 设系统闹钟，到点弹，写 `notified_keys` 保证同一 (task_id, remind_at) 只响一次。P2 桌面、P3 安卓。
- **服务端邮件**：每分钟扫描到期未发提醒，按 `users.timezone` 换算，发送成功写 `delivered_at`（重启不重发），复用 WildAccount 同款 nodemailer。P2。
- **HMS 推送**：AGC 建应用（包名 `top.wildcreator.tupor`）→ 端上取 push token → `POST /api/devices` → 服务器到点发 data message → App 收到后自己弹通知；App 处于前台时抑制本地通知，避免双响。P3。

## 10. 界面原则

白底黑字浅色为默认基调，只在移动断点提供"跟随系统深色"。文案全中文，含空态与错误态。
P1 视图：今日 / 收集箱 / 清单侧栏 / 标签 / 搜索 / 回收站 / 设置。日历与统计在 P4。

## 11. 阶段划分与验收标准

| 期 | 内容 | 验收标志 |
|---|---|---|
| P1 | server + web + 同步引擎；清单/任务/截止日/优先级/标签/今日/子任务/搜索/回收站；SSO 登录；`clients.json` 注册；Docker 上线 | 浏览器登录 `tupor.wildcreator.top` 真实管理任务，数据落 SQLite |
| P2 | Electron：NSIS 安装包 + 托盘 + 全局快捷键 + 开机自启 + 本地通知 + 邮件提醒 + electron-updater | 本机双击安装，离线改 10 条，联网后 Web 端全部一致 |
| P3 | Capacitor apk + Kotlin 小组件 + 分享接收 + HMS Push + 电池优化引导 | 华为手机装 apk，离线可用，到期真实收到通知 |
| P4 | 重复任务、日历视图、番茄钟、统计、导入导出、快捷键补全 | 各自子验收，随实施计划展开 |

下一阶段用 `writing-plans` 出的实施计划**只覆盖 P1**。P2/P3/P4 各在其开始时单独出一份计划——四期合一份计划会因为前期结论改变而大面积返工。

## 12. 测试策略

- `packages/core`：同一套同步用例在 SQLite 与 IndexedDB 两个适配器上各跑一遍，覆盖 LWW、墓碑恢复、时钟超前降级、分批、退避重试、水位线回退、离线 100 条后重连
- `apps/server`：真实 `better-sqlite3` 临时文件库，**不 mock 数据库**；SSO 用本地起的 mock 认证中心进程验证 exchange
- 越权：他人 task_id / list_id / tag_id 一律 404
- Playwright：登录 → 建任务 → 打勾 → 断网改 3 条 → 恢复网络 → 回收站恢复 → 刷新数据仍在
- 所有验证脚本按仓库规矩沉淀为带断言、可复跑、有 README 说明的常设工具，不一次性丢弃

## 13. 安全清单（对齐 INTEGRATION.md）

- [ ] `client_secret` 只存在于服务器环境变量，仓库只提交 `.env.example`
- [ ] 回调后清理地址栏 `sso_code`
- [ ] 授权码一次性，失败不重用
- [ ] 权限判断只用 `/api/token` 的 `user.role`
- [ ] 生产 HTTPS，`redirectPrefix` 用正式域名
- [ ] 所有查询强制 `user_id` 归属过滤
- [ ] 请求体大小上限 + 字段长度截断（沿用生态内 `clean()` 风格）
- [ ] `express-rate-limit` 覆盖 `/api/sso/*`、`/api/auth/*`、`/api/sync/*`
- [ ] CSP 严格；Electron 关闭 nodeIntegration
- [ ] 账号注销 = 物理删除含墓碑的全部数据

## 14. 需要用户手工完成的外部事项

这些不是代码能解决的，会在对应阶段前由我给出精确操作清单：

1. GitHub 私有仓库（本轮建）
2. `tupor.wildcreator.top` 的 DNS 解析与 nginx 反代 + 证书
3. WildAccount `server/clients.json` 增加 `tupor` 条目 + 重启认证中心
4. 华为 AGC 创建应用、开通 Push Kit、下载 `agconnect-services.json`（不入仓）
5. 服务器部署目录与 Docker compose

## 15. 风险与降级

| 风险 | 影响 | 降级方案 |
|---|---|---|
| 小组件与 WebView 跨进程读写同一 SQLite | 锁冲突、读到半写状态 | WAL 模式 + 原生侧只读连接；仍不稳则小组件改读 JS 侧写的快照表 |
| HMS 推送消息分类需在 AGC 申请 | 推送被限或延迟 | 一期保证本地通知 + 邮件可用，推送作为增强 |
| Android 国产 ROM 杀后台 | 定时提醒不准 | 精确闹钟权限 + 电池白名单引导 + 服务端邮件兜底 |
| 客户端时钟异常 | LWW 长期偏向某设备 | 24 小时偏差降级为服务器 received_at |
| 无 Windows 代码签名 | SmartScreen 警告 | 接受，文档说明"仍要运行" |
| Web 端 IndexedDB 被浏览器清理 | 本地数据丢失 | 服务器为真相源，重新登录即全量拉回 |

## 16. 明确不做（v1 范围外）

协作与共享清单、任务指派、评论、附件上传、循环提醒的多规则引擎、Web 端浏览器推送通知（Push API）、其他厂商推送通道（小米/OPPO/vivo）、应用市场上架、多语言、Android 平板专属布局。
