import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { uuidv7 } from '@tupor/core'
import QuickAdd from '../src/components/QuickAdd.vue'
import { addReminder, addTask, scheduledReminders, state } from '../src/stores/data.js'
import { clockNow, loginAndBootstrap, must } from './helpers/identity.js'
import { describeQuickAdd, parseQuickAdd } from '../src/lib/quickadd.js'

/**
 * Task 1e · 快速添加的 `@` 糖（`@18:30`、`@明天 9`、`@+20m` → 各建一条 `local` 提醒）。
 *
 * 口径（与 `lib/quickadd.ts` 文件头那条⑤同一段话，这里把它当成判据来钉）：
 * **`@` 之后是提醒的专属语法空间** —— 整段先被吃掉、段内再解析「明天/后天/+20m/18:30」，
 * 不与标题里的自然语言混解析。选这一条的理由是 `@明天 9`：那里的「明天」与既有 `明天`
 * 候选分支直接相撞，若两边都认，同一句话就有两种读法；而"提醒里的那一天"显然该归提醒那一档。
 *
 * 每一格都点名受害者，因为这一族的失效形状是本文件注释里记过的那一类：
 * **标题少一截、提醒没建、预告里看不见** —— 三格同时静默，界面上连一句错误都没有。
 */

const TZ = 'Asia/Shanghai'
/** 2026-10-03 当地中午 12:00（= UTC 04:00），那天是周六。 */
const NOW = Date.UTC(2026, 9, 3, 4, 0)
/** 同一天的当地 19:00 —— 已经过掉 18:30 的那一秒时钟。 */
const LATE = Date.UTC(2026, 9, 3, 11, 0)
const MINUTE = 60_000

/**
 * 用例侧的独立算法：该时区里 `y-mo-d hh:mi` 那一刻的 UTC 毫秒。
 * 与实现同一口径（`Intl` 取偏移 + 两趟修正），但**不 import 被测代码** ——
 * 判据不能抄实现跑出来的数字（R33-8 那一族的老账）。
 */
const wall = (y: number, mo: number, d: number, hh: number, mi: number, tz = TZ): number => {
  const off = (ms: number): number => {
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms))
    const g = (t: string): number => Number(p.find((x) => x.type === t)?.value ?? 0)
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second')) - Math.floor(ms / 1000) * 1000
  }
  const naive = Date.UTC(y, mo - 1, d, hh, mi)
  return naive - off(naive - off(naive))
}
/** 该时区里 `y-mo-d` 那一天的 00:00（既有日期糖的落点，用来证明 `@` 没去碰截止日）。 */
const dayStart = (y: number, mo: number, d: number, tz = TZ): number => wall(y, mo, d, 0, 0, tz)

const atOnly = (raw: string, now = NOW, tz = TZ): number[] => parseQuickAdd(raw, now, tz).reminders.map((r) => r.remind_at)

