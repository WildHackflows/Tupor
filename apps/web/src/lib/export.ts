import { formatRepeatRule, parseRepeatRule, stripLocal, wallPartsInTz, type List, type Tag, type Task, type TaskTag } from '@tupor/core'

/**
 * 数据导出（specs/2026-10-03 §6）。
 *
 * 为什么在前端做：客户端本来就持有全量副本（本地优先），走服务端 `GET /api/export` 要新增一条读路径、
 * 一份限流桶、一套与 `pull` 重复的分页语义，而浏览器下载一个 Blob 就能给用户同一份内容。
 * **口径要说清**：导出的是这台设备的本地库（含还没推上去的 dirty 行），不是"服务器上的那一份"——
 * 界面与文件头都写这一句，不假装它是权威真相源。
 *
 * 三档格式各有分工：JSON 是给机器与将来的导入用的（整行原样，只去掉 `_dirty`/`_seq` 这两个本地列）；
 * Markdown 是给人读的（按清单分组、子任务缩进、重复与标签写在行里）；CSV 是给表格软件用的，
 * 所以它自带一层**公式注入防线**（见 `csvCell`）。
 */

export type ExportFormat = 'json' | 'markdown' | 'csv'

export interface ExportSource {
  tasks: Task[]
  lists: List[]
  tags: Tag[]
  taskTags: TaskTag[]
  now: number
  tz: string
  userId: string
}

/** 导出器自报的家门：不写版本号，`package.json` 的 `version` 与 compose 的镜像 tag 由另一条护栏钉着，
 *  这里再抄一份就是第三处需要跟着改的地方（漂移过的地方不嫌多）。 */
const EXPORTER = 'tupor/web'

