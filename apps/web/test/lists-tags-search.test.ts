import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, type Router } from 'vue-router'
import { inboxTasks, sidebarCounts, tasksWithTag, uuidv7 } from '@tupor/core'
import AppShell from '../src/components/AppShell.vue'
import ListManager from '../src/components/ListManager.vue'
import TaskEditor from '../src/components/TaskEditor.vue'
import { createAppRouter } from '../src/router.js'
import { currentAdapter, dropLocalDb } from '../src/lib/db.js'
import {
  addList, addTag, addTask, attachTag, ensureInboxList, inboxListId, input, patchList,
  reload, reloadCounter, removeList, removeTask, state, toggleTask,
} from '../src/stores/data.js'
import { closeEditor, editingId } from '../src/stores/ui.js'
import { attachEngine } from '../src/stores/sync.js'
import { session } from '../src/stores/session.js'
import { clockNow, loginAndBootstrap, must, mustFind } from './helpers/identity.js'

/**
 * Task 29 · 清单视图 / 标签视图 / 搜索视图 + `ListManager`（R39 全 14 条的落点）。
 *
 * 六条贯穿本文件的纪律：
 * ① 顶部**不** import `fake-indexeddb/auto`（`test/setup.ts` 已做，R39-10）；相对 import 一律带 `.js`；
 *    正文那个 `mountWith = (comp: any, props: any)` 的两处 `any` 也不带进来（本仓 `no-explicit-any` 是
 *    error 且 `noInlineConfig` 没有豁免可写）—— 用例改走 `mountAt(path)`：真路由、全类型。
 * ② `/list/:id` 一律走 `createAppRouter` + `router.push('/list/' + id)`（R39-9）：
 *    直接 `mount(ListView, { props: { id } })` 绕掉的正是「路由参数 → props」这条唯一会坏的链路。
 *    （订正 R38-4 的那处理由：`RouterView v-slot` 其实**会**透传路由 props，
 *    `node_modules/vue-router/dist/vue-router.mjs:1101-1124` 里 `h(View, assign({}, routeProps, attrs))`，
 *    所以真路由不是"防白屏"，而是"要验的那一格本来就在这条链路上"。）
 * ③ 夹具 id 一律 `uuidv7()`，需要「这一行真在库里」的走 `addTask` / `patchList` / `removeTask`，
 *    不往 `state.*` 塞对象（`refreshInto` 要回读，库里没那一格时断言就恒真）。
 * ④ 计数与徽章一律**属性断言 + 与视图函数长度比对**（R39-5），不写 `toContain('1')`：
 *    那个 '1' 可能来自 uuid、日期或另一个计数，是恒真断言。
 * ⑤ 失败路径全部走真实抛出（墓碑行上的 `patchList`、身份与库都没了之后的 `removeList`），
 *    不桩组件自身，也不桩被判据读到的那一格。
 * ⑥ 用例名说 A 就断 A（R39-6 / R39-7）：正文那条空 `it` 与那条"没挂侧栏却说侧栏"的用例在这里都换成了真的。
 */

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string): string => readFileSync(path.join(WEB_ROOT, rel), 'utf8')
/** 注释里出现 `TaskEditor` 是给人看的说明，不是挂载点：先剥注释再扫（与 shell.test.ts 同族）。 */
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
const code = (rel: string): string => stripComments(read(rel))

const live: { unmount: () => void }[] = []
const track = <T extends { unmount: () => void }>(w: T): T => {
  live.push(w)
  return w
}

/** IDB 的完成要过宏任务，一次 `flushPromises` 不够（与 `views.test.ts` 同一口径）。 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** 真路由 + 真外壳：`to` 就是用户在地址栏里敲的那一串。 */
const mountAt = async (to: string): Promise<{ router: Router; w: VueWrapper }> => {
  const router = createAppRouter(createMemoryHistory())
  await router.push(to)
  const w = track(mount(AppShell, { global: { plugins: [router] } }))
  await flushPromises()
  return { router, w }
}