describe('`@` 那一档：各建一条 local 提醒', () => {
  it('@18:30 走的是账号时区而不是浏览器时区，通道是 local', () => {
    const d = parseQuickAdd('买牛奶 @18:30', NOW, TZ)
    // 正断言：不是"没建别的"，而是"建了这一发、时刻与通道都点名"
    expect(d.reminders).toEqual([{ remind_at: wall(2026, 10, 3, 18, 30), channel: 'local' }])
    // 账号时区换成纽约就是另一发瞬间。受害者：把 `tz` 换成 `new Date().getTimezoneOffset()` 那一族实现
    // 会在 +08:00 的机器上把"纽约的 18:30"排成"北京的 18:30"，用户在纽约那一台设备上早 12 小时被叫醒。
    expect(atOnly('买牛奶 @18:30', NOW, 'America/New_York')).toEqual([wall(2026, 10, 3, 18, 30, 'America/New_York')])
    const machine = new Intl.DateTimeFormat().resolvedOptions().timeZone
    expect(
      wall(2026, 10, 3, 18, 30, 'America/New_York') === wall(2026, 10, 3, 18, 30, TZ),
      `本机时区正好是 ${machine}，这一格换不回"两个时区两种答案"的对比`,
    ).toBe(false)
  })

  it('已过今天 18:30 → 顺延到明天，并且预告里看得见这一句', () => {
    const d = parseQuickAdd('买牛奶 @18:30', LATE, TZ)
    expect(d.reminders).toEqual([{ remind_at: wall(2026, 10, 4, 18, 30), channel: 'local' }])
    // 顺延必须说出来：不说就是"用户写的是今天，响的是明天"，而那两句在界面上长得一样。
    const hint = describeQuickAdd(d, LATE, TZ)
    expect(hint).toContain('提醒')
    expect(hint).toContain('明天')
    expect(hint).toContain('18:30')
    // `@` 不碰截止日（那是标题那一族的活儿）：这条断言挡的是"顺手把提醒时刻也写成 due_at"。
    expect(d.due_at).toBeNull()
  })

  it('标题一个字都不许多也不少于「买牛奶」', () => {
    expect(parseQuickAdd('买牛奶 @18:30', NOW, TZ).title).toBe('买牛奶')
    expect(parseQuickAdd('买牛奶 @18:30', NOW, TZ).reminders.length).toBe(1)
    expect(parseQuickAdd('修图 @明天 9', NOW, TZ).title).toBe('修图')
    expect(parseQuickAdd('买牛奶🥛 @明天 9', NOW, TZ).title).toBe('买牛奶🥛')
    // 段尾紧贴标点也算段首/段尾：括号里写提醒不许留下半个括号
    expect(parseQuickAdd('买牛奶（@18:30）', NOW, TZ).title).toBe('买牛奶')
  })

  it('@明天 9 / @明天9 / @后天 7:30 / @大后天 9点半 / @今天 7:05 都认', () => {
    expect(atOnly('交材料 @明天 9')).toEqual([wall(2026, 10, 4, 9, 0)])
    expect(atOnly('交材料 @明天9')).toEqual([wall(2026, 10, 4, 9, 0)])
    expect(atOnly('交材料 @后天 7:30')).toEqual([wall(2026, 10, 5, 7, 30)])
    expect(atOnly('交材料 @大后天 9点半'), '「9点半」= 09:30，不是 09:00').toEqual([wall(2026, 10, 6, 9, 30)])
    // 明写了「今天」也顺延（口径⑦）：不顺延就是 core 那句「提醒的时刻已经过了」，而那句要等提交之后才看得见
    expect(atOnly('交材料 @今天 7:05', LATE)).toEqual([wall(2026, 10, 4, 7, 5)])
    expect(atOnly('交材料 @9', LATE), '19:00 之后写 @9 → 顺延到明天 09:00').toEqual([wall(2026, 10, 4, 9, 0)])
    // 显式写了明天/后天就不顺延：那是用户点名的那一天，不是"下一个 9 点"
    expect(atOnly('交材料 @明天 9', LATE)).toEqual([wall(2026, 10, 4, 9, 0)])
  })

  it('@+20m 是从现在起 20 分钟，不是"比截止日早 20 分钟"', () => {
    expect(atOnly('打电话 @+20m')).toEqual([NOW + 20 * MINUTE])
    expect(atOnly('打电话 @+45分')).toEqual([NOW + 45 * MINUTE])
    expect(atOnly('打电话 @+2h')).toEqual([NOW + 120 * MINUTE])
    expect(atOnly('打电话 @+3d')).toEqual([NOW + 3 * 24 * 60 * MINUTE])
    expect(atOnly('打电话 @+1周')).toEqual([NOW + 7 * 24 * 60 * MINUTE])
    // 受害者：写成 core 的相对型（offsetMinutes=20）就只有"有截止日的任务"才建得上提醒，
    // 而「打电话 @+20m」这句话里没有截止日 —— 落库时那句中文错误会在主输入口上炸出来。
    expect(parseQuickAdd('打电话 @+20m', NOW, TZ).due_at).toBeNull()
  })

  it('一句里几发 @ 就建几发；同刻的重复只算一发；超过 8 发不在这里静默丢', () => {
    const d = parseQuickAdd('交周报 @9 @18:30', NOW, TZ)
    expect(d.title).toBe('交周报')
    // 顺序是**写法顺序**，不是按时刻排序：用户写在前面的那先发就先建（预告那一行也照这个顺序念）
    expect(d.reminders, 'NOW 是当地 12:00：@9 已过点 → 顺延到明天，@18:30 还没到 → 今天').toEqual([
      { remind_at: wall(2026, 10, 4, 9, 0), channel: 'local' },
      { remind_at: wall(2026, 10, 3, 18, 30), channel: 'local' },
    ])
    expect(atOnly('交周报 @18:30 @18:30')).toHaveLength(1)
    // 上限 8 是 core 的判据（`planReminders` 整批拒 + 那句中文）。语法糖这一层静默丢掉第 9 发
    // 就是"字从标题里凭空少一截而什么都没建"那一类缺陷，所以这里断的是"一发都不丢"。
    const many = parseQuickAdd('写东西 @9 @10 @11 @12 @13 @14 @15 @16 @17', LATE, TZ)
    expect(many.reminders).toHaveLength(9)
    expect(many.title).toBe('写东西')
  })
})

