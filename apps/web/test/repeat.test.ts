import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dayKeyInTz, repeatOccurrenceId, type AnyRow, type TableName, type Task } from '@tupor/core'
import { addList, addTag, addTask, attachTag, patchTask, reload, removeTask, state, toggleTask } from '../src/stores/data.js'
import { currentAdapter, ensureAdapter } from '../src/lib/db.js'
import { clockNow, loginAndBootstrap, must, mustFind, tickClock } from './helpers/identity.js'

/**
 * P4 · 重复任务的装配层行为（specs/2026-10-03 §4）。
 *
 * 三条贯穿本文件的纪律：
 * ① 发生算法本身在 core 测（`packages/core/test/repeat.test.ts`，每一处守卫都有具名 ✖）；这里只测**接线**：
 *    勾一下到底生成了什么行、锚点有没有被改写、失败有没有吞掉勾选。两处各测一遍迟早测出两种口径。
 * ② 时钟是注入的 2030-01-01（`helpers/identity.ts` 的 EPOCH），所以下面的日期全部按 2030 排；
 *    判据用 `Date.UTC(...)` 人肉算，不拿实现跑出来的数字反过来当期望值。
 * ③ 需要「库里真有那么一行脏数据」的用例走 `seedLegacy`（绕过 `commit` 的校验直接 `put` 再 `reload`），
 *    因为收紧之后的 `validateTask` 已经不可能写出那些形状 —— 它们只可能来自 P1 的存量库。
 */

const DUE = Date.UTC(2030, 0, 1, 9)      // EPOCH 当天 09:00Z
const EPOCH = clockNow()

beforeEach(async () => { await loginAndBootstrap('u1') })

/** 绕过装配层的校验直接改库里那一行（模拟存量库），改完重读进 `state`。 */
async function seedLegacy(id: string, patch: Partial<Task>): Promise<void> {
  const a = await ensureAdapter('u1')
  const row = must(await a.get<Task>('tasks', id), '库里的任务行')
  await a.put('tasks', { ...row, ...patch })
  await reload()
}

