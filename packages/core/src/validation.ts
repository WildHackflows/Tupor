// 三端唯一的行级规则源：客户端写入与服务器 push 校验共用这里的 clean/validateXxx，
// 目的就是把"本地存得进去、上传被拒"这类前后端规则漂移一次性消灭。
import type { SyncedTable } from './columns.js'
import { taskTagId } from './id.js'
import { normalizeRepeatRule } from './repeat.js'

export const LIMITS = { title: 500, note: 20000, listName: 50, tagName: 30, color: 20, icon: 20, repeatRule: 50 }

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] }

// 只有 string/number 才是可入库的文本；null/undefined/对象/数组一律归零，绝不把 '[object Object]' 写进去。
export function clean(s: unknown, max = 100): string {
  if (typeof s !== 'string' && typeof s !== 'number') return ''
  return String(s).replace(/[<>]/g, '').trim().slice(0, max)
}

const ok = <T,>(value: T): ValidationResult<T> => ({ ok: true, value })
const fail = (...errors: string[]): ValidationResult<never> => ({ ok: false, errors })

// 非法时同样返回 null：调用方只在 errs 为空时才用这些值组装 patch，错误分支不会读到它。
function intOrNull(v: unknown, name: string, errs: string[]): number | null {
  if (v === null || v === undefined) return null
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) { errs.push(`${name} 必须是非负整数毫秒或 null`); return null }
  return v
}
function intOf(v: unknown, name: string, errs: string[], dflt = 0): number {
  if (typeof v !== 'number' || !Number.isInteger(v)) { errs.push(`${name} 必须是整数`); return dflt }
  return v
}
// 时间戳字段专用：`client_updated_at` 是 LWW 的比较值，负数或 0 会让该行在所有冲突里
// 固定朝一个方向倾斜，且没有任何一处会报错，所以必须单独设一条下限检查。
function timeOf(v: unknown, name: string, errs: string[]): number {
  const n = intOf(v, name, errs, -1)
  if (n <= 0) errs.push(`${name} 必须是正整数毫秒`)
  return n
}
function boolOf(v: unknown, dflt = false): boolean {
  return typeof v === 'boolean' ? v : dflt
}
const HEX = /^#[0-9a-fA-F]{6}$/
function colorOf(v: unknown, errs: string[]): string {
  const c = clean(v, LIMITS.color)
  if (!HEX.test(c)) errs.push('颜色必须是 #rrggbb')
  return c
}
const UUID_RE = /^[0-9a-f-]{36}$/
// Task 9 裁决（spec §5 主键条款冲突）：task_tags 的代理键是 `"<uuid>|<uuid>"`。
// 放宽只经 allowCompositeId 形参对 task_tags 一张表开口；其余表的 id 仍是裸 UUID，
// tasks/lists 想把 '|' 夹带进来照旧被 'id 必须是 UUID' 拒到位（validation.test.ts 钉着）。
const UUID_OR_COMPOSITE_RE = /^[0-9a-f-]{36}(\|[0-9a-f-]{36})?$/
function common(input: Record<string, unknown>, errs: string[], allowCompositeId = false) {
  // max 取 80 而不是 36：task_tags 的代理键是 `"<uuid>|<uuid>"`（73 字符），
  // 在这里被截到 36 会静默退化成 task_id —— 见 Task 9 的复合键裁决。
  const id = clean(input.id, 80)
  const user_id = clean(input.user_id, 64)
  if (!(allowCompositeId ? UUID_OR_COMPOSITE_RE : UUID_RE).test(id)) errs.push('id 必须是 UUID')
  if (!user_id) errs.push('user_id 必填')
  const client_updated_at = timeOf(input.client_updated_at, 'client_updated_at', errs)
  // intOf 只管整数性；rev 同样有下界（负版本号会让该行在 rev 比较里固定判负），
  // 复用 intOf 那条文案，不新增错误串。非整数时 intOf 已经报过错并返回 dflt=0，这里不会重复报。
  const rev = input.rev === undefined ? 0 : intOf(input.rev, 'rev', errs)
  if (rev < 0) errs.push('rev 必须是整数')
  const deleted_at = intOrNull(input.deleted_at, 'deleted_at', errs)
  // updated_at 由服务器在写入时覆写，客户端可省略；省略时跟随 client_updated_at，
  // 显式给了就必须是正整数毫秒（否则 -1/0/1.5 这类脏值都能静默混进同步负载）。
  const updated_at = input.updated_at === undefined ? client_updated_at : timeOf(input.updated_at, 'updated_at', errs)
  return { id, user_id, client_updated_at, rev, deleted_at, updated_at }
}

