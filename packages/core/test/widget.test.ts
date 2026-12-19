import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { WIDGET_SNAPSHOT_FILE, WIDGET_TODAY_LIMIT, buildWidgetSnapshot, type WidgetSnapshot } from '../src/widget.js'
import * as root from '../src/index.js'
import { notificationId, upcomingReminders, type ReminderViewInput } from '../src/reminder.js'
import { todayTasks } from '../src/views.js'
import type { Reminder, Task } from '../src/types.js'

/** 注释里写着"不许再算一遍"是给人看的说明，不是调用点：先剥注释再扫（alarms.test.ts 那一族同一手）。 */
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

/**
 * Task 26a：`packages/core/src/widget.ts` —— 小组件快照的**纯投影**（spec §3 R-P3-1、计划 Task 26 Step 1 + R-P3-Y-6）。
 *
 * 每一格都先说清"错了的话用户看见什么"（本仓口径：命名不出受害者的判据不算判据）。
 * ① 今天只吃 `todayTasks()`、排序沿用它的输出：投影里再排一次就是第二份真相，
 *    受害者是"小组件那一行的顺序与打开应用看到的顺序不一样"。
 * ② `timezone` 交出去的是账号时区而不是设备时区：写成设备时区时，同一份库在跨时区设备上
 *    会让小组件的"今天"与应用界面的"今天"差出一天（R-P3-Y-6 实测本机模拟器设备时区是 GMT）。
 * ③ `notification_id` 直接取 `ScheduledReminder` 那一枚，不许投影自己再算：
 *    受害者是"同一条提醒在同一台手机上响两遍"（spec §3 末段那句）。
 * ④ 超出 `limit` 必须显式 `truncated`：悄悄丢的那几条用户看不见，也不会知道要去应用里翻。
 * ⑤ 空视图必须交出一份能解析的空快照：崩掉的 JSON 让 Java 侧只能显示"打开 Tupor 同步一次"，
 *    而那一天同步得好好的。
 */

const MIN = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

/** 2026-10-15 12:00 UTC：上海当天 20:00、纽约（EDT，UTC-4）当天 08:00，两条日界线都不贴着边界。 */
const NOW = Date.UTC(2026, 9, 15, 12)
const TZ_SHANGHAI = 'Asia/Shanghai'
const TZ_NEWYORK = 'America/New_York'

const LIST_ID = '00000000-0000-7000-8000-00000000000a'
const T_HIGH = '00000000-0000-7000-8000-000000000001'
const T_EARLY = '00000000-0000-7000-8000-000000000002'
const T_LATE = '00000000-0000-7000-8000-000000000003'
const R_ONE = '00000000-0000-7000-8000-0000000000b1'
const R_TWO = '00000000-0000-7000-8000-0000000000b2'
const R_THREE = '00000000-0000-7000-8000-0000000000b3'

/**
 * §3.3 那一格的前提：夹具时区必须与**这台机器**的时区不同，否则"把 `v.tz` 改成设备时区"那一发变异
 * 与正确实现交出同一个字符串，判据就写成空转了。本机宿主时区是 Asia/Shanghai（views.test.ts 同一条前提），
 * 所以这里在纽约与上海之间挑宿主没占用的那一枚，而不是把 `Asia/Shanghai` 写死当夹具。
 */
const HOST_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone
const TZ_ACCOUNT = HOST_TZ === TZ_NEWYORK ? TZ_SHANGHAI : TZ_NEWYORK

const mkTask = (id: string, over: Partial<Task> = {}): Task => ({
  id, user_id: 'u1', rev: 0, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  list_id: LIST_ID, parent_id: null, title: `任务${id.slice(-2)}`, note: '',
  due_at: null, all_day: false, priority: 0, done_at: null, sort_order: 1024,
  repeat_rule: null, repeat_from: null, ...over,
})

const mkReminder = (id: string, taskId: string, remindAt: number, over: Partial<Reminder> = {}): Reminder => ({
  id, user_id: 'u1', rev: 0, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  task_id: taskId, remind_at: remindAt, delivered_at: null, channel: 'local', ...over,
})