const EXT: Record<ExportFormat, string> = { json: 'json', markdown: 'md', csv: 'csv' }
const MIME: Record<ExportFormat, string> = {
  json: 'application/json', markdown: 'text/markdown', csv: 'text/csv',
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** 该瞬间在 `tz` 里的 `YYYY-MM-DD HH:mm`（导出给人看的那两份用当地墙钟，与视图同一个钟）。 */
function wallText(ms: number, tz: string): string {
  const w = wallPartsInTz(ms, tz)
  return `${w.y}-${pad(w.mo)}-${pad(w.d)} ${pad(w.hh)}:${pad(w.mi)}`
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString())

const alive = <T extends { deleted_at: number | null }>(rows: T[]): T[] => rows.filter((r) => r.deleted_at === null)

const tagName = (src: ExportSource, id: string): string | null =>
  alive(src.tags).find((t) => t.id === id)?.name ?? null

/** 一条任务的标签名（按关联行的插入序，不去重：`tagOfTask` 那层去重在 core 的视图里）。 */
function tagsOf(src: ExportSource, taskId: string): string[] {
  const out: string[] = []
  for (const link of src.taskTags) {
    if (link.task_id !== taskId || link.deleted_at !== null) continue
    const name = tagName(src, link.tag_id)
    if (name !== null && !out.includes(name)) out.push(name)
  }
  return out
}

/** 文件名：`tupor-2026-10-03T1130.json`。带时刻而不是只有日期，一天导出两次不会互相覆盖。 */
export function exportFileName(format: ExportFormat, now: number, tz: string): string {
  const w = wallPartsInTz(now, tz)
  const stamp = `${w.y}${pad(w.mo)}${pad(w.d)}-${pad(w.hh)}${pad(w.mi)}`
  return `tupor-${stamp}.${EXT[format]}`
}

export function buildJson(src: ExportSource): string {
  const lists = src.lists.map((l) => stripLocal(l))
  const tasks = src.tasks.map((t) => stripLocal(t))
  const tags = src.tags.map((t) => stripLocal(t))
  const taskTags = src.taskTags.map((x) => stripLocal(x))
  const counts = { lists: src.lists.length, tasks: src.tasks.length, tags: src.tags.length, task_tags: src.taskTags.length }
  return `${JSON.stringify({
    app: 'tupor',
    export_version: 1,
    exporter: EXPORTER,
    exported_at: iso(src.now),
    timezone: src.tz,
    user_id: src.userId,
    // 这一句是口径，不是注释：文件里就写清楚"这是这台设备的本地库快照，含未推送的改动"。
    source: '本机 IndexedDB 快照（含尚未同步的改动）；服务器才是唯一真相源',
    counts,
    data: { lists, tasks, tags, task_tags: taskTags },
  }, null, 2)}`
}

/**
 * Markdown：按清单分组，子任务缩进在父任务下面，回收站单独一段。
 *
 * 分组用的是 core 的口径（归档/墓碑清单里的任务算"无归属"→ 收进收集箱那一段），
 * 与界面看到的一致；这里不另起一套归属判断，否则同一份数据两个说法。
 */
export function buildMarkdown(src: ExportSource): string {
  const lines: string[] = []
  lines.push('# Tupor 数据导出', '')
  lines.push(`- 导出时刻：${wallText(src.now, src.tz)}（${src.tz}）`)
  lines.push(`- 来源：${EXPORTER} 的本机快照，含尚未同步的改动；服务器才是唯一真相源`)
  lines.push(`- 规模：清单 ${src.lists.length} · 任务 ${src.tasks.length} · 标签 ${src.tags.length}`, '')

  // 「有归属」的判据与 core 的 `inboxTasks` 逐字同源：未归档且未删除的清单才算有归属，
  // 所以归档清单里的任务在导出里也回收集箱那一段 —— 与界面上看到的一样，不另起一套。
  const known = new Set(alive(src.lists).filter((l) => l.archived_at === null).map((l) => l.id))
  const isRoot = (t: Task): boolean => t.parent_id === null
  const live = alive(src.tasks)

  const section = (title: string, pick: (t: Task) => boolean): void => {
    const rows = live.filter((t) => isRoot(t) && pick(t))
    if (rows.length === 0) return
    lines.push('', `## ${title}`, '')
    for (const t of rows) {
      lines.push(taskLine(t, src))
      for (const kid of live.filter((k) => k.parent_id === t.id)) lines.push(`  ${taskLine(kid, src)}`)
    }
    // 父任务在回收站、子任务还活着的那几行不能凭空消失（core 的 buildTree 同一句"一行都不许丢"）。
    for (const t of live.filter((k) => !isRoot(k) && pick(k) && !live.some((p) => p.id === k.parent_id && isRoot(p)))) {
      lines.push(taskLine(t, src))
    }
  }

  for (const list of alive(src.lists).filter((l) => l.archived_at === null)) {
    section(list.name, (t) => t.list_id === list.id)
  }
  section('收集箱', (t) => !known.has(t.list_id))
  const trashed = src.tasks.filter((t) => t.deleted_at !== null)
  if (trashed.length > 0) {
    lines.push('', '## 回收站', '')
    for (const t of trashed) lines.push(`- ~~${escapeMd(t.title)}~~（删除于 ${t.deleted_at === null ? '' : wallText(t.deleted_at, src.tz)}）`)
  }
  return `${lines.join('\n')}\n`
}

function escapeMd(title: string): string {
  // 只挡会改变结构的字符：标题里的 `#`、`*`、反引号与方括号原样显示才符合"这是数据不是排版"。
  return title.replace(/([\\`*_[\]#])/g, '\\$1')
}

function taskLine(t: Task, src: ExportSource): string {
  const bits: string[] = []
  if (t.due_at !== null) bits.push(`截止 ${wallText(t.due_at, src.tz)}`)
  if (t.priority !== 0) bits.push(`优先级 ${t.priority}`)
  const rule = parseRepeatRule(t.repeat_rule)
  if (rule !== null) bits.push(`重复 ${formatRepeatRule(rule)}`)
  for (const name of tagsOf(src, t.id)) bits.push(`#${name}`)
  if (t.done_at !== null) bits.push(`完成于 ${wallText(t.done_at, src.tz)}`)
  const tail = bits.length === 0 ? '' : `　—— ${bits.join('｜')}`
  const note = t.note.trim() === '' ? '' : `\n    ${t.note.trim().replace(/\n/g, '\n    ')}`
  return `- [${t.done_at === null ? ' ' : 'x'}] ${escapeMd(t.title)}${tail}${note}`
}

/**
 * CSV 的一格。两层：RFC 4180 的引号规则，加一层**公式注入**防线。
 *
 * 后一层不是洁癖：任务标题是用户自己写的，但导出文件会被拿到 Excel / Sheets 里打开（甚至发给别人打开），
 * 以 `=`、`@`、Tab 或 CR 开头的单元格会被当成公式执行（OWASP 的 CSV injection）。前面补一个 `'` 是惯例做法。
 *
 * **为什么不含 `+` 与 `-`**（这是一次取舍，不是一处遗漏）：以加号/减号开头的真实标题（「+8613800000000」、
 * 「-3度 记得加衣」）远比以 `+SUM(` 开头的标题常见，而这一份 CSV 同时是将来导入的数据源 ——
 * 给每格加一个可见的前缀字符就是把用户的数据改写了。所以这里挡的是"几乎不可能是真人话"的那几个开头，
 * 放过"很可能是真人话"的那两个。要转给外人打开的表，请选 Markdown 或 JSON。
 */
export function csvCell(raw: string | number | null): string {
  let s = raw === null || raw === undefined ? '' : String(raw)
  if (/^[=@\t\r]/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

const CSV_HEADER = ['id', 'title', 'note', 'list', 'tags', 'due_at', 'due_local', 'all_day', 'priority', 'done_at', 'repeat_rule', 'parent_id', 'updated_at', 'deleted_at']

export function buildCsv(src: ExportSource): string {
  const listName = (id: string): string => src.lists.find((l) => l.id === id)?.name ?? ''
  const rows = [CSV_HEADER.join(',')]
  for (const t of src.tasks) {
    rows.push([
      t.id, csvCell(t.title), csvCell(t.note), csvCell(listName(t.list_id)),
      csvCell(tagsOf(src, t.id).join(';')),
      t.due_at ?? '', csvCell(t.due_at === null ? '' : wallText(t.due_at, src.tz)),
      t.all_day ? 'true' : 'false', t.priority, t.done_at ?? '',
      csvCell(t.repeat_rule ?? ''), t.parent_id ?? '', t.updated_at, t.deleted_at ?? '',
    ].join(','))
  }
  return `${rows.join('\r\n')}\r\n`
}

export function buildExport(format: ExportFormat, src: ExportSource): string {
  if (format === 'json') return buildJson(src)
  if (format === 'markdown') return buildMarkdown(src)
  return buildCsv(src)
}

/** 交付一个文件下载。jsdom 没有 `URL.createObjectURL`，所以用例里要替身（`export.test.ts` 的 `installObjectUrlStub`）。 */
export function downloadText(filename: string, format: ExportFormat, text: string): void {
  const blob = new Blob([text], { type: `${MIME[format]};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  document.body.append(a)
  a.click()
  a.remove()
  // 立即 revoke 会把还没起跑的下载掐掉，所以排到一个宏任务之后。
  setTimeout(() => { URL.revokeObjectURL(url) }, 0)
}

/** 该导出的那一屏什么都没有时给一句人话（三档格式共用同一句判据）。 */
export function isEmptyExport(src: Pick<ExportSource, 'tasks' | 'lists' | 'tags'>): boolean {
  return src.tasks.length === 0 && src.lists.length === 0 && src.tags.length === 0
}