export type ListPatch = { id: string; user_id: string; rev: number; client_updated_at: number; updated_at: number; deleted_at: number | null; name: string; color: string; icon: string; sort_order: number; archived_at: number | null }
export type TaskPatch = { id: string; user_id: string; rev: number; client_updated_at: number; updated_at: number; deleted_at: number | null; list_id: string; parent_id: string | null; title: string; note: string; due_at: number | null; all_day: boolean; priority: 0 | 1 | 2 | 3 | 4; done_at: number | null; sort_order: number; repeat_rule: string | null; repeat_from: number | null }
export type TagPatch = { id: string; user_id: string; rev: number; client_updated_at: number; updated_at: number; deleted_at: number | null; name: string; color: string }
export type TaskTagPatch = { id: string; user_id: string; rev: number; client_updated_at: number; updated_at: number; deleted_at: number | null; task_id: string; tag_id: string }
export type ReminderPatch = { id: string; user_id: string; rev: number; client_updated_at: number; updated_at: number; deleted_at: number | null; task_id: string; remind_at: number; delivered_at: number | null; channel: 'local' | 'email' | 'push' }
export type CalendarEventPatch = { id: string; user_id: string; rev: number; client_updated_at: number; updated_at: number; deleted_at: number | null; uid: string; title: string; note: string; location: string; start_at: number; end_at: number | null; all_day: boolean; source: 'local' | 'caldav'; calendar_name: string; remind_minutes: number | null; android_event_id: string | null }

export function validateList(input: unknown): ValidationResult<ListPatch> {
  const errs: string[] = []
  const src = Object(input) as Record<string, unknown>
  const c = common(src, errs)
  const name = clean(src.name, LIMITS.listName)
  if (!name) errs.push('清单名称不能为空')
  const color = colorOf(src.color, errs)
  const icon = clean(src.icon, LIMITS.icon) || 'list'
  const sort_order = intOf(src.sort_order ?? 0, 'sort_order', errs)
  const archived_at = intOrNull(src.archived_at, 'archived_at', errs)
  return errs.length ? fail(...errs) : ok({ ...c, name, color, icon, sort_order, archived_at })
}

export function validateTask(input: unknown): ValidationResult<TaskPatch> {
  const errs: string[] = []
  const src = Object(input) as Record<string, unknown>
  const c = common(src, errs)
  const title = clean(src.title, LIMITS.title)
  if (!title) errs.push('标题不能为空')
  const list_id = clean(src.list_id, 36)
  if (!/^[0-9a-f-]{36}$/.test(list_id)) errs.push('必须归属某个清单')
  const parent_id = src.parent_id == null ? null : clean(src.parent_id, 36)
  if (parent_id !== null && !/^[0-9a-f-]{36}$/.test(parent_id)) errs.push('父任务 id 非法')
  const note = clean(src.note ?? '', LIMITS.note)
  const due_at = intOrNull(src.due_at, 'due_at', errs)
  const all_day = boolOf(src.all_day, true)
  const priority = (src.priority ?? 0) as TaskPatch['priority']
  if (![0, 1, 2, 3, 4].includes(priority)) errs.push('优先级只能是 none/1/2/3/4')
  const done_at = intOrNull(src.done_at, 'done_at', errs)
  const sort_order = intOf(src.sort_order ?? 0, 'sort_order', errs)
  // P1 到这里只是「任意 ≤50 字符的串」；P4 起它必须读得懂（语法与规范形只在 repeat.ts 定义一次）。
  // 收紧的是同一份规则、双端同时生效：本地写入口与服务器 push 调的都是这个函数，
  // 所以不存在"本地存得进去、上传被拒"那种漂移，只会两边一起判红。
  const repeatRaw = src.repeat_rule == null ? null : clean(src.repeat_rule, LIMITS.repeatRule)
  const repeat_rule = repeatRaw === null ? null : normalizeRepeatRule(repeatRaw)
  if (repeatRaw !== null && repeat_rule === null) errs.push('重复规则只能是 every:<间隔>:<d|w|m|y>')
  const repeat_from = intOrNull(src.repeat_from, 'repeat_from', errs)
  // 三条跨字段判据：没有截止日就没有「下一次」的锚；锚点缺了就无从钳位（每月 31 日那条序列靠它）；
  // 子任务带规则会让"下一次发生"该挂在哪棵父树下这个问题没有答案 —— 界面（TaskEditor）只把规则开给根任务。
  if (repeat_rule !== null) {
    if (due_at === null) errs.push('重复任务必须有截止日')
    if (repeat_from === null) errs.push('重复任务必须记录系列锚点')
    if (parent_id !== null) errs.push('子任务不设重复规则')
  }
  return errs.length ? fail(...errs) : ok({ ...c, list_id, parent_id, title, note, due_at, all_day, priority, done_at, sort_order, repeat_rule, repeat_from })
}