const view = (over: Partial<ReminderViewInput> = {}): ReminderViewInput => ({
  tasks: [], lists: [], tags: [], taskTags: [], reminders: [], now: NOW, tz: TZ_ACCOUNT, ...over,
})

/**
 * 三条都在"今天"之内，但日界线一挪就少一条：
 * - `T_LATE` 到期于 10-15 20:00 UTC ⇒ 上海已经是 10-16（明天），纽约还在 10-15（今天）。
 * - `T_HIGH` 优先级 4 且到期于 `T_EARLY` 之后 ⇒ `sortTasks` 给 [T_HIGH, T_EARLY, T_LATE]，
 *   而"按 due_at 升序再排一次"给 [T_EARLY, T_HIGH, …]：字面顺序断言因此抓得到投影里多排的那一次。
 */
const dueToday = (): Task[] => [
  mkTask(T_HIGH, { priority: 4, due_at: NOW - 4 * HOUR, title: '交周报' }),
  mkTask(T_EARLY, { priority: 1, due_at: NOW - 6 * HOUR, title: '买牛奶' }),
  mkTask(T_LATE, { priority: 1, due_at: NOW + 8 * HOUR, title: '看牙医' }),
]
const threeReminders = (): Reminder[] => [
  mkReminder(R_TWO, T_HIGH, NOW + 21 * HOUR),
  mkReminder(R_ONE, T_EARLY, NOW + HOUR),
  mkReminder(R_THREE, T_LATE, NOW + 3 * DAY),
]

