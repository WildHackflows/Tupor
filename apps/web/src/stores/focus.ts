import { reactive } from 'vue'
import {
  appendFocusRound, BREAK_MINUTES, FOCUS_MINUTES, focusEndsAt, focusRoundsOnDay, isFocusPhase,
  LONG_BREAK_MINUTES, nextPhase, phaseDurationMs, type FocusPhase,
} from '@tupor/core'
import { nowStamp } from '../lib/clock.js'

/**
 * 番茄钟的装配层（specs/2026-10-03 §14）。
 *
 * 三条实现口径，逐条都是某一格红过的形状：
 * ① **进度按墙上时间算，`setInterval` 只负责叫醒渲染**：存的是一轮什么时候结束（`endsAt`），
 *   读数 = `endsAt - now`。每秒 `-1` 的写法在后台标签页里会被浏览器节流（一分钟一次），
 *   切走十分钟回来屏幕上还停在"还剩 25 分钟"，而那一轮早就过去了 —— 用户以为在跑，其实什么都没跑。
 * ② **只记完成的轮次**：`stopRound()` 一个字节都不写历史，否则「今天 N 轮」变成「今天按过 N 次开始」。
 *   记录的时间戳用的是 `endsAt` 而不是"发现它跑完的那一刻"，所以视图卸载期间过去的那一轮
 *   仍然落在它自己的那一天上（`loadFocus()` 进门先补账那一格）。
 * ③ **一轮跑完不自动接下一轮**：阶段切过去、`endsAt` 归 null，等用户点「开始」。
 *   自动接的话"切走 40 分钟回来该算几轮"这道题没有正确答案，而界面上会凭空多出几轮没人跑过。
 *
 * 存储：`localStorage`，键按身份分（`tupor:focus-history:<uid>`）。与 `lib/last-user.ts` 同族的三条纪律
 * —— 尽力而为、绝不当前提（隐私模式里连取 `window.localStorage` 这一步都抛），身份没了就一个字节都不写，
 * 登出/注销时那份历史必须跟着本地库一起没（"库没了，钥匙也必须没"，判据在 `stores/session.ts`）。
 */

export const FOCUS_KEY_PREFIX = 'tupor:focus-history'

/** 那条钥匙的唯一拼法（`session.ts` 收尾那一跳与测试读的是同一个函数，不各写一份字面量）。 */
export const focusKey = (userId: string): string => `${FOCUS_KEY_PREFIX}:${userId}`

/** 落盘的全部形状：在跑的那一轮 + 完成的轮次。 */
interface FocusSettings { focus: number; break: number; longBreak: number }
const DEFAULT_SETTINGS: FocusSettings = { focus: FOCUS_MINUTES, break: BREAK_MINUTES, longBreak: LONG_BREAK_MINUTES }

interface FocusDoc {
  running: { phase: FocusPhase; endsAt: number } | null
  history: number[]
  settings?: Partial<FocusSettings>
}

interface FocusState {
  /** 当前（或下一轮）的阶段。跑完之后它是**下一轮**该跑什么。 */
  phase: FocusPhase
  /** 在跑的那一轮什么时候结束；`null` = 没在跑。 */
  endsAt: number | null
  /** 秒级读数（倒计时用）；日界那两格读的是 `stores/data.ts` 的 `state.now`，与统计同源。 */
  now: number
  /** 刚刚跑完的那一轮是什么（界面那句"专注完成了，去休息"的唯一来源）；没跑完过是 null。 */
  justFinished: FocusPhase | null
  history: number[]
  /** 用户自定义的三档时长（分钟）；默认 25/5/15。 */
  settings: FocusSettings
  /** 这台浏览器上这一格有没有地方写（无身份 = 假）。 */
  stored: boolean
  /** 写不进去时的那句中文；null = 写得进。 */
  problem: string | null
  /** 当前归属，`loadFocus` 记下来的（写盘只认这一位）。 */
  uid: string | null
}

export const focus = reactive<FocusState>({
  phase: 'focus', endsAt: null, now: 0, justFinished: null, history: [], settings: { ...DEFAULT_SETTINGS },
  stored: false, problem: null, uid: null,
})

