import { ALLOWED_COLUMNS, SYNCED_TABLES, type LocalTable, type SyncedTable, type TableName } from '../columns.js'

// R8：'user_id' 从联合类型里删掉了 —— 本地库是单用户的，两个后端都不会建这个索引，
// 留着它只是让 `byIndex(t, 'user_id', …)` 能通过编译、然后在运行时必定抛错。
// 能力表仍然只有 IDB_STORES 一处来源；没登记的索引一律大声失败，不静默返回 []。
export type IndexName = '_seq' | '_dirty' | 'list_id' | 'parent_id' | 'task_id' | 'tag_id' | 'start_at'

type SqlType = 'TEXT' | 'INTEGER' | 'BOOL'

// 列 → SQLite 存储类型。计划正文这里是一段按列名猜类型的三元表达式，会把 list_id / parent_id /
// task_id / tag_id 这些 uuid 列猜成 INTEGER（ affinity 变了，排序与比较口径跟着变），所以改成显式登记表。
// 登记表必须覆盖 ALLOWED_COLUMNS 的每一列：clientTableDdl 遇到没登记的列直接抛错，
// 不给"漏登记的列悄悄变成 INTEGER"留任何余地。
const COLUMN_SQL_TYPE: Record<string, SqlType> = {
  id: 'TEXT', user_id: 'TEXT', list_id: 'TEXT', parent_id: 'TEXT', task_id: 'TEXT', tag_id: 'TEXT',
  name: 'TEXT', color: 'TEXT', icon: 'TEXT', title: 'TEXT', note: 'TEXT', channel: 'TEXT', repeat_rule: 'TEXT',
  client_updated_at: 'INTEGER', updated_at: 'INTEGER', deleted_at: 'INTEGER',
  sort_order: 'INTEGER', archived_at: 'INTEGER', due_at: 'INTEGER', priority: 'INTEGER',
  done_at: 'INTEGER', repeat_from: 'INTEGER', remind_at: 'INTEGER', delivered_at: 'INTEGER',
  all_day: 'BOOL',
  _dirty: 'INTEGER', _seq: 'INTEGER',
  // 日程（calendar_events，2026-12-16）。`uid` / `source` / `calendar_name` / `location` 是 TEXT；
  // `start_at` / `end_at` / `remind_minutes` 是 INTEGER（`end_at` 与 `remind_minutes` 可为 null，
  // 但 SQLite 的列亲和性与可空性是两件事，这里只登记类型）。
  uid: 'TEXT', source: 'TEXT', calendar_name: 'TEXT', location: 'TEXT',
  start_at: 'INTEGER', end_at: 'INTEGER', remind_minutes: 'INTEGER', android_event_id: 'TEXT',
}

/** 值在库里存 0/1、读出来必须归一回 boolean 的列（progress.md 的 5↔6/7 裁决：业务层只见 boolean）。 */
export const BOOLEAN_COLUMNS: readonly string[] = Object.entries(COLUMN_SQL_TYPE)
  .filter(([, t]) => t === 'BOOL')
  .map(([c]) => c)

const sqlType = (col: string): 'TEXT' | 'INTEGER' => {
  const t = COLUMN_SQL_TYPE[col]
  if (!t) throw new Error(`列 ${col} 在 schema.ts 没有登记存储类型（和 columns.ts 漂移了）`)
  return t === 'BOOL' ? 'INTEGER' : t
}

/**
 * 每次写入都必须出现的列（审查 R5）。缺了它们，`put` 会写进一条 `id` 为 NULL 的行：
 * `WHERE id = ?` 永远查不到，但 `Tx.all()` 会把它带出来 —— 一个既看不见又能被 push 的行。
 * 所以两层都要有：DDL 上是 NOT NULL（数据库自己兜底），两个后端的写入口也要先自己拦一道，
 * 不能只靠驱动报那句英文约束错误。IndexedDB 侧没有 DDL，只能靠这张表校验。
 */