describe('buildWidgetSnapshot：today 段的条数与顺序同源', () => {
  it('limit 足够大时逐条 id 与顺序都等于 todayTasks(v) 的输出，投影不再排一次', () => {
    const v = view({ tasks: dueToday(), tz: TZ_NEWYORK })
    const snap = buildWidgetSnapshot(v, { writtenAt: 1, limit: 50 })
    const expected = todayTasks(v).map((t) => t.id)
    expect(expected).toEqual([T_HIGH, T_EARLY, T_LATE])
    expect(snap.today.map((t) => t.id)).toEqual(expected)
    expect(snap.today.map((t) => t.id)).toEqual([T_HIGH, T_EARLY, T_LATE])
    // 字段逐条同源（title/priority/all_day/done_at 走的是行本身，不是投影自己造的）
    expect(snap.today.map((t) => t.title)).toEqual(['交周报', '买牛奶', '看牙医'])
    expect(snap.today.map((t) => t.priority)).toEqual([4, 1, 1])
    expect(snap.today.map((t) => t.due_at)).toEqual([NOW - 4 * HOUR, NOW - 6 * HOUR, NOW + 8 * HOUR])
    // 用户看见的：小组件里那几行的顺序与打开应用看到的顺序不一样，或者标题/优先级对不上行。
    expect(snap.today).toHaveLength(todayTasks(v).length)
  })

  it('条数超过 limit 时只留前 limit 条并显式 truncated: true；恰好等于条数时 truncated: false', () => {
    const v = view({ tasks: dueToday(), tz: TZ_NEWYORK })
    const cut = buildWidgetSnapshot(v, { writtenAt: 1, limit: 2 })
    expect(cut.today.map((t) => t.id)).toEqual([T_HIGH, T_EARLY])
    expect(cut.today).toHaveLength(2)
    expect(cut.truncated).toBe(true)
    // 恰好等于：一条都不多，但那不是"丢了"，所以 truncated 必须是 false。
    const exact = buildWidgetSnapshot(v, { writtenAt: 1, limit: todayTasks(v).length })
    expect(exact.today).toHaveLength(3)
    expect(exact.truncated).toBe(false)
    // 用户看见的：今天有 3 条却只显示 2 条，而快照里写着"没截断"⇒ 小组件连"还有 N 条"的提示都不该出，
    // 那第 3 条就凭空消失了（本仓口径：悄悄丢比多丢更糟）。
  })

  it('limit 给负数或 NaN 时折成 0 条，绝不出现"少一条却 truncated=false"', () => {
    const v = view({ tasks: dueToday(), tz: TZ_NEWYORK })
    for (const bad of [-1, -3, Number.NaN]) {
      const snap = buildWidgetSnapshot(v, { writtenAt: 1, limit: bad })
      expect(snap.today).toEqual([])
      expect(snap.truncated).toBe(true)
    }
    // 用户看见的：`slice(0, -1)` 那种写法会交出"少了最后一条"的数组，而 truncated 还是 false，
    // 于是 Java 侧照着文件里的条数渲染，用户永远不知道今天少了一条。
  })

  it('reminders 段不受 limit 影响：14 天窗口里该响的提醒一条都不许多截', () => {
    const v = view({ tasks: dueToday(), reminders: threeReminders(), tz: TZ_NEWYORK })
    const snap = buildWidgetSnapshot(v, { writtenAt: 1, limit: 1 })
    expect(snap.today).toHaveLength(1)
    expect(snap.truncated).toBe(true)
    expect(snap.reminders).toHaveLength(upcomingReminders(v).length)
    expect(snap.reminders).toHaveLength(3)
    // 用户看见的：limit 只该管"今日那一屏显示几条"，把它套到提醒段上就是
    // "第 2 条以后的提醒永远不会响"—— 通道 C（进程被杀后靠这份文件重排闹钟）直接漏排。
  })

  it('today 与 reminders 的每一项只带契约那几列，本地列与账号内部列都不外漏', () => {
    const v = view({ tasks: dueToday(), reminders: threeReminders(), tz: TZ_NEWYORK })
    const snap = buildWidgetSnapshot(v, { writtenAt: 1 })
    const keysOf = (o: object): string[] => Object.keys(o).sort()
    const todayKeys = ['all_day', 'done_at', 'due_at', 'id', 'list_id', 'priority', 'title']
    const reminderKeys = ['notification_id', 'remind_at', 'task_id', 'title']
    expect(snap.today.length).toBeGreaterThan(0)
    for (const item of snap.today) expect(keysOf(item)).toEqual(todayKeys)
    for (const item of snap.reminders) expect(keysOf(item)).toEqual(reminderKeys)
    // 用户看见的：把 `_dirty` / `_seq` / `user_id` 这类本地列一起写进盘上那份文件，
    // Java 侧按 spec §3 的形状解析就会读到契约外的字段（换机、共享设备时还多暴露一层账号内部 id）。
    expect(snap.today[0]).not.toHaveProperty('user_id')
    expect(snap.today[0]).not.toHaveProperty('_dirty')
  })

  it('投影不改调用方手里那批数组（顺序与内容都不动）', () => {
    const v = view({ tasks: dueToday(), reminders: threeReminders(), tz: TZ_NEWYORK })
    const beforeTasks = v.tasks.map((t) => t.id)
    const beforeReminders = v.reminders.map((r) => r.id)
    const snap = buildWidgetSnapshot(v, { writtenAt: 1 })
    expect(v.tasks.map((t) => t.id)).toEqual(beforeTasks)
    expect(v.reminders.map((r) => r.id)).toEqual(beforeReminders)
    expect(snap.today[0]).not.toBe(v.tasks.find((t) => t.id === snap.today[0]?.id))
    // 用户看见的：装配层手里那份数组被原地 sort 之后，界面上的列表顺序会跟着快照一起漂。
  })
})

