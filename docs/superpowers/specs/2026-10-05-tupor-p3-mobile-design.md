# Tupor P3 手机端 — 切片设计文档

日期：2026-10-05　分支：`feat/tupor-p1`（HEAD `9439aa7`）
上游：`2026-09-30-tupor-design.md`（§8.3 Capacitor、§9 提醒链路、§11 P3 那一行）与 `2026-10-03-tupor-p4-slice-design.md`
用户 2026-10-05 的两句原话：**"完成手机端软件"**、**"特别地，推送不要先接入手机厂商 kit"**

---

## 1. 本期做与不做

| 项 | 决定 | 相对上游 spec 的变化 |
| --- | --- | --- |
| Capacitor Android 壳（debug apk 侧载） | **做** | §11 P3 原样 |
| Kotlin 桌面小组件（今日前 N 条，点击进任务） | **做** | §11 P3 原样 |
| 分享接收（系统"分享到此应用"→ 建任务） | **做** | §11 P3 原样 |
| 精确闹钟 + 通知权限 + 电池优化白名单引导 | **做** | §11 P3 原样 |
| **HMS / AGC / `agconnect-services.json`** | **不做**，本期不碰任何厂商 Kit | **订正 §2 决策 7 与 §11 P3**：推送改走"无厂商通道"（§7） |
| FCM / 小米 / OPPO / vivo 通道 | **不做** | §16 本来就列为范围外 |
| 浏览器 Web Push（Push API + VAPID，自建密钥） | **做**，作为本期唯一的"服务器→设备"通道 | **§16 那条"Web 端浏览器推送通知（Push API）"从范围外拉回范围内**，它是厂商 Kit 的替代品而不是额外加码 |
| 服务端邮件提醒 | **不做**（本机没有 SMTP 凭证，写了也验不了；`nodemailer` 至今不是依赖） | §11 里它属于 P2，本期不提前 |
| 提醒的**数据与界面**（编辑器能加提醒、列表有徽章、去重表） | **做**，且是本期第一批 | §11 把它默认当作已存在；实际 P1/P4 都没做（见 §6.0） |
| 移动断点补齐（安全区域、44px 触摸目标、抽屉无障碍、安装提示、`shortcuts`/`share_target`） | **做** | §10 界面原则的落地补课 |
| Electron / Windows 端 | **不做** | P2，用户 2026-10-04 说"先放着"，本期只动手机端 |
| 平板专属布局、多语言、应用市场上架 | **不做** | §16 原样 |

**为什么"不接厂商 Kit"不是把推送砍掉**：待办提醒的 `remind_at` 在**本地就知道**，端上定时闹钟（`AlarmManager`）本来就是 §9 的第一通道、厂商推送只是它的增强（§15 风险表里"HMS 推送"那一行的降级方案写的就是"一期保证本地通知 + 邮件可用，推送作为增强"）。本期把这句降级方案提升为正式方案，并把"服务器主动找到设备"那一格交给标准 Web Push：它是浏览器自带的通道，服务端只发一个 HTTPS POST，端上零 SDK、零账号、零 `agconnect-services.json`。

---

## 2. 交付形态与本机验证面

**产物**：`apps/android/android/app/build/outputs/apk/debug/app-debug.apk`，复制一份到 `release/tupor-android-<版本>-debug.apk`（**`release/` 是单数**，它已经在 `.gitignore` 里；`releases/` 不在，写成复数就会把 apk 提交进仓）。无代码签名，侧载时系统提示"未知来源"，属预期（与 §15 里"无 Windows 代码签名"同一格）。

> **批4 落地时必须顺手修的一条 `.gitignore`（2026-10-05 由独立审查推翻了我原先的说法，`git check-ignore -v` 实测为证）**：那几行安卓忽略规则是 P1 时期照当时的设想写的，我原先写的是"只有 `assets/public/` 那行盖不住"—— **错了**。`.gitignore` 里 `android/app/src/main/assets/public/`、`android/build/`、`android/app/build/`、`android/.gradle/` **四行全都含斜杠，因此一律锚定在仓库根**；实测这四条路径：`apps/android/android/app/src/main/assets/public/x`、`apps/android/android/app/build/x`、`apps/android/android/.gradle/x`、`apps/android/android/build/x` —— **四条一律不被忽略**（`git check-ignore` 全部 exit=1）。也就是说批4 要把这四行一起改成 `**/` 形状（或直接写全路径），验收判据是"跑完 `npx cap sync android` 之后 `git status --short` 只剩有意改的那几行"，**不许**只改一行就收工。`agconnect-services.json` 那行**留着**：本期不接厂商 Kit，它是防止日后把 AGC 私钥提交上来的护栏（实测唯一一条现在就生效的正是它）。

**本机确实具备的验证面**（逐条在 2026-10-05 实测，不是推测）：

