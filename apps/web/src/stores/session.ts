import { reactive } from 'vue'
import { canonicalIanaTimezone, isUserRole, ROLE_VALUES, type UserRole } from '@tupor/core'
import { api, isTimezoneAck, serverCode, serverMessage, type ApiResult } from '../lib/api.js'
import { currentUserId, dropLocalDb, ensureAdapter, notReady } from '../lib/db.js'
// 设备侧那两残留的清理（R-P3-Y-3）：这两层都不认识 store，所以这两条边不会把装配层绕成环。
import { cancelAllAlarms } from '../lib/alarms.js'
import { removeWidgetSnapshot } from '../lib/widget-snapshot.js'
import { wipeSession } from '../lib/secure-store.js'
import { unbindUnifiedPush } from '../lib/unified-push.js'
import { forgetRememberedUser, offlineBoot, readRememberedUser, rememberUser } from '../lib/last-user.js'
import { lastError } from '../lib/sso.js'
import { forgetFocus } from './focus.js'

/**
 * 身份状态（spec §4 的登录链路 + §5 的「未登录没有本地库」）。
 *
 * `session.user` 的读取口径（R33-7）：本文件之外的地方**一律**走 `requireUser()` / `requireUserId()` /
 * `userTimezone()`，不留 `!` 非空断言。前两者取不到身份就抛那句中文（`db.ts` 的 `notReady`），
 * `userTimezone()` 是唯一允许回落到 `'UTC'` 的读侧入口 —— 它是显示用的元数据，
 * 拿不到身份时「保持上一次看到的时区」比把一轮后台同步弄失败更对。
 */

/**
 * 角色白名单只有一份，住在 core（`packages/core/src/types.ts` 的 `ROLE_VALUES`）。这里转出的是**同一批符号**，
 * 不是第二份名单 —— 此前 web 的 `ROLE_VALUES`、服务端 `SsoRole` 的联合类型、`sso-client.ts` 里那只 `ROLE_SET`
 * 是同一个三元组抄了三处，改漏一处的后果不是编译错误，而是白名单被悄悄放宽。
 * 两侧的动作仍然不同，那是有意的：这一侧认不出来就**当没登录**（绝不清空本地数据），
 * 服务端那一侧认不出来就**拒绝登录**（不给读不懂的角色签会话）。
 */
export { ROLE_VALUES }
export type MeRole = UserRole

export interface MeUser {
  id: string
  username: string
  role: MeRole
  timezone: string
}

export type SessionState = 'unknown' | 'anon' | 'authed' | 'expired'

export const session = reactive<{ user: MeUser | null; state: SessionState }>({ user: null, state: 'unknown' })

const asRecord = (v: unknown): Record<string, unknown> =>
  (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {})

/** `/api/me` 与 `/api/sso/exchange` 里的 `user` 形状：取不到就当没登录，绝不把半截对象写进 `session`。 */
export function isMeUser(v: unknown): v is MeUser {
  const o = asRecord(v)
  const id = o['id']
  const username = o['username']
  const role = o['role']
  const timezone = o['timezone']
  return typeof id === 'string' && id.length > 0
    && typeof username === 'string'
    && isUserRole(role)
    && typeof timezone === 'string'
}

/** GET `/api/me` 的权威形状是 `{user, usage}`（`apps/server/src/routes/me.ts`）；`usage` 这里不用，也不因为它挡登录。 */
function isMePayload(v: unknown): v is { user: MeUser } {
  return isMeUser(asRecord(v)['user'])
}

export function requireUser(): MeUser {
  const user = session.user
  if (!user) throw notReady()
  return user
}

export function requireUserId(): string {
  return requireUser().id
}

export function userTimezone(): string {
  return session.user?.timezone ?? 'UTC'
}

