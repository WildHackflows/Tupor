import { createApp, watch } from 'vue'
import './styles/tokens.css'
import './styles/base.css'
import './styles/theme.css'
import App from './App.vue'
import { router } from './router.js'
import { consumeSsoCode, setExchange } from './lib/sso.js'
import { nowStamp } from './lib/clock.js'
import { registerServiceWorker } from './lib/sw.js'
import { offlineBoot } from './lib/last-user.js'
import { startWindowSyncHooks, wire } from './lib/wire.js'
import { setHandoffHandler, setTaskLinkHandler, startNativeLogin, taskLinkTarget, useNativeDeepLink } from './lib/native-login.js'
import { isNativePlatform, loadIntoMemory, useNativeSecureStore } from './lib/secure-store.js'
import { syncScheduledAlarms, useNativeLocalNotifications } from './lib/alarms.js'
import { desktopFacade } from './lib/native.js'
import { markReminderNotified, reminderInput, setClock, state, syncDesktopReminders } from './stores/data.js'
import { drainShareOutbox, pendingShares } from './lib/share-outbox.js'
import { bindUnifiedPush } from './lib/unified-push.js'
import { highlightTask, queueQuickAdd } from './stores/ui.js'
import { engine } from './stores/sync.js'
import { exchangeCode, probe, requireUserId, session } from './stores/session.js'

/**
 * 装配层（Task 25 的第二段接线）。顺序是刻意的：**发现 → 探身份 → 装配 → 挂载**，
 * `wire()` 必须在 `app.mount()` 之前 await 完，否则 Task 34 的登录用例会在同一轮里闪一次空态。
 *
 * **整段装配必须住在这个函数里，不许摊回模块顶层**（Task 34 的 e2e 在真 Chromium 里撞出来的）：
 * 生产构建把 `stores/**` 与 `router.ts` 打进入口 chunk，而每个懒加载的路由块（`LoginView-*.js`）
 * 第一行就是 `import{...}from"./index-<hash>.js"` —— **懒块反向 import 入口 chunk**。
 * 于是只要入口带 top-level await（原来那两处：`await probe()` 与 `await router.isReady()`），
 * 入口的 module record 就还挂在"正在求值"上：`isReady()` 等首次导航，导航等 `import()` 的懒块，
 * 懒块等入口求值完成 —— **三方成一个环，谁也不落地，且一声不响**：没有异常、没有 console.error、
 * `#app` 永远是空的，整站白屏。vite dev 不切块、jsdom 单测走 `createMemoryHistory()` 且从不加载
 * 构建产物，所以这两条通路都看不见（Task 34 报告 §2 的那条生产级缺陷）。
 * 把 await 挪进函数调用里，入口模块立刻完成求值，环就断了 —— 顺序与语义一个字没改。
 */