export const WRITE_REQUIRED_COLUMNS: Record<TableName, readonly string[]> = {
  lists: ['id', 'user_id', 'client_updated_at', 'updated_at'],
  tasks: ['id', 'user_id', 'client_updated_at', 'updated_at'],
  tags: ['id', 'user_id', 'client_updated_at', 'updated_at'],
  task_tags: ['id', 'user_id', 'client_updated_at', 'updated_at'],
  reminders: ['id', 'user_id', 'client_updated_at', 'updated_at'],
  // 日程多两格必填：`uid`（iCalendar 身份，空串会让两条日程在 Nextcloud 那边撞成同一个 VEVENT）
  // 与 `start_at`（日历屏按它分桶，缺了会掉进一个翻不到的月份）。
  calendar_events: ['id', 'user_id', 'client_updated_at', 'updated_at', 'uid', 'start_at'],
  meta: ['key'],
  sync_log: ['id'],
  // `at` 也在必填列里：SQLite 侧它本来就是 NOT NULL，而 IndexedDB 没有 DDL，这张表就是它唯一的 NOT NULL。
  // 少了 `at`，一条"弹过但不知道什么时候弹的"键会进得去、`pruneNotifiedKeys` 永远算不出它的到期，去重表只进不出。
  notified_keys: ['key', 'at'],
}

/** 客户端同步表 DDL：列名全部取自 ALLOWED_COLUMNS，外加两列本地专用。 */
export function clientTableDdl(table: SyncedTable): string {
  const required = new Set(WRITE_REQUIRED_COLUMNS[table])
  const cols = ALLOWED_COLUMNS[table].filter((c) => c !== 'rev')
  return `CREATE TABLE IF NOT EXISTS ${table} (
  ${cols.map((c) => `${c} ${sqlType(c)}${required.has(c) ? ' NOT NULL' : ''}`).join(',\n  ')},
  rev INTEGER NOT NULL DEFAULT 0,
  _dirty INTEGER NOT NULL DEFAULT 1,
  _seq INTEGER,
  PRIMARY KEY (id)
);`
}

// 本地表同样带 _dirty/_seq 两列，写入口此处置 0：两个后端因此返回同形状的行，
// 且 sync_log 的 _seq 索引（见 IDB_STORES）在 SQLite 侧也真的存在。
// 主键列显式写 NOT NULL：SQLite 的 rowid 表不会给 TEXT 主键自动加 NOT NULL，
// 少了这三个字，一条 `INSERT INTO meta (value)` 就能留下读不回来的空主键行（R5）。
export const LOCAL_TABLE_DDL: Record<LocalTable, string> = {
  meta: `CREATE TABLE IF NOT EXISTS meta (key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL, _dirty INTEGER NOT NULL DEFAULT 0, _seq INTEGER);`,
  sync_log: `CREATE TABLE IF NOT EXISTS sync_log (
  id TEXT NOT NULL PRIMARY KEY, table_name TEXT NOT NULL, row_id TEXT NOT NULL,
  kind TEXT NOT NULL, message TEXT NOT NULL, server_row TEXT, at INTEGER NOT NULL,
  _dirty INTEGER NOT NULL DEFAULT 0, _seq INTEGER);`,
  // 弹窗去重表（spec §6.2 R-P3-4）。三件事各有理由：
  // ① 主键列显式 `NOT NULL` —— 同 `meta` 那条（R5）：SQLite 的 rowid 表不会给 TEXT 主键自动加，
  //    少了那三个字，`INSERT INTO notified_keys (at)` 就留下一条 `key` 为 NULL 的行，
  //    `get('notified_keys', null)` 读不到、按 key 删不掉，去重表从此只进不出；
  // ② `_dirty` 钉死 `NOT NULL DEFAULT 0` —— 这张表永远不许被当成待推送（写入口也一律盖 0，
  //    而 `listDirty` / `changesSince` 只遍历 `SYNCED_TABLES`，两层各守各的，谁都别以为自己够用了）；
  // ③ `_seq` 照本地表那一族留着（`meta`/`sync_log` 同形状）：序号由存储分配，写入口会盖上，
  //    DDL 少了这一列就是"写入口准备盖、库里没有格子"，第一次记录弹窗直接 `no such column`。
  // 读法只有"全表扫 + 按 key 点查"，所以没有索引：`IDB_STORES` 里 `indexes: []`，SQLite 侧也不建
  //（R8：声明了索引就必须真建出来，反过来也成立 —— 没声明的不许查）。
  notified_keys: `CREATE TABLE IF NOT EXISTS notified_keys (key TEXT NOT NULL PRIMARY KEY, at INTEGER NOT NULL, _dirty INTEGER NOT NULL DEFAULT 0, _seq INTEGER);`,
}

