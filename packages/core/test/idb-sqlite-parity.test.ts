import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import { openIdbAdapter } from '../src/storage/idb.js'
import { openSqliteAdapter } from '../src/storage/sqlite.js'
import { META_KEYS, type StorageAdapter } from '../src/storage/adapter.js'
import { closeAll, mkTask, type LocalCols } from './helpers/adapter-factory.js'
import type { List, MetaRow, Reminder, Row, SyncLogRow, Tag, Task, TaskTag } from '../src/types.js'

// "一份 core、两端同构"的兜底：同一批写入送到 IndexedDB 与 SQLite 两个适配器，
// 六条读路径（get / byIndex / listDirty / changesSince / Tx.get / Tx.all）交出来的行必须逐字段相等。
// 只有两端的**写入调用序列**也完全一致，这个比较才成立，所以 applyWrites / snapshot 都只写一遍、两端各跑一次。
const uid = 'u1'
const T0 = 1_700_000_000_000
const LIST_ID = '00000000-0000-7000-8000-000000000001'
const LIST_A = '00000000-0000-7000-8000-0000000000c1'
const TASK_A = '00000000-0000-7000-8000-0000000000a1'
const TASK_B = '00000000-0000-7000-8000-0000000000a2'
const TASK_C = '00000000-0000-7000-8000-0000000000a3'
const TAG_A = '00000000-0000-7000-8000-0000000000d1'
const TAG_B = '00000000-0000-7000-8000-0000000000d2'
const TT_A = '00000000-0000-7000-8000-0000000000e1'
const REM_A = '00000000-0000-7000-8000-0000000000f1'
const LOG_A = 'log-1'

// 夹具必须给全每一列：SQLite 的 SELECT * 会带回 DDL 里的全部列（没写的就是 NULL），
// 而 IndexedDB 只会带回对象里真存在的那几个键 —— 少给一列就是两端的字段集合不等，正是这条测试要抓的。
const mkList = (id: string, over: Partial<List> = {}): List => ({
  id, user_id: uid, rev: 0, client_updated_at: T0, updated_at: T0, deleted_at: null,
  name: '收件箱', color: '#0a84ff', icon: 'inbox', sort_order: 1024, archived_at: null, ...over,
})
const mkTagRow = (id: string, over: Partial<Tag> = {}): Tag => ({
  id, user_id: uid, rev: 0, client_updated_at: T0, updated_at: T0, deleted_at: null,
  name: '重要', color: '#ff0000', ...over,
})
const mkTaskTag = (id: string, task_id: string, tag_id: string): TaskTag => ({
  id, user_id: uid, rev: 0, client_updated_at: T0, updated_at: T0, deleted_at: null, task_id, tag_id,
})
const mkReminder = (id: string, task_id: string): Reminder => ({
  id, user_id: uid, rev: 0, client_updated_at: T0, updated_at: T0, deleted_at: null,
  task_id, remind_at: T0 + 60_000, delivered_at: null, channel: 'local',
})

type Rec = Record<string, unknown>
const asRec = (v: unknown): Rec | undefined => (typeof v === 'object' && v !== null ? v as Rec : undefined)

/** `_seq` 由各自的存储分配，两个库里的数值天然不同：比形状与顺序时把它摘掉，比顺序时单独比。 */
const stripSeqDeep = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(stripSeqDeep)
  const rec = asRec(v)
  if (!rec) return v
  return Object.fromEntries(Object.entries(rec).filter(([k]) => k !== '_seq').map(([k, x]) => [k, stripSeqDeep(x)]))
}

const dirtyOrder = async (a: StorageAdapter): Promise<string[]> =>
  (await a.listDirty()).map((d) => `${d.table}:${d.row.id}`)
const changesOrder = async (a: StorageAdapter): Promise<string[]> =>
  (await a.changesSince(0)).map((c) => `${c.table}:${c.row.id}`)