async function bootstrap(): Promise<void> {
  // 时钟只有一个源（R33-8）：写入戳、`state.now`、外壳的分钟级走针读的都是 `lib/clock.ts` 那一个函数。
  // 生产不换源（`lib/clock.ts` 默认就是墙上时钟），`setNowSource` 只给测试用；这里要做的只有把这一个
  // 读数接到数据装配层的时钟插槽上，别让 `reload()` 与走针各读各的。
  setClock(nowStamp)

  // 原生支路（P3 批4）：**必须在第一次 `probe()` 之前**把两座桥装上、把 Keystore 里的凭据灌进内存镜像。
  // 顺序错了的症状很难查：core 的 `authToken()` 是同步读点（`packages/core/src/api/client.ts:32`），
  // 镜像没灌上就等于每个请求都不带凭据 —— 界面上"登录过了"，网络上一路 401。
  // 这一段失败不许把挂载挡掉：桥不在（插件没注册）或密钥库打不开（设备还没解锁过一次）时，
  // 正确行为是停在登录屏并让用户看得见那句话，而不是换个地方把凭据存起来。
  await initNativeSession()

  // 登录链路的真实现注入（R34-5）：兑换走 stores/session.ts 的 exchangeCode，凭据留在 httpOnly cookie 里。
  // 「本次会话首次登录」的装配也在这一格里 —— 用户点下确认之后，外壳要带着引擎与数据出现，不能是空屏。
  //
  // 最后那一脚 `router.replace` 是 Task 34 的 e2e 撞出来的第二格（第一格是白屏死锁）：
  // `confirmPendingLogin()` 清地址栏用的是 `history.replaceState`，而 vue-router 认的是**它自己发起的
  // 导航**，浏览器地址栏被旁路改掉它不会知道。于是兑换成功后：外壳出现了（`isPublicShell()` 已经是假），
  // 但 `RouterView` 还停在 `/auth/callback` 那条记录上渲染着登录页 —— 用户眼前是"登录按钮还在那儿"，
  // 再点一次就白跑一趟认证中心。jsdom 那批用例走的是 `createMemoryHistory()`，地址栏与路由本来就是两套
  // 各走各的，看不见这一格；只有真浏览器 + 真导航才看得见。
  // 排在兑换成功之后：失败时 `exchangeCode` 已经抛出去，这里不该把用户带走。
  const bindPush = (): void => {
    if (!isNativePlatform()) return
    void bindUnifiedPush().catch((e: unknown) => { console.error('UnifiedPush 自动绑定失败（下次打开 App 或进手机页再试）：', e) })
  }

  setExchange(async (code) => {
    await exchangeCode(code)
    await wire(requireUserId())
    bindPush()
    const where = `${location.pathname}${location.search}`
    if (router.currentRoute.value.fullPath !== where) await router.replace(where)
  })

  // 挂载之前先把回调带来的授权码找出来：只发现、不消费（R34-4），
  // 消费由登录页上用户那一下点击触发。先跑这一步，登录页第一帧才问得出那句话。
  consumeSsoCode()

  // 在线/离线/回到前台这三条线接到引擎上（`focus` 那一条会看 `blocked`，R35-5）。
  startWindowSyncHooks()

  const found = await probe().catch((e: unknown): false => {
    console.error('身份探测失败（服务器不可达？），界面停在「正在载入…」：', e)
    return false
  })
  // `offlineBoot.on` 是 R45-2② 那一支的落地位：`probe()` 连服务器都没问到，就按上一次确认过的身份
  // 恢复了状态（`expired`）并把那条库立了起来。引擎与数据装载仍然走 `wire()` —— 少这一步的话
  // "离线也能读写"是有的，"恢复网络之后同步跟上"就没有了（e2e ⑦ 断的正是后半句）。
  // 抛出去的那一支（本机从没记过身份）仍然是 `found=false` + `offlineBoot.on=false` → 公开壳 → `/login`。
  if (found || offlineBoot.on) { await wire(requireUserId()).catch(logAssemblyFailure); bindPush() }

  const app = createApp(App)
  app.use(router)
  await router.isReady()
  // 兜住"probe 之后才登录成功"的竞态：兑换那一下点击自己会 wire，走到这里还没有引擎才补一次。
  if (session.state === 'authed' && !engine()) await wire(requireUserId()).catch(logAssemblyFailure)
  app.mount('#app')

  // 冷启动把端上闹钟先排一遍（Task 25b 接上、Task 25c 定口径）：这一脚是**兜底第一脚**，不是那句文案的兑现处。
  //
  // 兑现"其它设备上新增的提醒会在**下次打开应用时**排好"（spec §7.1 下界第 ② 条）的是
  // `stores/data.ts` 那条轮末观察者**链尾**的那一刀 —— 落在 `wire()` 之后立刻是不够的，真机
  // `npm run smoke:alarms` 的格⑧ 就是这么红出来的：那一刻第一轮的 `pull` 还没把服务器那条提醒写进本地库，
  // `reminderInput()` 交出去的是空视图 ⇒ 排了 0 条。判据换成后果（"最终真排出去 ≥1 条、id 是
  // `notificationId(task_id, remind_at)`、且排程那一刻视图里已经有那条"）写在
  // `apps/web/test/round-end-alarms.test.ts`，那条文件的第一格钉的就是"第一脚 0 条 + 轮末补上"这一整串。
  //
  // 那这一脚为什么还留着（三件都有名字）：
  // ① 它覆盖的是轮末那一刀**覆盖不到**的那一支 —— 离线冷启动 / `probe()` 连服务器都没问到 / 这一轮根本没落地，
  //    而本地库里躺着上一次同步好的行：少这一脚，那些提醒到点不响，且没有任何一轮会来补。
  // ② 与轮末那一刀同时生效不会排两遍：差集与 id 派生都住在 `alarms.ts`（`apps/web/test/alarms.test.ts`
  //    「冷启动第二次不重复排同一批」钉着），同一枚 id 在 Android 那边只会覆盖自己。
  // ③ 摘掉它就得同时摘掉 `cold-start-alarms.test.ts` 那四条既有判据（次数、顺序、失败不挡挂载、传的是
  //    `reminderInput()`），那是"改弱既有断言"，本仓禁止。
  //
  // 落在 `wire()` 之后仍然是**必须**而不是偏好：排程读的是本地库（`lib/alarms.ts` 里 `currentAdapter()` 为 null
  // 就 `throw notReady()`），而库是上面那两行 `wire()` 装起来的。实施书写的字面位置（`initNativeSession()`
  // 那一格）在 `probe()` 之前，照抄过去就是每次冷启抛一次没人看的异常、界面承诺照样落空。
  // 也**不 `await`**：挂载不许等插件来回，桥不在或密钥库没解锁时那一句走下面的 catch，停在登录屏是可以恢复
  // 的状态，白屏不是（与 `logAssemblyFailure` 同一口径）。这里也不设第二道原生门 —— 那一句在 `alarms.ts` 里。
  void syncScheduledAlarms(reminderInput()).catch(logAlarmFailure)

  // 桌面壳的三座桥（P2 Task 12/13）：小窗文本入队、提醒回执落 `notified_keys`、冷启动排一次通知。
  // 与上面那一脚同一位置、同一口径：库是 `wire()` 装起来的，早于它的调用读到的是一份空视图。
  installDesktopBridges()

  // 冷启动 drain 那一脚（Task 27 / §4 第一件的选择）：**与闹钟同一边、与快照相反**。
  // 快照不要兜底那一脚，因为它是"盘上的持久态 + 读的是视图输入"（R-P3-Y-2，
  // `stores/data.ts` 链尾注释里那段：那一刻的读正是格⑧ 红过的"第一轮 pull 还没落地"）；
  // 闹钟要，因为它排在系统侧、进程被杀就丢（上面那段注释①：离线/没有轮末那一支没人补）。
  // outbox 的条目也躺在盘上（不会丢），但它等的是"有人在场把它摆上确认屏"——
  // 少了这一脚，离线冷启动那一支里分享过来的东西永远没人接（"分享到 Tupor 却什么都没出现"）。
  // 而"接早了"那一族它只**部分**免疫（这一句我改准过：原来写的是"免疫"，那是过度声称）：
  // drain 读的确实是盘上那份文件，不吃视图输入 ⇒ 不会出现"摆出一条不存在的分享"；
  // 但它交给"补划"那道判断的是**此刻的** `state.tasks` —— 冷启动这一刻第一轮 pull 还没落地，
  // 另一台设备刚建好的同一篇**看不见**，于是那条分享会被摆成确认屏而不是被补划。
  // 用户如果在拉回之前按下确认，就会建出第二条 —— 这与 PWA 那条入口离线分享时同一族
  // （本仓的去重一直只看本地视图，不是只看服务器真相），链尾那一刀负责把窗口收窄：
  // 拉回之后同内容的那一条会被补划、不再摆第二屏（判据在 `round-end-share-outbox.test.ts`）。
  // 同样**不 await**：装配层不等插件来回（`logAlarmFailure` 同一口径），门在 `share-outbox.ts` 那一道。
  void drainShareOutbox(state.tasks).catch(logOutboxFailure)

  // 认领表一有东西就自己走到那一屏（与 `applyTaskLink` 同一族"留着请求，机会到了再兑现"的形状）：
  // 受害者是"分享过来了，应用里却没出现确认屏"—— 链尾/兜底填的是数据，导航这一步不填就断在半路。
  // 已经在那一屏就不跳（同一屏内 query 优先、条目会自己换）；anon/未探明时守卫会把它带去登录页，
  // 条目留在认领表里等装配完成（路由守卫 `isPublicShell` 是唯一判据，这里不另写一份）。
  watch(pendingShares, (list): void => {
    if (list.length === 0) return
    if (router.currentRoute.value.path === '/share-target') return
    void router.replace('/share-target')
  })

  // PWA（Task 32）：注册离线外壳。放在挂载之后 —— 注册这件事不该拖慢第一帧，也不该在失败时挡住挂载；
  // 「dev 不注册」那道门在 lib/sw.ts 内部（R42-2），调用点这里不加任何条件，否则它就测不到。
  void registerServiceWorker()
}

