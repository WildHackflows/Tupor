import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import { uuidv7, type Task } from '@tupor/core'
import QuickAdd from '../src/components/QuickAdd.vue'
import { addTag, state, toggleTask } from '../src/stores/data.js'
import { loginAndBootstrap, must } from './helpers/identity.js'

/**
 * Task 26 · QuickAdd（R36 的落点）。
 *
 * 三条贯穿本文件的纪律：
 * ① `fake-indexeddb/auto` 不在这里 import —— `test/setup.ts` 已经在 `setupFiles` 里做过（R36-2）；
 * ② 相对 import 一律带 `.js`（NodeNext + vue-tsc 下不带就是 TS2835，R36-2）；
 * ③ 夹具的 list id 用 `uuidv7()`（派发说明第 9 条 + 正文那句夹具注释）：core 的 `validateTask` 只认
 *    36 位 UUID，`'l1'` 那种短串会在校验那一格被「必须归属某个清单」拒掉。
 *
 * 另加一条正文没有的：写入是 `校验 → 落库 → 就地合并` 的异步链，IDB 的完成要过宏任务，
 * 一次 `nextTick` 不够 —— 所以每条判据之前先 `settle()`（与 shell.test.ts 同一口径）。
 */

// core 的 validateTask 要求 list_id 是 UUID，测试夹具必须用真 UUID，不能用 'l1' 这种短串
const LIST = uuidv7()