/** 取不到就带着"是哪一格"大声失败，不留 `!` 与非空断言。 */
const need = (root: VueWrapper, selector: string, what: string): DOMWrapper<Element> => {
  const found = root.find(selector)
  if (!found.exists()) throw new Error(`${what} 没渲染（选择器 ${selector}），这一屏的文本是：${root.text()}`)
  return found
}
const needInput = (root: VueWrapper, selector: string, what: string): DOMWrapper<HTMLInputElement> => {
  const found = root.find<HTMLInputElement>(selector)
  if (!found.exists()) throw new Error(`${what} 没渲染（选择器 ${selector}），这一屏的文本是：${root.text()}`)
  return found
}

/** 打开清单设置面板。 */
const openPanel = async (w: VueWrapper): Promise<void> => {
  await need(w, '[data-action="toggle-panel"]', '清单设置按钮').trigger('click')
}
const nameField = (w: VueWrapper): DOMWrapper<HTMLInputElement> => needInput(w, '[data-field="list-name"]', '清单名称输入框')

/** 某一屏渲染出来的行标题。`.task` 是行根，`.title` 取的是它自己那一句。 */
const titles = (rows: DOMWrapper<Element>[]): string[] => rows.map((r) => must(r.find('.title'), '行标题').text())

/** 侧栏里某一格的徽章数字（没有徽章就是 0）。 */
const sidebarBadge = (w: VueWrapper, label: string): number => {
  const cell = w.findAll('.sidebar button').find((b) => b.text().startsWith(label))
  if (!cell) throw new Error(`侧栏里没有「${label}」那一格，实际是：${w.findAll('.sidebar button').map((b) => b.text()).join(' / ')}`)
  const count = cell.find('.count')
  return count.exists() ? Number(count.text()) : 0
}
const sidebarHasList = (w: VueWrapper, name: string): boolean =>
  w.findAll('.sidebar button').some((b) => b.text().includes(name))

/**
 * 伪造一条「同一 (task_id, tag_id) 的第二条活行」。
 * `attachTag` 造不出它：复合代理键 `taskTagId` 是确定性的，`validateTaskTag` 又要求 id 逐字等于它
 * （`packages/core/src/validation.ts:127-132`）。而 core 的徽章注释说的现场正是
 * "两台设备各打一次，LWW 收敛前留下两条内容相同的活行"（`packages/core/src/views.ts:161-164`），
 * 所以按那一行到货的本来面目进库：服务器行走 `putRemote`（不标脏），再 `reload()` 读回 `state`。
 */
const forgeDuplicateLink = async (taskId: string, tagId: string): Promise<void> => {
  const a = must(currentAdapter(), '当前适配器')
  await a.putRemote('task_tags', {
    id: uuidv7(), user_id: 'u1', task_id: taskId, tag_id: tagId, rev: 0,
    client_updated_at: clockNow(), updated_at: clockNow(), deleted_at: null,
  })
  await reload()
}

beforeEach(async () => {
  closeEditor()
  await loginAndBootstrap('u1')
})

afterEach(() => {
  for (const w of live.splice(0)) w.unmount()
  attachEngine(null)
  closeEditor()
})