/**
 * 探一次身份。**两种失败是两回事**（R45-2②，这一格由 Task 34 的 e2e 在真浏览器里抓到）：
 *
 * ① **服务器答了**（200 且形状对 → `authed`；其余 → `anon`）：这一轮的读数就是权威，照旧。
 * ② **`fetch` 本身 reject**（连不上、DNS 死、离线）：这一支**什么也没听到** —— 它不等于"服务器说你没有身份"。
 *    原先 `lib/api.ts` 的注释写着"传输失败照旧往外抛，不许化妆成 200"，抛出去之后被 `main.ts` /
 *    `router.ts` 的 `.catch` 兜成 false，状态留在 `'unknown'`；而 `isPublicShell()` 认 `'unknown'`
 *    → 跳 `/login`。于是"暂时确认不了身份"被当成"没有身份"：本地 IndexedDB 里数据齐全、httpOnly 的
 *    凭据也还在，用户离线打开自己的应用却看不见自己的任务。
 *
 * ② 的处方：上一次兑换成功时记下的那条身份还在（`lib/last-user.ts`），就把状态落成**既有的 `'expired'`**
 *   —— R35-2 早就为这一格建好了语义（身份、库、未推改动都在、还能写），**不新增第五种状态**。
 *   同时把那条身份的库连接立起来（`ensureAdapter`：`requireUserId()` 拿得到钥匙，写入路径当场可用），
 *   数据装载与同步引擎跟着由装配层 `wire()` 接上（`main.ts` 那一行 `found || offlineBoot.on`）。
 *   `bootstrap()`  proper 不在这里调：`stores/data.ts` 已经 import 本文件，反向 import 就是一个运行时环 ——
 *   同一个形状刚在 `40218d9` 把生产 dist 弄成白屏。
 *   没记过身份（第一次用就没联网过）才留在 `'unknown'`：照旧把异常抛给调用方那两处 `.catch`，
 *   这是诚实边界，不是漏实现（R45-3）。
 *
 * 返回值只在"服务器答了并且给了身份"时为真 —— 它是 `refresh()` 的"续上了、允许重发本轮"那一位（R33-6），
 * 离线恢复没有问过服务器，不许冒充那一次成功。
 */
export async function probe(): Promise<boolean> {
  const answered = (r: ApiResult): boolean => {
    offlineBoot.on = false
    const user = r.status === 200 && isMePayload(r.body) ? r.body.user : null
    session.user = user
    session.state = user ? 'authed' : 'anon'
    return user !== null
  }

  const unreachable = async (e: unknown): Promise<boolean> => {
    const remembered = readRememberedUser()
    // 判据只有 `isMeUser` 这一份（角色白名单不许在存储层复制第二套）。
    if (remembered === null || !isMeUser(remembered)) throw e
    session.user = remembered
    session.state = 'expired'
    offlineBoot.on = true
    // 库是这一格的全部意义：连接立不起来，`requireUserId()` 就还是那句「本地数据库尚未就绪」。
    await ensureAdapter(remembered.id)
    return false
  }

  return api('/api/me').then(answered, unreachable)
}

/** SSO 授权码换会话：拿到身份之后立刻把这条身份的本地库打开（后续写入都靠它）。 */
export async function exchangeCode(code: string): Promise<void> {
  const r = await api('/api/sso/exchange', { method: 'POST', body: { code } })
  const user = r.status === 200 && isMePayload(r.body) ? r.body.user : null
  if (!user) {
    // 服务器给的中文只当界面文案（H5）；控制流在上面那句形状判断里已经走完了。
    throw new Error(serverMessage(r.body) ?? '登录失败，请重试')
  }
  session.user = user
  session.state = 'authed'
  // 兑换成功的那一次是唯一的记录点（R45-2①）：这一格存的是"这台浏览器上一次确认过谁"，
  // 供离线冷启动那一条 `probe()` 的 ② 分支用。尽力而为 —— `rememberUser` 自己吞掉 SecurityError，
  // 隐私模式里存不上也只丢一次"下次离线也能进去"的便利，绝不挡住本次登录。
  rememberUser(user)
  offlineBoot.on = false
  await ensureAdapter(user.id)
}

/**
 * 401 时敲一次（R33-6：**这是唯一的续期点**，由 `makeSyncApi` 的 `onUnauthorized` 持有，
 * 引擎那侧的 `onAuthExpired` 一律不设）。true = 续上了、允许重发本轮；false = 交给引擎置 `needsRelogin`。
 *
 * 失败时走 `'expired'` 而**不是** `'anon'`：身份要留着，本地库继续开着，写入照常进队列。
 * 清掉身份等于 `requireUserId()` 抛「本地数据库尚未就绪」—— 用户眼前那条正在编辑的任务当场记不下去，
 * 这是 spec §6「登录失效绝不清空本地数据」在读侧的另一半：数据没被删但**用不了**，同样违背本地优先。
 * `'expired'` 与 `'anon'` 的区别就是这一格：前者是"你的东西还在你机器上，只是要重新登录"，
 * 后者是"这台浏览器现在没有属于任何人的库"。界面（Task 25 的外壳）读这一位常驻提示重新登录，
 * 但不该把用户锁在登录页之外。
 */