| 能力 | 实测结果 |
| --- | --- |
| Android SDK | `C:\Users\Wildcreator\AppData\Local\Android\Sdk`：`platforms/android-34`、`android-37.0`、`build-tools/34.0.0`、`36.0.0`、`cmdline-tools/latest`、`platform-tools/adb.exe`、`emulator/emulator.exe`、`system-images/android-34/google_apis_playstore/x86_64`、`licenses/android-sdk-license` |
| 可用 AVD | `Medium_Phone`（`target=android-34`），`~/.android/avd/Medium_Phone.ini` 在盘上 |
| 硬件加速 | `emulator.exe -accel-check` → **`WHPX(10.0.26300) is installed and usable`**（退出码 0） |
| JDK | Android Studio 自带 JBR = **OpenJDK 25**，而 `~/.gradle/gradle.properties` 里那行注释说"Gradle 8.9 不支持"并固定 `org.gradle.java.home=C:/Users/Wildcreator/.workbuddy/binaries/jdk/jdk-17.0.20.1+1`（该 JDK 实测能跑，17.0.20.1 LTS） |
| 已经用过的 Gradle/AGP | wrapper dists 里有 `gradle-8.9-bin` 与 `9.3.0-bin`；`~/.gradle/caches/modules-2` 里有 `com.android.tools.build/gradle/8.5.2`、`kotlin-gradle-plugin/2.0.20`，以及一批 `androidx.*`（这台机器以前真构建过 Android 工程） |
| 依赖可达 | `dl.google.com` 200、`repo1.maven.org` 200、`services.gradle.org/distributions/` 200、`registry.npmmirror.com` 上 `@capacitor/cli` 最新 8.5.2、`@capacitor/local-notifications` 200、`web-push` 200 |
| 真机 | **没有**：`adb devices` 列表为空（本机只有模拟器这一条路） |

**这条决定了验收口径**：本期"手机端能跑"的证据来自**模拟器上的 debug apk**，不是华为真机。上游 §11 P3 那句验收标志（"华为手机装 apk，到期真实收到通知"）在本期改为"**模拟器**装 apk，到期真实收到通知（`adb shell dumpsys notification` 里真有那条）"，真机那一格仍然欠着并写进 §11 的欠账表。

**服务器地址**：`tupor.wildcreator.top` 与 `account.wildcreator.top` 此刻本机都**解析不到记录、HTTPS 000**（2026-10-05 实测；`wildcreator.top` 本体 200）。所以 apk 不写死线上域名，走 `VITE_API_BASE`（构建期注入）：

- 模拟器测在线链路时指 `http://10.0.2.2:<端口>`（Android 模拟器看宿主机的固定地址）；
- 正式包指 `https://tupor.wildcreator.top`。
- 模拟器里用 `http://` 需要 `android:usesCleartextTraffic`，只在 debug 构建里开（`android/debug/` 那份 source set），release 不带。

---

## 3. 端上存储：IndexedDB 留下，小组件改读快照

上游 §8.1 给 Android 的计划是"SQLite 文件，置于原生可读目录"，理由是"小组件是原生 Kotlin 进程，读不到 WebView 的 IndexedDB"。§15 风险表同一件事给了另一条出路："**仍不稳则小组件改读 JS 侧写的快照表**"。本期直接走后者，并把它写成正式裁决：

> **R-P3-1（存储）** apk 内的 WebView **继续用 `openIdbAdapter`**（`packages/core/src/storage/idb.ts`），与 Web 端一份代码；**不引入** SQLite-on-Capacitor 适配器。小组件读的是 JS 在每次同步周期末尾写出的快照文件 `files/widget-snapshot.json`（`@capacitor/filesystem`，写在应用私有目录），原生侧**只读**。
>
> 理由三条：① 换 SQLite 适配器要给 core 新增第三种 `StorageAdapter` 实现，而 `packages/core/test` 的契约套件是照着"两个后端"设计的，第三种实现要在模拟器里跑才有意义 —— 那是本期唯一"必须在真机验"的东西，风险不对等；② 单一写路径是 §6 的地基，JS 写 + 原生读恰好把它守住了，共享一个 SQLite 反而去踩 §15 那行锁冲突；③ 小组件是**只读视图**，快照晚一轮不影响正确性。
>
> 快照的形状：`{written_at, timezone, today:[{id, title, due_at, all_day, priority, done_at, list_id}], reminders:[{notification_id, task_id, remind_at, title}], truncated}`。今日前 N 条的筛选**与**未来 14 天该响的提醒清单，都在 core 里算（复用 `views.ts` 的今日视图函数 + §6.1 的排期函数），别在 Kotlin 里重写一遍"今天"—— 那正是"本地存得进去、上传被拒"那类两端漂移的通知版。`reminders[]` 这一格是 §7.1 通道 C 的输入：进程被杀之后原生侧还能只靠这份文件重新排闹钟，`notification_id` 是 `(task_id, remind_at)` 的稳定哈希，**两侧算出的 id 必须一致**，否则同一提醒会响两遍。**落地时往那份字面量里补了一项 `truncated`**（初稿没有，Task 26a 的 `packages/core/src/widget.ts`）：今日那一屏的条数上限由 core 的 `WIDGET_TODAY_LIMIT` 给，投影交出"前 N 条 + 有没有被截过"这两件事，Java 那侧"文件里给了几条就画几条"、既不自已截也不自己补 —— 少了那个标记，"今天有 3 条而文件里只画了 2 条"在用户眼里就是第 3 条凭空消失，小组件也无从显示"还有 N 条"。同一段落地口径跟着钉死三件事：`timezone` 取账号时区（`ViewInput.tz`）而不是设备时区，`today` 只吃 `todayTasks()` 的输出、`reminders` 只吃 `upcomingReminders()` 的输出（连其中的 `notification_id` 一起搬，不许投影再算第二遍），`written_at` 由写出侧传进来 —— core 里不取时钟，否则"上次更新于 X 分钟前"会有两个源。
>
> 这一条**不许靠读代码通过**：批5 的 `smoke-android` 要在模拟器里真跨进程验一次 —— JS 写快照（Capacitor 的 Filesystem 在哪个目录）→ 强制小组件刷新广播 → 从**小组件进程**（`run-as` 读文件 + 打日志）确认真读到了那份 JSON。读不到就是裁决错了，改裁决不改判据。