/**
 * 桌面壳的三座桥（P2 Task 12/13）：
 * ① `onQuickAddText`：小窗递来的一行文字 → 入队 + 切到今日屏；真正的写入仍由 `QuickAdd.vue` 走主输入口；
 * ② `onReminderFired`：主进程弹完一条 → 写本地 `notified_keys`，并重排一次（下一轮不会重复响）；
 * ③ 冷启动排一次通知（兜底，与闹钟那一脚同一理由：这一轮 pull 还没落地时链尾会补，但离线冷启动没人补）。
 *
 * 只装一次（`desktopBridgesInstalled`）：登录/登出会重新 `wire()`，重复注册同一枚 `ipcRenderer.on`
 * 会让同一个 key 回执写两遍。非桌面壳一次调用都不发生。
 */
let desktopBridgesInstalled = false
function installDesktopBridges(): void {
  const facade = desktopFacade()
  if (facade === null || desktopBridgesInstalled) return
  desktopBridgesInstalled = true
  facade.onQuickAddText?.((payload) => {
    if (typeof payload?.text !== 'string') return
    queueQuickAdd(payload.text)
    // 输入口在今日屏；已经在今日就不跳（同一屏内输入口自己会兑现，见 `QuickAdd.vue` 的 watch）。
    if (router.currentRoute.value.path !== '/today') void router.replace('/today')
  })
  facade.onReminderFired?.((key) => {
    void markReminderNotified(key)
      .then(() => syncDesktopReminders())
      .catch((e: unknown) => {
        console.error('提醒回执没写进 notified_keys（下一条同步还会再响一次这条提醒）：', e)
      })
  })
  // 任务深链（点通知/小组件跳到某条任务）：主进程经 IPC 递来 `{ taskId }`，
  // 与手机端 `tupor://task/<id>` 走同一套 `applyTaskLink` 逻辑（判据与纪律一字不差）。
  facade.onFocusTask?.((payload) => {
    if (typeof payload?.taskId !== 'string') return
    taskLinkTarget.value = payload.taskId
    applyTaskLink()
  })
  void syncDesktopReminders().catch((e: unknown) => {
    console.error('冷启动没能把桌面通知排上（下一轮同步会再试一次）：', e)
  })
}