describe('buildWidgetSnapshot：时区与日界线', () => {
  it('timezone 交出去的是账号时区（v.tz），不是宿主设备时区', () => {
    expect(TZ_ACCOUNT).not.toBe(HOST_TZ)
    const snap = buildWidgetSnapshot(view({ tasks: dueToday() }), { writtenAt: 1 })
    expect(snap.timezone).toBe(TZ_ACCOUNT)
    // 用户看见的：设备时区与账号时区不同的一天里，小组件的"今天"和应用界面的"今天"差出一天
    // —— 昨天逾期那几条在小组件里凭空不见（或明天的被提前拉进来）。
  })

  it('同一批 due_at 在两个账号时区下条数不同：日界线跟着 v.tz 走，不是写死 UTC', () => {
    const idsIn = (tz: string): string[] =>
      buildWidgetSnapshot(view({ tasks: dueToday(), tz }), { writtenAt: 1, limit: 50 }).today.map((t) => t.id)
    expect(idsIn(TZ_NEWYORK)).toEqual([T_HIGH, T_EARLY, T_LATE])
    expect(idsIn(TZ_SHANGHAI)).toEqual([T_HIGH, T_EARLY])
    // 这一格不是空转的直接证据：条数确实随账号时区变了，而写死 UTC 会给出 3 条（纽约那份），
    // 把 todayTasks 换成"直接传 v.tasks"会给出 3 条 —— 两种退化写法都红（Task 26a 报告 §5 的变异 M5a/M5b）。
    expect(idsIn(TZ_SHANGHAI).length).not.toBe(idsIn(TZ_NEWYORK).length)
    // 用户看见的：人在跨时区出差（或设备时区是 GMT 而账号是上海）时，小组件显示的不是他应用里那份今天。
  })

  it('limit 截的是 todayTasks 的前若干条，与账号时区同一份日界', () => {
    const v = view({ tasks: dueToday(), tz: TZ_SHANGHAI })
    const snap = buildWidgetSnapshot(v, { writtenAt: 1, limit: WIDGET_TODAY_LIMIT })
    expect(snap.today.map((t) => t.id)).toEqual(todayTasks(v).map((t) => t.id))
    expect(snap.truncated).toBe(false)
  })
})

describe('buildWidgetSnapshot：reminders 与 notification_id', () => {
  it('reminders 与 upcomingReminders 同序同数，notification_id 两处一致且等于哈希', () => {
    const v = view({ tasks: dueToday(), reminders: threeReminders(), tz: TZ_NEWYORK })
    const upcoming = upcomingReminders(v)
    const snap = buildWidgetSnapshot(v, { writtenAt: 1, limit: 50 })
    expect(upcoming.map((r) => r.id)).toEqual([R_ONE, R_TWO, R_THREE])
    expect(snap.reminders.map((r) => r.task_id)).toEqual(upcoming.map((r) => r.task_id))
    expect(snap.reminders.map((r) => r.remind_at)).toEqual(upcoming.map((r) => r.remind_at))
    expect(snap.reminders.map((r) => r.title)).toEqual(upcoming.map((r) => r.title))
    // 同源那一枚：投影不许自己算第二遍（Y-6）。
    expect(snap.reminders.map((r) => r.notification_id)).toEqual(upcoming.map((r) => r.notification_id))
    // 与跨语言哈希同值那一枚（计划正文 Step 1 判据③）：Java 侧照 `notificationId(task_id, remind_at)` 重算，
    // 两侧不同就是同一条提醒在同一台手机上响两遍。
    expect(snap.reminders.map((r) => r.notification_id)).toEqual(
      upcoming.map((r) => notificationId(r.task_id, r.remind_at)),
    )
    expect(snap.reminders[0]?.notification_id).toBe(notificationId(T_EARLY, NOW + HOUR))
    // 顺带钉住"投影不许自己按 remind_at 重排"（重排与 upcoming 同序是巧合，改成按 task_id 排就红）。
    expect(snap.reminders.map((r) => r.remind_at)).toEqual([NOW + HOUR, NOW + 21 * HOUR, NOW + 3 * DAY])
  })

  it('已完成或已删除的任务，其提醒不进快照（口径与 upcomingReminders 同一份）', () => {
    const done = dueToday().map((t) => (t.id === T_HIGH ? mkTask(T_HIGH, { priority: 4, due_at: NOW - 4 * HOUR, done_at: NOW - MIN, title: '交周报' }) : t))
    const v = view({ tasks: done, reminders: threeReminders(), tz: TZ_NEWYORK })
    const snap = buildWidgetSnapshot(v, { writtenAt: 1, limit: 50 })
    expect(snap.reminders.map((r) => r.task_id)).toEqual(upcomingReminders(v).map((r) => r.task_id))
    expect(snap.reminders.map((r) => r.task_id)).not.toContain(T_HIGH)
    expect(snap.reminders).toHaveLength(2)
    // 用户看见的：已经做完的任务到点还弹通知 —— 投影里重算一遍筛选就是第二份真相，迟早与界面分叉。
  })

  it('窗口口径照 upcomingReminders 的默认（未来 14 天），投影不自己再开一条窗口', () => {
    const v = view({
      tasks: dueToday(),
      reminders: [...threeReminders(), mkReminder('00000000-0000-7000-8000-0000000000b9', T_EARLY, NOW + 20 * DAY)],
      tz: TZ_NEWYORK,
    })
    const snap = buildWidgetSnapshot(v, { writtenAt: 1, limit: 50 })
    expect(snap.reminders).toHaveLength(upcomingReminders(v).length)
    expect(snap.reminders.map((r) => r.remind_at)).not.toContain(NOW + 20 * DAY)
    // 用户看见的：20 天后那条提醒被写进快照 ⇒ 端上闹钟排到窗口外，与通道 A 的能力界冲突（spec §6.1）。
  })
})

