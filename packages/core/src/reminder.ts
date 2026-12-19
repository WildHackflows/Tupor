// 提醒语义的**唯一来源**（spec §6.1 的语义、§6.2 的 R-P3-4、§3 的 `notification_id`）。
// 三端读的都是这里的算术：Web 编辑器、apk 里的 WebView、以及 Kotlin 侧的闹钟与小组件。
// 任何一端自己另写一遍，就是"本地存得进去、上传被拒"那类两端漂移的通知版 ——
// 而通知版的症状是**同一条提醒在同一台设备上响两遍**，界面上连一条错误都没有。
// 本文件因此有三条硬约束（批4 的 Kotlin 要逐字节对齐，改这里就是改契约）：
// ① 全是**同步纯函数**：不许 import 任何宿主能力（`node:crypto` / `crypto.subtle` 都不行 —— 前者进不了
//    浏览器包，后者是异步的，而排程与小组件都要在同步路径上拿 id）；
// ② 跨语言可复现：`notificationId` 的哈希**逐 UTF-16 code unit**（Kotlin 侧 `String[i].code`，
//    JS 侧 `String.charCodeAt(i)`）参与运算，**不是 UTF-8 字节、不是 codePoint**。
//    写成 `s.toByteArray()`（UTF-8）或 `s.codePoints()`（码位）在非 ASCII 的输入上算出的是**另一个 id**；
//    向量表里 `任务🔔` / `买牛奶` / `café` 三条就是为了这种情况存在的那三条（`🔔` 是代理对：
//    UTF-16 里 2 个 code unit、UTF-8 里 4 个字节、码位只有 1 个，一次钉死两种错法），
//    实测的错值分别是 1340541604 / 1635732009 / 191302906（UTF-8）与 435969983（codePoint，第一条）。
//    后果不是"数字不好看"：`notificationId` 就是通知的 dedup key，两端各算一次就会让同一条提醒响两遍；
// ③ 判据不许靠概率：id 的"族"记号落在派生 id 的版本位上（结构性），不是"实测大概率不撞"。
//
// "今天 / 日界"这类算法一律复用 `time.ts` 的 `startOfDayInTz` / `composeWallInTz` / `wallPartsInTz`，
// 本文件不另写第二份（本切片里那三件算术都用不到日界，用到了就去调它们，不许在这里手搓）。
import type { NotifiedKeyRow, Reminder, Task } from './types.js'
import type { ViewInput } from './views.js'

const MINUTE_MS = 60_000
const DAY_MS = 86_400_000

/** 一条任务最多挂 8 条提醒（spec §6.1：给一个上界防误用，也让排程有可算的最大条数）。 */
export const MAX_REMINDERS_PER_TASK = 8
/**
 * 相对型提前量的上界：**16 位**（`reminderRelativeId` 把分钟数原样编进派生 id 的末 4 个十六进制字符）。
 * 越界没有 id、也不静默回绕成别的分钟数 —— 回绕出来的那一行会带着"提前 5 分钟"的名字去响"提前 1 小时"的时刻。
 */
export const MAX_RELATIVE_OFFSET_MINUTES = 65_535
/** 排期的默认未来窗口：14 天（spec §3 小组件那一格，也是通道 A 一次排闹钟的上界）。 */
export const REMINDER_HORIZON_MS = 14 * DAY_MS
/** 去重表里一条键的保留期：30 天（spec §6.2「快照压缩时顺带删 `at` 早于 30 天的键」）。 */
export const NOTIFIED_KEY_KEEP_MS = 30 * DAY_MS

// —— FNV-1a 32 位 ——————————————————————————————————————————————
// 唯一的哈希实现：`notificationId`（跨语言的通知 id）与名字派生的提醒行 id 都从这里取。
// 选 FNV-1a 而不是任何密码学哈希，是因为它 5 行、无依赖、同步、且**在 Kotlin / Swift / Java 里同样一句话写得出**；
// 这里不防伪造，只防"两端各算一次算出两个值"。
const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193

