import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import type { Component } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { dayKeyInTz, endOfDayInTz, startOfDayInTz, uuidv7, type Task } from '@tupor/core'
import AppShell from '../src/components/AppShell.vue'
import EmptyState from '../src/components/EmptyState.vue'
import TaskEditor from '../src/components/TaskEditor.vue'
import TaskList from '../src/components/TaskList.vue'
import InboxView from '../src/views/InboxView.vue'
import TodayView from '../src/views/TodayView.vue'
import { createAppRouter } from '../src/router.js'
import { dropLocalDb } from '../src/lib/db.js'
import {
  addList, addTask, bootstrap, ensureInboxList, inboxListId, patchTask, removeList, state, type NewTaskInput,
} from '../src/stores/data.js'
import { closeEditor, editingId, openEditor } from '../src/stores/ui.js'
import { attachEngine } from '../src/stores/sync.js'
import { session } from '../src/stores/session.js'
import { clockNow, installClock, mePayload, must, mustFind, tickClock } from './helpers/identity.js'

/**
 * Task 28 · TaskList / TodayView / InboxView / 编辑器接线（R38 全 11 条的落点）。
 *
 * 五条贯穿本文件的纪律：
 * ① 顶部**不** import `fake-indexeddb/auto`（`test/setup.ts` 已做，R38-6）；相对 import 一律带 `.js`
 *    —— 正文那句 `'../src/stores/data'` 就是漏的那一格，NodeNext 下是 TS2835。
 * ② 夹具 id 一律 `uuidv7()`，不留 `'o' | 't' | 'd'` 那种短 id（R38-6）：`validateTask` 只认 36 位 UUID，
 *    短 id 这次不炸只是因为它们走的是直接赋值、不进校验器。
 * ③ 时钟**一次到位**（R38-5）：`signIn()` 先 `installClock(NOW)` 再 `bootstrap()`，于是 `state.now`、
 *    数据层写入戳、`lib/clock.ts` 的走针源三个读者读的是同一个 NOW。不走 `loginAndBootstrap()`
 *    （它把时钟钉在 2030）再手改 `state.now` —— 那样视图读到哪一版取决于谁后跑。
 * ④ 需要「这一行真在库里」的用例走 `seed()`（`addTask` / `patchTask`）而不是往 `state.tasks` 塞对象：
 *    勾选与就地合并都要回读库（`refreshInto`），库里没那一格时断言就恒真。
 * ⑤ 重复渲染的判据是**计数**，不是 `toContain`（R38-2）：`toContain('逾期的')` 在那一条渲染两遍时照样绿。
 */

const NOW = Date.UTC(2026, 8, 30, 4)          // 上海时间的 2026-09-30 12:00
const TZ = 'Asia/Shanghai'
const DAY_START = startOfDayInTz(NOW, TZ)     // 今日 00:00（UTC 毫秒）
const DAY_END = endOfDayInTz(NOW, TZ)         // 次日 00:00 —— 右开区间，所以「今天 23:59」是它减一分钟
const OVERDUE_DUE = DAY_START - 36 * 3600_000 // 前天偏早
const TODAY_DUE = DAY_START + 10 * 3600_000   // 今天上午

const LIST = uuidv7()                          // 一条**不在 `state.lists` 里**的清单（今日视图不看归属）
const GHOST = uuidv7()                         // 同上：`list_id` 没有着落的任务算无归属

/** 纯渲染用的行（不入库）：`TaskList` 只读字段，一次都不写。 */
const mk = (over: Partial<Task> & { id: string }): Task => ({
  user_id: 'u1', rev: 0, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  list_id: LIST, parent_id: null, title: 't', note: '', due_at: null, all_day: true, priority: 0,
  done_at: null, sort_order: 1, repeat_rule: null, repeat_from: null, ...over,
})

/** 只把路由 prop 念出来的一格：用来验外壳没有把 `RouterView` 换成 `v-slot`（R38-4②，用 `h` 而不是模板字符串）。 */
const ProbeList = defineComponent({
  name: 'ProbeList',
  props: { id: { type: String, default: '' } },
  setup: (props) => () => h('p', `清单 ${props.id}`),
})

const live: { unmount: () => void }[] = []
const track = <T extends { unmount: () => void }>(w: T): T => {
  live.push(w)
  return w
}

