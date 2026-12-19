import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { createMemoryHistory } from 'vue-router'
import { taskTagId, uuidv7, type List, type Row, type SyncedTable, type Tag, type Task, type TaskTag } from '@tupor/core'
import AppShell from '../src/components/AppShell.vue'
import SettingsView from '../src/views/SettingsView.vue'
import { createAppRouter } from '../src/router.js'
import { ensureAdapter } from '../src/lib/db.js'
import { MAX_IMPORT_ROWS, parseExportFile, planImport, type ImportDoc, type LocalRows } from '../src/lib/importplan.js'
import { addList, addTask, applyImport, state } from '../src/stores/data.js'
import { installClock, loginAndBootstrap, must, stubFetch } from './helpers/identity.js'

/**
 * P4 · 导入的规划器（specs/2026-10-03 §12）。
 *
 * 四条纪律决定了下面每一格：
 * ① 这一层**只算不写**：给定文件与本机读数，产出一份"要写哪些行、哪些为什么不写"的计划。
 *   写的那一格在装配层（`stores/data.ts` 的 `applyImport`），所以这里能用纯函数把语义钉满，
 *   不需要 IndexedDB、也不需要替身。
 * ② 判据一律是 `client_updated_at`（与 LWW 同一比较值），而且**相等就跳过**：
 *   一次"更新"如果换不来任何变化，就不该换来一整条待推送的行。
 * ③ 删除决定不由导入搬动：文件里的墓碑不写、本机已是墓碑的行也不被文件复活 —— 两边都跳过。
 *   「把已删的行带回来」这条路属于回收站，不属于导入。
 * ④ 引用断裂整份拒收，不做"塞进收集箱"那种兜底：改写用户的数据来迁就一次导入，
 *   比拒收贵得多。
 */

const NOW = 1_893_457_800_000
const LATER = NOW + 60_000
const EARLIER = NOW - 60_000

const L1 = uuidv7()
const L2 = uuidv7()
const T1 = uuidv7()
const T2 = uuidv7()
const G1 = uuidv7()

const list = (id: string, name: string, over: Partial<List> = {}): List => ({
  id, user_id: 'u1', rev: 3, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  name, color: '#2563eb', icon: 'list', sort_order: 1, archived_at: null, ...over,
})
const tag = (id: string, name: string, over: Partial<Tag> = {}): Tag => ({
  id, user_id: 'u1', rev: 1, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  name, color: '#7c3aed', ...over,
})
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id, user_id: 'u1', rev: 2, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  list_id: L1, parent_id: null, title: '标题', note: '', due_at: null, all_day: true,
  priority: 0, done_at: null, sort_order: 1, repeat_rule: null, repeat_from: null, ...over,
})
const link = (taskId: string, tagId: string): TaskTag => ({
  id: taskTagId(taskId, tagId), user_id: 'u1', rev: 1, client_updated_at: NOW, updated_at: NOW,
  deleted_at: null, task_id: taskId, tag_id: tagId,
})

/** 一份"干净的最小文件"：一条清单 + 一条任务 + 一个标签 + 一条关联。 */
const docOf = (data: Record<string, unknown[]>): Record<string, unknown> => ({
  app: 'tupor', export_version: 1, exporter: 'tupor/web', user_id: 'u1',
  counts: {}, data: { lists: [], tasks: [], tags: [], 'task_tags': [], ...data },
})

const emptyLocal: LocalRows = { tasks: [], lists: [], tags: [], taskTags: [] }

const parse = (text: string): ReturnType<typeof parseExportFile> => parseExportFile(text)

