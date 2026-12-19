// `smoke-android`（Task 28）那张名单的**纯**模块：格 id、每格由哪把工具/哪段输出证明、缺前置时的判据。
//
// 为什么抽出来（计划 R-P3-ZZ-3）：`smoke-android` 是一台**编排器**，它按顺序 spawn 批4 那五把设备工具
// （apk-install 走 `webview-cdp.mjs` 的 `requireDevice`），自己只补 ZZ-1 那五格真空白。可"名单对不对"
// 这件事 —— 少一格、改一名、把某把工具从名单删掉、缺前置时那五句下一步是不是各说各话 —— 全能在没有设备
// 的机器上先钉死。照 `tools/deeplink-link.mjs` 那一手：把纯逻辑抽成可 import 的模块，设备侧只留调用，
// 于是"没有设备也能校形状"这一格真存在（对照用例：`apps/server/test/smoke-android-grids.test.ts`）。
//
// 三条纪律，每条都点得出受害者：
//  · 本模块**不 import 任何 adb / 设备 / 服务器**（连 `webview-cdp.mjs` 都不引）—— 它必须能在任何机器上 import。
//    `preconditionFailures` 也是纯的：它只把调用方现取的四个事实（设备数 / apk 在不在 / JDK 给没给 / 端口占没占）
//    折成 code + 下一步，不 exec、不 print、不 process.exit。
//  · `GRIDS` 是**有序**数组，编排器按它 spawn；顺序乱了就是 alarms / device-session / widget 那三把
//    抢同一枚构建期烤好的端口。用例 A 逐字钉这份顺序。
//  · 每格 `evidence` 是**一句"要在那把工具的输出里读到什么"**，不是"符合预期"。
//
// `apk-install` 那一格的 `cmd: null` —— 它不 spawn 任何冒烟，编排器自己调 `requireDevice(pkg)` 并把
// 它打印的 `serial` 与 `apkSize` 当凭证（R-P3-ZZ-1：apk 存在 / 装得上早已是 `requireDevice` 的常设判据）。

/**
 * 十一格：6 格 `kind:'tool'` 交已有工具证明 + 5 格 `kind:'native'` 本刀实现。
 * （计划正文那句"八格"被 R-P3-ZZ-1 换掉了：那六格早已是常设工具，重抄一遍必漂。）
 * 每格 `{ id, title, kind, tool, cmd, evidence }`。
 */
