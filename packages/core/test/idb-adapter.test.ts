import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import { openDB } from 'idb'
import { describeStorageAdapter, closeAll, mkTask, type LocalCols } from './helpers/adapter-factory.js'
import { openIdbAdapter } from '../src/storage/idb.js'
import { META_KEYS, type StorageAdapter } from '../src/storage/adapter.js'
import type { Row, Task } from '../src/types.js'

// ① 共享契约：helpers/adapter-factory.ts 那一份，SQLite 侧的接线在 storage-contract.test.ts，
//    这里给 IndexedDB 侧的接线 —— 同一批用例、不复制、不为某一端开特例。
// ② makeSecond 重开**同一个库名**：契约里的 reopen 用例（R2/R3）要求"第二个实例接着上一个
//    实例的 _seq 往上走"。fake-indexeddb 的实例挂在 globalThis.indexedDB 上，同一文件里同名库
//    就是同一份存储，所以 makeSecond 只要复用 lastName。
let n = 0
let lastName = ''

describeStorageAdapter(
  'IndexedDB',
  async (options) => {
    lastName = `tupor-idb-${String(++n)}`
    return openIdbAdapter(lastName, 'u1', options)
  },
  async (options) => openIdbAdapter(lastName, 'u1', options),
)

// —— 下面是 IndexedDB 这一端的实现细节（跨端行为一律写在共享契约里），与 sqlite-adapter.test.ts 对称。
const created: StorageAdapter[] = []
const track = async (a: Promise<StorageAdapter>): Promise<StorageAdapter> => {
  const adapter = await a
  created.push(adapter)
  return adapter
}
const openNamed = (name: string): Promise<StorageAdapter> => track(openIdbAdapter(name, 'u1'))
const nextName = (tag: string): string => `tupor-idb-${tag}-${String(++n)}`
const macrotask = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })

/** idb 的取值在类型上是 any，这里过一道运行时收窄，测试里不留 any。 */
const asRec = (v: unknown): Record<string, unknown> | undefined =>
  (typeof v === 'object' && v !== null ? v as Record<string, unknown> : undefined)

const seqOf = (row: (Task & LocalCols) | undefined): number => {
  if (typeof row?._seq !== 'number') throw new Error('适配器没有给行分配 _seq')
  return row._seq
}

afterEach(async () => { await closeAll(created) })

