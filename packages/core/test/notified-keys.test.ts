import { describe, expect, it } from 'vitest'
import { LOCAL_ONLY_TABLES, SYNCED_TABLES, type LocalTable } from '../src/columns.js'
import { IDB_STORES, LOCAL_TABLE_DDL, WRITE_REQUIRED_COLUMNS } from '../src/storage/schema.js'
import type { NotifiedKeyRow } from '../src/types.js'

/**
 * Task 1（P3 批1）B 段：本地专用表 `notified_keys`（spec §6.2 R-P3-4）的**登记闭合**。
 *
 * 这格守的不变量只有一句话：**四张注册表互相覆盖，一处不漏**。它是本仓反复付过学费的那类洞 ——
 * "声明了却没有 / 写了却读不到"。受害者是每一次真实写入：
 *  - 漏 `columns.ts` 的 `LocalTable` → `put('notified_keys', …)` 压根编译不过，或更糟：`TableName` 里没它、
 *    `assertKnownTable` 在运行期抛"未知表"，端上闹钟响过一次就再也记不下"我响过了"→ 同一条提醒反复响；
 *  - 漏 `LOCAL_TABLE_DDL` → SQLite 侧没有那张表，第一次写就是 `no such table`；
 *  - 漏 `IDB_STORES` → IndexedDB 侧没有那个 store，同一个 bug 只在一端出现，而两端契约测不出漂移；
 *  - 漏 `WRITE_REQUIRED_COLUMNS` → IDB 没有 DDL 兜底，能写进一条 `key` 为空、既读不回也删不掉的行。
 *
 * "它不是同步表"那一半（`notified_keys ∉ SYNCED_TABLES`）在共享契约里按行为钉
 * （`helpers/adapter-factory.ts`：写满一批之后 `listDirty` / `changesSince` 必须一个字节都不带它），
 * 这里只钉注册表这一层的结构闭合 —— 两层各管各的，谁都别以为自己够用了。
 */

const LOCAL: readonly LocalTable[] = LOCAL_ONLY_TABLES

describe('本地表登记闭合（notified_keys）', () => {
  it('notified_keys 在 LocalTable 联合与 LOCAL_ONLY_TABLES 里，且不在 SYNCED_TABLES 里', () => {
    expect(LOCAL).toContain('notified_keys')
    expect(SYNCED_TABLES).not.toContain('notified_keys' as LocalTable)
    // 两张名单不许有交集：一张表同时可同步又本地专用 = 同一行两套生命周期，LWW 与 _dirty 互相打架。
    expect(LOCAL.filter((t) => (SYNCED_TABLES as readonly string[]).includes(t))).toEqual([])
  })

  it('每一张本地表都在 DDL / 必填列 / store 三处登记齐（漏一处就是"声明了却没有"）', () => {
    for (const t of LOCAL) {
      expect(LOCAL_TABLE_DDL[t], `${t} 没有建表语句`).toBeTruthy()
      expect(WRITE_REQUIRED_COLUMNS[t], `${t} 没有必填列表`).toBeTruthy()
      const store = IDB_STORES.find((s) => s.name === t)
      expect(store, `${t} 不在 IDB_STORES 里（IndexedDB 侧根本不会有那个 store）`).toBeDefined()
    }
  })

  it('notified_keys 的主键是 key，与 meta 同一条口径（不是 id）', () => {
    const store = IDB_STORES.find((s) => s.name === 'notified_keys')
    expect(store?.keyPath).toBe('key')
    expect(WRITE_REQUIRED_COLUMNS.notified_keys).toEqual(['key', 'at'])
    // R8 那条理由：声明了索引就必须真建出来；这张表不需要任何索引（读法只有全表扫 + 按 key 点查），
    // 所以这里钉的是"没声明"，将来谁加索引就得同时加建索引的语句。
    expect(store?.indexes).toEqual([])
  })

  it('SQLite 的 DDL 把主键列写成显式 NOT NULL，并把 _dirty 钉成默认 0', () => {
    const ddl = LOCAL_TABLE_DDL.notified_keys
    expect(ddl).toMatch(/key TEXT NOT NULL PRIMARY KEY/)
    expect(ddl).toMatch(/at INTEGER NOT NULL/)
    expect(ddl).toMatch(/_dirty INTEGER NOT NULL DEFAULT 0/)
    expect(ddl.startsWith('CREATE TABLE IF NOT EXISTS notified_keys'), '建表语句必须幂等：老库升级要能重放').toBe(true)
  })

  it('主键列少了 NOT NULL 就会被写进一条空主键行（R5 那条理由在这张表上同样成立）', () => {
    // 这条不是"读一遍 DDL 夸自己"：它钉的是 DDL 里那个字样与 WRITE_REQUIRED_COLUMNS 说同一件事。
    // 少了 NOT NULL（SQLite 的 rowid 表不会给 TEXT 主键自动加），`INSERT INTO notified_keys (at)` 会留下一条
    // key 为 NULL 的行 —— get('notified_keys', null) 读不到、按 key 删不掉，去重表从此只进不出。
    expect(LOCAL_TABLE_DDL.notified_keys).toContain('key TEXT NOT NULL PRIMARY KEY')
    expect(LOCAL_TABLE_DDL.notified_keys).toContain('_seq INTEGER')
  })

  it('NotifiedKeyRow 的行形状就是 DDL 的那两列（键 + 弹过的时刻）', () => {
    const row: NotifiedKeyRow = { key: 'a|1', at: 10 }
    expect(row.key).toBe('a|1')
    expect(row.at).toBe(10)
    // 必填列表里出现的列名必须真在行类型上：漂一个字就是"校验读的是一列、写的是另一列"。
    const cols = Object.keys(row)
    for (const c of WRITE_REQUIRED_COLUMNS.notified_keys) expect(cols).toContain(c)
  })
})