/**
 * 剩余毫秒。没在跑的时候给的是"这一轮全长"，界面上就是 `25:00` 而不是 `00:00` ——
 * 一个还没开始的番茄显示 0 分钟，读起来像是它已经结束了。
 */
function minutesOf(phase: FocusPhase): number {
  if (phase === 'focus') return focus.settings.focus
  if (phase === 'break') return focus.settings.break
  return focus.settings.longBreak
}

export function remainingMs(): number {
  if (focus.endsAt === null) return phaseDurationMs(focus.phase, minutesOf(focus.phase))
  return Math.max(0, focus.endsAt - focus.now)
}

/** `mm:ss`：分钟最多两位不够时原样增长（自定义上限 180 分钟会显示 `180:00`）。 */
export function clockText(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

// —— localStorage 的两个动作：全部包在 try/catch 里 ——————————————————————————
// 隐私模式 / 配额满 / 第三方存储被禁：这三种都会抛，而它们**都不该让计时停下**。
const readRaw = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

const writeRaw = (key: string, value: string): string | null => {
  try {
    window.localStorage.setItem(key, value)
    return null
  } catch {
    return '这台浏览器不让本机存专注历史（隐私模式或存储被禁？）。计时照跑，但关掉这一页就不记得了。'
  }
}

const dropRaw = (key: string): void => {
  try {
    window.localStorage.removeItem(key)
  } catch {
    // 删不掉与存不进是同一件事的两个方向，都不该把登出挡下来。
  }
}

/**
 * 读回来的形状逐条判（外部输入）：`history` 只留有限非负数字，`running.phase` 只认那三个字面量。
 * 一个读不出阶段的 `running` 会让倒计时变成 `NaN:NaN`，而那正是"界面上漏 undefined"这一类红法。
 */
const parseDoc = (raw: string | null): FocusDoc | null => {
  if (raw === null) return { running: null, history: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const doc = parsed as { running?: unknown; history?: unknown }
  const history = Array.isArray(doc.history)
    ? doc.history.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0)
    : []
  const rawSettings = (doc as { settings?: unknown }).settings
  const settings = { ...DEFAULT_SETTINGS }
  if (typeof rawSettings === 'object' && rawSettings !== null) {
    for (const key of ['focus', 'break', 'longBreak'] as const) {
      const v = (rawSettings as Record<string, unknown>)[key]
      if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 180) settings[key] = v
    }
  }
  let running: FocusDoc['running'] = null
  const r = doc.running
  if (typeof r === 'object' && r !== null) {
    const cand = r as { phase?: unknown, endsAt?: unknown }
    if (isFocusPhase(cand.phase) && typeof cand.endsAt === 'number' && Number.isFinite(cand.endsAt) && cand.endsAt >= 0) {
      running = { phase: cand.phase, endsAt: cand.endsAt }
    }
  }
  return { running, history, settings }
}

const persist = (): void => {
  if (focus.uid === null) {
    focus.stored = false
    return
  }
  focus.problem = writeRaw(focusKey(focus.uid), JSON.stringify({
    running: focus.endsAt === null ? null : { phase: focus.phase, endsAt: focus.endsAt },
    history: focus.history, settings: focus.settings,
  }))
  focus.stored = focus.problem === null
}

/**
 * 把这一轮的账结掉：完成的进历史，阶段推过去，`endsAt` 归 null（不自动接下一轮）。
 *
 * 两处用的都是 `endedAt` 而不是"发现它跑完的那一刻"：晚发现的账要落回它自己的那一天，
 * 而"第 4 轮换长休息"那一句问的也是**那一天**跑到第几轮 —— 拿发现时刻去数，昨天深夜那一轮会被数成
 * "今天 0 轮"，`0 % 4 === 0` 当场成立，用户回来看到的是"去长休息"，可他今天一轮都没跑过（真红过一次）。
 */
function settle(tz: string): void {
  if (focus.endsAt === null) return
  const finished = focus.phase
  const endedAt = focus.endsAt
  // 只有专注那一轮进历史；休息跑完是"下一阶段该专注了"，不是一条要画的记录（§14.3 第 1 条）。
  if (finished === 'focus') focus.history = appendFocusRound(focus.history, endedAt)
  focus.justFinished = finished
  focus.phase = nextPhase(finished, focusRoundsOnDay(focus.history, tz, endedAt))
  focus.endsAt = null
  persist()
}