beforeEach(async () => {
  await loginAndBootstrap('u1')
  state.lists = []
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** 主输入口：只交回 `DOMWrapper<HTMLInputElement>`，`element.value` 才是可读的那一格。 */
const input = (w: VueWrapper): DOMWrapper<HTMLInputElement> => w.find<HTMLInputElement>('input')

/** 新建出来的那一行：没有就是没写进去，带着位置大声失败（不留 `!` 断言，R33-7）。 */
const taskAt = (at: number): Task => must(state.tasks[at], `state.tasks[${at}]`)

describe('QuickAdd', () => {
  it('回车写入任务并清空输入框', async () => {
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await input(w).setValue('买牛奶')
    await input(w).trigger('keydown.enter')
    await settle()
    expect(state.tasks.map((t) => t.title)).toEqual(['买牛奶'])
    expect(taskAt(0).list_id).toBe(LIST)
    expect(input(w).element.value).toBe('')
  })

  it('显式日期/时间/优先级控件覆盖语法糖，落到那一天 14:30 且优先级 4', async () => {
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await input(w).setValue('控件任务')
    await w.find('[data-test="quick-details-toggle"]').trigger('click')
    await w.find('[data-test="quick-date"]').setValue('2030-01-02')
    await w.find('[data-test="quick-time"]').setValue('14:30')
    await w.find('[data-test="quick-priority"]').setValue('4')
    await input(w).trigger('keydown.enter')
    await settle()
    const task = taskAt(0)
    expect(task.title).toBe('控件任务')
    expect(task.due_at).toBe(Date.UTC(2030, 0, 2, 14, 30))
    expect(task.all_day).toBe(false)
    expect(task.priority).toBe(4)
  })

  it('空白输入不产生任务，也不报错', async () => {
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await input(w).setValue('   ')
    await input(w).trigger('keydown.enter')
    await settle()
    expect(state.tasks).toHaveLength(0)
    expect(w.text()).toBe('')
  })

  it('中文输入法确认候选词的那一下不提交，输入内容原样留着（R36-4）', async () => {
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await input(w).setValue('买牛奶')
    // 回车选候选词：`isComposing` 在 KeyboardEvent.prototype 上是只读 getter，
    // 但 init 字典认它 —— VTU 把 options 交给构造函数，jsdom 建得出真事件（实测 key 为 'enter'、isComposing 为 true）。
    await input(w).trigger('keydown.enter', { isComposing: true })
    await settle()
    expect(state.tasks, '输入法回车顺手建任务，就是把半截拼音当标题存进库').toHaveLength(0)
    expect(input(w).element.value).toBe('买牛奶')

    // 紧接着的普通回车（`isComposing` 缺省 false）照常提交。
    await input(w).trigger('keydown.enter')
    await settle()
    expect(state.tasks.map((t) => t.title)).toEqual(['买牛奶'])
    expect(input(w).element.value).toBe('')
  })

  it('传 parentId 时建立子任务', async () => {
    const parent = uuidv7()
    const w = mount(QuickAdd, { props: { listId: LIST, parentId: parent } })
    await input(w).setValue('子的一步')
    await input(w).trigger('keydown.enter')
    await settle()
    expect(taskAt(0).parent_id).toBe(parent)
  })

  it('输入过长时截断到 500 而不是抛错', async () => {
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await input(w).setValue('哈'.repeat(600))
    await input(w).trigger('keydown.enter')
    await settle()
    expect(taskAt(0).title).toHaveLength(500)
  })

  it('失败时把中文错误显示在行内而不是 console', async () => {
    const w = mount(QuickAdd, { props: { listId: '' } })
    await input(w).setValue('没清单')
    await input(w).trigger('keydown.enter')
    await settle()
    expect(w.find('[role=alert]').attributes('role')).toBe('alert')
    expect(w.find('[role=alert]').text()).toContain('必须归属某个清单')
    expect(state.tasks).toHaveLength(0)
    // 失败不清空：把用户刚打的那一句还给他。
    expect(input(w).element.value).toBe('没清单')
  })

  it('传 dueAt 时新建任务自动带截止日（今日视图靠这个）', async () => {
    const due = Date.UTC(2026, 8, 30, 23)
    const w = mount(QuickAdd, { props: { listId: LIST, dueAt: due, allDay: false } })
    await input(w).setValue('今天要做的')
    await input(w).trigger('keydown.enter')
    await settle()
    expect(taskAt(0).due_at).toBe(due)
    expect(taskAt(0).all_day).toBe(false)
  })

  it('不传 dueAt 时截止日为 null', async () => {
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await input(w).setValue('无截止')
    await input(w).trigger('keydown.enter')
    await settle()
    expect(taskAt(0).due_at).toBeNull()
  })

  it('成功新建后 emit(added) 带的就是落库的那一行', async () => {
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await input(w).setValue('emit 的形状')
    await input(w).trigger('keydown.enter')
    await settle()
    const added = w.emitted<Task[]>('added')?.[0]?.[0]
    expect(added?.id).toBe(taskAt(0).id)
    expect(added?.title).toBe('emit 的形状')
  })
})

// P4 · 语法糖接到主输入口（解析器本身在 `quickadd.test.ts`，这里只验"点回车之后库里长什么样"）。
describe('QuickAdd 的语法糖', () => {
  const hint = (w: VueWrapper): string => {
    const h = w.find('[data-test="quick-hint"]')
    return h.exists() ? h.text() : ''
  }
  const alert = (w: VueWrapper): string => {
    const a = w.find('[role=alert]')
    expect(a.exists(), '界面上没有 role=alert 的错误条').toBe(true)
    return a.text()
  }

  it('「每天喝水」建的是循环任务：规则 + 今天的截止日，标题只剩「喝水」', async () => {
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await input(w).setValue('每天喝水')
    expect(hint(w), '回车之前就要看得见"这句话被理解成了什么"').toContain('每天')

    await input(w).trigger('keydown.enter')
    await settle()

    const t = taskAt(0)
    expect(t.title).toBe('喝水')
    expect(t.repeat_rule).toBe('every:1:d')
    expect(t.repeat_from, '锚点 = 第一次发生').toBe(t.due_at)
    expect(t.due_at).toBe(Date.UTC(2030, 0, 1))
    expect(t.all_day).toBe(true)
    expect(input(w).element.value).toBe('')
  })

  it('勾上这一次之后，列表里躺着的就是一条新的明天（主输入口 + 装配层接缝）', async () => {
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await input(w).setValue('每天喝水')
    await input(w).trigger('keydown.enter')
    await settle()
    const first = taskAt(0)

    await toggleTask(first.id)
    await settle()
    expect(state.tasks).toHaveLength(2)
    expect(state.tasks.some((t) => t.id !== first.id && t.due_at === Date.UTC(2030, 0, 2))).toBe(true)
  })

  it('#标签：同名标签复用现有的，不同名才新建（标签表没有唯一约束，服务器也不合并）', async () => {
    const existing = await addTag('家')
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await input(w).setValue('#家 买东西')
    await input(w).trigger('keydown.enter')
    await settle()

    expect(state.tags.filter((t) => t.name === '家')).toHaveLength(1)
    expect(state.taskTags.some((x) => x.task_id === taskAt(0).id && x.tag_id === existing.id)).toBe(true)

    await input(w).setValue('#工作 交周报')
    await input(w).trigger('keydown.enter')
    await settle()
    expect(state.tags.map((t) => t.name).sort()).toEqual(['家', '工作'])
    expect(state.taskTags).toHaveLength(2)
  })

  it('只写了语法糖没写标题：大声说一句，而不是敲回车没反应', async () => {
    const w = mount(QuickAdd, { props: { listId: LIST } })
    await input(w).setValue('今天 #家')
    await input(w).trigger('keydown.enter')
    await settle()

    expect(state.tasks).toHaveLength(0)
    expect(alert(w)).toContain('标题不能为空')
    expect(input(w).element.value, '失败不清空输入').toBe('今天 #家')
  })

  it('「今天要做的」整句都是标题，日期 prop 仍然说了算（词内不认指令）', async () => {
    const due = Date.UTC(2026, 8, 30, 23)
    const w = mount(QuickAdd, { props: { listId: LIST, dueAt: due, allDay: false } })
    await input(w).setValue('今天要做的')
    await input(w).trigger('keydown.enter')
    await settle()

    expect(taskAt(0).title).toBe('今天要做的')
    expect(taskAt(0).due_at).toBe(due)
    expect(taskAt(0).repeat_rule).toBeNull()
    expect(hint(w), '输入清空后不该留下上一条的理解').toBe('')
  })
})
