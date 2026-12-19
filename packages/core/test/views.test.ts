import { describe, it, expect } from 'vitest'
import {
  buildTree, childrenOf, completedToday, inboxTasks, overdueTasks, searchTasks, sidebarCounts,
  sortTasks, tasksInList, tasksWithTag, todayTasks, trashTasks,
  type ViewInput, type TaskNode,
} from '../src/views.js'
import type { List, Tag, Task, TaskTag } from '../src/types.js'

// 机器时区就是 Asia/Shanghai（time.test.ts 同一条前提），所以"日界按传入 tz 算"只能用
// 上海以外的时区取证：写死机器时区的实现会在纽约/加尔各答那两行露馅。
const TZ = 'Asia/Shanghai'
const NOW = Date.UTC(2026, 8, 30, 4) // 上海 09-30 12:00
const HOUR = 3600_000
const DAY_START = Date.UTC(2026, 8, 29, 16) // 上海 09-30 00:00
const DAY_END = Date.UTC(2026, 8, 30, 16)   // 上海 10-01 00:00，半开区间右端
const L = '00000000-0000-7000-8000-000000000001'
const L2 = '00000000-0000-7000-8000-000000000002'

const mk = (id: string, over: Partial<Task> = {}): Task => ({
  id, user_id: 'u', rev: 0, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  list_id: L, parent_id: null, title: `T${id}`, note: '', due_at: null, all_day: true,
  priority: 0, done_at: null, sort_order: 1024, repeat_rule: null, repeat_from: null, ...over,
})
const list = (id: string, over: Partial<List> = {}): List => ({
  id, user_id: 'u', rev: 0, client_updated_at: NOW, updated_at: NOW, deleted_at: null,
  name: `清单${id}`, color: '#3366ff', icon: 'list', sort_order: 0, archived_at: null, ...over,
})
const tag = (id: string, name: string): Tag => ({
  id, user_id: 'u', rev: 0, client_updated_at: NOW, updated_at: NOW, deleted_at: null, name, color: '#ff0000',
})
// 关联行是真 TaskTag，不用 as any / as unknown as 造（项目禁 any，且伪造行会让测试以为"字段可有可无"）
const link = (id: string, task_id: string, tag_id: string, over: Partial<TaskTag> = {}): TaskTag => ({
  id, user_id: 'u', rev: 0, client_updated_at: NOW, updated_at: NOW, deleted_at: null, task_id, tag_id, ...over,
})
const base = (over: Partial<ViewInput> = {}): ViewInput => ({ tasks: [], lists: [], tags: [], taskTags: [], now: NOW, tz: TZ, ...over })
const ids = (ts: Task[]): string[] => ts.map((t) => t.id)