同步引擎、水位线、写队列一概不动：apk 就是一个"跑在 WebView 里、有独立 Origin、认证走 Bearer"的本地优先客户端。

---

## 4. 认证：深链交接 + Keystore 存 token

好消息是**服务器侧不用新增认证逻辑**：`apps/server/src/routes/sso.ts` 早就按 `platform` 分岔（`android`/`windows` → 响应体给 `access_token`/`refresh_token`/`expires_in`，`web` → 只下 httpOnly cookie），`apps/server/src/auth/cookies.ts` 的 `bearerOf()` 与 `auth/middleware.ts` 里 `cookie[AT] ?? bearer(...)` 也早已接受 `Authorization: Bearer`；`packages/core/src/api/client.ts` 的 `HttpDeps` 甚至预留了 `baseUrl` / `credentials` / `authToken()` 三个口子专门给"桌面/安卓"。60 天滚动 refresh（`REFRESH_TTL_DAYS`）是现成的。

本期要补的是**中间那一跳**：apk 的 WebView 起在本地 Origin，拿不到线上域名的 cookie，所以必须由服务器把 WildAccount 的授权码换成 token 后**递给深链**。

```
apk 点"登录"
  → 系统浏览器打开 https://<API_ORIGIN>/auth/native/start
       （带 code_challenge 之外只要一个 state；state 存 APK 内存，不落 localStorage）
  → 服务器 302 到 <SSO_BASE>/authorize?client_id=tupor&redirect_uri=https://<API_ORIGIN>/auth/native/callback&state=...
  → 用户在认证中心登录同意 → 带 sso_code 回到 /auth/native/callback
  → 服务器 exchange（platform:"android"）→ 302 到 tupor://auth#access_token=..&refresh_token=..&expires_in=..&state=..
  → Capacitor 深链插件把整串 fragment 交给 JS → JS 立刻 POST 给自研 SecureStore 插件存进 Keystore，
     并把地址栏/历史里的 token 抹掉（location.replace 到 tupor:// 之后 fragment 不进任何持久记录）
```

> **R-P3-2（token 落点）** token 只许存进 **Kotlin 侧 `androidx.security:security-crypto` 的 EncryptedSharedPreferences（Android Keystore 主密钥）**，由一个 6 方法的自研 Capacitor 插件 `TuporSecureStore`（`get/set/remove/clear/keys/has`）暴露给 JS。**JS 侧不许**把 token 写进 `localStorage`/`IndexedDB`/快照文件。
>
> 判据落在两端：① 模拟器里强制停止应用再冷启，登录态还在（证明真落到磁盘而不是内存）；② `adb shell run-as top.wildcreator.tupor cat shared_prefs/*.xml` 里**不含**那串 token 的明文（证明不是只加了个前缀的明文）。上游 §4 那句"Android 存 Keystore 支撑的 EncryptedSharedPreferences"就是这么要求的，此前没有任何代码守着它。
>
> `androidx.security` 已被官方标 deprecated，但它是 Keystore 支撑的现成实现；本期**不自研加密**（手写 AES-GCM + Keystore 是本期最不该省的一笔代码）。它带来的债记进 §11。

**深链 scheme**：`tupor://`（上游 §8.3），`intent-filter` 带 `scheme=tupor`、`host` 允许 `auth` 与 `task`（小组件点击进 `tupor://task/<id>`）。

**外部前置（只有用户本人能做，本期给清单不动手）**：WildAccount 的 `clients.json` 里 `tupor` 那条要能接受 `https://tupor.wildcreator.top/auth/native/callback` 这个前缀 —— 自助接口只收 `http(s)://` 且是 `startsWith` 明文比对，所以是"手工编辑那一个文件 + 重启认证中心"。本机没有可达的认证中心，本期用现成的 `apps/server/test/helpers/mock-auth-center.ts` 在宿主起一台，模拟器指 `http://10.0.2.2:<端口>`，把这一跳的**服务器侧**验到底；"真认证中心 + 真 https"那一格照旧欠着。

---

## 5. Origin 与 CORS