export async function refresh(): Promise<boolean> {
  const r = await api('/api/auth/refresh', { method: 'POST', body: {} })
  // 走到这一行就说明服务器答了（无论答什么）：离线恢复那一格到此为止，顶栏可以回到"权威读数"口径（R45-2③）。
  // 这一支的 `api()` 在断网时照旧抛（`lib/api.ts` 不许化妆成 200），抛出去就没有这一句 —— 交给
  // `makeSyncApi` 的 `onUnauthorized` 降级成 false，`offlineBoot` 那一位保持原样。
  offlineBoot.on = false
  if (r.status !== 200) {
    if (session.user) session.state = 'expired'
    else session.state = 'anon'
    return false
  }
  // 正文那句 `|| session.state === 'authed'` 是恒假/恒真的死条件（probe() 的返回值就是这一位），删掉。
  return probe()
}

/**
 * 这台**设备**上属于上一个人的两份残留（R-P3-Y-3，Task 26b）。
 *
 * 为什么删库不够：`dropLocalDb(uid)` 清的是 WebView 里那条 IndexedDB，而这两样都住在 WebView 之外 ——
 * ① 那份小组件快照是**盘上的文件**（`files/widget-snapshot.json`，Android 小组件那个**独立进程**读它）；
 * ② 那些闹钟排在**系统侧**（`LocalNotifications`），库没了它们一枚都不会自己消失。
 * 轮末那条链上的 `stillOurs()` 只保证"登出之后不再写、不再排"，**不删已经写出去的那份** ⇒
 * A 在这台手机上登出、B 登录之后：小组件继续显示 A 今天的任务标题，到点还弹 A 的旧提醒。
 * `meta.scheduled_reminders` 那一格**不在这里清**：它跟着整条库一起没了（既有判据是
 * `session.test.ts` 的「signOut 三件都做成」），在这里再清一遍就是第二个口径。
 *
 * 两件**各自一个 try**、失败只留一句中文、**不挡登出**（与 `dropLocalDb` 之外的 `forgetRememberedUser()`
 * 那一族同一条口径：登出要幂等，用户按了就得从他这台机器上走）。并成一个 try 的话，前一件坏会把
 * 后一件带停 —— 现场是"快照删了、闹钟还在响"或反过来，而那两句中文都会把人带去查错的地方。
 * 非原生时这两个函数各自当场早退（门在 `lib/alarms.ts` 与 `lib/widget-snapshot.ts` 里各一道），
 * 这里不加第二道。
 */
async function forgetDeviceSideLeftovers(): Promise<void> {
  try {
    await removeWidgetSnapshot()
  } catch (e: unknown) {
    console.error('小组件那份快照没删掉，下一个人在这台手机上登录之后小组件仍显示上一个人的今天（这台设备本来没写过那份文件时也是这一句）：', e)
  }
  try {
    await cancelAllAlarms()
  } catch (e: unknown) {
    console.error('端上闹钟没取消干净，到点仍会弹出上一个人的提醒（下一轮同步会按差集重排，那一格是幂等的）：', e)
  }
}

/**
 * 登出：先让服务器吊销会话，再清空本地库，两件都是必须成功的事。
 *
 * 顺序与「不许假装成功」：
 * ① 服务器吊销失败不阻断本地清理（登出要幂等，用户按了就得从他这台机器上走）；
 * ② `dropLocalDb` 失败（连接没关掉、`onblocked`、`onerror`）**必须**冒到调用方 —— 那是隐私线，
 *    界面得把「本地没清干净」讲出来，而不是下一个用户看见上一个用户的任务；
 * ③ 身份与状态在最后才清，所以下一次 `probe()` 不会拿着一个还没落库的 `authed` 渲染。
 */