export const GRIDS = [
  {
    id: 'apk-install',
    title: 'debug apk 在盘上且装得上（install -r）',
    kind: 'tool',
    tool: 'tools/webview-cdp.mjs',
    cmd: null,
    evidence: 'requireDevice 打印的 serial 与 apkSize 两枚读数（缺 apk / 缺设备时它自己 die 并给构建命令）',
  },
  {
    id: 'secure-store',
    title: 'Keystore 真机读写：磁盘读不出 token 明文且冷启还在',
    kind: 'tool',
    tool: 'tools/smoke-secure-store.mjs',
    cmd: 'npm run smoke:secure-store',
    evidence: '那把工具自打的 `✓ 3` 行（值与键名都读不出明文、带阳性对照）与末行 `OK  TuporSecureStore 真机冒烟通过`',
  },
  {
    id: 'deeplink',
    title: '深链换 token：这台设备那枚编号端到端落进 Keystore 且用过即作废',
    kind: 'tool',
    tool: 'tools/smoke-deeplink.mjs',
    cmd: 'npm run smoke:deeplink',
    evidence: '那把工具自打的 `✓ 8`（两枚凭据经应用 JS 落进 Keystore、磁盘读不出明文、编号已作废）与 `✓ 9`（陌生编号整条丢弃）',
  },
  {
    id: 'device-session',
    title: '整条登录链：带真 token 真打到服务器并走到 /today，冷启仍拉回那条任务',
    kind: 'tool',
    tool: 'tools/smoke-device-session.mjs',
    cmd: 'npm run smoke:device-session',
    evidence: '那把工具自打的 `✓ 4`（只存在于服务器那条任务在设备清单屏显出来）与 `✓ 7`（服务器侧 sessions/tasks 对账）',
  },
  {
    id: 'alarms',
    title: '端上闹钟：排进系统且到点真弹（id = notificationId 派生那枚）',
    kind: 'tool',
    tool: 'tools/smoke-alarms.mjs',
    cmd: 'npm run smoke:alarms',
    evidence: '那把工具自打的 `✓ 5`（NotificationRecord(pkg=… id=…) 在系统里、id 是 notificationId 派生那枚）与 `✓ 3`（origWhen==remind_at、window=0）',
  },
  {
    id: 'widget',
    title: '小组件跨进程只读那份快照：条数与逐行 id 与文件相等（R-P3-1 验收格）',
    kind: 'tool',
    tool: 'tools/smoke-widget.mjs',
    cmd: 'npm run smoke:widget',
    evidence: '那把工具自打的 `✓ 3`（logcat 的 TuporWidget 行 today=/ids= 与文件逐字符一致）与 `✓ 2`（snapshot.timezone=账号时区）',
  },
  {
    id: 'offline-write',
    title: '断网也能记：离线冷启新建一条，恢复网络后服务器库真有那一行',
    kind: 'native',
    tool: null,
    cmd: null,
    evidence: '断网 force-stop 冷启后界面仍显示那条且 IndexedDB 有它；恢复网络同步一轮后 `SELECT` 服务器库读得到那一行（spec §1「断网也能记」）',
  },
  {
    id: 'share-send',
    title: '分享建任务：SEND intent 落进 outbox，确认后清单多一行且服务器多一行',
    kind: 'native',
    tool: null,
    cmd: null,
    evidence: 'run-as cat 那份 outbox 追加一条且字段名与 core 的 ShareOutboxEntry 逐字同；确认屏出现→点确认后清单多一行、settle 后服务器库多一行',
  },
  {
    id: 'upgrade-first-frame',
    title: '跨版本升级安装后的第一帧：注销旧 SW 且首屏有内容',
    kind: 'native',
    tool: null,
    cmd: null,
    evidence: '盘上当前 apk `install -r -d`（保留数据）两次后冷启，`getRegistrations()` 长度为 0 且 `document.body.innerText` 非空（R-P3-Z2 手工实测的常设化）',
  },
  {
    id: 'timezone-on-device',
    title: '时区在真机上：设备读数不被认可那句出现、可改、改完小组件快照 timezone 跟着变',
    kind: 'native',
    tool: null,
    cmd: null,
    evidence: '设置页那句「不被认可是时区名」出现（设备 GMT/`+00:00` vs 账号时区）→ 改账号时区 → `files/widget-snapshot.json` 里的 timezone 跟着变',
  },
  {
    id: 'no-vendor-kit',
    title: '反向钉住"一个厂商 Kit 都没接"（ZZ-5：读产物，不读配置）',
    kind: 'native',
    tool: null,
    cmd: null,
    evidence: '这一次构建的 merged manifest 与 apps/android/android/app/build.gradle 的依赖名单都不含 VENDOR_PUSH_MARKERS 里任何一枚（判据写"产物里没有"）',
  },
]

/** id 名单（用例 A 逐字钉这份顺序）。 */
export const GRID_IDS = GRIDS.map((g) => g.id)

/**
 * "这把工具真的接了设备"的行形状：从 `./webview-cdp.mjs` import 了 `requireDevice`。
 * **必须**是这个行形状而不是裸 `requireDevice(` —— `tools/deeplink-link.mjs:3` 那句命中在注释里（R-P3-ZZ-3）。
 */
export const TOOL_IMPORT_SHAPE = /^import \{[^}]*\brequireDevice\b[^}]*\} from '\.\/webview-cdp\.mjs'/m

/** 一把工具的源码文本是不是"接了设备的那把"。 */
export function isDeviceTool(text) {
  return TOOL_IMPORT_SHAPE.test(text)
}

/**
 * 反向钉"没有厂商推送 Kit"的包名前缀（ZZ-5）。`firebase` 那枚是因为 Capacitor 的可选插件包名会引进来，
 * 判据要能挡住"顺手接了个 FCM"。
 */
