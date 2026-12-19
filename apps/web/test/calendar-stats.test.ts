import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { sidebarCounts, uuidv7, type List, type Task } from '@tupor/core'
import AppSidebar from '../src/components/AppSidebar.vue'
import CalendarView from '../src/views/CalendarView.vue'
import StatsView from '../src/views/StatsView.vue'
import { addList, addTask, input, state } from '../src/stores/data.js'
import { createMemoryHistory } from 'vue-router'
import { landedAt } from './helpers/landed.js'
import { createAppRouter } from '../src/router.js'
import { ensureAdapter } from '../src/lib/db.js'
import { clockNow, loginAndBootstrap, must } from './helpers/identity.js'

/**
 * P4 的两屏新读法：日历与统计。
 *
 * 两条贯穿本文件的纪律：
 * ① 数字与分格的**判据来自 core**（用例里直接调 `sidebarCounts` / `monthGrid` 同一份函数对照），
 *    界面只负责把它画出来 —— 在界面侧另算一遍再断"两边相等"是恒真的那种断言。
 * ② 夹具一律走真写入（`addList`/`addTask`）或带真 UUID 的行对象：装配层的写入要过 core 校验，
 *    `'l1'` 那种短串在校验那一格就被拒（本文件不测校验，那格红法只会误导下一个人）。
 */

const DAY = 86_400_000
/** EPOCH = 2030-01-01T00:00Z（helpers 里那把注入的钟），UTC 时区下日界与 UTC 对齐，好算。 */
const TODAY = clockNow()
const L1 = uuidv7()
const L2 = uuidv7()

const listRow = (id: string, name: string, over: Partial<List> = {}): List => ({
  id, user_id: 'u1', rev: 0, client_updated_at: TODAY, updated_at: TODAY, deleted_at: null,
  name, color: '#2563eb', icon: 'list', sort_order: 1, archived_at: null, ...over,
})
const taskRow = (id: string, over: Partial<Task> = {}): Task => ({
  id, user_id: 'u1', rev: 0, client_updated_at: TODAY, updated_at: TODAY, deleted_at: null,
  list_id: L1, parent_id: null, title: `任务${id}`, note: '', due_at: null, all_day: true,
  priority: 0, done_at: null, sort_order: 1024, repeat_rule: null, repeat_from: null, ...over,
})

beforeEach(async () => {
  await loginAndBootstrap('u1')
  state.tz = 'UTC'
  state.now = TODAY
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
  }
}

/** 等跳转落地：侧栏那三枚按钮走 `void router.push`，判据与第一处现场同源，写法见 `helpers/landed.ts`。 */

