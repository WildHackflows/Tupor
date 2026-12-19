import { describe, expect, it } from 'vitest'
import {
  MAX_REMINDERS_PER_TASK, MAX_RELATIVE_OFFSET_MINUTES, REMINDER_HORIZON_MS,
  notificationId, notifyKey, planReminders, pruneNotifiedKeys, relativeOffsetOfReminderId,
  reminderAbsoluteId, reminderRelativeId, upcomingReminders,
} from '../src/reminder.js'
import type { Reminder, Task } from '../src/types.js'
import type { ViewInput } from '../src/views.js'

/**
 * Task 1（P3 批1）A 段：`packages/core/src/reminder.ts` —— 提醒语义的唯一来源。
 *
 * 每条用例先说清它守的不变量与受害者（本仓规矩：写不出受害者就不配占一格）。
 * ① `notificationId` 那张向量表是**跨语言契约**：期望值是 `.superpowers/sdd/2026-10-05-tupor-p3/ref-notification-id.cjs`
 *    那份**独立**参考实现（直接从 FNV-1a 规范手写、不 import 被测代码）算出来的字面量。
 *    受害者：批4 的 Kotlin 侧 `notificationId`，以及 Android `NotificationManagerCompat.notify(id)` ——
 *    两侧算出不同 id，同一条提醒就在同一台手机上响两遍（spec §3 那句话就是这个意思）。
 *    **口径只有一句话，钉死它：输入串逐 UTF-16 code unit 参与运算（JS `charCodeAt(i)` / Kotlin `s[i].code`），
 *    不是 UTF-8 字节（`toByteArray()`），也不是 codePoint（`codePoints()`）。** 表里那三条非 ASCII 向量存在的
 *    唯一理由就是这个：剩下六条 `task_id` 全是 ASCII，两种读法算出**同一组数字**，所以只用那六条对齐等于没对齐
 *    （task-1a 报告 §7-2 点名的洞，控制器 裁-2 的裁决）。三条非 ASCII 期望值由控制器一份独立新写的
 *    BigInt 实现复算，不读被测代码也不读 `ref-notification-id.cjs`。
 * ② `planReminders` 的"相对型判据"只看**已落地行的 `id`**（名字派生），不看 `due_at - remind_at` 的分钟差。
 *    受害者：用户把一条提醒改成绝对时刻之后再改截止日，那个绝对时刻会被"差值恰好是整数分钟"那种判据搬走。
 * ③ `upcomingReminders` 在 core 判"已完成/墓碑不响"，界与 Kotlin 都不重算（spec §3、§6.1）。
 * ④ `pruneNotifiedKeys` 的 30 天线是快照压缩唯一的去重表清理入口（spec §6.2）。
 */

const T0 = 1_700_000_000_000
const TASK_ID = '00000000-0000-7000-8000-000000000001'
const TASK_ID2 = '00000000-0000-7000-8000-000000000002'
const MIN = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

const mkTask = (id: string, over: Partial<Task> = {}): Task => ({
  id, user_id: 'u1', rev: 0, client_updated_at: T0, updated_at: T0, deleted_at: null,
  list_id: '00000000-0000-7000-8000-00000000000a', parent_id: null, title: '交报告', note: '',
  due_at: null, all_day: false, priority: 0, done_at: null, sort_order: 1024, repeat_rule: null, repeat_from: null,
  ...over,
})

const mkReminder = (over: Partial<Reminder> & { id: string; task_id: string; remind_at: number }): Reminder => ({
  user_id: 'u1', rev: 0, client_updated_at: T0, updated_at: T0, deleted_at: null, delivered_at: null, channel: 'local',
  ...over,
})

/** 计划里常用的一整套入参：任务有截止日、一条绝对 + 一条相对。 */
const dueTask = (due_at: number, over: Partial<Task> = {}): Task => mkTask(TASK_ID, { due_at, ...over })

