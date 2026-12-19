import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import { describeStorageAdapter } from './helpers/adapter-factory.js'
import { openSqliteAdapter } from '../src/storage/sqlite.js'

// 每个用例一个独立文件库（:memory: 也行，但文件库才走得到 WAL 那条真实路径）。
// makeSecond 重开**上一个 make 用的那个文件**：共享契约里的 reopen 用例（R3）靠它把
// 「第二个实例不能发出比已存水位线更小的 _seq」这条保证测在两端，而不是只测在 SQLite 身上。
// 工厂收到的 `options`（看门狗的 lockTimeoutMs）原样转给适配器：排队用例调小超时时，
// SQLite 侧必须真的按它来，否则共享契约那条"大声失败"的用例会等满默认 2 秒。
const dir = mkdtempSync(join(tmpdir(), 'tupor-core-'))
let n = 0
let lastFile = ''

describeStorageAdapter(
  'SQLite',
  async (options) => {
    lastFile = join(dir, `c${++n}.sqlite`)
    return openSqliteAdapter(lastFile, 'u1', options)
  },
  async (options) => openSqliteAdapter(lastFile, 'u1', options),
)

// 适配器现在实现了 close()（R7），afterEach 已经把每个用例的句柄关掉，所以临时目录删得掉 ——
// 以前那句"交给系统临时目录回收"其实是在给 EPERM 打掩护。
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })
