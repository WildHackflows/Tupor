// 视图计算：读侧的唯一真相。纯函数，只吃内存里的行数组（ViewInput），不碰存储、不碰宿主能力。
// web store / server / 桌面壳三端渲染的就是这里算出来的归属与顺序，
// 少滤一道墓碑、多排一次序，都会同时变成三端用户看得见的 bug。
import type { List, Tag, Task, TaskTag } from './types.js'
import { endOfDayInTz, startOfDayInTz } from './time.js'

export interface ViewInput {
  tasks: Task[]
  lists: List[]
  tags: Tag[]
  taskTags: TaskTag[]
  now: number
  tz: string
}

// 今日区间 [00:00, 次日 00:00)：半开区间，右端点那条已经是"明天"。
// 边界只从 v.tz 取，机器时区在这里没有任何发言权（time.ts 同一条前提）。
// 注意：overdueTasks 的口径是"严格早于今日 00:00"，不是 time.ts 的 isOverdue(due_at < now)，
// 所以"今天但已过点"的行留在今日列表里按 tone:'today' 显示，不会被搬去逾期段。
const dayBounds = (v: ViewInput): { start: number; end: number } => ({
  start: startOfDayInTz(v.now, v.tz),
  end: endOfDayInTz(v.now, v.tz),
})

// 未删除且未完成：除 completedToday / trashTasks 外所有视图的准入门槛。
const live = (t: Task): boolean => t.deleted_at === null && t.done_at === null

/** 优先级降 → due_at 升（无截止日排最后）→ sort_order 升。 */
export function sortTasks(a: Task, b: Task): number {
  if (a.priority !== b.priority) return b.priority - a.priority
  // 两边都没截止日时 ad === bd === Infinity，必须落到 sort_order：
  // 少了下面的相等判断就会算出 Infinity - Infinity = NaN，整批顺序被冲没。
  const ad = a.due_at ?? Infinity
  const bd = b.due_at ?? Infinity
  if (ad !== bd) return ad - bd
  return a.sort_order - b.sort_order
}

// 视图函数一律"filter 出副本再排"，绝不对 v.tasks 原地 sort；这里的 slice 是给下一个
// 改代码的人兜底的：哪天有人把 filter 换成直接传 v.tasks，也不会污染调用方手里的数组。
const bySort = (ts: Task[]): Task[] => ts.slice().sort(sortTasks)

export function overdueTasks(v: ViewInput): Task[] {
  const { start } = dayBounds(v)
  return bySort(v.tasks.filter((t) => live(t) && t.due_at !== null && t.due_at < start))
}

/** 今日到期 + 今日前逾期未完；已完成的行不在这里（只在 completedToday）。 */
export function todayTasks(v: ViewInput): Task[] {
  const { start, end } = dayBounds(v)
  const dueToday = v.tasks.filter((t) => live(t) && t.due_at !== null && t.due_at >= start && t.due_at < end)
  return bySort(dueToday.concat(overdueTasks(v)))
}

/** 今日完成的行，按完成时刻倒序（最新完成的在最上面）。 */
export function completedToday(v: ViewInput): Task[] {
  const { start, end } = dayBounds(v)
  return v.tasks
    .filter((t) => t.deleted_at === null && t.done_at !== null && t.done_at >= start && t.done_at < end)
    .sort((a, b) => (b.done_at ?? 0) - (a.done_at ?? 0))
}

// 归档与墓碑清单都不算"有归属"：里面的任务在用户眼里就是没处放，回收集箱。
const activeListIds = (v: ViewInput): Set<string> =>
  new Set(v.lists.filter((l) => l.deleted_at === null && l.archived_at === null).map((l) => l.id))

export function inboxTasks(v: ViewInput): Task[] {
  const known = activeListIds(v)
  return bySort(v.tasks.filter((t) => live(t) && t.parent_id === null && !known.has(t.list_id)))
}

export function tasksInList(v: ViewInput, listId: string): Task[] {
  return bySort(v.tasks.filter((t) => live(t) && t.list_id === listId))
}

export function tasksWithTag(v: ViewInput, tagId: string): Task[] {
  const hit = new Set(
    v.taskTags.filter((x) => x.tag_id === tagId && x.deleted_at === null).map((x) => x.task_id),
  )
  return bySort(v.tasks.filter((t) => live(t) && hit.has(t.id)))
}

/** 直接子任务：已删除的不给，已完成的仍要给（界面上划掉显示）。 */
export function childrenOf(v: ViewInput, parentId: string): Task[] {
  return bySort(v.tasks.filter((t) => t.deleted_at === null && t.parent_id === parentId))
}

// children 用递归别名，而不是 `Task & { children: Task[] }`：后者的孙子节点带着 children 字段却读不到，
// 三端从第二层起只能靠类型断言取值（项目禁 any，断言也不是白给的）。运行时形状完全一致。
export type TaskNode = Task & { children: TaskNode[] }

/**
 * 就地把 roots 组装成树；不在树里的父（被删、被过滤掉）一律让子任务上浮成根，一行都不许丢。
 * 墓碑行由本函数自己排除（不指望调用方预筛：签名给的是整批 ViewInput 级别的行数组，
 * 调用方直接传 v.tasks 是合法用法）——否则已删的父任务会被画成一个活根、子任务挂在它下面，
 * 而 trashTasks 之外的任何视图都不该出现那一行。滤掉之后，"父被删 → 子上浮"走的就是
 * 与"父不在 roots 里"完全相同的那条上浮路径。
 * 同级顺序沿用传入的 roots 顺序，不重排——调用方要什么顺序就先 sortTasks 再传进来。
 */
