import { dropLocalDb } from '../../src/lib/db.js'
import { setNowSource } from '../../src/lib/clock.js'
import { bootstrap, setClock } from '../../src/stores/data.js'
import { attachEngine } from '../../src/stores/sync.js'
import { session } from '../../src/stores/session.js'
import type { MeUser } from '../../src/stores/session.js'

/**
 * 测试专用时钟（R33-8）。
 *
 * 基准点故意选在 2030-01-01（比任何真机墙上时钟都晚四年）：core 契约 R6 的墓碑戳与
 * `nextStamp` 都是 `Math.max(墙上时钟, prev + 1)`，把测试时钟放在墙上时钟之前，
 * `max` 就会在「测试跑得快 / 慢了一毫秒」之间来回换赢家 —— 用例从绿变红的唯一原因变成运气。
 * 放在未来之后，`max` 恒取 `prev + 1`，链严格递增完全可预测；而变异
 * （把 `nextStamp` 换回 `Date.now()`）落下的戳必然比墓碑小，那条用例就必红。
 */
export const EPOCH = 1_893_456_000_000

let base = EPOCH
let step = 0
const readClock = (): number => base + step

export function installClock(startAt: number = EPOCH): void {
  base = startAt
  step = 0
  setClock(readClock)
  // `lib/clock.ts` 的 `nowStamp()` 是**第二个**读者（外壳的分钟级走针写 `state.now` 走的就是它）。
  // 只注 `setClock` 的话，任何挂 `App.vue` 的用例都会在被注成 2030 的时钟之外，再被墙上时钟写一遍
  // `state.now` —— 红不红取决于跑多快，正是 R33-8 要消灭的那种运气。两个源一起换，测试侧也只有一个时间。
  setNowSource(readClock)
}

/** 推进时钟；默认 1 毫秒：两次相邻写入的时间戳必须不相等。 */
export function tickClock(ms: number = 1): number {
  step += ms
  return readClock()
}

export function clockNow(): number {
  return readClock()
}

/**
 * 立一个身份并从空库起步（R33-11：每个用例都从 `dropLocalDb` 起步，别把上一用例的库带过去）。
 *
 * `attachEngine(null)` 是 R33-7 的那条口径：spec §5 未登录没有本地库，所以「离线可用」指的是
 * 已登录但没挂引擎 / 断网，不是未登录。
 */
export async function loginAndBootstrap(userId: string = 'u1'): Promise<void> {
  installClock()
  attachEngine(null)
  session.user = { id: userId, username: 'tester', role: 'user', timezone: 'UTC' }
  session.state = 'authed'
  await dropLocalDb(userId)
  await bootstrap(userId)
}

/** 不留 `!` 非空断言（R33-7 同一条纪律的测试侧版本）：取不到就带着是谁家字段大声失败。 */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`${what} 不存在`)
  return value
}

export function mustFind<T extends { id: string }>(rows: readonly T[], id: string, what: string): T {
  return must(rows.find((row) => row.id === id), `${what} 里 id=${id} 的行`)
}

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** 一次网络打桩：`calls` 是打到的路径名单（续期点是否唯一全靠它），`impl` 同一个实现喂给同步层。 */
export function stubFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): {
  calls: string[]
  impl: typeof fetch
  restore: () => void
} {
  const calls: string[] = []
  const impl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : String(input)
    calls.push(url)
    return handler(url, init)
  }
  const previous = globalThis.fetch
  globalThis.fetch = impl
  return { calls, impl, restore: () => { globalThis.fetch = previous } }
}

export const AUTH_EXPIRED_BODY = { error: { code: 'AUTH_EXPIRED', message: '会话已失效，请重新登录' } }

/** `/api/me` 的权威形状（R33-3）：`{user:{id,username,role,timezone}, usage:{tasks,lists,tags,quota}}`。 */
export interface MePayload { user: MeUser; usage: { tasks: number; lists: number; tags: number; quota: { tasks: number; lists: number; tags: number } } }

export function mePayload(userId: string = 'u1', timezone: string = 'UTC'): MePayload {
  return {
    user: { id: userId, username: 'tester', role: 'user', timezone },
    usage: { tasks: 1, lists: 1, tags: 0, quota: { tasks: 20000, lists: 1000, tags: 500 } },
  }
}
