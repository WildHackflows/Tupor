import type { ScheduleItem } from '../ipc.js'

/**
 * 到点响铃（P2 Task 13 / spec §2 M7）。
 *
 * 渲染进程只负责"把未来该响的那份清单整份交过来"（判据在 core 的 `upcomingReminders`），
 * 主进程不重算任何时刻、也不自己挑"提前几分钟算迟到" —— 那会成为第三份真相。
 *
 * 四条口径，逐条有用例：
 * 1. **全量替换**：交来什么就是什么，上一份里不在这一份的必须被取消。
 *    只增不删的现场是"用户在界面上删了提醒，到点仍然弹"。
 * 2. **长延时分段续睡**：`setTimeout` 的延时超过 2^31-1 ms 会被当成 0（立刻响）或负数，
 *    所以一次最多睡 `MAX_TIMEOUT_MS`，醒来重算剩余；总时长必须对得上。
 * 3. **到点只回执一次**：每个 key 弹一次、回执一次，然后从表里移走；
 *    重复排入同一个 key 不会叠加（按 key 去重）。
 * 4. **stop() 之后不再响**：关闭链要能真正把它停下（否则 `app.quit()` 之后进程还活着）。
 */
export interface ReminderSchedulerDeps {
  /** 弹一条通知。主进程注入 Electron 的 `Notification`；测试注入假实现。 */
  notify: (item: ScheduleItem) => void
  /** 响过之后的回执（渲染进程写 `notified_keys`）。 */
  onFired: (key: string) => void
  now?: () => number
  timer?: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void }
  log?: (message: string) => void
}

export interface ReminderScheduler {
  /** 全量替换排期表（空数组 = 全部取消）。 */
  set: (items: readonly ScheduleItem[]) => void
  /** 关闭链调用：清定时器、清表，之后不再响。 */
  stop: () => void
  /** 当前表里的 key（测试与冒烟读它；只读快照）。 */
  pending: () => string[]
  /** 睡醒/系统恢复之后重算一次：已过点的立刻补响，未来的重新定时。 */
  rearm: () => void
}

/** `setTimeout` 的硬上界（2^31-1）。比它长的一次睡眠必须拆段。 */
export const MAX_TIMEOUT_MS = 2_147_483_647

export function createReminderScheduler(deps: ReminderSchedulerDeps): ReminderScheduler {
  const now = deps.now ?? Date.now
  const timer = deps.timer ?? {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  }
  const log = deps.log ?? (() => undefined)
  /** key → item。Map 的插入序 = 交过来的顺序；到时按 at 排序再弹。 */
  let items = new Map<string, ScheduleItem>()
  let handle: unknown = null
  let scheduled = false
  let stopped = false

  const cancel = (): void => {
    if (!scheduled) return
    scheduled = false
    timer.clear(handle)
    handle = null
  }

  const arm = (): void => {
    cancel()
    if (stopped || items.size === 0) return
    const at = now()
    // 表里最早的那一条；相等时按 key 稳定排序，测试不靠 Map 的顺序。
    const next = [...items.values()].sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))[0]
    if (next === undefined) return
    const wait = next.at - at
    if (wait > MAX_TIMEOUT_MS) {
      // 只睡到允许的上界，醒来再算一次剩余。少这一段，超长延时会被宿主截断成"立刻响"。
      handle = timer.set(() => {
        scheduled = false
        handle = null
        arm()
      }, MAX_TIMEOUT_MS)
      scheduled = true
      return
    }
    handle = timer.set(() => {
      scheduled = false
      handle = null
      fireDue()
    }, Math.max(0, wait))
    scheduled = true
  }

  const fireDue = (): void => {
    if (stopped) return
    const at = now()
    const due = [...items.values()]
      .filter((i) => i.at <= at)
      .sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    for (const item of due) {
      // 先摘表再弹：弹窗那一步抛错也不能让同一条下一轮再响一次。
      items.delete(item.key)
      try {
        deps.notify(item)
      } catch (e) {
        log(`到点弹窗失败（${item.key}）：${String(e instanceof Error ? e.message : e)}`)
        continue
      }
      try {
        deps.onFired(item.key)
      } catch (e) {
        log(`回执通知已响失败（${item.key}）：${String(e instanceof Error ? e.message : e)}`)
      }
    }
    arm()
  }

  return {
    set: (next) => {
      stopped = false
      const table = new Map<string, ScheduleItem>()
      for (const item of next) table.set(item.key, item)
      items = table
      arm()
    },
    stop: () => {
      stopped = true
      cancel()
      items = new Map()
    },
    pending: () => [...items.keys()],
    rearm: () => {
      if (stopped) return
      // `fireDue()` 先把已经过点的补响，再 arm 剩下的。
      if (items.size > 0) fireDue()
      else arm()
    },
  }
}
