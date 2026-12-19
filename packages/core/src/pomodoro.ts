// 番茄钟的时长表与历史投影（specs/2026-10-03 §14.1、§14.3）。
// 与 repeat.ts / calendar.ts 同一族：三端读这一份。计时"何时醒"、历史"存哪一格"都归装配层，
// 这里只有纯算术 —— 桌面壳与安卓壳将来自己写一遍 25 分钟，迟早写出三种番茄。
import { dayKeyInTz, startOfDayInTz } from './time.js'

/** 三个阶段：一轮专注，两种休息（短的常态、每凑满一串换一个长的）。 */
export type FocusPhase = 'focus' | 'break' | 'long-break'

export const FOCUS_PHASE_VALUES: readonly FocusPhase[] = ['focus', 'break', 'long-break']

export const FOCUS_MINUTES = 25
export const BREAK_MINUTES = 5
export const LONG_BREAK_MINUTES = 15
/** 每完成这么多轮专注换一次长休息（第 4 / 8 / 12 … 轮）。 */
export const LONG_BREAK_EVERY = 4
/**
 * 历史条数上限：一轮 25 分钟，一天满打满算十来个，400 条约等于一个月的量。
 * 这一格存在的理由是 `localStorage` 那份历史**没有任何回收机制** —— 不限长就是无上限增长，
 * 而它是这台浏览器上的一条私有记录，清掉的代价只有"更早的那几天画不出来"。
 */
export const MAX_FOCUS_ENTRIES = 400

const MINUTE_MS = 60_000

export function phaseMinutes(phase: FocusPhase): number {
  if (phase === 'focus') return FOCUS_MINUTES
  if (phase === 'break') return BREAK_MINUTES
  return LONG_BREAK_MINUTES
}

export function phaseDurationMs(phase: FocusPhase, minutes: number = phaseMinutes(phase)): number {
  return minutes * MINUTE_MS
}

/** 阶段的中文说法，唯一来源（与 `repeatRuleLabel` 同族：界面不许自己拼一遍）。 */
export function phaseLabel(phase: FocusPhase): string {
  if (phase === 'focus') return '专注'
  if (phase === 'break') return '短休息'
  return '长休息'
}

/**
 * 一轮跑完之后该进哪一阶段。
 *
 * `roundsToday` 是**含刚完成的这一轮**的今天专注轮数 —— 传成"完成之前"的话第 4 轮之后给的是短休息，
 * 长休息永远轮不上。休息跑完一律回专注：连续两次休息没有语义。
 */
export function nextPhase(after: FocusPhase, roundsToday: number): FocusPhase {
  if (after !== 'focus') return 'focus'
  return roundsToday % LONG_BREAK_EVERY === 0 ? 'long-break' : 'break'
}

/** 这一轮的结束时刻（UTC 毫秒）：进度按墙上时间算，`setInterval` 只负责叫醒渲染（§14.2）。 */
export function focusEndsAt(startedAt: number, phase: FocusPhase, minutes: number = phaseMinutes(phase)): number {
  return startedAt + phaseDurationMs(phase, minutes)
}

/**
 * `localStorage` 读回来的字符串是**外部输入**：只认那三个字面量，别的一律拒。
 * 与 `validation.ts` 同一口径（那里连 `__proto__` 都要挡），因为这里落地的下一个动作是
 * `phaseDurationMs(phase)` —— 一个读不出时长的阶段会让倒计时变成 `NaN:NaN`。
 */
export function isFocusPhase(value: unknown): value is FocusPhase {
  return typeof value === 'string' && (FOCUS_PHASE_VALUES as readonly string[]).includes(value)
}

/**
 * 追加一条完成记录并保持上限：写满丢最老的。
 *
 * 排序不是可选的修饰：本机时钟往回跳过（改系统时间、夏令时回拨之后重启）会让新记录的时间戳比旧的还小，
 * 而"最近 14 天"那一格是从数组尾部切片的 —— 乱序的历史画出来就是错的图。
 */
export function appendFocusRound(history: readonly number[], endedAt: number, limit = MAX_FOCUS_ENTRIES): number[] {
  if (!Number.isFinite(endedAt) || endedAt < 0) throw new Error(`完成记录的时间戳不是数字：${String(endedAt)}`)
  const sorted = [...history, endedAt].sort((a, b) => a - b)
  return sorted.length > limit ? sorted.slice(sorted.length - limit) : sorted
}

export interface FocusDay {
  /** `YYYY-MM-DD`（该时区的日历日） */
  key: string
  /** 那一天完成的轮数（没有记录的那一天是 0，不是缺席 —— 界面上的空档要有空档的形状） */
  rounds: number
}

/** 按当地日分桶：日界只按传入的 `tz` 算，机器时区不参与（与 `calendar.ts` / `stats.ts` 同一条纪律）。 */
const bucketByDay = (history: readonly number[], tz: string): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const t of history) {
    const key = dayKeyInTz(t, tz)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

/**
 * 最近 `days` 个当地日，索引 0 = 最早，最后一格 = `now` 所在那一天。
 *
 * 往回走的是"日界减一毫秒再截回日界"，不是 `- 86_400_000`：后者在夏令时那两天会跳回同一天或跳过一天
 * （与 `time.ts:47-49` 那条注释处理的是同一个坑）。
 */
export function focusByDay(history: readonly number[], tz: string, now: number, days: number): FocusDay[] {
  const counts = bucketByDay(history, tz)
  const starts: number[] = []
  let cursor = startOfDayInTz(now, tz)
  for (let i = 0; i < days; i += 1) {
    starts.unshift(cursor)
    cursor = startOfDayInTz(cursor - 1, tz)
  }
  return starts.map((start) => {
    const key = dayKeyInTz(start, tz)
    return { key, rounds: counts.get(key) ?? 0 }
  })
}

/**
 * 有几轮完成落在**包含 `instant` 的那个当地日**里。
 *
 * 参数是"哪一个瞬间"而不是"今天"，是因为补账那一格（视图没挂的时候那一轮过去了）要问的是
 * **那一轮自己的那一天**：拿发现时刻去数，昨天深夜跑完的第 4 轮会被算成"今天 0 轮"，
 * 于是 `nextPhase` 收到 0、`0 % 4 === 0` 成立 —— 用户回来看到的是"去长休息"，可他连一轮都还没跑过今天。
 */
export function focusRoundsOnDay(history: readonly number[], tz: string, instant: number): number {
  const day = dayKeyInTz(instant, tz)
  return history.filter((t) => dayKeyInTz(t, tz) === day).length
}

/**
 * 连续几天有完成记录。
 *
 * 今天还没跑**不算断**（这一天才过了一半，用户晚上跑一轮就该保住那一串）；昨天也没跑才是 0 ——
 * 宽限只给今天这一格，往前一格都不给，否则一天不跑可以连着好几天看到假的"连续 N 天"。
 */
export function focusStreak(history: readonly number[], tz: string, now: number): number {
  const has = bucketByDay(history, tz)
  let cursor = startOfDayInTz(now, tz)
  if (!has.has(dayKeyInTz(cursor, tz))) {
    cursor = startOfDayInTz(cursor - 1, tz)
    if (!has.has(dayKeyInTz(cursor, tz))) return 0
  }
  let streak = 0
  while (has.has(dayKeyInTz(cursor, tz))) {
    streak += 1
    cursor = startOfDayInTz(cursor - 1, tz)
  }
  return streak
}
