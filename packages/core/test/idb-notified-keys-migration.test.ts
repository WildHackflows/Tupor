import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import { openDB } from 'idb'
import { openIdbAdapter } from '../src/storage/idb.js'
import { META_KEYS, type StorageAdapter } from '../src/storage/adapter.js'
import { closeAll, mkTask, type LocalCols } from './helpers/adapter-factory.js'
import type { NotifiedKeyRow, Task } from '../src/types.js'

/**
 * 老库升级那一格（IndexedDB 端）：与 `notified-keys-migration.test.ts` 是同一条裁决的另一端。
 *
 * **文件名必须以 `idb-` 开头** —— `vitest.config.ts` 的 `IDB_PATTERNS` 靠它把这一格路由进 jsdom 项目
 * （`core-idb`）；写成别的名字就会静默落回 `core-node`，那里没有 `indexedDB` 全局，
 * 而这个文件在两边都不红（配置注释里写的就是这次实测到的坑）。
 *
 * 守的不变量：新增本地 store 一定要把 `VERSION` 抬上去。`upgrade` 回调只在版本号变化时跑，
 * 已经在浏览器里存了一份 v1 库的用户，开库时不会得到那个新 store。
 * 受害者：真机上的老用户 —— 第一次记录"这条提醒我响过了"就抛 `NotFoundError: notified_keys`，
 * 于是同一条提醒在同一台手机上反复响，而新建库的测试永远走不到这条路。
 */
const OLD_STORES: Array<{ name: string; keyPath: 'id' | 'key'; indexes: string[] }> = [
  { name: 'lists', keyPath: 'id', indexes: ['_dirty', '_seq'] },
  { name: 'tasks', keyPath: 'id', indexes: ['_dirty', '_seq', 'list_id', 'parent_id'] },
  { name: 'tags', keyPath: 'id', indexes: ['_dirty', '_seq'] },
  { name: 'task_tags', keyPath: 'id', indexes: ['_dirty', '_seq', 'task_id', 'tag_id'] },
  { name: 'reminders', keyPath: 'id', indexes: ['_dirty', '_seq'] },
  { name: 'meta', keyPath: 'key', indexes: [] },
  { name: 'sync_log', keyPath: 'id', indexes: ['_seq'] },
]

const created: StorageAdapter[] = []
let n = 0
const nextName = (tag: string): string => `tupor-idb-migrate-${tag}-${String(++n)}`
/** 登记起来让 afterEach 统一 close()（R7）。 */
const track = async (name: string): Promise<StorageAdapter> => {
  const adapter = await openIdbAdapter(name, 'u1')
  created.push(adapter)
  return adapter
}

afterEach(async () => { await closeAll(created) })

/** 造一份"批1 之前"的库：version 1、七张 store、里面已经有一行任务与 meta 的计数器。 */
async function makeOldIdb(name: string): Promise<void> {
  const raw = await openDB(name, 1, {
    upgrade(db) {
      for (const s of OLD_STORES) {
        const store = db.createObjectStore(s.name, { keyPath: s.keyPath })
        for (const idx of s.indexes) store.createIndex(idx, idx)
      }
    },
  })
  try {
    const tx = raw.transaction(['tasks', 'meta', 'sync_log'], 'readwrite')
    await tx.objectStore('meta').put({ key: META_KEYS.user_id, value: 'u1', _dirty: 0, _seq: null })
    await tx.objectStore('meta').put({ key: META_KEYS.seq, value: '7', _dirty: 0, _seq: null })
    await tx.objectStore('tasks').put({ ...mkTask('legacy-task'), _dirty: 0, _seq: 7 })
    await tx.objectStore('sync_log').put({
      id: 'log-1', table_name: 'tasks', row_id: 'legacy-task', kind: 'conflict', message: '上一轮的冲突留痕', server_row: null, at: 1, _dirty: 0, _seq: null,
    })
    await tx.done
  } finally {
    raw.close()
  }
}

const storeNames = async (name: string): Promise<string[]> => {
  const raw = await openDB(name)
  try {
    return [...raw.objectStoreNames]
  } finally {
    raw.close()
  }
}

describe('老库（IndexedDB v1，没有 notified_keys store）用今天的适配器打开', () => {
  it('store 被补建出来：put/get/物理删都走得通，老行一行不少', async () => {
    const name = nextName('upgrade')
    await makeOldIdb(name)
    // 前提自证：夹具这次真的没有那一格（不然下面的断言全在空转）。
    expect(await storeNames(name)).not.toContain('notified_keys')

    const a = await track(name)

    const key = 'legacy|1700000000000'
    await a.put<NotifiedKeyRow>('notified_keys', { key, at: 1_700_000_000_000 })
    expect((await a.get<NotifiedKeyRow>('notified_keys', key))?.at).toBe(1_700_000_000_000)
    expect((await a.get<NotifiedKeyRow & LocalCols>('notified_keys', key))?._dirty).toBe(0)
    await a.delete('notified_keys', key)
    expect(await a.get<NotifiedKeyRow>('notified_keys', key)).toBeUndefined()

    // 补建 store 不许动老数据，也不许把脏队列弄脏（老行是 _dirty=0 的，新库不该重推一遍）。
    expect((await a.get<Task>('tasks', 'legacy-task'))?.title).toBe('任务')
    expect(await a.listDirty()).toHaveLength(0)
    expect(await storeNames(name)).toContain('notified_keys')
  })

  it('升级后 _seq 接着从老库的计数器往上走，本地表也照样拿到序号（水位线不倒退）', async () => {
    const name = nextName('seq')
    await makeOldIdb(name)
    const a = await track(name)
    await a.put<NotifiedKeyRow>('notified_keys', { key: 'k', at: 1 })
    const row = await a.get<NotifiedKeyRow & LocalCols>('notified_keys', 'k')
    expect(typeof row?._seq).toBe('number')
    expect(row?._seq ?? 0).toBeGreaterThan(7)
  })
})