describe('notificationId：跨语言的稳定 32 位 id', () => {
  /**
   * 固定向量表（brief A.5 要求"把期望值当字面量写死"）。
   * 第 3、4 条的原始 FNV-1a 值符号位是 1（`0x859a11d1` / `0x8c0c039f`）：
   * 少了 `>>> 0` 就得到负数、少了 `& 0x7fffffff` 就得到 >2^31 的值 —— 这两条就是那两个变异的受害者。
   * 末尾三条是 裁-2 追加的**非 ASCII**向量（原有六条一字不动）：它们是这张表里唯一能分辨
   * "逐 UTF-16 code unit"与"逐 UTF-8 字节 / 逐 codePoint"的输入。`任务🔔` 里那个 🔔 是代理对
   * （UTF-16 里 2 个 code unit / UTF-8 里 4 个字节 / 码位只有 1 个），所以那一条同时把两种错的写法都钉死。
   */
  const VECTORS: ReadonlyArray<readonly [string, number, number]> = [
    ['00000000-0000-7000-8000-000000000001', 1_700_000_000_000, 1_470_190_117],
    ['00000000-0000-7000-8000-000000000002', 1_700_000_000_000, 4_613_120],
    ['00000000-0000-7000-8000-000000000001', 1_893_456_000_000, 93_983_185],
    ['f47ac10b-58cc-4372-a567-0e02b2c3d479', 1, 202_113_951],
    ['task', 1_767_225_600_000, 764_954_764],
    ['00000000-0000-7000-8000-0000000000ff', 2_147_483_647, 1_064_644_394],
    // —— 裁-2：分辨 UTF-16 code unit / UTF-8 字节 / codePoint 三种读法的三条 ——
    ['任务🔔', 1_700_000_000_000, 691_723_928],
    ['买牛奶', 1_767_225_600_000, 2_104_413_094],
    ['café', 1, 1_176_648_483],
  ]

  /**
   * 同一组输入的**另外两种口径**会算出什么，也当字面量写在这里（不是从实现里读的）。
   * 目的是让"红"能自己说明错在哪一侧：Kotlin 侧写成 `message.toByteArray()`（UTF-8）或
   * `message.codePoints()`（码位）时，测试报出来的就是它算错的那一侧的数字，而不是一句 toBe 失败。
   */
  const WRONG_READINGS: ReadonlyArray<readonly [string, number, number, number, number]> = [
    // [task_id, remind_at, 要的数字(UTF-16), 错的数字(UTF-8 字节), 错的数字(codePoint)]
    ['任务🔔', 1_700_000_000_000, 691_723_928, 1_340_541_604, 435_969_983],
    ['买牛奶', 1_767_225_600_000, 2_104_413_094, 1_635_732_009, 2_104_413_094],
    ['café', 1, 1_176_648_483, 191_302_906, 1_176_648_483],
  ]

  it('钉死这张向量表：批4 的 Kotlin 实现必须逐字节对齐同一组数字', () => {
    for (const [task_id, remind_at, want] of VECTORS) {
      expect(notificationId(task_id, remind_at), `(${task_id}, ${String(remind_at)})`).toBe(want)
    }
  })

  it('三条非 ASCII 向量钉的是"逐 UTF-16 code unit"这一种读法：换成 UTF-8 字节或 codePoint 就红在这三条上', () => {
    // 一次收集三条再比，是为了让变异/错实现时**三条都点名**，而不是循环到第一条就抛。
    const bad: string[] = []
    for (const [task_id, remind_at, want] of WRONG_READINGS) {
      const got = notificationId(task_id, remind_at)
      if (got !== want) bad.push(`${notifyKey(task_id, remind_at)} → 实测 ${String(got)}，UTF-16 code unit 口径应为 ${String(want)}`)
    }
    expect(bad, '唯一口径：逐 UTF-16 code unit（JS charCodeAt / Kotlin s[i].code）').toEqual([])
    // `任务🔔` 那一条额外钉住码位读法：🔔 是代理对，按码位迭代就少喂两个"字符"，算出另一个 id。
    expect(notificationId('任务🔔', 1_700_000_000_000), 'codePoint 读法必须不等于 435969983').not.toBe(435_969_983)
  })

  it('值域是 [0, 2^31-1] 的整数：Android 的 notification id 是 Int', () => {
    for (const [task_id, remind_at] of VECTORS) {
      const id = notificationId(task_id, remind_at)
      expect(Number.isInteger(id), `${task_id} 的 id 不是整数`).toBe(true)
      expect(id).toBeGreaterThanOrEqual(0)
      expect(id).toBeLessThanOrEqual(0x7fffffff)
    }
    // 再扫一遍"符号位为 1"那一大片输入：任何一条落出上界都是 Kotlin 侧的 IllegalArgumentException。
    for (let k = 0; k < 200; k += 1) {
      const id = notificationId(TASK_ID, T0 + k * 7 * MIN)
      expect(id).toBeGreaterThanOrEqual(0)
      expect(id).toBeLessThanOrEqual(0x7fffffff)
    }
  })

  it('同一输入两次调用相等（同步、无平台依赖、无随机）', () => {
    expect(notificationId(TASK_ID, T0)).toBe(notificationId(TASK_ID, T0))
    expect(notificationId('', 0)).toBe(notificationId('', 0))
  })

  it('不同 (task_id, remind_at) 得到不同 id：判据是逐对字面比较，不是"随机抽一批无碰撞"', () => {
    const seen = new Map<number, string>()
    // 3 个任务 × 6 个时刻 = 18 个输入，逐一两两比较：171 对，全都要不相等。
    const keys: string[] = []
    for (const t of [TASK_ID, TASK_ID2, 'task']) {
      for (const at of [1, 2, T0, T0 + MIN, T0 + DAY, 2_147_483_647]) keys.push(`${t}|${String(at)}`)
    }
    for (const k of keys) {
      const [t, at] = k.split('|')
      const id = notificationId(String(t), Number(at))
      const prior = seen.get(id)
      expect(prior === undefined, `${k} 与 ${String(prior)} 撞在同一个 id ${String(id)} 上`).toBe(true)
      seen.set(id, k)
    }
  })

  it('输入拼接与 notifyKey 同源：同一个键串喂给两边', () => {
    expect(notifyKey(TASK_ID, T0)).toBe(`${TASK_ID}|${String(T0)}`)
    // 把 notifyKey 的产物拆回 (task_id, remind_at) 再算一次，必须得到同一个 id ——
    // 两端（去重表 / 闹钟）用的是同一串，任何一侧多一个空格或少一位数字都会在这里红。
    const key = notifyKey(TASK_ID, T0)
    const at = key.lastIndexOf('|')
    expect(notificationId(key.slice(0, at), Number(key.slice(at + 1)))).toBe(notificationId(TASK_ID, T0))
  })
})

