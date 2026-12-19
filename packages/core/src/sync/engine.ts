// 本地优先同步引擎的主循环（spec §6）：推脏 → 拉增量 → 落水位线，失败按 §6 的失败分类表分流。
//
// 平台无关是这个文件的第一约束：不碰 window / document / navigator / localStorage / indexedDB，
// 也不碰任何 Node 内置。时刻取自 `deps.now?.()`（缺省 Date.now），排程取自 `deps.timer?.`
// （缺省 setTimeout/clearTimeout）—— 正因如此，同一份引擎能在 core-node 这个 vitest project 里
// 被测试手动驱动整条退避链（Task 11 的 fake timer），不需要浏览器，也不需要 timers mock。
//
// 引擎唯一的写入口是 StorageAdapter：它不生成 SQL、不碰 IDB 请求，因此串行化队列、死锁看门狗、
// `_seq` 分配与墓碑时间戳（契约 R1/R2/R6）都留在存储层，这一层只负责"该发什么、失败怎么办"。
//
// 审查 R18 的引擎侧更正（第 1~6 条）都落在这一份里并逐处标了号；第 7 条是测试侧的断言口径，
// 落在 test/helpers/engine-suite.ts。Task 11 审查遗留的 H11/H12（退避表先装后发、stop() 之后
// 不再安排自动重试）也落在这一份里，同样逐处标了号。Task 12/19/23 按这一版对接。
import type { StorageAdapter } from '../storage/adapter.js'
import { META_KEYS } from '../storage/adapter.js'
import { AdapterError } from '../storage/errors.js'
import { SYNCED_TABLES, type SyncedTable, type SyncLogRow } from '../columns.js'
import type { MetaRow, Row } from '../types.js'
import { uuidv7 } from '../id.js'
import {
  MAX_BATCH, SNAPSHOT_COMPACT_AT, SyncApiError, rowFromWire, stripLocal, stripServerOnly,
  type PullResponse, type PushResponse, type SyncApi, type SyncRow,
} from './protocol.js'
import { shouldApplyRemote, shouldLogConflict } from './lww.js'
import { BACKOFF_MS, STATUS_TEXT, initialStatus, type SyncStatus } from './status.js'

export interface SyncEngineDeps {
  adapter: StorageAdapter
  api: SyncApi
  onStatus?(s: SyncStatus): void
  /**
   * 「本轮 dirty 总数越过了 `SNAPSHOT_COMPACT_AT`」的信号，只在本轮**成功收尾**时发一次。
   * 引擎自己不压缩：本地表的裁剪（`sync_log` / `notified_keys`）走的是各端装配层的逐行 `delete`，
   * IDB 侧没有 `DELETE FROM`，所以"压什么、怎么压"由宿主决定，引擎只负责"什么时候"。
   * 不设它时越过阈值与没越过一样 —— 多批推平照旧，只是没有人裁剪。
   */
  onCompacted?(at: number): void
  now?(): number
  timer?: { set(fn: () => unknown, ms: number): unknown; clear(h: unknown): void }
}

const DEFAULT_TIMER = {
  set: (fn: () => unknown, ms: number) => setTimeout(() => { void fn() }, ms),
  clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
}
/**
 * 本地写入后的防抖窗口：连续编辑只推一轮，不该每敲一个字就打一次服务器。
 *
 * 导出它不是为了让谁调，是因为 e2e 里有一格要**在这个窗口之内**观测（回收站恢复后"短暂仍在"那一格）：
 * 那边把窗口写成字面 `2_000` 的话，这个数一改，用例测的就不是"窗口内"而是"改后的某个别的时刻"，
 * 而它照样绿 —— 与 `MAX_BATCH` / `SNAPSHOT_COMPACT_AT` 走根入口同一个理由。
 */
export const WRITE_DEBOUNCE_MS = 2_000
/** 兜底轮：什么通知都没收到时（标签页后台、事件丢了）也要在 1 分钟内自己走一次。 */
const IDLE_TICK_MS = 60_000
/** pushAll / pullAll 的收敛护栏：正常数据一辈子够不到，够到时说明服务器在原地耍我们。 */
const BATCH_GUARD = 20_000
const PAGE_GUARD = 1_000

/**
 * 轮级异常（不是某一行数据的冲突/拒收）写进 `sync_log` 时用的归属标识。
 * `SyncLogRow.table_name` 在本地表里是自由字符串（它不参与同步、也不被任何 JOIN 引用），
 * 所以这里放引擎自己的名字而不是任何一张真实表名 —— 挂到真实表上会让 Task 23 的日志页
 * 把"引擎自己炸了"显示成"那一行的数据有问题"。
 */