describe('todayTasks', () => {
  it('今日到期 + 逾期未完 都在，已完成不混进来', () => {
    const v = base({ tasks: [
      mk('a', { due_at: Date.UTC(2026, 8, 30, 3) }),              // 今日 11:00 CST
      mk('b', { due_at: Date.UTC(2026, 8, 28, 3) }),              // 逾期
      mk('c', { due_at: Date.UTC(2026, 8, 30, 3), done_at: NOW }), // 今日完成
      mk('d'),                                                   // 无截止日 → 不在今日
    ] })
    expect(ids(todayTasks(v))).toEqual(['b', 'a'])
    expect(ids(completedToday(v))).toEqual(['c'])
  })

  it('子任务出现在今日视图，但徽章只数根任务', () => {
    const v = base({ tasks: [
      mk('p', { due_at: Date.UTC(2026, 8, 30, 3) }),
      mk('s', { parent_id: 'p', due_at: Date.UTC(2026, 8, 30, 3) }),
    ] })
    expect(ids(todayTasks(v)).sort()).toEqual(['p', 's'])
    expect(sidebarCounts(v).today).toBe(1)
  })

  it('一个父任务带 5 个子任务，今日列 6 行、徽章仍是 1', () => {
    const due = Date.UTC(2026, 8, 30, 3)
    const v = base({ tasks: [
      mk('p', { due_at: due, sort_order: 50 }),
      ...[1, 2, 3, 4, 5].map((i) => mk(`c${i}`, { parent_id: 'p', due_at: due, sort_order: i * 100 })),
    ] })
    expect(ids(todayTasks(v))).toEqual(['p', 'c1', 'c2', 'c3', 'c4', 'c5'])
    expect(sidebarCounts(v).today).toBe(1)
  })

  it('已删除的任务任何非回收站视图都看不到', () => {
    const v = base({ tasks: [mk('x', { deleted_at: NOW, due_at: Date.UTC(2026, 8, 30, 3) })] })
    expect(todayTasks(v)).toHaveLength(0)
    expect(sidebarCounts(v).today).toBe(0)
    expect(ids(trashTasks(v))).toEqual(['x'])
  })

  it('今日区间是 [00:00, 次日 00:00) 半开：右端点那天不算今天', () => {
    const v = base({ tasks: [
      mk('atStart', { due_at: DAY_START }),
      mk('justBeforeEnd', { due_at: DAY_END - 1 }),
      mk('atEnd', { due_at: DAY_END }),
      mk('justBeforeStart', { due_at: DAY_START - 1 }),
    ] })
    expect(ids(todayTasks(v))).toEqual(['justBeforeStart', 'atStart', 'justBeforeEnd'])
    expect(ids(overdueTasks(v))).toEqual(['justBeforeStart'])
    expect(sidebarCounts(v).today).toBe(3)
  })

  it('日界一律按传入 tz 算，不按机器时区（同一批时刻换个时区归属就换）', () => {
    const e1 = mk('e1', { due_at: Date.UTC(2026, 8, 30, 2) })  // 纽约 09-29 22:00 / 上海 09-30 10:00
    const e2 = mk('e2', { due_at: Date.UTC(2026, 8, 30, 22) }) // 纽约 09-30 18:00 / 上海 10-01 06:00
    const zones = ['Asia/Shanghai', 'America/New_York', 'Asia/Kolkata'] as const
    // 今日列表本身含逾期段：纽约那行 e1 是逾期、e2 是今日；上海与加尔各答只剩 e1，e2 已是"明天"。
    expect(zones.map((z) => ids(todayTasks(base({ tz: z, tasks: [e1, e2] }))))).toEqual([['e1'], ['e1', 'e2'], ['e1']])
    expect(zones.map((z) => ids(overdueTasks(base({ tz: z, tasks: [e1, e2] }))))).toEqual([[], ['e1'], []])
    expect(zones.map((z) => sidebarCounts(base({ tz: z, tasks: [e1, e2] })).today)).toEqual([1, 2, 1])
  })

  it('今天但已过点：留在 todayTasks，不进 overdueTasks（与 time.ts 的 tone:today 口径一致）', () => {
    const v = base({ tasks: [mk('past', { due_at: NOW - HOUR })] })
    expect(ids(todayTasks(v))).toEqual(['past'])
    expect(overdueTasks(v)).toEqual([])
    expect(sidebarCounts(v).today).toBe(1)
  })

  it('逾期与今日到期混排仍按 sortTasks：优先级降 → due 升', () => {
    const v = base({ tasks: [
      mk('hi-overdue', { due_at: Date.UTC(2026, 8, 1, 3), priority: 3 }),
      mk('lo-overdue', { due_at: Date.UTC(2026, 8, 2, 3), priority: 0 }),
      mk('lo-today', { due_at: Date.UTC(2026, 8, 30, 3), priority: 0 }),
    ] })
    expect(ids(todayTasks(v))).toEqual(['hi-overdue', 'lo-overdue', 'lo-today'])
  })
})