describe('认不得的 @ 段：一个字都不吃、也不去碰标题那一族', () => {
  /** 每一发都断三格：标题原样、没建提醒、也没被日期分支把「明天」偷走当截止日。 */
  const untouched = (raw: string, now = NOW): void => {
    const d = parseQuickAdd(raw, now, TZ)
    expect(d.title, `${raw} 的标题`).toBe(raw)
    expect(d.reminders, `${raw} 不该建提醒`).toEqual([])
    expect(d.due_at, `${raw} 不该碰截止日`).toBeNull()
  }

  it('小时越界 / 分钟半截 / 只写了日期词', () => {
    untouched('修图 @24:00')
    untouched('修图 @18:60')
    untouched('修图 @18:3')
    untouched('修图 @明天 99')
    untouched('买东西 @明天 99')
    untouched('修图 @明天')
    untouched('修图 @+0m')
    untouched('修图 @+20x')
  })
  it('邮箱与用户名里的那个 @（`163` 长得像时刻，`16` 更长得像时刻）', () => {
    untouched('邮箱 @163.com 备注')
    untouched('联系 客服 a@b.com')
    untouched('发邮件给 leo@163.com')
    untouched('转发给 @群里的朋友')
    untouched('买牛奶@18:30', LATE)
  })
  it('整句都不该被啃：混排里既没建提醒也没丢字', () => {
    const d = parseQuickAdd('明天 交周报 @明天 99 #工作', NOW, TZ)
    expect(d.reminders).toEqual([])
    expect(d.due_at, '标题那一族的「明天」仍然照旧算数').toBe(dayStart(2026, 10, 4))
    expect(d.tagNames).toEqual(['工作'])
    expect(d.title).toBe('交周报 @明天 99')
  })
})

describe('@ 与既有语法糖同屏', () => {
  it('日期、重复、标签、优先级、提醒五格各管各的', () => {
    const d = parseQuickAdd('明天 交周报 #工作 !3 每周 @18:30', NOW, TZ)
    expect(d.title).toBe('交周报')
    expect(d.due_at).toBe(dayStart(2026, 10, 4))
    expect(d.all_day).toBe(true)
    expect(d.repeat_rule).toBe('every:1:w')
    expect(d.tagNames).toEqual(['工作'])
    expect(d.priority).toBe(3)
    expect(d.reminders).toEqual([{ remind_at: wall(2026, 10, 3, 18, 30), channel: 'local' }])
    const hint = describeQuickAdd(d, NOW, TZ)
    for (const bit of ['明天', '每周', '#工作', '高', '提醒', '18:30']) expect(hint, `预告里缺 ${bit}`).toContain(bit)
  })
  it('提醒的截止日联动：@ 只建提醒，不替任务写 due_at', () => {
    const d = parseQuickAdd('喝水 @+20m', NOW, TZ)
    expect(d.due_at).toBeNull()
    expect(d.reminders).toEqual([{ remind_at: NOW + 20 * MINUTE, channel: 'local' }])
  })
  it('纯文本仍然没有回显（既有的那一格不许被 @ 带出噪声）', () => {
    expect(describeQuickAdd(parseQuickAdd('买牛奶', NOW, TZ), NOW, TZ)).toBe('')
    expect(describeQuickAdd(parseQuickAdd('联系 客服 a@b.com', NOW, TZ), NOW, TZ)).toBe('')
  })
})

