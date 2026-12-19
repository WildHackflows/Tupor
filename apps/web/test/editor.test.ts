import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import { uuidv7, type List, type Tag, type Task } from '@tupor/core'
import ListSelect from '../src/components/ListSelect.vue'
import TagPicker from '../src/components/TagPicker.vue'
import TaskEditor from '../src/components/TaskEditor.vue'
import { addTask, patchTask, state, type NewTaskInput } from '../src/stores/data.js'
import { dropLocalDb } from '../src/lib/db.js'
import { session } from '../src/stores/session.js'
import { utcToWall, wallToUtc } from '../src/lib/due.js'
import { clockNow, loginAndBootstrap, must, mustFind } from './helpers/identity.js'

/**
 * Task 27 · TaskEditor / TagPicker / ListSelect / lib/due（R37 的落点）。
 *
 * 四条贯穿本文件的纪律：
 * ① 顶部不 import `fake-indexeddb/auto`（`test/setup.ts` 已做，R37-10）；相对 import 一律带 `.js`
 *    （NodeNext + vue-tsc 下少后缀就是 TS2835）。
 * ② 夹具的 list/tag/task id 一律 `uuidv7()`（R37-7）：`validateTaskTag` 要求 `tag_id` 过 `UUID_RE`
 *    （`packages/core/src/validation.ts:125-126` 报「tag_id 非法」），正文那个 `'g1'` 必红。
 * ③ 需要「这一行真在库里」的用例走 `seed()`（`addTask`）而不是往 `state.tasks` 塞对象：
 *    `removeTask` 的墓碑戳由存储实现盖，写完再从库里读回来（`refreshInto`）—— 库里没那一格就什么都读不到，
 *    那条断言就变成恒真。
 * ④ 写入是 `校验 → 落库 → 就地合并` 的异步链，IDB 完成要过宏任务：每条判据之前先 `settle()`。
 */

const LST = uuidv7()
const LST2 = uuidv7()
const ARCH = uuidv7()
const GONE = uuidv7()

const mkList = (over: Partial<List> & { id: string; name: string }): List => ({
  user_id: 'u1', rev: 0, client_updated_at: clockNow(), updated_at: clockNow(), deleted_at: null,
  color: '#2563eb', icon: 'list', sort_order: 1, archived_at: null, ...over,
})

const mkTag = (over: Partial<Tag> & { id: string; name: string }): Tag => ({
  user_id: 'u1', rev: 0, client_updated_at: clockNow(), updated_at: clockNow(), deleted_at: null,
  color: '#b42318', ...over,
})

