import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import TaskList from '../src/components/TaskList.vue'
import { addList, addTask, state } from '../src/stores/data.js'
import { loginAndBootstrap } from './helpers/identity.js'

/** 批量选择 / 批量删除（2026-11-08）：选择态只在 TaskList 里，删除仍走 removeTask 的墓碑写路径。 */
beforeEach(async () => { await loginAndBootstrap('u1') })

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((r) => { setTimeout(r, 0) })
  }
}

describe('TaskList 批量删除', () => {
  it('选中两条 → 第一次点删除只是二次确认，第二次才真删', async () => {
    const list = await addList('工作')
    const a = await addTask({ title: '批量删 A', list_id: list.id })
    const b = await addTask({ title: '批量删 B', list_id: list.id })
    const c = await addTask({ title: '留下的 C', list_id: list.id })
    const w = mount(TaskList, { props: { tasks: state.tasks, emptyText: '' } })
    await settle()
    await w.find('[data-action="batch-start"]').trigger('click')
    const picks = w.findAll('input.pick')
    expect(picks.length).toBe(3)
    await picks[0]?.trigger('change')
    await picks[1]?.trigger('change')
    expect(w.find('[data-test="batch-count"]').text()).toContain('2')
    await w.find('[data-action="batch-delete"]').trigger('click')
    expect(w.find('[data-action="batch-delete"]').text()).toContain('确认删除 2 条')
    // 第一次只是确认：一条都还没删
    expect(state.tasks.find((t) => t.id === a.id)?.deleted_at).toBeNull()
    await w.find('[data-action="batch-delete"]').trigger('click')
    await settle()
    expect(state.tasks.find((t) => t.id === a.id)?.deleted_at).not.toBeNull()
    expect(state.tasks.find((t) => t.id === b.id)?.deleted_at).not.toBeNull()
    expect(state.tasks.find((t) => t.id === c.id)?.deleted_at).toBeNull()
  }, 20_000)
})