export function validateTag(input: unknown): ValidationResult<TagPatch> {
  const errs: string[] = []
  const src = Object(input) as Record<string, unknown>
  const c = common(src, errs)
  const name = clean(src.name, LIMITS.tagName)
  if (!name) errs.push('标签名不能为空')
  const color = colorOf(src.color, errs)
  return errs.length ? fail(...errs) : ok({ ...c, name, color })
}

export function validateTaskTag(input: unknown): ValidationResult<TaskTagPatch> {
  const errs: string[] = []
  const src = Object(input) as Record<string, unknown>
  const task_id = clean(src.task_id, 36)
  const tag_id = clean(src.tag_id, 36)
  if (!UUID_RE.test(task_id)) errs.push('task_id 非法')
  if (!UUID_RE.test(tag_id)) errs.push('tag_id 非法')
  // 复合键裁决的执法处：id 必须逐字等于 taskTagId(task_id, tag_id)（确定可逆），裸 UUID 也会被它拒下。
  // 只在两侧 id 各自合法时才比对：task_id/tag_id 已经报错时，拿拼出来的残串再比一次只会叠噪音错误，
  // 那会把 'tag_id 非法' 这条已被测试钉住的单一错误现场弄脏。
  if (UUID_RE.test(task_id) && UUID_RE.test(tag_id) && clean(src.id, 80) !== taskTagId(task_id, tag_id)) {
    errs.push('id 必须由 task_id 与 tag_id 拼成')
  }
  const c = common(src, errs, true)
  return errs.length ? fail(...errs) : ok({ ...c, task_id, tag_id })
}

export function validateReminder(input: unknown): ValidationResult<ReminderPatch> {
  const errs: string[] = []
  const src = Object(input) as Record<string, unknown>
  const c = common(src, errs)
  const task_id = clean(src.task_id, 36)
  if (!/^[0-9a-f-]{36}$/.test(task_id)) errs.push('task_id 非法')
  const remind_at = intOf(src.remind_at, 'remind_at', errs, -1)
  if (remind_at <= 0) errs.push('remind_at 必填且为正整数毫秒')
  const delivered_at = intOrNull(src.delivered_at, 'delivered_at', errs)
  const channel = clean(src.channel, 10)
  if (!['local', 'email', 'push'].includes(channel)) errs.push('channel 只能是 local/email/push')
  return errs.length ? fail(...errs) : ok({ ...c, task_id, remind_at, delivered_at, channel: channel as ReminderPatch['channel'] })
}

