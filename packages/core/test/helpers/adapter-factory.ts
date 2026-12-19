import { describe, it, expect, afterEach } from 'vitest'
import { taskTagId } from '../../src/id.js'
import { ADAPTER_MESSAGES, META_KEYS, AdapterError, type StorageAdapter, type Tx } from '../../src/storage/adapter.js'
import type { MetaRow, NotifiedKeyRow, Row, Tag, Task, TaskTag } from '../../src/types.js'

// 这套断言要在 SQLite 与 IndexedDB 两个适配器上各跑一遍（spec §12），所以：
// ① 只接工厂、不 import 任何具体适配器；② 断言里不许出现 SQL / PRAGMA / IDB 事务这类单端才有的说法；
// ③ 每条用例都必须能被"另一端做错"打成红，否则就不算契约。
// ④ 泛型入口收 AnyRow（本地表也算行），所以这套里不再需要 `as unknown as Row` 那种谎。
// ⑤ 串行化口径（R1 现行版）：实例内**一条** promise 队列（实现在 src/storage/queue.ts，两端共用），
//    所有入口（含 `tx()` 自己）都排队；等待超过 lockTimeoutMs 才由看门狗大声失败。
//    这套里那两条排队/看门狗用例是这么读它的：
//    「外部调用方在 tx() 期间进来的读写必须等」+「第二个 tx() 跨宏任务发出来也必须等」。
//    看门狗那条错误还要带机器可读的 `code = 'LOCK_TIMEOUT'` 与 `retryable = true`（T6-m1）：
//    Task 11 按码决定"退避重试"还是"停下上报"，所以这里钉的是码，中文文案只当次要断言。
// ⑥ 句柄的活性也算契约：`Tx` 的四个方法绕开队列，所以句柄过了它那次事务就必须失效
//    （见「事务句柄过了它那次事务就失效」那条）。两端都给中文错误，断言只匹配关键词。
// ⑦ 用户可见文案住在 src/storage/errors.ts，两端共用同一份 —— 所以这套里可以有"整句相等"的断言
//    （上一轮两端各写一份时只能比关键词，比全文就会红；现在比全文正是抓漂移的地方）。
// ⑧ 那两句"整句相等"比的是常量对常量：把 errors.ts 改成英文、或丢了"怎么办"那一半，它依然绿，
//    而调用方看得见的就是那几个字。所以下面另有两个**字面量**（RESERVED_SEQ_MESSAGE /
//    STALE_TX_HANDLE_MESSAGE），同一个抛出消息再比一次字面量，把界面文案本身钉住。
// ⑨ `LOCK_TIMEOUT` + `retryable` 覆盖三处（裁决 R1 ③）：看门狗超时、构造期写、**运行期写**。
//    前两处上一轮已有用例，第三处现在也提到契约层面（见「运行期撞写锁同样给可重试的中文错误」那条），
//    两端都跑：撞锁真会失败的那一端必须给包装后的错误，不给失败只落库的那一端必须落库。

/** 适配器写入时附加的本地专用列：不属于业务行模型，所以读它们用交叉类型，不用 as any。 */
export type LocalCols = { _dirty: number; _seq: number }
type TaskRow = Task & LocalCols

/**
 * 两句**契约级用户可见文案**的字面量（⑧）：与 `src/storage/errors.ts` 里那两个值必须逐字相同。
 * 上一轮这两句只被钉成 `抛出消息 === ADAPTER_MESSAGES.x`，而抛出消息本来就取自那张表，
 * 于是表里的中文被改成英文、或者丢掉"怎么办"那一半时测试全绿 —— 这里补的是真正保护界面文案的那一手。
 * 不相等就是下面那两条整句断言红；改文案是 breaking change（见 round 2 报告 §12 第 1 条），不是本地重构。
 */
const RESERVED_SEQ_MESSAGE = 'meta 的 seq 行是 _seq 计数器的存放处（R2），不开放给 put/delete：' +
  '改写它会让序号退回已用过的值、changesSince 从此漏行，删掉它之后每次写入都取不到序号；要存别的东西请换一个 key'

const STALE_TX_HANDLE_MESSAGE = '事务句柄已失效：它属于的那次 tx() 已经结束（提交、回滚或随 close 结束）。' +
  '句柄绕开实例队列，继续用它会把读写悄悄落到此刻别的调用方正开着的事务里；' +
  '要改数据请重新调用 tx() 并用那次回调传进来的句柄'

/**
 * 造一个适配器实例。`make()` 给一个干净的存储；`makeSecond()` 重开**同一个**存储。
 *
 * `options.lockTimeoutMs` 是给看门狗用例调小等待上限用的（契约里那条死锁规则的超时值）。
 * 后端可以忽略它 —— 那时同一批用例只是按默认的 2000ms 等，仍然会过，只是慢一点。
 */
export interface AdapterFactoryOptions { lockTimeoutMs?: number }
type Make = (options?: AdapterFactoryOptions) => Promise<StorageAdapter>

const uid = 'u1'
const LIST_ID = '00000000-0000-7000-8000-000000000001'
// 夹具直接建行、不经过 validation.ts，但时间戳一律给正整数毫秒，免得留下自相矛盾的样本。
const T0 = 1_700_000_000_000

export const mkTask = (id: string, over: Partial<Task> = {}): Task => ({
  id, user_id: uid, rev: 0, client_updated_at: T0, updated_at: T0, deleted_at: null,
  list_id: LIST_ID, parent_id: null, title: '任务', note: '', due_at: null,
  all_day: true, priority: 0, done_at: null, sort_order: 1024, repeat_rule: null, repeat_from: null, ...over,
})

const mkTag = (id: string, over: Partial<Tag> = {}): Tag => ({
  id, user_id: uid, rev: 0, client_updated_at: T0, updated_at: T0, deleted_at: null,
  name: '重要', color: '#ff0000', ...over,
})

const mkMeta = (key: string, value: string): MetaRow => ({ key, value })