describe('回来的那扇门只认得出去的那一种形状', () => {
  it('一份合法文件读得进来，四张表各归各位', () => {
    const r = parse(JSON.stringify(docOf({ lists: [list(L1, '工作')], tasks: [task(T1)] })))
    expect(r.ok, JSON.stringify(r)).toBe(true)
  })

  it('不是 JSON：一句中文，不是 SyntaxError 那一串', () => {
    const r = parseExportFile('{这不是 JSON')
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('不该通过')
    expect(r.errors.join('；')).toMatch(/JSON/)
    expect(r.errors.join('；')).not.toMatch(/SyntaxError|Unexpected token/)
  })

  it('不是 Tupor 导出的文件（app 字段对不上）拒收', () => {
    const doc = docOf({ lists: [list(L1, '工作')] })
    doc.app = 'other-app'
    expect(parseExportFile(JSON.stringify(doc)).ok).toBe(false)
  })

  it('export_version 不是 1 拒收：回来的格式必须与出去的格式同一次判定', () => {
    const doc = docOf({ lists: [list(L1, '工作')] })
    doc.export_version = 2
    const r = parseExportFile(JSON.stringify(doc))
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('不该通过')
    expect(r.errors.join('；')).toMatch(/版本/)
  })

  it('data 不是一张张表（缺字段、数组写成对象）一律拒', () => {
    expect(parseExportFile(JSON.stringify({ app: 'tupor', export_version: 1 })).ok).toBe(false)
    const bad = docOf({ lists: [list(L1, '工作')] })
    bad.data = { lists: { 'x': 1 }, tasks: [], tags: [], task_tags: [] }
    expect(parseExportFile(JSON.stringify(bad)).ok).toBe(false)
  })

  it('行数超过上限拒收，并且那句话说明这是结构判据不是额度', () => {
    const many = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => task(uuidv7(), { title: `T${String(i)}` }))
    const r = planImport(parseOk(docOf({ lists: [list(L1, '工作')], tasks: many })), { ...emptyLocal, lists: [list(L1, '工作')] }, 'u1')
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('不该通过')
    expect(r.errors.join('；')).toMatch(/一次最多导入/)
    // 这句话要说清限的是浏览器。额度数字（20000 / 清单 1000 / 标签 500）不在客户端复写一份：
    // 复写了就有第三处会漂移的地方，而真超了本来就有 push 那面 `blocked: 'quota'` 的墙挡着。
    expect(r.errors.join('；')).toMatch(/浏览器/)
    expect(r.errors.join('；')).not.toMatch(/20000/)
  })
})

const parseOk = (doc: Record<string, unknown>): ImportDoc => {
  const r = parseExportFile(JSON.stringify(doc))
  if (r.ok === false) throw new Error(`前置的文件读不进来：${r.errors.join('；')}`)
  return r.doc
}

