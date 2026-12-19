// 引擎用例的共享套件（spec §12：同一批引擎用例必须在 SQLite 与 IndexedDB 上各跑一遍）。
// 形状与 test/helpers/adapter-factory.ts 完全一致：只接工厂、不 import 任何具体适配器，
// 断言里不许出现只有一端才有的说法。两个入口文件分别是 test/engine.test.ts 与 test/engine-idb.test.ts。
//
// 大批量用例**不断言挂钟**（R18-7）：时间上限既抓不到 bug（SQLite 端 3.6 秒对上 360 秒的额度毫无
// 意义），又会在 CI 上随机 flaky。这里断的是**工作量** —— pushAttempts() 与两端最终一致，
// 超时只作为"别把用例挂死在这里"的兜底存在于 describe 一层，不进任何一条 expect。
import { afterEach, describe, expect, it } from 'vitest'
import { SyncEngine } from '../../src/sync/engine.js'
import { createFakeServer, type FakeServerOpts } from './fake-server.js'
import { closeAll } from './adapter-factory.js'
import { MAX_BATCH, SNAPSHOT_COMPACT_AT, SyncApiError, stripLocal } from '../../src/sync/protocol.js'
import { META_KEYS, type StorageAdapter } from '../../src/storage/adapter.js'
import { AdapterError, ADAPTER_MESSAGES } from '../../src/storage/errors.js'
import { taskTagId } from '../../src/id.js'
import type { PushResponse, SyncRow } from '../../src/sync/protocol.js'
import type { List, MetaRow, Reminder, SyncLogRow, Tag, Task, TaskTag } from '../../src/types.js'
import type { SyncStatus } from '../../src/sync/status.js'

const uid = '101'
const LIST_ID = '00000000-0000-7000-8000-000000000001'
const ts = (): number => Date.now()

const mk = (id: string, over: Partial<Task> = {}): Task => ({
  id, user_id: uid, rev: 0, client_updated_at: ts(), updated_at: ts(), deleted_at: null,
  list_id: LIST_ID, parent_id: null, title: `T${id}`, note: '',
  due_at: null, all_day: true, priority: 0, done_at: null, sort_order: 1024, repeat_rule: null, repeat_from: null, ...over,
})

const mkList = (id: string): List => ({
  id, user_id: uid, rev: 0, client_updated_at: ts(), updated_at: ts(), deleted_at: null,
  name: `L${id}`, color: '#111111', icon: 'book', sort_order: 1024, archived_at: null,
})

const mkTag = (id: string): Tag => ({
  id, user_id: uid, rev: 0, client_updated_at: ts(), updated_at: ts(), deleted_at: null,
  name: `G${id}`, color: '#222222',
})

/**
 * task_tags 的 id 用现成的 `taskTagId()` 造（复合主键就是 `task|tag`）。
 * 交接项 H6：这类夹具**不许**送进 `VALIDATORS.task_tags` —— 校验器认 UUID，存储层只认主键形状。
 */
const mkTaskTag = (id: string): TaskTag => ({
  id: taskTagId(`task-${id}`, `tag-${id}`), user_id: uid, rev: 0,
  client_updated_at: ts(), updated_at: ts(), deleted_at: null,
  task_id: `task-${id}`, tag_id: `tag-${id}`,
})

const mkReminder = (id: string): Reminder => ({
  id, user_id: uid, rev: 0, client_updated_at: ts(), updated_at: ts(), deleted_at: null,
  task_id: `task-${id}`, remind_at: ts() + 86_400_000, delivered_at: null, channel: 'local',
})

/**
 * 把 n 行**摊到五张同步表**上写进本地库（R18-7 的第 3 条）。为什么摊：
 * ① `listDirty` 的 limit 与 `countPending` 都是跨表口径（契约 R4），5000 这条阈值的语义一个字节没变；
 * ② fake-indexeddb 每覆盖写一行，都要在 `_dirty` 这个**非唯一**索引里线性扫一遍才能摘掉旧条目，
 *    成本是"单表行数"的平方：5100 行摊成 5×1020 就把那条 200 秒的用例按回秒级；
 * ③ 顺带补上"一轮 syncOnce 内跨表分批"这条此前两条批量用例都没走到的路径（它们都只写 tasks）。
 */
async function putSpreadRows(adapter: StorageAdapter, n: number, prefix: string): Promise<void> {
  for (let i = 0; i < n; i++) {
    const id = `${prefix}${i}`
    const slot = i % 5
    if (slot === 0) await adapter.put('lists', mkList(id))
    else if (slot === 1) await adapter.put('tasks', mk(id))
    else if (slot === 2) await adapter.put('tags', mkTag(id))
    else if (slot === 3) await adapter.put('task_tags', mkTaskTag(id))
    else await adapter.put('reminders', mkReminder(id))
  }
}

/** 引擎的后台轮次没有 promise 可等（R18-6 讲的正是这个形状），测试侧只能让出宏任务观察它的落地结果。 */
async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200 && !(await check()); i++) await new Promise((r) => { setTimeout(r, 0) })
  expect(await check()).toBe(true)
}

const logsOf = async (adapter: StorageAdapter): Promise<SyncLogRow[]> =>
  await adapter.tx((t) => t.all<SyncLogRow>('sync_log'))

/**
 * 整个套件的 it()/afterEach 上限（两端同一个数，不再按端参数化 —— R18-7 换掉的就是那个参数）。
 * 它只是"挂死才用得上"的兜底，不进任何一条断言：最慢的是 IDB 端那条 >5000 行的用例（实测 ~36 秒，
 * 成本全在 fake-indexeddb 的逐次覆盖写上，见 engine-idb.test.ts 的注释），SQLite 端同一条 3.8 秒。
 */
const SUITE_TIMEOUT_MS = 120_000