/** _seq 由存储分配；拿不到就直接失败，别让它以 undefined 的形态流进后面的断言。 */
const seqOf = (row: LocalCols | undefined): number => {
  if (typeof row?._seq !== 'number') throw new Error('适配器没有给行分配 _seq')
  return row._seq
}

const dirtyIds = async (a: StorageAdapter): Promise<string[]> => (await a.listDirty()).map((d) => d.row.id)
const dirtyOrder = async (a: StorageAdapter, limit?: number): Promise<string[]> =>
  (await a.listDirty(limit)).map((d) => `${d.table}:${d.row.id}`)
/** `Row` 联合里只有 Task 带 all_day，用 `in` 收窄，不写 cast。 */
const allDayOf = (row: Row | undefined): boolean | undefined => (row && 'all_day' in row ? row.all_day : undefined)

/** 让出事件循环：用来制造"事务正开着，另一个入口进来了"这个真实交错。 */
const macrotask = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })

/**
 * 取那次调用**被拒时的错误消息原文**。调用本该被拒却成功了就当场抛错 ——
 * 不写这种护栏的话，`p.then(() => '', …)` 会悄悄变成一条永不失败的断言（R12 讲的就是这个）。
 */
const rejectMessage = async (p: Promise<unknown>): Promise<string> =>
  await p.then(
    () => { throw new Error('预期这次调用被拒绝，但它成功了') },
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  )

/**
 * 取那次调用被拒时抛出的 `AdapterError`（契约 T6-m1：排队失败要带机器可读的 `code`）。
 * 类型不对就当场失败，不用 `if (e instanceof …)` 把后面的断言有条件地跳过。
 */
const rejectAdapterError = async (p: Promise<unknown>): Promise<AdapterError> =>
  await p.then(
    () => { throw new Error('预期这次调用被拒绝，但它成功了') },
    (e: unknown): AdapterError => {
      if (!(e instanceof AdapterError)) throw new Error(`看门狗抛的不是 AdapterError（没有 code/retryable），而是 ${String(e)}`)
      return e
    },
  )

/** 一次运行期写在"存储被别的实例占着"时的两种可接受结局之一（⑨）。 */
type ContentionOutcome = 'applied' | 'retryable-lock-conflict'

/**
 * 发一次运行期写，并把它**被拒时的形状**按契约 R1 ③ 验收一遍。
 *
 * 两端给的分支不同（这正是契约「串行化的边界」④ 已接受的偏离），但**分类口径**是同一份，
 * 所以这套断言两端都跑：
 * · 会失败的那一端：到调用方手里的必须是 `AdapterError`，`code = 'LOCK_TIMEOUT'`、`retryable === true`、
 *   中文说明带"怎么办"，并且把底层原错误留在 `cause` 上。裸的驱动错误 / 没有码 / retryable=false /
 *   把驱动那句英文原样端给调用方 / `cause` 丢了 —— 任意一种都当场抛错让用例红。
 * · 不会失败的那一端：写直接落地，只要求落库。
 * 所以本函数**不**规定走哪一支，只规定"两支之外没有第三支"：调用方拿到的失败永远可按码退避。
 * 本端撞锁的具体形状（哪个驱动码、`cause` 里是什么）钉在 sqlite-adapter.test.ts，不写在这儿。
 */
const contentionOutcome = async (label: string, p: Promise<unknown>): Promise<ContentionOutcome> =>
  await p.then(
    () => 'applied' as const,
    (e: unknown): ContentionOutcome => {
      if (!(e instanceof AdapterError)) {
        throw new Error(`${label}：运行期撞写锁时到调用方手里的必须是 AdapterError（Task 11 按 code 决定退避），实际是 ${String(e)}`)
      }
      expect(e.code, `${label}：锁冲突的错误码`).toBe('LOCK_TIMEOUT')
      expect(e.retryable, `${label}：锁冲突必须标成可重试`).toBe(true)
      expect(e.message, `${label}：给调用方看的那句话`).toMatch(/写锁/)
      expect(e.message, `${label}：那句话还要说清怎么办`).toMatch(/重试/)
      if (e.cause === undefined) {
        throw new Error(`${label}：包装后的错误必须把驱动层原错误留在 cause 上，否则排查时看不见真实原因`)
      }
      if (e.cause instanceof Error && e.cause.message) expect(e.message).not.toContain(e.cause.message)
      return 'retryable-lock-conflict' as const
    },
  )

/**
 * 一次 `await` 宏任务之后，这个 promise 到底跑完了没有？
 * 排队语义的唯一可观测面就是它：正在开的事务挡住队列时，答案必须是 'pending'；
 * 实现要是当场抛错就是 'rejected'，要是静默加入事务/立刻落库就是 'resolved' —— 三种都红。
 */
const settleState = async <T>(p: Promise<T>): Promise<'pending' | 'resolved' | 'rejected'> =>
  await Promise.race([
    p.then(() => 'resolved' as const, () => 'rejected' as const),
    macrotask().then(() => 'pending' as const),
  ])

/**
 * 用例内创建的适配器都登记在这里，`afterEach` 统一 `close()`（R7）。
 * 没关的文件句柄在 Windows 上会让临时目录删不掉（EPERM），跑一次泄漏一份。
 * 关失败也要把剩下的一关完（一个挂住的事务不该连带泄漏别的句柄），最后再把错误抛出去。
 */
export async function closeAll(adapters: StorageAdapter[]): Promise<void> {
  const failures: unknown[] = []
  for (const a of adapters.splice(0, adapters.length)) {
    try { await a.close?.() } catch (e) { failures.push(e) }
  }
  if (failures.length) throw failures[0]
}

/**
 * 同一套断言在 SQLite 与 IndexedDB 两个适配器上各跑一遍（spec §12 要求）。
 *
 * `makeSecond` 是可选的"重开同一个存储"工厂：给了它，reopen 用例（R3）就在两端各跑一遍；
 * 不给则退回 `make()`，于是每次 `make()` 都返回全新存储的实现**必须**传它，否则那条用例
 * 会因为第二个实例读不到前一个实例的行而红 —— 这条保证就是要在共享契约里被守住，
 * 放在 SQLite 私有测试里，IDB 侧会带着同一个 bug 全绿通过。
 */