describe('buildWidgetSnapshot：written_at 由调用方给', () => {
  it('written_at 原样等于传入那个数，两次不同入参交出两个不同值', () => {
    const v = view({ tasks: dueToday(), reminders: threeReminders(), tz: TZ_NEWYORK })
    expect(buildWidgetSnapshot(v, { writtenAt: 12345 }).written_at).toBe(12345)
    expect(buildWidgetSnapshot(v, { writtenAt: 987654321 }).written_at).toBe(987654321)
    // 判据形状是"传 12345 出去就是 12345"，不是"约等于现在"：jsdom/node 上两次调用会撞在同一个毫秒，
    // 断约等于现在的那格抓不到"内部自己取时钟"那一发。
    expect(buildWidgetSnapshot(v, { writtenAt: 12345 }).written_at).not.toBe(v.now)
    // 用户看见的：小组件"上次更新于 X 分钟前"那个数字是假的（时钟源有两个），
    // 而装配层也没法用它给快照对账 —— R33-8 要求时钟只有一个源。
  })

  it('空视图交出一份能解析的空快照，不抛', () => {
    const empty = view({ tasks: [], reminders: [] })
    const build = (): WidgetSnapshot => buildWidgetSnapshot(empty, { writtenAt: 7 })
    expect(build).not.toThrow()
    const snap = build()
    expect(snap.today).toEqual([])
    expect(snap.reminders).toEqual([])
    expect(snap.truncated).toBe(false)
    expect(snap.written_at).toBe(7)
    expect(snap.timezone).toBe(TZ_ACCOUNT)
    // 判据不许只停在"没抛"：抛出去之后 JSON.stringify 那份文件仍然是合法 JSON 才是用户看得见的东西。
    expect(JSON.parse(JSON.stringify(snap))).toEqual({
      written_at: 7,
      timezone: TZ_ACCOUNT,
      today: [],
      reminders: [],
      truncated: false,
    })
    // 用户看见的：今天没事那一天小组件文件坏掉 ⇒ Java 侧只能显示"打开 Tupor 同步一次"，
    // 而那一天的同步其实好着，用户白跑一趟应用还以为是同步坏了。
  })

  it('默认 limit 来自 core 的那枚常量，而不是调用方或原生侧的硬编码', () => {
    const many = Array.from({ length: WIDGET_TODAY_LIMIT + 3 }, (_, i) =>
      mkTask(`00000000-0000-7000-8000-000000000f${String(i).padStart(2, '0')}`, { due_at: NOW - (i + 1) * HOUR }),
    )
    const v = view({ tasks: many, tz: TZ_NEWYORK })
    const snap = buildWidgetSnapshot(v, { writtenAt: 1 })
    expect(snap.today).toHaveLength(WIDGET_TODAY_LIMIT)
    expect(snap.truncated).toBe(true)
    expect(WIDGET_TODAY_LIMIT).toBeGreaterThan(0)
    expect(Number.isInteger(WIDGET_TODAY_LIMIT)).toBe(true)
    // 用户看见的：Java 侧自己硬编码一个数，就会与写出侧的数不一致 —— 文件里 8 条、屏上只画 5 条，
    // 剩下那 3 条既没显示也没"还有 N 条"的提示（Y-5 的"文件里给几条就是几条"就是这么来的）。
  })
})