apk 的文档 Origin 对线上 API 是**跨源**的。它具体是哪一串由 Capacitor 的 `androidScheme` 决定（新版默认 `https`，也就是 `https://localhost`；老配置或改成 `http` 则是 `http://localhost`）—— **本期不猜，批4 spike 里从真机 WebView 打一条日志量出实际 Origin，再把量到的那一串放进 `ALLOWED_ORIGINS`**。今天 `apps/server/src/app.ts` 的挂载序列里没有 CORS 中间件，CSP 是 `connect-src 'self'`（`middleware/security.ts`）。

> **R-P3-3（跨源）** 新增环境变量 `ALLOWED_ORIGINS`（逗号分隔，**缺省空 = 一个 CORS 头都不发**，Web 同源部署的行为一字不改）。命中白名单才回 `Access-Control-Allow-Origin: <该 Origin>`（不回 `*`）、`Vary: Origin`、允许 `Authorization` 与 `Content-Type`，`OPTIONS` 预检走同一份判断并限流。
>
> CSP 那条 `connect-src 'self'` **不动**：它随 API 响应一起发，而 fetch 的响应头不约束发起它的文档；apk 的文档 CSP 由本地 `index.html` 自带。批2 要用一条用例把这个判断钉住（"CSP 头存在 ≠ 请求被拒"），否则下一个人会以为要改它。
>
> `ALLOWED_ORIGINS` 一加入，`tools/validate-env-surface.mjs` 的"环境变量集合必须三处相等"护栏就要求同步动 `deploy/.env.example`、`apps/server/.env.example` 与 `docs/DEPLOY.md` §2 那张表（含表标题里那个键数），这是仓里已知的六处联动，不是坑。

---

## 6. 提醒：先有数据，再谈通知

### 6.0 先订正一句旧判断

上游 §9 与本次派发前的假设都写着"提醒链路已有、只差通道"。**核过不成立**：`reminders` 表、列白名单、校验（`packages/core/src/validation.ts` 的 `validateReminder`）、同步与索引（`storage/schema.ts`）四样都在，但**全工程没有任何一处界面写 `reminders`** —— `TaskEditor` 的表单只有 title/note/list_id/priority/due/sub/repeat，`stores/data.ts` 的 `state` 注释明写"`reminders` 归 Task 26 的提醒视图"而那一格从未落地，`apps/web/src` 里 `reminder` 只出现在两处注释和回收站那句"一条提醒"的墓碑文案。测试里的提醒行是手工 `put` 进去的。

所以本期第一批就是把提醒的**作者面**补上：没有它，手机端无事可通知，后面三批全悬空。

### 6.1 语义（core 唯一来源，三端读它）

- 一条提醒 = `reminders` 表一行：`task_id`、`remind_at`（UTC epoch 毫秒）、`channel ∈ local|email|push`、`delivered_at`（**语义见 §7.3，本期改成服务器侧另有台账**）。
- 一条任务可挂多条提醒（0..8 条，给一个上界防误用），每条要么"绝对时刻"，要么"相对截止日提前 N 分钟"（后者在写入时就展成绝对时刻存 —— 改期时由排期函数重算，见下一条）。
- **改期联动**：任务 `due_at` 变了，相对型提醒跟着重算；绝对型不动。规则在 core 一处（`packages/core/src/reminder.ts`，本期新建），视图与排期都调它，别在界面里各算一遍。
- 已完成/已删除任务的提醒不参与排期（`views` 里判，不在 Kotlin 里判）。

### 6.2 去重：`notified_keys` 是本地表，不是同步表

> **R-P3-4** 新增**本地专用表** `notified_keys`：主键 `key = <task_id>|<remind_at>`，列 `at`（弹过的时刻）。加进 `columns.ts` 的 `LocalTable` 联合、`schema.ts` 的 `WRITE_REQUIRED_COLUMNS`/`LOCAL_TABLE_DDL`/`IDB_STORES`，并在 `packages/core/test` 的契约套件里对 IndexedDB 与 SQLite 两个适配器各跑一遍（那套件的形状就是"同一批用例跑两遍"，白捡的一致性）。
>
> 为什么在本地而不在服务器：端上闹钟的"这一条我已经响过"是**每台设备各自**的事实 —— 手机上弹过不该让浏览器不再响。同步它反而制造 §6 的 LWW 打架。
>
> 清理：快照压缩时顺带删 `at` 早于 30 天的键（复用既有压缩入口，不新开定时器）。

### 6.3 界面

- `TaskEditor` 加"到时提醒"区：一行一个提醒（时刻选择 + 通道勾选 + 删除），空态一句中文（"还没有提醒"）。
- 列表行/今日视图在 `DueText` 旁加一枚徽章（`data-test="reminder-badge"`，内容"铃 ×N"），有未响提醒才出现。
- QuickAdd 语法糖：`@18:30`、`@明天 9`、`@+20m` 各建一条 `local` 提醒 —— 解析住在 `apps/web/src/lib/quickadd.ts` 旁边那份 core 语法表里（与 P4 第一批 `!3`/`#家` 同一处），别在 web 里单写一份。
- 通道勾选框的可达性：**本期只有 `local` 与 `push` 真能投递**，`email` 那一格在界面上明确置灰并写"邮件提醒暂未开通（依赖服务器 SMTP 配置）"。原因：不许留一个勾了什么都不会发生的复选框。