/** R38-6：不留 `(v: any)`。视图自己不用 `useRouter`，所以这里不塞路由器。 */
const mountView = (v: Component): VueWrapper => track(mount(v))

/** 挂真的外壳：编辑器住在 `AppShell` 的 `.content` 之后（R38-4）。 */
const mountShell = async (to: string): Promise<VueWrapper> => {
  const router = createAppRouter(createMemoryHistory())
  await router.push(to)
  const w = track(mount(AppShell, { global: { plugins: [router] } }))
  await flushPromises()
  return w
}

/** IDB 的完成要过宏任务，一次 `flushPromises` 不够（与 `editor.test.ts` 同一口径）。 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** 一次到位的时钟 + 身份（R38-5）：见顶部纪律③。 */
const signIn = async (userId: string = 'u1'): Promise<void> => {
  installClock(NOW)
  attachEngine(null)
  session.user = mePayload(userId, TZ).user
  session.state = 'authed'
  await dropLocalDb(userId)
  await bootstrap(userId)
}

/** 真写一行进本地库（见顶部纪律④）。 */
const seed = async (over: Partial<NewTaskInput> & { title: string }): Promise<Task> => addTask({ list_id: LIST, ...over })

const seedDoneToday = async (title: string, due: number | null = TODAY_DUE): Promise<Task> => {
  const t = await seed({ title, due_at: due })
  await patchTask(t.id, { done_at: NOW })
  return t
}

/** 某一屏/某一段里渲染出来的行标题。`.task` 是行根，`.title` 取到的是它自己那一句（子任务行排在它后面）。 */
const titles = (rows: DOMWrapper<Element>[]): string[] => rows.map((r) => must(r.find('.title'), '行标题').text())
const seg = (w: VueWrapper, name: string): DOMWrapper<Element> => {
  const found = w.find(`[data-seg="${name}"]`)
  if (!found.exists()) throw new Error(`今天视图里没有 ${name} 段，实际渲染的是：${w.html()}`)
  return found
}
const segTitles = (w: VueWrapper, name: string): string[] => titles(seg(w, name).findAll('.task'))
const quickInput = (w: VueWrapper): DOMWrapper<HTMLInputElement> => w.find<HTMLInputElement>('input[type=text]')
const titleAt = (w: VueWrapper, name: string): DOMWrapper<Element> => {
  const found = seg(w, name).find('.title')
  if (!found.exists()) throw new Error(`${name} 段里没有一行，打不开抽屉：${seg(w, name).html()}`)
  return found
}

/** 抽屉那一格的 `task` prop：必须是 store 里那一格本身（R38-4 存 id 不存快照）。 */
const editorTask = (w: VueWrapper): Task | null => {
  const editor = w.findComponent(TaskEditor)
  if (!editor.exists()) throw new Error('外壳里没有 TaskEditor：编辑器没挂到 AppShell 的 .content 之后（R38-4）')
  return editor.props('task')
}

beforeEach(async () => {
  closeEditor()
  await signIn()
  state.tasks = []
  state.lists = []
  state.tags = []
  state.taskTags = []
})

afterEach(() => {
  for (const w of live.splice(0)) w.unmount()
  attachEngine(null)
  closeEditor()
})

describe('EmptyState（R38-7：空文案不许留空壳）', () => {
  it('text 是空串时整格不渲染', () => {
    const w = mount(EmptyState, { props: { text: '' } })
    expect(w.find('.empty').exists()).toBe(false)
    // `v-if` 的假分支在 DOM 里只剩注释占位节点：断「没有任何可见内容」，不是断空字符串。
    expect(w.html()).toBe('<!--v-if-->')
  })

  it('text 有文字时渲染的就是那句中文', () => {
    const w = mount(EmptyState, { props: { text: '今天没有安排' } })
    expect(w.find('.empty').exists()).toBe(true)
    expect(w.text()).toBe('今天没有安排')
  })
})