/**
 * FNV-1a 32 位，逐 **UTF-16 code unit** 迭代（`charCodeAt`），结果归一到 uint32。
 * `Math.imul` 是乘法那一步的关键：`h * FNV_PRIME` 在 JS 里会掉精度（超过 2^53 就不是精确整数了），
 * `Math.imul` 给的才是 32 位环绕后的那个积 —— 少了它，两端在第 5 个字符之后就算不出同一个值。
 */
function fnv1a(message: string, seed: number): number {
  let h = seed >>> 0
  for (let i = 0; i < message.length; i += 1) {
    h ^= message.charCodeAt(i)
    h = Math.imul(h, FNV_PRIME) >>> 0
  }
  return h >>> 0
}

// —— 去重键与通知 id ——————————————————————————————————————————

/**
 * 弹窗去重表 `notified_keys` 的主键（R-P3-4）：`"<task_id>|<remind_at>"`。
 * `remind_at` 走 `String()` 的十进制形态（1e21 以上才会变科学计数法，而那是公元 33 万亿年，不在这里防）。
 */
export function notifyKey(taskId: string, remindAt: number): string {
  return `${taskId}|${String(remindAt)}`
}

/** `notificationId` 的值域上界：Android 的 notification id 是 **Int**，负数会让 `notify()` 直接抛。 */
const NOTIFICATION_ID_MASK = 0x7fffffff

/**
 * 端上闹钟 / 通知的 id：`(task_id, remind_at)` 的**纯函数**，重复排同一个 id 是覆盖而不是叠加
 * （spec §7.1 通道 C 全靠这一条）。
 * 口径：FNV-1a 32-bit(`<task_id>|<remind_at>`) → `(h >>> 0) & 0x7fffffff`，值域 0 .. 2^31-1。
 * 掩掉最高位是因为 Android 那一侧吃的是非负 Int32；31 位空间对"一台设备上同时在排的提醒"
 * （14 天 × 8 条）足够，真撞了也只是两条提醒共用一条通知，不会串数据。
 *
 * **跨语言契约**：期望值表在 `packages/core/test/reminder.test.ts` 的 `VECTORS`（九条），
 * 前六条的期望数字由 `.superpowers/sdd/2026-10-05-tupor-p3/ref-notification-id.cjs`（独立手写、不 import 本文件）算出，
 * 后三条非 ASCII（`任务🔔` 691723928 / `买牛奶` 2104413094 / `café` 1176648483）由控制器一份独立新写的
 * BigInt 实现复算，两份都不读被测代码。批4 的 Kotlin 实现必须逐字节对齐：`var h = 0x811c9dc5.toInt()`…
 * 逐 `s[i].code` 迭代、乘 0x01000193 取 32 位环绕、最后 `and 0x7fffffff`。
 * 改这张表里的任何一个数字之前，先在参考实现上重算一遍；**只用 ASCII 输入对齐等于没对齐**（见文件头②）。
 */
export function notificationId(taskId: string, remindAt: number): number {
  return fnv1a(notifyKey(taskId, remindAt), FNV_OFFSET_BASIS) & NOTIFICATION_ID_MASK
}

// —— 提醒行的身份：绝对型 / 相对型分家 ————————————————————————
// 改期联动要判"这一行是不是相对型"，而**库里躺着的行只有一个展平后的绝对 `remind_at`**
// （spec §6.1：相对型在写入时就展成绝对时刻）。所以判据只能是行自身的形状。
// 曾经摆在那儿的两个候选都不成立：
// ① `due_at - remind_at` 是整数分钟 —— 用户把一条提醒改成绝对时刻之后，那个差值照样可能是整数分钟，
//    于是它会被"跟着截止日搬走"，而用户明确选过它不该跟着搬（`reminder.test.ts` 里那格钉的就是这个现场）；
// ② 提前量存在本地 `meta` 里（新计划的 Task 3/Task 5 那份写法）—— 那是一台设备的事实，
//    而同步表 `reminders` 的行是跨设备的：换设备读同一行就读不出"它是相对型"，改期就只在一端联动。
// 这里的判据是**派生 id**：行的 `id` 由 `(任务, 提前量)` 或 `(任务, 时刻)` 算出来，
// 族记号写在 UUID 的版本位上（相对型 `f` / 绝对型 `e`，而 uuidv7 恒为 `7`、`repeatOccurrenceId` 恒为 `5`），
// 于是"是不是相对型""是提前几分钟"都只读 id，不看时刻、不看本地侧的旁证，也不靠概率。

/** 派生 id 的四个 FNV 种子（与 `repeat.ts` 那一族同形状、不同输入前缀，两族 id 不会互撞）。 */
const ID_SEEDS = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0xc2b2ae35] as const
const RELATIVE_ID_PREFIX = 'reminder-rel'
const ABSOLUTE_ID_PREFIX = 'reminder-abs'
/** 族记号写在 UUID 串的第 15 个字符（版本位）上：相对型 `f`、绝对型 `e`。 */
const KIND_RELATIVE = 'f'
const KIND_ABSOLUTE = 'e'
/** `validation.ts` 的 `UUID_RE` 认的形状；派生 id 必须是它，否则 `reminders` 的行在双端校验那一关就被拒。 */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** 输入 → 32 个十六进制字符（4 个 FNV 词，每词 4 字节）。 */
function digestHex(input: string): string {
  const parts: string[] = []
  for (const seed of ID_SEEDS) {
    const w = fnv1a(input, seed)
    parts.push(
      ((w >>> 24) & 0xff).toString(16).padStart(2, '0'),
      ((w >>> 16) & 0xff).toString(16).padStart(2, '0'),
      ((w >>> 8) & 0xff).toString(16).padStart(2, '0'),
      (w & 0xff).toString(16).padStart(2, '0'),
    )
  }
  return parts.join('')
}

const putChar = (s: string, i: number, c: string): string => s.slice(0, i) + c + s.slice(i + 1)

/**
 * 名字派生的 36 位 id（形状与 `uuidv7` / `repeatOccurrenceId` 一致，所以过 `UUID_RE`）：
 * 版本位 = 族记号，第 17 位固定 `8`（RFC 4122 的变体位，让人一眼看出这不是随机 v4/v7），
 * `tail4` 非空时把末 4 个十六进制字符写成那个值（相对型用它带 16 位提前量）。
 */