/**
 * 叫醒一次：把秒级读数推到 `now`，并在这一轮真的过去了之后结它。
 * `tz` 由调用方交进来（界面的日界与账号时区同源，本模块不参与时区判断）。
 */
export function tickFocus(now: number = nowStamp(), tz = 'UTC'): void {
  focus.now = now
  if (focus.endsAt !== null && now >= focus.endsAt) settle(tz)
}

/** 开始当前这一轮。已经在跑就什么都不做（两枚按钮的 disabled 之外再兜一层手滑）。 */
export function startRound(now: number = nowStamp()): void {
  if (focus.endsAt !== null) return
  focus.now = now
  focus.justFinished = null
  focus.endsAt = focusEndsAt(now, focus.phase, minutesOf(focus.phase))
  persist()
}

/** 停止这一轮：**不写历史**（§14.3 第 1 条），阶段留在原地，下一次按「开始」重新跑满。 */
export function stopRound(now: number = nowStamp()): void {
  focus.endsAt = null
  focus.now = now
  persist()
}

/**
 * 进门：读回这一位的 doc，并把"在视图没挂着的时候已经过去的那一轮"补上账。
 * 没有身份（`userId === null`）时界面照常能用，只是一个字节都不写。
 */
export function loadFocus(userId: string | null, tz = 'UTC', now: number = nowStamp()): void {
  focus.uid = userId
  focus.now = now
  focus.problem = null
  const doc = userId === null ? null : parseDoc(readRaw(focusKey(userId)))
  if (userId === null || doc === null) {
    focus.phase = 'focus'
    focus.endsAt = null
    focus.justFinished = null
    focus.history = []
    focus.settings = { ...DEFAULT_SETTINGS }
    focus.stored = false
    if (userId !== null) focus.problem = '本机那份专注历史读不出来（存储被改过？），已按空白开始，之前的记录没有被覆盖 —— 要覆盖它得等你按下「开始」。'
    return
  }
  focus.history = doc.history
  focus.settings = { ...DEFAULT_SETTINGS, ...doc.settings }
  focus.stored = true
  focus.phase = doc.running?.phase ?? 'focus'
  focus.endsAt = doc.running?.endsAt ?? null
  focus.justFinished = null
  if (focus.endsAt !== null && now >= focus.endsAt) settle(tz)
}

/** 改某一档时长（分钟，1..180）；正在跑的那一轮不受影响，下一轮生效。 */
export function setPhaseMinutes(phase: FocusPhase, minutes: number): void {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 180) return
  focus.settings = { ...focus.settings, [phase]: minutes }
  persist()
}

/** 清空内存里的那一份（切身份、登出收尾；不删盘上的，删盘归 `forgetFocus`）。 */
export function resetFocus(): void {
  focus.phase = 'focus'
  focus.endsAt = null
  focus.justFinished = null
  focus.history = []
  focus.settings = { ...DEFAULT_SETTINGS }
  focus.stored = false
  focus.problem = null
  focus.uid = null
}

/**
 * 「库没了，钥匙也必须没」那一格在专注这边的落点（与 `forgetRememberedUser()` 同一跳）。
 * 少了它，A 登出、B 在这台浏览器上登录之后走进专注那一屏，看见的是 A 跑过多少轮。
 */
export function forgetFocus(userId: string | null): void {
  if (userId !== null) dropRaw(focusKey(userId))
  resetFocus()
}

// —— 单条走针：只在真的在跑的时候挂着 ——————————————————————————————————
let timer: ReturnType<typeof setInterval> | null = null

/**
 * 挂上每秒的那一次叫醒。`tz` 由调用方每次现取（账号时区会换，闭包捕获一份就是第二处会漂移的地方）。
 * 重复调用不会挂第二份（与 `startWindowSyncHooks()` 同一口径）。
 */
export function startFocusTicker(getTz: () => string): void {
  if (timer !== null) return
  timer = setInterval(() => { tickFocus(nowStamp(), getTz()) }, 1000)
}

export function stopFocusTicker(): void {
  if (timer === null) return
  clearInterval(timer)
  timer = null
}