describe('ListView（走真路由，R39-9）', () => {
  it('只显示该清单的任务，标题是清单名', async () => {
    const a = await addList('工作')
    const b = await addList('生活')
    await addTask({ title: '工作的活', list_id: a.id })
    await addTask({ title: '生活的活', list_id: b.id })
    const { w } = await mountAt(`/list/${a.id}`)

    expect(need(w, 'h1', '清单标题').text()).toBe('工作')
    expect(titles(w.findAll('.task')), '别的清单的任务串屏了').toEqual(['工作的活'])
  })

  it('清单为空时给中文空态', async () => {
    const a = await addList('空清单')
    const { w } = await mountAt(`/list/${a.id}`)
    expect(need(w, '.empty', '空态').text()).toBe('这个清单还没有任务')
  })

  it('清单不存在或已被删除时不崩，提示读得到', async () => {
    const { w } = await mountAt(`/list/${uuidv7()}`)
    expect(need(w, '.empty', '空态').text()).toBe('清单不存在或已被删除')
  })

  it('点行标题把 id 落到 ui store，抽屉是外壳那一份而不是视图自己挂的（R39-8）', async () => {
    const a = await addList('工作')
    const t = await addTask({ title: '要点开的', list_id: a.id })
    const { w } = await mountAt(`/list/${a.id}`)

    expect(w.findAllComponents(TaskEditor), '视图自己挂了一份抽屉').toHaveLength(1)
    expect(w.find('[role="dialog"]').exists(), '没点行之前抽屉不该开着').toBe(false)
    await need(w, '.title', '任务行标题').trigger('click')
    await settle()
    expect(editingId.value, '视图没把 open 落到 stores/ui.ts').toBe(t.id)
    expect(w.find('[role="dialog"]').exists(), '点了标题没开出外壳里的抽屉').toBe(true)
  })

  it('三个视图都不自己挂抽屉，点开一律经 stores/ui.ts 的 openEditor（R39-8 的结构守卫）', () => {
    for (const rel of ['src/views/ListView.vue', 'src/views/TagsView.vue', 'src/views/SearchView.vue']) {
      const src = code(rel)
      expect(src, `${rel} 自己挂了一份 TaskEditor`).not.toContain('TaskEditor')
      expect(src, `${rel} 没把行点击落到 stores/ui.ts`).toContain('openEditor($event.id)')
      expect(src, `${rel} 不该 import 那份刷新信号（R39-1）`).not.toContain('refreshTick')
    }
    expect(code('src/components/AppShell.vue'), '抽屉只该住在外壳里').toContain('TaskEditor')
    // 正文要在 `stores/data.ts` 加的那三个符号一个都不许留（R39-1）：`input()` 读的是 reactive 的
    // `state.tasks`，computed 本来就追踪得到；而它只在 `reload()` 里 ++，写入路径故意不 reload。
    expect(code('src/stores/data.ts'), 'refreshTick / tick / tickCount 那套机制不许回来').not.toMatch(/refreshTick|tickCount/)
  })
})

describe('ListManager 的名称与实例复用（R39-4）', () => {
  it('真导航 /list/A 到 /list/B：名称输入框跟着换成 B，失焦不把 B 改名成 A 的名字', async () => {
    const a = await addList('甲清单')
    const b = await addList('乙清单')
    const { router, w } = await mountAt(`/list/${a.id}`)
    await openPanel(w)
    await nameField(w).setValue('甲清单改到一半')

    // 同一条路由记录换 params：vue-router 复用 ListView 与 ListManager 的实例，面板还开着。
    await router.push(`/list/${b.id}`)
    await settle()
    expect(nameField(w).element.value, '实例被复用而 name 还挂着 A 的名字').toBe('乙清单')

    await nameField(w).trigger('blur')
    await settle()
    expect(mustFind(state.lists, b.id, 'lists').name, '失焦把 B 改名成了 A 的名字').toBe('乙清单')
    expect(mustFind(state.lists, a.id, 'lists').name).toBe('甲清单')
  })

  it('同一清单那一格被就地合并成新对象时，不打断用户正在打的半截名字（watch 源是 id，不是对象）', async () => {
    const a = await addList('甲清单')
    const { w } = await mountAt(`/list/${a.id}`)
    await openPanel(w)
    await nameField(w).setValue('打到一半的名字')

    // 别处的一次写入（别的设备同步回来、或另一个入口改了颜色）：id 没变，对象被换掉了。
    await patchList(a.id, { color: '#101828' })
    await settle()
    expect(mustFind(state.lists, a.id, 'lists').color, '那次写入本身要落库').toBe('#101828')
    expect(nameField(w).element.value, 'watch 整个对象就会在打字打到一半时把输入框冲回库里的旧值').toBe('打到一半的名字')
  })

  it('改色：面板里那一格的颜色落进库里的那一格（Interfaces 承诺的改色，R39-11）', async () => {
    const a = await addList('甲清单')
    const { w } = await mountAt(`/list/${a.id}`)
    await openPanel(w)
    expect(mustFind(state.lists, a.id, 'lists').color, '用例的前置：还没改过色').not.toBe('#b42318')

    const field = needInput(w, '[data-field="list-color"]', '颜色输入框')
    await field.setValue('#b42318')
    await field.trigger('change')
    await settle()
    expect(mustFind(state.lists, a.id, 'lists').color).toBe('#b42318')
    expect(need(w, 'h1', '清单标题').text()).toBe('甲清单')
  })
})