describe('IndexedDB 适配器实现细节', () => {
  it('_seq 住在 meta store 的 seq 行里，不在 JS 变量里', async () => {
    const name = nextName('seq-store')
    const a = await openNamed(name)
    await a.put<Task>('tasks', mkTask('t1'))
    const raw = await openDB(name)
    try {
      // 计数器就是 meta 里 key='seq' 的那一行（R2）：它必须跟发出去的序号对上。
      expect(asRec(await raw.get('meta', META_KEYS.seq))?.['value']).toBe('1')
      // 直接把库里那一行改大，下一个写入就得跟着跳 —— 只读 JS 副本的实现会在这里红。
      await raw.put('meta', { key: META_KEYS.seq, value: '500', _dirty: 0, _seq: null })
    } finally { raw.close() }
    await a.put<Task>('tasks', mkTask('t2'))
    expect(seqOf(await a.get<Task & LocalCols>('tasks', 't2'))).toBe(501)
    expect((await a.changesSince(500)).map((c) => c.row.id)).toEqual(['t2'])
  })

  it('两个实例各自开着 tx() 时，落地序号互不重复且严格往上走', async () => {
    // 快照期分配的序号只是"事务内可读"的占位：落地时以库里真实的计数器为准重新编号。
    // 少了这一步，第二个实例带旧基线提交就会发出与别人重复的 _seq，changesSince 从此漏行。
    const name = nextName('two-tx')
    const a = await track(openIdbAdapter(name, 'u1'))
    const b = await openIdbAdapter(name, 'u1')
    created.push(b)
    let releaseB!: () => void
    const gate = new Promise<void>((resolve) => { releaseB = resolve })
    // B 先开始：它把计数器基线读成 0，然后停在门槛上 —— 此刻它写的两行都还没落地。
    const bDone = b.tx(async (t) => {
      await t.put<Task>('tasks', mkTask('b1'))
      await gate
      await t.put<Task>('tasks', mkTask('b2'))
    })
    await macrotask()
    // A 在 B 还开着的时候提交自己的两行（两个实例各有各的队列，互不排队）。
    await a.tx(async (t) => {
      await t.put<Task>('tasks', mkTask('a1'))
      await t.put<Task>('tasks', mkTask('a2'))
    })
    releaseB()
    await bDone
    const seqs = {
      a1: seqOf(await a.get<Task & LocalCols>('tasks', 'a1')),
      a2: seqOf(await a.get<Task & LocalCols>('tasks', 'a2')),
      b1: seqOf(await a.get<Task & LocalCols>('tasks', 'b1')),
      b2: seqOf(await a.get<Task & LocalCols>('tasks', 'b2')),
    }
    expect(new Set(Object.values(seqs)).size).toBe(4)
    expect(seqs.a1).toBeLessThan(seqs.a2)
    // 同一次事务内部的两次写入也要保持提交顺序（序号按 ops 的提交顺序分配，不按表分组）。
    expect(seqs.b1).toBeLessThan(seqs.b2)
    expect(Math.min(seqs.b1, seqs.b2)).toBeGreaterThan(seqs.a2)
    // 保证的落点：从 A 的水位线出发，B 后来落地的那两行必须还看得见。
    expect((await a.changesSince(seqs.a2)).map((c) => c.row.id)).toEqual(['b1', 'b2'])
  })

  it('未登记的列名一律拒写，报的是与 SQLite 同一句白名单错误', async () => {
    const a = await openNamed(nextName('cols'))
    const smuggled = { ...mkTask('t1'), effective_updated_at: 1 } as unknown as Row
    // IDB 没有 DDL，白名单就是它唯一的"没有这一列"；漏了这层，多余字段会悄悄落库并跟着一起被 push。
    await expect(a.put('tasks', smuggled)).rejects.toThrow(/表 tasks 没有列 effective_updated_at/)
    expect(await a.get('tasks', 't1')).toBeUndefined()
    await expect(a.put('tasks', { 'id) VALUES (1);--': 'x' } as unknown as Row)).rejects.toThrow(/非法列名/)
    expect(await a.listDirty()).toHaveLength(0)
  })

  it('all_day 在库里存的就是 boolean，读回来还是 boolean（归一只在适配器层）', async () => {
    const name = nextName('bool')
    const a = await openNamed(name)
    await a.put<Task>('tasks', mkTask('t1', { all_day: false }))
    const raw = await openDB(name)
    const stored = asRec(await raw.get('tasks', 't1'))
    raw.close()
    // 与 SQLite 的差别只在"存的是什么"（那边是 0/1），六条读路径交出去的形状必须一致 ——
    // 那半条保证写在共享契约里，这里只钉住 IDB 侧的存储表示。
    expect(typeof stored?.['all_day']).toBe('boolean')
    expect(stored?.['all_day']).toBe(false)
    expect((await a.get<Task>('tasks', 't1'))?.all_day).toBe(false)
    expect(await a.tx(async (t) => (await t.get<Task>('tasks', 't1'))?.all_day)).toBe(false)
  })

  it('落地事务中途被驱动拒掉时事务要收尾：错误原样上抛、适配器继续可用、不留无人接住的 rejection', async () => {
    // 触发一条"过了入口校验、却在真事务里被驱动拒掉"的写：值是函数，结构化克隆不了（DataError）。
    // 失败点落在 `apply` 的循环中间 —— 上一版这里只在末尾 `await tx.done`，中途抛错时那条已经建好的
    // `done` promise 没人接：真浏览器里写请求失败会 abort 整个事务，于是变成一条 unhandledRejection，
    // 而 SQLite 侧同一条路径是"ROLLBACK 之后重抛"。现在两端都先把 `done` 排干再抛原错误（runIn）。
    // 取证范围要说清楚（诚实）：fake-indexeddb 对可达的这几条写失败**不 abort 事务**
    //（探过：`id: {}` 与不可克隆的值都是同步抛错、`done` 照样 resolve），
    // 所以第 ③ 条不会因为把排干删掉而红 —— 它是留给真实浏览器那条路径（索引键求值失败一类会 abort）
    // 的护栏。① ② ④ 钉的是这条错误路径的对外行为：错误必须原样到调用方（不许被吞、也不许被换成别的
    // 语义）、失败的那一行不许留在库里、失败之后队列与计数器都不许被卡住 —— 实现改成任何一种都会红。
    const a = await openNamed(nextName('tx-settle'))
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const unclonable = { ...mkTask('dc'), note: () => '这条值进不了结构化克隆' } as unknown as Task
      const err = await a.put<Task>('tasks', unclonable).then(() => undefined, (e: unknown) => e)
      // ① 驱动那句错误原样到了调用方（没被换成另一个语义、也没被吞掉）
      expect(err).toBeInstanceOf(Error)
      // ② 那一行没落地，脏队列也是空的
      expect(await a.get('tasks', 'dc')).toBeUndefined()
      expect(await a.listDirty()).toHaveLength(0)
      // ③ 让出几轮宏任务：没被接住的 `done` rejection 就是在这段时间里被报出来的
      await macrotask(); await macrotask(); await macrotask()
      expect(unhandled.map((r) => (r instanceof Error ? r.message : String(r)))).toEqual([])
      // ④ 适配器与计数器都没被这次失败卡住：下一次写入照常，且序号没被这次失败消耗
      await a.put<Task>('tasks', mkTask('after'))
      expect((await a.listDirty()).map((d) => d.row.id)).toEqual(['after'])
      expect(seqOf(await a.get<Task & LocalCols>('tasks', 'after'))).toBe(1)
      expect(await a.tx(async (t) => (await t.all<Task>('tasks')).map((r) => r.id))).toEqual(['after'])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('close() 之后入口大声失败、重复 close 幂等，且关的是连接不是数据', async () => {
    const name = nextName('close')
    const a = await openNamed(name)
    await a.put<Task>('tasks', mkTask('t1'))
    expect(typeof a.close).toBe('function')
    await a.close?.()
    await a.close?.() // 幂等：重复关不报错
    await expect(a.get('tasks', 't1')).rejects.toThrow(/已关闭/)
    await expect(a.put('tasks', mkTask('t2'))).rejects.toThrow(/已关闭/)
    await expect(a.tx(async () => undefined)).rejects.toThrow(/已关闭/)
    // 重开同一个库名：行还在，序号接着往上走（close 不是删库）。
    const b = await openNamed(name)
    expect((await b.get<Task>('tasks', 't1'))?.title).toBe('任务')
    await b.put<Task>('tasks', mkTask('t2'))
    expect(seqOf(await b.get<Task & LocalCols>('tasks', 't2')))
      .toBeGreaterThan(seqOf(await b.get<Task & LocalCols>('tasks', 't1')))
  })
})
