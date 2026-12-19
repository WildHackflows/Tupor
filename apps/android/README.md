# `apps/android` —— Capacitor 壳（P3 批4）

一句话：这份壳把 `apps/web` 的 **native 模式产物**装进 apk，凭据落 Keystore，登录默认走**应用内 WebView**
（`AuthWebViewActivity`，回跳 `tupor://auth#…` 在窗口内被拦下）；`tupor://` 深链仍是外部唤起与旧壳的回落通路。
**一条厂商推送 Kit 都不接**（HMS/FCM/小米/OPPO/vivo 的 SDK、账号、`agconnect-services.json` 一概不预埋）。

## 1. 目录里有什么、还缺什么

- `apps/android/capacitor.config.json` —— **是 json 不是 ts**。`webDir` 指 `../web/dist-native`，
  那是 `vite build --mode native --outDir dist-native` 的输出，**不是 `dist/`**（指向 `dist/` 会得到一份
  带 Service Worker 与 web-push 订阅的壳，而 apk 里根本没有那两个 Web 能力）。
- `apps/android/android/app/src/main/java/top/wildcreator/tupor/` —— `MainActivity`、`TuporSecureStorePlugin`、
  `TuporDeepLinkPlugin`、`TodayWidgetProvider`（Task 26c 小组件）、`ShareActivity`（Task 27 分享）、
  `AuthWebViewActivity`（P3 鉴权整合：应用内 WebView 登录，由 `TuporDeepLinkPlugin.openAuth` 拉起，
  `tupor://auth#…` 回跳在窗口内被拦下后原样交回插件）、`TuporCalendarPlugin`（2026-12-16：系统日历桥）、
  `TuporPushPlugin` / `TuporPushService`（UnifiedPush）。**是 `.java`，不是 `.kt`**；
  实施计划正文写的 Kotlin 是历史口径（见计划 R-P3-U 第 7 条）。
- 批4/批5 的那几件（`ShareActivity`、`tools/smoke-android.mjs`）都已落地；本文件第 3 节那条深链口径
  现在只覆盖"从外部唤起应用"与旧壳回落，**不再是登录的主路径**（主路径是 `AuthWebViewActivity`）。

## 2. 在这台机器上打出 apk 的四道坑（每条都是实测，不是抄来的）

- **构建 JVM 必须 ≥ 21**：Capacitor 每个模块都写死 `JavaVersion.VERSION_21`
  （`apps/android/android/app/capacitor.build.gradle:5-6`）。传法走命令行
  `-Dorg.gradle.java.home=<JDK21>`，环境变量名用 **`TUPOR_JDK_HOME`**（`package.json` 的 `apk` 脚本与
  `tools/smoke-device-session.mjs` 用的是同一枚）。**绝对路径不进仓。**
  那条 `apk` 脚本从 2026-10-11 起是 `node ../../tools/build-apk.mjs` —— 之前它写的是 `cd android && ./gradlew -D…="$TUPOR_JDK_HOME" assembleDebug`，
  在 Windows 上（npm 拿 cmd 执行脚本）既认不出 `./gradlew` 也不展开 `$VAR`，只能靠人手工在 Git Bash 里替一遍；
  现在平台分支只判一次（`gradleInvocation()`，`tools/native-stack.mjs:99`），本机 cmd 路径实测 `BUILD SUCCESSFUL`、退出码 0。
- `~/.gradle/gradle.properties` 是**机器共享文件**，里面把 `org.gradle.java.home` 钉在 JDK 17 ——
  **不要改它**，用命令行覆盖（CLI 优先级压得过用户级那份）。只给 `-D` 不给 `JAVA_HOME` 时
  `gradlew` 脚本自己会报 `JAVA_HOME is not set`，**两个都要给**。
- wrapper 的 `distributionUrl` 已指向 `https://mirrors.cloud.tencent.com/gradle/gradle-8.14.3-bin.zip`：
  `services.gradle.org` 在 JVM 里是 10 秒读超时（`SocketTimeoutException`），而同一个 URL `curl` 回 200 ——
  **curl 能过不等于 JVM 能过**。上一次失败会在 `.gradle/wrapper/dists/**` 留 `*.part` 与 `*.lck`，不清掉不肯重下。
- `local.properties` 里 `sdk.dir` 要写**正斜杠**（`sdk.dir=C:/Users/.../Sdk`）。写成单反斜杠时
  `\U` `\A` `\L` 被 Java Properties 当转义吃掉，路径变成 `C:UsersWildcreator...`，
  报的是那句 GBK 乱码「文件、目录或卷标语法不正确」，落在 `SdkLocator.validateSdkPath`。