/**
 * 把一条 `tupor://task/<id>` 的请求兑现成"走到那条任务所在的清单屏并标出那一行"（Task 26c / §3 格 9）。
 *
 * 三条纪律，每条都对应一格用例：
 * ① **任务还没装载就留着请求**，不丢 —— 冷启动那一轮库是空的（`wire()` 之后第一轮 pull 才落库，
 *    与闹钟格⑧ 红过的同一个时刻），当场就跳会落到「清单不存在或已被删除」那一屏；当场就丢则
 *    "点小组件永远没反应"。留着，由 `watch(() => state.tasks, …)` 在任务出现时再兑现。
 * ② **陌生 id / 已删的行不跳** —— 那条深链是外部应用可以伪造的输入面，查不到就当没这回事，
 *    不许把用户带去一块死面板（受害者：被人塞一条链就跳进一个不存在的清单屏）。
 * ③ **落到 `anon`（登出之后）就把请求丢掉** —— 下一个人在同一台手机上点了小组件，
 *    不该被带去上一个人那条任务所在的屏（与 `session.ts` 的 `forgetDeviceSideLeftovers` 同一族残留，
 *    那一族管的是盘上那份，这一格管的是内存里这一笔）。
 *
 * 消费与副作用的顺序：**查到行 → 清 target → 标行 → 跳**。target 先清，是因为 `router.replace` 会
 * 触发 `watch` 重入；不清就把同一笔请求兑两次，第二次带着已高亮的行再跳一次（多此一举且会闪）。
 */
