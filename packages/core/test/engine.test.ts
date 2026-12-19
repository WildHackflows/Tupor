import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqliteAdapter } from '../src/storage/sqlite.js'
import { describeSyncEngine } from './helpers/engine-suite.js'
import { createFakeServer } from './helpers/fake-server.js'
import { MAX_PAGE } from '../src/sync/protocol.js'

// 用例本体在 test/helpers/engine-suite.ts：同一批引擎断言要在 SQLite 与 IndexedDB 上各跑一遍（spec §12），
// 这里只是 SQLite 那一端的入口（用文件库而不是 ':memory:'，好让 R7 的 close + 临时目录清理是真的）。
const dir = mkdtempSync(join(tmpdir(), 'tupor-engine-'))
let n = 0
describeSyncEngine('SQLite', () => openSqliteAdapter(join(dir, `e${++n}.sqlite`), '101'))
// 句柄由套件自己的 afterEach 关（R7）：还开着的文件句柄会让这个目录在 Windows 上删不掉。
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

// 这一段测的是**测试替身自己**，与适配器无关，所以放在 SQLite 入口而共享套件之外（跑两端纯属重复）。
// 为什么要钉：引擎的 pullAll 按"一页不超过 MAX_PAGE"设计（spec §6 的分页 1000 + 只往上报水位线）。
// 夹具的 pages 选项要是一次吐出 1500 行，"分页拉完 + 逐页落水位线"这条路就等于从来没被测过。
describe('createFakeServer 的分页上限', () => {
  it('pages 选项不许把一页撑到 MAX_PAGE 以上', async () => {
    const server = createFakeServer({ pages: 1 })
    for (let i = 0; i < MAX_PAGE + 500; i++) {
      server.serverRows.set(`tasks:p${i}`, { id: `p${i}`, rev: i + 1, client_updated_at: 1 })
    }
    const page = await server.api.pull(0)
    expect(page.rows).toHaveLength(MAX_PAGE)
    expect(page.has_more).toBe(true)
    expect(page.next_rev).toBe(MAX_PAGE)
  })
})