## 3. 深链与明文许可的两条纪律

**深链**：登录回跳的形状是 `tupor://auth#access_token=…&refresh_token=…&expires_in=…&state=<这台设备发出去的登录编号>`，（R-P3-W：`state` 那一位**不是**服务器那串签名 —— 签名进设备没有意义，还会把一枚可重放凭据落进 logcat；编号由应用自己生成、经 `TuporSecureStore` 暂存，回来不定长比对就整条丢弃。写原生侧时别把它当凭据读。）
凭据**只走 fragment**（不进服务器日志、不进 `Referer`、也不被任何静态资源请求带上；
`?access_token=` 那种查询串形状是禁止的，有用例直接钉）。
端上解析**不许用 `new URL()` 取 host**：非特殊 scheme 的 `//auth` 在不同引擎里读出过**相反的答案** ——
Chrome 113（本机早前实测）给 `host="" / pathname="//auth"`，而 jsdom / whatwg-url 给 `host="auth"`；
**2026-10-10 在同一台模拟器上复量，WebView 已升到 Chrome/153.0.8010.57，`new URL('tupor://auth#…')`
改回给 `host='auth'、pathname=''`** —— 结论是加强而不是作废：**跨版本不可靠**，按 host 判路由的写法
仍然可能**单测全绿、真机上永远收不到凭据**（那一格就是真机冒烟照出来的）。
落地做法见 `apps/web/src/lib/native-login.ts` 的 `parseDeeplink`：`#` 之前是路由（`auth` 与 `task/<id>`
两条分岔共用**同一次手工拆**），之后是凭据/片段；小组件点击的 `tupor://task/<id>` 也走它。

**明文许可**：要验"带真 token 真打到服务器"那一格（`npm run smoke:device-session`），必须临时放松两道
**Android 自己的**闸门 —— `usesCleartextTraffic`（清单里没有这一项时 targetSdk 28+ 一律拦明文）与
`android.allowMixedContent`（文档 Origin 是 `https://localhost`，打 `http://127.0.0.1` 属混合内容）。
**这两道都不写进仓库**：工具临时改 `capacitor.config.json` 与 `AndroidManifest.xml` 两份 tracked 文件，
还原写在构建三步（vite / cap sync / gradle）的 `finally` 里，**抛出也算**；末了再构一遍把盘上产物洗回与树一致
（另外两把冒烟装的就是同一份 apk，留着放行就会去验一个不该存在的壳）。生产形态是 https 站点 + https API，两道都不需要。

## 4. `notificationId` —— 原生侧必须逐条对齐的那张表

这是本目录里唯一一处"算错不会报错、只会让用户看到同一提醒响两遍"的契约。
实施计划正文 Task 1 教的 `sha256` 前 4 字节大端**已作废**（`notificationIdAsync` / `sha256()` 这两个名字全仓不存在）。
落地口径只有一种：

- 输入 `"<task_id>|<remind_at>"`；
- **FNV-1a 32 位**，**逐 UTF-16 code unit** 迭代：`h = (h ^ c) * 16777619 mod 2^32`（起始 `2166136261`）；
- 最后 `(h >>> 0) & 0x7fffffff` —— Android 的 notification id 是 `Int`，少了 `>>> 0` 会得到负数、`notify()` 当场抛。

唯一实现来源是 `packages/core/src/reminder.ts` 里的 `fnv1a` 与 `notificationId`；
钉死它的**九条向量**在 `packages/core/test/reminder.test.ts`（同文件还有一张 `WRONG_READINGS`，
把两种错口径会算出的数字也当字面量写死，这样原生侧写错时报错能自己说明错在哪一侧）。

Java 侧的等价写法（`char` 本来就是 UTF-16 code unit，所以别转字节）：

```java
long h = 0x811c9dc5L;
for (int i = 0; i < s.length(); i++) { h = (h ^ s.charAt(i)) * 0x01000193L; h &= 0xFFFFFFFFL; }
int id = (int) (h & 0x7FFFFFFFL);
```

**三种读法只有第一种对**。拿 `任务🔔|1700000000000` 这一条量：逐 UTF-16 code unit = **691723928**（要的数字）/
`message.toByteArray()` 的 UTF-8 字节 = 1340541604（错）/ `codePoints()` 的码位 = 435969983（错，🔔 是代理对）。
这张表里那三条非 ASCII 向量存在的**唯一理由**就是分辨这三种读法 —— 全 ASCII 的输入两种读法逐字同值，
一份"全绿的向量表"照样可能两侧算出不同 id，而 `notificationId` 就是通知的去重键。