describe('overdueTasks', () => {
  it('严格早于今日 00:00 且未完成', () => {
    const v = base({ tasks: [mk('y', { due_at: Date.UTC(2026, 8, 29, 15) })] }) // 上海 09-29 23:00
    expect(ids(overdueTasks(v))).toEqual(['y'])
  })
  it('逾期但已完成 → 既不在 overdue 也不在 today', () => {
    const v = base({ tasks: [mk('y', { due_at: Date.UTC(2026, 8, 20, 3), done_at: Date.UTC(2026, 8, 21, 3) })] })
    expect(overdueTasks(v)).toEqual([])
    expect(todayTasks(v)).toEqual([])
    expect(completedToday(v)).toEqual([]) // 完成日不在今日
  })
  it('逾期子任务也出现在 overdueTasks', () => {
    const v = base({ tasks: [
      mk('p', { due_at: Date.UTC(2026, 9, 5, 3) }),
      mk('s', { parent_id: 'p', due_at: Date.UTC(2026, 8, 20, 3) }),
    ] })
    expect(ids(overdueTasks(v))).toEqual(['s'])
    expect(sidebarCounts(v).today).toBe(0) // 根任务还没到期，徽章不跟着子任务涨
  })
})

describe('completedToday', () => {
  it('只给今日完成的行，按 done_at 倒序；昨日/区间外/墓碑都不算', () => {
    const v = base({ tasks: [
      mk('later', { done_at: NOW }),
      mk('earlier', { done_at: NOW - 2 * HOUR }),
      mk('yesterday', { done_at: DAY_START - 1 }),
      mk('tomorrow', { done_at: DAY_END }),
      mk('dead', { done_at: NOW, deleted_at: NOW }),
      mk('undone'),
    ] })
    expect(ids(completedToday(v))).toEqual(['later', 'earlier'])
  })
  it('不看 due_at：无截止日、或截止日在未来也能今日完成；子任务同样列出', () => {
    const v = base({ tasks: [
      mk('no-due', { done_at: NOW }),
      mk('future-due', { due_at: Date.UTC(2026, 9, 9, 3), done_at: NOW - HOUR }),
      mk('p', { due_at: Date.UTC(2026, 8, 30, 3) }),
      mk('s', { parent_id: 'p', done_at: NOW - HOUR }),
    ] })
    expect(ids(completedToday(v))).toEqual(['no-due', 'future-due', 's']) // done_at 倒序，同刻按原顺序
    expect(ids(todayTasks(v))).toEqual(['p'])
  })
})

describe('inboxTasks', () => {
  it('无清单归属或清单已归档时进收集箱', () => {
    const v = base({
      tasks: [mk('a', { list_id: 'ghost' }), mk('b', { list_id: L2 }), mk('c', { list_id: L })],
      lists: [list(L), list(L2, { archived_at: NOW })],
    })
    expect(ids(inboxTasks(v))).toEqual(['a', 'b'])
  })
  it('收集箱不列子任务', () => {
    const v = base({ tasks: [mk('p', { list_id: 'ghost' }), mk('s', { list_id: 'ghost', parent_id: 'p' })], lists: [] })
    expect(ids(inboxTasks(v))).toEqual(['p'])
  })
  it('清单行被删（墓碑）也算无归属', () => {
    const v = base({ tasks: [mk('a', { list_id: L })], lists: [list(L, { deleted_at: NOW })] })
    expect(ids(inboxTasks(v))).toEqual(['a'])
    expect(sidebarCounts(v).inbox).toBe(1)
  })
  it('已完成与已删除都不进收集箱', () => {
    const v = base({
      tasks: [mk('done', { list_id: 'ghost', done_at: NOW }), mk('dead', { list_id: 'ghost', deleted_at: NOW })],
      lists: [],
    })
    expect(inboxTasks(v)).toEqual([])
    expect(sidebarCounts(v).inbox).toBe(0)
  })
})