describe('notifyKey：弹窗去重表的键', () => {
  it('格式就是 "<task_id>|<remind_at>"，与 notificationId 的输入逐字相同', () => {
    expect(notifyKey(TASK_ID, 123)).toBe(`${TASK_ID}|123`)
    expect(notifyKey(TASK_ID2, 123)).toBe(`${TASK_ID2}|123`)
  })

  it('remind_at 用十进制无指数形态：1e21 那种科学计数法会把同一时刻写成两个键', () => {
    expect(notifyKey(TASK_ID, 1_700_000_000_000)).toContain('1700000000000')
  })
})

describe('提醒行的身份：相对型的判据只看 id，不看分钟差', () => {
  it('相对型 id 能解回"提前几分钟"，且同一输入算出同一串（确定性）', () => {
    const id = reminderRelativeId(TASK_ID, 10)
    expect(id).toBe(reminderRelativeId(TASK_ID, 10))
    expect(id, 'UUID_RE 只认 36 位 [0-9a-f-]').toMatch(/^[0-9a-f-]{36}$/)
    expect(relativeOffsetOfReminderId(TASK_ID, id)).toBe(10)
  })

  it('换个任务或换个分钟数就是另一个 id，且解不回别人的分钟数', () => {
    const id = reminderRelativeId(TASK_ID, 10)
    expect(reminderRelativeId(TASK_ID2, 10)).not.toBe(id)
    expect(reminderRelativeId(TASK_ID, 15)).not.toBe(id)
    // 别人的行拿到这个 task 下面必须判"不是我的相对型"，不能巧合解出 10。
    expect(relativeOffsetOfReminderId(TASK_ID2, id)).toBeNull()
  })

  it('uuidv7 与重复发生行的 id 绝不会被读成相对型：版本位是结构性的，不靠概率', () => {
    // uuidv7 的第 15 个十六进制字符恒为 '7'，repeatOccurrenceId 恒为 '5'，相对型恒为 'f'。
    for (let k = 0; k < 50; k += 1) {
      const randomLike = `0f5f4a3c-1b2c-4d5e-8f00-${String(1e11 + k).slice(0, 12)}7`
      expect(relativeOffsetOfReminderId(TASK_ID, randomLike)).toBeNull()
    }
    expect(relativeOffsetOfReminderId(TASK_ID, '00000000-0000-4000-8000-00000000000f')).toBeNull()
  })

  it('绝对型的派生 id 与相对型不同一家，且解不回分钟数', () => {
    const abs = reminderAbsoluteId(TASK_ID, T0)
    expect(abs).toMatch(/^[0-9a-f-]{36}$/)
    expect(reminderAbsoluteId(TASK_ID, T0)).toBe(abs)
    expect(reminderAbsoluteId(TASK_ID, T0 + 1)).not.toBe(abs)
    expect(relativeOffsetOfReminderId(TASK_ID, abs)).toBeNull()
    expect(abs).not.toBe(reminderRelativeId(TASK_ID, 10))
  })

  it('越界的提前量没有 id（16 位装不下），不静默回绕', () => {
    expect(reminderRelativeId(TASK_ID, MAX_RELATIVE_OFFSET_MINUTES)).not.toBeNull()
    expect(reminderRelativeId(TASK_ID, MAX_RELATIVE_OFFSET_MINUTES + 1)).toBeNull()
    expect(reminderRelativeId(TASK_ID, -1)).toBeNull()
    expect(reminderRelativeId(TASK_ID, 1.5)).toBeNull()
    expect(reminderRelativeId(TASK_ID, Number.NaN)).toBeNull()
  })
})