describe('TaskList（列表容器）', () => {
  it('空数组 + emptyText 时渲染那句话', () => {
    const w = mount(TaskList, { props: { tasks: [], emptyText: '收集箱是空的' } })
    expect(w.find('.empty').text()).toBe('收集箱是空的')
  })

  it('空数组 + 空 emptyText 时整格什么都不渲染（视图靠这一格去掉「逾期为空」的空壳）', () => {
    const w = mount(TaskList, { props: { tasks: [], emptyText: '' } })
    expect(w.find('.empty').exists()).toBe(false)
    expect(w.text()).toBe('')
  })

  it('点行标题 emit("open")，交回的就是被点的那一行', async () => {
    const a = mk({ id: uuidv7(), title: '第一条', sort_order: 1 })
    const b = mk({ id: uuidv7(), title: '第二条', sort_order: 2 })
    const w = mount(TaskList, { props: { tasks: [a, b], emptyText: '' } })
    await must(w.findAll('.title')[1], '第二行').trigger('click')
    const opened = w.emitted<Task[]>('open')?.[0]?.[0]
    expect(opened?.id, 'emit 的对象不是被点的那一行').toBe(b.id)
  })

  it('子任务挂在父任务下面，不单独占一行', () => {
    const p = mk({ id: uuidv7(), title: '父任务', sort_order: 1 })
    const c = mk({ id: uuidv7(), title: '子任务', parent_id: p.id, sort_order: 2 })
    const w = mount(TaskList, { props: { tasks: [p, c], emptyText: '' } })
    expect(w.findAll('.task')).toHaveLength(2)
    expect(w.findAll('.line')).toHaveLength(2)
    expect(titles(w.findAll('.task'))).toEqual(['父任务', '子任务'])
  })

  it('三层链的第三行也渲染出来（递归那一格必须把 children 继续传下去）', () => {
    // 编辑器里的「新建子任务」对任意任务开放（TaskEditor.vue:125），所以三层是可达现场：
    // 给一条已有子的子任务再建一条子，那条孙若不被渲染，用户看到的就是"它凭空消失了"。
    const a = mk({ id: uuidv7(), title: '祖父的事', sort_order: 1 })
    const b = mk({ id: uuidv7(), title: '父亲的事', parent_id: a.id, sort_order: 2 })
    const c = mk({ id: uuidv7(), title: '孙子的事', parent_id: b.id, sort_order: 3 })
    const w = mount(TaskList, { props: { tasks: [a, b, c], emptyText: '' } })

    const rows = w.findAll('.task')
    expect(titles(rows), '一行都不许丢是 buildTree 的口径，丢在渲染层就是数据看着没了').toEqual(['祖父的事', '父亲的事', '孙子的事'])
    // 缩进证明第三行是**挂在第二行下面**，不是被谁当成根重新画了一遍（那会变成同一行出现两次）。
    expect(rows.map((r) => r.attributes('style') ?? '').map((s) => (s.match(/padding-left:\s*(\d+)px/) ?? ['', ''])[1]))
      .toEqual(['0', '18', '36'])
    expect(w.findAll('.toggle').length, '带子的孩子那一格该有折叠按钮').toBe(2)
  })
})