/**
 * 日程（CalDAV / Nextcloud，2026-12-16）。五条判据，每条都指向一种真实的两端分叉：
 *
 * 1. **`uid` 必填且不许带控制字符**：它是 iCalendar 的身份，空串会让两条不同日程在 Nextcloud 那边
 *    撞成同一个 `VEVENT`。`clean()` 已经去掉了 `<>`，这里再挡掉换行 —— UID 会被拼进
 *    `CalendarContract.Events._SYNC_ID`，一个换行就能让 DAVx⁵ 的 URI 拼接错位。
 * 2. **`start_at` 必须是正整数毫秒**：`intOf` 的缺省值 -1 会让"没填开始时间"变成 1970 年前一秒，
 *    而日历屏按 `start_at` 分桶，那条会掉进一个用户永远翻不到的月份。
 * 3. **`end_at` 要么 null 要么严格晚于 `start_at`**：零时长用 null 表示，不用 `end_at === start_at` ——
 *    两种写法在 `CalendarContract` 那边语义不同（前者是"没有结束"，后者是"瞬间结束"），
 *    混着写会让写回时凭空多出一条 0 分钟的日程。
 * 4. **`source` 只认两个字面量**：它是"这条能不能写回系统日历"的唯一判据，
 *    认不出的值会让写回路径在 `if (source === 'caldav')` 那一句静默跳过。
 * 5. **`remind_minutes` 是 0..40320（28 天）的整数或 null**：0 是"开始时提醒"，
 *    上限取 4 周是因为 `CalendarContract.Reminders` 的 MINUTES 是 INTEGER 而负值表示"结束后提醒"，
 *    本站不做那一种；再大的数在系统日历里不会响，留着只会让界面显示一个骗人的铃铛。
 */
export function validateCalendarEvent(input: unknown): ValidationResult<CalendarEventPatch> {
  const errs: string[] = []
  const src = Object(input) as Record<string, unknown>
  const c = common(src, errs)
  const uid = clean(src.uid, 255)
  if (!uid) errs.push('日程 UID 不能为空')
  // `clean()` 不去换行；UID 会被拼进同步标识，换行/制表符一律拒。
  if (/[\u0000-\u001f\u007f]/.test(uid)) errs.push('日程 UID 不许含控制字符')
  const title = clean(src.title, LIMITS.title)
  if (!title) errs.push('日程标题不能为空')
  const note = clean(src.note ?? '', LIMITS.note)
  const location = clean(src.location ?? '', LIMITS.listName)
  const start_at = intOf(src.start_at, 'start_at', errs, -1)
  if (start_at <= 0) errs.push('start_at 必填且为正整数毫秒')
  const end_at = intOrNull(src.end_at, 'end_at', errs)
  // 只在两个都合法时比大小：`start_at` 已经报错时再比一次只会叠一条噪音错误。
  if (start_at > 0 && end_at !== null && end_at <= start_at) errs.push('结束时间必须晚于开始时间')
  const all_day = boolOf(src.all_day, false)
  const source = clean(src.source, 10) || 'local'
  if (!['local', 'caldav'].includes(source)) errs.push('source 只能是 local/caldav')
  const calendar_name = clean(src.calendar_name ?? '', LIMITS.listName)
  const remindRaw = src.remind_minutes
  const remind_minutes = remindRaw === null || remindRaw === undefined ? null : intOf(remindRaw, 'remind_minutes', errs, -1)
  if (remind_minutes !== null && (remind_minutes < 0 || remind_minutes > 40320)) {
    errs.push('提醒提前量必须在 0 到 40320 分钟之间')
  }
  // 系统日历那边的行号。`null` 是正常值（手建的日程在系统日历里还不存在）；
  // 给了就必须是十进制数字串 —— 它会原样交给 `ContentUris.withAppendedId`，形态不对是原生侧抛。
  const androidRaw = src.android_event_id
  const android_event_id = androidRaw === null || androidRaw === undefined ? null : clean(androidRaw, 32) || null
  if (android_event_id !== null && !/^\d+$/.test(android_event_id)) {
    errs.push('系统日历行号必须是十进制数字')
  }
  return errs.length
    ? fail(...errs)
    : ok({
        ...c, uid, title, note, location, start_at, end_at, all_day,
        source: source as CalendarEventPatch['source'], calendar_name, remind_minutes, android_event_id,
      })
}

// 计划片段这里写的是 ValidationResult<any>，而 eslint recommended 把 no-explicit-any 定为 error。
// 用五张表 patch 的联合类型顶上：既不留 eslint-disable，也保住调用方 `v.value.id` 的直接读法（Task 19/23 都这么写）。
export const VALIDATORS: Record<SyncedTable, (input: unknown) => ValidationResult<ListPatch | TaskPatch | TagPatch | TaskTagPatch | ReminderPatch | CalendarEventPatch>> = {
  lists: validateList,
  tasks: validateTask,
  tags: validateTag,
  task_tags: validateTaskTag,
  reminders: validateReminder,
  calendar_events: validateCalendarEvent,
}