---

## 7. 推送：三通道，零厂商 Kit

### 7.1 通道构成

| 通道 | 谁叫醒设备 | 覆盖哪些端 | 依赖 |
| --- | --- | --- | --- |
| **A 端上闹钟**（主力） | 设备自己：`AlarmManager.setExactAndAllowWhileIdle`，由 `@capacitor/local-notifications` 排 | apk（离线也准）；Web 端用 `setTimeout`+页面可见只做尽力而为 | 无网络、无厂商 |
| **B Web Push** | 服务器：`POST <subscription.endpoint>`，RFC 8291/8292 + VAPID | 装了 PWA 的浏览器（桌面 Chrome/Edge/Firefox；Android Chrome 的 PWA） | 自建 VAPID 密钥，服务器侧一个 HTTPS POST，端上零 SDK |
| **C 唤醒重排**（兜底） | 原生侧自己：`WorkManager` 周期任务 + 应用每次恢复前台，**只读 §3 那份快照里的 `reminders[]`** 重新排闹钟 | apk | 无（不需要 WebView 活着，也不需要网络） |

C 存在的理由要说白：在别的设备上新建的提醒，如果那台手机此刻睡着且没被推送叫醒，A 排不上 —— 于是本期把"每次同步末尾重排闹钟"做成正式步骤（差集：该排的没排 → 排；已响过或已删 → 取消），并且**排程数据落在快照文件里**，让原生进程被单独叫醒时也能自己重排一遍。A 是主力，C 保证它 eventually 正确。`notification_id` 两侧同源（§3）就是为这条兜底服务的：重复排同一 id 覆盖而不是叠加。

> **C 的下界必须写清，不许用"eventually 正确"糊过去**：C 读的是**快照**，快照只跟得上"JS 上一次真跑过"的那个时刻。所以准确的承诺是三句：① 在手机上已知的提醒，到点必响（A，离线也准）；② 在别的设备上新建的提醒，**最迟在下一次应用打开、或 WorkManager 那一趟被系统允许执行时**补排 —— 补排得晚于 `remind_at` 的话，**这一条就错过这一发了**（本期不做迟到补弹，见 §6.1 的窗口口径）；③ 应用从未在该手机上打开过、且系统一次都没让周期任务跑 → 手机上什么都不会响。
>
> 这正是**不接厂商 Kit 的直接代价**，不是实现没做完：厂商推送能把 ② 的下界压到秒级。本期接受 ①②③ 这个承诺并把 ② ③ 写进 §11 欠账表；界面上也要有一句实话 —— 设置页那格写"手机上的提醒由本机闹钟负责，其它设备上新增的提醒会在下次打开应用时排好"，**不许**写成"实时推送已开启"。

### 7.2 订阅与注册（把 `devices` 那张零读者的表接上）

```
POST /api/push/subscribe     {endpoint, keys:{p256dh,auth}}   → upsert push_subscriptions（服务器所有，不是同步表）
POST /api/push/unsubscribe   {endpoint}                       → 删；410/404 一律回 ok（幂等，端上不必重试）
POST /api/devices            {platform, push_token?, app_version}  → upsert devices.last_seen_at（每次登录与每次 refresh 顺带打点）
PATCH /api/me                {push_opt_in: true|false}        →  users.push_opt_in 至今没有任何 setter 路由（`repos/users.ts` 只在登录 upsert 里排除它），本期补上并让它成为推送的**总开关**
```

- 越权与归属沿用 §7 的老规矩：`WHERE user_id = ?` 结构性注入，别人的 subscription id 一律 404。
- `endpoint` 是外部可控字符串 → **必须**先校验 `^https://` 或 `^http://localhost`（仅测）再入库；`push_subscriptions`/`devices` 都设每用户上限（订阅 ≤ 20、设备 ≤ 50），超限回 409 + 中文 message。不校验就是 SSRF 靶子（服务器会主动 POST 到那个地址），这条按 §13 安全清单处理，用例里点名断。
- 全部新端点进 `authLimiters` 之外、`apiLimiters` 之内（沿用 `/api` 那层 120 次/5 分钟），subscribe/unsubscribe 因为会引发外发动作，单加一档小限流。

### 7.3 到期扫描与投递台账

> **R-P3-5** 服务器新增 `push_outbox` 表做**权威投递台账**：`(id, user_id, reminder_id, task_id, remind_at, title, channel, created_at, sent_at, attempts, last_error)`，唯一索引 `(user_id, task_id, remind_at, channel)`。
>
> 为什么不信 `reminders.delivered_at`：那张表是**同步表**，列由客户端写、按 LWW 竞争（`validation.ts` 现在允许客户端送 `delivered_at`）。服务器把它当"发没发过"的唯一依据，就等于把投递状态交给最不可控的一方 —— 手机离线时本地那行还是 `delivered_at=NULL`，同步上来会把服务器已发的记录复活，重复推送。台账在服务器侧另有其名，`delivered_at` 降级为"给界面看的提示性字段"，并**在服务器写入口拒绝客户端改它**（`channel='push'` 的行：提交值与库内值不同 → 该行 `rejected`，中文原因）；`local` 通道不动这条（那是端上自己的事，端上另有 `notified_keys`）。