describe('tasksInList / tasksWithTag', () => {
  it('按清单过滤排除已删已完', () => {
    const v = base({ tasks: [mk('a'), mk('b', { list_id: L2 }), mk('c', { done_at: NOW }), mk('d', { deleted_at: NOW })], lists: [list(L)] })
    expect(ids(tasksInList(v, L))).toEqual(['a'])
  })
  it('清单视图带子任务（父任务下钻在 buildTree 里做）', () => {
    const v = base({ tasks: [mk('p'), mk('s', { parent_id: 'p', sort_order: 10 })], lists: [list(L)] })
    expect(ids(tasksInList(v, L))).toEqual(['s', 'p'])
  })
  it('按标签过滤走 task_tags 关联', () => {
    const v = base({
      tasks: [mk('a'), mk('b')], tags: [tag('g1', '重要')],
      taskTags: [link('tt1', 'a', 'g1')],
    })
    expect(ids(tasksWithTag(v, 'g1'))).toEqual(['a'])
  })
  it('关联行自己成了墓碑就不再命中，标签不存在的任务也不炸', () => {
    const v = base({
      tasks: [mk('a'), mk('b')], tags: [tag('g1', '重要')],
      taskTags: [link('tt1', 'a', 'g1'), link('tt2', 'b', 'g1', { deleted_at: NOW })],
    })
    expect(ids(tasksWithTag(v, 'g1'))).toEqual(['a'])
    expect(tasksWithTag(v, 'no-such-tag')).toEqual([])
  })
  it('标签视图不给已完成/已删除的行', () => {
    const v = base({
      tasks: [mk('done', { done_at: NOW }), mk('dead', { deleted_at: NOW }), mk('live')],
      tags: [tag('g1', '重要')],
      taskTags: [link('t1', 'done', 'g1'), link('t2', 'dead', 'g1'), link('t3', 'live', 'g1')],
    })
    expect(ids(tasksWithTag(v, 'g1'))).toEqual(['live'])
  })
})

describe('childrenOf', () => {
  it('按 sortTasks 给子任务：已删除的不给，已完成的仍给（要划掉显示）', () => {
    const v = base({ tasks: [
      mk('p'),
      mk('c2', { parent_id: 'p', sort_order: 300 }),
      mk('c1', { parent_id: 'p', priority: 4 }),
      mk('c3', { parent_id: 'p', sort_order: 100, done_at: NOW }),
      mk('c4', { parent_id: 'p', sort_order: 50, deleted_at: NOW }),
      mk('other', { parent_id: 'q' }),
    ] })
    expect(ids(childrenOf(v, 'p'))).toEqual(['c1', 'c3', 'c2'])
    expect(childrenOf(v, 'nobody')).toEqual([])
  })
})