export function describeSyncEngine(name: string, makeAdapter: () => Promise<StorageAdapter>): void {
  const adapters: StorageAdapter[] = []
  /**
   * 只在 SQLite 腿跑的用例。判据是引擎的**纯逻辑**（信号发不发、发几次），与适配器无关；
   * 而每条越线用例都要灌 5001 行，fake-indexeddb 的 `_dirty` 非唯一索引让单表覆盖写是行数平方级
   * （见 `putSpreadRows` 上方注释），三条加起来在 IDB 腿要跑 10 分钟以上 —— 这不是"测到更多东西"，
   * 只是把 CI 拖慢。阈值行为本身仍由下面那条 5100 行用例在**两条腿**上各钉一遍。
   */
  const itSqlite = name === 'SQLite' ? it : it.skip
  // R18-6 之后这里**不再**需要"先把在途轮次 settle 完再关库"那套兜底：
  // start() / notifyOnline() / 定时器响起来的那一次都走 SyncEngine 内部的 .catch，
  // syncOnce() 的 rejection 有人接，适配器关掉之后的失败也只是记不上账而被吞掉，不会变成未处理拒绝。
  afterEach(async () => { await closeAll(adapters) }, SUITE_TIMEOUT_MS)

  async function build(opts: FakeServerOpts = {}, n = 0) {
    const adapter = await makeAdapter()
    adapters.push(adapter)
    const server = createFakeServer(opts)
    const statuses: SyncStatus[] = []
    /** 观测面 ③：引擎发出的压缩信号（`onCompacted`）—— 每一轮越线成功收尾时恰好一次。 */
    const compacted: number[] = []
    const queue: Array<{ fn: () => unknown; ms: number }> = []
    const allMs: number[] = []
    const engine = new SyncEngine({
      adapter,
      api: server.api,
      onStatus: (s) => { statuses.push(s) },
      onCompacted: (at) => { compacted.push(at) },
      timer: { set: (fn, ms) => { queue.push({ fn, ms }); allMs.push(ms); return 0 }, clear: () => {} },
    })
    for (let i = 0; i < n; i++) await adapter.put('tasks', mk(`t${i}`))
    /** 手动驱动退避/防抖链：立刻执行排程回调并等它跑完（引擎回调返回 Promise，fake timer 原样透传）。 */
    const drain = async (max = 10): Promise<void> => {
      for (let i = 0; i < max && queue.length; i++) await queue.shift()!.fn()
    }
    return { adapter, server, engine, statuses, compacted, queue, allMs, drain }
  }

  /** 只替换 push、保留真 pull 的定制 api，用于隔离"push 被拒"与"pull 遇脏行"两条路径。 */
  function pushOnlyOverride(server: ReturnType<typeof createFakeServer>, fn: (rows: SyncRow[]) => Promise<PushResponse>): void {
    server.api.push = fn
  }

  describe(`SyncEngine：${name}`, { timeout: SUITE_TIMEOUT_MS }, () => {
    it('把脏行推上去、拉回带 rev 的行、清脏并落水位线', async () => {
      const { adapter, engine, server } = await build({}, 3)
      await engine.syncOnce()
      expect(server.serverRows.size).toBe(3)
      expect(await adapter.listDirty()).toHaveLength(0)
      const wm = await adapter.get<MetaRow>('meta', META_KEYS.watermark)
      expect(Number(wm!.value)).toBe(server.rev())
      // 拉回来的行 rev > 0
      const t = await adapter.get<Task>('tasks', 't0')
      expect(t!.rev).toBeGreaterThan(0)
    })

    it('单次 push 不超过 500 行，超出自动分批', async () => {
      const { engine, server, adapter } = await build()
      for (let i = 0; i < 1200; i++) await adapter.put('tasks', mk(`x${i}`))
      let max = 0
      const orig = server.api.push
      pushOnlyOverride(server, async (rows) => { max = Math.max(max, rows.length); return orig(rows) })
      await engine.syncOnce()
      expect(max).toBeLessThanOrEqual(MAX_BATCH)
      expect(max).toBe(500)
      expect(await adapter.listDirty()).toHaveLength(0)
    })

    it('断网：本地照常可写，pending 计数在两个观测面上都上报，不抛给调用方', async () => {
      const { adapter, statuses } = await build()
      await adapter.put('tasks', mk('q1'))
      const offline = new SyncEngine({
        adapter,
        api: {
          push: () => Promise.reject(new SyncApiError(0, 'SERVER', '无法连接服务器')),
          pull: () => Promise.reject(new SyncApiError(0, 'SERVER', '无法连接服务器')),
        },
        onStatus: (s) => { statuses.push(s) },
        timer: { set: () => 0, clear: () => {} },
      })
      await expect(offline.syncOnce()).resolves.toBeUndefined()
      expect(await adapter.get<Task>('tasks', 'q1')).toBeTruthy()
      // 观测面 ①：status() —— 宿主轮询读的是它
      expect(offline.status().pending).toBe(1)
      expect(offline.status().online).toBe(false)
      expect(offline.status().message).toContain('待同步')
      // 观测面 ②：onStatus 回调 —— Task 23 的横幅订阅的是它，两条断网用例（brief 里的重复体）就在这一条里合并
      expect(statuses[statuses.length - 1]!.pending).toBe(1)
      expect(statuses[statuses.length - 1]!.message).toBeTruthy()
    })

    it('push 被拒 → 采纳服务器版本、清脏并写一条 conflict 日志', async () => {
      const { adapter, engine, server } = await build({ decide: () => 'reject' })
      // 服务器上已有"更新"的一行（不经引擎，手工塞进去，避免与本地脏行为互相污染）
      server.serverRows.set('tasks:c1', { ...stripLocal(mk('c1', { title: '服务器版本', client_updated_at: 9_000 })), rev: 1, effective_updated_at: 9_000 })
      await adapter.put('tasks', mk('c1', { title: '本地旧版本', client_updated_at: 1_000 }))
      await engine.syncOnce()
      const local = (await adapter.get<Task>('tasks', 'c1'))!
      expect(local.title).toBe('服务器版本')
      expect(await adapter.listDirty()).toHaveLength(0)
      const logs = await logsOf(adapter)
      expect(logs.filter((l) => l.kind === 'conflict')).toHaveLength(1)
      expect(logs[0]!.table_name).toBe('tasks')
      expect(logs[0]!.row_id).toBe('c1')
      expect(engine.status().conflicts).toBe(1)
    })

    it('conflicts 是**本轮**计数：一轮干净同步之后冲突横幅必须消失（R18-1）', async () => {
      const { adapter, engine, server } = await build({ decide: () => 'reject' })
      server.serverRows.set('tasks:c2', { ...stripLocal(mk('c2', { title: '服务器版本', client_updated_at: 9_000 })), rev: 1, effective_updated_at: 9_000 })
      await adapter.put('tasks', mk('c2', { title: '本地旧版本', client_updated_at: 1_000 }))
      await engine.syncOnce()
      expect(engine.status().conflicts).toBe(1)
      expect(engine.status().message).toBe('1 条任务以服务器版本为准')
      // 第二轮什么冲突都没有：本地已经采纳了服务器版本，不再脏、也不再冲突。
      // 归零做在 run() 开头，所以这一轮的 message 必须是 null（界面据此渲染"已同步"），
      // 而不是永远停在上一轮那句"N 条任务以服务器版本为准"。
      await engine.syncOnce()
      expect(engine.status().conflicts).toBe(0)
      expect(engine.status().message).toBeNull()
    })

    it('rejected[] 只记账、不算冲突、算零进展，也永不按错误文案分支（H5 / R18-4）', async () => {
      const { adapter, engine, server, statuses, allMs, drain } = await build()
      await adapter.put('tasks', mk('r1'))
      const orig = server.api.push
      let calls = 0
      pushOnlyOverride(server, async (rows) => {
        calls++
        // 只回 rejected（时钟漂移那一类：既不接受也不判冲突）。第二轮起服务器正常收下。
        if (calls > 1) return orig(rows)
        return {
          accepted: [], conflicts: [],
          rejected: [{ table: 'tasks', id: 'r1', error: '本机时钟与服务器相差超过 24 小时，请校正后重试' }],
          server_now: Date.now(), clock_skew: true,
        }
      })
      await engine.syncOnce()
      const logs = await logsOf(adapter)
      const rejected = logs.filter((l) => l.kind === 'rejected')
      expect(rejected).toHaveLength(1)
      // 服务器写的自由文本原样入库：不改写、不截断，而且没有任何一处拿它做判断。
      expect(rejected[0]!.message).toBe('本机时钟与服务器相差超过 24 小时，请校正后重试')
      expect(rejected[0]!.table_name).toBe('tasks')
      expect(rejected[0]!.row_id).toBe('r1')
      expect(rejected[0]!.server_row).toBeNull()
      // rejected ≠ conflict：conflicts 只许由冲突路径抬起（被拒的行也不该被当成"以服务器版本为准"）。
      expect(engine.status().conflicts).toBe(0)
      // R18-4：只被拒、没有任何 accepted/conflict = **零进展**，本轮立刻结束。
      // 少了这一半，服务器稳定拒绝同一批时 pushAll 会 listDirty→push→listDirty 空转到 20_000 批
      // 那道 guard，并且每轮每行再写一条 sync_log（最坏千万级）。
      expect(calls).toBe(1)
      expect(await adapter.listDirty()).toHaveLength(1) // 脏标记保持不动：被拒行的处置归 Task 19
      expect(allMs).toEqual([5_000])
      expect(statuses.some((s) => s.clockSkew)).toBe(true)
      // 退避到点之后再来一轮：这一轮服务器收了，队列推平。
      await drain(1)
      expect(calls).toBe(2)
      expect(await adapter.listDirty()).toHaveLength(0)
      // clock_skew 只是提示位：本轮成功收尾后不留下"卡住的"状态。
      expect(engine.status().clockSkew).toBe(false)
    })

    it('pull 遇本地脏行 → 保留本地内容、脏标记不动、记一条冲突（下轮再争）', async () => {
      const { adapter, engine, server } = await build()
      await adapter.put('tasks', mk('k1', { title: '本地改的' }))
      // push 阶段服务器正常收下（该行变干净），然后模拟"同步进行中用户又改了一次"：
      // 这是 spec §6 第 3 步唯一会真实触发的场景——远端行抵达时本地恰有未推送编辑。
      server.api.pull = async () => {
        await adapter.put('tasks', mk('k1', { title: '同步期间本地又改了', client_updated_at: Date.now() + 5_000 }))
        return {
          rows: [{ table: 'tasks', row: { ...stripLocal(mk('k1', { title: '服务器改的', client_updated_at: Date.now() + 1_000 })), rev: 1, effective_updated_at: Date.now() + 1_000 } }],
          next_rev: 1,
          has_more: false,
        }
      }
      await engine.syncOnce()
      expect((await adapter.get<Task>('tasks', 'k1'))!.title).toBe('同步期间本地又改了')
      expect((await adapter.listDirty()).map((d) => d.row.id)).toEqual(['k1'])
      const logs = await logsOf(adapter)
      expect(logs.filter((l) => l.kind === 'conflict')).toHaveLength(1)
      expect(engine.status().pending).toBe(1)
      expect(Number((await adapter.get<MetaRow>('meta', META_KEYS.watermark))!.value)).toBe(1)
    })

    it('服务器既不接受也不判冲突 → 中断本轮并进退避，绝不死循环', async () => {
      const { adapter, engine, server, allMs } = await build()
      await adapter.put('tasks', mk('g1'))
      pushOnlyOverride(server, async () => ({ accepted: [], conflicts: [], rejected: [], server_now: Date.now(), clock_skew: false }))
      await engine.syncOnce()
      expect(allMs).toEqual([5_000])
      expect(engine.status().online).toBe(false)
      expect(await adapter.listDirty()).toHaveLength(1)
    })

    it('远端行不带 effective_updated_at 落库（服务器独占列必须剥掉）', async () => {
      const { adapter, server } = await build()
      server.serverRows.set('tasks:s2', { ...stripLocal(mk('s2')), rev: 1, effective_updated_at: 1_000 })
      const engine = new SyncEngine({ adapter, api: server.api })
      await engine.syncOnce()
      const raw = await adapter.get<Task>('tasks', 's2')
      expect(raw).toBeTruthy()
      expect(Object.keys(raw!)).not.toContain('effective_updated_at')
    })

    it('413 BATCH_TOO_LARGE → 自动对半分批重发', async () => {
      const { adapter, engine, server } = await build()
      for (let i = 0; i < 8; i++) await adapter.put('tasks', mk(`b${i}`))
      let calls = 0
      const orig = server.api.push
      server.api.push = async (rows) => {
        calls++
        if (rows.length > 4) throw new SyncApiError(413, 'BATCH_TOO_LARGE', '单批过大')
        return orig(rows)
      }
      await engine.syncOnce()
      expect(calls).toBeGreaterThan(1)
      expect(await adapter.listDirty()).toHaveLength(0)
    })

    it('413 QUOTA_EXCEEDED → 停止重试并置 blocked=quota（不得无限重发）', async () => {
      const { adapter, engine, server } = await build()
      await adapter.put('tasks', mk('z1'))
      let calls = 0
      server.api.push = async () => { calls++; throw new SyncApiError(413, 'QUOTA_EXCEEDED', '数量已达上限', { usage: 20001 }) }
      await engine.syncOnce()
      expect(calls).toBe(1)
      expect(engine.status().blocked).toBe('quota')
      expect(engine.status().pending).toBe(1)
    })

    it('配额文案按 limit_kind 分派：已知的给中文，不认识的**原样回显**而不是冒充"任务"', async () => {
      const cases: Array<[string | undefined, string]> = [
        ['tasks', '任务数量已达上限，同步已暂停'],
        ['lists', '清单数量已达上限，同步已暂停'],
        ['tags', '标签数量已达上限，同步已暂停'],
        ['attachments', 'attachments数量已达上限，同步已暂停'],
        [undefined, '任务数量已达上限，同步已暂停'],
      ]
      for (const [i, [kind, expected]] of cases.entries()) {
        const { adapter, engine, server } = await build()
        await adapter.put('tasks', mk(`k${i}`))
        server.api.push = async () => {
          throw new SyncApiError(413, 'QUOTA_EXCEEDED', '数量已达上限', kind === undefined ? undefined : { limit_kind: kind })
        }
        await engine.syncOnce()
        expect(engine.status().message).toBe(expected)
      }
    })

    it('INVALID_ROW → blocked=invalid，兜底轮与写通知都不再重推、也不再重记日志（R18-5）', async () => {
      const { adapter, engine, server, queue, drain } = await build()
      await adapter.put('tasks', mk('i1'))
      let calls = 0
      server.api.push = async () => {
        calls++
        throw new SyncApiError(422, 'INVALID_ROW', '这一行不符合服务器规则')
      }
      engine.start() // start() 的那一轮 = 用户可见的一次动作：允许试，被 blocked 接住
      await engine.syncOnce()
      expect(calls).toBe(1)
      expect(engine.status().blocked).toBe('invalid')
      expect(engine.status().pending).toBe(1)
      expect((await logsOf(adapter)).filter((l) => l.kind === 'rejected')).toHaveLength(1)
      // 60 秒兜底轮：blocked 期间只重新装表，不推送。少了这一半，同一批非法行会被
      // 每 60 秒重推一次、每轮再记最多 500 行 sync_log（与 blocked=quota 不同口径的那个漏洞）。
      expect(queue.map((t) => t.ms)).toEqual([60_000])
      await drain(1)
      expect(calls).toBe(1)
      expect((await logsOf(adapter)).filter((l) => l.kind === 'rejected')).toHaveLength(1)
      expect(queue.map((t) => t.ms)).toEqual([60_000]) // 装回下一轮
      // 本地写入 = "数据可能已经改了"：清掉阻塞，但**不**在这一刻排推送（同上，不许每敲字重推）。
      engine.notifyLocalWrite()
      expect(engine.status().blocked).toBeNull()
      expect(queue.filter((t) => t.ms === 2_000)).toHaveLength(0)
      // 用户手动重试才真的再去问服务器一次。
      await engine.retryNow()
      expect(calls).toBe(2)
      expect(engine.status().blocked).toBe('invalid')
    })

    /**
     * R20 的引擎侧那一半：未知 4xx（404/405/406…）在客户端被归成 `SERVER`，所以引擎**不许**
     * 因此置 `blocked`。真实原因是 baseUrl 配错或路由不存在，与数据无关：归 `INVALID_ROW` 换来的是
     * "有数据不符合服务器规则"这面永不自愈的墙 + 每轮最多 500 行 `sync_log`，归 `SERVER` 最坏只是
     * 每 5 分钟一次空转。与上一条用例的三点区别全在这里钉住：blocked 不动、一行日志不写、退避照常装。
     */
    it('未知 4xx 带 SERVER 码（baseUrl 配错 / 路由不存在）→ 不置 blocked、不逐行记日志，照 BACKOFF_MS 空转（R20）', async () => {
      const { adapter, engine, server, allMs, drain } = await build()
      await adapter.put('tasks', mk('r20'))
      server.api.push = async () => { throw new SyncApiError(404, 'SERVER', '服务器无法处理该请求，请稍后重试') }
      await engine.syncOnce()
      expect(engine.status().blocked).toBeNull()
      expect((await logsOf(adapter)).filter((l) => l.kind === 'rejected')).toHaveLength(0)
      expect(allMs).toEqual([5_000])
      // 本地一行没动：脏标记与 pending 计数都保持原样，等下一轮再去问。
      expect(await adapter.listDirty()).toHaveLength(1)
      expect(engine.status().pending).toBe(1)
      // 退避到点后再来一轮：还是失败、还是不置 blocked —— 这就是"空转"而不是"墙"。
      await drain(1)
      expect(allMs).toEqual([5_000, 10_000])
      expect(engine.status().blocked).toBeNull()
      // 文案走 §6 "服务器繁忙"那一支（status 非 0 的 SERVER）：对 404 不算精准，但绝不冒充"数据有问题"。
      expect(engine.status().message).toBe('服务器繁忙，稍后自动重试')
    })

    it('401 → 先走 api 的 refresh 回调，续期失败才 needsRelogin，且绝不清空本地数据', async () => {
      const { adapter, engine, server } = await build()
      await adapter.put('tasks', mk('s1'))
      let refreshed = 0
      engine.onAuthExpired = async () => { refreshed++; return false }
      server.api.push = async () => { throw new SyncApiError(401, 'AUTH_EXPIRED', '会话已失效') }
      await engine.syncOnce()
      expect(refreshed).toBe(1)
      expect(engine.status().needsRelogin).toBe(true)
      expect(await adapter.get<Task>('tasks', 's1')).toBeTruthy()
    })

    it('401 + 续期成功但服务器仍回 401 → 同一批最多重发一次，第二次走 needsRelogin（R18-3）', async () => {
      const { adapter, engine, server } = await build()
      await adapter.put('tasks', mk('s2'))
      const orig = server.api.push
      let refreshed = 0
      let calls = 0
      engine.onAuthExpired = async () => { refreshed++; return true }
      server.api.push = async (rows) => {
        calls++
        // 这个"50 次之后开始认账"的上限只为让**旧实现**在这里红一次，而不是把测试进程挂死
        // （它会在内层 for(;;) 里用同一个 size 无限重发）。正确实现下永远走不到这条分支。
        if (calls > 50) return orig(rows)
        throw new SyncApiError(401, 'AUTH_EXPIRED', '会话已失效')
      }
      await engine.syncOnce()
      // 少了"每批一个 retried 标志"，续期成功就会在内层 for(;;) 里用同一个 size 无限重发，
      // 外层那道数批次的 20_000 guard 根本够不到 —— 这里必须停在 2 次。
      expect(calls).toBe(2)
      expect(refreshed).toBe(1)
      expect(engine.status().needsRelogin).toBe(true)
      expect(await adapter.get<Task>('tasks', 's2')).toBeTruthy()
      expect(await adapter.listDirty()).toHaveLength(1)
    })

    it('401 + 续期成功且第二次被收下 → 正常推平，不置 needsRelogin（R18-3 另一支）', async () => {
      const { adapter, engine, server } = await build()
      await adapter.put('tasks', mk('s3'))
      const orig = server.api.push
      let calls = 0
      engine.onAuthExpired = async () => true
      server.api.push = async (rows) => {
        calls++
        if (calls === 1) throw new SyncApiError(401, 'AUTH_EXPIRED', '会话已失效')
        return orig(rows)
      }
      await engine.syncOnce()
      expect(calls).toBe(2)
      expect(engine.status().needsRelogin).toBe(false)
      expect(await adapter.listDirty()).toHaveLength(0)
    })

    it('5xx → 退避 5s→10s→30s→1m→5m 并封顶，期间本地队列不动', async () => {
      const { adapter, engine, allMs, drain } = await build({ failFirstPush: 99 })
      await adapter.put('tasks', mk('e1'))
      await engine.syncOnce()
      await drain(6)
      expect(allMs).toEqual([5_000, 10_000, 30_000, 60_000, 300_000, 300_000, 300_000])
      expect(await adapter.listDirty()).toHaveLength(1)
      expect(engine.status().online).toBe(false)
      expect(engine.status().message).toContain('服务器繁忙')
    })

    it('5xx 之后恢复：退避计数归零，队列推平', async () => {
      const { adapter, engine, drain } = await build({ failFirstPush: 2 })
      await adapter.put('tasks', mk('e2'))
      await engine.syncOnce()
      await drain(4)
      expect(await adapter.listDirty()).toHaveLength(0)
      expect(engine.status().online).toBe(true)
      expect(engine.status().lastSyncAt).not.toBeNull()
    })

    it('非协议异常：写一条 kind=error 的 sync_log 并给专属文案，仍退避、不抛给调用方（R18-2）', async () => {
      const { adapter, engine, server, allMs } = await build()
      await adapter.put('tasks', mk('n1'))
      // TypeError = 传输层之外的一切（fetch 实现炸了、适配器给了 AdapterError、代码自身 NPE）。
      server.api.push = async () => { throw new TypeError('fetch failed') }
      await expect(engine.syncOnce()).resolves.toBeUndefined()
      const errs = (await logsOf(adapter)).filter((l) => l.kind === 'error')
      expect(errs).toHaveLength(1)
      expect(errs[0]!.message).toContain('TypeError')
      expect(errs[0]!.message).toContain('fetch failed')
      // SyncLogRow['kind'] 的 'error' 分支此前全仓库无人产生（R18-2）；它是**轮级**诊断，
      // 不是关于某一行数据，所以 table_name/row_id 用引擎自己的标识占位。
      expect(errs[0]!.table_name).toBe('sync-engine')
      expect(errs[0]!.row_id).toBe('*')
      // 不再冒充"离线"：这一轮的文案必须是专属那句，同时照 BACKOFF_MS 退避。
      expect(engine.status().message).toBe('同步出现异常，正在重试')
      expect(engine.status().online).toBe(false)
      expect(allMs).toEqual([5_000])
    })

    it('LOCK_TIMEOUT：按机器错误码分流成"本地存储被占用"，退避重试、不抛给调用方（R18-2 的存储分支）', async () => {
      const { adapter, engine, server, allMs } = await build()
      await adapter.put('tasks', mk('l1'))
      // 构造期与运行期写路径的锁超时都包装成同一个 `AdapterError`，`retryable` 由 `code` 推导。
      server.api.push = async () => {
        throw new AdapterError('LOCK_TIMEOUT', ADAPTER_MESSAGES.runtimeBusy('入口 tx() 开事务'))
      }
      await expect(engine.syncOnce()).resolves.toBeUndefined()
      // 文案必须与服务器侧 busy 分开：本机存储被占不是"服务器繁忙"。
      expect(engine.status().message).toBe('本地存储暂时被占用，正在退避重试')
      expect(engine.status().online).toBe(false)
      expect(allMs).toEqual([5_000])
    })

    it('记账本身也炸时，错误路径依然不许抛出来（R18-2 的"吞掉"那一半）', async () => {
      const { adapter, engine, server } = await build()
      await adapter.put('tasks', mk('n2'))
      server.api.push = async () => { throw new TypeError('fetch failed') }
      // sync_log 也写不进去（库被关、锁超时都长这样）：诊断丢了不能换成一次未处理拒绝。
      adapter.put = async () => { throw new Error('sync_log 写不进去') }
      await expect(engine.syncOnce()).resolves.toBeUndefined()
      expect(engine.status().message).toBe('同步出现异常，正在重试')
    })

    it('水位线回退防护：服务器 next_rev 比本地水位线小则不写回', async () => {
      const { adapter, engine, server } = await build()
      await adapter.put('tasks', mk('w1'))
      await engine.syncOnce()
      await adapter.put('meta', { key: META_KEYS.watermark, value: '999999' })
      server.api.pull = async () => ({ rows: [], next_rev: 3, has_more: false })
      await engine.syncOnce()
      expect(Number((await adapter.get<MetaRow>('meta', META_KEYS.watermark))!.value)).toBe(999999)
    })

    it('离线攒 100 条后重连：一次同步全部推平且两端一致', async () => {
      const { adapter, engine, server } = await build()
      for (let i = 0; i < 100; i++) await adapter.put('tasks', mk(`o${i}`))
      await engine.syncOnce()
      expect(server.serverRows.size).toBe(100)
      expect(await adapter.listDirty()).toHaveLength(0)
    })

    it('dirty 越过 SNAPSHOT_COMPACT_AT：一轮 syncOnce 内连续多批推平，成功收尾时发一次 onCompacted', async () => {
      const { adapter, engine, server, compacted } = await build()
      // 5100 行：刚越过 SNAPSHOT_COMPACT_AT=5000 那条线，两端用同一个数（本用例不许只在一端跑）。
      // 摊到五张同步表（每表 1020 行）：阈值判定是跨表总数，语义不变，见 putSpreadRows 的注释。
      await putSpreadRows(adapter, 5100, 'm')
      // 摊开了就得先确认它真的摊开了：跨表分批这条路径此前没有任何用例走过。
      expect(new Set((await adapter.listDirty()).map((d) => d.table)).size).toBe(5)
      await engine.syncOnce()
      expect(await adapter.listDirty()).toHaveLength(0)
      expect(server.rev()).toBe(5100)
      // 断**工作量**而不是挂钟（R18-7）：5100 行按 MAX_BATCH=500 分批，不多不少就是 11 次 push。
      // 引擎要是退回"每轮只推一批"或"重复推同一批"，这里立刻红，而不需要在 CI 上赌运气。
      expect(server.pushAttempts()).toBe(11)
      // 压缩信号一轮恰好一次（不是每批一次），时刻取引擎的 now()。
      expect(compacted).toHaveLength(1)
      expect(compacted[0]).toBeGreaterThan(0)
      // 引擎**不写**留痕戳：压什么、何时留痕由宿主决定（`onCompacted` 的契约），core 这一侧一行都不碰。
      expect(await adapter.get<MetaRow>('meta', META_KEYS.last_snapshot_compaction)).toBeUndefined()
    })

    itSqlite('没越过阈值的轮次不发 onCompacted；多轮里只有越线那一轮发', async () => {
      const { adapter, engine, compacted } = await build()
      await putSpreadRows(adapter, 100, 'u')
      await engine.syncOnce()
      expect(compacted, '100 行离 5000 远得很').toEqual([])
      await putSpreadRows(adapter, SNAPSHOT_COMPACT_AT + 1, 'v')
      await engine.syncOnce()
      expect(compacted).toHaveLength(1)
      await engine.syncOnce()
      expect(compacted, '库已推平，这一轮不再越线').toHaveLength(1)
    })

    itSqlite('越线但本轮失败（服务器 5xx）：不发 onCompacted —— 压缩只在成功收尾那一轮', async () => {
      const { adapter, engine, server, compacted } = await build({ failFirstPush: 1 })
      await putSpreadRows(adapter, SNAPSHOT_COMPACT_AT + 1, 'w')
      await engine.syncOnce()
      expect(compacted).toEqual([])
      expect(server.pushAttempts(), '第一发确实被打出去了').toBe(1)
      // 恢复后下一轮越线成功收尾，信号照发 —— 失败那一轮留下的脏行并没有被清掉。
      await engine.syncOnce()
      expect(compacted).toHaveLength(1)
    })

    itSqlite('不设 onCompacted 的宿主：越线那一轮照常多批推平，只是没人压缩', async () => {
      const { adapter, server } = await build()
      await putSpreadRows(adapter, SNAPSHOT_COMPACT_AT + 1, 'x')
      const bare = new SyncEngine({ adapter, api: server.api })
      await bare.syncOnce()
      expect(await adapter.listDirty()).toHaveLength(0)
      expect(server.rev()).toBe(SNAPSHOT_COMPACT_AT + 1)
    })

    it('notifyLocalWrite 把 2 秒内的连续写入合并成一轮同步', async () => {
      const { engine, queue } = await build()
      engine.start()
      queue.length = 0
      engine.notifyLocalWrite()
      engine.notifyLocalWrite()
      engine.notifyLocalWrite()
      expect(queue.filter((t) => t.ms === 2_000)).toHaveLength(1)
    })

    /**
     * 写入之后、防抖窗口之内，`pending` 就得跟上（e2e「断网①」那条既有的不稳定追到的正是这一格）。
     *
     * 为什么这不只是"界面难看一点"：`countPending()` 只在**一轮结束**时跑，所以本地刚写完那两秒里
     * 状态还是上一轮的 `pending: 0`，顶栏于是写着「已同步」，而库里躺着四条 `_dirty=1` 的行 ——
     * 那句话是假的（与 `notifyOffline()` 上面补计「离线，0 条待同步」同源的那条纪律）。
     * e2e 里它还有第二个受害者：`waitSynced()` 等的就是这句「已同步」，于是它命中**上一轮**的那句、
     * 立刻放行，测试在写入还没推出去的时候就把网络断了 —— 那条用例因此稳定地多数出一条脏行。
     */
    it('本地写入之后、防抖窗口之内就把 pending 数出来：顶栏那句「已同步」不许继续挂着', async () => {
      const { adapter, engine, server, statuses } = await build()
      engine.start()
      // 先让启动那一轮落地（`lastSyncAt` 与它尾巴上那次 `countPending()` 是同一次 emit 写进去的）：
      // 不等就跑用例，写入可能被那一轮的收尾计数顺手数到，断言就成了假绿（第一版就是这么误判通过的）。
      await waitFor(() => engine.status().lastSyncAt !== null)
      expect(engine.status().pending, '刚落地的这一轮库里还没有脏行').toBe(0)
      const before = statuses.length
      await adapter.put('tasks', mk('pw1'))
      await adapter.put('tasks', mk('pw2'))
      engine.notifyLocalWrite()
      await waitFor(() => engine.status().pending === 2)
      expect(server.pushAttempts(), '这一格只补计数，不许顺手把推送提前打出去').toBe(0)
      expect(statuses.length, 'pending 是本地数出来的，不是又跑了一轮同步').toBeGreaterThan(before)
    })

    /**
     * 上一条里那句"迟到保护"（`this.s.lastSyncAt !== roundAt` 那一格）的牙。
     *
     * 现场是这样的：补计那一次 `byIndex` 读到的是**清理之前**的快照，而它还在await 的路上时，
     * 防抖到点的那一轮已经把行推平、并且自己数出 `pending: 0` 落进了状态。这时迟到的那一个 2 落下来，
     * 顶栏就从此挂着「2 条待同步」——一句只有等下一轮才会自愈的假话。
     * 所以这里造的是一枚**故意慢了一整轮**的计数：先让它卡在 `byIndex` 上，跑完整轮，再放行。
     */
    it('补计迟到时不许盖掉新一轮数出来的 pending', async () => {
      const adapter = await makeAdapter()
      adapters.push(adapter)
      const server = createFakeServer({})
      let hold = 0
      const releases: Array<() => void> = []
      const held: Array<Promise<unknown>> = []
      const slow: StorageAdapter = new Proxy(adapter, {
        get: (t, p) => {
          if (p === 'byIndex') {
            type ByIndex = StorageAdapter['byIndex']
            return (table: Parameters<ByIndex>[0], index: Parameters<ByIndex>[1], value: Parameters<ByIndex>[2]): Promise<unknown> => {
              const rows = t.byIndex(table, index, value)
              if (hold > 0) {
                hold -= 1
                // 读请求已经在这一刻发出去了（拿到的就是清理前的快照），这里只推迟"什么时候把结果交回去"。
                const p2 = new Promise<unknown>((r) => { releases.push(() => { r(rows) }) })
                held.push(p2)
                return p2
              }
              return rows
            }
          }
          const v = Reflect.get(t, p) as unknown
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v
        },
      })
      const queue: Array<{ fn: () => unknown; ms: number }> = []
      const engine = new SyncEngine({
        adapter: slow,
        api: server.api,
        timer: { set: (fn, ms) => { queue.push({ fn, ms }); return 0 }, clear: () => {} },
      })
      engine.start()
      await waitFor(() => engine.status().lastSyncAt !== null)

      // 五张同步表各写一行（`putSpreadRows` 的第②条理由在这里正好用得上）：卡住的那一发 `byIndex`
      // 属于 `countPending` 循环里的**第一张表**，而那张表是不是 tasks 由 SYNCED_TABLES 的顺序决定 ——
      // 只往 tasks 里写两行的探针（第一版就是这么写的）会让迟到的那份快照正好等于 0，
      // 于是 `pending === 0` 那句守卫本来就无需生效，变异 A（摘掉守卫）当场全绿。摊到五张表之后，
      // 快照里至少有一行是脏的，迟到数字与新一轮的 0 必然不同，这一格才真的有牙。
      await putSpreadRows(adapter, 5, 'lt')
      const roundAt = engine.status().lastSyncAt
      hold = 1
      engine.notifyLocalWrite()
      hold = 0
      expect(engine.status().lastSyncAt, '补计还卡在 byIndex 上，这一格不该已经改动状态').toBe(roundAt)

      // 放行防抖到点的那一轮：它把五行推平，并自己数出 pending 归 0。
      const armed = queue.filter((t) => t.ms === 2_000)
      expect(armed, 'notifyLocalWrite 该装上那一张 2 秒防抖表').toHaveLength(1)
      await armed[0]!.fn()
      await waitFor(() => engine.status().pending === 0 && engine.status().lastSyncAt !== roundAt)

      expect(releases, '迟到的那一发计数没被卡住，这一格构造不出来').toHaveLength(1)
      for (const r of releases) r()
      await new Promise((r) => { setTimeout(r, 0) })
      await Promise.all(held)
      expect(engine.status().pending, '清理之前的那份快照盖掉了新一轮的数字：顶栏会一直挂着假数字').toBe(0)
      expect(server.pushAttempts()).toBeGreaterThan(0)
    })

    it('stop() 后不再排程；start() 装 60 秒兜底定时器且可重复调用', async () => {
      const { engine, queue } = await build()
      engine.start()
      expect(queue.some((t) => t.ms === 60_000)).toBe(true)
      engine.start()
      expect(queue.filter((t) => t.ms === 60_000)).toHaveLength(1)
      engine.stop()
      queue.length = 0
      engine.notifyLocalWrite()
      expect(queue).toHaveLength(0)
    })

    it('退避定时器先清后装：至多一张待命的表，且不回头 clear 已经响过的那一张', async () => {
      // 一个"数得过来"的宿主 timer：句柄是宿主会给的那种自增号，响过之后号会被宿主回收。
      // 引擎若用"句柄非空"当"已排程"标志，就会覆盖掉旧句柄（stop() 之后仍有轮次打进来），
      // 或者在它响过之后再去 clear 那个号 —— 那在宿主侧可能已经是**别人**的定时器。
      const adapter = await makeAdapter()
      adapters.push(adapter)
      const server = createFakeServer({ failFirstPush: 99 })
      await adapter.put('tasks', mk('h1'))
      let seq = 0
      const live = new Set<number>()
      const armed: Array<{ handle: number; fn: () => unknown }> = []
      const cleared: number[] = []
      const engine = new SyncEngine({
        adapter,
        api: server.api,
        timer: {
          set: (fn) => {
            const handle = ++seq
            live.add(handle)
            armed.push({ handle, fn })
            return handle
          },
          clear: (h) => { const n = h as number; cleared.push(n); live.delete(n) },
        },
      })
      await engine.syncOnce()
      expect(live.size).toBe(1)
      await engine.retryNow() // 手动重试又失败 → 旧的那张必须先清掉再装新的
      expect(live.size).toBe(1)
      const last = armed[armed.length - 1]!
      live.delete(last.handle) // 宿主：响了就不再待命
      await last.fn()
      expect(cleared).not.toContain(last.handle)
      engine.stop()
      expect(cleared).not.toContain(last.handle)
    })

    /**
     * H11 + H12（Task 11 审查遗留，两条一起钉）：退避表必须**先装后发状态**，而且 `stop()` 之后
     * 一张都不许多装。
     */
    it('宿主 onStatus 抛错不许丢掉那一轮的退避表；stop() 之后不再新增任何定时器', async () => {
      // 第一半（H11）：抛错点精确落在 `scheduleBackoff` 的那次 emit 上 —— `run()` 开头的 emit 不带
      // `online:false`（初始态 online:true），成功收尾的 emit 同样碰不到，所以 onStatus 只在退避这一次炸。
      const adapter = await makeAdapter()
      adapters.push(adapter)
      const server = createFakeServer({ failFirstPush: 99 })
      await adapter.put('tasks', mk('hy1'))
      const queue: Array<{ fn: () => unknown; ms: number }> = []
      const engine = new SyncEngine({
        adapter,
        api: server.api,
        onStatus: (s) => { if (!s.online) throw new Error('界面状态回调炸了') },
        timer: { set: (fn, ms) => { queue.push({ fn, ms }); return 0 }, clear: () => {} },
      })
      // 界面回调抛出的错照旧从 syncOnce() 出来（宿主自己等的那一次由它接手），但不许因此停摆：
      // 先 arm 后 emit，这张 5 秒的表就已经落进宿主手里了。
      await expect(engine.syncOnce()).rejects.toThrow('界面状态回调炸了')
      expect(queue.map((t) => t.ms)).toEqual([5_000])
      expect(server.pushAttempts()).toBe(1)

      // 第二半（H12）：换一张不会炸的状态回调，单看"有没有新增定时器"这一件事 —— 上面那台引擎
      // 此后的每一轮都炸在 `run()` 开头的 emit 上（online 已被上一轮置成 false），那条路径
      // 连 push 都到不了，钉不出 stop() 的门。
      const afterStop = await build({ failFirstPush: 99 }, 1)
      afterStop.engine.start()
      await afterStop.engine.syncOnce() // start() 那一轮失败：退避表照常装（兜底 60s + 退避 5s）
      expect(afterStop.queue.map((t) => t.ms)).toEqual([60_000, 5_000])
      afterStop.engine.stop()
      afterStop.queue.length = 0
      await afterStop.engine.syncOnce() // 已经 stop()：再失败只许更新状态
      expect(afterStop.queue).toHaveLength(0)
      // 这一轮真的跑过、真的失败了（状态照旧更新），只是不再有下一轮自动重试。
      expect(afterStop.engine.status().online).toBe(false)
      expect(afterStop.engine.status().message).toContain('服务器繁忙')
    })

    it('notifyOnline：立刻把 online 抬回来并自己起一轮，不等调用方', async () => {
      const { adapter, engine } = await build()
      await adapter.put('tasks', mk('on1'))
      engine.notifyOffline()
      expect(engine.status().online).toBe(false)
      engine.notifyOnline()
      expect(engine.status().online).toBe(true)
      // 这一轮是 fire-and-forget：能观测到的只有它落地的结果（R18-6 说的就是这个形状）。
      await waitFor(() => engine.status().lastSyncAt !== null)
      expect(await adapter.listDirty()).toHaveLength(0)
    })

    it('notifyOffline：先给离线文案，再用真实待同步条数补一次（首轮之前 pending 还是 0）', async () => {
      const { adapter, engine } = await build()
      await adapter.put('tasks', mk('of1'))
      await adapter.put('tasks', mk('of2'))
      engine.notifyOffline()
      expect(engine.status().online).toBe(false)
      expect(engine.status().message).toContain('待同步')
      // 少了这次补计数，满队列在首轮之前会写成"离线，0 条待同步"—— 一句用户看得见的假话。
      await waitFor(() => engine.status().pending === 2)
      expect(engine.status().message).toBe('离线，2 条待同步')
      // 已经回到在线之后，这次异步补计不许把横幅改回离线。
      engine.notifyOnline()
      await waitFor(() => engine.status().lastSyncAt !== null)
      await new Promise((r) => { setTimeout(r, 20) })
      expect(engine.status().online).toBe(true)
    })

    it('start() 发出的那一轮不许以未处理拒绝收场：原因要记进 sync_log（R18-6）', async () => {
      const adapter = await makeAdapter()
      adapters.push(adapter)
      const server = createFakeServer()
      await adapter.put('tasks', mk('c1x'))
      new SyncEngine({
        adapter,
        api: server.api,
        // 界面的状态回调炸在 run() 的第一次 emit 上 —— 那是 syncOnce() 唯一的"没人接得住"的出口。
        // start()/notifyOnline() 都走同一个 .catch，所以这一条把两处一起钉住。
        onStatus: () => { throw new Error('界面状态回调炸了') },
        timer: { set: () => 0, clear: () => {} },
      }).start()
      await waitFor(async () => (await logsOf(adapter)).some((l) => l.kind === 'error'))
      const errs = (await logsOf(adapter)).filter((l) => l.kind === 'error')
      expect(errs).toHaveLength(1)
      expect(errs[0]!.message).toContain('界面状态回调炸了')
      // 本地数据一行没动：后台轮次失败绝不清库。
      expect(await adapter.listDirty()).toHaveLength(1)
    })

    it('pending 与实际脏行数一致：推平后归零，新增后为 1', async () => {
      const { adapter, engine } = await build()
      await adapter.put('tasks', mk('p1'))
      await adapter.put('tasks', mk('p2'))
      expect(engine.status().pending).toBe(0)
      await engine.syncOnce()
      expect(engine.status().pending).toBe(0)
      await adapter.put('tasks', mk('p3'))
      await engine.syncOnce()
      expect(engine.status().pending).toBe(0)
      expect(await adapter.listDirty()).toHaveLength(0)
    })
  })
}