## 5. 改过这里要跑什么

| 改了什么 | 跑哪一把 |
| --- | --- |
| `TuporSecureStorePlugin.java`、`MainActivity.java`、`apps/web/src/lib/secure-store.ts` | `npm run smoke:secure-store`（6 格） |
| `TuporDeepLinkPlugin.java`、清单里的 intent 过滤器、`apps/web/src/lib/native-login.ts` 或 `main.ts` 的原生装配 | `npm run smoke:deeplink`（8 格） |
| 上面两类的任一**加上**服务器那一跳（`apps/server` 的 sso / native、CORS、`VITE_API_BASE`） | `npm run smoke:device-session`（7 格；要设备 + `TUPOR_JDK_HOME` + 端口 4510 空闲） |
| `TodayWidgetProvider.java`、`res/layout/widget_today*.xml`、`res/xml/widget_today_info.xml`、清单的 `<receiver>`，或写出侧 `apps/web/src/lib/widget-snapshot.ts`、`stores/data.ts` 轮末链尾、任务深链路由（`native-login.ts` 的 task 分岔与 `main.ts` 的 `applyTaskLink`） | `npm run smoke:widget`（9 格；设备 + `TUPOR_JDK_HOME` + 端口 4512 空闲，`TUPOR_WIDGET_API_PORT` 可改数会重构 apk） |

## 6. 今日小组件（Task 26c，R-P3-1 的裁决形状）

小组件是**另一个进程**，读不到 WebView 的 IndexedDB。裁决：JS 在每轮同步末尾把投影写成
`files/widget-snapshot.json`（`@capacitor/filesystem`，先 tmp 再 rename；目录 = `Directory.Data`，
Android 实测落 `context.getFilesDir()`），原生侧**只读**那一份：

- `TodayWidgetProvider.java` 不许重算"今天"（不碰 Calendar、不按 `due_at` 自己筛、不按设备时区排任何东西）——
  "今天"的口径只有一份，在 `packages/core`（日界按**账号时区**）。本机模拟器设备时区是 `GMT`，
  照设备时区现算的那天，用户看见的是"昨天逾期那几条凭空不见"。
- 条数由那份文件决定（`WIDGET_TODAY_LIMIT` 只管写出侧截不截，原生侧没有第二个数）；
  渲染是竖向 `LinearLayout` 逐行 `addView`（不用 `ListView` + `RemoteViewsService`，收益不成比例）。
- 三种降级都不许崩：文件不存在 / JSON 不合法 / `today` 空 ⇒ "打开 Tupor 同步一次"（空数组多说一句
  "今天没有到期"，不画旧缓存、不假装同步过）。
- 每行点击 ⇒ `PendingIntent`（`FLAG_IMMUTABLE`）到 `tupor://task/<id>`，manifest 的 VIEW 过滤器
  把这条深链送回 `MainActivity` → JS 路由到那条任务所在的清单屏并标出那一行。
- 取证日志：`adb logcat -s TuporWidget` 打 字节数 / 条数 / 逐行 id / 第一行点击 URI —— 这是
  `npm run smoke:widget` 的读法（**断内容不断体积**）。
- **已知边界（两条，都写实话）**：① 刷新时机只有系统周期（30 分钟）与宿主触发 —— 同步刚完成小组件
  不会立刻新（26b 报告 §8-1，主动广播那一步没落）；② 登出删掉那份文件后，屏上画面停在旧
  `RemoteViews` 直到下一次刷新（同一族的已知边界）。③ 计划 Task 26 Step 4 那条
  `am broadcast android.appwidget.action.APPWIDGET_UPDATE` 在 API 34 上是**受保护广播，adb shell 发不出去**
  （`SecurityException ... from unknown caller`）—— 常设工具用 receiver 上的自有动作
  `top.wildcreator.tupor.action.REFRESH_WIDGET` 触发**同一条 onUpdate**，判据一字未松（细节见
  `tools/smoke-widget.mjs` 文件头与 26c 报告"任务书订正"）。

**判据是断内容不断体积**：核对产物要看 `assets/public/assets/*.js` 里有没有 `TuporDeepLink` 与那句中文错误串，
不要只看 apk 多大 —— `dfdef6d` 那句"仓库自己打出第一份 apk"就是被这条推翻的（当时 `webDir` 里只有手搭的占位页，
打开是空白页，而判据只核了"存在且 > 3MB"）。三把冒烟缺设备或缺 apk 都**大声非 0 并给下一步**，绝不 skip 成绿。