export async function signOut(): Promise<void> {
  // 库名的来源：身份还在就用身份，身份已经丢了（续期失败后登出）就用手里那条连接记着的归属。
  const uid = session.user?.id ?? currentUserId()
  const problems: string[] = []

  try {
    const r = await api('/api/auth/logout', { method: 'POST', body: {} })
    if (r.status !== 200) problems.push(serverMessage(r.body) ?? '服务器未能吊销本次会话')
  } catch (e: unknown) {
    problems.push(`无法连接服务器，本次会话未能从服务器吊销（${e instanceof Error ? e.message : '未知原因'}）`)
  }

  if (uid) {
    try {
      await dropLocalDb(uid)
    } catch (e: unknown) {
      problems.push(e instanceof Error ? e.message : '清空本地数据库失败，请手动清除浏览器数据')
    }
  }

  // 隐私线（R45-2 交下来的那一格）：这台浏览器从此不再是"任何人的离线可恢复设备"。
  // 少了这一句，A 登出、B 登录之后 B 离线打开就会进 A 的库 —— 与 `lib/db.ts` 那条 `onblocked`
  // 线同源的那个洞，只是这一格漏在存储层。判据与 `dropLocalDb` 同一处：库没了，钥匙也必须没。
  forgetRememberedUser()
  // 同一跳的第二个落点：专注那一屏的本机历史（`stores/focus.ts`）也按身份分键。判据与上面一句一字不差 ——
  // 库没了，那份「今天跑了几轮」也必须跟着没，否则 B 在这台浏览器上登录之后走进专注，看见的是 A 的串。
  forgetFocus(uid)
  // 同一跳的第五、第六个落点：Keystore 里的凭据 + UnifiedPush 的推送绑定。判据与前四句一字不差 ——
  // 库没了、钥匙也必须没（`wipeSession`），绑定也必须没（`unbindUnifiedPush`），否则 B 在这台设备上登录之后
  // 冷启动会把 A 的 token 灌回内存镜像、服务器仍会把提醒发到 A 的 distributor endpoint。
  // 两件各一个 try、失败只留一句中文、不挡登出（与 `forgetDeviceSideLeftovers` 同一条口径）。
  try {
    await wipeSession()
  } catch (e: unknown) {
    console.error('Keystore 里的凭据没擦干净，下一位用户在这台设备上登录后可能读到上一位的 token：', e)
  }
  try {
    await unbindUnifiedPush()
  } catch (e: unknown) {
    console.error('UnifiedPush 推送绑定没解除，服务器仍会把提醒发到上一位用户的 distributor endpoint：', e)
  }
  // 同一跳的第三、第四个落点（R-P3-Y-3）：小组件那份快照 + 端上那些已排好的闹钟。判据与前两句一字不差 ——
  // 库没了，那两份**设备侧**的残留也必须没，否则 B 在这台手机上登录之后看见的是 A 的今天与 A 的提醒。
  await forgetDeviceSideLeftovers()
  offlineBoot.on = false
  session.user = null
  session.state = 'anon'
  if (problems.length) throw new Error(problems.join('；'))
}

/**
 * 注销账号的**本地**收尾（R41-3②）。
 *
 * 绝对不许在这里复用 `signOut()`：`DELETE /api/me`（`apps/server/src/routes/me.ts:125-139`）已经先
 * `revokeAllForUser` 把这台浏览器那枚凭据判死、再在同一个事务里删掉账号与全部数据、最后清掉 cookie。
 * 这时候再补发一发 `POST /api/auth/logout` 必然 401，而 `signOut()` 会把那句服务器的中文收进
 * `problems` 冒给界面 —— 用户看到的是一条**假警告**「服务器未能吊销本次会话」：会话当然没吊销，
 * 它已经跟着账号一起没了。
 *
 * 本机该做的还是那两件事，口径与 `signOut()` 逐条对齐：① 删掉这个人的库；② `dropLocalDb` 失败
 * **必须**冒到调用方（隐私线）；③ 身份与状态最后才清。
 */