describe('勾掉一次 = 排出下一次', () => {
  it('每天：新行的截止日是锚点的次日 09:00，其余内容逐字继承', async () => {
    const list = await addList('清单')
    const parent = await addTask({ title: '喝水', list_id: list.id, note: '一杯', priority: 3, due_at: DUE, repeat_rule: 'every:1:d' })
    expect(parent.repeat_from, '锚点 = 第一次发生的截止日').toBe(DUE)

    tickClock(1000)
    await toggleTask(parent.id)

    expect(mustFind(state.tasks, parent.id, 'tasks').done_at).toBe(clockNow())
    const next = mustFind(state.tasks, repeatOccurrenceId(parent.id, Date.UTC(2030, 0, 2, 9)), 'tasks')
    expect(next.due_at).toBe(Date.UTC(2030, 0, 2, 9))
    expect(next.title).toBe('喝水')
    expect(next.note).toBe('一杯')
    expect(next.priority).toBe(3)
    expect(next.list_id).toBe(list.id)
    expect(next.all_day).toBe(true)
    expect(next.done_at).toBeNull()
    expect(next.parent_id).toBeNull()
    expect(next.repeat_rule).toBe('every:1:d')
    expect(next.repeat_from, '整条链的锚点是常数，不是"这一次"的日期').toBe(DUE)
    expect(state.tasks).toHaveLength(2)
  })

  it('每月：1/31 的那次被钳到 2/28，再勾一次回到 3/31（锚点没被 2/28 带走）', async () => {
    const list = await addList('清单')
    const jan = await addTask({ title: '交报告', list_id: list.id, due_at: Date.UTC(2030, 0, 31, 8), repeat_rule: 'every:1:m' })

    await toggleTask(jan.id)
    const feb = mustFind(state.tasks, repeatOccurrenceId(jan.id, Date.UTC(2030, 1, 28, 8)), 'tasks')
    expect(feb.due_at).toBe(Date.UTC(2030, 1, 28, 8))
    expect(feb.repeat_from, '钳位只改这一次的截止日，不改锚点').toBe(Date.UTC(2030, 0, 31, 8))

    await toggleTask(feb.id)
    const mar = mustFind(state.tasks, repeatOccurrenceId(feb.id, Date.UTC(2030, 2, 31, 8)), 'tasks')
    expect(mar.due_at, '序列回锚点日，而不是漂成"每月 28 日"').toBe(Date.UTC(2030, 2, 31, 8))
  })

  it('按账号时区算下一次：上海 00:30 的那一条，滚出来还是当地的同一墙钟时刻', async () => {
    state.tz = 'Asia/Shanghai'
    const list = await addList('清单')
    // 上海 2030-01-05 00:30 = UTC 2030-01-04 16:30
    const due = Date.UTC(2030, 0, 4, 16, 30)
    const t = await addTask({ title: '打卡', list_id: list.id, due_at: due, all_day: false, repeat_rule: 'every:1:w' })

    await toggleTask(t.id)
    const next = mustFind(state.tasks, repeatOccurrenceId(t.id, Date.UTC(2030, 0, 11, 16, 30)), 'tasks')
    expect(next.due_at).toBe(Date.UTC(2030, 0, 11, 16, 30))
    expect(dayKeyInTz(must(next.due_at, '下一次'), 'Asia/Shanghai')).toBe('2030-01-12')
  })

  it('离线一周再勾：只排下一次，不把欠的七天补成七条', async () => {
    const list = await addList('清单')
    const t = await addTask({ title: '浇水', list_id: list.id, due_at: EPOCH - 7 * 86_400_000, repeat_rule: 'every:1:d' })

    await toggleTask(t.id)
    expect(state.tasks).toHaveLength(2)
    expect(mustFind(state.tasks, repeatOccurrenceId(t.id, EPOCH + 86_400_000), 'tasks').due_at).toBe(EPOCH + 86_400_000)
  })

  it('标签跟着下一次走，子任务不跟（父树里"下一次挂哪"没有答案）', async () => {
    const list = await addList('清单')
    const tag = await addTag('重要')
    const parent = await addTask({ title: '周会纪要', list_id: list.id, due_at: DUE, repeat_rule: 'every:1:w' })
    await attachTag(parent.id, tag.id)
    const kid = await addTask({ title: '会议室', list_id: list.id, parent_id: parent.id })

    await toggleTask(parent.id)
    const next = mustFind(state.tasks, repeatOccurrenceId(parent.id, DUE + 7 * 86_400_000), 'tasks')
    expect(state.taskTags.filter((x) => x.task_id === next.id && x.tag_id === tag.id && x.deleted_at === null)).toHaveLength(1)
    expect(mustFind(state.tasks, kid.id, 'tasks').parent_id, '原来那条子任务仍挂在被勾掉的父任务下').toBe(parent.id)
    expect(next.parent_id).toBeNull()
  })

  it('下一次已经被做完了：父任务反悔再勾，也不把那条已完成的未来退回未完成', async () => {
    const list = await addList('清单')
    const t = await addTask({ title: '倒垃圾', list_id: list.id, due_at: DUE, repeat_rule: 'every:1:d' })
    await toggleTask(t.id)
    const nextId = repeatOccurrenceId(t.id, DUE + 86_400_000)
    tickClock()
    await toggleTask(nextId)
    expect(mustFind(state.tasks, nextId, 'tasks').done_at, '前置：下一次也做完了').toBe(clockNow())

    tickClock()
    await toggleTask(t.id)
    expect(mustFind(state.tasks, t.id, 'tasks').done_at, '父任务反悔').toBeNull()
    tickClock()
    await toggleTask(t.id)

    expect(mustFind(state.tasks, nextId, 'tasks').done_at, '同一格已在库里 → 本次不再生成，也不许把它盖回未完成').toBeTypeOf('number')
    expect(state.tasks.filter((x) => x.due_at === DUE + 86_400_000)).toHaveLength(1)
  })

  it('用户把下一次删进回收站 → 反悔再勾父任务不把它复活', async () => {
    const list = await addList('清单')
    const t = await addTask({ title: '量血压', list_id: list.id, due_at: DUE, repeat_rule: 'every:1:d' })
    await toggleTask(t.id)
    const nextId = repeatOccurrenceId(t.id, DUE + 86_400_000)
    await removeTask(nextId)
    expect(mustFind(state.tasks, nextId, 'tasks').deleted_at).not.toBeNull()

    // 墓碑那一格仍在 `state.tasks` 里，所以「再勾一次」要先把父任务反悔（此时父任务还是已完成态，
    // 再点一次是取消勾选、不会走生成那一跳）—— 少了这一步，这条用例其实什么都没测（变异 W2 实测全绿）。
    tickClock()
    await toggleTask(t.id)
    expect(mustFind(state.tasks, t.id, 'tasks').done_at, '前置：父任务已反悔成未完成').toBeNull()
    tickClock()
    await toggleTask(t.id)

    expect(mustFind(state.tasks, nextId, 'tasks').deleted_at, '那一格是用户自己删的，不许被第二次勾选复活').not.toBeNull()
    expect(state.tasks).toHaveLength(2)
  })

  it('规则读不懂的存量行：勾选照常完成，并把那条死规则顺手修掉（否则那一行永远勾不掉）', async () => {
    const list = await addList('清单')
    const t = await addTask({ title: '老规矩', list_id: list.id, due_at: DUE })
    await seedLegacy(t.id, { repeat_rule: 'daily', repeat_from: DUE })
    expect(mustFind(state.tasks, t.id, 'tasks').repeat_rule, '前置：这一格是收紧校验之前就存进库的脏串').toBe('daily')
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await toggleTask(t.id)

    const after = mustFind(state.tasks, t.id, 'tasks')
    expect(after.done_at, '这一次勾选本身不许失败').toBe(clockNow())
    expect(after.repeat_rule, '读不懂的规则被清掉， ↻ 那一格随之合上').toBeNull()
    expect(after.repeat_from).toBeNull()
    expect(state.tasks).toHaveLength(1)
    expect(log.mock.calls.flat().join(' ')).toContain('读不懂')
    log.mockRestore()
  })

  it('有规则却没截止日的存量行：同样只完成这一次，规则一并修掉', async () => {
    const list = await addList('清单')
    const t = await addTask({ title: '没有日期', list_id: list.id })
    await seedLegacy(t.id, { repeat_rule: 'every:1:d' })
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await toggleTask(t.id)

    expect(mustFind(state.tasks, t.id, 'tasks').done_at).toBe(clockNow())
    expect(mustFind(state.tasks, t.id, 'tasks').repeat_rule).toBeNull()
    expect(state.tasks).toHaveLength(1)
    log.mockRestore()
  })

  it('脏规则那一行也反悔得回来（取消勾选走的是同一次修复）', async () => {
    const list = await addList('清单')
    const t = await addTask({ title: '反悔', list_id: list.id, due_at: DUE })
    await seedLegacy(t.id, { repeat_rule: 'every:1:x' })
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await toggleTask(t.id)
    expect(mustFind(state.tasks, t.id, 'tasks').done_at).not.toBeNull()
    tickClock()
    await toggleTask(t.id)

    const back = mustFind(state.tasks, t.id, 'tasks')
    expect(back.done_at, '勾回来就是未完成').toBeNull()
    expect(back.repeat_rule).toBeNull()
    expect(state.tasks).toHaveLength(1)
    log.mockRestore()
  })

  it('下一次那条写不进去时，勾选仍然算数（失败落日志，不把勾选框做坏）', async () => {
    const list = await addList('清单')
    const t = await addTask({ title: '写日志', list_id: list.id, due_at: DUE, repeat_rule: 'every:1:d' })
    const nextId = repeatOccurrenceId(t.id, DUE + 86_400_000)
    const a = must(currentAdapter(), '已登录就握着适配器')
    const real = a.put.bind(a)
    const spyPut = vi.spyOn(a, 'put').mockImplementation((table: TableName, row: AnyRow): Promise<void> =>
      (table === 'tasks' && 'id' in row && row.id === nextId ? Promise.reject(new Error('本机库写不进去')) : real(table, row)))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(toggleTask(t.id)).resolves.toBeUndefined()

    expect(mustFind(state.tasks, t.id, 'tasks').done_at, '父任务那一次必须已经落库').toBe(clockNow())
    expect(state.tasks.find((x) => x.id === nextId), '失败的那一次不留半行').toBeUndefined()
    expect(log.mock.calls.flat().join(' ')).toContain('下一次没能排出来')
    spyPut.mockRestore()
    log.mockRestore()
  })
})