describe('planReminders：编辑器那一组输入 → 待写的提醒行', () => {
  it('上限 8 条：第 9 条不写，给中文错误，并且一个字节都不写', () => {
    const due = T0 + DAY
    const atList = Array.from({ length: 9 }, (_, i) => due + (i + 1) * MIN)
    const p = planReminders([dueTask(due)], [], dueTask(due), atList, [], due)
    expect(p.rows).toHaveLength(0)
    expect(p.keepIds).toHaveLength(0)
    expect(p.removeIds).toHaveLength(0)
    expect(p.errors.join('；')).toMatch(/最多.*8/)
    expect(MAX_REMINDERS_PER_TASK).toBe(8)
  })

  it('刚好 8 条是允许的（上限是"含 8"，不是"到 7 为止"）', () => {
    const due = T0 + DAY
    const atList = Array.from({ length: 8 }, (_, i) => due + (i + 1) * MIN)
    const p = planReminders([dueTask(due)], [], dueTask(due), atList, [], due)
    expect(p.errors).toEqual([])
    expect(p.rows).toHaveLength(8)
  })

  it('没有截止日时相对型不可用，绝对型照写', () => {
    const p = planReminders([mkTask(TASK_ID)], [], mkTask(TASK_ID), [T0 + DAY], [10], T0)
    expect(p.rows.map((r) => r.remind_at)).toEqual([T0 + DAY])
    expect(p.errors.join('；')).toMatch(/截止日/)
  })

  it('相对型按 due_at - N 分钟展成绝对时刻，并带着自己的提前量与派生 id', () => {
    const due = T0 + DAY
    const p = planReminders([dueTask(due)], [], dueTask(due), [], [10], due)
    expect(p.errors).toEqual([])
    expect(p.rows).toHaveLength(1)
    const row = p.rows[0]
    expect(row?.remind_at).toBe(due - 10 * MIN)
    expect(row?.offset_minutes).toBe(10)
    expect(row?.id).toBe(reminderRelativeId(TASK_ID, 10))
    expect(row?.channel, '新建的提醒默认 local：email 在界面上是置灰的，push 要用户自己勾').toBe('local')
  })

  it('改期联动：due_at 变了，相对型跟着重算，绝对型一字不动', () => {
    const due1 = T0 + DAY
    const due2 = T0 + 3 * DAY
    const absAt = T0 + 2 * DAY
    const first = planReminders([dueTask(due1)], [], dueTask(due1), [absAt], [30], due1)
    expect(first.rows).toHaveLength(2)
    const written = first.rows.map((r) => mkReminder({ id: r.id, task_id: r.task_id, remind_at: r.remind_at, channel: r.channel }))
    // 用户只改了截止日：绝对时刻那条必须留在原地。
    const second = planReminders([dueTask(due2)], written, dueTask(due2), [absAt], [30], due1)
    expect(second.errors).toEqual([])
    const byOffset = second.rows.find((r) => r.offset_minutes === 30)
    expect(byOffset?.remind_at, '相对型要跟着 due_at 走').toBe(due2 - 30 * MIN)
    const abs = second.rows.find((r) => r.offset_minutes === null)
    expect(abs?.remind_at, '绝对型不许跟着 due_at 走').toBe(absAt)
    expect(abs?.id).toBe(reminderAbsoluteId(TASK_ID, absAt))
  })

  it('已存在且完全一致的行进 keepIds，不重复写；计划外的行进 removeIds', () => {
    const due = T0 + DAY
    const absAt = T0 + 2 * DAY
    const p1 = planReminders([dueTask(due)], [], dueTask(due), [absAt], [30], due)
    const landed = p1.rows.map((r) => mkReminder({ id: r.id, task_id: r.task_id, remind_at: r.remind_at, channel: r.channel }))
    const p2 = planReminders([dueTask(due)], landed, dueTask(due), [absAt], [30], due)
    expect(p2.rows, '一字没改就不该再写一遍（每次重写都抬一次 LWW 戳，别的设备白收一次冲突）').toHaveLength(0)
    expect(p2.keepIds.sort()).toEqual(landed.map((r) => r.id).sort())
    expect(p2.removeIds).toEqual([])
    // 用户撤掉那条绝对的：它必须被删，相对的那条留下。
    const p3 = planReminders([dueTask(due)], landed, dueTask(due), [], [30], due)
    expect(p3.removeIds).toEqual([reminderAbsoluteId(TASK_ID, absAt)])
    expect(p3.keepIds).toEqual([reminderRelativeId(TASK_ID, 30)])
    expect(p3.rows).toHaveLength(0)
  })

  it('通道选择存在库里：匹配上的行沿用原 channel，不被重置回 local', () => {
    const due = T0 + DAY
    const absAt = T0 + 2 * DAY
    const landed = [mkReminder({ id: reminderAbsoluteId(TASK_ID, absAt), task_id: TASK_ID, remind_at: absAt, channel: 'push' })]
    const p = planReminders([dueTask(due)], landed, dueTask(due), [absAt], [], due)
    expect(p.rows).toHaveLength(0)
    expect(p.keepIds).toEqual([landed[0]?.id])
    // 改截止日要重写相对行时，绝对行的 push 通道不能被顺手抹掉。
    const landed2 = [mkReminder({ id: reminderRelativeId(TASK_ID, 30), task_id: TASK_ID, remind_at: due - 30 * MIN, channel: 'push' })]
    const p2 = planReminders([dueTask(due + DAY)], landed2, dueTask(due + DAY), [], [30], due)
    expect(p2.rows.map((r) => r.channel)).toEqual(['push'])
    expect(p2.rows[0]?.remind_at).toBe(due + DAY - 30 * MIN)
  })

  it('同一时刻的重复输入只留一条（同 notifyKey 会响两遍）：相对型优先', () => {
    const due = T0 + DAY
    const absAt = due - 10 * MIN
    // 这一格守的不变量是"同一个 remind_at 只留一条、留的是相对型"，与 now 无关；但 裁-1 之后
    // 过去的绝对时刻一律判红，而相对型的那一时刻必然是 `due - N`（早于 due）。于是这里唯一能动的
    // 就是 now：把它挪到那个共同时刻**之前**，absAt 才既合法又仍然与相对型撞在同一刻。
    // 改的只有这一个入参，标题与三条断言一字未动。
    const now = due - 20 * MIN
    const p = planReminders([dueTask(due)], [], dueTask(due), [absAt, absAt], [10, 10], now)
    expect(p.errors).toEqual([])
    expect(p.rows).toHaveLength(1)
    expect(p.rows[0]?.offset_minutes, '同刻重复时保留的是相对型（它带改期联动）').toBe(10)
    expect(p.rows[0]?.id).toBe(reminderRelativeId(TASK_ID, 10))
  })

  it('用户把提醒改成绝对时刻之后，它就不再跟着 due_at 走（判据不被后续编辑坑到）', () => {
    const due1 = T0 + DAY
    const first = planReminders([dueTask(due1)], [], dueTask(due1), [], [10], due1)
    const relRow = first.rows[0]
    expect(relRow).toBeDefined()
    const landed = [mkReminder({ id: relRow?.id ?? '', task_id: TASK_ID, remind_at: relRow?.remind_at ?? 0, channel: 'local' })]
    // 现场：用户把这条的时刻手动改成一个绝对瞬间（编辑器交回 absoluteAts、offsetMinutes 为空）。
    // 夹具字面量按 裁-1 从 `T0 + 5 * HOUR` 换成 `T0 + 10 * DAY`：这条用例守的是"改成绝对型之后不再跟
    // due_at 走"，而本用例里有两次开编辑器的 now（due1 = T0+1d 与 due2 = T0+9d），旧值同时早于两者，
    // 在"过去的绝对时刻一律判红"的新判据下会被直接丢掉 → 三条断言里第一条（removeIds）与第二条都会红。
    // 换成晚于**两个** now 的时刻，守的那件事一个字没少，而且验得更干净（原先它顺带踩在"过去"上，
    // 让"这条能落库"看起来像是判据宽松换来的）。
    const newAbs = T0 + 10 * DAY
    const edited = planReminders([dueTask(due1)], landed, dueTask(due1), [newAbs], [], due1)
    expect(edited.removeIds, '原来那条相对型行要被删掉').toEqual([reminderRelativeId(TASK_ID, 10)])
    expect(edited.rows.map((r) => r.remind_at)).toEqual([newAbs])
    // 再改截止日：这一条已经与 due_at 无关，一步都不许动。
    const due2 = T0 + 9 * DAY
    const landed2 = edited.rows.map((r) => mkReminder({ id: r.id, task_id: r.task_id, remind_at: r.remind_at, channel: r.channel }))
    const after = planReminders([dueTask(due2)], landed2, dueTask(due2), [newAbs], [], due2)
    expect(after.rows).toHaveLength(0)
    expect(after.keepIds).toEqual([reminderAbsoluteId(TASK_ID, newAbs)])
    expect(after.removeIds).toEqual([])
  })

  it('库里那条行的 remind_at 恰好等于 due_at - 整数分钟也不会被误判成相对型', () => {
    const due = T0 + DAY
    const absAt = due - 10 * MIN
    // 这条行是绝对型入口写进去的（id 是绝对型那一族），差值恰好是 10 分钟 —— "整数分钟"判据在这里就会翻车。
    const landed = [mkReminder({ id: reminderAbsoluteId(TASK_ID, absAt), task_id: TASK_ID, remind_at: absAt })]
    const due2 = due + 2 * DAY
    // 同样只动 now 这一个入参（裁-1 之后 absAt 落在 now 之前就直接判红，那三条断言全部失去观察对象）。
    // 本条守的不变量是"判据只看行 id，不看 due_at - remind_at 的分钟差"，与 now 取哪一刻无关：
    // 取一个早于 absAt 的时刻，那条绝对行就仍然"活着"，仍能被这次编辑搬走或留着这两种结局检验。
    const now = T0
    const p = planReminders([dueTask(due2)], landed, dueTask(due2), [absAt], [], now)
    expect(p.rows).toHaveLength(0)
    expect(p.removeIds).toEqual([])
    expect(p.keepIds).toEqual([reminderAbsoluteId(TASK_ID, absAt)])
  })

  it('二次编辑（先改期再改提醒）之后相对型依然认得出来：判据落在 id 上而不是时刻上', () => {
    const due1 = T0 + DAY
    const p1 = planReminders([dueTask(due1)], [], dueTask(due1), [], [15], due1)
    const row1 = p1.rows[0]
    const landed = [mkReminder({ id: row1?.id ?? '', task_id: TASK_ID, remind_at: row1?.remind_at ?? 0 })]
    // 第一次编辑：只改截止日 → 相对行被搬到新时刻（id 不变）。
    const due2 = T0 + 4 * DAY
    const p2 = planReminders([dueTask(due2)], landed, dueTask(due2), [], [15], due2)
    expect(p2.rows).toHaveLength(1)
    expect(p2.rows[0]?.id, '改期不许换掉这一行的身份').toBe(reminderRelativeId(TASK_ID, 15))
    const landed2 = [mkReminder({ id: p2.rows[0]?.id ?? '', task_id: TASK_ID, remind_at: p2.rows[0]?.remind_at ?? 0 })]
    // 第二次编辑：改提醒本身（15 → 20 分钟）→ 老行删、新行写，仍然认得是相对型。
    const p3 = planReminders([dueTask(due2)], landed2, dueTask(due2), [], [20], due2)
    expect(p3.removeIds).toEqual([reminderRelativeId(TASK_ID, 15)])
    expect(p3.rows.map((r) => r.offset_minutes)).toEqual([20])
  })

  it('任务不在 tasks 里 / 在回收站里时不写提醒，给中文错误', () => {
    const due = T0 + DAY
    const missing = planReminders([], [], dueTask(due), [due + MIN], [], due)
    expect(missing.rows).toHaveLength(0)
    expect(missing.errors.join('；')).toMatch(/任务不存在/)

    const trashed = dueTask(due, { deleted_at: due })
    const tomb = planReminders([trashed], [], trashed, [due + MIN], [], due)
    expect(tomb.rows).toHaveLength(0)
    expect(tomb.errors.join('；')).toMatch(/回收站/)
  })

  it('过去与非法的时刻一律判红，不留一条永不发生的提醒', () => {
    const due = T0 + DAY
    const p = planReminders([dueTask(due)], [], dueTask(due), [due], [], due)
    expect(p.rows).toHaveLength(0)
    expect(p.errors.join('；')).toMatch(/已经过|晚于现在/)

    const p2 = planReminders([dueTask(due)], [], dueTask(due), [Number.NaN], [], due)
    expect(p2.rows).toHaveLength(0)
    expect(p2.errors.join('；')).toMatch(/整数|有效/)

    // 相对型落在过去（due 已过点）同样判红，而不是写一条永远不响的行。
    const p3 = planReminders([dueTask(due)], [], dueTask(due), [], [10], due + DAY)
    expect(p3.rows).toHaveLength(0)
    expect(p3.errors.join('；')).toMatch(/已经过|晚于现在/)
  })

  it('过去的绝对时刻一律判红，与 due_at 无关（裁-1：due 在未来也救不回来）', () => {
    // 这条是 裁-1 那条裁决本身的守卫 —— 之前没有。上一轮落的判据是 `remind_at <= now && remind_at >= due_at`，
    // 于是"早于截止日的过去时刻"照样落库（task-1a 报告 §7-1 复现的那一格）。
    // 受害者：界面上那枚"铃 ×1"徽章。落一条永不发生的行不是"无害"，它显示成一个永远不会响的提醒，
    // 而用户以为它在工作；本仓对"看起来在工作"的东西最严厉。
    const now = T0 + DAY
    const due = now + DAY
    const past = now - HOUR
    const p = planReminders([dueTask(due)], [], dueTask(due), [past], [], now)
    expect(p.rows, '过去的绝对时刻一行都不许落库').toHaveLength(0)
    expect(p.keepIds).toHaveLength(0)
    expect(p.errors.join('；'), '给的是中文原因，不是静默丢弃').toMatch(/已经过|晚于现在/)
    // 库里原本躺着那条过去的行时，它在这次编辑里被撤下（写墓碑），而不是"沿用原样继续留在视图里"。
    const landed = [mkReminder({ id: reminderAbsoluteId(TASK_ID, past), task_id: TASK_ID, remind_at: past })]
    const again = planReminders([dueTask(due)], landed, dueTask(due), [past], [], now)
    expect(again.rows).toHaveLength(0)
    expect(again.removeIds, '一条永不发生的既有行该被删掉，而不是留着让界面继续显示它').toEqual([reminderAbsoluteId(TASK_ID, past)])
    // 反过来：due 在未来、时刻也在未来 → 照写（这条判据只砍"过去"，不砍"晚于截止日"）。
    const future = planReminders([dueTask(due)], [], dueTask(due), [now + HOUR], [], now)
    expect(future.errors).toEqual([])
    expect(future.rows.map((r) => r.remind_at)).toEqual([now + HOUR])
  })

  it('提前量越界判红（16 位装不下就大声失败，不许回绕成一个别的分钟数）', () => {
    const due = T0 + DAY
    const p = planReminders([dueTask(due)], [], dueTask(due), [], [MAX_RELATIVE_OFFSET_MINUTES + 1], due)
    expect(p.rows).toHaveLength(0)
    expect(p.errors.join('；')).toMatch(/提前量|分钟/)
  })

  it('提前量上限的边界就是 0xFFFF：MAX-1 与 MAX 都落库，MAX+1 判红且文案点名那个数字', () => {
    // 裁-4 的第一件：上限原来只有 `MAX + 1` 那一格，而且它引用的就是常量本身 —— 把 65535 改成别的数
    // 全表照绿（task-1a 报告 §6 的变异⑧实测"没有具名红"）。这一格把**字面量**写进来，
    // 于是"改数值"与"改语义"分开红：65535 = 0xFFFF 不是随手取的，它是派生 id 末四位能装下的最大值。
    expect(MAX_RELATIVE_OFFSET_MINUTES).toBe(65_535)
    // due 留出 120 天：提前 65535 分钟 ≈ 45.5 天，再近就会把 remind_at 推到 0 以下，
    // 那一格守的是"非正时间戳"那一族，与本条无关。
    const due = T0 + 120 * DAY
    const at = planReminders([dueTask(due)], [], dueTask(due), [], [65_534, 65_535], T0)
    expect(at.errors, '上限之内（含上限本身）一个都不该判红').toEqual([])
    expect(at.rows.map((r) => r.remind_at)).toEqual([due - 65_535 * MIN, due - 65_534 * MIN])
    expect(at.rows.map((r) => r.offset_minutes)).toEqual([65_535, 65_534])
    // 末四位正好是 `ffff`：这两条必须还能原样解回分钟数（越界那格钉的是"装不下就没有 id"，这一格钉"装得下"）。
    // rows 按 remind_at 升序，所以提前更多的（65535）排在 [0]。
    expect(at.rows.map((r) => relativeOffsetOfReminderId(TASK_ID, r.id))).toEqual([65_535, 65_534])
    expect(at.rows[0]?.id.endsWith('ffff')).toBe(true)

    const over = planReminders([dueTask(due)], [], dueTask(due), [], [65_536], T0)
    expect(over.rows).toHaveLength(0)
    // 文案点名的是**数字**而不是常量：改上限的人必须同时改这里，这正是"错误文案是用户看到的"那条规矩。
    expect(over.errors.join('；')).toContain('1..65535')
    expect(over.errors.join('；')).toContain('65536')
  })

  it('输出的行按 remind_at 升序，id 唯一：写进库的顺序与排期一致', () => {
    const due = T0 + DAY
    const p = planReminders([dueTask(due)], [], dueTask(due), [due + 3 * MIN, due + MIN], [2, 1], due)
    expect(p.rows.map((r) => r.remind_at)).toEqual([due - 2 * MIN, due - 1 * MIN, due + MIN, due + 3 * MIN])
    expect(new Set(p.rows.map((r) => r.id)).size).toBe(p.rows.length)
    for (const r of p.rows) expect(r.task_id).toBe(TASK_ID)
  })

  it('计划是纯函数：同一组入参两次调用逐字节相同，且不改调用方传进来的数组', () => {
    const due = T0 + DAY
    const tasks = [dueTask(due)]
    const landed = [mkReminder({ id: reminderRelativeId(TASK_ID, 30), task_id: TASK_ID, remind_at: due - 30 * MIN })]
    const a = planReminders(tasks, landed, dueTask(due), [due + MIN], [30], due)
    const snapshot = JSON.stringify(landed)
    const b = planReminders(tasks, landed, dueTask(due), [due + MIN], [30], due)
    expect(JSON.stringify(b)).toBe(JSON.stringify(a))
    expect(JSON.stringify(landed), '计划不许把传进来的行数组改掉').toBe(snapshot)
  })
})

