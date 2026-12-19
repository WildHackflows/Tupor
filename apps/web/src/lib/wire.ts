import type { SyncApi } from '@tupor/core'
import { SyncEngine, type SyncEngineDeps } from '@tupor/core/sync/engine'
import { API_BASE } from '../env.js'
import { makeSyncApi } from './api.js'
import { ensureAdapter } from './db.js'
import { peekAccess } from './secure-store.js'
import { bootstrap, state } from '../stores/data.js'
import { loadFocus } from '../stores/focus.js'
import { refresh, reportTimezone } from '../stores/session.js'
import { attachEngine, engine, noteCompacted, onStatus, sync } from '../stores/sync.js'

/**
 * 引擎装配（Task 25 的正文落点，R35-4 / R34-8 两条裁决都落在 `wire()` 这一格里）。
 *
 * 为什么不住 `main.ts`：`main.ts` 是"import 即挂载"的入口，测试拿不到它 —— 而这一格的两条判据
 * （换身份要停上一个引擎、focus 重推要尊重 blocked）必须是**可跑的**用例，不能只是装配层的自觉。
 * 于是 `main.ts` 只做顺序编排（发现 → 探身份 → 装配 → 挂载），构造引擎与挂事件的两件实事住这里。
 */

export interface WireDeps {
  /** 测试接缝：换掉同步 API。缺省是 `makeSyncApi(refresh)` —— 续期点只有这一个（R33-6）。 */
  api?: SyncApi
  /** 测试接缝：给引擎换一只可数的定时器桩（R35-4 的观测面）。 */
  engineDeps?: Pick<SyncEngineDeps, 'timer'>
}

/**
 * 为这条身份装配引擎并装载数据。**必须在 `app.mount()` 之前 await 完**：
 * Task 34 的登录用例会在同一轮里断"刚建的任务立刻出现在列表里"，挂载后才接线就是闪一次空态。
 *
 * 第一句是 `engine()?.stop()`：`attachEngine` 只登记不接线，少了这一句就是"切 5 次账号留 5 个活引擎"，
 * 每一位都带着三张定时器（退避 / 写防抖 / 60 秒兜底轮）往**已被 `dropLocalDb` 删掉的库**里写 `meta`。
 * `stop()` 之后引擎的 H12 门落下：在途那一轮随后失败也只更新状态，不再装退避表。
 */
export async function wire(userId: string, deps: WireDeps = {}): Promise<void> {
  engine()?.stop()
  const adapter = await ensureAdapter(userId)
  const eng = new SyncEngine({
    adapter,
    // 原生支路的两个差别都在这一个装配点里给（P3 批4）：`baseUrl` 空串 = 同源相对路径（Web），
    // `authToken` 在 Web 分支永远是 null（凭据在 httpOnly cookie 里，页面读不到），
    // 于是同一份代码在两端都只有一条真相 —— 这里没有 `if (isNative)` 那种分支。
    api: deps.api ?? makeSyncApi(refresh, { baseUrl: API_BASE, authToken: peekAccess }),
    onStatus,
    // 压缩的"何时"由引擎判（dirty 越过 SNAPSHOT_COMPACT_AT 的那一轮），"压什么"在 `data.ts` 的轮末链；
    // 这里只把那一轮的时刻登记过去，不在这里压（压在 onStatus 同步回调里会把压缩塞进界面渲染之前）。
    onCompacted: noteCompacted,
    ...deps.engineDeps,
  })
  // 这里**不设** `onAuthExpired`：续期已经由 `makeSyncApi(refresh)` 的 `onUnauthorized` 独占（R34-8 第①点）。
  attachEngine(eng)
  eng.start()
  await bootstrap(userId)
  // 专注那一屏的本机历史跟着身份走（specs/2026-10-03 §14.0）：装配这一位时把这一位的钥匙读出来。
  // 时区现取 `state.tz`（上面那一跳 `bootstrap` 已把账号时区落了），补账的日界要按它算，不按机器的钟。
  loadFocus(userId, state.tz)
  // 时区上报失败不等于登录失败：它是登录后的一次"顺手补报"，冒出去会把它错报成整条登录链路坏了。
  await reportTimezone().catch((e: unknown) => {
    console.error('时区上报失败，视图的「今天」暂时按服务器已知的那个时区算：', e)
  })
}

let hooks: (() => void) | null = null

/**
 * 把浏览器的前后状态接到引擎上（`main.ts` 在挂载之前调用一次；重复调用不会挂第二份）。
 *
 * `focus` 那一条必须看 `blocked`（R34-8 第②点）：`syncOnce()` 自己不看墙，只有兜底轮与写通知看，
 * 于是"切窗口 = 重推一次"会在 `blocked:'invalid'` 的那一轮里给批里**每一行**各记一条 `sync_log` ——
 * 用户切 50 次窗口就是两万行日志，而那面墙永远不会自己消。恢复同步只有界面上那颗「重试」
 * （`retryNow()` 自己会先清 `blocked`）。
 */
export function startWindowSyncHooks(): () => void {
  if (hooks) return hooks

  const onOnline = (): void => { engine()?.notifyOnline() }
  const onOffline = (): void => { engine()?.notifyOffline() }
  const onFocus = (): void => {
    if (sync.blocked) return
    void engine()?.syncOnce()
  }

  addEventListener('online', onOnline)
  addEventListener('offline', onOffline)
  addEventListener('focus', onFocus)

  hooks = (): void => {
    removeEventListener('online', onOnline)
    removeEventListener('offline', onOffline)
    removeEventListener('focus', onFocus)
    hooks = null
  }
  return hooks
}