凭证（2026-10-10 本机 `emulator-5554`，API 34）：三把全绿，apk `9,068,449` 字节，桥里 **8 枚插件**
（`CapacitorCookies, CapacitorHttp, Filesystem, LocalNotifications, SystemBars, TuporDeepLink, TuporSecureStore, WebView`）。

## 7. Task 25（端上闹钟）开工前必须知道的一条

**2026-12-16 订正**：本节原来写"源清单只声明了 `INTERNET`，`POST_NOTIFICATIONS` 与
`SCHEDULE_EXACT_ALARM` 只是由 `@capacitor/local-notifications` 带进 merged manifest" ——
那句话已经过期。现在源清单（`AndroidManifest.xml`）**显式声明三枚**：
`INTERNET` / `POST_NOTIFICATIONS` / `SCHEDULE_EXACT_ALARM`，外加 2026-12-16 加的
`READ_CALENDAR` / `WRITE_CALENDAR`（系统日历）。显式声明的理由写在清单那段注释里：
插件哪天不带着权限走了（升级、换插件、`cap sync` 没跑），merged manifest 就静默少权限，
而装机版的症状是"到点了什么也不响"。

仍然有效的那一半：无头模拟器上 `requestPermissions()` 永远 pending，夹具必须先
`pm grant <包名> android.permission.POST_NOTIFICATIONS` + `appops set <包名> SCHEDULE_EXACT_ALARM allow`，
否则会得出"通知功能坏了"的假结论。`@capacitor/local-notifications` 的 API 名一律读
`node_modules/@capacitor/local-notifications/definitions/*.d.ts`（`pending()` 在 8.3.1 上就不存在）。

## 8. 系统日历（2026-12-16，CalDAV / Nextcloud）

**分工先说清**：Nextcloud 的登录、CalDAV 的发现与传输、ETag 冲突、iCalendar 解析，全归 **DAVx⁵**。
它把 Nextcloud 日历同步进 Android 的 `CalendarContract`；`TuporCalendarPlugin` 只读写 `CalendarContract`。
所以 Tupor **不写 CalDAV 客户端、不存 Nextcloud 密码、不碰第三方 SDK**。

用户侧的两步：① 在 DAVx⁵ 里登录 Nextcloud 账号、勾上要同步的日历；② 在 Tupor 设置页允许日历权限。

- **写**：`insertEvent` / `updateEvent` / `deleteEvent` 直接改 `CalendarContract.Events`。
  DAVx⁵ 会把本应用写入的行当成新事件推上 Nextcloud（`_SYNC_ID` 留空即可，**不写 `DIRTY`** ——
  那是同步适配器的私有列，改它等于伪造同步状态）。
- **读**：`listEvents({from, to})` 按 `DTSTART` 取半开区间内的行，带回 `UID_2445` 作为身份。
  JS 侧 `lib/calendar-sync.ts` 拿 `uid` 做 LWW 合并，`lib/calendar-bridge.ts` 只做插件调用。
- **提醒**：写 `CalendarContract.Reminders`（`MINUTES` = 提前量，0 = 开始时），
  到点是**系统日历 App** 在响。这正好补上第 6 节那条已知边界 —— Tupor 自己被 ROM 杀掉之后，
  它用 `AlarmManager` 排的闹钟会跟着没，而系统日历是系统级应用，不会被同一个理由杀掉。
- **三条"不许"**（写在 `TuporCalendarPlugin.java` 文件头）：不写只读日历；不在 `Events` 上改
  `_SYNC_ID` / `DIRTY`；不读 `CalendarContract` 之外的东西（没有 `READ_CONTACTS`、没有存储权限）。

**本机未验**（照实写）：`CalendarContract` 的读写只在有 DAVx⁵ + 真 Nextcloud 的设备上才有意义，
而本机 `adb devices` 为空、也没有 Nextcloud 账号。所以这一族**没有任何设备级凭证** ——
`npm run smoke:android` 里没有对应格子，`packages/core/test/events.test.ts` 与
`apps/web/test/calendar-sync.test.ts` 验的是纯函数那一半（日键分桶、LWW 合并、写回判据）。
第一次在真机上跑时，请把"设置页允许权限 → 立即同步 → 日历屏看见 Nextcloud 的会 → 到点系统日历弹出"
这四步的结果回填到本节。