export const CLIENT_INDEXES: string[] = [
  'CREATE INDEX IF NOT EXISTS idx_tasks_list ON tasks(list_id);',
  'CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);',
  'CREATE INDEX IF NOT EXISTS idx_tasks_dirty ON tasks(_dirty);',
  'CREATE INDEX IF NOT EXISTS idx_tasks_seq ON tasks(_seq);',
  'CREATE INDEX IF NOT EXISTS idx_lists_dirty ON lists(_dirty);',
  'CREATE INDEX IF NOT EXISTS idx_lists_seq ON lists(_seq);',
  'CREATE INDEX IF NOT EXISTS idx_tags_dirty ON tags(_dirty);',
  'CREATE INDEX IF NOT EXISTS idx_tags_seq ON tags(_seq);',
  'CREATE INDEX IF NOT EXISTS idx_task_tags_task ON task_tags(task_id);',
  'CREATE INDEX IF NOT EXISTS idx_task_tags_tag ON task_tags(tag_id);',
  'CREATE INDEX IF NOT EXISTS idx_task_tags_dirty ON task_tags(_dirty);',
  'CREATE INDEX IF NOT EXISTS idx_task_tags_seq ON task_tags(_seq);',
  'CREATE INDEX IF NOT EXISTS idx_reminders_dirty ON reminders(_dirty);',
  'CREATE INDEX IF NOT EXISTS idx_reminders_seq ON reminders(_seq);',
  'CREATE INDEX IF NOT EXISTS idx_sync_log_at ON sync_log(at);',
  // IDB_STORES 给 sync_log 声明了 _seq 索引，SQLite 侧必须真的建出来（R8：声明了却不建 = 一次全表扫描）。
  'CREATE INDEX IF NOT EXISTS idx_sync_log_seq ON sync_log(_seq);',
  // 日程（calendar_events）：`_dirty`/`_seq` 那一对与其它同步表同形；
  // `start_at` 那一条是日历屏真正会查的 —— 按月取区间时按它排序与过滤，
  // 没有它就是每次翻月都全表扫一遍（R8 那条"声明了却不建"）。
  'CREATE INDEX IF NOT EXISTS idx_calendar_events_dirty ON calendar_events(_dirty);',
  'CREATE INDEX IF NOT EXISTS idx_calendar_events_seq ON calendar_events(_seq);',
  'CREATE INDEX IF NOT EXISTS idx_calendar_events_start ON calendar_events(start_at);',
]

const syncedIndexes = (t: SyncedTable): IndexName[] => {
  const base: IndexName[] = ['_dirty', '_seq']
  if (t === 'tasks') return [...base, 'list_id', 'parent_id']
  if (t === 'task_tags') return [...base, 'task_id', 'tag_id']
  if (t === 'calendar_events') return [...base, 'start_at']
  return base
}

/**
 * IndexedDB 的 store/index 描述，同时是**两个后端的索引能力表**：
 * SQLite 侧 byIndex 也照它校验（见 sqlite.ts），免得一边能查一边不能查、契约测不出漂移。
 */
export const IDB_STORES: Array<{ name: TableName; keyPath: 'id' | 'key'; indexes: IndexName[] }> = [
  ...SYNCED_TABLES.map((t): { name: TableName; keyPath: 'id'; indexes: IndexName[] } => ({
    name: t,
    keyPath: 'id',
    indexes: syncedIndexes(t),
  })),
  { name: 'meta', keyPath: 'key', indexes: [] },
  { name: 'sync_log', keyPath: 'id', indexes: ['_seq'] },
  // 去重表的主键是 `key`（与 `meta` 同一条口径，不是 `id`）；索引一个都不登记，理由见 LOCAL_TABLE_DDL 那段③。
  // 这一格必须与 `LOCAL_TABLE_DDL` / `WRITE_REQUIRED_COLUMNS` 同时加：只加 SQLite 那一侧，
  // 浏览器（与 apk 的 WebView）里就没有那个 store，第一次记录弹窗就抛 NotFoundError。
  { name: 'notified_keys', keyPath: 'key', indexes: [] },
]
