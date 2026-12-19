import { reactive } from 'vue'
import { initialStatus, type SyncStatus } from '@tupor/core'
// 引擎类不从 `@tupor/core` 根入口引：根入口只 re-export 契约与纯函数，engine.js 由调用方按路径取
// （`api/client.ts` 反过来被引擎 import，从 index 引会把 web 打包绕成 api ↔ engine 的环）。
import type { SyncEngine } from '@tupor/core/sync/engine'

/**
 * 同步状态的唯一渲染源（spec §6 的「界面只读这一个对象」）。
 * `SyncStatus` 与中文文案都住在 core，这里只负责把它摆成 Vue 能追踪的形状。
 */
export const sync = reactive<SyncStatus>(initialStatus())

let eng: SyncEngine | null = null

/**
 * 登记引擎实例（Task 24 的接缝：本任务不构造引擎、不 bootstrap）。
 *
 * **只登记，不接线**：R33-6 明确不许在这里设 `engine.onAuthExpired` —— 续期只有一个点，
 * 它在 API 层的 `createHttpSyncApi({ onUnauthorized })`（`lib/api.ts` 的 `makeSyncApi`）。
 * 两处都设就是「一次 401 打两发 `/api/auth/refresh`」：第二发让引擎手上那枚 AT 被第二次轮转作废，
 * 重发必再 401，`authRetried` 用尽之后换来 `needsRelogin` —— 用户明明在线却被弹去登录。
 * 用例 `session.test.ts > 401 的一轮之后 … refresh 只被打一次` 钉的就是这一格。
 */
export function attachEngine(e: SyncEngine | null): void {
  eng = e
}

export function engine(): SyncEngine | null {
  return eng
}

/**
 * 「一轮同步结束」的观察者，由 `stores/data.ts` 在自己被装载时登记（R33-9：`reload()` 只在
 * `bootstrap()` 与一轮同步结束之后调用）。
 *
 * 为什么是登记而不是直接 import：`data → sync` 是单向依赖，反过来 `sync → data` 会把装配层绕成环，
 * 而引擎的 `onStatus` 是同步回调，本层也不该知道「重读五张同步表 + 两刀本地清理」这件事。
 */
let onRoundEnd: (() => void) | null = null

export function setSyncRoundObserver(fn: (() => void) | null): void {
  onRoundEnd = fn
}

let roundWasRunning = false

/**
 * 引擎的 `onStatus` 入口：整份状态原样并进 `sync`。
 *
 * 「一轮结束」判的是 `true → false` 那一次**跳变**，不是「syncing 为假」这一位：引擎在
 * `notifyLocalWrite()` 清 blocked、`notifyOffline()` 补计这类场合发的补丁里 `syncing` 也是假的，
 * 按后者判断就成了「每敲一次字全表重读一次」—— R33-9 要拦的正是这个。
 */
export function onStatus(s: SyncStatus): void {
  const finishedRound = roundWasRunning && !s.syncing
  Object.assign(sync, s)
  roundWasRunning = s.syncing
  if (finishedRound) onRoundEnd?.()
}

/**
 * 引擎在 dirty 总数越过 `SNAPSHOT_COMPACT_AT` 的那一轮成功收尾时发的信号（`SyncEngineDeps.onCompacted`）。
 * 只登记"这一轮要压缩"，动作在 `data.ts` 的轮末链里执行（与 `onRoundEnd` 同一条理由：`sync → data`
 * 会把装配层绕成环）。登记与取走必须配套：`takeCompactedAt` 读一次就清零，下一轮没越线时它又是 null。
 */
let compactedAt: number | null = null

/** 由 `lib/wire.ts` 在装配引擎时挂到 `onCompacted` 上；测试可直接调它模拟一次越线。 */
export function noteCompacted(at: number): void {
  compactedAt = at
}

export function takeCompactedAt(): number | null {
  const at = compactedAt
  compactedAt = null
  return at
}