function nameDerivedId(input: string, kindMark: string, tail4: string | null): string {
  let h = digestHex(input)
  h = putChar(h, 12, kindMark)
  h = putChar(h, 16, '8')
  if (tail4 !== null) h = h.slice(0, 28) + tail4
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

const isOffsetInRange = (offsetMinutes: number): boolean =>
  Number.isInteger(offsetMinutes) && offsetMinutes >= 1 && offsetMinutes <= MAX_RELATIVE_OFFSET_MINUTES

/** 提前量落不落得进那 16 位：派生 id 之前先过这一句（`planReminders` 就是这么用的）。 */
export function isRelativeOffsetInRange(offsetMinutes: number): boolean {
  return isOffsetInRange(offsetMinutes)
}

/** 诚实的那一份：越界 → `null`。`reminderRelativeId` 与 `relativeOffsetOfReminderId` 都走它。 */
function deriveRelativeId(taskId: string, offsetMinutes: number): string | null {
  if (!isOffsetInRange(offsetMinutes)) return null
  const input = `${RELATIVE_ID_PREFIX}|${taskId}|${String(offsetMinutes)}`
  return nameDerivedId(input, KIND_RELATIVE, offsetMinutes.toString(16).padStart(4, '0'))
}

/**
 * 相对型提醒行的 id：同一（任务, 提前量）在任何设备上算出同一串，所以改期重算是**原地改那一行**
 * （身份不变、`rev` 不翻倍），而不是删一条建一条。
 * 越界的提前量（16 位装不下）**运行时给 `null`**，绝不静默回绕成别的分钟数 ——
 * `reminder.test.ts` 里 `MAX_RELATIVE_OFFSET_MINUTES + 1` / `-1` / `1.5` / `NaN` 四格钉的就是这一条。
 *
 * 返回类型写成 `string` 而不是 `string | null`，是**本文件唯一一处类型与运行时不一致**，理由有两个：
 * ① 它要能直接进 `Reminder.id`（那张表的行 `id` 就是 `string`，测试里 `mkReminder({ id: reminderRelativeId(…) })`
 *    用的正是这条通路，把 `string | null` 摊到调用方就等于每处都要自己拆一次 null）；
 * ② 真正的判据在派生之前：调用方过 `isRelativeOffsetInRange`，`planReminders` 就是这么做的，
 *    所以 `null` 进不了存储。要拿"可能是 null"的那一份就用 `deriveRelativeId`（模块内）或先判范围。
 */
export function reminderRelativeId(taskId: string, offsetMinutes: number): string {
  return deriveRelativeId(taskId, offsetMinutes) as string
}

/** 绝对型提醒行的 id：同一（任务, 时刻）恒定；与相对型不同一家（族记号不同 + 输入前缀不同）。 */
export function reminderAbsoluteId(taskId: string, remindAt: number): string {
  return nameDerivedId(`${ABSOLUTE_ID_PREFIX}|${taskId}|${String(remindAt)}`, KIND_ABSOLUTE, null)
}

/**
 * 从行 id 读回"提前几分钟"；不是这个任务的相对型行就给 `null`。
 * 三步判据：形状 → 族记号 → **逐字回推**（把 `(taskId, 解出的分钟数)` 再派生一次，整串相等才算）。
 * 第三步是"别人的相对型行不能在本任务底下被解出一个分钟数"那格的落点：id 里有任务派生的摘要，
 * 换个任务重新派生就不相等，所以这里没有"巧合解成 10 分钟"的余地。
 */
export function relativeOffsetOfReminderId(taskId: string, id: string): number | null {
  if (!UUID_SHAPE.test(id)) return null
  if (id.charAt(14) !== KIND_RELATIVE) return null
  const offset = Number.parseInt(id.slice(32), 16)
  if (!isOffsetInRange(offset)) return null
  return deriveRelativeId(taskId, offset) === id ? offset : null
}

// —— 编辑器那一组输入 → 待写的提醒行 ——————————————————————————

/** 一条提醒的作者面输入（批2 的推送负载与批4 的闹钟都按这个名字引用它）。 */
export interface ReminderInput {
  task_id: string
  remind_at: number
  channel: 'local' | 'email' | 'push'
}

/** 计划交回的一条待写行：比 `ReminderInput` 多两样 —— 身份（派生 id）与它的"几分钟"。 */
export interface PlannedReminderRow extends ReminderInput {
  id: string
  /** 相对型的提前分钟数；绝对型是 `null`（不是 `undefined`：`exactOptionalPropertyTypes` 下不许显式赋 undefined）。 */
  offset_minutes: number | null
}

/**
 * `planReminders` 的产物。四个出口各自唯一，调用方不必再去猜"这条到底算改还是算删"：
 * `rows` 是该写进存储的那一批（要么空、要么就是这一批的全部，见 `planReminders` 的"整批口径"），
 * `keepIds` 是与库里逐字相同、连戳都不该抬的那些（只在 `rows` 为空时非空），
 * `removeIds` 是编辑器里被撤掉、该写墓碑的既有行，`errors` 是中文原因（单条丢弃或整批拒写）。
 */
export interface ReminderPlan {
  rows: PlannedReminderRow[]
  keepIds: string[]
  removeIds: string[]
  errors: string[]
}

const cloneEmpty = (errors: string[]): ReminderPlan => ({ rows: [], keepIds: [], removeIds: [], errors })

/** 码位序比较（与 `idb.ts` 的 `cmpStr` 同口径）：`localeCompare` 会随 locale 变，排出来的序两端不一致。 */
const cmpStr = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0)