async function clearLocalAfterDeletion(): Promise<void> {
  const uid = session.user?.id ?? currentUserId()
  const problems: string[] = []

  if (uid) {
    try {
      await dropLocalDb(uid)
    } catch (e: unknown) {
      problems.push(e instanceof Error ? e.message : '清空本地数据库失败，请手动清除浏览器数据')
    }
  }

  // 隐私线（R45-2 交下来的那一格）：这台浏览器从此不再是"任何人的离线可恢复设备"。
  // 少了这一句，A 登出、B 登录之后 B 离线打开就会进 A 的库 —— 与 `lib/db.ts` 那条 `onblocked`
  // 线同源的那个洞，只是这一格漏在存储层。判据与 `dropLocalDb` 同一处：库没了，钥匙也必须没。
  forgetRememberedUser()
  // 同一跳的第二个落点：专注那一屏的本机历史（`stores/focus.ts`）也按身份分键。判据与上面一句一字不差 ——
  // 库没了，那份「今天跑了几轮」也必须跟着没，否则 B 在这台浏览器上登录之后走进专注，看见的是 A 的串。
  forgetFocus(uid)
  // 同一跳的第五、第六个落点：Keystore 里的凭据 + UnifiedPush 的推送绑定。判据与前四句一字不差 ——
  // 库没了、钥匙也必须没（`wipeSession`），绑定也必须没（`unbindUnifiedPush`），否则 B 在这台设备上登录之后
  // 冷启动会把 A 的 token 灌回内存镜像、服务器仍会把提醒发到 A 的 distributor endpoint。
  // 两件各一个 try、失败只留一句中文、不挡登出（与 `forgetDeviceSideLeftovers` 同一条口径）。
  try {
    await wipeSession()
  } catch (e: unknown) {
    console.error('Keystore 里的凭据没擦干净，下一位用户在这台设备上登录后可能读到上一位的 token：', e)
  }
  try {
    await unbindUnifiedPush()
  } catch (e: unknown) {
    console.error('UnifiedPush 推送绑定没解除，服务器仍会把提醒发到上一位用户的 distributor endpoint：', e)
  }
  // 同一跳的第三、第四个落点（R-P3-Y-3）：小组件那份快照 + 端上那些已排好的闹钟。判据与前两句一字不差 ——
  // 库没了，那两份**设备侧**的残留也必须没，否则 B 在这台手机上登录之后看见的是 A 的今天与 A 的提醒。
  await forgetDeviceSideLeftovers()
  offlineBoot.on = false
  session.user = null
  session.state = 'anon'
  if (problems.length) throw new Error(problems.join('；'))
}

/**
 * 「把这次离开从本机落地」的唯一一份动作（R41-4）。
 *
 * 为什么警告不能存在视图自己的局部状态里：`signOut()` / `clearLocalAfterDeletion()` 在抛出**之前**
 * 就把 `session.state` 落成了 `anon`，于是先卸载的是外壳那一整棵树（顶栏、设置页都在里面），
 * catch 之后才执行 —— 写在被卸载的组件里的那句话用户一个字也看不见（`AppTopbar.vue:28-40` 同一件事）。
 * 落点因此只能是 `lib/sso.ts` 的 `lastError`：登录页把它渲染成 `role="alert"`。
 *
 * 仍然要跳 `/login`：登出/注销这件事本身成了，只是本地没清干净，那是一句警告不是一次失败的回滚。
 */
async function leaveDoing(action: () => Promise<void>, push: (to: string) => unknown, fallback: string): Promise<void> {
  try {
    await action()
  } catch (e: unknown) {
    lastError.value = e instanceof Error && e.message ? e.message : fallback
  }
  push('/login')
}

/**
 * 退出登录：顶栏那颗「退出」与设置页那颗「退出登录」共用的**同一套**行为（R41-4）。
 * 两处各写一份迟早写出两种结果 —— 一份是 unhandled rejection 加"看起来退出了"。
 */
export function leaveSession(push: (to: string) => unknown): Promise<void> {
  return leaveDoing(signOut, push, '退出登录失败，本地数据未能清空')
}

/** 注销账号成功之后的收尾：走同一份警告落点与那一跳，但**不发**登出请求（见 `clearLocalAfterDeletion`）。 */
export function leaveAfterDeletion(push: (to: string) => unknown): Promise<void> {
  return leaveDoing(clearLocalAfterDeletion, push, '注销账号失败，本地数据未能清空')
}

/**
 * 这台**设备**那一眼的读数与它对界面的唯一出口（R-P3-Z 裁决 3）。
 *
 * `state` 只有三格，每格都对应一句屏幕上说的话：
 * - `'unknown'`：还没取过，或宿主压根没给读数（空串）。没有读数不等于读数不合法，那句
 *   "这台设备的时区不被认可"在这时是疯话，所以这一格什么都不渲染。
 * - `'accepted'`：过得了 core 那道形状门。它不承诺"报上去了"（可能本来就与账号一致而没发那一跳），
 *   只承诺"这个读数服务器收得下"。
 * - `'rejected'`：过不了那道门 —— 那台 Android 14 的 WebView 里 `Intl` 给的就是 `+00:00`。
 *   这一格是设置页那句中文与下面那格选择器的唯一触发条件。
 *
 * 它住在 store 而不是视图的局部状态里：`wire()` 在 `app.mount()` **之前**就取过一次读数，
 * 写在被挂载之前根本不存在的组件里就是"这句话永远看不见"（R41-4 那个卸载后 catch 的同一个坑）。
 */
