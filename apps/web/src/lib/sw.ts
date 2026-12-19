import { inNativeShell } from './native.js'

/**
 * SW 注册（Task 32）+ apk 里那份离线缓存的清理（P3 批5 / R-P3-Z2）。
 *
 * 三道门都放在**本模块内部**，而不是 `main.ts` 的调用点（R42-2）：门放在调用点就等于没门 ——
 * 它只能被人工检查覆盖，`lib/sw.ts` 自己的用例测不到，"dev 别装 SW"与"原生壳里别装 SW"这两件事从此没人证明。
 *
 *  ① `import.meta.env.PROD`：dev 不注册。用户就是拿 `http://localhost:5173/` 看这个应用的，
 *     装了 SW 之后 stale 的外壳与 assets 会把「改了代码刷新看不到」变成常态，
 *     而 vite 的 HMR 与 SW 抢 `/index.html` 是经典事故。
 *  ② 这台浏览器到底有没有可用的 `serviceWorker.register`：认的是**值**而不是 `'in'`。
 *     jsdom 里 `Object.defineProperty(navigator, 'serviceWorker', { value: undefined })` 之后
 *     `'serviceWorker' in navigator` 仍然是真（测试的桩就是这么设计的，R42-7④），
 *     只判 `'in'` 会一路走到 `navigator.serviceWorker.register(...)` 并抛 TypeError。
 *  ③ 原生壳（P2 桌面 / P3 apk）里**一次都不注册**：桌面按 `inNativeShell()` 早退，
 *     apk 还要把上一版代码留下的那一份**注销掉**（见 `unregisterStaleRegistrations()` 那一段；
 *     判据与设备实测在 `.superpowers/sdd/2026-10-05-tupor-p3/reverify-2026-10-10.md` §3 的 R-P3-Z2）。
 *
 * 这道门**只有这一处**：`main.ts:140` 那句 `void registerServiceWorker()` 照旧不分平台
 * （与 R42-2 同一理由 —— 调用点上的门测不到），装配层也不补第二道。
 */
import { isNativePlatform } from './secure-store.js'

export async function registerServiceWorker(): Promise<void> {
  // 真值判断而不是 `=== true`：这里不想把"env 一定是布尔"当成前提（vite 的生产构建会把这个表达式内联成
  // 字面量，别的 runner 未必）。**注意别把它读成"测试里拿到的是字符串"**——实测在 vitest 下
  // `vi.stubEnv('PROD', true)` 之后 `import.meta.env.PROD` 就是布尔 `true`，所以写成 `=== true` 这些用例
  // 照样全绿（控制器的变异 N6 就是这么证的：这一格没有任何用例能区分两种写法）。
  if (!import.meta.env.PROD) return
  // ③ 原生壳（P2 桌面、P3 apk）里不注册。这一道门不是"没必要所以关掉"，是实测出来的：
  //    `app://tupor` 是注册了 `serviceWorker` 的（spec §2 M3），而 apk 那边同样"注册会成功"（P3 台账 §二 T2）。
  //    注册成功的后果是本地协议下再套一层 precache/拦截：整站文件本来就在磁盘上，缓存只是多一道会过期的真相源。
  if (inNativeShell()) return
  const container = navigator.serviceWorker
  if (container === undefined || typeof container.register !== 'function') {
    console.warn('这台浏览器不支持 Service Worker，离线外壳不启用（不影响在线使用）')
    return
  }
  // 原生分支排在 `register` 之前、却排在②之后：②问的是"这台 WebView 到底有没有 SW 那套 API"，
  // 没有就一句 warn 收工（这时 `getRegistrations` 同样不可用，硬走原生分支只是把 warn 换成 error）。
  if (isNativePlatform()) {
    await unregisterStaleRegistrations(container)
    return
  }
  try {
    await container.register('/sw.js', { scope: '/' })
  } catch (e: unknown) {
    // 注册失败不许冒出去：安装失败不该拖垮挂载，现场只留一句可查的 warn。
    console.warn('Service Worker 注册失败（不影响使用）：', e)
  }
}

/**
 * apk 那一侧：把**已经注册上的那一份**注销掉（R-P3-Z2 的第 2 条，缺它整条判据就没牙）。
 *
 * 为什么这里不是"早退就算了"（台账 §二 T2 那句"二选一不许含糊"的两半）：
 * 2026-10-10 控制器在同一台模拟器（Android 14 / WebView Chrome/153）经 CDP 现量
 * `navigator.serviceWorker.getRegistrations()` 回的是 `["https://localhost/"]` —— 旧版代码**真的注册上了**。
 * 只加"不再注册"对**已有安装**什么都不发生：那份旧 SW 会继续从 CacheStorage 交出**上一版**的
 * `index.html` 与懒加载块，症状是"升级了应用界面还是旧的，清数据才好"。所以注销是本刀的正面一半，
 * 负向那半（一次 `register` 都不发生）单独存在时与"我压根没实现注销"读起来一模一样。
 *
 * 为什么这道原生门与 `alarms.ts` / `widget-snapshot.ts` 那两处**不**是一回事（任务书点名要说清的差别）：
 * 那两处判的是「能力只存在于原生」—— 那两座桥（`LocalNotifications` / `Filesystem`）在浏览器里根本不在，
 * 非原生早退是**能力判据**，所以它们各自在自己的入口设一道，别人再补就是第二份真相。
 * 这里判的是「能力存在但不该用」—— Service Worker 在 apk 的 WebView 里完全能用（上面那句实测就是证据），
 * 我们只是不想要它：安装包的静态资源本来就在包里（Capacitor 把 `assets/public` 伺服在 `https://localhost`），
 * 那份缓存的**离线价值是零**，换来的全是跨包版本的陈旧缓存。既然是"不该用"，光挡住新的一份不够，
 * 还得把设备上已经躺着的那一份收掉 —— 这就是它比"早退"多出来的那一脚。
 *
 * 三条口径与本仓其它原生分支一致：
 * - **不新开定时器、不挡挂载**：只有 `main.ts` 挂载之后那一句 `void registerServiceWorker()` 会走到这里；
 * - **失败不冒出去**：`main.ts:140` 那一脚没有 `.catch`，冒出去就是一条未处理拒绝；这里接住，
 *   只留一句点名「离线缓存」的中文（与 `logAlarmFailure` / `logOutboxFailure` 同一口径）。
 *   现场读起来是"升级后可能还是旧界面"，而不是一串堆栈。
 * - **幂等、下一趟还会再试**：每一趟原生冷启都重新读一遍名单，注销掉的那一份下次读就是空的。
 *   中途失败（比如整份循环里某一条抛）就停在手里那一条，下一趟从名单里再取一次 ——
 *   这里**不**逐条吞异常继续：一条 poisonous 的 registration 挡住后面时，宁可留一句可查的中文，
 *   也不要一句都不说地把"还剩几条旧的"这件事藏起来。
 *
 * 设备级那一格（apk 里 `getRegistrations()` 应当回空名单）不在本刀：它要到批5 那把常设工具
 * `tools/smoke-android.mjs` 里现量（计划见 reverify §3 第 5 条），本仓的用例只到 jsdom 的桩这一层。
 */
async function unregisterStaleRegistrations(container: ServiceWorkerContainer): Promise<void> {
  try {
    const stale = await container.getRegistrations()
    for (const registration of stale) await registration.unregister()
  } catch (e: unknown) {
    console.error('原生安装包里的旧离线缓存没注销掉，升级后界面可能还是上一版的（这一趟不影响使用，下一趟冷启动会再试一次）：', e)
  }
}