/**
 * 把编辑器里那一组输入展成待写的提醒行（**改期联动的唯一实现处**，spec §6.1）。
 *
 * 输入是"编辑器此刻交回的东西"：`absoluteAts` 是绝对时刻入口交回的时刻、`offsetMinutes` 是
 * "提前 N 分钟"入口交回的分钟数。`task.due_at` 变了会怎样，全在这里判：
 * 相对型按 `due_at - N` 重算（id 不变 → 原地改），绝对型一字不动（它的 id 由它自己的时刻派生，
 * 与 `due_at` 无关，所以连"差值恰好是整数分钟"那种旧行也不会被搬走）。
 *
 * 时刻有效性（"不留一条永不发生的提醒"）的口径，两条判据分别长这样，都在 `reminder.test.ts` 有具名用例：
 * - 相对型：任务的**截止日已过点**（`due_at < now`）就整条判红。这条**照旧**，因为相对型本来就是从
 *   `due_at` 派生的，截止日过了它就没有落点（`now === due_at` 时"提前 10 分钟"仍然写得进去，
 *   那是"到点这刻刚过"的现场，界面要给用户留这条路）；
 * - 绝对型：`remind_at <= now` 就判红，**与 `due_at` 无关**（控制器 裁-1，2026-10-05 的裁决）。三条理由：
 *   ① 落一条永不发生的行不是"无害"：它会在界面上显示成一个永远不会响的提醒，而用户以为它在工作 ——
 *      本仓对"看起来在工作"的东西最严厉；
 *   ② 上一版在这里多写了一个 `&& remind_at >= due_at`，是为了让「用户把提醒改成绝对时刻之后不再跟 due_at 走」
 *      那格通过。但那格守的从来不是"过去时刻能落库"，它守的是"改成绝对型之后不再跟着 due_at 搬"，
 *      那个目的用一个**将来**的绝对时刻一样能验，而且验得更干净（同一格的夹具已按 裁-1 换成 `T0 + 10 * DAY`）；
 *   ③ 判据里只留一个与"过去"有关的条件，就不需要再回答"过去的哪一段可以留"这种问题 ——
 *      上一版那个洞（早于截止日的过去时刻照样落库）正是第二段条件留下的。
 *   直接守卫那条裁决的用例是「过去的绝对时刻一律判红，与 due_at 无关」：`due` 在未来、`absAt` 在过去。
 *
 * 上限 8 条与"任务不在视图里 / 在回收站里"是**整批拒**（一个字节都不写），
 * 单条的非法输入是**逐条丢 + 一句中文错误**，其余行照写。
 * 纯函数：不改传进来的数组，同一组入参两次调用逐字节相同（所以它可以直接进快照与测试）。
 */