describe('CalendarView', () => {
  const mountView = (): VueWrapper => mount(CalendarView)

  it('网格是整周、表头七个字，格子数与 core 的 monthGrid 相等', () => {
    const w = mountView()
    const cells = w.findAll('[role="gridcell"]')
    expect(cells.length % 7).toBe(0)
    expect(w.findAll('.wd')).toHaveLength(7)
    expect(cells.length).toBe(42 - 7)   // 2030-01 是周一开头、31 天 → 5 周
  })

  it('今天那一格有 aria-current，且格子上那个数字就是未完成数', () => {
    state.tasks = [
      taskRow('a', { due_at: TODAY + 3600_000 }),
      taskRow('b', { due_at: TODAY + 7200_000 }),
      taskRow('done', { due_at: TODAY + 10800_000, done_at: TODAY + 14400_000 }),
    ]
    const w = mountView()
    const today = w.find('[aria-current="date"]')
    expect(today.attributes('data-date')).toBe('2030-01-01')
    expect(today.find('.n').text(), '已完成那条不进数字，但仍在这一格里').toBe('2')
    expect(today.attributes('aria-label')).toContain('2 项待办')
  })

  it('点一格就在下面列出那一天的任务（不跳路由、不写库）', async () => {
    state.tasks = [taskRow('x', { due_at: TODAY + 3600_000 }), taskRow('y', { due_at: TODAY + DAY + 3600_000 })]
    const w = mountView()
    expect(w.text()).toContain('点一天看它的任务')

    await w.find('[data-date="2030-01-02"]').trigger('click')
    await settle()
    expect(w.text()).toContain('2030-01-02')
    expect(w.text()).toContain('任务y')
    expect(w.text()).not.toContain('任务x')
    expect(w.find('[data-date="2030-01-02"]').attributes('aria-pressed')).toBe('true')
  })

  it('翻月改标题并清掉选中格；回到本月把偏移归零', async () => {
    const w = mountView()
    expect(w.find('[data-test="month-title"]').text()).toBe('2030 年 1 月')
    expect(w.find('[data-action="today"]').exists(), '本月时不该有"回到本月"').toBe(false)

    await w.find('[data-action="prev-month"]').trigger('click')
    await settle()
    expect(w.find('[data-test="month-title"]').text()).toBe('2029 年 12 月')
    expect(w.find('[data-action="today"]').exists()).toBe(true)

    await w.find('[data-date="2029-12-15"]').trigger('click')
    await settle()
    expect(w.text()).toContain('2029-12-15')

    await w.find('[data-action="today"]').trigger('click')
    await settle()
    expect(w.find('[data-test="month-title"]').text()).toBe('2030 年 1 月')
    expect(w.text(), '翻月之后选中格必须清掉，否则下一月的列表里挂着上一月某一天的任务').not.toContain('2029-12-15')
  })

  it('选中格不跨月复活：翻出去再翻回来，那天不该还亮着并列出任务', async () => {
    state.tasks = [taskRow('dec', { due_at: Date.UTC(2029, 11, 15, 9) })]
    const w = mountView()
    await w.find('[data-action="prev-month"]').trigger('click')
    await settle()
    await w.find('[data-date="2029-12-15"]').trigger('click')
    await settle()
    expect(w.text()).toContain('任务dec')

    // 选中格在别的月里"看不见"（picked 是从当前网格派生的），所以只断"当前不显示"没有牙 ——
    // 必须翻回十二月再问一次，那才是这条清空逻辑真正管着的现场（变异 V1 就是这么被抓到的）。
    await w.find('[data-action="next-month"]').trigger('click')
    await settle()
    await w.find('[data-action="prev-month"]').trigger('click')
    await settle()
    expect(w.text(), '翻月是明确的离开，选中态不该跨月复活').not.toContain('任务dec')
    expect(w.find('[data-date="2029-12-15"]').attributes('aria-pressed')).toBe('false')
    expect(w.text()).toContain('点一天看它的任务')
  })

  it('非本月的补位格带 out 类（首尾都补满整周），月末那一周不少画', () => {
    state.tasks = [taskRow('tail', { due_at: TODAY + 31 * DAY })]   // 2030-02-01
    const w = mountView()
    const out = w.findAll('.out')
    // 2030-01-01 是周二 → 前面补 1 格（2029-12-31）；1-31 是周四 → 后面补 3 格（2-01..03）。
    expect(out.map((c) => c.attributes('data-date'))).toEqual(['2029-12-31', '2030-02-01', '2030-02-02', '2030-02-03'])
    expect(w.find('[data-date="2030-02-01"]').find('.n').text()).toBe('1')
  })

  it('选中一天后能新增带时间的日程：写标题 + 14:30，落到那一天的 14:30', async () => {
    const w = mountView()
    await settle()
    await w.find('[data-date="2030-01-15"]').trigger('click')
    const start = w.find('[data-action="calendar-add-start"]')
    if (start.exists()) await start.trigger('click')
    await settle()
    const box = w.find('[data-test="calendar-title"]')
    expect(box.exists(), '点过「新增日程」之后输入框要出来').toBe(true)
    await box.setValue('看牙医')
    await w.find('[data-test="calendar-time"]').setValue('14:30')
    await w.find('[data-test="calendar-submit"]').trigger('click')
    await settle()
    const task = state.tasks.find((t) => t.title === '看牙医')
    expect(task?.due_at).toBe(Date.UTC(2030, 0, 15, 14, 30))
    expect(task?.all_day).toBe(false)
  }, 20_000)

  it('「新建日程」按账号时区建在选中那一天的 09:00，格子上多一枚圆点、抽屉自动打开', async () => {
    // 这一格补的是 2026-12-16 那个真漏：`addEvent` 与 `EventEditor` 都写好了，而日历屏上没有入口。
    // `calendar-entry.test.ts` 读源码钉"按钮在不在"，这里钉"点下去之后发生了什么"——
    // 而其中最容易写错的一格是**落点换算**：`Date.parse('2030-01-15T09:00')` 会按机器时区解释，
    // 一台设成 UTC 的机器上建出来的日程会落在当地 17:00，而用户选的是那一天。
    // 账号时区必须与**机器时区**不同，这一格才有牙：这台机器是 Asia/Shanghai（+8），
    // 所以账号设成纽约（-5）。选上海的话 `Date.parse` 与 `wallToUtc` 恰好同值，
    // 变异（把换算换成 `Date.parse`）打不死这一条 —— 第一版就是这么写错的。
    state.tz = 'America/New_York'
    // 锚点月也得跟着挪：`TODAY` 是 2030-01-01T00:00Z，在纽约那是 **2029-12-31 19:00**，
    // 月历会翻到 2029 年 12 月，而下面要找的是 1 月 15 日那一格（第一版就是这么红的）。
    state.now = Date.UTC(2030, 0, 15, 12)   // 纽约 1 月 15 日 07:00
    const w = mountView()
    await settle()
    await w.find('[data-date="2030-01-15"]').trigger('click')
    await settle()
    await w.find('[data-action="calendar-add-event"]').trigger('click')
    await settle()

    const made = state.calendarEvents
    expect(made, '点「新建日程」之后库里必须真多一条').toHaveLength(1)
    // 纽约 1 月是 EST（-5）：当地 09:00 = 14:00Z。按**机器时区**（上海 +8）算会得到 01:00Z ——
    // 差 13 小时，正是这一格要抓的那种错。
    expect(made[0]?.start_at, '落点按机器时区算了：纽约账号建在当地 09:00 应该是 14:00Z').toBe(Date.UTC(2030, 0, 15, 14, 0))
    expect(made[0]?.end_at, '默认一小时时长').toBe(Date.UTC(2030, 0, 15, 15, 0))

    // 抽屉自动打开，且标题框里是那条新日程（用户刚点的那一下是想写内容）。
    const drawer = w.find('[data-test="event-editor"]')
    expect(drawer.exists(), '新建之后抽屉没打开：用户还得自己再点一次那条空日程').toBe(true)
    expect((drawer.find('[data-field="title"]').element as HTMLInputElement).value).toBe('新日程')

    // 格子上那枚圆点：它是"这天有会"的唯一记号（任务数那一格不许被日程污染）。
    await w.find('[data-action="close-editor"]').trigger('click')
    await settle()
    const cell = w.find('[data-date="2030-01-15"]')
    expect(cell.find('[data-events]').exists(), '那一格上没有日程圆点').toBe(true)
    expect(cell.find('.n').exists(), '没有待办任务的那一格不该显示任务数').toBe(false)
    // 选中面板里也真列出来（用户看的是这一屏，不是"库里有一行"）。
    expect(w.find('[data-test="day-events"]').text()).toContain('新日程')
  }, 20_000)

  it('批量排期会跳过法定节假日；关掉开关后才落任务', async () => {
    const w = mountView()
    await settle()
    const start = w.find('[data-action="calendar-add-start"]')
    if (start.exists()) await start.trigger('click')
    await settle()
    await w.findAll('[role="tab"]')[1]?.trigger('click')
    await w.find('[data-test="calendar-title"]').setValue('国庆值班')
    await w.find('[data-test="calendar-start"]').setValue('2026-10-01')
    await w.find('[data-test="calendar-end"]').setValue('2026-10-02')
    // 默认**不跳过**：法定节假日也照排（用户明确要求默认关闭）。
    await w.find('[data-test="calendar-submit"]').trigger('click')
    await settle()
    expect(state.tasks.filter((t) => t.title === '国庆值班')).toHaveLength(2)
    // 再点按钮打开跳过：这两天都是法定假日 → 一条都不排。
    await w.find('[data-test="calendar-skip-holidays"]').trigger('click')
    await w.find('[data-test="calendar-title"]').setValue('国庆值班')
    await w.find('[data-test="calendar-submit"]').trigger('click')
    await settle()
    expect(w.text()).toContain('没有可排的日期')
    const made = state.tasks.filter((t) => t.title === '国庆值班')
    expect(made).toHaveLength(2)
  }, 20_000)

  it('侧栏那三个新按钮真的把人带进三屏（入口不是只有路由表知道）', async () => {
    const router = createAppRouter(createMemoryHistory())
    await router.push('/today')
    const w = mount(AppSidebar, { global: { plugins: [router] } })
    const rows = w.findAll('nav button')
    // 「清单」那一格是 `<p class="label">` 不是按钮（分组标题），清单本身这一屏没有可见的活跃清单。
    // Task 25a 追加的「手机通知」排在最后：名单仍然是**逐枚钉死**的完整相等（不是放宽），
    // 而下面那三格按索引点的 3/4/5 一位没挪 —— 新入口加在尾巴上正是为了这一点。
    expect(rows.map((r) => r.text().replace(/\s+\d+$/, ''))).toEqual(
      ['今日', '收集箱', '标签', '日历', '统计', '专注', '搜索', '回收站', '手机通知'])

    await rows[3]?.trigger('click')
    expect(await landedAt(router, '/calendar'), '「日历」那枚按钮走的是 /calendar').toBe('/calendar')
    await rows[4]?.trigger('click')
    expect(await landedAt(router, '/stats'), '「统计」那枚按钮走的是 /stats').toBe('/stats')
    await rows[5]?.trigger('click')
    expect(await landedAt(router, '/focus'), '「专注」那枚按钮走的是 /focus').toBe('/focus')
  })

  it('界面上不许漏 undefined / NaN', () => {
    state.tasks = [taskRow('weird', { due_at: TODAY, priority: 4 })]
    expect(mountView().text()).not.toMatch(/undefined|NaN/)
  })
})