export const VENDOR_PUSH_MARKERS = [
  'com.huawei.',
  'com.xiaomi.',
  'com.oppo.',
  'com.vivo.',
  'com.meizu.',
  'com.google.firebase.',
  // 下面两枚是 FCM 真正落在产物里的形状（2026-10-11 在这一次构建的 merged manifest 与四份 gradle 里现量为 0）。
  // 只钉 `com.google.firebase.` 是不够的：`app/build.gradle` 那段 `if (servicesJSON.text) apply plugin: …google-services…`
  // 一旦被 `google-services.json` 触发，落进 manifest 的是 **gms/c2dm 的 service、permission 与 meta-data**，
  // 而 Firebase 那个包名可能只出现在依赖里 —— 设备侧那一格读的是产物，所以两枚都得在名单上。
  'com.google.android.gms',
  'com.google.android.c2dm',
]

/**
 * 缺前置时的判据（纯：不 exec、不 print、不 exit）。调用方现取四个事实喂进来，这里只折成
 * `{ code, nextSteps }` 清单（全绿就是 `[]`）。五个 code 的下一步首句两两互不相同（出口判据之一），
 * `port-busy` 那句必须点出"端口是构建期烤进产物"（照 `native-stack.mjs` 的 `requireFreePort` 口径）。
 * @param {{ listedDevices: number, apkExists: boolean, jdkSet: boolean, portBusy: boolean }} facts
 */
export function preconditionFailures(facts) {
  const failures = []
  if (facts.listedDevices === 0) {
    failures.push({
      code: 'no-device',
      nextSteps: [
        '一台 adb 设备都没连上（`adb devices` 空）。这台工具不管 AVD 生命周期（R-P3-ZZ-2），它只认那台长期共享设备。',
        '  起它（本机实测可用那条，别加 -qemu -enable-kvm，这台是 WHPX）：',
        '  "%LOCALAPPDATA%\\Android\\Sdk\\emulator\\emulator.exe" -avd Medium_Phone -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect',
      ],
    })
  } else if (facts.listedDevices > 1) {
    failures.push({
      code: 'multi-device',
      nextSteps: [
        `adb devices 里有 ${String(facts.listedDevices)} 台 device 状态的机器 —— 请关掉多余的再跑，或设 TUPOR_SERIAL=<序列号> 指定一台。`,
        '（`requireDevice` 现在按 `pickDeviceSerial` 取舍：多设备且未指定就非 0 退出，不再盲取 `listed[0]`——D4 于 2026-12-19 修；这道前置仍保留，为的是在 spawn 任何一把工具**之前**就给出完整下一步。）',
      ],
    })
  }
  if (!facts.apkExists) {
    failures.push({
      code: 'no-apk',
      nextSteps: [
        '盘上没有 debug apk（apps/android/android/app/build/outputs/apk/debug/app-debug.apk）。native 那五格装的就是这一枚产物。',
        '  先构它（构建 JVM 必须 21，两个都要给 JAVA_HOME 与 -Dorg.gradle.java.home）：',
        '  cd apps/android/android && JAVA_HOME=<JDK21> ./gradlew assembleDebug -Dorg.gradle.java.home=<JDK21>',
      ],
    })
  }
  if (!facts.jdkSet) {
    failures.push({
      code: 'no-jdk',
      nextSteps: [
        '构 apk 的 JDK 21 没给：TUPOR_JDK_HOME 与 JAVA_HOME 都是空的。',
        '  设 TUPOR_JDK_HOME=<JDK21 目录>（与 `npm -w @tupor/android run apk` 同一枚变量），或给 JAVA_HOME；绝对路径不进仓。',
      ],
    })
  }
  if (facts.portBusy) {
    failures.push({
      code: 'port-busy',
      nextSteps: [
        '端口 4510 已经被别的东西占着。这个端口**不能**向系统要：`VITE_API_BASE` 是构建期烤进产物的，换个数就和盘上那份产物不是同一个地址。',
        '  要么把占着它的东西停掉，要么 `TUPOR_DEVICE_API_PORT=<端口> npm run smoke:android`（会重新构一份 apk）。',
      ],
    })
  }
  return failures
}