describe('buildTree', () => {
  it('两层嵌套，子任务挂在父下', () => {
    const v = base({ tasks: [mk('p'), mk('c1', { parent_id: 'p' }), mk('c2', { parent_id: 'p' })] })
    const tree: TaskNode[] = buildTree(v, v.tasks)
    expect(tree).toHaveLength(1)
    expect(ids(tree[0]!.children)).toEqual(['c1', 'c2'])
  })
  it('父任务被删除时子任务上浮为根，不丢', () => {
    const v = base({ tasks: [mk('p', { deleted_at: NOW }), mk('c1', { parent_id: 'p' })] })
    const roots = v.tasks.filter((t) => !t.deleted_at)
    expect(ids(buildTree(v, roots))).toEqual(['c1'])
    // 预筛与不预筛必须给同一棵树：过滤是 buildTree 自己的事，不是调用方的礼数
    expect(ids(buildTree(v, v.tasks))).toEqual(['c1'])
  })
  it('不靠调用方预筛：整批未过滤的 tasks 直接传，墓碑父既不成根也不挂子', () => {
    const v = base({ tasks: [
      mk('p-dead', { deleted_at: NOW }),          // 墓碑父：既不能当根出现，也不能把 c1 吞进去
      mk('c1', { parent_id: 'p-dead' }),
      mk('p-live'),
      mk('c-dead', { parent_id: 'p-live', deleted_at: NOW }), // 墓碑子：不该挂在活父下面
      mk('c2', { parent_id: 'p-live' }),
    ] })
    const tree = buildTree(v, v.tasks) // 故意传 v.tasks 本身，一行的没滤
    const flat = (ns: TaskNode[]): string[] => ns.flatMap((n) => [n.id, ...flat(n.children)])
    expect(ids(tree)).toEqual(['c1', 'p-live']) // c1 上浮成根，墓碑父压根不出现
    expect(flat(tree).sort()).toEqual(['c1', 'c2', 'p-live'])
    expect(tree.find((t) => t.id === 'p-live')!.children.map((c) => c.id)).toEqual(['c2'])
    // 与视图口径对齐：树里出现的行恰好是 trashTasks 之外的那些
    expect(flat(tree).sort()).toEqual(v.tasks.filter((t) => t.deleted_at === null).map((t) => t.id).sort())
  })
  it('父任务压根不在传进来的 roots 里时，子任务也上浮为根（今日视图只给了部分行）', () => {
    const v = base({ tasks: [
      mk('p', { due_at: Date.UTC(2026, 9, 9, 3) }),
      mk('c', { parent_id: 'p', due_at: Date.UTC(2026, 8, 30, 3) }),
      mk('z', { due_at: Date.UTC(2026, 8, 30, 4) }),
    ] })
    const tree = buildTree(v, todayTasks(v))
    // 上浮出来的 c 仍按它在 roots 里的位置排，不许被补到末尾
    expect(ids(tree)).toEqual(['c', 'z'])
    expect(tree[0]!.children).toEqual([])
  })
  it('递归不止两层：孙子挂在儿下面，一个行也不重复也不丢', () => {
    const v = base({ tasks: [mk('p'), mk('c', { parent_id: 'p' }), mk('g', { parent_id: 'c' }), mk('g2', { parent_id: 'c' })] })
    const tree = buildTree(v, v.tasks)
    expect(ids(tree)).toEqual(['p'])
    expect(ids(tree[0]!.children)).toEqual(['c'])
    expect(ids(tree[0]!.children[0]!.children)).toEqual(['g', 'g2'])
    const flat = (ns: TaskNode[]): string[] => ns.flatMap((n) => [n.id, ...flat(n.children)])
    expect(flat(tree).sort()).toEqual(['c', 'g', 'g2', 'p'])
  })
  it('parent_id 自指或互为父亲（脏导入数据）：一行都不凭空消失，也不产出自引用对象', () => {
    const vSelf = base({ tasks: [mk('s', { parent_id: 's' })] })
    expect(ids(buildTree(vSelf, vSelf.tasks))).toEqual(['s'])

    const vLoop = base({ tasks: [mk('a', { parent_id: 'b' }), mk('b', { parent_id: 'a' })] })
    const tree = buildTree(vLoop, vLoop.tasks)
    const flat = (ns: TaskNode[]): string[] => ns.flatMap((n) => [n.id, ...flat(n.children)])
    expect(flat(tree).sort()).toEqual(['a', 'b'])
    // 三端要把状态序列化出去（桌面小组件 / 调试日志），环型 children 会直接把它挂住
    expect(() => JSON.stringify(tree)).not.toThrow()
  })
  it('节点是浅拷贝：改树里的标题不污染入参行', () => {
    const v = base({ tasks: [mk('p'), mk('c', { parent_id: 'p' })] })
    const tree = buildTree(v, v.tasks)
    tree[0]!.title = 'mutated'
    tree[0]!.children.push({ ...mk('ghost'), children: [] })
    expect(v.tasks.find((t) => t.id === 'p')!.title).toBe('Tp')
    expect(v.tasks).toHaveLength(2)
    expect(ids(childrenOf(v, 'p'))).toEqual(['c']) // 塞进树里的假节点没有回流到别的视图
  })
  it('不重排传进来的 roots：同级顺序沿用入参顺序（要什么顺序就先排好再传）', () => {
    const v = base({ tasks: [
      mk('p2'),
      mk('c-low', { parent_id: 'p2', priority: 1 }),
      mk('c-high', { parent_id: 'p2', priority: 4 }),
      mk('p1'),
    ] })
    const tree = buildTree(v, v.tasks)
    expect(ids(tree)).toEqual(['p2', 'p1'])
    expect(ids(tree[0]!.children)).toEqual(['c-low', 'c-high']) // 喂已排序的数组即可，buildTree 不再排一次
  })
})