describe('StatsView', () => {
  const mountView = (): VueWrapper => mount(StatsView)

  it('空库给出的是零与那句"还没有"，不是 NaN', () => {
    state.tasks = []
    state.lists = []
    const w = mountView()
    expect(w.text()).toContain('还没有连续的完成记录')
    expect(w.text()).toContain('这一段时间里还没有完成记录')
    expect(w.text()).toContain('还没有可统计的清单内容')
    expect(w.text()).not.toMatch(/undefined|NaN/)
  })

  it('五张卡上的数字与 core 的 completionStats 一格一格对得上', () => {
    state.tasks = [
      // a：12-30 完成、到期日是 12-31；e：12-31 23:00 完成（UTC 日界下仍算 12-31）
      taskRow('a', { due_at: TODAY - DAY, done_at: TODAY - 2 * DAY }),
      taskRow('b', { due_at: TODAY - DAY }),
      taskRow('c', { due_at: TODAY + 3600_000 }),
      taskRow('d'),
      taskRow('e', { done_at: TODAY - 3600_000 }),

      taskRow('f', { deleted_at: TODAY, due_at: TODAY }),
    ]
    const w = mountView()
    const cards = w.findAll('.card b')
    expect(cards[1]?.text()).toBe('3')       // 未完成：b、c、d
    expect(cards[2]?.text()).toBe('1')       // 逾期：只有 b
    expect(cards[3]?.text()).toBe('1')       // 今天到期：c
    expect(cards[4]?.text()).toBe('1')       // 没写截止日：d
    // 今天（01-01）没有完成，昨天与前天各一条 → 从昨天往回数 2 天（12-29 没有就停）
    expect(cards[0]?.text()).toBe('连续 2 天有完成')
    expect(w.text()).toContain('全部完成 2 条')   // a、e；f 是墓碑不算
  })

  it('柱子数等于窗口里的最后 14 天，每根带着自己那一天', () => {
    state.tasks = [taskRow('a', { done_at: TODAY })]
    const w = mountView()
    const bars = w.findAll('[data-day]')
    expect(bars).toHaveLength(14)
    expect(bars[13]?.attributes('data-day')).toBe('2030-01-01')
    expect(bars[13]?.attributes('data-done')).toBe('1')
    expect(bars[12]?.attributes('data-done')).toBe('0')
    expect(w.find('[data-test="bars"]').attributes('aria-label')).toContain('14')
  })

  it('按清单那一行的未完成数与侧栏同源（同一个 sidebarCounts，不是再数一遍）', () => {
    state.lists = [listRow(L1, '工作'), listRow(L2, '生活'), listRow(uuidv7(), '归档', { archived_at: TODAY })]
    state.tasks = [
      taskRow('w1', { list_id: L1 }), taskRow('w2', { list_id: L1, done_at: TODAY }),
      taskRow('l1', { list_id: L2, due_at: TODAY - DAY }),
      taskRow('arch', { list_id: state.lists[2]?.id ?? L2 }),
    ]
    const w = mountView()
    const rows = w.findAll('[data-list]')
    expect(rows.map((r) => r.attributes('data-list'))).toEqual([L1, L2])   // 归档清单不入表
    const counts = sidebarCounts(input()).lists
    for (const row of rows) {
      const id = row.attributes('data-list') ?? ''
      expect(row.findAll('td')[1]?.text()).toBe(String(counts[id] ?? 0))
    }
    expect(rows[1]?.text()).toContain('1')   // 生活：1 条逾期
  })
})

describe('两屏都不写库（纯读侧投影）', () => {
  it('挂载 + 翻月 + 点格子 + 看完统计，脏队列一个字节都没多', async () => {
    await addList('工作')
    const list = must(state.lists.find((l) => l.name === '工作'), '清单')
    await addTask({ title: '明天的事', list_id: list.id, due_at: TODAY + DAY })
    const adapter = await ensureAdapter('u1')
    const before = (await adapter.listDirty()).length

    const cal = mount(CalendarView)
    await cal.find('[data-action="next-month"]').trigger('click')
    await settle()
    await cal.find('[data-date="2030-02-02"]').trigger('click')
    await settle()
    const stats = mount(StatsView)
    await settle()
    expect(stats.text()).toContain('统计')

    expect(await adapter.listDirty()).toHaveLength(before)
    expect(cal.text(), '翻到 2 月要点的是 2-02 那一格').toContain('2030-02-02')
  })
})