describe('upcomingReminders：未来窗口里该响的提醒', () => {
  const view = (tasks: Task[], reminders: Reminder[]): ViewInput & { reminders: readonly Reminder[] } => ({
    tasks, lists: [], tags: [], taskTags: [], now: T0, tz: 'UTC', reminders,
  })

  it('返回未完成、未删除任务上未来窗口内的提醒，按 remind_at 升序', () => {
    const due = T0 + DAY
    const tasks = [mkTask(TASK_ID, { due_at: due })]
    const reminders = [
      mkReminder({ id: 'r2', task_id: TASK_ID, remind_at: T0 + 2 * HOUR }),
      mkReminder({ id: 'r1', task_id: TASK_ID, remind_at: T0 + HOUR }),
    ]
    const out = upcomingReminders(view(tasks, reminders), { nowMs: T0, horizonMs: DAY })
    expect(out.map((r) => r.id)).toEqual(['r1', 'r2'])
    expect(out[0]?.task_id).toBe(TASK_ID)
    expect(out[0]?.title).toBe('交报告')
    expect(out[0]?.key).toBe(notifyKey(TASK_ID, T0 + HOUR))
    expect(out[0]?.notification_id).toBe(notificationId(TASK_ID, T0 + HOUR))
  })

  it('已完成的任务不响：判据在 core，不在 Kotlin 也不在界面', () => {
    const tasks = [mkTask(TASK_ID, { due_at: T0 + DAY, done_at: T0 - HOUR })]
    const reminders = [mkReminder({ id: 'r1', task_id: TASK_ID, remind_at: T0 + HOUR })]
    expect(upcomingReminders(view(tasks, reminders), { nowMs: T0, horizonMs: DAY })).toEqual([])
  })

  it('墓碑任务与墓碑提醒都不响', () => {
    const live = mkTask(TASK_ID, { due_at: T0 + DAY })
    const dead = mkTask(TASK_ID2, { due_at: T0 + DAY, deleted_at: T0 - HOUR })
    const reminders = [
      mkReminder({ id: 'r1', task_id: TASK_ID2, remind_at: T0 + HOUR }),
      mkReminder({ id: 'r2', task_id: TASK_ID, remind_at: T0 + 2 * HOUR, deleted_at: T0 }),
    ]
    const out = upcomingReminders(view([live, dead], reminders), { nowMs: T0, horizonMs: DAY })
    expect(out).toEqual([])
  })

  it('任务行压根不在视图里时不响（快照缺格时不许编出一条提醒）', () => {
    const reminders = [mkReminder({ id: 'r1', task_id: TASK_ID, remind_at: T0 + HOUR })]
    expect(upcomingReminders(view([], reminders), { nowMs: T0, horizonMs: DAY })).toEqual([])
  })

  it('窗口边界：恰好等于 now 的那条算"该响"（漏了它就永久漏掉），恰好等于上界的算"下轮再说"', () => {
    const tasks = [mkTask(TASK_ID)]
    const reminders = [
      mkReminder({ id: 'at-now', task_id: TASK_ID, remind_at: T0 }),
      mkReminder({ id: 'in', task_id: TASK_ID, remind_at: T0 + DAY - 1 }),
      mkReminder({ id: 'at-horizon', task_id: TASK_ID, remind_at: T0 + DAY }),
      mkReminder({ id: 'gone', task_id: TASK_ID, remind_at: T0 - 1 }),
    ]
    const ids = upcomingReminders(view(tasks, reminders), { nowMs: T0, horizonMs: DAY }).map((r) => r.id)
    expect(ids).toEqual(['at-now', 'in'])
  })

  it('排序稳定：同一 remind_at 的两条按 (task_id, id) 定序，与传入顺序无关', () => {
    const tasks = [mkTask(TASK_ID), mkTask(TASK_ID2)]
    const one = [
      mkReminder({ id: 'zz', task_id: TASK_ID2, remind_at: T0 + HOUR }),
      mkReminder({ id: 'aa', task_id: TASK_ID, remind_at: T0 + HOUR }),
    ]
    const sameAtSameTask = [
      mkReminder({ id: 'b', task_id: TASK_ID, remind_at: T0 + HOUR }),
      mkReminder({ id: 'a', task_id: TASK_ID, remind_at: T0 + HOUR }),
    ]
    expect(upcomingReminders(view(tasks, one), { nowMs: T0, horizonMs: DAY }).map((r) => r.id)).toEqual(['aa', 'zz'])
    expect(upcomingReminders(view(tasks, sameAtSameTask), { nowMs: T0, horizonMs: DAY }).map((r) => r.id)).toEqual(['a', 'b'])
    // 反着传一次，结果逐字相同 —— 排的不是数组顺序的运气。
    expect(upcomingReminders(view(tasks, one.slice().reverse()), { nowMs: T0, horizonMs: DAY }).map((r) => r.id)).toEqual(['aa', 'zz'])
  })

  it('默认窗口是 14 天（spec §3 小组件那份），不传 opts 时读视图自己的 now', () => {
    const tasks = [mkTask(TASK_ID)]
    const reminders = [
      mkReminder({ id: 'in13', task_id: TASK_ID, remind_at: T0 + 13 * DAY }),
      mkReminder({ id: 'out15', task_id: TASK_ID, remind_at: T0 + 15 * DAY }),
    ]
    expect(upcomingReminders(view(tasks, reminders)).map((r) => r.id)).toEqual(['in13'])
  })

  it('默认窗口的语义是"14 天窗、含内不含外"，不是"落在 13~15 天之间"（裁-4）', () => {
    // 上面那一格把默认值钉在 (13d, 15d] 一带 —— 那是把"改数值"和"改语义"混在一起：
    // 谁把窗口改成 13 天或 15 天，它红的是一句没有信息量的话（"13 天的那条应该进结果"）。
    // 这一格用**字面毫秒数**把窗口的两个端面各钉死一毫秒，改坏了红的是"窗口有多长"这件事本身。
    const HORIZON_MS = 1_209_600_000 // 14 * 86_400_000
    expect(REMINDER_HORIZON_MS).toBe(HORIZON_MS)
    const tasks = [mkTask(TASK_ID)]
    const reminders = [
      mkReminder({ id: 'last-in', task_id: TASK_ID, remind_at: T0 + HORIZON_MS - 1 }),
      mkReminder({ id: 'first-out', task_id: TASK_ID, remind_at: T0 + HORIZON_MS + 1 }),
    ]
    // 不传 opts：窗口长度取 REMINDER_HORIZON_MS、下界取视图自己的 now（T0），两件事各由本条的一半钉住。
    const ids = upcomingReminders(view(tasks, reminders)).map((r) => r.id)
    expect(ids).toEqual(['last-in'])
    // 同一批行显式传窗口时口径不变（上界依旧不含）—— 免得"含内不含外"被 opts 那条路径悄悄改掉。
    expect(upcomingReminders(view(tasks, reminders), { horizonMs: HORIZON_MS, nowMs: T0 }).map((r) => r.id)).toEqual(['last-in'])
  })

  it('delivered_at 不参与筛选：每台设备各自记"我响过没有"（R-P3-4）', () => {
    const tasks = [mkTask(TASK_ID)]
    const reminders = [mkReminder({ id: 'r1', task_id: TASK_ID, remind_at: T0 + HOUR, delivered_at: T0 - 1 })]
    expect(upcomingReminders(view(tasks, reminders), { nowMs: T0, horizonMs: DAY })).toHaveLength(1)
  })
})