describe('searchTasks', () => {
  it('标题与备注都命中，大小写不敏感，空串返回空', () => {
    const v = base({ tasks: [mk('a', { title: 'Fix Bug', note: '' }), mk('b', { title: 'x', note: '修 登录 超时' })] })
    expect(ids(searchTasks(v, 'fix'))).toEqual(['a'])
    expect(ids(searchTasks(v, '登录'))).toEqual(['b'])
    expect(searchTasks(v, '   ')).toEqual([])
  })
  it('两边都归一大小写，首尾空格按 trim 后匹配', () => {
    const v = base({ tasks: [mk('a', { title: 'x', note: 'LOGIN timeout' }), mk('b', { title: '另一条' })] })
    expect(ids(searchTasks(v, 'login'))).toEqual(['a'])
    expect(ids(searchTasks(v, '  LOG  '))).toEqual(['a'])
    expect(searchTasks(v, '')).toEqual([])
  })
  it('只挡墓碑不挡已完成（控制器裁决，别当漏滤修掉），命中仍按 sortTasks 排', () => {
    // 规则原文（brief 规则块的例外条）：找旧任务时必须能找到它，所以 searchTasks 不排除 done_at。
    // UI 想把已完成滤掉就在调用方加显式选项，不要改这里的默认值。
    // 这条用例的 'done' 就是裁决本身：谁把过滤换成 live（顺手滤掉已完成），这里立刻翻红。
    const v = base({ tasks: [
      mk('dead', { title: 'fix dead', deleted_at: NOW }),
      mk('done', { title: 'fix done', done_at: NOW }),
      mk('hi', { title: 'fix hi', priority: 4 }),
      mk('lo', { title: 'fix lo' }),
    ] })
    expect(ids(searchTasks(v, 'fix'))).toEqual(['hi', 'done', 'lo'])
    expect(ids(searchTasks(v, 'fix'))).toContain('done') // 已完成可搜到
    expect(ids(searchTasks(v, 'fix'))).not.toContain('dead') // 墓碑不可搜到
  })
})