dispatcher 照 `services/trash-janitor.ts` 的形状写，三条纪律一字不改地继承：`setInterval` **不 `unref()`**（忘记 `stop()` 就让 `tools/smoke-entry.mjs` 红）、`intervalMs<=0` 表示只跑一次给测试用、时钟异常那一轮不出队。每 60 秒一趟：

1. 取 `reminders` 里 `channel='push'`、`deleted_at IS NULL`、`remind_at <= now` 且台账里没有已发记录的行，联 `tasks`（未完成的）与 `users`（`push_opt_in=1`）；
2. 每条为每个启用通道插一条 outbox（唯一索引天然去重）；
3. 发送：Web Push 用库产 `aes128gcm` 加密 + VAPID 头；订阅返回 404/410 → 删订阅并记账；5xx/网络失败 → `attempts+1`，最多 5 次后放弃并留 `last_error`（不无限重试打邻居服务器）；
4. **前台抑制**：Web Push 的载荷带 `silent_if_focused`，SW 在页面可见时只更新角标不弹通知（§9 原本为 HMS 写的那条抑制规则，通道换了规则不变）。

> **R-P3-6（通道可插拔）** `apps/server/src/push/channels.ts` 定义一个窄接口 `{ name, send(target, payload) }`，本期注册两个实现：`webpush`（真）与 `vendor-kit`（**显式 no-op**：一条 warn 日志"厂商推送通道未接入，已跳过"，永不投递）。将来接 HMS 就是加第三个实现 + 一张 token 表，dispatcher 一行不改。**不许**为了"以后要接"预埋任何厂商 SDK、账号或 `agconnect-services.json` 读取路径。

### 7.4 端上接收

- **SW**（`apps/web/public/sw.js`，今天只有 install/activate/fetch 三个 handler）补 `push` 与 `notificationclick`：解密交给浏览器，`push` 里 `showNotification(title, {body, tag:'tupor-<task_id>', data:{deep:'<origin>/task/<id>'}})`，点击 `clients.matchWindowAll` 聚焦已有窗口或 `openWindow`。通知权限只在设置页一个按钮要（"开启浏览器通知"），文案写清"关掉也不影响手机端闹钟提醒"。
- **apk 的 WebView 里不能走 Web Push** —— 这一条 2026-10-05 在模拟器里量过（计划文档 R-P3-T 第 7、8 两格）：同一行日志给出 `hasSW=true hasPush=false hasNotification=false`。**Service Worker 是能注册的，`PushManager` 与 `Notification` 根本不存在**。所以 spec 原先那句"WebView 没有 SW"的说法**不准确**，准确的说法是：**apk 里没有推送与通知这两个 Web 能力**，它的通知只能来自 §7.1 通道 A（`@capacitor/local-notifications` 在原生侧排闹钟，`window.Capacitor.Plugins.LocalNotifications` 实测可用）。连带一条必须处理的细节：`apps/web/src/lib/sw.ts` 那句 `register('/sw.js')` 在 apk 里**会成功注册**一个对 `https://localhost` 没意义的 SW —— 要么按平台不注册，要么注册了也别让它参与缓存策略，二选一，不许含糊（写成用例，别写在注释里）。
- `channel='push'` 的提醒在 apk 里同样由本地闹钟负责（这条要在 §6.3 的界面文案上说明白，别让用户以为勾了 push 手机就会自己响 —— 手机会响，但响的原因是闹钟，不是推送）。
- 前端订阅动作只在 Web 端做（`serviceWorker.ready` → `pushManager.subscribe` → `POST /api/push/subscribe`），失败分三类给中文文案：无权限、非安全上下文、浏览器不支持。

### 7.5 VAPID 与实现库

- 三枚环境变量：`VAPID_PUBLIC_KEY`、`VAPID_PRIVATE_KEY`、`VAPID_SUBJECT`（`mailto:` 或 `https:` 一串，Web Push 规范要求）。生成工具 `tools/make-vapid.mjs`（`node crypto` 直接生成 P-256 + 压缩点，**打印成 base64url** 并给一段"贴进 .env 即可"的成品），私钥永不进仓，`.env.example` 给占位。
- 库的选择**由判据决定，不由习惯决定**：`aesgcm` 那套旧编码已被现代浏览器淘汰，本期只认 **`Content-Encoding: aes128gcm`**。候选 `web-push`（npmmirror 可达，实测 200）；批2 的 `tools/smoke-push.mjs` 会指向一个**本地假 endpoint**，把发出的请求头与密文收下来，用订阅时的密钥对**自己解一遍**，解得出明文且 `Content-Encoding` 是 `aes128gcm` 才算通。解不出 / 发的是 `aesgcm` → **换库，不换判据**。（不写"某版本起只接受"这种没在本机验过的版本号；判据是那条解密断言。）