describe('QuickAdd 那一屏（预告 + 装配层的写路径）', () => {
  const LIST = uuidv7()
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await flushPromises()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  beforeEach(async () => {
    await loginAndBootstrap('u1')
    state.tasks = []
    state.lists = []
    state.tags = []
    state.taskTags = []
    state.reminders = []
  })

  it('输入 @18:30 之后，预告那一线上看得见「提醒 … 18:30」', async () => {
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await w.find<HTMLInputElement>('input').setValue('买牛奶 @18:30')
    await settle()
    const hint = w.find('[data-test="quick-hint"]')
    // 正断言：不是"别的没坏"，而是这一行真的把那一发念出来了
    expect(hint.exists(), '写了 @18:30 却没有预告，用户看到的只是标题少了一截').toBe(true)
    expect(hint.text()).toContain('提醒')
    expect(hint.text()).toContain('18:30')
  })

  it('draft 交回的那一发喂给装配层，落的是 local 提醒行且时刻一字不动', async () => {
    const task = await addTask({ title: '买牛奶', list_id: LIST })
    const draft = parseQuickAdd('买牛奶 @18:30', clockNow(), TZ)
    expect(draft.title).toBe('买牛奶')
    expect(draft.reminders).toHaveLength(1)
    for (const r of draft.reminders) await addReminder(task.id, { kind: 'at', remind_at: r.remind_at }, r.channel)
    await settle()
    const rows = state.reminders.filter((x) => x.task_id === task.id && x.deleted_at === null)
    expect(rows).toHaveLength(1)
    const row = must(rows[0], '落库的那一条提醒')
    expect(row.channel).toBe('local')
    expect(row.remind_at).toBe(draft.reminders[0]?.remind_at)
    expect(row.remind_at % 1000, '墙上时间必须整分对齐（秒位与毫秒位是 0）—— core 的行 id 由它派生').toBe(0)
    // 排程侧也看得见它：证明这一行不是"写进去了但永远不会响"
    expect(scheduledReminders().some((s) => s.id === row.id), '建好的提醒没进排程').toBe(true)
  })

  /**
   * 1f 的关门格：真实提交流。上面那一格是把 draft 手喂给装配层，
   * 所以它**测不到 QuickAdd.vue 到底有没有把 reminders 交出去** —— 而"交出去"这一环正是断掉的那一环。
   * 判据是正向的：库里真出现那一行提醒，而不是"别的没坏"。
   */
  it('打字提交之后提醒真的落库（不是只在预告里看得见）', async () => {
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await w.find('input').setValue('买牛奶 @18:30')
    await settle()
    await w.find('input').trigger('keydown.enter')
    await settle()
    const task = state.tasks.find((t) => t.title === '买牛奶' && t.deleted_at === null)
    expect(task, '提交之后任务本身都没建出来').toBeDefined()
    const rows = state.reminders.filter((x) => x.task_id === task?.id && x.deleted_at === null)
    expect(rows.length, '预告里念了 18:30，库里却一条提醒都没有——用户会以为提醒设好了').toBe(1)
    const row = must(rows[0], '那一行提醒')
    expect(row.channel).toBe('local')
    // 墙上时间那一格的等值断言在 `draft 交回的那一发喂给装配层` 那条里已经钉过（组件用的时区
    // 由 state.user 决定，测试侧再算一遍只会把两处的口径绑死成一处）。这里只要求它落得整齐：
    // 秒位与毫秒位必须为 0 —— core 的行 id 由那一刻派生，带毫秒就会与预告不一致。
    expect(row.remind_at % 1000, '落库那一刻的秒位与毫秒位必须是 0').toBe(0)
    expect(scheduledReminders().some((x) => x.id === row.id), '落库了但永远不会响').toBe(true)
  })
})