describe('TodayView', () => {
  it('落点没建好的那一瞬**问不出**输入框（R45-1：今日那道门与收集箱同源）', async () => {
    // 断的是「入口不存在」，不是「入口在但敲回车会报错」—— 后者等于把装配层的挂载竞态当规格钉死。
    // 现场（Task 34 的 e2e 快照）：输入框里还留着用户打的字，旁边一句「必须归属某个清单」，任务一条没建。
    const w = mountView(TodayView)
    expect(w.find('input[type=text]').exists(), '收集箱载体清单还没建好就不该给快速添加这个入口').toBe(false)
    expect(w.text()).toContain('正在准备收集箱')

    await settle()
    expect(w.find('input[type=text]').exists(), '落点建好了就该正常给输入框').toBe(true)
    await quickInput(w).setValue('门后照样记得下')
    await quickInput(w).trigger('keydown.enter')
    await settle()
    const created = must(state.tasks.find((t) => t.title === '门后照样记得下'), '快速添加没建出任务')
    expect(created.list_id, '今日的快速添加落的还是那条归档载体（R38-3）').toBe(inboxListId())
    expect(segTitles(w, 'today'), '新建的任务没出现在今日段就是「看着没存上」').toContain('门后照样记得下')
  })

  it('空态是中文而不是空白', () => {
    expect(mountView(TodayView).text()).toContain('今天没有安排')
  })

  it('分三段显示逾期 / 今日 / 已完成', async () => {
    await seed({ title: '逾期的', due_at: OVERDUE_DUE })
    await seed({ title: '今日的', due_at: TODAY_DUE })
    await seedDoneToday('已完成的')
    const w = mountView(TodayView)
    expect(segTitles(w, 'overdue')).toEqual(['逾期的'])
    expect(segTitles(w, 'today')).toEqual(['今日的'])
    expect(segTitles(w, 'done')).toEqual(['已完成的'])
    expect(w.text()).toMatch(/逾期/)
  })

  it('同一条逾期任务整屏只出现一次（R38-2 的计数判据，不是 toContain）', async () => {
    await seed({ title: '逾期的', due_at: OVERDUE_DUE })
    await seed({ title: '今日的', due_at: TODAY_DUE })
    await seedDoneToday('已完成的')
    const w = mountView(TodayView)
    const rows = titles(w.findAll('.task'))
    expect(rows).toEqual(['逾期的', '今日的', '已完成的'])
    // 判据本体：行数 == 唯一标题数，且 `.line`（每行恰好一个）与 `.task` 同数。
    expect(w.findAll('.line')).toHaveLength(rows.length)
    expect(new Set(rows).size, '同一条任务被渲染了两遍').toBe(rows.length)
  })

  it('逾期 / 今天 / 已完成 三段两两不相交（R38-2）', async () => {
    await seed({ title: '逾期的', due_at: OVERDUE_DUE })
    await seed({ title: '今日的', due_at: TODAY_DUE })
    await seedDoneToday('今天做完的')
    // 前天到期、今天完成的：`live()` 已经把它从逾期段剔走，只剩已完成段。
    await seedDoneToday('逾期后今天做完的', OVERDUE_DUE)
    const w = mountView(TodayView)
    const overdue = segTitles(w, 'overdue')
    const today = segTitles(w, 'today')
    const done = segTitles(w, 'done')
    expect(overdue).toEqual(['逾期的'])
    expect(today).toEqual(['今日的'])
    expect(done).toEqual(['今天做完的', '逾期后今天做完的'])
    const inter = (a: string[], b: string[]): string[] => a.filter((x) => b.includes(x))
    expect(inter(overdue, today), '逾期与今天相交').toEqual([])
    expect(inter(overdue, done), '逾期与已完成相交').toEqual([])
    expect(inter(today, done), '今天与已完成相交').toEqual([])
    const all = [...overdue, ...today, ...done]
    expect(new Set(all).size, '同一条任务出现在两段里').toBe(all.length)
    expect(w.findAll('.task')).toHaveLength(all.length)
  })

  it('逾期为空时不留空壳 <p class="empty">（R38-7 在视图里的那一半）', async () => {
    await seed({ title: '今日的', due_at: TODAY_DUE })
    const w = mountView(TodayView)
    expect(w.findAll('.empty')).toHaveLength(0)
    expect(seg(w, 'overdue').findAll('.task')).toHaveLength(0)
  })

  it('勾一次逾期那一条就完成，不会被今天段再勾回来（R38-2 的现场）', async () => {
    const t = await seed({ title: '逾期的', due_at: OVERDUE_DUE })
    const w = mountView(TodayView)
    const boxes = w.findAll('input[type=checkbox]')
    expect(boxes, '同一条任务在两段里各有一个勾选框').toHaveLength(1)
    await must(boxes[0], '逾期那一条的勾选框').setValue(true)
    await settle()
    expect(mustFind(state.tasks, t.id, 'tasks').done_at, '勾选没落到库里').not.toBeNull()
    expect(segTitles(w, 'overdue')).toEqual([])
    expect(segTitles(w, 'today')).toEqual([])
    expect(segTitles(w, 'done')).toEqual(['逾期的'])
  })

  it('子任务不单独占一段，只出现在父任务下面', async () => {
    const p = await seed({ title: '父任务', due_at: NOW })
    await seed({ title: '子任务', parent_id: p.id, due_at: NOW })
    const w = mountView(TodayView)
    expect(segTitles(w, 'today')).toEqual(['父任务', '子任务'])
    expect(seg(w, 'today').findAll('.line')).toHaveLength(2)
    expect(titles(w.findAll('.task')).filter((x) => x === '子任务')).toHaveLength(1)
  })

  it('顶部快速添加新建的那一条立刻出现在今日段里（R38-8）', async () => {
    const w = mountView(TodayView)
    await settle()
    await quickInput(w).setValue('今天要做的事')
    await quickInput(w).trigger('keydown.enter')
    await settle()
    const created = must(state.tasks.find((t) => t.title === '今天要做的事'), '快速添加没建出任务')
    expect(segTitles(w, 'today'), '新建的任务没出现在今日段就是「看着没存上」').toContain('今天要做的事')
    const rows = titles(w.findAll('.task'))
    expect(new Set(rows).size, '新任务在同一段里也重复了').toBe(rows.length)
    expect(created.due_at, '今日视图的任务必须自带截止日').not.toBeNull()
    expect(must(created.due_at, '今日快速添加的截止日')).toBeLessThan(DAY_END)
  })

  it('快速添加的截止日是今天这一天的最后一分钟（R38-8 的右开区间）', async () => {
    const w = mountView(TodayView)
    await settle()
    await quickInput(w).setValue('减错分钟的那一条')
    await quickInput(w).trigger('keydown.enter')
    await settle()
    const created = must(state.tasks.find((t) => t.title === '减错分钟的那一条'), '快速添加没建出任务')
    const due = must(created.due_at, '截止日')
    expect(dayKeyInTz(due, TZ), '不减一分钟就是把截止日落成明天').toBe(dayKeyInTz(NOW, TZ))
    expect(dayKeyInTz(due + 60_000, TZ), '多减就不是当天最后一分钟').not.toBe(dayKeyInTz(due, TZ))
    expect(due).toBeGreaterThanOrEqual(DAY_START)
    expect(due).toBeLessThan(DAY_END)
    expect(created.all_day, '全天任务不该显示成一个时刻').toBe(true)
  })

  it('顶部快速添加落的是那条归档的收集箱清单（R38-3）', async () => {
    const w = mountView(TodayView)
    await settle()
    await quickInput(w).setValue('今日落点')
    await quickInput(w).trigger('keydown.enter')
    await settle()
    const created = must(state.tasks.find((t) => t.title === '今日落点'), '快速添加没建出任务')
    const home = mustFind(state.lists, created.list_id, 'lists')
    expect(home.archived_at, '收集箱清单未归档 ⇒ 这条任务当场从收集箱消失').not.toBeNull()
    expect(home.id).toBe(inboxListId())
  })
})