export const deviceTimezone = reactive<{ reading: string; state: 'unknown' | 'accepted' | 'rejected' }>({
  reading: '',
  state: 'unknown',
})

/** 这台设备的 `Intl` 读数（生产那条路径唯一的取数点；`reportTimezone` 的入参是它的测试接缝）。 */
export function deviceTimezoneReading(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

/**
 * 把机器时区报给服务器（spec §5：视图的「今天」按用户时区算，服务器那一份才是权威）。
 *
 * **发那一跳之前先过 core 那道形状门**（R-P3-Z 裁决 3）：不合形就一个 `PATCH` 都不发。
 * 两个理由各有各的受害者：
 * ① 省一次注定 400 的往返 —— 而那句 400 的中文在界面上根本看不见，只落在控制台，
 *    每打开一次应用一句（`wire.ts:55` 是装配层一跳，不是每轮同步）。
 * ② 更坏的是"发了并且被收了"：`+00:00` 在宿主 `Intl` 里认得下来（实测），一旦进了 `users.timezone`，
 *    `views.ts` 的 `dayBounds` 就拿到一个算不出 DST 的值 —— 那才是真的把用户的「今天」弄丢。
 *
 * `reading` 形参不是为测试而加的口子：它是"这一眼从哪儿看的"这件事的唯一一处，
 * 默认值就是 `deviceTimezoneReading()`（`wire.ts` 调 `reportTimezone()` 走的正是这一条）。
 * 桩掉 `Intl.DateTimeFormat.prototype.resolvedOptions` 会把闸门内部的 `Intl` 一起桩掉，
 * 那一格就退化成"闸门永远说 yes"。
 */
export async function reportTimezone(reading: string = deviceTimezoneReading()): Promise<void> {
  if (!reading) return
  const canonical = canonicalIanaTimezone(reading)
  if (canonical === null) {
    deviceTimezone.reading = reading
    deviceTimezone.state = 'rejected'
    return
  }
  deviceTimezone.reading = canonical
  deviceTimezone.state = 'accepted'
  const user = session.user
  // 比较的是**规范名**：`asia/shanghai` 与账号里的 `Asia/Shanghai` 是同一个区，多发那一跳就是白跑。
  if (!user || user.timezone === canonical) return
  const r = await api('/api/me', { method: 'PATCH', body: { timezone: canonical } })
  const ack = r.status === 200 ? r.body : null
  if (!isTimezoneAck(ack)) {
    // 400 的 `INVALID_ROW` 与 401 的 `AUTH_EXPIRED` 走同一句文案来源：服务器说了什么就显示什么。
    throw new Error(serverMessage(r.body) ?? `时区上报失败（${serverCode(r.body) ?? `HTTP ${r.status}`}）`)
  }
  session.user = { ...user, timezone: ack.timezone }
}

/**
 * 用户在设置页那一格里自己挑的那个时区（R-P3-Z 裁决 4：给一个出口）。
 *
 * 三条口径，每条都有具名的受害者：
 * ① **非法值仍然由服务器拒**，这里不代替服务器判"能不能收"之后悄悄放行：界面显示的就是服务器那句
 *   中文（`serverMessage`）。端上不预先拦是因为这一格的形状判断已经在 core 只有一份，
 *   而 `PATCH` 的 400 就是它的权威回话 —— 预先拦会把"为什么存不进去"变成一句本地猜测。
 * ② 写进 `session.user` 的是**服务器回声的那一份**，不是用户挑的那一份：`America/Argentina/Buenos_Aires`
 *   会被 ICU 收成 `America/Buenos_Aires`，界面留旧名就等于显示着一个库里没有的值。
 * ③ 返回之后调用方必须把 `stores/data.ts` 的 `reload()` 敲一次：`state.tz` 是视图输入的那一份，
 *   不改它「今天」那一屏的日界就不会跟着动，这一格就变成一个只会改文字的设置。
 */
export async function setAccountTimezone(raw: string): Promise<string> {
  const r = await api('/api/me', { method: 'PATCH', body: { timezone: raw } })
  const ack = r.status === 200 ? r.body : null
  if (!isTimezoneAck(ack)) {
    throw new Error(serverMessage(r.body) ?? `时区设置失败（${serverCode(r.body) ?? `HTTP ${r.status}`}）`)
  }
  session.user = { ...requireUser(), timezone: ack.timezone }
  return ack.timezone
}