export function buildTree(v: ViewInput, roots: Task[]): TaskNode[] {
  const alive = roots.filter((t) => t.deleted_at === null)
  const present = new Set(alive.map((t) => t.id))
  const parentIn = (t: Task): string | null =>
    t.parent_id !== null && present.has(t.parent_id) ? t.parent_id : null

  const byParent = new Map<string, Task[]>()
  for (const t of alive) {
    const p = parentIn(t)
    if (p !== null) {
      const arr = byParent.get(p) ?? []
      arr.push(t)
      byParent.set(p, arr)
    }
  }

  const seen = new Set<string>()
  const attach = (t: Task): TaskNode => {
    seen.add(t.id)
    // seen 剪掉回头边：脏数据里 parent_id 自指或 a↔b 互为父亲时，深度仍然有界，
    // 也不会构造出 children 引用自己的对象（三端序列化状态时会直接挂住）。
    const kids = (byParent.get(t.id) ?? []).filter((c) => !seen.has(c.id))
    return { ...t, children: kids.map(attach) }
  }
  const out = alive.filter((t) => parentIn(t) === null).map(attach)
  // 第二遍补漏：成环的那几行在第一遍里当不上根，照"一行都不许丢"的原则浮到顶层。
  for (const t of alive) if (!seen.has(t.id)) out.push(attach(t))
  return out
}

/** 回收站：只给墓碑行，最近删除的在最上面。 */
export function trashTasks(v: ViewInput): Task[] {
  return v.tasks
    .filter((t) => t.deleted_at !== null)
    .sort((a, b) => (b.deleted_at ?? 0) - (a.deleted_at ?? 0))
}

/**
 * 标题 + 备注，大小写不敏感；空串/纯空格一律返回空数组而不是全量。
 * 判据只有 `deleted_at`、没有 `done_at`：已完成任务**故意**能被搜到（控制器裁决，已写进计划的规则块）。
 * 搜索回答的是"我做过的那件事叫什么"，不回答"我还有什么没做"——所以它不跟 todayTasks /
 * tasksInList 共用 live 门槛。界面上要把已完成滤掉，交给调用方加显式选项（Task 23），
 * 不要回来改这里的默认值。
 */
export function searchTasks(v: ViewInput, q: string): Task[] {
  const needle = q.trim().toLowerCase()
  if (!needle) return []
  return bySort(v.tasks.filter(
    (t) => t.deleted_at === null && (t.title.toLowerCase().includes(needle) || t.note.toLowerCase().includes(needle)),
  ))
}

/**
 * 侧栏徽章：一次遍历算完，口径必须和上面的视图函数逐条对齐（测试就是拿视图长度反查徽章）。
 *
 * today / inbox 与 lists / tags 用的是**两套刻意不同**的口径，Task 23 别去"统一"它们：
 *  - today / inbox 只数根任务，回答的是"我有几件事要处理"：一个父任务带 5 个子任务，
 *    对用户就是一件事，不该把徽章撑成 6；
 *  - lists / tags 数全部 live 行（含子任务），回答的是"这里面装了多少东西"，
 *    所以它们与 tasksInList / tasksWithTag 的返回长度逐条相等。
 *
 * 标签徽章按 (task_id, tag_id) **去重**后计数，与 tasksWithTag 用的是同一个集合语义：
 * 客户端 schema 对这对字段没有唯一约束，两台设备各自给同一任务打同一个标签，
 * 在 LWW 收敛之前就会留下两条 id 不同、内容相同的 live 关联行；不去重就会出现
 * "列表渲染 1 行、徽章写 2"的分叉。
 */
export function sidebarCounts(v: ViewInput): {
  today: number
  inbox: number
  lists: Record<string, number>
  tags: Record<string, number>
  trash: number
} {
  const { end } = dayBounds(v)
  const known = activeListIds(v)
  const lists: Record<string, number> = {}
  const tags: Record<string, number> = {}
  // Set 而不是数组：重复的 (task_id, tag_id) 关联行在这里就并掉，徽章才不会双计（见函数注释）。
  const tagOfTask = new Map<string, Set<string>>()
  for (const x of v.taskTags) {
    if (x.deleted_at !== null) continue
    const s = tagOfTask.get(x.task_id) ?? new Set<string>()
    s.add(x.tag_id)
    tagOfTask.set(x.task_id, s)
  }
  let today = 0
  let inbox = 0
  let trash = 0
  for (const t of v.tasks) {
    if (t.deleted_at !== null) {
      trash++
      continue
    }
    if (!live(t)) continue // 已完成的行哪张徽章都不加，只进 completedToday
    for (const g of tagOfTask.get(t.id) ?? []) tags[g] = (tags[g] ?? 0) + 1
    if (t.parent_id === null) {
      // 今日徽章含逾期与更早的积压：只要求"不晚于今日 24:00"，无截止日的不算今日。
      if (t.due_at !== null && t.due_at < end) today++
      if (!known.has(t.list_id)) inbox++
    }
    if (known.has(t.list_id)) lists[t.list_id] = (lists[t.list_id] ?? 0) + 1
  }
  return { today, inbox, lists, tags, trash }
}