describe('InboxView', () => {
  it('收集箱清单还在按需创建的途中时，不许先给一个"写了必报错"的输入框（挂载竞态）', async () => {
    // `ensureInboxList()` 在 onMounted 里发，QuickAdd 若先渲染，用户这一瞬敲回车拿到的是
    // 「必须归属某个清单」—— 那是装配层的竞态，不该推给用户当他自己的错。
    const w = mountView(InboxView)
    expect(w.find('input[type=text]').exists(), '落点没准备好就不给这个入口').toBe(false)
    expect(w.text()).toContain('正在准备收集箱')

    await settle()
    expect(w.find('input[type=text]').exists(), '清单建好了就该能正常添加').toBe(true)
    await w.find('input[type=text]').setValue('竞态之后照样记得下')
    await w.find('input[type=text]').trigger('keydown.enter')
    await settle()
    expect(titles(w.findAll('.task'))).toContain('竞态之后照样记得下')
  })

  it('显示无清单归属与归档清单里的任务', async () => {
    const archived = await addList('旧清单', { archivedAt: NOW })
    await addTask({ title: '没清单的', list_id: GHOST })
    await addTask({ title: '在收集箱的', list_id: archived.id })
    const w = mountView(InboxView)
    expect(titles(w.findAll('.task')).sort()).toEqual(['在收集箱的', '没清单的'].sort())
    expect(w.findAll('.line')).toHaveLength(2)
  })

  it('活跃清单里的任务不进收集箱（上一条不是恒真）', async () => {
    const work = await addList('工作')
    await addTask({ title: '在活跃清单里', list_id: work.id })
    const w = mountView(InboxView)
    expect(titles(w.findAll('.task'))).toEqual([])
    expect(w.find('.empty').text()).toBe('收集箱是空的')
  })

  it('空态文案', () => {
    expect(mountView(InboxView).text()).toContain('收集箱是空的')
  })

  it('在收集箱里快速添加的新任务就在这一屏的列表里（R38-3①）', async () => {
    // 现场照正文那条路径摆：有一条**活跃**清单可落。落上去的那一条立刻不算无归属，当场从这一屏消失。
    const work = await addList('工作')
    const w = mountView(InboxView)
    await settle()
    await quickInput(w).setValue('随手记下的事')
    await quickInput(w).trigger('keydown.enter')
    await settle()
    const created = must(state.tasks.find((t) => t.title === '随手记下的事'), '快速添加没建出任务')
    expect(created.list_id, '落进了活跃清单，等于落进了收集箱的盲区').not.toBe(work.id)
    expect(titles(w.findAll('.task')), '新建的任务立刻从这一屏消失 = 用户以为没存上').toContain('随手记下的事')
    expect(mustFind(state.lists, created.list_id, 'lists').archived_at).not.toBeNull()
    expect(w.find('[role=alert]').exists(), '落点没问题却报了错').toBe(false)
  })

  it('收集箱清单是归档的（R38-3②）', async () => {
    await ensureInboxList()
    const inbox = state.lists.filter((l) => l.name === '收集箱')
    expect(inbox).toHaveLength(1)
    expect(must(inbox[0], '收集箱清单').archived_at, '未归档 ⇒ 里面的任务不算收集箱').not.toBeNull()
    expect(must(inbox[0], '收集箱清单').deleted_at).toBeNull()
  })

  it('收集箱清单是一次写入就归档的，不建完再 patch 第二笔（R38-3）', async () => {
    tickClock(5)
    await ensureInboxList()
    const inbox = mustFind(state.lists, inboxListId(), 'lists')
    // 两笔写入的话 `patchList` 会把两个更新戳抬到 `archived_at` 之后（`nextStamp` = prev + 1）。
    expect(inbox.archived_at).toBe(clockNow())
    expect(inbox.client_updated_at).toBe(inbox.archived_at)
    expect(inbox.updated_at).toBe(inbox.archived_at)
  })

  it('两个视图各挂一次也只建一条收集箱清单（按需而不是每次新建）', async () => {
    const a = mountView(TodayView)
    await settle()
    const b = mountView(InboxView)
    await settle()
    expect(state.lists.filter((l) => l.name === '收集箱')).toHaveLength(1)
    expect(a.text()).not.toBe('')
    expect(b.text()).not.toBe('')
  })

  it('点收集箱的行标题把 id 落到 ui store（R38-4）', async () => {
    const inbox = await ensureInboxList()
    const t = await addTask({ title: '要点开的', list_id: inbox.id })
    const w = mountView(InboxView)
    await settle()
    await must(w.find('.title'), '收集箱里没有行').trigger('click')
    expect(editingId.value, '视图没把 open 落到 ui store').toBe(t.id)
  })

  it('载体是用户自己的归档清单时，把落点说出来（R39-13 的后果要可见）', async () => {
    const work = await addList('工作', { archivedAt: NOW })
    const w = mountView(InboxView)
    await settle()

    expect(inboxListId(), '用例的前置：归档的「工作」成了载体，装配层不再另建收集箱').toBe(work.id)
    const hint = w.find('[data-carrier]')
    expect(hint.exists(), '标题写着收集箱、任务却落进「工作」，而界面上一个字都没说').toBe(true)
    expect(hint.text()).toContain('工作')

    // 那句提示断言的事真成立：快速添加确实进了那一条，不是进了某个看不见的收集箱清单。
    await quickInput(w).setValue('落在工作里的一条')
    await quickInput(w).trigger('keydown.enter')
    await settle()
    const created = must(state.tasks.find((t) => t.title === '落在工作里的一条'), '快速添加没建出任务')
    expect(created.list_id).toBe(work.id)
    expect(state.lists.filter((l) => l.name === '收集箱'), '另建一条收集箱的话就有两个载体').toHaveLength(0)
  })

  it('载体就是装配层建的那条「收集箱」时不多说一句（上一条不是恒真）', async () => {
    const inbox = await ensureInboxList()
    const w = mountView(InboxView)
    await settle()
    expect(inboxListId()).toBe(inbox.id)
    expect(w.find('[data-carrier]').exists(), '落点与标题一致时那句提示是噪音').toBe(false)
  })
})