describe('写入口的重复判据（与服务器同一份 core 规则）', () => {
  it('规则但没有截止日：大声失败，库里一行都不留', async () => {
    const list = await addList('清单')
    await expect(addTask({ title: '没有日期', list_id: list.id, repeat_rule: 'every:1:d' })).rejects.toThrow(/重复任务必须有截止日/)
    expect(state.tasks).toHaveLength(0)
  })
  it('子任务带规则：判红（下一次该挂在哪棵父树下没有答案）', async () => {
    const list = await addList('清单')
    const parent = await addTask({ title: '父', list_id: list.id })
    await expect(addTask({ title: '子', list_id: list.id, parent_id: parent.id, due_at: DUE, repeat_rule: 'every:1:d' }))
      .rejects.toThrow(/子任务不设重复规则/)
    expect(state.tasks).toHaveLength(1)
  })
  it('非规范形的规则：判红（every:01:d 与 every:1:d 不许同时出现在一张表里）', async () => {
    const list = await addList('清单')
    await expect(addTask({ title: '怪写法', list_id: list.id, due_at: DUE, repeat_rule: 'every:01:d' })).rejects.toThrow(/重复规则只能是/)
  })
  it('只清截止日不清规则：core 拦得住，界面（TaskEditor）不许走到这条路上来', async () => {
    const list = await addList('清单')
    const t = await addTask({ title: '有日期', list_id: list.id, due_at: DUE, repeat_rule: 'every:1:d' })
    await expect(patchTask(t.id, { due_at: null, all_day: true })).rejects.toThrow(/重复任务必须有截止日/)
    expect(mustFind(state.tasks, t.id, 'tasks').due_at, '失败的那次一个字节都不写').toBe(DUE)
  })
})
