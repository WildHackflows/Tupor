import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import { taskTagId, uuidv7, type Tag, type Task, type TaskNode, type TaskTag } from '@tupor/core'
import TaskRow from '../src/components/TaskRow.vue'
import { state } from '../src/stores/data.js'
import { loginAndBootstrap, mustFind } from './helpers/identity.js'

/**
 * Task 26 · TaskRow / PriorityDot / DueText（R36 的落点）。
 *
 * 四条贯穿本文件的纪律：
 * ① 顶部不 import `fake-indexeddb/auto`（`test/setup.ts` 已做，R36-2）；相对 import 带 `.js`；
 * ② 夹具的 list/tag/task id 一律 `uuidv7()`，`'l1'` 那种短串过不了 core 的校验（派发说明第 9 条）；
 * ③ 本文件的用例**不挂外壳**，所以 `state.now`/`state.tz` 直写即可（R36-7）——
 *    一旦某条用例改成挂 `App.vue`，必须先 `setClock()` 注入常量，否则 Task 25 的走针会把 NOW 冲掉；
 * ④ 勾选是异步写入链（`toggleTask` → 落库 → 就地合并），判据之前先 `settle()`。
 */

const TZ = 'Asia/Shanghai'
const NOW = Date.UTC(2026, 8, 30, 4)   // 上海 09-30 12:00

const mk = (over: Partial<Task> = {}): Task => ({
  id: uuidv7(), user_id: 'u1', rev: 0, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  list_id: uuidv7(), parent_id: null, title: '标题', note: '', due_at: null, all_day: true,
  priority: 0, done_at: null, sort_order: 1, repeat_rule: null, repeat_from: null, ...over,
})

/** `TaskRow` 的 `children` 收的是 `buildTree` 给出的 `TaskNode`，不是裸 `Task`（递归要读 `c.children`）。 */
const node = (t: Task, children: TaskNode[] = []): TaskNode => ({ ...t, children })

const mkTag = (name: string, over: Partial<Tag> = {}): Tag => ({
  id: uuidv7(), user_id: 'u1', rev: 0, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  name, color: '#b42318', ...over,
})

/** 关联行：id 必须是 core 的复合代理键 `<task>|<tag>`（R33-10），手拼容易错，直接用现成的。 */
const mkLink = (task: Task, tag: Tag, over: Partial<TaskTag> = {}): TaskTag => ({
  id: taskTagId(task.id, tag.id), user_id: 'u1', rev: 0, client_updated_at: NOW, updated_at: NOW,
  deleted_at: null, task_id: task.id, tag_id: tag.id, ...over,
})

