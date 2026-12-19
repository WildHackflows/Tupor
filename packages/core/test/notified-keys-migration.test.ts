import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { clientTableDdl } from '../src/storage/schema.js'
import { openSqliteAdapter } from '../src/storage/sqlite.js'
import { closeAll, mkTask, type LocalCols } from './helpers/adapter-factory.js'
import type { NotifiedKeyRow, Task } from '../src/types.js'
import type { StorageAdapter } from '../src/storage/adapter.js'

/**
 * 老库升级那一格（SQLite 端）：**批1 之前的库文件长什么样，这里就照着造一份**，
 * 然后交给今天的适配器打开。表名单是写死的字面量，不从 `LOCAL_TABLE_DDL` 派生 ——
 * 派生出来的话，加了 `notified_keys` 之后这个夹具就跟着一起长，那条"老库缺表"的现场永远造不出来。
 *
 * 守的不变量：建表这一段必须对**已存在的库**也跑得起（`CREATE TABLE IF NOT EXISTS` 是可重放的）。
 * 受害者：每一个已经在用 Web 端的用户 —— `user_version` 已经是 1，库里的表早就建好了，
 * 只在 `storedVersion === 0` 时建表的那句 gate 会让新表永远不出现，第一次记录弹窗就抛
 * `no such table: notified_keys`，而这条路径在**新建库**的测试里 100% 走不到。
 */
const OLD_SYNCED = ['lists', 'tasks', 'tags', 'task_tags', 'reminders'] as const
const OLD_META_DDL = `CREATE TABLE meta (key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL, _dirty INTEGER NOT NULL DEFAULT 0, _seq INTEGER);`
const OLD_SYNC_LOG_DDL = `CREATE TABLE sync_log (
  id TEXT NOT NULL PRIMARY KEY, table_name TEXT NOT NULL, row_id TEXT NOT NULL,
  kind TEXT NOT NULL, message TEXT NOT NULL, server_row TEXT, at INTEGER NOT NULL,
  _dirty INTEGER NOT NULL DEFAULT 0, _seq INTEGER);`
const OLD_INDEXES = [
  'CREATE INDEX idx_tasks_list ON tasks(list_id);',
  'CREATE INDEX idx_tasks_dirty ON tasks(_dirty);',
  'CREATE INDEX idx_tasks_seq ON tasks(_seq);',
  'CREATE INDEX idx_reminders_dirty ON reminders(_dirty);',
  'CREATE INDEX idx_reminders_seq ON reminders(_seq);',
  'CREATE INDEX idx_sync_log_seq ON sync_log(_seq);',
]

const dir = mkdtempSync(join(tmpdir(), 'tupor-migrate-'))
let n = 0
const created: StorageAdapter[] = []
const track = async (a: Promise<StorageAdapter>): Promise<StorageAdapter> => {
  const adapter = await a
  created.push(adapter)
  return adapter
}

/** 造一份"批1 之前"的库：七张表、user_version=1、里面已经有数据。 */
function makeOldDb(file: string): void {
  const db = new Database(file)
  try {
    db.exec('BEGIN')
    for (const t of OLD_SYNCED) db.exec(clientTableDdl(t))
    db.exec(OLD_META_DDL)
    db.exec(OLD_SYNC_LOG_DDL)
    for (const idx of OLD_INDEXES) db.exec(idx)
    db.exec("INSERT INTO meta (key, value) VALUES ('user_id', 'u1'), ('seq', '7')")
    db.prepare('INSERT INTO tasks (id, user_id, title, list_id, priority, sort_order, all_day, client_updated_at, updated_at, rev) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('legacy-task', 'u1', '老库里就有的任务', '00000000-0000-7000-8000-00000000000a', 0, 1024, 1, 1, 1, 0)
    db.prepare('INSERT INTO sync_log (id, table_name, row_id, kind, message, at) VALUES (?,?,?,?,?,?)')
      .run('log-1', 'tasks', 'legacy-task', 'conflict', '上一轮的冲突留痕', 1)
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

describe('老库（user_version=1，没有 notified_keys）用今天的适配器打开', () => {
  it('notified_keys 被补建出来，能 put/get/删，且老行一行不少', async () => {
    const file = join(dir, `migrate-${String(++n)}.sqlite`)
    makeOldDb(file)
    // 前提自证：这座库里真的没有那张表（夹具没造对的话，下面全部断言都是空的）。
    const before = new Database(file)
    try {
      const names = new Set(before.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name))
      expect(names.has('notified_keys'), '夹具没造对：老库里不该有 notified_keys').toBe(false)
      expect(before.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM tasks').get()?.n).toBe(1)
    } finally { before.close() }

    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.put<NotifiedKeyRow>('notified_keys', { key: 'legacy-task|1700000000000', at: 1_700_000_000_000 })
    expect((await a.get<NotifiedKeyRow>('notified_keys', 'legacy-task|1700000000000'))?.at).toBe(1_700_000_000_000)
    await a.delete('notified_keys', 'legacy-task|1700000000000')
    expect(await a.get<NotifiedKeyRow>('notified_keys', 'legacy-task|1700000000000')).toBeUndefined()

    const after = new Database(file)
    try {
      expect(after.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM tasks').get()?.n).toBe(1)
      // 绑参那一列要在 `prepare` 的类型参数里点出来（`prepare<[string], …>`，与 `sqlite-adapter.test.ts:115` 同一写法）：
      // 第 1 版写成了 `prepare<[], …>` 却给 `.get('legacy-task')` 传了一个参数，`tsc -p tsconfig.test.json` 直接判红。
      // 改的只有那个类型参数，SQL、绑定值与期望的中文标题一字未动。
      expect(after.prepare<[string], { title: string }>('SELECT title FROM tasks WHERE id = ?').get('legacy-task')?.title).toBe('老库里就有的任务')
      expect(after.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM sync_log').get()?.n).toBe(1)
      // 升级不许把 user_version 改掉：sqlite-adapter.test.ts 钉的是 1，`> SUPPORTED` 那条拒绝开库的护栏也靠它。
      // PRAGMA 的结果列名就是 `user_version`（SQLite 给的，不是别名），本文件第 1 版写成了 `.v` ——
      // 那读出来永远是 undefined，对任何库都判红，守不了任何事；这里是把读法的属性名改对，
      // 断言本身（还是 1）一字未动。同一个 PRAGMA 在 `sqlite-adapter.test.ts:46` 用的就是 `.user_version`。
      expect(after.prepare<[], { user_version: number }>('PRAGMA user_version').get()?.user_version).toBe(1)
    } finally { after.close() }
  })

  it('升级后的老库里，_seq 计数器接着往上走（补建表没把计数器行抹掉）', async () => {
    const file = join(dir, `seq-${String(++n)}.sqlite`)
    makeOldDb(file)
    const a = await track(openSqliteAdapter(file, 'u1'))
    // 老库的计数器是 7：新写入的序号必须比它大（R2 那个"绝不倒退"的水位线保证）。
    await a.put<NotifiedKeyRow>('notified_keys', { key: 'k', at: 1 })
    await a.put<Task>(
      'tasks',
      mkTask('after-migration'),
    )
    const row = await a.get<Task & LocalCols>('tasks', 'after-migration')
    expect(typeof row?._seq).toBe('number')
    expect(row?._seq ?? 0).toBeGreaterThan(7)
    expect((await a.get<NotifiedKeyRow & LocalCols>('notified_keys', 'k'))?._dirty).toBe(0)
  })
})