beforeEach(async () => {
  await loginAndBootstrap('u1')
  state.tasks = []
  state.taskTags = []
  state.tags = []
  state.lists = [
    mkList({ id: LST, name: '工作', sort_order: 1 }),
    mkList({ id: LST2, name: '生活', sort_order: 2 }),
    mkList({ id: ARCH, name: '归档清单', sort_order: 3, archived_at: clockNow() }),
    mkList({ id: GONE, name: '已删清单', sort_order: 4, deleted_at: clockNow() }),
  ]
  state.tz = 'Asia/Shanghai'
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** 真写一行进本地库（见顶部纪律③）。 */
const seed = async (over: Partial<NewTaskInput> = {}): Promise<Task> => addTask({ title: '原始', list_id: LST, ...over })

const edit = (task: Task | null): VueWrapper => mount(TaskEditor, { props: { task } })

/**
 * 真挂进 document 的那一份：VTU 默认挂在脱离文档树的容器里，冒泡事件到不了 `document`
 * —— 焦点在抽屉里按 Esc 走的就是冒泡这条路，必须 attachTo 才测得到（用例末尾自己 unmount）。
 */
const editInBody = (task: Task): VueWrapper => mount(TaskEditor, { props: { task }, attachTo: document.body })

const field = (w: VueWrapper, name: string): DOMWrapper<HTMLInputElement | HTMLTextAreaElement> =>
  w.find<HTMLInputElement | HTMLTextAreaElement>(`[data-field="${name}"]`)

/** 错误条：取不到就大声失败，不留 `!`（R33-7 的测试侧版本）。 */
const alertText = (w: VueWrapper): string => {
  const a = w.find('[role="alert"]')
  expect(a.exists(), '界面上没有任何 role=alert 的错误条').toBe(true)
  return a.text()
}

/** 勾选框按标签 id 取（uuid 里可能有以数字开头的段，属性选择器的值必须加引号）。 */
const checkBox = (w: VueWrapper, tagId: string): DOMWrapper<HTMLInputElement> =>
  w.find<HTMLInputElement>(`[data-tag="${tagId}"]`)

describe('TaskEditor', () => {
  it('task 为 null 时不渲染任何东西（不占位）', () => {
    const w = edit(null)
    expect(w.find('[role="dialog"]').exists()).toBe(false)
    expect(w.text()).toBe('')
    // v-if 的假分支在 DOM 里只剩一个注释占位节点（Vue 把条件名写在里面）：断"没有任何可见内容"，
    // 不是断空字符串 —— 正文那句 `html()).toBe('')` 量的其实一直是这个注释节点。
    expect(w.html()).toBe('<!--v-if-->')
  })

  it('改标题保存后写回本地库并关闭抽屉', async () => {
    const t = await seed()
    const w = edit(t)
    await field(w, 'title').setValue('改过的标题')
    await w.find('form').trigger('submit')
    await settle()
    expect(mustFind(state.tasks, t.id, 'tasks').title).toBe('改过的标题')
    expect(w.emitted('close')).toHaveLength(1)
  })

  it('就地合并把 props.task 换成新对象之后，正在输入的半截标题原样留着（R37-4）', async () => {
    const t = await seed({ title: '原始' })
    const w = edit(t)
    await field(w, 'title').setValue('改到一半没提交')
    // 装配层是就地合并（R33-9）：patchTask 之后 state.tasks 那一格是**新对象**，父层把新对象当 prop 传下来。
    await patchTask(t.id, { priority: 3 })
    await settle()
    const merged = mustFind(state.tasks, t.id, 'tasks')
    expect(merged).not.toBe(t)
    expect(merged.priority).toBe(3)
    await w.setProps({ task: merged })
    expect(field(w, 'title').element.value, 'watch 的源用对象引用就会把正在输入的半截标题冲掉').toBe('改到一半没提交')
    // 同一任务的内容更新不回灌表单，这是 R37-4 的另一面：库里已是 3，抽屉里仍是用户进来那一刻的 0。
    // 用户改判优先级就走那条 select 自己的即时保存；编辑器开着时不被外部写入静默改写字段。
    expect(field(w, 'priority').element.value).toBe('0')
  })

  it('换到另一个任务（身份变了）时表单重新灌成新任务的内容', async () => {
    const a = await seed({ title: '第一条' })
    const b = await seed({ title: '第二条', note: '备注在第二条' })
    const w = edit(a)
    await w.setProps({ task: b })
    expect(field(w, 'title').element.value).toBe('第二条')
    expect(field(w, 'note').element.value).toBe('备注在第二条')
  })

  it('切清单后任务的 list_id 改变', async () => {
    const t = await seed()
    const w = edit(t)
    await field(w, 'list_id').setValue(LST2)
    await settle()
    expect(mustFind(state.tasks, t.id, 'tasks').list_id).toBe(LST2)
  })

  it('选优先级写入 1..4，选「无」写 0', async () => {
    const t = await seed()
    const w = edit(t)
    await field(w, 'priority').setValue('3')
    await settle()
    expect(mustFind(state.tasks, t.id, 'tasks').priority).toBe(3)
    await field(w, 'priority').setValue('0')
    await settle()
    expect(mustFind(state.tasks, t.id, 'tasks').priority).toBe(0)
  })

  it('设截止日：本地墙钟时间按 state.tz 换算成 UTC 毫秒', async () => {
    const t = await seed()
    const w = edit(t)
    await field(w, 'due').setValue('2026-09-30T09:00')
    await field(w, 'due').trigger('change')
    await settle()
    expect(mustFind(state.tasks, t.id, 'tasks').due_at).toBe(Date.UTC(2026, 8, 30, 1))   // 上海 09:00 = UTC 01:00
    // datetime-local 交的是带时刻的墙钟 → 一起落成非全天，否则列表那行永远显示「今天」而不是「今天 09:00」。
    expect(mustFind(state.tasks, t.id, 'tasks').all_day).toBe(false)
  })

  it('清空截止日写回 null', async () => {
    const t = await seed({ due_at: Date.UTC(2026, 8, 30) })
    const w = edit(t)
    expect(field(w, 'due').element.value).toBe('2026-09-30T08:00')   // 库里那一格按上海墙钟读回来
    await field(w, 'due').setValue('')
    await field(w, 'due').trigger('change')
    await settle()
    expect(mustFind(state.tasks, t.id, 'tasks').due_at).toBeNull()
  })

  it('勾标签产生 task_tags 行，取消勾写墓碑', async () => {
    const t = await seed()
    const g = mkTag({ id: uuidv7(), name: '重要' })
    state.tags = [g]
    const w = edit(t)
    await checkBox(w, g.id).setValue(true)
    await settle()
    expect(state.taskTags.filter((x) => x.deleted_at === null)).toHaveLength(1)
    await checkBox(w, g.id).setValue(false)
    await settle()
    expect(state.taskTags.filter((x) => x.deleted_at === null)).toHaveLength(0)
    // 墓碑留在库里：取消关联也得能同步到别的设备。
    expect(state.taskTags).toHaveLength(1)
  })

  it('已删除的标签不出现在选择器里，归档/已删清单不出现在候选里', async () => {
    const t = await seed()
    const live = mkTag({ id: uuidv7(), name: '还在' })
    const dead = mkTag({ id: uuidv7(), name: '已删', deleted_at: clockNow() })
    state.tags = [live, dead]
    const w = edit(t)
    expect(checkBox(w, live.id).exists()).toBe(true)
    expect(checkBox(w, dead.id).exists(), '勾一个墓碑标签就是往库里写一条孤儿关联').toBe(false)
    const candidates = w.findAll('option[data-list]').map((o) => o.attributes('data-list'))
    expect(candidates).toEqual([LST, LST2])
    expect(w.findAll('[data-list-fallback]')).toHaveLength(0)
  })

  it('任务在归档清单里时：候选里没有它，但抽屉仍然显示得出来（不静默换清单）', async () => {
    const t = await seed({ list_id: ARCH })
    const w = edit(t)
    expect(field(w, 'list_id').element.value, 'select 显示成空 = 用户看不出任务在哪一屏').toBe(ARCH)
    expect(w.findAll('option[data-list]').map((o) => o.attributes('data-list'))).not.toContain(ARCH)
    const fallback = w.find('[data-list-fallback]')
    expect(fallback.exists()).toBe(true)
    expect(fallback.text()).toContain('已归档')
    expect(fallback.attributes('disabled')).toBeDefined()
  })

  it('还没有标签时显示中文空态', async () => {
    const w = edit(await seed())
    expect(w.find('.picker').text()).toContain('还没有标签')
  })

  it('新建子任务后原任务有 children，输入框清空', async () => {
    const t = await seed()
    const w = edit(t)
    const sub = field(w, 'subtask')
    await sub.setValue('第一步')
    await sub.trigger('keydown.enter')
    await settle()
    expect(must(state.tasks.find((x) => x.parent_id === t.id), '子任务').title).toBe('第一步')
    expect(field(w, 'subtask').element.value).toBe('')
    expect(w.text()).toContain('第一步')
  })

  it('中文输入法确认候选词的那一下不提交子任务（R37-6）', async () => {
    const t = await seed()
    const w = edit(t)
    const sub = field(w, 'subtask')
    await sub.setValue('买牛奶')
    // `isComposing` 在 KeyboardEvent.prototype 上是只读 getter，但 init 字典认它（R36-4 同款写法）。
    await sub.trigger('keydown.enter', { isComposing: true })
    await settle()
    expect(state.tasks.filter((x) => x.parent_id === t.id), '输入法回车顺手建子任务，就是把半截拼音当标题存进库').toHaveLength(0)
    expect(field(w, 'subtask').element.value).toBe('买牛奶')
    // 候选词确认之后的普通回车照常提交。
    await sub.trigger('keydown.enter')
    await settle()
    expect(state.tasks.filter((x) => x.parent_id === t.id)).toHaveLength(1)
  })

  it('点删除：任务变墓碑并 emit close', async () => {
    const t = await seed()
    const w = edit(t)
    await w.find('[data-action="delete"]').trigger('click')
    await settle()
    expect(mustFind(state.tasks, t.id, 'tasks').deleted_at, '删除必须走 removeTask 的墓碑，不是本地自己猜的戳').not.toBeNull()
    expect(w.emitted('close')).toHaveLength(1)
  })

  it('改备注实时保存，不需要提交', async () => {
    const t = await seed()
    const w = edit(t)
    await field(w, 'note').setValue('很长的备注')
    await field(w, 'note').trigger('blur')
    await settle()
    expect(mustFind(state.tasks, t.id, 'tasks').note).toBe('很长的备注')
    expect(w.emitted('close')).toBeUndefined()
  })

  it('空标题提交时显示中文错误且不关闭', async () => {
    const t = await seed()
    const w = edit(t)
    await field(w, 'title').setValue('   ')
    await w.find('form').trigger('submit')
    await settle()
    expect(alertText(w)).toContain('标题不能为空')
    expect(w.emitted('close')).toBeUndefined()
    expect(mustFind(state.tasks, t.id, 'tasks').title).toBe('原始')
  })

  it('那一行已被别的设备删掉时保存：显示中文错误且不关闭（R37-5）', async () => {
    const t = await seed()
    const w = edit(t)
    await field(w, 'note').setValue('备注')
    // 别的设备删掉了这一行、一轮同步重读之后本地 state 里就没这一格 → patchTask 抛「任务不存在」。
    state.tasks = state.tasks.filter((x) => x.id !== t.id)
    await field(w, 'note').trigger('blur')
    await settle()
    expect(alertText(w)).toContain('任务不存在')
    expect(w.emitted('close')).toBeUndefined()

    // 提交那条路径同样兜住：不许变成"点了保存什么也没发生"+ 一句没人接的 rejection。
    await field(w, 'title').setValue('改过的标题')
    await w.find('form').trigger('submit')
    await settle()
    expect(alertText(w)).toContain('任务不存在')
    expect(w.emitted('close')).toBeUndefined()
  })

  it('删除失败时显示中文错误并且不 emit close（R37-5）', async () => {
    const t = await seed()
    const w = edit(t)
    // 另一个标签页登出：库被清掉（手里没有连接了）而身份也没了 —— 装配层每次写入都先过
    // `requireUserId()`，抛的就是那句中文。只清身份不清连接不算：`db()` 复用手里那条连接，写得进去。
    await dropLocalDb('u1')
    session.user = null
    await w.find('[data-action="delete"]').trigger('click')
    await settle()
    expect(alertText(w)).toContain('本地数据库尚未就绪')
    expect(w.emitted('close'), '没删成就不该关抽屉，用户得看见为什么').toBeUndefined()
    expect(mustFind(state.tasks, t.id, 'tasks').deleted_at).toBeNull()
  })

  it('子任务写入失败时显示中文错误，且不吞掉刚打的那一句（R37-5）', async () => {
    const t = await seed()
    const w = edit(t)
    // 父任务那一格的 list_id 被别的设备写坏了（不是 UUID）：addTask 的校验必然拒绝。
    await w.setProps({ task: { ...mustFind(state.tasks, t.id, 'tasks'), list_id: '坏掉的清单' } })
    const sub = field(w, 'subtask')
    await sub.setValue('第一步')
    await sub.trigger('keydown.enter')
    await settle()
    expect(alertText(w)).toContain('必须归属某个清单')
    expect(state.tasks.filter((x) => x.parent_id === t.id)).toHaveLength(0)
    expect(field(w, 'subtask').element.value, '失败要把用户刚打的那一句还给他').toBe('第一步')
  })

  it('标签勾选失败时把中文错误交给抽屉显示，而不是 console 里一句没人接的 rejection（R37-5）', async () => {
    const t = await seed()
    const g = mkTag({ id: uuidv7(), name: '重要' })
    state.tags = [g]
    const w = edit({ ...t, id: '坏掉的 id' })
    await checkBox(w, g.id).setValue(true)
    await settle()
    expect(alertText(w)).toContain('task_id 非法')
    expect(state.taskTags).toHaveLength(0)
    expect(w.emitted('close')).toBeUndefined()
  })

  it('抽屉是可发现的对话框：role=dialog + aria-modal + aria-label（R37-8）', async () => {
    const dlg = edit(await seed()).find('[role="dialog"]')
    expect(dlg.exists()).toBe(true)
    expect(dlg.attributes('aria-modal')).toBe('true')
    expect(dlg.attributes('aria-label')).toBe('编辑任务')
  })

  it('Esc（真事件走 document）关闭抽屉（R37-8）', async () => {
    const w = edit(await seed())
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(w.emitted('close')).toHaveLength(1)
    w.unmount()
  })

  it('焦点在抽屉里按 Esc 也关得掉（事件从抽屉冒到 document）', async () => {
    const w = editInBody(await seed())
    must(w.find('[role="dialog"]').element, 'dialog').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(w.emitted('close')).toHaveLength(1)
    w.unmount()
  })

  it('Esc 监听挂上 document，卸载时摘掉的就是挂上去的那一个（R37-8 的「别漏摘」）', async () => {
    const t = await seed()
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    try {
      const w = edit(t)
      const added = add.mock.calls.filter((c) => c[0] === 'keydown')
      expect(added, '挂载时没往 document 挂 keydown = 焦点在抽屉外按 Esc 关不掉').toHaveLength(1)
      const handler = must(added[0]?.[1], 'keydown 处理器')
      // 挂上去的那只收得到真事件（spyOn 默认仍然调用原实现，这条路没有被架空）。
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      expect(w.emitted('close')).toHaveLength(1)
      w.unmount()
      expect(remove.mock.calls.filter((c) => c[0] === 'keydown' && c[1] === handler), '卸载时漏摘：document 上留了一只指向已消失抽屉的幽灵手').toHaveLength(1)
    } finally {
      add.mockRestore()
      remove.mockRestore()
    }
  })

  it('task 为 null 时按 Esc 不许乱 emit close', () => {
    const empty = edit(null)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(empty.emitted('close'), '没有任务时按 Esc 不该关一个不存在的东西').toBeUndefined()
    empty.unmount()
  })
})

describe('ListSelect', () => {
  it('候选只有活清单，change 交回 update:modelValue', async () => {
    const w = mount(ListSelect, { props: { modelValue: LST } })
    expect(w.findAll('option')).toHaveLength(2)
    expect(w.text()).toContain('工作')
    expect(w.text()).toContain('生活')
    expect(w.text()).not.toContain('归档清单')
    expect(w.text()).not.toContain('已删清单')
    await w.find('select').setValue(LST2)
    expect(w.emitted<string[]>('update:modelValue')?.[0]?.[0]).toBe(LST2)
  })
})

describe('TagPicker', () => {
  it('勾选与取消分别走 attachTag/detachTag，失败交回 error 事件（R37-5）', async () => {
    const t = await seed()
    const g = mkTag({ id: uuidv7(), name: '重要' })
    state.tags = [g]
    const w = mount(TagPicker, { props: { taskId: t.id } })
    await checkBox(w, g.id).setValue(true)
    await settle()
    expect(state.taskTags.filter((x) => x.deleted_at === null)).toHaveLength(1)
    await checkBox(w, g.id).setValue(false)
    await settle()
    expect(state.taskTags.filter((x) => x.deleted_at === null)).toHaveLength(0)
    expect(w.emitted('error')).toBeUndefined()

    const bad = mount(TagPicker, { props: { taskId: '坏掉的 id' } })
    await checkBox(bad, g.id).setValue(true)
    await settle()
    const errs = bad.emitted<string[]>('error')
    expect(errs?.[0]?.[0], 'attachTag 抛的中文没人接就是点了没反应').toContain('task_id 非法')
  })
})

describe('lib/due', () => {
  it('上海墙钟 ↔ UTC 毫秒往返一致', () => {
    expect(wallToUtc('2026-09-30T09:00', 'Asia/Shanghai')).toBe(Date.UTC(2026, 8, 30, 1))
    expect(utcToWall(Date.UTC(2026, 8, 30, 1), 'Asia/Shanghai')).toBe('2026-09-30T09:00')
  })

  /**
   * R37-9 的口径，两条 DST 边界各钉一个确定值（偏移来自 core 的 `tzOffsetMs`，见下面秒级偏移那条用例）：
   * - 春季跳表那个**不存在**的 02:30：第二次校正把偏移换成了**跳表之后**那一段（EDT，-04:00），
   *   于是 02:30 → `06:30Z`；跳表本身发生在 07:00Z，所以这一瞬间的当地墙钟读回来是 01:30 EST。
   * - 秋季回拨**重复**的 01:30：第一次猜测用的就是回拨之前的偏移（EDT，-04:00），第二次校正不再变，
   *   于是取**第一次出现** → `05:30Z`。
   * 换掉 `due.ts` 里偏移来源或两次法顺序的人，这两条会当场红。
   */
  it('America/New_York 春季跳表：不存在的 02:30 按跳表之后的偏移落（R37-9）', () => {
    const ms = must(wallToUtc('2026-03-08T02:30', 'America/New_York'), '跳表那天的 02:30')
    expect(ms).toBe(Date.UTC(2026, 2, 8, 6, 30))
    // 回读出来的墙钟不是用户打的那一个 —— 那一刻在墙上钟里根本不存在，界面上显示成 01:30。
    expect(utcToWall(ms, 'America/New_York')).toBe('2026-03-08T01:30')
  })

  it('America/New_York 秋季回拨：重复的 01:30 取第一次出现（R37-9）', () => {
    const ms = must(wallToUtc('2026-11-01T01:30', 'America/New_York'), '回拨那天重复的 01:30')
    expect(ms).toBe(Date.UTC(2026, 10, 1, 5, 30))
    expect(utcToWall(ms, 'America/New_York')).toBe('2026-11-01T01:30')
    // 同一墙钟时刻的第二次出现（EST）是另一个瞬间，本口径不许漂到那一边去。
    expect(Date.UTC(2026, 10, 1, 6, 30)).not.toBe(ms)
  })

  /**
   * R37-2 的牙：偏移只能来自 core 的 `tzOffsetMs`（秒级精度 + safeTz 兜底）。
   * Asia/Shanghai 在 1900-01-01 的偏移是 +08:05:43 —— 自己另写一份分钟精度的会把它抹成 +08:05:00，
   * 落库的 UTC 毫秒差 43000。这是 `due.ts` 与 core 那份算法唯一可观测的分歧点。
   */
  it('历史秒级偏移不丢：复用 core 的 tzOffsetMs，不另写分钟精度（R37-2）', () => {
    const ms = must(wallToUtc('1900-01-01T12:00', 'Asia/Shanghai'), '1900 年的上海墙钟')
    expect(ms).toBe(Date.UTC(1900, 0, 1, 3, 54, 17))
    expect(ms % 60_000).not.toBe(0)
    expect(utcToWall(ms, 'Asia/Shanghai')).toBe('1900-01-01T12:00')
  })

  it('非法 IANA 名不抛 RangeError，按 UTC 显示（R37-3）', () => {
    const ms = clockNow()
    expect(() => utcToWall(ms, 'Not/AZone')).not.toThrow()
    expect(utcToWall(ms, 'Not/AZone')).toBe(utcToWall(ms, 'UTC'))
    expect(() => wallToUtc('2026-09-30T09:00', 'Not/AZone')).not.toThrow()
    expect(wallToUtc('2026-09-30T09:00', 'Not/AZone')).toBe(Date.UTC(2026, 8, 30, 9))
  })

  it('空串 → null；只给日期按当地 00:00；带秒截到分钟；乱码 → null', () => {
    expect(wallToUtc('', 'Asia/Shanghai')).toBeNull()
    expect(wallToUtc('2026-09-30', 'Asia/Shanghai')).toBe(Date.UTC(2026, 8, 29, 16))
    expect(wallToUtc('2026-09-30T09:00:37', 'Asia/Shanghai')).toBe(Date.UTC(2026, 8, 30, 1))
    expect(wallToUtc('后天下午', 'Asia/Shanghai')).toBeNull()
    expect(utcToWall(null, 'Asia/Shanghai')).toBe('')
  })
})

// P4 · 编辑器里「重复」那一格（specs/2026-10-03 §4/§5）。
describe('TaskEditor 的重复', () => {
  const WALL = '2030-01-01T09:00'
  const seedDue = async (over: Partial<NewTaskInput> = {}): Promise<Task> => {
    const due = wallToUtc(WALL, 'Asia/Shanghai')
    return seed({ due_at: must(due, '夹具墙钟串要换算得出'), repeat_rule: 'every:1:d', ...over })
  }
  const repeatField = (w: VueWrapper): DOMWrapper<HTMLSelectElement> =>
    w.find<HTMLSelectElement>('[data-field="repeat"]')

  it('灌表单：已有规则的行打开就是那一档；没有规则是「不重复」', async () => {
    const t = await seedDue()
    expect(repeatField(edit(t)).element.value).toBe('every:1:d')
    const plain = await seed({ due_at: Date.UTC(2030, 0, 1) })
    expect(repeatField(edit(plain)).element.value).toBe('')
  })

  it('没有截止日时这一格按不住，并把为什么写在屏幕上', async () => {
    const t = await seed({ title: '没有日期' })
    const w = edit(t)
    expect(repeatField(w).attributes('disabled'), 'core 判红的那一句不该等用户点完才看到').toBeDefined()
    expect(w.find('[data-test="repeat-hint"]').text()).toContain('重复需要先设截止日')
  })

  it('选「每周」即时保存：规则与锚点一起落下，锚点是当时的截止日', async () => {
    const t = await seedDue()
    const w = edit(t)
    await repeatField(w).setValue('every:1:w')
    await settle()

    const after = mustFind(state.tasks, t.id, 'tasks')
    expect(after.repeat_rule).toBe('every:1:w')
    expect(after.repeat_from, '整条链的锚点 = 第一次发生的截止日').toBe(wallToUtc(WALL, 'Asia/Shanghai'))
    expect(after.done_at).toBeNull()
  })

  it('从「每周」切回「不重复」：规则与锚点一起归 null，不留一条没人读的锚', async () => {
    const t = await seedDue()
    const w = edit(t)
    await repeatField(w).setValue('every:1:w')
    await settle()
    await repeatField(w).setValue('')
    await settle()

    const after = mustFind(state.tasks, t.id, 'tasks')
    expect(after.repeat_rule).toBeNull()
    expect(after.repeat_from).toBeNull()
  })

  it('清掉截止日会把规则一起清掉：否则下一次保存被 core 拦死，用户看到的是"改了日期却保存不回去"', async () => {
    const t = await seedDue()
    const w = edit(t)
    expect(repeatField(w).element.value).toBe('every:1:d')

    await field(w, 'due').setValue('')
    await settle()

    const after = mustFind(state.tasks, t.id, 'tasks')
    expect(after.due_at).toBeNull()
    expect(after.repeat_rule, '库里那一行的规则已经跟着截止日一起清掉').toBeNull()
    expect(after.repeat_from).toBeNull()
    expect(repeatField(w).element.value, '下拉必须与库里那一行说同一句话').toBe('')
    // 这一格如果不同步，用户接着点「保存」就会撞那句「重复任务必须有截止日」——把两步一起验完。
    await w.find('form').trigger('submit')
    await settle()
    expect(w.emitted('close'), '保存不该被那句错拦下来').toHaveLength(1)
  })

  it('只改标题时不许重算锚点：系列常数不是"这次保存看到的日期"', async () => {
    const t = await seedDue()
    const anchor = mustFind(state.tasks, t.id, 'tasks').repeat_from
    const w = edit(t)
    // 把墙钟挪到另一天：若 repeatPatch 按当前截止日重算锚点，这里就会写成新的那一天。
    await field(w, 'due').setValue('2030-03-15T09:00')
    await settle()
    await field(w, 'title').setValue('改过的标题')
    await w.find('form').trigger('submit')
    await settle()

    const after = mustFind(state.tasks, t.id, 'tasks')
    expect(after.title).toBe('改过的标题')
    expect(after.due_at).toBe(wallToUtc('2030-03-15T09:00', 'Asia/Shanghai'))
    expect(after.repeat_from, '锚点仍是第一次发生的那一天').toBe(anchor)
    expect(after.repeat_rule).toBe('every:1:d')
  })
})