---

## 8. 手机端界面补齐（本期实测到的四个洞）

以下四条都在 2026-10-05 逐个读到代码确认，不是抄来的清单：

| # | 洞 | 证据 | 修法 |
| --- | --- | --- | --- |
| 1 | `viewport-fit=cover` 写了，但全工程 **0 处** `env(safe-area-inset-*)` → 刘海/手势条下内容被压 | `apps/web/index.html` 那行 meta；`grep -r "safe-area" apps/web` 无命中 | 外壳顶部/底部与抽屉、编辑器、底栏按钮统一加 `padding: max(<既有值>, env(safe-area-inset-*))` |
| 2 | 移动断点只有 767px 三处（`AppShell.vue`、`AppTopbar.vue`、`tokens.css`），抽屉是 `position:fixed` 第二份 `AppSidebar`，**无遮罩、无 ESC、无焦点陷阱、无 `aria-expanded`**，靠点自己关闭 | `AppShell.vue` 的 `drawer` 样式块 + `AppTopbar.vue` 的 burger 按钮 | 遮罩 + ESC + 焦点进出 + `aria-expanded`/`aria-controls`，并让"点遮罩关"成为唯一的手势关闭路径 |
| 3 | 触摸目标偏小：侧栏/顶栏/编辑器/设置里的可点元素是 `padding:6px` 一档，全工程只有 `CalendarView` 那一格显式写了 `min-height:44px`（**具体高度本期没量过**，量它正是移动 project 落地后第一件事） | `AppSidebar.vue`、`AppTopbar.vue`、`TaskEditor.vue`、`SettingsView.vue` 各自的 `<style scoped>`；`CalendarView.vue` 的 `min-height` | 在 `tokens.css` 定义 `--touch-min:44px`，给所有可点元素加 `min-height`；`e2e` 移动 project 用 `getBoundingClientRect` 逐类量一遍，把量到的数字写进 README（不许写"约 44px"这种没跑过的数） |
| 4 | **没有任何安装提示**：`beforeinstallprompt`/`appinstalled` 零命中；`manifest.webmanifest` 无 `shortcuts`、无 `share_target` | `grep` 无命中 + manifest 那 15 行字段 | 设置页与顶栏各一处"装到手机"入口（接受→`prompt()`→按结果给文案）；`shortcuts` 给"今日/快速添加"两枚；`share_target` 让 Web 端也能收系统分享（写同一份 outbox 语义，与 apk 的 ShareActivity 对称） |

> **R-P3-7** 这四格**必须**由新增的 Playwright **移动视口 project**（390×844 + `colorScheme: 'dark'` 一档）守着。今天 `apps/web/playwright.config.ts` 只有 1280×800 一个 project，`apps/web/test` 那 22 个文件里没有一格设置过窄视口 —— "深色只在移动断点跟随系统"这句话此前只由一条断言 `data-theme="auto"` **属性存在**的用例守着，实际深色有没有生效无人看过。移动 project 落地后才允许在文档里写"手机端界面已验"。

---

## 9. Kotlin 原生四件

1. **通知与闹钟**：`MainActivity` 请求 `POST_NOTIFICATIONS`（13+）与 `SCHEDULE_EXACT_ALARM`/`USE_EXACT_ALARM`；`@capacitor/local-notifications` 负责排程与触发（**它内部就是 AlarmManager + NotificationCompat，不引任何厂商 Kit**，也不依赖 Play Services）。排程输入 = core 算好的"未来 14 天内该响的提醒差集"。
2. **权限与省电引导**：一个 `/phone-setup` 屏（只在原生模式出现），三条卡片：通知权限、精确闹钟、电池优化白名单（`ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`，被 ROM 拦时退化为"去设置里手动加"并给机型文案）。缺任何一条都在界面上标红，不许静默通过。
3. **桌面小组件**：`AppWidgetProvider` + `RemoteViews`，读 §3 的快照文件渲染今日前 N 条（标题 + 到期时间 + 完成打勾态），点击 → `tupor://task/<id>`。**只读**，不在小组件里写数据（§6 单一写路径）。
4. **分享接收**：`ShareActivity` 处理 `text/plain` → 把正文追加进应用私有目录的 `share-outbox.json` → 正常启动 WebView → JS 消费并**经唯一写路径**建任务（§8.3 原本就要求"原生绝不直接调 API"）。消费前按 `(title, 内容哈希)` 去重，用户能在确认前改标题/清单（复用 P4 导入那套"先预告后落库"的形状）。

---

## 10. 批次与出口

一批一个可验收状态，每批收尾都跑同一套门禁（`npm test` / `test:e2e` / `typecheck` / `lint` / `build` / `smoke:entry` / `check:native` / `verify:deploy` / `smoke:nginx`），并给新写的用例做具名变异。