const ROUND_TABLE = 'sync-engine'
const ROUND_ROW_ID = '*'

/** 引擎自己装的三张定时器：退避重试、写入防抖、60 秒兜底轮。 */
type TimerSlot = 'backoff' | 'write' | 'idle'

/** 服务器 `limit_kind` → 中文量词（spec §4 的三档配额：任务 20000 / 清单 1000 / 标签 500）。 */
const QUOTA_KIND_TEXT: Record<string, string> = { tasks: '任务', lists: '清单', tags: '标签' }
/** 服务器没带 `limit_kind` 时的默认档：任务那面墙是绝大多数场景会撞上的。 */
const QUOTA_KIND_FALLBACK = '任务'

const describeError = (e: unknown): string =>
  (e instanceof Error ? `${e.name}: ${e.message}` : String(e))

export class SyncEngine {
  private s: SyncStatus = initialStatus()
  private attempt = 0
  /**
   * 每个槽一位句柄 + 一位"是否已排程"的显式布尔。标志必须是布尔而不能是"句柄非空"：
   * `timer.set` 的返回类型是 `unknown`，宿主返回 `undefined` 时"非空"这种判法会把之后每一次
   * 写入都合并掉，`stop()` 也 clear 不到东西（修复轮 minor 第 2 条）。
   */
  private readonly slots: Record<TimerSlot, { handle: unknown; scheduled: boolean }> = {
    backoff: { handle: null, scheduled: false },
    write: { handle: null, scheduled: false },
    idle: { handle: null, scheduled: false },
  }
  private running: Promise<void> | null = null
  private started = false
  /** 本轮是否越过了压缩阈值（`pushAll` 置位、`run` 成功收尾时清零）。 */
  private compactedAt: number | null = null
  /**
   * H12：`stop()` 的门 = "此后不再安排任何自动重试"，只在真 `stop()` 过之后落下。
   * 为什么不直接拿 `started` 当门：只调 `syncOnce()` / `retryNow()` 的宿主（手动同步那一类，
   * 从没 `start()` 过）`started` 恒为 false，而那一轮的退避也必须照 §6 装上 —— 按 `started`
   * 门控会把退避链、零进度、非协议异常、先清后装这 6 条既有引擎用例一起弄红。
   * `start()` 把门重新打开：宿主可以 `stop()` → `start()` 来回切。
   */
  private stopped = false
  /** Web/桌面注入：401 时尝试续期，返回 true 表示可以重试本轮。 */
  onAuthExpired: (() => Promise<boolean>) | null = null

  constructor(private d: SyncEngineDeps) {}

  private get timer() { return this.d.timer ?? DEFAULT_TIMER }
  private now() { return this.d.now?.() ?? Date.now() }

  status(): SyncStatus { return { ...this.s } }

  private emit(patch: Partial<SyncStatus>) {
    this.s = { ...this.s, ...patch }
    this.d.onStatus?.(this.s)
  }

  /**
   * 装一张定时器，先把这个槽里还待命的那一张清掉（修复轮 minor 第 1 条：先清后装）。
   * 少了"先清"，旧句柄会被覆盖掉、再也没人清得掉，`stop()` 之后照样会打进一轮同步；
   * 回调响过之后先把这一位置回"未排程"，因为宿主会回收句柄号 —— 事后再拿它去 clear
   * 可能关掉别人的定时器。
   */
  private arm(slot: TimerSlot, run: () => unknown, ms: number): void {
    this.cancel(slot)
    const state = this.slots[slot]
    state.handle = this.timer.set(() => {
      state.scheduled = false
      state.handle = null
      return run()
    }, ms)
    // 句柄先落位、标志后落位：宿主的 `set` 抛错时，这一槽不会留下"已排程但没有句柄"的中间态。
    state.scheduled = true
  }

  private cancel(slot: TimerSlot): void {
    const state = this.slots[slot]
    if (!state.scheduled) return
    state.scheduled = false
    this.timer.clear(state.handle)
    state.handle = null
  }

  private async countPending(): Promise<number> {
    let n = 0
    for (const t of SYNCED_TABLES) n += (await this.d.adapter.byIndex(t, '_dirty', 1)).length
    return n
  }