/**
 * Task 26b 追加的两格。它们钉的都是**跨语言那一面**：投影本身（上面那 15 条）管的是形状对不对，
 * 这两条管的是"另一头按什么名字读"与"这一头不许长出第二份 id 实现"。
 */
describe('那份文件的**名字**是跨语言契约（R-P3-Y-4）', () => {
  it('WIDGET_SNAPSHOT_FILE 就是 26c 的 Java 侧要读的那一枚名字，而且它是一枚裸文件名', () => {
    // 受害者：名字两边不一致时，小组件永远读不到那份文件 —— 症状是"同步明明好好的，小组件却说
    // '打开 Tupor 同步一次'"，而 JS 这一侧一切正常、日志里一个错都没有。所以这一枚必须住在 core。
    expect(WIDGET_SNAPSHOT_FILE).toBe('widget-snapshot.json')
    expect(WIDGET_SNAPSHOT_FILE.includes('/'), '名字里带了目录分隔符就不是 filesDir 下的那枚裸文件名').toBe(false)
    expect(WIDGET_SNAPSHOT_FILE.endsWith('.tmp'), '终名不许带 .tmp：那是写出侧第一步的名字，Y-4 那条对账命令读的是终名').toBe(false)
    expect(root.WIDGET_SNAPSHOT_FILE, '根入口没把这一枚交出去（写出侧就得写深路径，与纯层的约定不一致）')
      .toBe(WIDGET_SNAPSHOT_FILE)
  })

  it('纯层的约定：widget.js 的每一枚导出都在根入口（与 views/reminder/stats 同一份名单）', () => {
    expect(typeof root.buildWidgetSnapshot).toBe('function')
    expect(root.WIDGET_TODAY_LIMIT).toBe(WIDGET_TODAY_LIMIT)
    // 对照：这里比对的是同一枚符号而不是"名字都存在"。
    expect(root.buildWidgetSnapshot === buildWidgetSnapshot, '根入口交出的是另一份实现（重复导出）').toBe(true)
  })
})

/**
 * 形状护栏（任务书 §6）。为什么这一格只能钉形状、钉不了行为，实测凭证在 `task-26a-report.md` §5 的 M4b：
 * 把 `notification_id: r.notification_id` 换成 `notificationId(r.task_id, r.remind_at)`（**同一份输入重算一遍**）
 * 时 15 条**全绿** —— 值上恒等，`upcomingReminders` 的那一枚本来就是这枚哈希（reminder.ts:416）。
 * 它的危害不在今天，在"跨语言表之外多了第二个实现"：将来有人改动其中一处的输入口径（比如把 `remind_at`
 * 换成发生时刻），两侧就各算一个 id，同一条提醒会在同一台手机上响两遍（spec §3 末段），而任何行为断言
 * 都要等到那一天才红。所以这里钉的是源码：标识符一个都不许出现。
 * 这是纯负向断言，因此它**不是任何一格的唯一判据**：行为级那两条（同下标全等 + 与哈希同值）
 * 与"换成本地自增"那一发具名红（26a 的 M4a）仍然各自独立在跑。
 */
describe('widget.ts 里不许长出第二份 notification_id 实现（形状护栏）', () => {
  const src = stripComments(readFileSync(fileURLToPath(new URL('../src/widget.ts', import.meta.url)), 'utf8'))

  it('标识符 notificationId 一次都不许出现：提醒那一段只许搬 upcomingReminders 的输出', () => {
    expect(src.includes('notificationId'), '投影里出现了 notificationId —— 有人在 core 里又算了一遍通知 id').toBe(false)
    // 夹具自证：扫的确实是那份源码，而且它真的在搬那一枚（不是空文件糊上去的绿）。
    expect(src.includes('notification_id'), '扫到的源码里没有 notification_id 这一栏，上面那句就是空转').toBe(true)
    expect(src.match(/notification_id/g)?.length ?? 0, 'notification_id 出现次数少于两处（reminderItem 与 WidgetReminderItem 各一枚）')
      .toBeGreaterThanOrEqual(2)
    expect(src.includes('upcomingReminders'), '投影不再从 upcomingReminders 取提醒段了？').toBe(true)
  })
})