describe('bootstrap 不预建默认清单（R38-3③）', () => {
  it('空库首次 bootstrap 之后清单仍然是空的', async () => {
    await signIn()
    expect(state.lists).toHaveLength(0)
    expect(state.tasks).toHaveLength(0)
  })

  it('把清单全删掉之后 bootstrap() 不许多建默认清单', async () => {
    const work = await addList('工作')
    await removeList(work.id)
    const before = state.lists.length
    await bootstrap('u1')
    // 第一格量的是「装载这一次没有多写一行」，第二格量的是「库里没有活的默认清单」：
    // 单看第二格会被 `beforeEach` 的 bootstrap 影响，两格一起才把那句无条件建钉住。
    expect(state.lists, 'bootstrap 不许往清单表里加东西').toHaveLength(before)
    expect(state.lists.filter((l) => l.deleted_at === null), '下次打开长回一条「收集箱」').toHaveLength(0)
    expect(state.lists.filter((l) => l.name === '收集箱')).toHaveLength(0)
  })

  it('按需建：ensureInboxList 之前一条清单都没有，之后只多一条归档清单', async () => {
    expect(state.lists).toHaveLength(0)
    const inbox = await ensureInboxList()
    expect(state.lists).toHaveLength(1)
    expect(inbox.archived_at).not.toBeNull()
    const again = await ensureInboxList()
    expect(again.id).toBe(inbox.id)
    expect(state.lists).toHaveLength(1)
  })
})

