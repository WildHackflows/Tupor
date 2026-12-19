import { VALIDATORS, type List, type Row, type SyncedTable, type Tag, type Task, type TaskTag } from '@tupor/core'

/**
 * 导入的规划器（specs/2026-10-03 §12）。这一层**只算不写**：吃一份文件读数与本机读数，
 * 产出"要写哪些行、哪些为什么不写"的计划；落库那一格在 `stores/data.ts` 的 `applyImport`。
 *
 * 四条语义决定了下面每一段，逐条在 `apps/web/test/import.test.ts` 里有用例：
 * ① 比较值只有 `client_updated_at` 一个（与同步引擎的 LWW 同源），而且**相等就跳过** ——
 *   换不来任何变化的"更新"不该换来一条待推送的行。
 * ② 删除不由导入搬动：文件里的墓碑不写，本机已是墓碑的行也不被文件复活。
 *   "把已删的行带回来"这条路属于回收站，那里有明确的确认动作与服务器读数。
 * ③ 引用断裂**整份拒收**。不做"塞进收集箱"那种兜底：改写用户的数据来迁就一次导入，比拒收贵得多。
 *   解析域是「文件里要落的活行 ∪ 本机已有的活行」，所以"任务在文件里、清单在本机"这种组合算通过。
 * ④ 行级规则只在 core 那一处（`VALIDATORS`，与本地写入和服务器 push 调的是同一份）。
 *   它交回的是**只含已登记列的新对象**，因此文件里夹带的未知列与 `__proto__` 那类键进不了库。
 *
 * 额度不在这里复写数字：预告只报"导入后本机有几条活行"，真超了由 push 那面 `blocked: 'quota'`
 * 的墙挡 —— 那是既有的、双端一致的唯一执法处，客户端再抄一份 20000/1000/500 就是第三处会漂移的地方。
 * `MAX_IMPORT_ROWS` 是**结构判据**（防一个巨大的文件把浏览器钉死在一个长事务里），与额度无关。
 */

export const MAX_IMPORT_ROWS = 5000
const EXPECTED_APP = 'tupor'
const EXPECTED_VERSION = 1
/** 一次只报前三条问题：一万行没人读，前三条才有人读。 */
const MAX_ERRORS_SHOWN = 3

const TABLES = ['lists', 'tasks', 'tags', 'task_tags'] as const
type FileTable = (typeof TABLES)[number]
/** 文件里那张表的键：`data.task_tags`（下划线，跟着导出文件的形状），本机侧的键是 `taskTags`（驼峰）。 */
const FILE_KEY: Record<FileTable, string> = { lists: 'lists', tasks: 'tasks', tags: 'tags', task_tags: 'task_tags' }
const TABLE_TEXT: Record<FileTable, string> = { lists: '清单', tasks: '任务', tags: '标签', task_tags: '标签关联' }

export interface LocalRows {
  tasks: Task[]
  lists: List[]
  tags: Tag[]
  taskTags: TaskTag[]
}

export interface ImportDoc {
  userId: string
  lists: unknown[]
  tasks: unknown[]
  tags: unknown[]
  taskTags: unknown[]
}

export interface ImportCounts {
  /** 本机没有这个 id，直接落 */
  fresh: number
  /** 文件比本机新，覆盖本机那一行 */
  overwrite: number
  /** 本机这一行不比文件旧，跳过 */
  keptLocal: number
  /** 文件里那条是墓碑，跳过 */
  tombstoneSkipped: number
  /** 本机这一行已经是墓碑，跳过（不复活） */
  localTombstoneSkipped: number
  /** 落库那一行的 `user_id` 与当前身份不符，被改挂到当前身份的次数 */
  reassigned: number
  /** 文件里的标签与本机某个标签同名但 id 不同：按 id 导入了，没有合并 */
  sameNameTags: number
}

export interface ImportPlan {
  puts: Array<{ table: SyncedTable; row: Row }>
  counts: ImportCounts
  /** 落库之后本机每张表有多少条**活行**（预告要用它说"导入后你会有 X 条任务"） */
  after: Record<FileTable, number>
}

export type ImportOutcome = { ok: true; plan: ImportPlan } | { ok: false; errors: string[] }
export type ParseOutcome = { ok: true; doc: ImportDoc } | { ok: false; errors: string[] }