describe('pruneNotifiedKeys：去重表的 30 天线', () => {
  const DAY_MS = 86_400_000
  const keep = (key: string, at: number): { key: string; at: number } => ({ key, at })

  it('30 天线内的键一个都不删', () => {
    const rows = [keep('a', T0 - 29 * DAY_MS), keep('b', T0 - DAY_MS), keep('c', T0)]
    expect(pruneNotifiedKeys(rows, T0)).toEqual([])
  })

  it('线外的键删：恰好 30 天那一条留着（边界含），早一毫秒就走', () => {
    const rows = [keep('edge', T0 - 30 * DAY_MS), keep('old', T0 - 30 * DAY_MS - 1)]
    expect(pruneNotifiedKeys(rows, T0)).toEqual(['old'])
  })

  it('默认保留期就是 30 天：不传 keepMs 时按 30*86400_000 算', () => {
    const rows = [keep('x', T0 - 31 * DAY_MS)]
    expect(pruneNotifiedKeys(rows, T0)).toEqual(['x'])
    expect(pruneNotifiedKeys(rows, T0, 30 * DAY_MS)).toEqual(['x'])
    expect(pruneNotifiedKeys(rows, T0, 31 * DAY_MS)).toEqual([])
  })

  it('at 比 now 大（时钟异常/时钟回拨）的那一条不许删，也不许被算成"还没到期"', () => {
    const rows = [keep('future', T0 + 10 * DAY_MS), keep('old', T0 - 100 * DAY_MS)]
    expect(pruneNotifiedKeys(rows, T0)).toEqual(['old'])
  })

  it('at 不是有限数字的脏行删掉：它既不满足"近 30 天"也永远读不出到期', () => {
    const rows = [keep('nan', Number.NaN), keep('inf', Number.POSITIVE_INFINITY), keep('ok', T0)]
    expect(pruneNotifiedKeys(rows, T0)).toEqual(['nan', 'inf'])
  })

  it('返回的顺序跟着传进来的行序，不夹带行对象以外的东西', () => {
    const rows = [keep('b', T0 - 40 * DAY_MS), keep('a', T0 - 41 * DAY_MS)]
    expect(pruneNotifiedKeys(rows, T0)).toEqual(['b', 'a'])
  })
})