export function planReminders(
  tasks: readonly Task[],
  existingReminders: readonly Reminder[],
  task: Task,
  absoluteAts: readonly number[],
  offsetMinutes: readonly number[],
  nowMs: number,
): ReminderPlan {
  const subject = tasks.find((t) => t.id === task.id)
  if (subject === undefined) {
    return cloneEmpty([`任务不存在（它不在这份视图里），先把任务建出来再加提醒：${task.id}`])
  }
  if (subject.deleted_at !== null) {
    return cloneEmpty(['这条任务在回收站里，恢复它才能改提醒：回收站里的任务不排提醒'])
  }

  const given = absoluteAts.length + offsetMinutes.length
  if (given > MAX_REMINDERS_PER_TASK) {
    return cloneEmpty([`每个任务最多 ${String(MAX_REMINDERS_PER_TASK)} 条提醒（这一次给了 ${String(given)} 条），一条都没写`])
  }

  const errors: string[] = []
  type Candidate = { id: string; remind_at: number; offset_minutes: number | null }
  const candidates: Candidate[] = []
  const due = subject.due_at

  for (const at of absoluteAts) {
    if (typeof at !== 'number' || !Number.isInteger(at) || at <= 0) {
      errors.push(`提醒的时刻必须是有效的时间戳整数（UTC 毫秒），收到的是 ${String(at)}`)
      continue
    }
    // 裁-1：绝对型判红只看"过没过点"。`<=` 含恰好等于 now 的那一发（它与相对型、与 upcomingReminders
    // 的下界同一个口径：那一发已经响不了第二次，落库就是留一条永不发生的行）。与 due_at 无关。
    if (at <= nowMs) {
      errors.push(`提醒的时刻已经过了（它不晚于现在 ${String(nowMs)}，这样的提醒永远不会响）：换一条将来的时刻`)
      continue
    }
    candidates.push({ id: reminderAbsoluteId(subject.id, at), remind_at: at, offset_minutes: null })
  }

  for (const m of offsetMinutes) {
    if (due === null) {
      errors.push('这条"提前几分钟"的提醒没有落点：任务还没有截止日')
      continue
    }
    if (!isOffsetInRange(m)) {
      errors.push(`提前量必须是 1..${String(MAX_RELATIVE_OFFSET_MINUTES)} 分钟之间的整数，收到的是 ${String(m)}`)
      continue
    }
    if (due < nowMs) {
      errors.push('任务的截止日已经过了，这条提前提醒永远不会响')
      continue
    }
    const id = deriveRelativeId(subject.id, m)
    if (id === null) {
      // 与上面那句 `isOffsetInRange` 同一个判据（走两遍），正常路径到不了这里；宁可大声报错也不回绕。
      errors.push(`提前量 ${String(m)} 分钟没有可用的派生 id（16 位装不下）`)
      continue
    }
    candidates.push({ id, remind_at: due - m * MINUTE_MS, offset_minutes: m })
  }

  // 同一时刻只留一条：同一个 notifyKey 排两次就是"同一条提醒响两遍"（去重表的键与通知 id 都同源）。
  // 相对型优先 —— 它带改期联动，绝对型没有；同刻并存时留会跟着截止日走的那一条。
  const deduped = new Map<number, Candidate>()
  for (const c of candidates) {
    const prior = deduped.get(c.remind_at)
    if (prior === undefined || (prior.offset_minutes === null && c.offset_minutes !== null)) {
      deduped.set(c.remind_at, c)
    }
  }

  // 只比对**本任务**的既有 live 行：别的任务的行、以及回收站里的行都不该被这次编辑搬动或删除。
  const existing = existingReminders.filter((r) => r.task_id === subject.id && r.deleted_at === null)
  const existingById = new Map<string, Reminder>(existing.map((r): [string, Reminder] => [r.id, r]))

  const allRows: PlannedReminderRow[] = []
  const keeps: string[] = []
  const plannedIds = new Set<string>()
  let dirty = false
  for (const c of deduped.values()) {
    plannedIds.add(c.id)
    const prior = existingById.get(c.id)
    // 通道沿用库里那一行的选择（用户勾过 push 就不能被一次改期抹回 local）；新行默认 local（email 在界面上是置灰的）。
    const channel = prior?.channel ?? 'local'
    allRows.push({ id: c.id, task_id: subject.id, remind_at: c.remind_at, channel, offset_minutes: c.offset_minutes })
    if (prior !== undefined && prior.remind_at === c.remind_at) keeps.push(c.id)
    else dirty = true
  }

  // **整批口径**（两格用例各钉一半，合起来才是完整的一条）：
  // - 一条都不必写时 `rows` 空着、id 全进 `keepIds` —— 一字没改就别再抬一次 LWW 戳，
  //   否则别的设备每轮同步都白收一次"内容一模一样"的冲突（`reminder.test.ts` 的「已存在且完全一致的行进 keepIds」）；
  // - 只要有一条要写（典型现场：改了截止日，相对行被搬走），这一批**全部**交回 `rows`，
  //   `keepIds` 空 —— 半批落地会让用户撤销那次编辑时只撤回一半，
  //   而"绝对型不许跟着 due_at 走"那一格要求的正是：重算之后的整批都摆在调用方手边上
  //   （未变的那条带的是它自己的 `remind_at` 与它自己的派生 id，一个数字都没动）。
  return {
    // 写进库的顺序与排期一致：按 remind_at 升序，同刻（被去重了也不会出现）再按 id 定序。
    rows: dirty ? allRows.sort((a, b) => a.remind_at - b.remind_at || cmpStr(a.id, b.id)) : [],
    keepIds: dirty ? [] : keeps,
    removeIds: existing.filter((r) => !plannedIds.has(r.id)).map((r) => r.id),
    errors,
  }
}

// —— 未来窗口投影 ————————————————————————————————————————————

/** `upcomingReminders` 的输入：视图那份行数组 + `reminders`（装配层 Task 6 才把它装进 `state`）。 */
export interface ReminderViewInput extends ViewInput {
  reminders: readonly Reminder[]
}