describe('sidebarCounts', () => {
  it('一次遍历给出 today/inbox/每个清单/每个标签/回收站', () => {
    const v = base({
      tasks: [mk('a', { due_at: Date.UTC(2026, 8, 30, 3) }), mk('b', { list_id: 'ghost' }), mk('c', { deleted_at: Date.UTC(2026, 8, 30) })],
      lists: [list(L)], tags: [tag('g1', '重要')],
      taskTags: [link('tt1', 'a', 'g1')],
    })
    const c = sidebarCounts(v)
    expect(c.today).toBe(1)
    expect(c.inbox).toBe(1)
    expect(c.lists[L]).toBe(1)
    expect(c.tags.g1).toBe(1)
    expect(c.trash).toBe(1)
  })

  it('混合数据一次给全：徽章数字与视图函数逐条对齐，不许分叉', () => {
    const v = base({
      tasks: [
        mk('root-today', { due_at: Date.UTC(2026, 8, 30, 3), priority: 2 }),
        mk('sub-today', { parent_id: 'root-today', due_at: Date.UTC(2026, 8, 30, 2) }),
        mk('root-overdue', { due_at: Date.UTC(2026, 8, 20, 3) }),
        mk('root-future', { due_at: Date.UTC(2026, 9, 5, 3) }),
        mk('root-none'),
        mk('root-done', { due_at: Date.UTC(2026, 8, 30, 3), done_at: NOW }),
        mk('root-deleted', { deleted_at: NOW }),
        mk('root-inbox', { list_id: L2, due_at: Date.UTC(2026, 8, 30, 3) }),
        mk('sub-inbox', { list_id: L2, parent_id: 'root-inbox', due_at: Date.UTC(2026, 8, 30, 1) }),
      ],
      lists: [list(L), list(L2, { archived_at: NOW })],
      tags: [tag('g1', '重要'), tag('g2', '归档里删掉的')],
      taskTags: [
        link('tt1', 'root-today', 'g1'), link('tt2', 'sub-today', 'g1'),
        link('tt3', 'root-done', 'g1'), link('tt4', 'root-deleted', 'g2'),
        link('tt5', 'root-none', 'g1', { deleted_at: NOW }),
        // 重复的 (task_id, tag_id)：徽章按对去重，不会因为它变成 3（详见下面那条专门用例）
        link('tt6', 'root-today', 'g1', { rev: 7, client_updated_at: NOW - 1000 }),
      ],
    })
    expect(sidebarCounts(v)).toEqual({ today: 3, inbox: 1, lists: { [L]: 5 }, tags: { g1: 2 }, trash: 1 })
    expect(ids(todayTasks(v))).toEqual(['root-today', 'root-overdue', 'sub-inbox', 'sub-today', 'root-inbox'])
    expect(ids(completedToday(v))).toEqual(['root-done'])
    expect(sidebarCounts(v).today).toBe(todayTasks(v).filter((t) => t.parent_id === null).length)
    expect(sidebarCounts(v).inbox).toBe(inboxTasks(v).length)
    expect(sidebarCounts(v).lists[L]).toBe(tasksInList(v, L).length)
    expect(sidebarCounts(v).tags.g1).toBe(tasksWithTag(v, 'g1').length)
    expect(sidebarCounts(v).trash).toBe(trashTasks(v).length)
    expect(sidebarCounts(v).tags.g2).toBeUndefined() // 只剩墓碑关联 / 墓碑任务身上的标签不占键
  })

  it('重复的 (task_id, tag_id) 关联行只算一次：徽章与 tasksWithTag 对任何多重集都相等', () => {
    // 客户端 schema 对 (task_id, tag_id) 没有唯一约束：两台设备各自给同一任务打同一个标签，
    // 在 LWW 收敛之前就是两条 id 不同、字段相同的 live 关联行。徽章必须按 (任务, 标签) 去重，
    // 否则读列表是 1 行、侧栏徽章写 2，函数注释里"徽章与视图互校"那条就成了空话。
    const v = base({
      tasks: [mk('a'), mk('b')], lists: [list(L)], tags: [tag('g1', '重要'), tag('g2', '次要')],
      taskTags: [
        link('tt-a-phone', 'a', 'g1'),
        link('tt-a-pc', 'a', 'g1', { rev: 3, client_updated_at: NOW - 5000 }),   // 同一对，另一台设备
        link('tt-a-watch', 'a', 'g1', { rev: 9, client_updated_at: NOW - 1000 }), // 同一对，第三台
        link('tt-b-phone', 'b', 'g1'),
        link('tt-a-g2', 'a', 'g2'),                                              // 同一任务另一个标签：各算一次
      ],
    })
    expect(ids(tasksWithTag(v, 'g1'))).toEqual(['a', 'b'])
    const c = sidebarCounts(v)
    expect(c.tags.g1).toBe(tasksWithTag(v, 'g1').length)
    expect(c.tags.g1).toBe(2) // 不是 4：三条重复的 (a,g1) 合成一个 a
    expect(c.tags.g2).toBe(1)
    expect(c.lists[L]).toBe(tasksInList(v, L).length)
    expect(c).toEqual({ today: 0, inbox: 0, lists: { [L]: 2 }, tags: { g1: 2, g2: 1 }, trash: 0 })
  })

  it('空库给全零而不是崩', () => {
    expect(sidebarCounts(base())).toEqual({ today: 0, inbox: 0, lists: {}, tags: {}, trash: 0 })
  })
})

describe('trashTasks', () => {
  it('只给墓碑行，按 deleted_at 倒序', () => {
    const v = base({ tasks: [
      mk('old', { deleted_at: Date.UTC(2026, 8, 20) }),
      mk('new', { deleted_at: Date.UTC(2026, 8, 30) }),
      mk('mid', { deleted_at: Date.UTC(2026, 8, 25) }),
      mk('alive'),
      mk('done', { done_at: NOW }),
    ] })
    expect(ids(trashTasks(v))).toEqual(['new', 'mid', 'old'])
  })
  it('既完成又删除：只出现在回收站，其余视图与徽章全为零', () => {
    const v = base({ tasks: [mk('x', { due_at: Date.UTC(2026, 8, 30, 3), done_at: NOW - 1, deleted_at: NOW })] })
    expect(ids(trashTasks(v))).toEqual(['x'])
    expect(todayTasks(v)).toEqual([])
    expect(overdueTasks(v)).toEqual([])
    expect(completedToday(v)).toEqual([])
    expect(inboxTasks(v)).toEqual([])
    expect(tasksInList(v, L)).toEqual([])
    expect(searchTasks(v, 'x')).toEqual([])
    expect(sidebarCounts(v)).toEqual({ today: 0, inbox: 0, lists: {}, tags: {}, trash: 1 })
  })
})