  /** `sync_log` 是本地表：`put` 它不产生脏标记、不参与同步，所以记账本身永远不会被推上服务器。 */
  private async log(table: SyncedTable, id: string, kind: SyncLogRow['kind'], message: string, serverRow: unknown): Promise<void> {
    const at = this.now()
    const row: SyncLogRow = {
      id: uuidv7(at), table_name: table, row_id: id, kind, message,
      server_row: serverRow === null || serverRow === undefined ? null : JSON.stringify(serverRow), at,
    }
    await this.d.adapter.put('sync_log', row)
  }

  /**
   * R18-2 / R18-6：把一次**不是协议错误**的失败落到 `sync_log` 的 `'error'` 分支上
   * （这个分支此前全仓库无人产生）。记账自己也可能失败（库被关了、锁超时），那也只能吞掉 ——
   * 调用点全在错误路径上，再抛一次就是没人接的拒绝。
   */
  private async recordRoundError(e: unknown, where: string): Promise<void> {
    const at = this.now()
    const row: SyncLogRow = {
      id: uuidv7(at), table_name: ROUND_TABLE, row_id: ROUND_ROW_ID, kind: 'error',
      message: `${where}：${describeError(e)}`, server_row: null, at,
    }
    try {
      await this.d.adapter.put('sync_log', row)
    } catch {
      // 错误处理里不许再抛（R18-2）：最坏是设置页少一条诊断，不能换成一轮未处理拒绝。
    }
  }

  /** 单轮：推脏 → 拉增量 → 落水位线。并发调用共享同一轮。 */
  async syncOnce(): Promise<void> {
    if (this.running) return this.running
    this.running = this.run().finally(() => { this.running = null })
    return this.running
  }

  /**
   * "发出去就没人等"的那几轮（`start()`、`notifyOnline()`、三张定时器响起来的那一次）统一走这里。
   * `syncOnce()` 内部已经把协议失败咽下去了，还能抛出来的只剩代码级意外（界面的 `onStatus` 炸了
   * 那一类）；不接住它就是未处理拒绝 —— 测试进程里一片噪声，真机上是把宿主弄崩（R18-6）。
   * promise 照旧交回去，好让宿主的 timer 跟得上链条（测试夹具手动 drain 靠的就是这一位）。
   */
  private kick(reason: string): Promise<void> {
    return this.syncOnce().catch((e: unknown) => this.recordRoundError(e, `后台同步轮次（${reason}）意外失败`))
  }

  private async run(): Promise<void> {
    // R18-1：`conflicts` 的语义是**本轮**冲突数，所以每轮开头归零。界面只读 status() 这一个对象
    // （spec §6），不归零就会在冲突过一次之后永远挂着"N 条任务以服务器版本为准"。
    this.emit({ syncing: true, conflicts: 0 })
    try {
      const halted = await this.pushAll()
      if (!halted) await this.pullAll()
      const pending = await this.countPending()
      // halted = 本轮被业务原因中止（配额 / 非法行 / 登录失效）：保留那个状态、跳过成功态的覆盖，
      // 否则"配额已暂停"会被随后的 online:true / blocked:null 冲掉，界面重新变回已同步。
      if (halted) return void this.emit({ syncing: false, pending })
      this.attempt = 0
      const compactedAt = this.compactedAt
      this.compactedAt = null
      this.emit({
        online: true, syncing: false, needsRelogin: false, blocked: null, pending,
        lastSyncAt: this.now(), clockSkew: false,
        // 时钟偏移那句提示只在这一轮里通过 onStatus 观察得到：同一轮的成功收尾就把 clockSkew 清回
        // false、把 message 交回去（Task 23 的横幅读的是 status()，想常驻得自己留痕）。
        message: this.s.conflicts > 0 ? STATUS_TEXT.conflict(this.s.conflicts) : null,
      })
      // 放在成功 emit **之后**：宿主的 onStatus 若抛错，上面那一行已经把这一轮转进 catch 走退避，
      // 这时不该再发"压缩"——那一轮在界面上不是一次成功收尾。
      if (compactedAt !== null) this.d.onCompacted?.(compactedAt)
    } catch (e) {
      // R18-2：只有 SyncApiError 才是 §6 失败分类表里的那几种情况。其余异常（TypeError、
      // AdapterError、库被关掉）不能再冒充"离线"：先尽力留一条诊断，再照旧退避，**不 rethrow**
      // （start()/notifyOnline() 是 fire-and-forget，抛出即未处理拒绝）。
      if (!(e instanceof SyncApiError)) await this.recordRoundError(e, '同步引擎本轮异常中断')
      await this.scheduleBackoff(e)
    }
  }

  private async scheduleBackoff(e: unknown): Promise<void> {
    const ms = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]!
    this.attempt++
    // R18-6：这一层已经在错误路径上了，`countPending()` 自己再抛错（适配器被关、锁超时）
    // 不能把整轮退避弄丢。
    let pending = this.s.pending
    try {
      pending = await this.countPending()
    } catch {
      // 数不出来就沿用上一次的观测值：待同步条数只是一个提示，退避本身比那个数字重要。
    }
    let message: string
    // `LOCK_TIMEOUT` 是存储层的瞬时状况（别的实例正占着写事务），与服务器侧的 busy 一样"退避后重发即可"，
    // 但根因不同：本机存储被占不该被表述成"服务器繁忙"。按 `code`/`retryable` 分流，不匹配中文文案。
    if (e instanceof AdapterError && e.retryable) {
      message = STATUS_TEXT.storageBusy
    } else if (!(e instanceof SyncApiError)) {
      message = STATUS_TEXT.error
    } else if (e.code === 'SERVER' && e.status !== 0) {
      // status === 0 表示 fetch 本身失败（真离线）；其余 SERVER 类是 5xx，文案不同（spec §6 失败分类表）
      message = STATUS_TEXT.busy
    } else {
      message = STATUS_TEXT.offline(pending)
    }
    // H11：先装表、再发状态 —— `emit` 里敲的是宿主的 `onStatus`，界面渲染炸了不能把这一轮的退避
    // 一起带下水（少了这一半，一次界面异常就换来"同步彻底停摆"）。
    // H12：`stop()` 之后不再安排任何自动重试，所以这张表只在门没落下的时候装。
    if (!this.stopped) this.arm('backoff', () => this.kick('退避到点'), ms)
    this.emit({ syncing: false, online: false, pending, message })
  }

  /** 返回 true = 本轮被业务原因中止（配额 / 非法行 / 登录失效），不继续 pull，也不清状态。 */
  private async pushAll(): Promise<boolean> {
    let guard = 0
    for (;;) {
      if (guard++ > BATCH_GUARD) throw new SyncApiError(0, 'SERVER', '同步未能收敛，已中断本轮')
      const batch = await this.d.adapter.listDirty(MAX_BATCH)
      if (!batch.length) return false
      // countPending 是五次 byIndex 全量读，所以只在批满（后面还有东西）时才算这一次。
      const total = batch.length === MAX_BATCH ? await this.countPending() : batch.length
      // spec §6：dirty 总数越过 SNAPSHOT_COMPACT_AT 的那一轮要"压缩"。引擎只记下这个事实（一轮只判一次），
      // 压缩动作本身交给宿主的 `onCompacted` —— 理由见 SyncEngineDeps.onCompacted。
      if (total > SNAPSHOT_COMPACT_AT) this.compactedAt = this.now()
      let size = batch.length
      // R18-3：每批**最多**在续期成功之后重发一次。少了这个标志，宿主续期成功而服务器仍然回 401
      // 时，内层这个 for(;;) 会用同一个 size 原地空转，永远够不到外层那道数批次的护栏。
      let authRetried = false
      for (;;) {
        const slice = batch.slice(0, size)
        try {
          const progress = await this.applyPushResult(await this.pushBatch(slice))
          // 零进度保护：服务器既不 accept 也不判 conflict（rejected 不算进度，见 applyPushResult），
          // 说明这批被原地退了回来。不中断就会 listDirty → push → listDirty 死循环。
          if (progress === 0) throw new SyncApiError(0, 'SERVER', '服务器未确认任何变更，本轮已中断')
          break
        } catch (e) {
          if (e instanceof SyncApiError && e.code === 'BATCH_TOO_LARGE' && size > 1) {
            size = Math.ceil(size / 2)
            continue
          }
          if (e instanceof SyncApiError && e.code === 'QUOTA_EXCEEDED') {
            this.emit({ syncing: false, blocked: 'quota', pending: total, message: STATUS_TEXT.quota(this.quotaKind(e)) })
            return true
          }
          if (e instanceof SyncApiError && e.code === 'INVALID_ROW') {
            // R18-5：与配额同一口径 —— blocked 期间兜底轮与写通知都不再推（见 armIdle/notifyLocalWrite）。
            this.emit({ syncing: false, blocked: 'invalid', pending: total, message: '有数据不符合服务器规则，同步已暂停' })
            // H5：rejected[].error 是自由文本（服务器写的中文），只许记账进 sync_log，永不按内容分支。
            for (const b of slice) await this.log(b.table, String(b.row.id), 'rejected', e.message, null)
            return true
          }
          if (e instanceof SyncApiError && e.status === 401) {
            // `!authRetried &&` 放在前面：续期已经用过一次之后，连 onAuthExpired 都不再敲第二下。
            if (!authRetried && await this.onAuthExpired?.()) {
              authRetried = true
              continue
            }
            // spec §6：登录失效绝不清空本地数据，仅暂停同步
            this.emit({ syncing: false, needsRelogin: true, pending: total, message: STATUS_TEXT.relogin })
            return true
          }
          throw e
        }
      }
    }
  }

  private quotaKind(e: SyncApiError): string {
    const kind = (e.detail as { limit_kind?: string } | undefined)?.limit_kind
    if (!kind) return QUOTA_KIND_FALLBACK
    // 没见过的 limit_kind **原样回显**：默认成"任务"会让用户跑去设置页找一面根本不存在的配额墙。
    return QUOTA_KIND_TEXT[kind] ?? kind
  }

  private async pushBatch(batch: Array<{ table: SyncedTable; row: Row }>): Promise<PushResponse> {
    const rows: SyncRow[] = batch.map((b) => ({ table: b.table, row: stripLocal(b.row) }))
    return this.d.api.push(rows)
  }

  /** 返回这一批推进了多少行（0 = 服务器什么都没认领），用于上面的零进度保护。 */
  private async applyPushResult(res: PushResponse): Promise<number> {
    if (res.clock_skew) this.emit({ clockSkew: true, message: STATUS_TEXT.clockSkew })
    const cleanIds = new Map<SyncedTable, string[]>()
    for (const a of res.accepted) {
      const arr = cleanIds.get(a.table) ?? []
      arr.push(a.id)
      cleanIds.set(a.table, arr)
    }
    for (const [table, ids] of cleanIds) await this.d.adapter.markClean(table, ids)
    // spec §6 第 5 步：push 被拒即"以服务器版本为准"，覆盖本地并把该行移出待推送队列。
    // 这条路径与下面 pull 遇脏行那条**互不相同**：那边保留本地、脏标记不动，下轮再争。
    for (const c of res.conflicts) {
      await this.d.adapter.putRemote(c.table, rowFromWire(stripServerOnly(c.row)))
      await this.log(c.table, c.id, 'conflict', STATUS_TEXT.conflict(1), c.row)
      // conflicts 只在这里加：rejected 是时钟漂移/规则拒绝，不是两端各改过的冲突（R17 附带裁决）。
      this.emit({ conflicts: this.s.conflicts + 1 })
    }
    // 被拒的行只记账，**脏标记保持不动**。它们的最终处置（按 server_now 重打时间戳，还是清脏 +
    // 单独记账）归 Task 19 裁决，本任务不猜（R18-4 的交接项）。
    for (const rj of res.rejected) await this.log(rj.table, rj.id, 'rejected', rj.error, null)
    // R18-4：rejected **不算**进展。把它算进来等于允许"这一批全被拒"被当成有进展，于是稳定拒绝
    // 同一批的服务器会把 pushAll 顶到 20_000 批那道护栏上，并且每轮每行再写一条 sync_log。
    return res.accepted.length + res.conflicts.length
  }

  private async pullAll(): Promise<void> {
    const wm = await this.d.adapter.get<MetaRow>('meta', META_KEYS.watermark)
    let since = wm ? Number(wm.value) : 0
    let guard = 0
    for (;;) {
      if (guard++ > PAGE_GUARD) throw new SyncApiError(0, 'SERVER', '同步分页异常，已中断本轮')
      const res: PullResponse = await this.d.api.pull(since)
      for (const r of res.rows) {
        // `get<Row>`：r.table 是 SyncedTable，所以这一行的类型域就是同步行的联合（不是本地表行）。
        const local = await this.d.adapter.get<Row>(r.table, String(r.row.id))
        // spec §6 第 3 步：本地脏行保持不动，只记冲突，下轮再争 —— 采纳服务器版本的清脏动作
        // 不在这里做（那条只在 push 被拒时发生，见 applyPushResult），两条路径不得合并。
        if (shouldLogConflict(local)) await this.log(r.table, String(r.row.id), 'conflict', STATUS_TEXT.conflict(1), r.row)
        if (!shouldApplyRemote(local)) continue
        await this.d.adapter.putRemote(r.table, rowFromWire(stripServerOnly(r.row)))
      }
      // 水位线只往上走：服务器给的 next_rev 比本地小时不写回（时钟/服务器回档时它可能更小）。
      if (res.next_rev > since) {
        since = res.next_rev
        await this.d.adapter.put('meta', { key: META_KEYS.watermark, value: String(since) })
      }
      if (!res.has_more) break
    }
  }

  notifyLocalWrite() {
    if (!this.started) return
    if (this.s.blocked) {
      // R18-5：本地写入是"数据可能已经改了"的唯一信号 —— 把阻塞清掉，但**不**在这一刻排推送，
      // 否则每敲一次字就把同一批非法行重推一次、每轮再记最多 500 行 sync_log。
      // 真要去问服务器，等下一张兜底轮（此时 blocked 已经是 null）或用户点重试。
      this.emit({ blocked: null, message: null })
      return
    }
    if (this.slots.write.scheduled) return
    this.arm('write', () => this.kick('本地写入防抖'), WRITE_DEBOUNCE_MS)
    // 「已同步」不能在防抖窗口里继续挂着：`countPending()` 此前只在一轮结束时跑，所以刚写完的
    // 那两秒里状态仍是上一轮的 `pending: 0`，库里明明躺着脏行，顶栏却在说好消息 —— 与
    // `notifyOffline()` 上面补计「离线，0 条待同步」是同一条纪律的另一个方向。
    // 成本有界：上面那道合并门已经保证一个窗口只走到这里一次，这一发计数不是每敲一个字一次。
    // 只补计数、不碰推送：把定时器提前打出去会改掉这条链路合并连续写入的语义。
    // 迟到保护按 `lastSyncAt` 认：那一位在每一轮成功的 emit 里落，它对上就说明期间已经跑过新的一轮，
    // 那一轮自己数过的数字比这里准，这一发就该作废（数不出来同样维持原提示，与 R18-6 同一口径）。
    const roundAt = this.s.lastSyncAt
    this.countPending().then(
      (pending) => {
        if (this.s.lastSyncAt !== roundAt || this.s.pending === pending) return
        this.emit({ pending })
      },
      () => undefined,
    ).catch(() => undefined)
  }

  notifyOnline() {
    this.emit({ online: true })
    void this.kick('回到在线')
  }

  notifyOffline() {
    const shown = this.s.pending
    this.emit({ online: false, message: STATUS_TEXT.offline(shown) })
    // 首轮还没跑过时 this.s.pending 恒为 0，那时候的"离线，0 条待同步"是句用户看得见的假话。
    // 补一次真实计数：只在"仍然离线、而且期间没人动过这一位"时才覆盖自己刚写的那句；
    // 数不出来就维持原提示 —— 这是一次纯提示性的补计，不值得为它往外抛。
    this.countPending().then(
      (pending) => {
        if (this.s.online || pending === shown || this.s.pending !== shown) return
        this.emit({ pending, message: STATUS_TEXT.offline(pending) })
      },
      () => undefined,
    ).catch(() => undefined)
  }

  async retryNow(): Promise<void> {
    this.attempt = 0
    // R18-5：手动重试 = 用户明确要求"再去问一次"，阻塞状态先让路（这一轮跑完会按结果重新置上）。
    if (this.s.blocked) this.emit({ blocked: null, message: null })
    await this.syncOnce()
  }

  start() {
    if (this.started) return
    this.started = true
    this.stopped = false
    this.armIdle()
    void this.kick('start()')
  }

  /** 60 秒兜底轮：上一轮跑完再装下一次，避免慢响应时定时器堆积。 */
  private armIdle() {
    this.arm('idle', () => {
      // R18-5：blocked 期间这一轮只重新装表、不推送。少了这一半，非法行会被每 60 秒重推一次，
      // 每轮再记最多 500 行 sync_log —— 那是"每轮重记账"那个漏洞的现场。
      if (this.s.blocked) {
        if (this.started) this.armIdle()
        return
      }
      return this.kick('60 秒兜底轮').finally(() => {
        if (this.started && !this.slots.idle.scheduled) this.armIdle()
      })
    }, IDLE_TICK_MS)
  }

  stop() {
    this.started = false
    // H12：门落在 stop() 这一处 —— 已经在途的那一轮随后失败时只更新状态，不再装退避表。
    this.stopped = true
    for (const slot of ['backoff', 'write', 'idle'] as const) this.cancel(slot)
  }
}