function applyTaskLink(): void {
  const id = taskLinkTarget.value
  if (id === null) return
  if (session.state === 'anon') {
    taskLinkTarget.value = null
    return
  }
  const task = state.tasks.find((t) => t.id === id && t.deleted_at === null)
  if (task === undefined) return
  taskLinkTarget.value = null
  highlightTask(id)
  void router.replace(`/list/${task.list_id}`)
}

/**
 * 装配层的原生分支（P3 批4 / spec §4）。浏览器里走不到这里 —— `isNativePlatform()` 认的是
 * apk 的 WebView 里实测存在的 `window.Capacitor.Plugins`。
 *
 * 五件事，每一件都有自己的失败面：
 * ① 两座桥装上（拿不到就是"原生但插件没注册"，`useNative*` 直接抛中文，**不**降级）；
 * ② `loadIntoMemory()` 把上一次会话的凭据灌进同步读点；
 * ③ `startNativeLogin()`：注册 `openUrl` 监听 + 吃掉冷启动那条深链（吃过就清，也去重）；
 * ④ 给"运行中才回来的深链"装好后续装配 —— 那一条不能等下一次冷启动；
 * ⑤ 任务深链的兑现口（`applyTaskLink` 与两枚 watch，Task 26c）—— 注册排在 ③ 之前。
 *
 * 失败一律 `console.error` 之后继续挂载：停在登录屏是可以恢复的状态，白屏不是。
 */
