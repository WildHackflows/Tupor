import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { LOCAL_ONLY_TABLES, SYNCED_TABLES } from '../src/columns.js'
import { CLIENT_INDEXES, LOCAL_TABLE_DDL, clientTableDdl } from '../src/storage/schema.js'
import { openSqliteAdapter } from '../src/storage/sqlite.js'
import { closeAll } from './helpers/adapter-factory.js'
import type { StorageAdapter } from '../src/storage/adapter.js'
import type { TaskTag } from '../src/types.js'

/**
 * 老库升级那一格的**索引**半边（SQLite 端，控制器 裁-3）。
 *
 * `notified-keys-migration.test.ts` 修的是本地**表**：只在 `storedVersion === 0` 时建表，
 * 于是 `user_version` 已经是 1 的老库里新表永远不出现。同一类洞在**索引**上一直留着：
 * `CLIENT_INDEXES` 也挂在 `if (storedVersion === 0)` 那一块里 —— 老库里后来新增的索引永远不会被建出来。
 * 差别只有一处，而那一处正是它难发现的原因：**缺索引不报错，只把查询变成全表扫描**，
 * 于是它的受害者不是"崩一次"，而是每一次 `byIndex` / 每一次增量 push 都慢一点，界面上毫无痕迹
 * （`IDB_STORES` 给 `sync_log` 声明了 `_seq` 索引，SQLite 侧不建就是 R8 那句"声明了却不建 = 一次全表扫描"）。
 *
 * 表名单这里是**派生**的（`clientTableDdl` + `LOCAL_TABLE_DDL`），与 `notified-keys-migration.test.ts`
 * 把表名单写死成字面量相反，理由是两条用例守的东西不同：那一条守"老库里缺**表**"，派生就把现场派没了；
 * 本条守"老库里缺**索引**"，而表必须齐（表不齐时 `CREATE INDEX` 直接抛，那是另一格）。
 * 表齐 + 派生 = 今后任何人往 `CLIENT_INDEXES` 加一条索引，这座老库夹具都会真的缺它，守卫才长期有效。
 * 索引名单则是写死的字面量子集，绝不能从 `CLIENT_INDEXES` 派生。
 */

/** 老库里**有**的索引（6 条，全是历史上真建过的那些）；其余 13 条是"新增的索引"，本条要它被补建出来。 */
const OLD_INDEXES = [
  'CREATE INDEX idx_tasks_list ON tasks(list_id);',
  'CREATE INDEX idx_tasks_dirty ON tasks(_dirty);',
  'CREATE INDEX idx_tasks_seq ON tasks(_seq);',
  'CREATE INDEX idx_reminders_dirty ON reminders(_dirty);',
  'CREATE INDEX idx_reminders_seq ON reminders(_seq);',
  'CREATE INDEX idx_sync_log_seq ON sync_log(_seq);',
]

const INDEX_RE = /^CREATE INDEX IF NOT EXISTS (\w+) ON (\w+)\(/

/** `CLIENT_INDEXES` 里登记的（索引名, 表名）：判据的唯一来源，加一条就自动多钉一条。 */
const expectedIndexes = (): Array<{ name: string; table: string }> => {
  const out: Array<{ name: string; table: string }> = []
  for (const ddl of CLIENT_INDEXES) {
    const m = INDEX_RE.exec(ddl)
    const name = m?.[1]
    const table = m?.[2]
    if (name === undefined || table === undefined) {
      throw new Error(`CLIENT_INDEXES 里有一句不是"CREATE INDEX IF NOT EXISTS <名> ON <表>(<列>)"的形状，本文件的解析要跟着改：${ddl}`)
    }
    out.push({ name, table })
  }
  return out
}

const dir = mkdtempSync(join(tmpdir(), 'tupor-idx-migrate-'))
let n = 0
const created: StorageAdapter[] = []
const track = async (a: Promise<StorageAdapter>): Promise<StorageAdapter> => {
  const adapter = await a
  created.push(adapter)
  return adapter
}

const indexNamesOf = (db: Database.Database, table: string): string[] =>
  db.prepare<[], { name: string }>(`PRAGMA index_list(${table})`).all().map((r) => r.name)

const objectsOf = (db: Database.Database): string[] =>
  db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name)

/** 造一份"表齐、user_version=1、但只有一小半索引"的老库，里面带上真实数据。 */
function makeIndexlessOldDb(file: string): void {
  const db = new Database(file)
  try {
    db.exec('BEGIN')
    for (const t of SYNCED_TABLES) db.exec(clientTableDdl(t))
    for (const t of LOCAL_ONLY_TABLES) db.exec(LOCAL_TABLE_DDL[t])
    for (const idx of OLD_INDEXES) db.exec(idx)
    db.exec("INSERT INTO meta (key, value) VALUES ('user_id', 'u1'), ('seq', '7')")
    db.prepare<[string, string, string, string, number, number, number, number, number, number], void>(
      'INSERT INTO tasks (id, user_id, title, list_id, priority, sort_order, all_day, client_updated_at, updated_at, rev) VALUES (?,?,?,?,?,?,?,?,?,?)',
    ).run('legacy-task', 'u1', '老库里就有的任务', '00000000-0000-7000-8000-00000000000a', 0, 1024, 1, 1, 1, 0)
    db.prepare<[string, string, string, string, number, number, number, number], void>(
      'INSERT INTO task_tags (id, user_id, task_id, tag_id, client_updated_at, updated_at, rev, _seq) VALUES (?,?,?,?,?,?,?,?)',
    ).run('tt-1', 'u1', 'legacy-task', 'tag-1', 1, 1, 0, 7)
    db.pragma('user_version = 1')
    db.exec('COMMIT')
  } catch (e) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw e
  } finally {
    db.close()
  }
}