const localOf = (local: LocalRows, t: FileTable): Row[] =>
  t === 'lists' ? local.lists : t === 'tasks' ? local.tasks : t === 'tags' ? local.tags : local.taskTags

const bad = (...errors: string[]): { ok: false; errors: string[] } => ({ ok: false, errors })

/** 把攒下的问题收成界面能读的那三条（多出来的只报条数，不逐条刷屏）。 */
function shrink(errors: string[]): string[] {
  if (errors.length <= MAX_ERRORS_SHOWN) return errors
  const shown = errors.slice(0, MAX_ERRORS_SHOWN)
  shown[MAX_ERRORS_SHOWN - 1] += `（还有 ${String(errors.length - MAX_ERRORS_SHOWN)} 条同类问题没有列出）`
  return shown
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * 只把文件的**形状**判一遍，不判行内容（行内容归 `planImport`，那里才有机体读数可比）。
 *
 * 这里的每一句错误都是给用户的，不是给日志的：所以"不是 JSON"要说成 JSON，
 * 而 `SyntaxError` 那一串英文（`Unexpected token <`）对界面没有意义。
 */
export function parseExportFile(text: string): ParseOutcome {
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    return bad('这不是一份 JSON 文件。Tupor 的导入只认「设置 → 导出我的数据 → JSON」那份产物；Markdown 与 CSV 是给人读的，字段边界不再可逆（标题里一个逗号就能改掉列的含义）')
  }
  if (!isPlainObject(raw)) return bad('文件顶层必须是一个对象')
  if (raw['app'] !== EXPECTED_APP) return bad(`这份文件不是 Tupor 导出的（app 字段是 ${String(raw['app'] ?? '缺失')}）`)
  if (raw['export_version'] !== EXPECTED_VERSION) {
    return bad(`导出的格式版本对不上：这份文件是第 ${String(raw['export_version'] ?? '缺失')} 版，这一版 Tupor 只认第 ${EXPECTED_VERSION} 版`)
  }
  const data = raw['data']
  if (!isPlainObject(data)) return bad('文件里没有 data 那一张表')
  const out: Record<FileTable, unknown[]> = { lists: [], tasks: [], tags: [], task_tags: [] }
  for (const t of TABLES) {
    const rows = data[FILE_KEY[t]]
    if (rows === undefined) return bad(`data 里缺 ${TABLE_TEXT[t]} 那张表`)
    if (!Array.isArray(rows)) return bad(`${TABLE_TEXT[t]} 那张表不是一列行`)
    out[t] = rows
  }
  const userId = typeof raw['user_id'] === 'string' ? raw['user_id'] : ''
  return {
    ok: true,
    doc: { userId, lists: out.lists, tasks: out.tasks, tags: out.tags, taskTags: out.task_tags },
  }
}

/** 一条待落库的行：已经过 core 的校验器，还没改挂归属、也没归零 rev。 */
interface Candidate {
  table: FileTable
  id: string
  row: Record<string, unknown>
}

/**
 * 出计划。任何一步攒下问题就整份拒收（全有或全无的判据在这一层就跑完，装配层只负责"要么全写要么不写"）。
 */