/** 两端的写入序列：完全同一段代码跑两遍，所以任何"某一端多做/少做一次序号分配"都会露出来。 */
const applyWrites = async (a: StorageAdapter, ahead: number): Promise<void> => {
  await a.put<List>('lists', mkList(LIST_A))
  await a.put<Task>('tasks', mkTask(TASK_A, { list_id: LIST_ID }))
  // 这一行的时间戳故意比本机墙上时钟超前：delete 写墓碑时三个时间戳必须由它推出来（R6），
  // 于是两端的墓碑值相等、可以逐字段比较；只取 Date.now() 的实现会在这里红。
  await a.put<Task>('tasks', mkTask(TASK_B, {
    list_id: LIST_ID, parent_id: TASK_A, all_day: false, client_updated_at: ahead, updated_at: ahead,
  }))
  await a.put<Tag>('tags', mkTagRow(TAG_A))
  await a.put<TaskTag>('task_tags', mkTaskTag(TT_A, TASK_A, TAG_A))
  await a.put<Reminder>('reminders', mkReminder(REM_A, TASK_A))
  await a.put<MetaRow>('meta', { key: 'watermark', value: '7' })
  await a.put<SyncLogRow>('sync_log', {
    id: LOG_A, table_name: 'tasks', row_id: TASK_A, kind: 'conflict', message: '本地与服务器冲突',
    server_row: null, at: T0,
  })
  await a.putRemote<Task>('tasks', mkTask(TASK_C, { list_id: LIST_ID, rev: 42, all_day: false }))
  await a.delete('tasks', TASK_B)
  await a.markClean('tasks', [TASK_A])
  await a.tx(async (t) => { await t.put<Tag>('tags', mkTagRow(TAG_B, { name: '事务里建的标签', color: '#00ff00' })) })
}

/** 六条读路径一次取齐；键名固定，两端比较时字段集合本身就是断言的一部分。 */
const snapshot = async (a: StorageAdapter): Promise<Rec> => ({
  'get:lists': await a.get<List>('lists', LIST_A),
  'get:tasks:true': await a.get<Task>('tasks', TASK_A),
  'get:tasks:tombstone': await a.get<Task>('tasks', TASK_B),
  'get:tasks:remote': await a.get<Task>('tasks', TASK_C),
  'get:tags': await a.get<Tag>('tags', TAG_A),
  'get:tags:in-tx': await a.get<Tag>('tags', TAG_B),
  'get:task_tags': await a.get<TaskTag>('task_tags', TT_A),
  'get:reminders': await a.get<Reminder>('reminders', REM_A),
  'get:missing': await a.get<Task>('tasks', 'no-such-row'),
  'get:meta:watermark': await a.get<MetaRow>('meta', 'watermark'),
  'get:meta:user_id': await a.get<MetaRow>('meta', META_KEYS.user_id),
  'get:meta:seq': await a.get<MetaRow>('meta', META_KEYS.seq),
  'get:sync_log': await a.get<SyncLogRow>('sync_log', LOG_A),
  'byIndex:list_id': await a.byIndex<Task>('tasks', 'list_id', LIST_ID),
  'byIndex:parent_id': await a.byIndex<Task>('tasks', 'parent_id', TASK_A),
  'byIndex:tag_id': await a.byIndex<TaskTag>('task_tags', 'tag_id', TAG_A),
  'byIndex:task_id': await a.byIndex<TaskTag>('task_tags', 'task_id', TASK_A),
  'byIndex:_dirty': await a.byIndex<Task>('tasks', '_dirty', 1),
  'listDirty': await a.listDirty(),
  'changesSince:0': await a.changesSince(0),
  'tx:get': await a.tx(async (t) => t.get<Task>('tasks', TASK_A)),
  'tx:get:missing': await a.tx(async (t) => t.get<Task>('tasks', 'no-such-row')),
  'tx:all:tasks': await a.tx(async (t) => t.all<Task>('tasks')),
  'tx:all:tags': await a.tx(async (t) => t.all<Tag>('tags')),
  'tx:all:meta': await a.tx(async (t) => t.all<MetaRow>('meta')),
  'tx:all:sync_log': await a.tx(async (t) => t.all<SyncLogRow>('sync_log')),
})

const created: StorageAdapter[] = []
let n = 0
const open = async (): Promise<[StorageAdapter, StorageAdapter]> => {
  const idb = await openIdbAdapter(`tupor-parity-${String(++n)}`, uid)
  const sqlite = await openSqliteAdapter(':memory:', uid)
  created.push(idb, sqlite)
  return [idb, sqlite]
}

afterEach(async () => { await closeAll(created) })