beforeEach(async () => {
  await loginAndBootstrap('u1')
  state.tasks = []
  state.tags = []
  state.taskTags = []
  // 固定"现在"，让截止日文案可断言（本文件不挂外壳，故直写；见顶部纪律③）。
  state.now = NOW
  state.tz = TZ
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const box = (w: VueWrapper): DOMWrapper<HTMLInputElement> => w.find<HTMLInputElement>('input[type=checkbox]')

describe('TaskRow', () => {
  it('渲染标题、勾选框，勾选后写入 done_at，而 props.task 一个字节都不许改（R36-6）', async () => {
    const t = mk()
    state.tasks = [t]
    const w = mount(TaskRow, { props: { task: t } })
    expect(w.text()).toContain('标题')

    await box(w).setValue(true)
    await settle()

    // 写入走 store：组件改 props 会绕开校验与标脏，另一台设备永远收不到这次勾选。
    expect(t.done_at, '组件不许就地改 props.task').toBeNull()
    // 渲染等 state.tasks 里那一格被就地合并成新对象再跟上（R33-9 的行为）。
    const merged = mustFind(state.tasks, t.id, 'tasks')
    expect(merged.done_at).toBeTypeOf('number')
    // 判据用 Vue 自己 patch 出来的那一格（class 与 aria-label）：
    // `element.checked` 在这里没牙 —— VTU 的 `setValue(true)` 会先把 DOM 的 checked 直接置真，
    // 组件就算完全不跟着 store 重渲染，它也已经是 true（变异自证 M7 第一次跑就是这么溜过去的，
    // 见 task-26-report.md 的「诚实记录」）。
    expect(w.find('.task').classes()).toContain('done')
    expect(box(w).attributes('aria-label')).toBe('标记为未完成')
    expect(box(w).element.checked).toBe(true)
  })

  it('已完成的任务标题带 done 类且勾选框 checked=true', () => {
    const t = mk({ done_at: NOW })
    state.tasks = [t]
    const w = mount(TaskRow, { props: { task: t } })
    expect(w.find('.done').exists()).toBe(true)
    expect(box(w).element.checked).toBe(true)
  })

  it('逾期任务显示中文"X 天前"并标红', () => {
    const t = mk({ due_at: Date.UTC(2026, 8, 27, 4) })
    state.tasks = [t]
    const w = mount(TaskRow, { props: { task: t } })
    expect(w.find('.due').classes()).toContain('overdue')
    expect(w.find('.due').text()).toMatch(/3 天前|昨天|前天/)
  })

  it('今日截止只显示"今天"不显示日期', () => {
    const t = mk({ due_at: Date.UTC(2026, 8, 30, 2) })
    state.tasks = [t]
    const w = mount(TaskRow, { props: { task: t } })
    expect(w.find('.due').text()).toBe('今天')
    expect(w.find('.due').classes()).toContain('today')
  })

  it('无截止日就不渲染截止文本这一格', () => {
    const t = mk({ due_at: null })
    state.tasks = [t]
    expect(mount(TaskRow, { props: { task: t } }).find('.due').exists()).toBe(false)
  })

  it('优先级渲染中文 aria-label 的圆点（作用域选择器，R36-3）', () => {
    const t = mk({ priority: 4 })
    state.tasks = [t]
    const w = mount(TaskRow, { props: { task: t } })
    // 正文那句 `find('[aria-label]')` 命中的是排在它前面的勾选框，永远不含「紧急」—— 下面这条就是证据。
    expect(w.find('input[type=checkbox]').attributes('aria-label')).toBe('标记为完成')
    const pri = w.find('.pri')
    expect(pri.exists(), '圆点根本没渲染出来').toBe(true)
    expect(pri.attributes('aria-label')).toBe('优先级：紧急')
    expect(pri.attributes('title')).toBe('紧急')
  })

  it('无优先级不渲染圆点', () => {
    const t = mk({ priority: 0 })
    state.tasks = [t]
    expect(mount(TaskRow, { props: { task: t } }).find('.pri').exists()).toBe(false)
  })

  it('有子任务时显示折叠箭头，默认展开，点击折叠；子任务只由 TaskRow 自己渲染一次（R36-6）', async () => {
    const p = mk()
    const c = mk({ parent_id: p.id, title: '子任务' })
    state.tasks = [p, c]
    // `children` 传的是 `TaskNode`（`buildTree` 给出的形状）而不是裸 `Task`：递归那一格要读 `c.children`。
    const w = mount(TaskRow, { props: { task: p, children: [node(c)] } })
    expect(w.find('.toggle').exists()).toBe(true)
    expect(w.text()).toContain('子任务')
    // 两处都渲染就是同一个子任务出现两次。
    expect(w.findAll('.kids .task')).toHaveLength(1)
    await w.find('.toggle').trigger('click')
    expect(w.text()).not.toContain('子任务')
    expect(w.findAll('.kids .task')).toHaveLength(0)
  })

  it('点击行体 emit open 并带上任务 id', async () => {
    const t = mk()
    state.tasks = [t]
    const w = mount(TaskRow, { props: { task: t } })
    await w.find('.title').trigger('click')
    expect(w.emitted<Task[]>('open')?.[0]?.[0]).toMatchObject({ id: t.id })
  })

  it('标签名跟在任务后面显示', () => {
    const t = mk()
    const g = mkTag('重要')
    state.tasks = [t]
    state.tags = [g]
    state.taskTags = [mkLink(t, g)]
    expect(mount(TaskRow, { props: { task: t } }).find('.tags').text()).toContain('重要')
  })

  it('取消关联的墓碑与已删除的标签都不许显示', () => {
    const t = mk()
    const live = mkTag('重要')
    const detached = mkTag('取消过')
    const deadTag = mkTag('已删除', { deleted_at: NOW })
    state.tasks = [t]
    state.tags = [live, detached, deadTag]
    state.taskTags = [mkLink(t, live), mkLink(t, detached, { deleted_at: NOW }), mkLink(t, deadTag)]
    const tags = mount(TaskRow, { props: { task: t } }).find('.tags')
    expect(tags.exists()).toBe(true)
    expect(tags.text()).toContain('重要')
    expect(tags.text()).not.toContain('取消过')
    expect(tags.text()).not.toContain('已删除')
  })

  it('回收站里的任务（props 给了但 state.tasks 没这一格）照常渲染自己那一行', () => {
    const t = mk({ title: '躺进回收站的', deleted_at: NOW })
    state.tasks = []
    const w = mount(TaskRow, { props: { task: t } })
    expect(w.text()).toContain('躺进回收站的')
  })
})

// P4 · 行上的重复标记（文案唯一来源是 core 的 repeatRuleLabel，三端不写第二种说法）。
describe('TaskRow 的重复标记', () => {
  const badge = (w: VueWrapper) => w.find('[data-test="repeat-badge"]')

  it('每周那一格显示「↻ 每周」，间隔不是 1 也照样写数字', async () => {
    const t = mk({ repeat_rule: 'every:1:w', due_at: NOW })
    state.tasks = [t]
    const w = mount(TaskRow, { props: { task: t } })
    expect(badge(w).text()).toBe('↻ 每周')

    const every3 = mk({ repeat_rule: 'every:3:d' })
    state.tasks = [every3]
    expect(badge(mount(TaskRow, { props: { task: every3 } })).text()).toBe('↻ 每3天')
  })

  it('没有规则不占位；读不懂的老脏值也不占位（界面上不留问号格）', () => {
    const plain = mk()
    state.tasks = [plain]
    expect(badge(mount(TaskRow, { props: { task: plain } })).exists()).toBe(false)

    const dirty = mk({ repeat_rule: 'daily' })
    state.tasks = [dirty]
    expect(badge(mount(TaskRow, { props: { task: dirty } })).exists(), 'repeatRuleLabel 给空串 → v-if 合上').toBe(false)
  })
})