| 批 | 内容 | 出口判据 |
| --- | --- | --- |
| 1 | 提醒的数据与界面（§6，含 `notified_keys` 本地表 + core `reminder.ts` + 编辑器 + 徽章 + QuickAdd `@` 语法糖） | 两端契约套件跑过 `notified_keys`；编辑器建一条提醒 → 同步到服务器 `reminders` 有行；`@18:30` 建的提醒带正确 UTC；至少三处变异红在具名用例 |
| 2 | 服务端推送（§5、§7）+ Web 端 SW 接收 | `smoke:push` 在假 endpoint 上收到**可解密的 aes128gcm** 载荷且 VAPID 头正确；`push_opt_in=false` 时一条都不发；客户端试图改 `channel='push'` 行的 `delivered_at` 被 `rejected`；CSP/CORS 两条断言（`ALLOWED_ORIGINS` 空 = 不发头） |
| 3 | 手机端界面补齐（§8）+ 移动 e2e project | 移动 project 绿且量到 ≥44px；`viewport-fit` 那格量到 `env(...)` 生效（用 computed padding 断）；抽屉能被 ESC 关掉 |
| 4 | `apps/android` 壳（§3、§4、§9） | 本机 `gradlew assembleDebug` **真产出 apk**；装进 `Medium_Phone` AVD：冷启离线可读写、深链换 token 成功、`run-as` 证明 token 非明文存、到点 `dumpsys notification` 真有那条通知、`am start -a SEND` 建出任务、小组件跨进程读到快照 |
| 5 | `tools/smoke-android.mjs` 常设工具（批4 那七格脚本化）+ README/DEPLOY/tools 文档 + 台账 | 工具能重复跑并给出逐格退出码；文档里的数字与实跑一致；§11 那张欠账表更新 |

批4 的 Gradle/AGP/Capacitor 具体版本**不在这里定死**：以"在这台机器上用 JDK 17（`org.gradle.java.home` 已在 `~/.gradle/gradle.properties` 固定，本期不改那个共享文件）+ 可达的 Gradle/AGP，`assembleDebug` 真出 apk"为唯一判据，落地时先做一次性 spike 再定版，并把选定组合写进 `apps/android/README.md` 与 DEPLOY。

---

## 11. 本期结束时仍然欠着（现在就能点名，不许到收尾再找）

| 格 | 为什么本机给不出 |
| --- | --- |
| **跨设备新建的提醒在手机上"实时"排上**：不接厂商 Kit 之后，`remind_at` 只能靠端上闹钟，而端上闹钟的输入是**快照**——快照只跟得上 JS 上一次真跑过的那一刻（§7.1 的下界三句里的 ②） | 这是**选择不接厂商 Kit 的代价**，不是没做完：要有厂商通道才能把这一格的下界压到秒级。本期用 WorkManager 周期唤醒兜 ②，接受"补排晚于 `remind_at` 就错过这一发"，界面上写实话不写"实时推送已开启" |
| **应用从未在那台手机打开过、系统也没让周期任务跑过 → 手机上一条都不会响**（§7.1 的 ③） | 同上；这一格只有厂商推送或用户先打开一次应用能解 |
| 华为/小米等**真机**装 apk：各家 ROM 的杀后台、通知分组样式、小组件在真实 launcher 的观感 | 本机无设备（`adb devices` 空）；模拟器只覆盖 AOSP 行为 |
| 浏览器真收一条 Web Push（Chrome 的 endpoint 走它自己的传输，Android Chrome 内部经 FCM 基础设施） | 本机 `tupor.wildcreator.top` 解析不到（https 000）、且无真机；服务端侧由假 endpoint + 自解密覆盖，端上 `push` 事件由 SW 垫片用例覆盖 |
| 真认证中心 + 真 HTTPS 的深链整跳 | 同上一条；本期用 mock 认证中心 + `http://10.0.2.2` |
| iOS 端（Capacitor 的 iOS 工程、APNs） | Windows 本机无 Xcode，本期不承诺 |
| release 签名与上架 | §16 原本就列为范围外 |
| 邮件通道 | 无 SMTP 凭证；界面明确置灰而不是假装可用 |
| `androidx.security` 已 deprecated 的债 | 本期用它换"不手写加密"，将来换 Keystore-first 的现行库；换之前那条 `run-as` 非明文断言一直守着 |

---

## 12. 安全清单（对齐上游 §13，本期新增部分）

- [ ] `endpoint` 入库前校验 scheme/长度，拒 `file://`、`gopher://`、内网地址（除 `http://10.0.2.2`/`http://localhost` 的测试白名单，且测试白名单在 `NODE_ENV=production` 下不生效）
- [ ] `VAPID_PRIVATE_KEY` 只在环境变量；日志与错误体里不得出现
- [ ] 通知标题/正文来自服务器库内数据，SW 不拼任何未转义的 HTML（没有 HTML，也就没有 XSS 面）
- [ ] `ALLOWED_ORIGINS` 精确匹配，不做前缀匹配、不做通配 `*`
- [ ] apk 的 debug 构建才允许 cleartext；release 的 `network_security_config` 只允许 https
- [ ] 深链交换的 `state` 一次性、比对失败不入库不落 token
- [ ] 小组件与分享 outbox 文件位于应用私有目录，不写外部公共存储