describe('IDB / SQLite 同构', () => {
  it('同一批写入在六条读路径上逐字段一致（_seq 除外，它的口径由下一条单独比）', async () => {
    const [idb, sqlite] = await open()
    const ahead = Date.now() + 600_000
    await applyWrites(idb, ahead)
    await applyWrites(sqlite, ahead)
    // toStrictEqual：键的有无、null 与 undefined 的差别、boolean 与 0/1 的差别都算不一致。
    expect(stripSeqDeep(await snapshot(idb))).toStrictEqual(stripSeqDeep(await snapshot(sqlite)))
  })

  it('_seq 两端都是正整数，且行的先后顺序两端一致', async () => {
    const [idb, sqlite] = await open()
    const ahead = Date.now() + 600_000
    await applyWrites(idb, ahead)
    await applyWrites(sqlite, ahead)
    for (const a of [idb, sqlite]) {
      const rows = (await a.tx(async (t) => t.all<Task & LocalCols>('tasks')))
      for (const r of rows) expect(typeof r._seq).toBe('number')
      expect(rows.every((r) => r._seq > 0)).toBe(true)
    }
    // 顺序才是关键：同一段写入序列在两端得到同一个 _seq 排名，否则增量水位线一端会漏行。
    expect(await dirtyOrder(idb)).toEqual(await dirtyOrder(sqlite))
    expect(await changesOrder(idb)).toEqual(await changesOrder(sqlite))
    // 再钉一次绝对顺序（不只是"两端一样"）：墓碑那行的 _seq 是 delete 时重新分配的，
    // 所以它按删除时刻排序、而不是按建行之初排序 —— 谁把墓碑写成"不换序号"就在这里红。
    expect(await dirtyOrder(idb)).toEqual([
      'lists:00000000-0000-7000-8000-0000000000c1',
      'tags:00000000-0000-7000-8000-0000000000d1',
      `task_tags:${TT_A}`,
      `reminders:${REM_A}`,
      `tasks:${TASK_B}`,
      'tags:00000000-0000-7000-8000-0000000000d2',
    ])
    // 两端各做了几次序号分配也在这里对齐：meta 的 seq 行是计数器本身，写次数不同就是分配口径分叉。
    expect((await idb.get<MetaRow>('meta', META_KEYS.seq))?.value)
      .toBe((await sqlite.get<MetaRow>('meta', META_KEYS.seq))?.value)
  })

  it('boolean 在两端口径一致：库里存的表示不同，交出来的形状必须相同', async () => {
    const [idb, sqlite] = await open()
    const id = '00000000-0000-7000-8000-0000000000ab'
    for (const a of [idb, sqlite]) await a.put<Task>('tasks', mkTask(id, { all_day: false }))
    for (const a of [idb, sqlite]) {
      expect((await a.get<Task>('tasks', id))?.all_day).toBe(false)
      expect((await a.byIndex<Task>('tasks', 'list_id', LIST_ID))[0]?.all_day).toBe(false)
      expect((await a.listDirty()).map((d) => d.row).find((r) => r.id === id)).toBeDefined()
      expect((await a.tx(async (t) => (await t.get<Task>('tasks', id))?.all_day))).toBe(false)
      expect(await a.tx(async (t) => (await t.all<Task>('tasks'))[0]?.all_day)).toBe(false)
    }
    expect((await idb.get<Task>('tasks', id))?.all_day).toBe((await sqlite.get<Task>('tasks', id))?.all_day)
    for (const a of [idb, sqlite]) await a.put<Task>('tasks', mkTask(id, { all_day: true }))
    expect((await idb.get<Task>('tasks', id))?.all_day).toBe(true)
    expect((await sqlite.get<Task>('tasks', id))?.all_day).toBe(true)
  })

  it('墓碑在两端口径一致：三个时间戳都由被删那行推出来，所以可逐字段比', async () => {
    const [idb, sqlite] = await open()
    const ahead = Date.now() + 600_000
    for (const a of [idb, sqlite]) {
      await a.put<Task>('tasks', mkTask(TASK_B, { all_day: false, client_updated_at: ahead, updated_at: ahead }))
      await a.delete('tasks', TASK_B)
    }
    for (const a of [idb, sqlite]) {
      const tomb = await a.get<Task>('tasks', TASK_B)
      expect(tomb?.deleted_at).toBe(ahead + 1)
      expect(tomb?.client_updated_at).toBe(ahead + 1)
      expect(tomb?.updated_at).toBe(ahead + 1)
      expect(tomb?.all_day).toBe(false)
      expect(await dirtyOrder(a)).toContain(`tasks:${TASK_B}`)
    }
    expect(stripSeqDeep(await idb.get<Task>('tasks', TASK_B))).toStrictEqual(stripSeqDeep(await sqlite.get<Task>('tasks', TASK_B)))
  })

  it('写入口的拒绝口径一致：缺必填列与未登记列在两端的报错是同一句话', async () => {
    const [idb, sqlite] = await open()
    for (const a of [idb, sqlite]) {
      await expect(a.put<Task>('tasks', { id: 'ghost', title: '半个任务' } as unknown as Task))
        .rejects.toThrow(/表 tasks 缺少必填列 user_id/)
      const smuggled = { ...mkTask('smuggled'), effective_updated_at: 1 } as unknown as Row
      await expect(a.put('tasks', smuggled)).rejects.toThrow(/表 tasks 没有列 effective_updated_at/)
      expect(await a.get('tasks', 'ghost')).toBeUndefined()
      expect(await a.get('tasks', 'smuggled')).toBeUndefined()
      expect(await a.listDirty()).toHaveLength(0)
    }
  })
})