describe('ListManager 的删除清单要内联二次确认（R39-2）', () => {
  it('点「删除清单」只进入确认态：没确认之前那一行仍然活着', async () => {
    const l = await addList('要删的')
    const t = await addTask({ title: '还活着的', list_id: l.id })
    const { w } = await mountAt(`/list/${l.id}`)
    await openPanel(w)
    await need(w, '[data-action="delete"]', '删除清单按钮').trigger('click')

    expect(mustFind(state.lists, l.id, 'lists').deleted_at, '一次点击就把整条清单写墓碑').toBeNull()
    expect(mustFind(state.tasks, t.id, 'tasks').deleted_at).toBeNull()
    expect(w.find('[data-action="confirm-delete"]').exists(), '没有内联的确认按钮就是还没进入确认态').toBe(true)
    expect(w.find('[data-action="cancel-delete"]').exists(), '没有取消按钮').toBe(true)
    expect(w.find('[data-field="list-name"]').exists(), '确认态把表单连同面板一起弄没了，用户取消之后无处可回').toBe(false)
  })

  it('确认之后清单与其任务一起进墓碑；取消则什么都没删', async () => {
    const l = await addList('要删的')
    const keep = await addList('不删的')
    const t = await addTask({ title: '一起进回收站', list_id: l.id })
    const { w } = await mountAt(`/list/${l.id}`)
    await openPanel(w)
    await need(w, '[data-action="delete"]', '删除清单按钮').trigger('click')
    await need(w, '[data-action="cancel-delete"]', '取消按钮').trigger('click')
    expect(mustFind(state.lists, l.id, 'lists').deleted_at, '取消之后再点删除等于把取消当摆设').toBeNull()
    expect(w.find('[data-action="delete"]').exists(), '取消之后要回到表单').toBe(true)

    await need(w, '[data-action="delete"]', '删除清单按钮').trigger('click')
    await need(w, '[data-action="confirm-delete"]', '确认删除按钮').trigger('click')
    await settle()
    expect(mustFind(state.lists, l.id, 'lists').deleted_at).not.toBeNull()
    expect(mustFind(state.tasks, t.id, 'tasks').deleted_at).not.toBeNull()
    expect(mustFind(state.lists, keep.id, 'lists').deleted_at).toBeNull()
    // 清单没了之后这一屏换成那句已被删除的提示，而不是留着一块没人管的死面板。
    expect(need(w, '.empty', '清单已删除的空态').text()).toBe('清单不存在或已被删除')
  })

  it('确认文案里的任务数就是会被一起写墓碑的那一批（含已完成，不含已删）', async () => {
    const l = await addList('要删的')
    await addTask({ title: '活的', list_id: l.id })
    const done = await addTask({ title: '做完的', list_id: l.id })
    await toggleTask(done.id)
    const gone = await addTask({ title: '已在回收站', list_id: l.id })
    await removeTask(gone.id)
    const { w } = await mountAt(`/list/${l.id}`)
    await openPanel(w)
    await need(w, '[data-action="delete"]', '删除清单按钮').trigger('click')

    // 2 = 活的 + 做完的（`removeList` 的判据是 list_id 命中且不是墓碑，与「未完成」无关）。
    expect(need(w, '[data-confirm-count]', '确认文案里的任务数').text()).toBe('2')
    expect(state.tasks.filter((x) => x.list_id === l.id)).toHaveLength(3)
    expect(tasksInThisList(l.id)).toBe(2)
  })

  it('删除用面板内联确认，不用 window.confirm（R39-2：判据不许换成桩）', () => {
    const src = read('src/components/ListManager.vue')
    expect(src, 'window.confirm 在生产 CSP 与移动端都差，在 jsdom 里还得另外打桩').not.toMatch(/window\.confirm|globalThis\.confirm|\bconfirm\s*\(/)
  })
})

describe('ListManager 的失败要看得见（R39-3）', () => {
  it('名称失焦保存到墓碑行上时，装配层的中文显示在面板里', async () => {
    const l = await addList('会被删掉的')
    const stale = mustFind(state.lists, l.id, 'lists')
    await removeList(l.id)
    const w = track(mount(ListManager, { props: { list: stale } }))
    await openPanel(w)
    await nameField(w).setValue('改个名')
    await nameField(w).trigger('blur')
    await settle()

    expect(need(w, '[role="alert"]', '面板里的错误提示').text()).toContain('清单已在回收站里，先恢复再编辑')
    expect(mustFind(state.lists, stale.id, 'lists').name, '失败的写入不许落进库').toBe('会被删掉的')
  })

  it('归档切换撞在墓碑行上同样报中文，不吞成「没反应」', async () => {
    const l = await addList('会被删掉的')
    const stale = mustFind(state.lists, l.id, 'lists')
    await removeList(l.id)
    const w = track(mount(ListManager, { props: { list: stale } }))
    await openPanel(w)
    await need(w, '[data-action="archive"]', '归档按钮').trigger('click')
    await settle()

    expect(need(w, '[role="alert"]', '面板里的错误提示').text()).toContain('清单已在回收站里，先恢复再编辑')
  })

  it('删除失败时把中文显示出来，面板不置成「已删除」的样子', async () => {
    const l = await addList('删不掉的')
    const w = track(mount(ListManager, { props: { list: mustFind(state.lists, l.id, 'lists') } }))
    await openPanel(w)
    await need(w, '[data-action="delete"]', '删除清单按钮').trigger('click')

    // 真实失败路径：面板开着的那一刻身份与本地库都没了（登出 / 库被清），写入抛的是装配层那句中文。
    session.user = null
    session.state = 'anon'
    await dropLocalDb('u1')
    await need(w, '[data-action="confirm-delete"]', '确认删除按钮').trigger('click')
    await settle()

    expect(need(w, '[role="alert"]', '删除失败的中文').text()).toContain('本地数据库尚未就绪')
    expect(mustFind(state.lists, l.id, 'lists').deleted_at).toBeNull()
    expect(need(w, '[data-action="confirm-delete"]', '失败后面板仍停在确认态').exists(), '把面板收成删好了的样子就是替用户宣布成功').toBe(true)
  })
})

describe('ListManager 的归档与侧栏（R39-7：真挂侧栏断它不在）', () => {
  it('归档的清单从侧栏分组里消失，它的任务按 core 口径回到收集箱；取消归档又回来', async () => {
    const l = await addList('要归档的')
    await addTask({ title: '在里面的一条', list_id: l.id })
    const { w } = await mountAt(`/list/${l.id}`)
    expect(sidebarHasList(w, '要归档的'), '用例的前置：这条清单此刻在侧栏里').toBe(true)

    await openPanel(w)
    await need(w, '[data-action="archive"]', '归档按钮').trigger('click')
    await settle()
    expect(mustFind(state.lists, l.id, 'lists').archived_at, '归档没落库').not.toBeNull()
    expect(sidebarHasList(w, '要归档的'), '归档的清单还挂在侧栏分组里').toBe(false)
    // 归档清单里的任务 = 无归属：徽章数字与 core 的 inboxTasks 长度互查（不是 toContain('1')）。
    expect(inboxTasks(input()).map((t) => t.title)).toEqual(['在里面的一条'])
    expect(sidebarBadge(w, '收集箱')).toBe(inboxTasks(input()).length)
    expect(sidebarBadge(w, '收集箱')).toBe(1)

    await need(w, '[data-action="archive"]', '取消归档按钮').trigger('click')
    await settle()
    expect(mustFind(state.lists, l.id, 'lists').archived_at).toBeNull()
    expect(sidebarHasList(w, '要归档的'), '取消归档之后这一条要回到侧栏').toBe(true)
  })
})

describe('收集箱的载体判据（R39-13 / R39-14）', () => {
  it('界面上把收集箱的载体改名之后，ensureInboxList() 返回同一条、库里不许多出第二条', async () => {
    const inbox = await ensureInboxList()
    const { w } = await mountAt(`/list/${inbox.id}`)
    await openPanel(w)
    await nameField(w).setValue('收件盒')
    await nameField(w).trigger('blur')
    await settle()
    expect(mustFind(state.lists, inbox.id, 'lists').name).toBe('收件盒')

    const again = await ensureInboxList()
    expect(again.id, '按名字挑载体：改个名就再建一条，界面上凭空多出一个收集箱').toBe(inbox.id)
    expect(state.lists.filter((l) => l.deleted_at === null), '清单表里多出了一条没人要的载体').toHaveLength(1)
    expect(inboxListId()).toBe(inbox.id)
  })

  it('取消归档那条载体再改名，也不会被名字重新认领（判据只看归档 + 未删）', async () => {
    const inbox = await ensureInboxList()
    await patchList(inbox.id, { name: '收件盒' })
    await patchList(inbox.id, { archived_at: null })
    expect(inboxListId(), '未归档的清单不是载体').toBe('')

    const created = await ensureInboxList()
    expect(created.id).not.toBe(inbox.id)
    expect(created.archived_at).not.toBeNull()
    expect(state.lists.filter((l) => l.archived_at !== null && l.deleted_at === null)).toHaveLength(1)
  })

  it('用户自己归档一条清单，它就成为收集箱的载体（core 已定义的语义，不是新行为）', async () => {
    const work = await addList('工作')
    expect(inboxListId(), '还没建过载体时是空串').toBe('')
    await patchList(work.id, { archived_at: clockNow() })
    expect(inboxListId()).toBe(work.id)

    const t = await addTask({ title: '归档清单里的一条', list_id: work.id })
    expect(inboxTasks(input()).map((x) => x.id)).toEqual([t.id])
    expect(sidebarCounts(input()).inbox).toBe(1)
  })
})

describe('TagsView（R39-5：徽章与列表长度互查）', () => {
  it('每个标签的徽章数字都等于 tasksWithTag 的返回长度（去重、未完成、墓碑三种现场一起钉）', async () => {
    const l = await addList('清单')
    const t1 = await addTask({ title: '甲', list_id: l.id })
    const t2 = await addTask({ title: '乙', list_id: l.id })
    const done = await addTask({ title: '做完的', list_id: l.id })
    await toggleTask(done.id)
    const gone = await addTask({ title: '回收站的', list_id: l.id })
    await removeTask(gone.id)

    const important = await addTag('重要')
    const todo = await addTag('待办')
    const archived = await addTag('归档')
    await attachTag(t1.id, important.id)
    await attachTag(t2.id, important.id)
    await attachTag(t1.id, todo.id)
    await attachTag(done.id, todo.id)
    await attachTag(gone.id, archived.id)
    await forgeDuplicateLink(t1.id, important.id)

    const { w } = await mountAt('/tags')
    // 前置：重复关联行真的进了 state（否则下面那条相等就成了同义反复）。
    expect(state.taskTags.filter((x) => x.tag_id === important.id && x.deleted_at === null)).toHaveLength(3)

    expect(need(w, `[data-tag="${important.id}"] [data-count]`, '重要的徽章').text()).toBe('2')
    expect(need(w, `[data-tag="${todo.id}"] [data-count]`, '待办的徽章').text()).toBe('1')
    expect(need(w, `[data-tag="${archived.id}"] [data-count]`, '归档的徽章').text()).toBe('0')
    for (const t of state.tags.filter((x) => x.deleted_at === null)) {
      const badge = need(w, `[data-tag="${t.id}"] [data-count]`, `${t.name} 的徽章`).text()
      expect(badge, `徽章与列表长度分叉（标签 ${t.name}）`).toBe(String(tasksWithTag(input(), t.id).length))
    }
  })

  it('点标签后右列只显示该标签的任务，渲染的行数与徽章一致', async () => {
    const l = await addList('清单')
    const t1 = await addTask({ title: '甲', list_id: l.id })
    await addTask({ title: '乙', list_id: l.id })
    const g = await addTag('重要')
    await attachTag(t1.id, g.id)

    const { w } = await mountAt('/tags')
    expect(need(w, '.empty', '没选标签时的提示').text()).toBe('选一个标签查看任务')
    await need(w, `[data-tag="${g.id}"]`, '标签行').trigger('click')
    expect(titles(w.findAll('.task'))).toEqual(['甲'])
    expect(w.findAll('.task')).toHaveLength(Number(need(w, `[data-tag="${g.id}"] [data-count]`, '徽章').text()))
  })

  it('勾掉一条任务，徽章与右列一起少一', async () => {
    const l = await addList('清单')
    const t1 = await addTask({ title: '甲', list_id: l.id })
    const t2 = await addTask({ title: '乙', list_id: l.id })
    const g = await addTag('重要')
    await attachTag(t1.id, g.id)
    await attachTag(t2.id, g.id)
    const { w } = await mountAt('/tags')
    await need(w, `[data-tag="${g.id}"]`, '标签行').trigger('click')
    expect(need(w, `[data-tag="${g.id}"] [data-count]`, '徽章').text()).toBe('2')

    await must(w.findAll('input[type=checkbox]')[0], '第一行的勾选框').setValue(true)
    await settle()
    expect(need(w, `[data-tag="${g.id}"] [data-count]`, '勾选之后的徽章').text()).toBe('1')
    expect(titles(w.findAll('.task'))).toEqual(['乙'])
    expect(need(w, `[data-tag="${g.id}"] [data-count]`, '徽章').text()).toBe(String(tasksWithTag(input(), g.id).length))
  })

  it('没有标签时空态是中文', async () => {
    const { w } = await mountAt('/tags')
    expect(need(w, '.empty', '空态').text()).toBe('还没有标签')
  })

  it('点标签右列的行标题把 id 落到 ui store（R39-8：这一屏也走 stores/ui.ts）', async () => {
    const l = await addList('清单')
    const t = await addTask({ title: '要点开的', list_id: l.id })
    const g = await addTag('重要')
    await attachTag(t.id, g.id)
    const { w } = await mountAt('/tags')
    await need(w, `[data-tag="${g.id}"]`, '标签行').trigger('click')

    expect(w.findAllComponents(TaskEditor), '这一屏自己挂了一份抽屉').toHaveLength(1)
    await need(w, '.title', '任务行标题').trigger('click')
    await settle()
    expect(editingId.value, '标签视图没把 open 落到 stores/ui.ts').toBe(t.id)
    expect(w.find('[role="dialog"]').exists(), '抽屉没被外壳开出来').toBe(true)
  })

  it('回车新建标签进列表；输入法确认候选词的那一下不提交（R37-6 同一条）', async () => {
    const { w } = await mountAt('/tags')
    await need(w, '[data-action="new-tag"]', '新建标签按钮').trigger('click')
    const field = needInput(w, '[data-field="tag-name"]', '标签名输入框')
    await field.setValue('重要')
    await field.trigger('keydown.enter', { isComposing: true })
    await settle()
    expect(state.tags, '输入法回车顺手建标签，就是把半截拼音当名字存进库').toHaveLength(0)
    expect(needInput(w, '[data-field="tag-name"]', '标签名输入框').element.value).toBe('重要')

    await field.trigger('keydown.enter')
    await settle()
    expect(state.tags.map((t) => t.name)).toEqual(['重要'])
    const created = must(state.tags.find((t) => t.name === '重要'), '新建出来的标签')
    expect(w.find(`[data-tag="${created.id}"]`).exists(), '建好的标签没出现在左列').toBe(true)
  })
})

describe('SearchView（R39-1 / R39-6）', () => {
  it('停在 /search?q=关键词 时新建一条命中的任务，结果里立刻出现它（不经 reload）', async () => {
    const l = await addList('清单')
    await addTask({ title: '修复登录超时', list_id: l.id })
    const { w } = await mountAt('/search?q=登录')
    expect(titles(w.findAll('.task'))).toEqual(['修复登录超时'])

    const callsBefore = reloadCounter.calls
    const created = await addTask({ title: '登录页的验证码', list_id: l.id })
    await settle()

    expect(titles(w.findAll('.task')), '新建的命中任务没立刻出现就是「看着没存上」').toEqual(['修复登录超时', created.title])
    expect(reloadCounter.calls, '刷新靠的是 reactive 追踪，不是又一次全表 reload（R39-1 的那套信号不必存在）').toBe(callsBefore)
  })

  it('标题不含关键词、只在备注里命中的任务也搜得出来（正文那条空用例的替身）', async () => {
    const l = await addList('清单')
    await addTask({ title: '排查网络抖动', list_id: l.id, note: '其实是登录超时' })
    await addTask({ title: '买牛奶', list_id: l.id })
    const { w } = await mountAt('/search?q=登录')
    expect(titles(w.findAll('.task'))).toEqual(['排查网络抖动'])
  })

  it('点搜索结果的行标题把 id 落到 ui store（R39-8：这一屏也走 stores/ui.ts）', async () => {
    const l = await addList('清单')
    const t = await addTask({ title: '修复登录超时', list_id: l.id })
    const { w } = await mountAt('/search?q=登录')
    expect(w.findAllComponents(TaskEditor), '这一屏自己挂了一份抽屉').toHaveLength(1)
    await need(w, '.title', '结果行标题').trigger('click')
    await settle()
    expect(editingId.value, '搜索视图没把 open 落到 stores/ui.ts').toBe(t.id)
    expect(w.find('[role=dialog]').exists(), '抽屉没被外壳开出来').toBe(true)
  })

  it('大小写不敏感：q=login 与 q=LOGIN 命中同一条', async () => {
    const l = await addList('清单')
    await addTask({ title: 'Fix LOGIN timeout', list_id: l.id })
    const { router, w } = await mountAt('/search?q=login')
    expect(titles(w.findAll('.task'))).toEqual(['Fix LOGIN timeout'])

    await router.push({ path: '/search', query: { q: 'LOGIN' } })
    await settle()
    expect(titles(w.findAll('.task'))).toEqual(['Fix LOGIN timeout'])
    expect(need(w, '[data-keyword]', '回显的关键词').text()).toBe('关键词：LOGIN')
  })

  it('空 q（含纯空格）给提示而不是全量列表', async () => {
    const l = await addList('清单')
    await addTask({ title: '任意一件事', list_id: l.id })
    const { router, w } = await mountAt('/search')
    expect(need(w, '.empty', '空态').text()).toBe('输入关键词搜索任务与备注')
    expect(titles(w.findAll('.task'))).toEqual([])

    await router.push({ path: '/search', query: { q: '   ' } })
    await settle()
    expect(need(w, '.empty', '纯空格也是没输入').text()).toBe('输入关键词搜索任务与备注')
    expect(w.text()).not.toContain('任意一件事')
  })

  it('搜索页自己的输入框 + 搜索按钮把关键词写回地址栏', async () => {
    const { router, w } = await mountAt('/search')
    const field = needInput(w, '[data-test="search-page-input"]', '搜索页输入框')
    await field.setValue('登录')
    await w.find('form.search-page').trigger('submit')
    await settle()
    expect(router.currentRoute.value.query.q).toBe('登录')
    expect(need(w, '[data-keyword]', '回显的关键词').text()).toBe('关键词：登录')
  })

  it('搜不到时给中文空态「没有匹配的任务」', async () => {
    const l = await addList('清单')
    await addTask({ title: '买牛奶', list_id: l.id })
    const { w } = await mountAt('/search?q=不存在的东西')
    expect(need(w, '.empty', '空态').text()).toBe('没有匹配的任务')
    expect(w.text()).not.toContain('买牛奶')
  })

  it('已完成的任务故意搜得到（core 的口径），回收站里的那一条搜不到', async () => {
    const l = await addList('清单')
    const done = await addTask({ title: '做过的登录问题', list_id: l.id })
    await toggleTask(done.id)
    const gone = await addTask({ title: '删掉的登录问题', list_id: l.id })
    await removeTask(gone.id)
    await addTask({ title: '活的登录问题', list_id: l.id })

    const { w } = await mountAt('/search?q=登录')
    expect(titles(w.findAll('.task')).sort()).toEqual(['做过的登录问题', '活的登录问题'])
  })
})

/** `removeList` 的那一批：list_id 命中且不是墓碑（含已完成）。测试里拿来与界面上的数字对核。 */
function tasksInThisList(listId: string): number {
  return state.tasks.filter((t) => t.list_id === listId && t.deleted_at === null).length
}