export interface UpcomingOptions {
  /** 窗口起点，含端点（缺省读视图自己的 `now`）。 */
  nowMs?: number
  /** 窗口长度，缺省 14 天（`REMINDER_HORIZON_MS`）。 */
  horizonMs?: number
}

/**
 * 排期输出的一条：端上的闹钟、快照文件里的 `reminders[]`、界面上的徽章读的都是它。
 * `key` 与 `notification_id` 同源同输入（一个给去重表、一个给 Android 的 Int id），
 * 少带一个字段就要在 Kotlin 那边再算一遍 —— 那正是两端漂移的入口。
 */
export interface ScheduledReminder {
  id: string
  task_id: string
  remind_at: number
  title: string
  key: string
  notification_id: number
}

/**
 * 未来窗口里"该响的提醒"：按 `remind_at` 升序，同一时刻按 `(task_id, id)` 定序
 * （与传入顺序无关，所以快照与闹钟重排不会因为数组顺序不同而给出不同的差集）。
 *
 * 判据全在这里，界与 Kotlin 都不重算（spec §3、§6.1）：
 * - 任务不在视图里、已完成、在回收站里 → 不排；
 * - 提醒自己是墓碑 → 不排；
 * - `delivered_at` **不参与筛选**：那是给界面看的提示性字段，而且"我响过没有"是每台设备各自的事实
 *   （R-P3-4），设备各自的事实只记在本地表 `notified_keys` 里；
 * - 窗口 `[now, now + horizon)`：恰好等于 `now` 的那条算该响（漏了它就永久漏掉，闹钟不会回头排它），
 *   恰好等于上界的那条算下轮再说（上界是给通道 A 的能力界，不是"能延多远"）。
 */
export function upcomingReminders(v: ReminderViewInput, opts: UpcomingOptions = {}): ScheduledReminder[] {
  const nowMs = opts.nowMs ?? v.now
  const horizonMs = opts.horizonMs ?? REMINDER_HORIZON_MS
  const end = nowMs + horizonMs
  const live = new Map<string, Task>(
    v.tasks.filter((t) => t.deleted_at === null && t.done_at === null).map((t): [string, Task] => [t.id, t]),
  )
  const out: ScheduledReminder[] = []
  for (const r of v.reminders) {
    if (r.deleted_at !== null) continue
    if (r.remind_at < nowMs || r.remind_at >= end) continue
    const task = live.get(r.task_id)
    if (task === undefined) continue
    out.push({
      id: r.id,
      task_id: r.task_id,
      remind_at: r.remind_at,
      title: task.title,
      key: notifyKey(r.task_id, r.remind_at),
      notification_id: notificationId(r.task_id, r.remind_at),
    })
  }
  return out.sort((a, b) => a.remind_at - b.remind_at || cmpStr(a.task_id, b.task_id) || cmpStr(a.id, b.id))
}

// —— 去重表的清理 ————————————————————————————————————————————

/**
 * 快照压缩时顺带删掉的键（spec §6.2：不留一个单独的定时器）。
 * 返回**该删的那些键**，顺序跟着传进来的行序，调用方拿到就直接删。
 *
 * 三条判据各有受害者：
 * - `at >= now - keepMs` 的留着：30 天内的弹窗记录还在防重复；
 * - 恰好 30 天那一条**留着**（边界含），早一毫秒才走 —— 上界写成 `<` 会让当天那条被提前踢掉；
 * - `at` 不是有限数字的脏行**删掉**：它既不满足"近 30 天"，也永远读不出到期，留着就是去重表只进不出；
 * - `at > now`（时钟异常 / 回拨）的那条**不许删**：它还在自己的 30 天里，删了就等于允许同一提醒再弹一次。
 */
export function pruneNotifiedKeys(
  rows: readonly NotifiedKeyRow[],
  nowMs: number,
  keepMs: number = NOTIFIED_KEY_KEEP_MS,
): string[] {
  const floor = nowMs - keepMs
  const out: string[] = []
  for (const r of rows) {
    if (!Number.isFinite(r.at)) {
      out.push(r.key)
      continue
    }
    if (r.at < floor) out.push(r.key)
  }
  return out
}