afterEach(async () => { await closeAll(created) })
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

describe('老库（表齐、索引缺大半）用今天的适配器打开：索引每次开库补建', () => {
  it('夹具真的缺索引（前提自证）：缺的不是一条而是十三条，一条都不许是"其实已经有"', () => {
    const file = join(dir, `premise-${String(++n)}.sqlite`)
    makeIndexlessOldDb(file)
    const want = expectedIndexes()
    expect(CLIENT_INDEXES.length, 'CLIENT_INDEXES 空了，本文件就空转了').toBeGreaterThan(0)
    const db = new Database(file)
    try {
      const have = new Set(objectsOf(db))
      const missing = want.filter((x) => !have.has(x.name)).map((x) => x.name)
      expect(missing.sort()).toEqual([
        'idx_calendar_events_dirty', 'idx_calendar_events_seq', 'idx_calendar_events_start',
        'idx_lists_dirty', 'idx_lists_seq', 'idx_sync_log_at', 'idx_tags_dirty',
        'idx_tags_seq', 'idx_task_tags_dirty', 'idx_task_tags_seq', 'idx_task_tags_tag', 'idx_task_tags_task',
        'idx_tasks_parent',
      ])
      expect(missing.length, '老库里一条都不缺的话，下面所有断言都是空的').toBeGreaterThan(0)
      expect(db.prepare<[], { user_version: number }>('PRAGMA user_version').get()?.user_version).toBe(1)
    } finally { db.close() }
  })

  it('PRAGMA index_list 逐张表点得到 CLIENT_INDEXES 的每一条（不是只"跑过那句 DDL"）', async () => {
    const file = join(dir, `replay-${String(++n)}.sqlite`)
    makeIndexlessOldDb(file)
    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.close?.()
    // 断开适配器之后另开一条连接读盘：补建必须真的落进文件，而不是留在某个连接的内存里。
    const db = new Database(file)
    try {
      for (const { name, table } of expectedIndexes()) {
        expect(indexNamesOf(db, table), `${table} 的索引里没有 ${name}（每次开库补建没跑或没跑到这张表）`).toContain(name)
      }
      // 补建不许顺手毁掉老库已有的东西：老行还在、user_version 还是 1、计数器仍是 7（重放幂等的那一半）。
      expect(db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM tasks').get()?.n).toBe(1)
      expect(db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM task_tags').get()?.n).toBe(1)
      expect(db.prepare<[], { user_version: number }>('PRAGMA user_version').get()?.user_version).toBe(1)
      expect(JSON.parse(String(db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?').get('seq')?.value))).toBe(7)
    } finally { db.close() }
  })

  it('补建出来的索引真的被查询用到：byIndex 走得到行，查询计划里没有 SCAN（缺索引只是变慢，所以这句才是牙）', async () => {
    const file = join(dir, `used-${String(++n)}.sqlite`)
    makeIndexlessOldDb(file)
    const a = await track(openSqliteAdapter(file, 'u1'))
    // `task_tags.task_id` 那条索引（idx_task_tags_task）在老库里压根没有：它是"后来新增的那一条"。
    const rows = await a.byIndex<TaskTag>('task_tags', 'task_id', 'legacy-task')
    expect(rows.map((r) => r.id)).toEqual(['tt-1'])
    const db = new Database(file)
    try {
      const plan = db.prepare<[string], { detail: string }>('EXPLAIN QUERY PLAN SELECT * FROM task_tags WHERE task_id = ?').all('legacy-task')
      const detail = plan.map((r) => r.detail).join(' / ')
      expect(detail, `查询计划没有用上索引：${detail}`).toContain('USING INDEX idx_task_tags_task')
      expect(detail, '仍然是全表扫描 = 补建没跑').not.toContain('SCAN task_tags')
    } finally { db.close() }
  })

  it('重放是幂等的：同一座库连开两次，索引一条不多、老行一条不少', async () => {
    const file = join(dir, `twice-${String(++n)}.sqlite`)
    makeIndexlessOldDb(file)
    const first = await track(openSqliteAdapter(file, 'u1'))
    await first.close?.()
    let snapshot: string[] = []
    const probe = new Database(file)
    try { snapshot = objectsOf(probe).sort() } finally { probe.close() }

    const second = await track(openSqliteAdapter(file, 'u1'))
    await second.close?.()
    const db = new Database(file)
    try {
      expect(objectsOf(db).sort()).toEqual(snapshot)
      expect(db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM tasks').get()?.n).toBe(1)
      expect(db.prepare<[], { user_version: number }>('PRAGMA user_version').get()?.user_version).toBe(1)
    } finally { db.close() }
  })
})