describe('四种合并结果（判据只有 client_updated_at 一个）', () => {
  it('本机没有这个 id → 计划里写它，算一条新增', () => {
    const r = planImport(parseOk(docOf({ lists: [list(L1, '工作')] })), emptyLocal, 'u1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.puts).toHaveLength(1)
    expect(r.plan.counts.fresh).toBe(1)
    expect(r.plan.counts.overwrite).toBe(0)
  })

  it('本机更新 → 跳过，一条都不写：导入不许把本机更新的数据洗成旧的一份', () => {
    const local: LocalRows = { ...emptyLocal, lists: [list(L1, '工作', { client_updated_at: LATER, name: '本机改过名' })] }
    const r = planImport(parseOk(docOf({ lists: [list(L1, '工作', { client_updated_at: NOW })] })), local, 'u1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.puts).toHaveLength(0)
    expect(r.plan.counts.keptLocal).toBe(1)
  })

  it('时间戳相等也跳过：换不来任何变化的"更新"不该换来一条待推送的行', () => {
    const local: LocalRows = { ...emptyLocal, lists: [list(L1, '工作', { client_updated_at: NOW })] }
    const r = planImport(parseOk(docOf({ lists: [list(L1, '工作', { client_updated_at: NOW })] })), local, 'u1')
    expect(r.ok && r.plan.counts.keptLocal).toBe(1)
    expect(r.ok && r.plan.puts).toHaveLength(0)
  })

  it('文件更新 → 覆盖，并且落库那一行是**本机的身份**、rev 归 0', () => {
    const local: LocalRows = { ...emptyLocal, lists: [list(L1, '工作', { client_updated_at: EARLIER })] }
    const r = planImport(parseOk(docOf({ lists: [list(L1, '文件里的新名字', { client_updated_at: NOW })] })), local, 'u9')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.counts.overwrite).toBe(1)
    const row = r.plan.puts[0]!.row as List
    expect(row.name).toBe('文件里的新名字')
    expect(row.user_id).toBe('u9')
    expect(row.rev).toBe(0)
  })

  it('文件里的行原本挂在别人账号下 → 改挂到当前身份，并数出这个动作发生了多少次', () => {
    const doc = docOf({ lists: [{ ...list(L1, '工作'), user_id: 'somebody-else' }], tasks: [{ ...task(T1), user_id: 'somebody-else' }] })
    const r = planImport(parseOk(doc), emptyLocal, 'u1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.counts.reassigned).toBe(2)
    expect(r.plan.puts.every((p) => p.row.user_id === 'u1')).toBe(true)
  })

  it('本机已有同一条且归属相同 → reassigned 不计数（不许把"没改动"报成"改了归属"）', () => {
    const local: LocalRows = { ...emptyLocal, lists: [list(L1, '工作', { client_updated_at: EARLIER, user_id: 'u1' })] }
    const r = planImport(parseOk(docOf({ lists: [list(L1, '新名字', { client_updated_at: NOW })] })), local, 'u1')
    expect(r.ok && r.plan.counts.reassigned).toBe(0)
  })
})

describe('删除不由导入搬动', () => {
  it('文件里的墓碑不写、也不算新增：本机根本没见过的行，凭什么替它去删服务器那一条', () => {
    const r = planImport(parseOk(docOf({ tasks: [task(T1, { deleted_at: NOW, client_updated_at: NOW })] })),
      { ...emptyLocal, lists: [list(L1, '工作')] }, 'u1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.puts).toHaveLength(0)
    expect(r.plan.counts.tombstoneSkipped).toBe(1)
  })

  it('本机是墓碑、文件是更新的活行 → 同样跳过：复活那条路归回收站，不归导入', () => {
    const rows: LocalRows = {
      tasks: [task(T1, { deleted_at: EARLIER, client_updated_at: EARLIER })],
      lists: [list(L1, '工作')], tags: [], taskTags: [],
    }
    const r = planImport(parseOk(docOf({ tasks: [task(T1, { client_updated_at: NOW, title: '复活我' })] })), rows, 'u1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.puts).toHaveLength(0)
    expect(r.plan.counts.localTombstoneSkipped).toBe(1)
  })
})

describe('引用完整性：断一条就整份不收', () => {
  it('任务指向一个既不在文件也不在本机的清单 → 拒收，并把那个清单 id 说出来', () => {
    const ghost = uuidv7()
    const r = planImport(parseOk(docOf({ tasks: [task(T1, { list_id: ghost })] })), emptyLocal, 'u1')
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('不该通过')
    expect(r.errors.join('；')).toContain(ghost)
    expect(r.errors.join('；')).toMatch(/清单/)
  })

  it('父任务在文件里但是条墓碑（会被跳过）→ 子任务算断链，整份拒收', () => {
    const parent = uuidv7()
    const doc = docOf({
      lists: [list(L1, '工作')],
      tasks: [task(parent, { parent_id: null, deleted_at: NOW }), task(T1, { parent_id: parent })],
    })
    const r = planImport(parseOk(doc), emptyLocal, 'u1')
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('不该通过')
    expect(r.errors.join('；')).toMatch(/父任务/)
  })

  it('跨"文件 ∪ 本机"解析：任务在文件里、清单在本机 → 通过', () => {
    const r = planImport(parseOk(docOf({ tasks: [task(T1, { list_id: L1 })] })),
      { ...emptyLocal, lists: [list(L1, '工作')] }, 'u1')
    expect(r.ok, JSON.stringify(r)).toBe(true)
  })

  it('关联行的代理键必须逐字等于 taskTagId(task,tag)：自己拼一个 id 拒收', () => {
    const doc = docOf({ lists: [list(L1, '工作')], tasks: [task(T1)], tags: [tag(G1, '家')], task_tags: [{ ...link(T1, G1), id: uuidv7() }] })
    const r = planImport(parseOk(doc), emptyLocal, 'u1')
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('不该通过')
    expect(r.errors.join('；')).toMatch(/关联/)
  })

  it('关联指向一个被跳过的标签（文件里那条是墓碑）→ 断链拒收', () => {
    const doc = docOf({
      lists: [list(L1, '工作')], tasks: [task(T1)],
      tags: [tag(G1, '家', { deleted_at: NOW })], task_tags: [link(T1, G1)],
    })
    const r = planImport(parseOk(doc), emptyLocal, 'u1')
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('不该通过')
    expect(r.errors.join('；')).toMatch(/标签/)
  })

  it('同一张表里出现两个相同 id → 整份拒收：文件自己就说不清哪一条是真的', () => {
    const doc = docOf({ lists: [list(L1, '甲'), list(L1, '乙')] })
    const r = planImport(parseOk(doc), emptyLocal, 'u1')
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('不该通过')
    expect(r.errors.join('；')).toMatch(/重复/)
  })
})

describe('行级规则只在 core 那一处：文件里的脏字段与坏列都进不了计划', () => {
  it('颜色不是 #rrggbb / 标题空 → 逐行判红并点名是第几条', () => {
    const doc = docOf({
      lists: [list(L1, '工作'), { ...list(L2, '坏颜色'), color: 'red' }],
      tasks: [{ ...task(T1, { list_id: L1 }), title: '   ' }],
    })
    const r = planImport(parseOk(doc), emptyLocal, 'u1')
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('不该通过')
    expect(r.errors.join('；')).toMatch(/颜色/)
    expect(r.errors.join('；')).toMatch(/标题/)
  })

  it('坏行超过三条只报前三条：一万行没人读，前三条才有人读', () => {
    const bad = Array.from({ length: 9 }, () => ({ ...list(uuidv7(), '坏'), color: 'nope' }))
    const r = planImport(parseOk(docOf({ lists: bad })), emptyLocal, 'u1')
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('不该通过')
    expect(r.errors).toHaveLength(3)
    expect(r.errors.join('；')).toMatch(/还有 6 条/)
  })

  it('文件里夹带的未知列与 __proto__ 那种键都进不了计划（计划里的行只有已登记列）', () => {
    const evil = JSON.parse(`{"lists":[{"id":"${L1}","user_id":"u1","rev":1,"client_updated_at":${NOW},"updated_at":${NOW},"deleted_at":null,"name":"工作","color":"#2563eb","icon":"list","sort_order":1,"archived_at":null,"__proto__":{"polluted":1},"evil":"x"}]}`) as Record<string, unknown[]>
    const doc = docOf(evil)
    const r = planImport(parseOk(doc), emptyLocal, 'u1')
    expect(r.ok, JSON.stringify(r)).toBe(true)
    if (!r.ok) return
    const row = r.plan.puts[0]!.row as unknown as Record<string, unknown>
    expect('evil' in row).toBe(false)
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype)
  })

  it('可省略的字段按 core 的缺省补齐（note/all_day/priority 都不许留 undefined）', () => {
    const bare = { id: T1, user_id: 'u1', client_updated_at: NOW, updated_at: NOW, deleted_at: null, list_id: L1, title: '只给了必填列' }
    const r = planImport(parseOk(docOf({ lists: [list(L1, '工作')], tasks: [bare] })), emptyLocal, 'u1')
    expect(r.ok, JSON.stringify(r)).toBe(true)
    if (!r.ok) return
    const row = r.plan.puts.find((p) => p.table === 'tasks')!.row as Task
    expect(row.note).toBe('')
    expect(row.all_day).toBe(true)
    expect(row.priority).toBe(0)
    expect(row.parent_id).toBeNull()
  })
})

describe('同名标签不合并（按 id 是唯一确定性口径），预告要把这件事说出来', () => {
  it('本机已有一个同名不同 id 的标签 → 文件那条照样新增，并数出 1 个同名未合并', () => {
    const local: LocalRows = { ...emptyLocal, tags: [tag(T2, '重要')] }
    const r = planImport(parseOk(docOf({ tags: [tag(G1, '重要')] })), local, 'u1')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.counts.fresh).toBe(1)
    expect(r.plan.counts.sameNameTags).toBe(1)
  })

  it('本机没有同名 → 一个都不报（不许把"新标签"报成"可能重复"）', () => {
    const r = planImport(parseOk(docOf({ tags: [tag(G1, '新标签')] })), emptyLocal, 'u1')
    expect(r.ok && r.plan.counts.sameNameTags).toBe(0)
  })
})

describe('预告要的读数', () => {
  it('after 是"落库之后本机有几条活行"，覆盖不改变条数、新增才改变', () => {
    const local: LocalRows = {
      tasks: [task(T1, { client_updated_at: EARLIER }), task(T2, { deleted_at: NOW, client_updated_at: NOW })],
      lists: [list(L1, '工作')], tags: [], taskTags: [],
    }
    const doc = docOf({ lists: [list(L1, '改名了', { client_updated_at: NOW })], tasks: [task(T1, { client_updated_at: LATER }), task(uuidv7(), { title: '全新的一条' })] })
    const r = planImport(parseOk(doc), local, 'u1')
    expect(r.ok, JSON.stringify(r)).toBe(true)
    if (!r.ok) return
    expect(r.plan.after.tasks).toBe(2)   // T1 覆盖（仍是 1 条）+ 新增 1 条；T2 是墓碑不算
    expect(r.plan.after.lists).toBe(1)
    expect(r.plan.counts.fresh).toBe(1)
    expect(r.plan.counts.overwrite).toBe(1)
  })
})

/**
 * 落库那一格（`stores/data.ts` 的 `applyImport`）。三格判据：
 * ① 一次 `adapter.tx` —— 中间有一行进不去就**整笔回滚**，先前那几行也不许留在库里；
 * ② 写完走 `reload()`，所以界面读数与计划一致，不靠"猜一份新 state"；
 * ③ 导入不新增任何写通道：一次网络请求都不发，推送仍然是引擎那一发。
 */
describe('装配层：一次事务，全有或全无', () => {
  beforeEach(async () => { await loginAndBootstrap('u1') })

  it('计划落进去之后读数看得到，脏队列条数等于计划条数，归属与 rev 都被改写', async () => {
    const back = uuidv7()
    const r = planImport(parseOk(docOf({ lists: [list(L1, '工作')], tasks: [task(back, { title: '导入回来的' })] })), emptyLocal, 'u1')
    expect(r.ok, JSON.stringify(r)).toBe(true)
    if (!r.ok) return
    expect(await applyImport(r.plan)).toBe(2)

    expect(must(state.tasks.find((t) => t.id === back), '落库的那条任务').title).toBe('导入回来的')
    const a = await ensureAdapter('u1')
    expect((await a.listDirty()).map((d) => d.table).sort()).toEqual(['lists', 'tasks'])
    const stored = must(await a.get<Task>('tasks', back), '库里的任务行')
    expect(stored.user_id).toBe('u1')
    expect(stored.rev, '本机没有它的服务器版本，rev 必须归 0 等服务器重新分配').toBe(0)
  })

  it('中间有一行写不进去 → 整笔回滚：先前那几行也不许留在库里、读数也不许改', async () => {
    const first = uuidv7()
    const second = uuidv7()
    const r = planImport(parseOk(docOf({ tasks: [task(first, { title: '第一条' }), task(second, { title: '第二条' })] })),
      { ...emptyLocal, lists: [list(L1, '工作')] }, 'u1')
    expect(r.ok, JSON.stringify(r)).toBe(true)
    if (!r.ok) return
    const poisoned = {
      ...r.plan,
      puts: r.plan.puts.map((p, i): { table: SyncedTable; row: Row } =>
        i === 1 ? { ...p, row: { ...p.row, evil: 'x' } as unknown as Row } : p),
    }

    await expect(applyImport(poisoned)).rejects.toThrow(/没有列 evil/)
    const a = await ensureAdapter('u1')
    expect(await a.get('tasks', first), '第二条被拒不该把第一条也落下').toBeUndefined()
    expect(await a.get('tasks', second)).toBeUndefined()
    expect(state.tasks, '失败那一发不许改界面读数').toEqual([])
    expect(await a.listDirty(), '回滚之后待推送队列该是空的').toEqual([])
  })

  it('导入不新增写通道：一次网络请求都不发', async () => {
    const net = stubFetch(async () => new Response('{}', { status: 200 }))
    try {
      const r = planImport(parseOk(docOf({ lists: [list(L1, '工作')] })), emptyLocal, 'u1')
      expect(r.ok).toBe(true)
      if (!r.ok) return
      await applyImport(r.plan)
    } finally { net.restore() }
    expect(net.calls, '推送归引擎那一发，导入这一格不该自己发请求').toEqual([])
  })
})

/**
 * 界面那一格（`SettingsView`）。四格判据按 §12.2 的顺序排：
 * 预告先出现、确认之前库里一条都没多、取消那条什么都不动、坏文件只留一句中文。
 * 最后一条钉的是"选完就把 `<input>` 清空"——不清的话同一个文件第二次选根本不触发 `change`，
 * 而用户看到的现场是"点了没反应"。
 */
describe('设置页那一格：先预告，后落库', () => {
  let restore: (() => void) | null = null
  let w: VueWrapper | null = null

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 12; i += 1) {
      await flushPromises()
      await new Promise((resolve) => { setTimeout(resolve, 0) })
    }
  }

  beforeEach(async () => {
    await loginAndBootstrap('u1')
    // 设置页挂载就打一发 /api/me（用量那一格），不给桩就是 unhandled 与一句载入失败。
    restore = stubFetch(async () => new Response(JSON.stringify({
      user: { id: 'u1', username: 'tester', role: 'user', timezone: 'UTC' },
      usage: { tasks: 0, lists: 0, tags: 0, quota: { tasks: 20000, lists: 1000, tags: 500 } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })).restore
    w = null
  })

  afterEach(() => {
    w?.unmount()
    w = null
    restore?.()
    restore = null
    document.body.replaceChildren()
  })

  const openSettings = async (): Promise<VueWrapper> => {
    const router = createAppRouter(createMemoryHistory())
    await router.push('/settings')
    const shell = mount(AppShell, { global: { plugins: [router] }, attachTo: document.body })
    await settle()
    expect(shell.findComponent(SettingsView).exists(), '设置页没挂上').toBe(true)
    w = shell
    return shell
  }

  /** 把一段文本当成"用户选中的那个文件"喂进 `<input type="file">`：jsdom 里 `files` 只能这么换上去。 */
  const pickFile = async (shell: VueWrapper, text: string): Promise<void> => {
    const box = shell.find('[data-field="import-file"]')
    const el = box.element as HTMLInputElement
    Object.defineProperty(el, 'files', { value: [new File([text], 'backup.json', { type: 'application/json' })], configurable: true })
    await box.trigger('change')
    await settle()
  }

  it('选一份合法文件 → 预告出现，而此刻库里一条都没多', async () => {
    const shell = await openSettings()
    await pickFile(shell, JSON.stringify(docOf({ lists: [list(L1, '工作')], tasks: [task(T1, { title: '回来的那条' })] })))

    const preview = shell.find('[data-test="import-preview"]')
    expect(preview.exists(), '预告没出来').toBe(true)
    expect(preview.text()).toContain('2')
    expect(state.tasks).toHaveLength(0)
    const a = await ensureAdapter('u1')
    expect(await a.listDirty(), '确认之前一行都不许写库').toEqual([])
    expect(shell.find('[data-test="import-note"]').exists(), '还没导入，不该有那句"已导入"').toBe(false)
  })

  it('点确认 → 读数与脏队列都跟上，界面报出导入了几行', async () => {
    const shell = await openSettings()
    await pickFile(shell, JSON.stringify(docOf({ lists: [list(L1, '工作')], tasks: [task(T1, { title: '回来的那条' })] })))
    await shell.find('[data-action="confirm-import"]').trigger('click')
    await settle()

    expect(must(state.tasks.find((t) => t.id === T1), '落库的那条任务').title).toBe('回来的那条')
    const a = await ensureAdapter('u1')
    expect(await a.listDirty(), '落库的行都要进待推送队列').toHaveLength(2)
    expect(shell.find('[data-test="import-note"]').text()).toMatch(/已导入 2 行/)
    expect(shell.find('[data-test="import-preview"]').exists(), '导入完预告该收起来，不许再点一次').toBe(false)
  })

  it('点取消 → 什么都不动', async () => {
    const shell = await openSettings()
    await pickFile(shell, JSON.stringify(docOf({ lists: [list(L1, '工作')], tasks: [task(T1)] })))
    await shell.find('[data-action="cancel-import"]').trigger('click')
    await settle()

    expect(shell.find('[data-test="import-preview"]').exists()).toBe(false)
    expect(state.tasks).toHaveLength(0)
    expect(state.lists).toHaveLength(0)
    const a = await ensureAdapter('u1')
    expect(await a.listDirty()).toEqual([])
  })

  it('坏文件：一句中文说清为什么，既不预告也不写', async () => {
    const shell = await openSettings()
    await pickFile(shell, '{这不是 JSON')
    const err = shell.find('[data-test="import-error"]')
    expect(err.exists(), '没有给那句中文').toBe(true)
    expect(err.text()).toMatch(/JSON/)
    expect(shell.find('[data-test="import-preview"]').exists()).toBe(false)
    const a = await ensureAdapter('u1')
    expect(await a.listDirty()).toEqual([])
  })

  it('本机那份更新时只报"跳过"，一行都不写', async () => {
    // 把测试钟拨到"文件里那些行"的时间戳之后：本机写的这两条比文件新。
    installClock(NOW + 600_000)
    await addList('工作')
    const localList = must(state.lists[0], '清单')
    await addTask({ title: '本机改过的', list_id: localList.id })
    const localTask = must(state.tasks[0], '任务')
    const a = await ensureAdapter('u1')
    // 前置：把上面两笔写入推平，脏队列从这里开始只该由导入改动。
    await a.markClean('lists', [localList.id])
    await a.markClean('tasks', [localTask.id])

    const text = JSON.stringify(docOf({
      lists: [list(localList.id, '文件里的旧名', { client_updated_at: NOW })],
      tasks: [task(localTask.id, { title: '文件里的旧标题', client_updated_at: NOW, list_id: localList.id })],
    }))
    const shell = await openSettings()
    await pickFile(shell, text)

    const preview = shell.find('[data-test="import-preview"]')
    expect(preview.exists(), '全跳过也是一件值得说出来的事，预告该在').toBe(true)
    expect(preview.text()).toContain('写 0 行')
    expect(preview.text()).toContain('跳过 2')
    expect(await a.listDirty(), '全跳过的一发不该留下任何待推送的行').toEqual([])
    expect(must(state.tasks.find((t) => t.id === localTask.id), '本机那条任务').title).toBe('本机改过的')
  })

  it('同一个文件再选一次仍然出得了预告（选完就把 input 清空了）', async () => {
    const shell = await openSettings()
    const text = JSON.stringify(docOf({ lists: [list(L1, '工作')] }))
    await pickFile(shell, text)
    const el = shell.find('[data-field="import-file"]').element as HTMLInputElement
    expect(el.value, '选完没清空：同一个文件第二次选不触发 change，现场就是"点了没反应"').toBe('')

    await shell.find('[data-action="cancel-import"]').trigger('click')
    await settle()
    await pickFile(shell, text)
    expect(shell.find('[data-test="import-preview"]').exists(), '第二次选同一份文件没出预告').toBe(true)
  })
})