async function initNativeSession(): Promise<void> {
  if (!isNativePlatform()) return
  try {
    useNativeSecureStore()
    useNativeDeepLink()
    await loadIntoMemory()
    setHandoffHandler(async () => {
      // 运行中收到登录回跳：探身份 → 装配引擎 → 回原路。`wire()` 自己会停掉上一个引擎，
      // 所以这条与冷启动那条主路不会留下两只活引擎。
      const ok = await probe().catch((): false => false)
      if (!ok) return
      await wire(requireUserId()).catch(logAssemblyFailure)
      await router.replace('/today')
    })
    // 任务深链（Task 26c / `tupor://task/<id>`，小组件那一行的点击）：**注册必须排在 `startNativeLogin()` 之前** ——
    // 冷启动 drain 到的那一条就在这一次调用里被消费，晚一步登记，`deliver()` 那一刻 `onTaskLink` 还是 null，
    // 请求只落了 `taskLinkTarget` 而第一时间的兑现没有了（watch 还来不及挂上 —— 症状是"点小组件没反应，
    // 下一次同步才莫名跳一页"）。库这时可能还没装载，`applyTaskLink` 对"还没到"的处理是**留着请求**，
    // 由下面第二枚 watch 在任务真的出现时兑现 —— 与 `ui.ts` 的 `pendingFocusAdd` 同一族形状。
    setTaskLinkHandler(applyTaskLink)
    watch(taskLinkTarget, applyTaskLink)
    watch(() => state.tasks, applyTaskLink)
    await startNativeLogin()
  } catch (e: unknown) {
    console.error('原生登录链路没接上，界面停在登录屏：', e)
  }
  // 第三座桥：`LocalNotifications`（Task 25c 在设备上抓到的格⑧ 第二凶）。
  //
  // **它必须在这里装，而不是等 `/phone-setup` 那一屏**：`lib/alarms.ts` 的 `bridge` 只有一个装配点
  // （`useNativeLocalNotifications()`），25b 之前唯一的调用点在 `views/PhoneSetupView.vue:129`，
  // 而冷启动落在 `/today` —— 那座桥从没被取过，于是后面每一脚 `pluginCall('schedule')` 都当场抛
  // 「LocalNotifications 插件里没有 schedule 这一枚方法」：一条排不出去、`meta` 一格不写，
  // 而界面上唯一的线索只有 `/phone-setup` 那一句"系统里现在还压着 0 条"。
  // 装配层这一行才是那句承诺的起点：`main.ts` 的兜底第一脚与 `stores/data.ts` 轮末那一刀都从这座桥走。
  //
  // **单独一个 try**（不是并进上面那一段）：这座桥坏的是"到点不响"那一格，登录链路坏的是"进不去应用"，
  // 两者不同罪也不同处置。并进去的话，插件没注册会连着把 `loadIntoMemory()` 与 `startNativeLogin()`
  // 一起跳过，而那一句中文（「原生登录链路没接上」）会把人带去查 Keystore 与深链 —— 查错的地方。
  // 处置口径与另外两座桥一样：桥不在就是故障，`console.error` 之后继续挂载（停在能用的界面上
  // 比白屏可恢复），并且**不**在这里补第二道原生门 —— `alarms.ts` 那一侧自己有 `isNativePlatform()`。
  try {
    useNativeLocalNotifications()
  } catch (e: unknown) {
    console.error('端上闹钟那座桥没接上，这一轮排不出去（登录不受影响，去「手机通知」那一屏会再取一次）：', e)
  }
}

/**
 * 装配失败不许把挂载挡掉：本地库或同步引擎没接上，用户仍然看得见已经落库的东西，
 * 只是这一轮的同步与装载停在手里的状态（那句假话「已同步」留给 Task 26+ 用一个错误态来治）。
 */
function logAssemblyFailure(e: unknown): void {
  console.error('同步引擎或本地库装配失败，界面停在已装载的内容上：', e)
}

/**
 * 冷启动排程失败也不许把挂载挡掉（`logAssemblyFailure` 同一口径），但这句话必须看得见：
 * 这一轮没排上就是"到点了什么也不会响"，而界面上唯一的线索是 `/phone-setup` 那一句"系统里现在还压着 N 条"。
 * 下一轮冷启动或那一屏的按钮都会重新做一遍（差集与 id 派生都是幂等的，重排同一枚只会覆盖自己）。
 */
function logAlarmFailure(e: unknown): void {
  console.error('端上闹钟这一轮没排上，到点不会响（下一轮冷启动或「手机通知」那一屏的重排按钮会再试一次）：', e)
}

/**
 * 冷启动 drain 失败也不挡挂载（同一口径），但这句话必须点名「系统分享」：
 * 这一脚没接上 = 从分享面板过来的东西还躺在盘上没人看（下一轮同步或下一次冷启动都会再试，
 * drain 是幂等的 —— 它只读那份文件，划除只发生在建成/确认重复之后）。
 */
function logOutboxFailure(e: unknown): void {
  console.error('系统分享那一条冷启动没接住，它还躺在盘上等下一轮（下一轮同步会再试一次）：', e)
}

// 这里必须 `void` 而不是 `await`：`await` 就把上面那一整段变回 top-level await，白屏环重新闭上。
// `bootstrap()` 自己已经把所有会失败的分支接住了，这一层只兜"连兜底都炸了"那一种。
void bootstrap().catch((e: unknown) => {
  console.error('应用装配失败，界面停在已渲染的内容上：', e)
})