describe('sortTasks', () => {
  it('优先级高的在前，同优先级近截止在前，无截止最后', () => {
    const a = mk('a', { priority: 1 })
    const b = mk('b', { priority: 4 })
    const c = mk('c', { priority: 4, due_at: 100 })
    const d = mk('d', { priority: 0 })
    expect([a, b, c, d].sort(sortTasks).map((t) => t.id)).toEqual(['c', 'b', 'a', 'd'])
  })
  it('五档优先级严格 4 > 3 > 2 > 1 > 0', () => {
    const ts = ([0, 1, 2, 3, 4] as const).map((p) => mk(`p${p}`, { priority: p }))
    expect([...ts].sort(sortTasks).map((t) => t.id)).toEqual(['p4', 'p3', 'p2', 'p1', 'p0'])
  })
  it('两条都无截止日时不能返回 NaN 把顺序冲掉，按 sort_order 升序', () => {
    const hi = mk('hi', { sort_order: 300 })
    const lo = mk('lo', { sort_order: 100 })
    expect([hi, lo].sort(sortTasks).map((t) => t.id)).toEqual(['lo', 'hi'])
    expect(sortTasks(mk('x'), mk('y'))).toBe(0)
  })
  it('同截止日按 sort_order 升序', () => {
    const due = Date.UTC(2026, 8, 30, 3)
    expect([mk('b', { due_at: due, sort_order: 200 }), mk('a', { due_at: due, sort_order: 100 })].sort(sortTasks).map((t) => t.id)).toEqual(['a', 'b'])
  })
})

describe('视图函数对入参无副作用', () => {
  const allViews = (v: ViewInput): Array<() => unknown> => [
    () => todayTasks(v), () => overdueTasks(v), () => completedToday(v), () => inboxTasks(v),
    () => tasksInList(v, L), () => tasksWithTag(v, 'g1'), () => childrenOf(v, 'p'),
    () => buildTree(v, v.tasks), () => sidebarCounts(v), () => searchTasks(v, 'T'), () => trashTasks(v),
  ]

  it('排序一律走副本：入参数组顺序与行对象都不许被改到', () => {
    const v = base({
      tasks: [
        mk('p', { priority: 0, due_at: Date.UTC(2026, 8, 30, 3) }),
        mk('hi', { priority: 4, due_at: Date.UTC(2026, 8, 1, 3), list_id: L2 }),
        mk('p-dead', { priority: 2, deleted_at: NOW }),
        mk('lo', { priority: 1, sort_order: 7 }),
        mk('c', { parent_id: 'p', priority: 3, done_at: NOW }),
      ],
      lists: [list(L), list(L2)], tags: [tag('g1', '重要')], taskTags: [link('tt1', 'p', 'g1')],
    })
    const orderBefore = ids(v.tasks)
    const rowsBefore = structuredClone(v.tasks)
    // 先自证夹具真的"没排好"：否则上面那条顺序断言永远不可能翻红
    expect(ids([...v.tasks].sort(sortTasks))).not.toEqual(orderBefore)
    for (const run of allViews(v)) run()
    expect(ids(v.tasks)).toEqual(orderBefore) // 原地 sort 的实现会在这里翻红
    expect(v.tasks).toEqual(rowsBefore)      // 原地改行字段（如 buildTree 直接挂 children）会在这里翻红
  })

  it('返回的是新数组：调用方在返回值上怎么排都不影响下一次读', () => {
    const v = base({ tasks: [mk('b', { due_at: 20, sort_order: 20 }), mk('a', { due_at: 10, sort_order: 10 })] })
    const first = todayTasks(v)
    expect(first).not.toBe(v.tasks)
    const snapshot = ids(first)
    expect(snapshot).toEqual(['a', 'b'])
    first.reverse()
    expect(ids(todayTasks(v))).toEqual(snapshot)
    expect(ids(v.tasks)).toEqual(['b', 'a'])
  })
})