describe('编辑器接线（R38-4：存 id 不存快照，挂在 AppShell 的 .content 之后）', () => {
  it('点今日视图的行标题打开抽屉，抽屉编辑的就是那一行', async () => {
    const t = await seed({ title: '要点开的', due_at: TODAY_DUE })
    const w = await mountShell('/today')
    await titleAt(w, 'today').trigger('click')
    await settle()
    expect(w.find('[role="dialog"]').exists(), '点了标题没开出抽屉').toBe(true)
    expect(must(editorTask(w), '抽屉的 task prop').id).toBe(t.id)
    expect(editingId.value).toBe(t.id)
  })

  it('保存把 store 里那一格换成新对象之后，抽屉的 task 就是新对象（不是快照）', async () => {
    const t = await seed({ title: '原始', due_at: TODAY_DUE })
    const w = await mountShell('/today')
    await titleAt(w, 'today').trigger('click')
    await settle()
    const before = must(editorTask(w), '抽屉的 task prop')
    expect(before.id).toBe(t.id)
    await patchTask(t.id, { priority: 3 })
    await settle()
    const merged = mustFind(state.tasks, t.id, 'tasks')
    expect(merged).not.toBe(before)
    expect(merged.priority).toBe(3)
    expect(must(editorTask(w), '抽屉的 task prop'), '存快照的抽屉停在过期内容（R37-4 同源）').toBe(merged)
  })

  it('那一行从 store 里消失时抽屉自己合上，不挂着一条不存在的任务', async () => {
    const t = await seed({ title: '会被删掉的', due_at: TODAY_DUE })
    const w = await mountShell('/today')
    await titleAt(w, 'today').trigger('click')
    await settle()
    expect(w.find('[role="dialog"]').exists()).toBe(true)
    state.tasks = state.tasks.filter((x) => x.id !== t.id)
    await settle()
    expect(w.find('[role="dialog"]').exists(), '快照写法会让抽屉继续开着一行已经不存在的任务').toBe(false)
  })

  it('关闭按钮把抽屉收掉并把 editingId 归 null', async () => {
    await seed({ title: '关掉就好', due_at: TODAY_DUE })
    const w = await mountShell('/today')
    const created = must(state.tasks[0], '今日段里的任务')
    openEditor(created.id)
    await settle()
    expect(w.find('[role="dialog"]').exists()).toBe(true)
    await must(w.find('[aria-label="关闭"]'), '抽屉里没有关闭把手').trigger('click')
    await settle()
    expect(w.find('[role="dialog"]').exists()).toBe(false)
    expect(editingId.value).toBeNull()
  })

  it('外壳仍然用不带 v-slot 的 RouterView：/list/:id 的路由 props 透传得到（R38-4②）', async () => {
    const listUuid = uuidv7()
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/list/:id', component: ProbeList, props: true }],
    })
    await router.push(`/list/${listUuid}`)
    const w = track(mount(AppShell, { global: { plugins: [router] } }))
    await flushPromises()
    expect(w.text(), 'v-slot 写法不透传路由 props，Task 29 的清单视图会白屏').toContain(`清单 ${listUuid}`)
    expect(w.findAll('main'), '外壳里那一格 main 不许被搬走').toHaveLength(1)
  })
})
