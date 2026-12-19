import { beforeEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { uuidv7, type Task } from '@tupor/core'
import TaskRow from '../src/components/TaskRow.vue'
import { state } from '../src/stores/data.js'
import { highlightTask, highlightedTaskId } from '../src/stores/ui.js'
import { loginAndBootstrap } from './helpers/identity.js'

/**
 * Task 26c：`tupor://task/<id>` 路由后果的"把它标出来"那一半（§3 格 9：走到那一屏**并**标出那一行）。
 * 标记者挂在 `TaskRow` 上而不是各视图里：今日/收集箱/清单/搜索用的是同一颗行组件，
 * 逐视图各画一份高亮就是第四份真相（与 `ui.ts` 的 `editingId` 同一个理由）。
 */

const NOW = Date.UTC(2026, 9, 5, 4)

const mk = (over: Partial<Task> = {}): Task => ({
  id: uuidv7(), user_id: 'u1', rev: 0, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  list_id: uuidv7(), parent_id: null, title: '标题', note: '', due_at: null, all_day: true,
  priority: 0, done_at: null, sort_order: 1, repeat_rule: null, repeat_from: null, ...over,
})

beforeEach(async () => {
  await loginAndBootstrap('u1')
  state.tasks = []
  highlightTask(null)
})

describe('小组件点开的那一行被标出来（highlightedTaskId 命中才有标记）', () => {
  it('命中的行有 data-test=task-mark 与 marked 类，别的行没有；取消标记后归位（阳性与反向同一格里成对）', async () => {
    const marked = mk({ title: '小组件点开的那条' })
    const plain = mk({ title: '隔壁行' })
    state.tasks = [marked, plain]
    highlightTask(marked.id)

    const w1 = mount(TaskRow, { props: { task: { ...marked, children: [] } } })
    const hit = w1.find('[data-test="task-mark"]')
    expect(hit.exists(), '被标的行上没有那枚标记 —— 到了那一屏用户还是找不到是哪一条').toBe(true)
    expect(hit.attributes('class')).toContain('marked')
    expect(hit.text()).toContain('小组件点开的那条')

    const w2 = mount(TaskRow, { props: { task: { ...plain, children: [] } } })
    expect(w2.find('[data-test="task-mark"]').exists(), '没被标的行也带上了标记（等于全都标 = 全都没标）').toBe(false)

    highlightTask(null)
    await nextTick()
    expect(highlightedTaskId.value).toBeNull()
    expect(w1.find('[data-test="task-mark"]').exists()).toBe(false)
    w1.unmount()
    w2.unmount()
  })

  it('同一屏里 id 换了人，高亮跟着换（标记钉的是 id 不是"上一行的位置"）', async () => {
    const a = mk({ title: 'A 行' })
    const b = mk({ title: 'B 行' })
    state.tasks = [a, b]
    highlightTask(a.id)
    const wa = mount(TaskRow, { props: { task: { ...a, children: [] } } })
    const wb = mount(TaskRow, { props: { task: { ...b, children: [] } } })
    expect(wa.find('[data-test="task-mark"]').exists()).toBe(true)
    expect(wb.find('[data-test="task-mark"]').exists()).toBe(false)
    highlightTask(b.id)
    await nextTick()
    expect(wa.find('[data-test="task-mark"]').exists()).toBe(false)
    expect(wb.find('[data-test="task-mark"]').exists()).toBe(true)
    highlightTask(null)
    wa.unmount()
    wb.unmount()
  })
})