export function planImport(doc: ImportDoc, local: LocalRows, uid: string): ImportOutcome {
  const errors: string[] = []
  const totals: Record<FileTable, number> = { lists: 0, tasks: 0, tags: 0, task_tags: 0 }
  let total = 0
  for (const t of TABLES) {
    totals[t] = rowsOf(doc, t).length
    total += totals[t]
  }
  if (total > MAX_IMPORT_ROWS) {
    return bad(`一次最多导入 ${String(MAX_IMPORT_ROWS)} 行，这份文件有 ${String(total)} 行。这一格限的是浏览器（一个长事务会把界面钉住），不是这个账号能存多少条；要分几次的话请按清单分开导`)
  }

  // ① 文件自证：同表同 id 只能有一个"真的"。
  const seen = new Map<string, string>()
  for (const t of TABLES) {
    for (const [i, raw] of rowsOf(doc, t).entries()) {
      const id = isPlainObject(raw) ? String(raw['id'] ?? '') : ''
      const key = `${t}|${id}`
      if (id !== '' && seen.has(key)) errors.push(`${TABLE_TEXT[t]} 里有重复的 id（第 ${String(i + 1)} 条与先前那条同为 ${id}）`)
      else seen.set(key, '')
    }
  }

  // ② 逐行走 core 的规则，并先分出"要落的活行"与"跳过的"。
  const counts: ImportCounts = {
    fresh: 0, overwrite: 0, keptLocal: 0, tombstoneSkipped: 0,
    localTombstoneSkipped: 0, reassigned: 0, sameNameTags: 0,
  }
  const candidates: Candidate[] = []
  for (const t of TABLES) {
    const localRows = localOf(local, t)
    for (const [i, raw] of rowsOf(doc, t).entries()) {
      const at = `${TABLE_TEXT[t]} 第 ${String(i + 1)} 条`
      const v = VALIDATORS[t](raw)
      if (!v.ok) {
        errors.push(`${at}：${v.errors.join('；')}`)
        continue
      }
      const row = v.value as unknown as Record<string, unknown>
      const id = String(row['id'])
      if (row['deleted_at'] !== null) {
        counts.tombstoneSkipped += 1
        continue
      }
      const mine = localRows.find((l) => l.id === id)
      if (mine !== undefined) {
        if (mine.deleted_at !== null) { counts.localTombstoneSkipped += 1; continue }
        // 相等也算本机赢：这一条落下去换不来任何变化，那就别换出一条待推送的行。
        if (mine.client_updated_at >= Number(row['client_updated_at'])) { counts.keptLocal += 1; continue }
        counts.overwrite += 1
      } else {
        counts.fresh += 1
      }
      if (String(row['user_id']) !== uid) counts.reassigned += 1
      candidates.push({ table: t, id, row })
    }
  }

  if (errors.length > 0) return bad(...shrink(errors))

  // ③ 引用完整性。解析域 = 本机活行 ∪ 本次要落的活行（被跳过的墓碑与墓碑行的 id 都不算落点）。
  const live = new Map<FileTable, Set<string>>()
  for (const t of TABLES) {
    const s = new Set(localOf(local, t).filter((r) => r.deleted_at === null).map((r) => r.id))
    for (const c of candidates) if (c.table === t) s.add(c.id)
    live.set(t, s)
  }
  const refErrors: string[] = []
  const need = (t: FileTable, id: string | null, what: string, where: string): void => {
    if (id === null || id === '') return
    if (!live.get(t)?.has(id)) refErrors.push(`${what} 在${where}找不到对应的${TABLE_TEXT[t]}（${id}）`)
  }
  for (const c of candidates) {
    if (c.table === 'tasks') {
      const row = c.row as unknown as Task
      need('lists', row.list_id, `任务「${row.title}」所属的清单`, '文件和本机里')
      if (row.parent_id !== null) need('tasks', row.parent_id, `任务「${row.title}」的父任务`, '文件和本机里')
    }
    if (c.table === 'task_tags') {
      const row = c.row as unknown as TaskTag
      need('tasks', row.task_id, '一条标签关联指向的任务', '文件和本机里')
      need('tags', row.tag_id, '一条标签关联指向的标签', '文件和本机里')
    }
  }
  if (refErrors.length > 0) return bad(...shrink(refErrors))

  // ④ 同名标签这件事要说出来（不合并是口径，不是遗漏）。
  const localTagNames = new Set(local.tags.filter((g) => g.deleted_at === null).map((g) => g.name))
  for (const c of candidates) {
    if (c.table === 'tags' && localTagNames.has((c.row as unknown as Tag).name)) counts.sameNameTags += 1
  }

  const puts = candidates.map((c) => ({
    table: c.table as SyncedTable,
    // rev 归 0：本机没有这一行的服务器版本，下一轮 push 由服务器重新分配。
    row: { ...c.row, user_id: uid, rev: 0 } as unknown as Row,
  }))
  // 落库之后的活行数就是解析域的大小：候选里"本机活行没有的那个 id"恰好是新增的那几条，
  // 覆盖类候选的 id 本来就在里面，不重复计数。
  const after = {} as Record<FileTable, number>
  for (const t of TABLES) after[t] = live.get(t)?.size ?? 0
  return { ok: true, plan: { puts, counts, after } }
}

const rowsOf = (doc: ImportDoc, t: FileTable): unknown[] =>
  t === 'lists' ? doc.lists : t === 'tasks' ? doc.tasks : t === 'tags' ? doc.tags : doc.taskTags