export function describeStorageAdapter(name: string, make: Make, makeSecond?: Make): void {
  const created: StorageAdapter[] = []
  const open = async (factory: Make, options?: AdapterFactoryOptions): Promise<StorageAdapter> => {
    const a = await factory(options)
    created.push(a)
    return a
  }
  afterEach(async () => { await closeAll(created) })

  describe(`StorageAdapter 契约：${name}`, () => {
    it('put 后 get 到同一行，且自动标记 _dirty=1、分配递增 _seq', async () => {
      const a = await open(make)
      await a.put<Task>('tasks', mkTask('t1'))
      const r = await a.get<TaskRow>('tasks', 't1')
      expect(r?.title).toBe('任务')
      expect(r?._dirty).toBe(1)
      expect(typeof r?._seq).toBe('number')
    })

    it('put 同一 id 两次是 upsert 不是追加', async () => {
      const a = await open(make)
      await a.put<Task>('tasks', mkTask('t1'))
      const first = await a.get<TaskRow>('tasks', 't1')
      await a.put<Task>('tasks', mkTask('t1', { title: '改名' }))
      const dirty = await a.byIndex<TaskRow>('tasks', '_dirty', 1)
      expect(dirty).toHaveLength(1)
      expect(dirty[0]?.id).toBe('t1')
      const second = await a.get<TaskRow>('tasks', 't1')
      expect(second?.title).toBe('改名')
      // 覆盖写必须换一个新序号，否则 changesSince 的水位线会漏掉这次修改。
      expect(seqOf(second)).toBeGreaterThan(seqOf(first))
    })

    it('listDirty 只返回未清理的行，markClean 后消失', async () => {
      const a = await open(make)
      await a.put<Task>('tasks', mkTask('t1'))
      await a.put<Task>('tasks', mkTask('t2'))
      await a.markClean('tasks', ['t1'])
      expect(await dirtyIds(a)).not.toContain('t1')
      expect(await dirtyIds(a)).toContain('t2')
      // 清脏只是把标记抹掉，不是把行删掉，也不是把 rev 改掉。
      expect((await a.get<TaskRow>('tasks', 't1'))?._dirty).toBe(0)
      expect((await a.get<Task>('tasks', 't1'))?.title).toBe('任务')
    })

    it('listDirty(limit) 是跨表的全局上限，不是逐表上限', async () => {
      const a = await open(make)
      await a.put<Task>('tasks', mkTask('t1'))
      await a.put<Tag>('tags', mkTag('g1'))
      await a.put<Task>('tasks', mkTask('t2'))
      await a.put<Tag>('tags', mkTag('g2'))
      expect(await dirtyOrder(a)).toEqual(['tasks:t1', 'tags:g1', 'tasks:t2', 'tags:g2'])
      // 逐表上限会返回 3×2=... 总之是 4 条；spec §6 的"单次上限 500 行"按总量算。
      expect(await dirtyOrder(a, 3)).toEqual(['tasks:t1', 'tags:g1', 'tasks:t2'])
      expect(await dirtyOrder(a, 1)).toEqual(['tasks:t1'])
      expect(await a.listDirty(0)).toHaveLength(0)
    })

    it('delete 在同步表是写墓碑，在本地表是物理删除', async () => {
      const a = await open(make)
      await a.put<Task>('tasks', mkTask('t1'))
      await a.delete('tasks', 't1')
      const tomb = await a.get<TaskRow>('tasks', 't1')
      expect(tomb?.deleted_at).not.toBeNull()
      expect(tomb?.title).toBe('任务')
      // 墓碑必须仍然待推送，否则删除永远同步不上去。
      expect(await dirtyIds(a)).toEqual(['t1'])
      // 本地表写一行之后脏队列必须还是只有那一行：本地表一旦被算进脏标记，这里就变成 2 条。
      // （R12：以前这里写的是 `not.toContain('watermark')`，那条永不失败。）
      await a.put('meta', mkMeta('watermark', '9'))
      expect(await dirtyIds(a)).toEqual(['t1'])
      expect((await a.get<MetaRow>('meta', 'watermark'))?.value).toBe('9')
      await a.delete('meta', 'watermark')
      expect(await a.get<MetaRow>('meta', 'watermark')).toBeUndefined()
    })

    it('墓碑的时间戳不会低于它要删除的那行（时钟落后时删除不被复活）', async () => {
      const a = await open(make)
      // 对端时钟超前（等价于本机时钟落后）：这行的 client_updated_at 比本机墙上时钟更大。
      const ahead = Date.now() + 60_000
      await a.put<Task>('tasks', mkTask('t1', { client_updated_at: ahead, updated_at: ahead }))
      await a.delete('tasks', 't1')
      const tomb = await a.get<Task>('tasks', 't1')
      expect(tomb?.deleted_at).not.toBeNull()
      // 三个时间戳都必须严格大于被删那行的值，否则 LWW 把冲突判给对端、删除被"复活"（R6）。
      expect(tomb?.client_updated_at).toBeGreaterThan(ahead)
      expect(tomb?.updated_at).toBeGreaterThan(ahead)
      expect(tomb?.deleted_at ?? 0).toBeGreaterThan(ahead)
    })

    it('缺必填列的 put 被拒绝，不会留下一条读不回来却能被 push 的行', async () => {
      const a = await open(make)
      // 有 id、没 user_id / 时间戳：没有 NOT NULL 时这条会写成功，
      // 而且全表读会把它带出来 —— 一个看不见又能被 push 的行（R5）。
      await expect(a.put<Task>('tasks', { id: 'ghost', title: '半个任务' } as unknown as Task)).rejects.toThrow()
      expect(await a.get<Task>('tasks', 'ghost')).toBeUndefined()
      expect(await a.listDirty()).toHaveLength(0)
      expect(await a.tx(async (t) => (await t.all<Task>('tasks')).map((r) => r.id))).toEqual([])
      await a.put<Task>('tasks', mkTask('whole'))
      expect(await dirtyIds(a)).toEqual(['whole'])
      expect(await a.tx(async (t) => (await t.all<Task>('tasks')).map((r) => r.id))).toEqual(['whole'])
    })

    it('putRemote 写入的行 _dirty=0（服务器版本不被当成待推送）', async () => {
      const a = await open(make)
      await a.putRemote<Task>('tasks', { ...mkTask('t9'), rev: 42 })
      expect(await a.listDirty()).toHaveLength(0)
      expect((await a.get<Task>('tasks', 't9'))?.rev).toBe(42)
      expect((await a.get<TaskRow>('tasks', 't9'))?._dirty).toBe(0)
    })

    it('byIndex 支持 list_id / parent_id / task_id / tag_id', async () => {
      const a = await open(make)
      await a.put<Task>('tasks', mkTask('t1', { list_id: LIST_ID }))
      await a.put<Task>('tasks', mkTask('t2', { list_id: LIST_ID, parent_id: 't1' }))
      expect(await a.byIndex('tasks', 'parent_id', 't1')).toHaveLength(1)
      expect(await a.byIndex('tasks', 'list_id', LIST_ID)).toHaveLength(2)
      const tt: TaskTag = {
        id: taskTagId('t1', 'g1'), user_id: uid, rev: 0, client_updated_at: T0, updated_at: T0,
        deleted_at: null, task_id: 't1', tag_id: 'g1',
      }
      await a.put<TaskTag>('task_tags', tt)
      expect(await a.byIndex('task_tags', 'task_id', 't1')).toHaveLength(1)
      expect(await a.byIndex('task_tags', 'tag_id', 'g1')).toHaveLength(1)
    })

    it('查没有登记的索引明确失败，不会静默返回空数组', async () => {
      const a = await open(make)
      await a.put<Task>('tasks', mkTask('t1'))
      await a.put<Tag>('tags', mkTag('g1'))
      // tags 的索引能力表（schema.ts 的 IDB_STORES）里没有 list_id：静默返回 [] 会被上层
      // 读成"这个标签下没有东西"，必须抛。（R8：'user_id' 已从 IndexName 删掉，压根编译不过。）
      await expect(a.byIndex('tags', 'list_id', LIST_ID)).rejects.toThrow()
      // 本地表 meta 一个索引都没有，同理。
      await a.put('meta', mkMeta('watermark', '1'))
      await expect(a.byIndex('meta', '_seq', 1)).rejects.toThrow()
      expect(await a.byIndex('tasks', 'list_id', LIST_ID)).toHaveLength(1)
    })

    it('boolean 列从六个读入口回来都还是 boolean（归一只在适配器层）', async () => {
      const a = await open(make)
      const id = '00000000-0000-7000-8000-00000000000b'
      await a.put<Task>('tasks', mkTask(id, { all_day: false }))
      // 非事务四个入口
      expect((await a.get<Task>('tasks', id))?.all_day).toBe(false)
      expect((await a.byIndex<Task>('tasks', 'list_id', LIST_ID))[0]?.all_day).toBe(false)
      const fromDirty = (await a.listDirty()).map((d) => d.row).find((r) => r.id === id)
      expect(allDayOf(fromDirty)).toBe(false)
      const fromChanges = (await a.changesSince(0)).map((c) => c.row).find((r) => r.id === id)
      expect(allDayOf(fromChanges)).toBe(false)
      // 事务句柄那两个入口必须同形状（R11）：事务内外读到不同形状，Task 11 压批时才会炸。
      expect(await a.tx(async (t) => [
        (await t.get<Task>('tasks', id))?.all_day,
        (await t.all<Task>('tasks'))[0]?.all_day,
      ] as const)).toEqual([false, false])
      await a.put<Task>('tasks', mkTask(id, { all_day: true }))
      expect((await a.get<Task>('tasks', id))?.all_day).toBe(true)
      expect(await a.tx(async (t) => (await t.all<Task>('tasks'))[0]?.all_day)).toBe(true)
    })

    it('changesSince 按本地 _seq 增量返回跨表行', async () => {
      const a = await open(make)
      await a.put<Task>('tasks', mkTask('t1'))
      const base = seqOf(await a.get<TaskRow>('tasks', 't1'))
      await a.put<Tag>('tags', mkTag('g1'))
      expect((await a.changesSince(base)).map((c) => c.table)).toEqual(['tags'])
      // 再各写一行：跨表结果必须按 _seq 全局排序，而不是按表分组返回。
      await a.put<Task>('tasks', mkTask('t2'))
      await a.put<Tag>('tags', mkTag('g2'))
      const all = await a.changesSince(base)
      expect(all.map((c) => `${c.table}:${c.row.id}`)).toEqual(['tags:g1', 'tasks:t2', 'tags:g2'])
    })

    it('重开同一个存储的第二个实例接着上一个实例的 _seq 往上走', async () => {
      const first = await open(make)
      await first.put<Task>('tasks', mkTask('first'))
      const firstSeq = seqOf(await first.get<TaskRow>('tasks', 'first'))
      const second = await open(makeSecond ?? make)
      // 同一个存储、不是新库：上一个实例写下的行必须读得到。
      expect((await second.get<Task>('tasks', 'first'))?.title).toBe('任务')
      await second.put<Task>('tasks', mkTask('second'))
      const secondSeq = seqOf(await second.get<TaskRow>('tasks', 'second'))
      expect(secondSeq).toBeGreaterThan(firstSeq)
      // 两个实例同时活着时也一样：第一个实例后续的写入不能退回老水位线（R2）。
      await first.put<Task>('tasks', mkTask('third'))
      const thirdSeq = seqOf(await first.get<TaskRow>('tasks', 'third'))
      expect(thirdSeq).toBeGreaterThan(secondSeq)
      // 这条保证的落点就是水位线：从 A 的序号出发，B 与 A 后续的写入都还要看得见。
      expect((await second.changesSince(firstSeq)).map((c) => `${c.table}:${c.row.id}`))
        .toEqual(['tasks:second', 'tasks:third'])
    })

    it('tx 内多次写要么全成要么全失败（回滚不留半写状态）', async () => {
      const a = await open(make)
      await expect(a.tx(async (t) => {
        await t.put<Task>('tasks', mkTask('tA'))
        throw new Error('boom')
      })).rejects.toThrow('boom')
      expect(await a.get('tasks', 'tA')).toBeUndefined()
      expect(await a.listDirty()).toHaveLength(0)
      const count = await a.tx(async (t) => {
        await t.put<Task>('tasks', mkTask('tB'))
        await t.put<Task>('tasks', mkTask('tC'))
        await t.del('tasks', 'tC')
        await t.del('meta', 'never-existed')
        return (await t.all<Task>('tasks')).length
      })
      expect(count).toBe(2)
      expect((await a.get<Task>('tasks', 'tB'))?.title).toBe('任务')
      // 事务里的 del 走的是同一条墓碑语义，而不是偷偷物理删。
      expect((await a.get<Task>('tasks', 'tC'))?.deleted_at).not.toBeNull()
    })

    it('事务句柄过了它那次事务就失效：不许把写悄悄塞进别人的事务', async () => {
      // 交接项：句柄的四个方法绕开实例队列（它本来就是当前事务的一部分），所以"过期还在用"的句柄
      // 会把数据直接落进此刻别人正开着的那次事务 —— 两端都必须拦住，而且给中文错误。
      // 这条断言不含 SQL / IDB 事务这类单端说法：SQLite 与 IndexedDB 都必须以同一形状失败。
      const a = await open(make)
      let stale!: Tx
      await a.tx(async (t) => {
        stale = t
        await t.put<Task>('tasks', mkTask('kept'))
      })
      expect((await a.get<Task>('tasks', 'kept'))?.title).toBe('任务')
      // 四个入口全都要拦住：过期句柄上的读同样会读到"别人事务里"还没提交的东西。
      await expect(stale.put<Task>('tasks', mkTask('late'))).rejects.toThrow(/句柄/)
      await expect(stale.get('tasks', 'kept')).rejects.toThrow(/句柄/)
      await expect(stale.all<Task>('tasks')).rejects.toThrow(/句柄/)
      await expect(stale.del('tasks', 'kept')).rejects.toThrow(/句柄/)
      expect(await a.get('tasks', 'late')).toBeUndefined()
      // 整句相等（不只比关键词）：两端 import 的是 errors.ts 里同一个常量，谁在自己那端另写一句就红。
      expect(await rejectMessage(stale.all<Task>('tasks'))).toBe(ADAPTER_MESSAGES.staleTxHandle)
      // 同一条消息再跟**字面量**比一次（⑧）：上面那句是常量对抛出，常量表本身被改掉时它跟着一起动，
      // 抓不到"文案从中文变成英文 / 丢了怎么办那一半"。字面量动不了，所以那两种改法都会在这里红。
      expect(await rejectMessage(stale.get('tasks', 'kept'))).toBe(STALE_TX_HANDLE_MESSAGE)
      expect(await rejectMessage(stale.all<Task>('tasks'))).toBe(STALE_TX_HANDLE_MESSAGE)
      // 回滚掉的那次事务留下的句柄同样失效，而且它的回滚不会半途变成写入。
      let rolled!: Tx
      await expect(a.tx(async (t) => { rolled = t; throw new Error('boom') })).rejects.toThrow('boom')
      await expect(rolled.put<Task>('tasks', mkTask('after-rollback'))).rejects.toThrow(/句柄/)
      expect(await a.get('tasks', 'after-rollback')).toBeUndefined()
      // 关键的一条：拿旧句柄往"此刻正开着的那次事务"里塞写，必须被拒，而不是悄悄并进去。
      const outcome = await a.tx(async (t) => {
        const smuggled = await stale.put<Task>('tasks', mkTask('smuggled')).then(() => 'joined' as const, () => 'rejected' as const)
        await t.put<Task>('tasks', mkTask('own'))
        return smuggled
      })
      expect(outcome).toBe('rejected')
      expect(await a.get('tasks', 'smuggled')).toBeUndefined()
      expect((await a.get<Task>('tasks', 'own'))?.title).toBe('任务')
      // 被拒的只是那个过期句柄，队列与适配器都还活着。
      await a.put<Task>('tasks', mkTask('still-alive'))
      expect(await dirtyIds(a)).toContain('still-alive')
    })

    it('tx 开着期间另一个调用方的读写只是等待：既不加入事务，也不当场报错', async () => {
      const a = await open(make)
      let begun!: () => void
      const began = new Promise<void>((resolve) => { begun = resolve })
      let release!: () => void
      const held = new Promise<void>((resolve) => { release = resolve })
      const running = a.tx(async (t) => {
        await t.put<Task>('tasks', mkTask('in-tx'))
        begun()
        await held
        // 回滚带走句柄写下的那一行；排在后面的那几个入口必须活过它。
        throw new Error('boom')
      })
      await began
      // 事务真的开着了。这五个入口此刻什么都还没做 —— 既不静默落进这次事务，也不报错。
      const deferredWrite = a.put<Task>('tasks', mkTask('standalone'))
      const deferredRead = a.get<Task>('tasks', 'in-tx')
      const deferredList = a.listDirty()
      // 空批次与非空批次排在同一条队列里（以前 `markClean(t, [])` 在入口包装之前就 return，
      // 于是"空批次能插队、非空批次不能"这种不对称悄悄存在）。
      const emptyBatch = a.markClean('tasks', [])
      const realBatch = a.markClean('tasks', ['in-tx'])
      const deferredRemote = a.putRemote<Task>('tasks', mkTask('remote', { rev: 7 }))
      const deferredByIndex = a.byIndex<Task>('tasks', 'list_id', LIST_ID)
      const deferredChanges = a.changesSince(0)
      const states: readonly Promise<unknown>[] = [
        deferredWrite, deferredRead, deferredList, emptyBatch, realBatch,
        deferredRemote, deferredByIndex, deferredChanges,
      ]
      // 先把"还在排队"这件事一次观测完，再放开这次事务：中途 expect 失败也不会把事务挂在那里
      // 让 afterEach 的 close() 跟着一起红（用例自己失败就够吵了）。
      const observed = await Promise.all(states.map((p) => settleState(p)))
      release()
      expect(observed).toEqual([
        'pending', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending',
      ])
      await expect(running).rejects.toThrow('boom')
      await expect(deferredWrite).resolves.toBeUndefined()
      // 排在回滚之后的读看见的是"没有这一行"：它要是静默加入了那次事务，就会读出未提交的行。
      await expect(deferredRead).resolves.toBeUndefined()
      await expect(emptyBatch).resolves.toBeUndefined()
      await expect(realBatch).resolves.toBeUndefined()
      await expect(deferredRemote).resolves.toBeUndefined()
      // FIFO：轮到 deferredList 时，那笔排队的写已经落库、而回滚掉的那一行不算脏。
      expect((await deferredList).map((d) => d.row.id)).toEqual(['standalone'])
      expect((await deferredByIndex).map((r) => r.id)).not.toContain('in-tx')
      expect((await deferredChanges).map((c) => c.row.id)).not.toContain('in-tx')
      // 这就是 R1 要守的那件事：调用方以为落库的写，不会被别处的回滚带走。
      expect((await a.get<Task>('tasks', 'standalone'))?.title).toBe('任务')
      expect((await a.get<TaskRow>('tasks', 'remote'))?._dirty).toBe(0)
      expect(await a.get('tasks', 'in-tx')).toBeUndefined()
      expect(await dirtyIds(a)).toEqual(['standalone'])
    })

    it('第二个 tx() 跨过宏任务再发出也只是排队，两次回调都跑完、写入都看得见', async () => {
      const a = await open(make)
      const done: string[] = []
      const one = a.tx(async (t) => {
        await t.put<Task>('tasks', mkTask('a1'))
        await macrotask()
        await t.put<Task>('tasks', mkTask('a2'))
        done.push('one')
      })
      // 让第一个事务真的 BEGIN 并正开着：第二个 tx() 必须在"已经有事务在跑"的时刻发出去。
      // 同一轮里一起发出去是抓不到这件事的 —— 那时两个都还没轮到执行，纯靠顺序运气。
      await macrotask()
      const two = a.tx(async (t) => {
        await t.put<Task>('tasks', mkTask('b1'))
        await macrotask()
        await t.put<Task>('tasks', mkTask('b2'))
        done.push('two')
      })
      // 排队、不是抛错：此刻它既没成功也没失败。
      expect(await settleState(two)).toBe('pending')
      await Promise.all([one, two])
      expect(done).toEqual(['one', 'two'])
      expect((await dirtyIds(a)).sort()).toEqual(['a1', 'a2', 'b1', 'b2'])
      // 序号顺序 = 提交顺序：两次事务各写两行，交错执行会排成 a1,b1,a2,b2。
      const rows = await a.tx(async (t) => t.all<TaskRow>('tasks'))
      expect(rows.slice().sort((x, y) => x._seq - y._seq).map((r) => r.id)).toEqual(['a1', 'a2', 'b1', 'b2'])
    })

    it('tx 的回调里用适配器句柄而不是传进来的 Tx 时大声失败，不会无声卡死', async () => {
      // 看门狗，不是识别：平台无关的代码问不出"这次调用是不是从当前回调里发出来的"。
      const a = await open(make, { lockTimeoutMs: 50 })
      const deadlock = a.tx(async (t) => {
        await t.put<Task>('tasks', mkTask('outer'))
        // 这次写排在"正在等它返回"的这次事务后面，永远送不到 —— 必须超时大声失败。
        return a.put<Task>('tasks', mkTask('inner'))
      })
      await expect(deadlock).rejects.toThrow(/死锁/)
      // 交接项 T6-m1：同一次失败还要**能被机器分类**。Task 11 要区分"锁超时=瞬时，退避后重试"与真故障，
      // 靠匹配中文文案的话，任何一次措辞调整都会让引擎把可重试的失败当故障停掉（或反过来无限重试）。
      const err = await rejectAdapterError(deadlock)
      expect(err.code).toBe('LOCK_TIMEOUT')
      expect(err.retryable).toBe(true)
      // 外层回调因此失败 → 整笔回滚，两条都不留；适配器与队列都还活着。
      expect(await a.get('tasks', 'outer')).toBeUndefined()
      expect(await a.get('tasks', 'inner')).toBeUndefined()
      expect(await a.listDirty()).toHaveLength(0)
      await a.put<Task>('tasks', mkTask('after'))
      expect(await dirtyIds(a)).toEqual(['after'])
      expect(await a.tx(async (t) => {
        await t.put<Task>('tasks', mkTask('in-tx'))
        return (await t.all<Task>('tasks')).length
      })).toBe(2)
    })

    it('运行期撞写锁同样给可重试的中文错误：别的实例持有写事务时第二实例的两个写入口都按码可退避', async () => {
      // 契约 R1 ③ 的覆盖面（裁决版）：`code = 'LOCK_TIMEOUT'` + `retryable = true` 不只属于看门狗，
      // 也属于**运行期的写**撞上的存储占用 —— 上一轮只在构造期换了码，运行期还是把驱动那句英文
      // 原样端给调用方，而用例（sqlite-adapter.test.ts）把那个形状钉成了契约。
      // 两个运行期写入口各撞一次，两处包装点都要过：非事务的 `put`，与 `tx()` 里的那次写
      //（本端把它们汇到哪一个内部函数里是实现细节，钉在 sqlite-adapter.test.ts，不写在这儿）。
      // 这条跑在两端，但两端落的分支不同（「串行化的边界」④ 已接受的偏离），两半都要过：
      // · 会失败的那一端：必须给包装后的 AdapterError，底层原错误留在 cause。
      // · 不会失败的那一端：写直接落地；但"不许有第三种形状（裸的驱动错误）"、
      //   "占用者提交后重发同一笔写必成功"、"序号互不重复"这三半在本端同样有牙。
      const holder = await open(make)
      const other = await open(makeSecond ?? make)
      let begun!: () => void
      const began = new Promise<void>((resolve) => { begun = resolve })
      let release!: () => void
      const holding = new Promise<void>((resolve) => { release = resolve })
      const holderTx = holder.tx(async (t) => {
        await t.put<Task>('tasks', mkTask('lock-holder'))
        begun()
        // 占用者真的持有这次写事务（不放开）：此刻另一边的写要么等锁、要么按码失败，不许静默卡死。
        await holding
      })
      await began

      /** 撞一次锁：错误形状按契约 R1 ③ 验收，并且必须是**快速失败**而不是挂死。 */
      const contend = async (label: string, op: () => Promise<unknown>): Promise<void> => {
        const started = Date.now()
        await contentionOutcome(label, op())
        expect(Date.now() - started, `${label}：撞锁要快速失败，不许把调用方挂在那里`).toBeLessThan(1_500)
      }

      try {
        await contend('运行期 put', () => other.put<Task>('tasks', mkTask('lock-contested-put')))
        await contend('运行期 tx', () => other.tx(async (t) => { await t.put<Task>('tasks', mkTask('lock-contested-tx')) }))
        release()
        await holderTx
        // "可重试"买到的东西就是这一句：占用者提交之后，同一笔写重发一次就通（两端无条件跑）。
        expect(await contentionOutcome('重发 put', other.put<Task>('tasks', mkTask('lock-contested-put')))).toBe('applied')
        expect(await contentionOutcome('重发 tx', other.tx(async (t) => { await t.put<Task>('tasks', mkTask('lock-contested-tx')) })))
          .toBe('applied')
        // 两支共同的落点（这才是 Task 11 真正依赖的部分）：三行都在库里、序号互不重复、实例没被搞坏。
        const held = await other.get<TaskRow>('tasks', 'lock-holder')
        const contestedPut = await other.get<TaskRow>('tasks', 'lock-contested-put')
        const contestedTx = await other.get<TaskRow>('tasks', 'lock-contested-tx')
        expect(held?.title).toBe('任务')
        expect(contestedPut?.title).toBe('任务')
        expect(contestedTx?.title).toBe('任务')
        const seqs = [seqOf(held), seqOf(contestedPut), seqOf(contestedTx)]
        expect(new Set(seqs).size).toBe(3)
        await other.put<Task>('tasks', mkTask('after-lock'))
        expect((await dirtyIds(other)).sort())
          .toEqual(['after-lock', 'lock-contested-put', 'lock-contested-tx', 'lock-holder'])
        expect(seqOf(await other.get<TaskRow>('tasks', 'after-lock'))).toBeGreaterThan(Math.max(...seqs))
      } finally {
        // 断言中途红也要把这次写事务放开：挂着的占用者会让 afterEach 的 close() 排在其后死等到看门狗超时，
        // 于是一条真错误后面跟一串看不懂的超时。这里吞掉的只是收尾错误 —— try 里那句 `await holderTx`
        // 没吞，占用者自己失败照样红在用例上。
        release()
        await holderTx.catch(() => undefined)
      }
    })

    it('meta 的 seq 行是保留的：普通入口既不能改写它也不能删掉它', async () => {
      const a = await open(make)
      await a.put<Task>('tasks', mkTask('t1'))
      const before = seqOf(await a.get<TaskRow>('tasks', 't1'))
      // 改写它 = 把 _seq 分配器拨回 0（R2 的 bug 从这里复发）；删掉它 = 之后每次写入都取不到序号。
      await expect(a.put('meta', mkMeta(META_KEYS.seq, '0'))).rejects.toThrow(/seq/)
      await expect(a.delete('meta', META_KEYS.seq)).rejects.toThrow(/seq/)
      await expect(a.tx(async (t) => { await t.put('meta', mkMeta(META_KEYS.seq, '0')) })).rejects.toThrow(/seq/)
      await expect(a.tx(async (t) => { await t.del('meta', META_KEYS.seq) })).rejects.toThrow(/seq/)
      // 上一轮只能比关键词：两端各写一份文案，比全文就会红。现在两端 import 同一个常量（errors.ts），
      // 所以整句也比 —— 有人在某一端把这句话改写成别的说法，这里立刻红（那正是"契约与实现漂移"的形状）。
      expect(await rejectMessage(a.put('meta', mkMeta(META_KEYS.seq, '0')))).toBe(ADAPTER_MESSAGES.reservedSeq)
      expect(await rejectMessage(a.tx(async (t) => { await t.del('meta', META_KEYS.seq) }))).toBe(ADAPTER_MESSAGES.reservedSeq)
      // 上面两句同样是常量对抛出（⑧）：这里换成字面量再钉一遍，界面文案本身才算被保护住。
      expect(await rejectMessage(a.put('meta', mkMeta(META_KEYS.seq, '0')))).toBe(RESERVED_SEQ_MESSAGE)
      expect(await rejectMessage(a.delete('meta', META_KEYS.seq))).toBe(RESERVED_SEQ_MESSAGE)
      expect(await rejectMessage(a.tx(async (t) => { await t.put('meta', mkMeta(META_KEYS.seq, '0')) }))).toBe(RESERVED_SEQ_MESSAGE)
      // 四次被拒的调用什么都没改：计数器行还原样躺着，且读是允许的。
      expect(typeof (await a.get<MetaRow>('meta', META_KEYS.seq))?.value).toBe('string')
      await a.put<Task>('tasks', mkTask('t2'))
      // 被允许的写法：普通 meta 键照旧可写。
      await a.put('meta', mkMeta('watermark', '3'))
      expect((await a.get<MetaRow>('meta', 'watermark'))?.value).toBe('3')
      // 序号仍然往上走（拨回 0 的实现会在这里红：t2 会拿到不比 t1 更大的序号）。
      expect(seqOf(await a.get<TaskRow>('tasks', 't2'))).toBeGreaterThan(before)
      expect(await dirtyIds(a)).toEqual(['t1', 't2'])
    })

    it('本地表 meta 可用作水位线存储', async () => {
      const a = await open(make)
      await a.put('meta', mkMeta('watermark', '7'))
      expect((await a.get<MetaRow>('meta', 'watermark'))?.value).toBe('7')
      await a.put('meta', mkMeta('watermark', '8'))
      expect((await a.get<MetaRow>('meta', 'watermark'))?.value).toBe('8')
      expect(await a.listDirty()).toHaveLength(0)
    })

    it('跨表 id 不串：tasks 与 tags 同 id 互不覆盖', async () => {
      const a = await open(make)
      await a.put<Task>('tasks', mkTask('same'))
      await a.put<Tag>('tags', mkTag('same', { name: 'n', color: '#000000' }))
      expect((await a.get<Task>('tasks', 'same'))?.title).toBe('任务')
      expect((await a.get<Tag>('tags', 'same'))?.name).toBe('n')
    })

    // —— 本地专用表 `notified_keys`（spec §6.2 R-P3-4）。这一组是 P3 批1 最值钱的一格：
    // 一张被误当同步表的本地表，会把 30 天的弹窗记录塞进上行负载（每台设备各自的事实，同步过去毫无意义，
    // 还会与 §6 的 LWW 打架）。两端各跑一遍，是因为这类"只在一端漏登记"的 bug 从另一端看不出来。
    it('notified_keys 六个数据入口都走得通，且 _dirty 恒 0（本地表不进脏队列）', async () => {
      const a = await open(make)
      const k: NotifiedKeyRow = { key: `${'00000000-0000-7000-8000-000000000001'}|${String(T0)}`, at: T0 }
      await a.put('notified_keys', k)
      // 读回来必须是同一条：主键列是 key 而不是 id（照 meta 那条口径）。
      // 比的是**业务那两列**（key + at）而不是整个对象 —— 本地行读出来一定带 `_dirty`/`_seq`
      //（写入口盖的两列，紧跟着下一行就钉 `_dirty === 0`，两份迁移用例也各钉一次），
      // 所以第 1 版那句 `toEqual(k)` 与它自相矛盾：整对象比较永远多两格，两条断言不可能同时成立。
      const back = await a.get<NotifiedKeyRow & LocalCols>('notified_keys', k.key)
      expect(back && { key: back.key, at: back.at }).toEqual(k)
      expect((await a.get<NotifiedKeyRow & LocalCols>('notified_keys', k.key))?._dirty).toBe(0)
      // 事务句柄与非事务同形状（R11）。
      expect(await a.tx(async (t) => (await t.all<NotifiedKeyRow>('notified_keys')).map((r) => r.key))).toEqual([k.key])
      expect((await a.tx(async (t) => t.get<NotifiedKeyRow>('notified_keys', k.key)))?.at).toBe(T0)
      // 同 key 再写一次是覆盖不是追加（去重表靠的就是"这一个键只有一行"）。
      await a.put('notified_keys', { key: k.key, at: T0 + 1 })
      expect(await a.tx(async (t) => (await t.all<NotifiedKeyRow>('notified_keys')).map((r) => r.at))).toEqual([T0 + 1])
      // 本地表是物理删除（同步表才写墓碑）：删完必须彻底读不到，而不是留下一条 deleted_at。
      await a.delete('notified_keys', k.key)
      expect(await a.get<NotifiedKeyRow>('notified_keys', k.key)).toBeUndefined()
      expect(await a.tx(async (t) => t.all<NotifiedKeyRow>('notified_keys'))).toHaveLength(0)
      // 没登记的索引必须大声失败，不静默返回 []（与 meta 那条同口径，R8）。
      await expect(a.byIndex('notified_keys', '_seq', 1)).rejects.toThrow()
      // 全过程脏队列一直是空的 —— 这一句是这格的核心：`_dirty` 一旦被盖上 1，弹窗记录就上行了。
      expect(await a.listDirty()).toHaveLength(0)
    })

    it('notified_keys 永远不进 push 队列：写满一批弹窗记录，listDirty 与 changesSince 都不带它', async () => {
      const a = await open(make)
      await a.put<Task>('tasks', mkTask('the-only-dirty-row'))
      for (let i = 0; i < 40; i += 1) {
        await a.put('notified_keys', { key: `task-${String(i)}|${String(T0 + i)}`, at: T0 + i })
      }
      // 逐条判据：push 侧的两个入口（待推送队列 + 增量）遍历的都是 SYNCED_TABLES，本地表一行都不许出现。
      expect((await a.listDirty()).map((d) => d.table)).toEqual(['tasks'])
      expect((await a.changesSince(0)).map((c) => c.table)).toEqual(['tasks'])
      expect(await dirtyIds(a)).toEqual(['the-only-dirty-row'])
      // 反过来也要成立：本地表那一堆行不能因为"看起来像数据"被 markClean/putRemote 那类同步入口接走。
      await a.markClean('tasks', ['the-only-dirty-row'])
      expect(await a.listDirty()).toHaveLength(0)
      expect(await a.tx(async (t) => t.all<NotifiedKeyRow>('notified_keys'))).toHaveLength(40)
    })

    it('notified_keys 缺必填列的 put 被拒绝（IDB 没有 DDL，这一层就是它唯一的 NOT NULL）', async () => {
      const a = await open(make)
      await expect(a.put('notified_keys', { key: 'only-key' } as unknown as NotifiedKeyRow)).rejects.toThrow()
      await expect(a.put('notified_keys', { key: null, at: T0 } as unknown as NotifiedKeyRow)).rejects.toThrow()
      await expect(a.put('notified_keys', { key: 'k', at: null } as unknown as NotifiedKeyRow)).rejects.toThrow()
      expect(await a.tx(async (t) => t.all<NotifiedKeyRow>('notified_keys'))).toHaveLength(0)
      expect(await a.listDirty()).toHaveLength(0)
    })
  })
}
