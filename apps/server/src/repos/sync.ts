import {
  ALLOWED_COLUMNS, LOCAL_COLUMNS, SYNCED_TABLES, VALIDATORS, clean,
  decidePush, effectiveUpdatedAt, isClockBroken,
  type ListPatch, type PullResponse, type PushResponse, type ReminderPatch, type SyncedTable, type SyncRow, type TagPatch, type TaskPatch, type TaskTagPatch, type CalendarEventPatch,
} from '@tupor/core'
import { QUOTA } from '../db/connection.js'
import { assertQuota, type QuotaTable } from '../services/quota.js'
import { nextRev, readRow, RowWriteError, rowsSinceRev, writeRow, type Db } from './items.js'

/**
 * 同步面的仓库层（Task 19）。`applyPush` = `POST /api/sync/push` 的执行体，
 * `pullRows` = `GET /api/sync/pull` 的执行体；两条都住在这里，路由只剩状态码与错误体的事。
 *
 * 三条纪律决定了这里的分层，逐条来自 R27（正文片段与裁决冲突时以裁决为准）：
 *
 * 1. **额度数的是"本批对活跃行数的净变化"**（R27-6 + Task 20 §6-2 + Task 21 的端到端复核）。
 *    两种行算新增：服务器还没有这个 id 的行**且这一格落库时是活行**，以及从回收站被恢复的墓碑
 *    （服务器那一行 `deleted_at` 有值、入参为 null）—— 后者在被删的那一刻已经把额度还回去了
 *    （`countLive` 只数活跃行），恢复等于**重新占一格**。而"现在是活行、本批把它改成墓碑"要 **-1**：
 *    同一批里删一条 + 恢复一条，净变化是 0，本来完全合法。
 *    两个方向各错过一半都是生产事故：漏掉墓碑那一支，满额账号能把活跃行数免费顶过上限，
 *    `/api/me` 报的用量与库里的真实行数自相矛盾；把批内每一行都算成 +1（计划正文里 `quotaTargetsOf`
 *    那句），已有 19,500 条任务的用户推送 500 行**旧任务的编辑**会被算成 20,000 而撞 413，
 *    离线时"建了又删"的那一行在满额账号上更是永远推不上去 —— 客户端置起 `blocked:'quota'`
 *    那面墙停掉的是整个账号的推送，同步彻底停摆。所以判定必须在写事务内、对着**真实读到的
 *    服务器行**统计，按 `表|id` 记账（同 id 一批里出现两次时后写的覆盖先写的），再把净结果交给
 *    `assertQuota` 的 `incomingDelta`。越界时整批回滚：半途塞进半批会把账号留在
 *    "额度已满、而同步卡在中段"的状态里。
 * 2. **`rejected` 是一条活路径**（R27-7，关掉 H14）。行级失败（`VALIDATORS` 不过 / 归属与登录者不符 /
 *    单行被存储约束打回）只拒**那一行**，其余照常提交。否则一行坏数据就能停掉整个账号所有表的同步，
 *    而 422 在客户端走的是 `INVALID_ROW` 分支 → `blocked:'invalid'` 永久墙 + 一批最多 500 行各记一条
 *    sync_log。批级 422 只留给**结构**问题（表名不认识、列名不在白名单、负载里夹带 `_dirty`/`_seq`、
 *    `row` 根本不是对象）—— 那些是客户端版本或用法错了，逐行静默放过等于把一个协议缺陷化妆成
 *    "你的数据有问题"。
 * 3. **时钟只有 `serverNow` 这一个来源**（R27-8 = H13，配合 Task 10 的 I-2 裁决 / R16）。它由路由从
 *    `AppDeps.now` 取一次、原样传进来，本文件一次 `Date.now()` 都不调：批内逐行取时刻会让同一批的两行
 *    拿到不同的比较基准，而"降级"与"LWW 判定"必须比的是同一个时刻。
 *
 * 被拒行的最终处置（Task 11 在 `engine.ts` 留给这里的口子，H14 要的就是这句话）：**服务器不替客户端清脏**，
 * 被拒的行不写库、不分配 `rev`；但服务器对它的评价一律用 `server_now`（`clock_skew` 的判定含被拒行），
 * 而每次入库的比较基准都是 `effectiveUpdatedAt(row, serverNow)` —— 于是库里的 `effective_updated_at`
 * 永远不超过"写入那一批的 serverNow"：坏时钟设备既压不住别人，也不会因为自己那台设备的时钟被永久拒掉
 * （下一批带上合法内容照样过）。响应里的 `server_now` 就是客户端重打本地基准用的锚点。
 *
 * 本文件一行 SQL 都没有：数据面全部走 `repos/items.ts`（`readRow` / `writeRow` / `nextRev` /
 * `countLive` / `rowsSinceRev`），归属过滤与列白名单在那一层是结构性的，不在这里靠自觉。
 */

/** `VALIDATORS` 通过之后的行形状：各同步表的 patch 联合，`id` 与 `client_updated_at` 已经是可信值。 */
type PushedRow = ListPatch | TaskPatch | TagPatch | TaskTagPatch | ReminderPatch | CalendarEventPatch

/** 200 响应里的三组结果 + 整批的时钟判定；`server_now` 由路由补（它不属于仓库层的输出）。 */
export type PushOutcome = {
  accepted: PushResponse['accepted']
  conflicts: PushResponse['conflicts']
  rejected: PushResponse['rejected']
  clockSkew: boolean
}

/**
 * 批级结构问题的一条描述。这里刻意**不用** `PushResponse['rejected']` 的形状：那个 `table` 字段要求
 * 值是 `SyncedTable`，而批级问题的核心恰恰是"表名不认识"，塞不进去（R27-13 的那条形状修正）。
 * 表名与 id 都先过 `clean()` 再回显 —— 那是攻击者可控字符串，不裁长度、不过形态闸门等于把负载原样
 * 搬进响应体。`index` 是这一行在批里的位置，也就是客户端真正拿来定位那一格的东西。
 */
export type BatchViolation = { index: number; table: string; id: string; error: string }

/** 整批被结构问题挡住：路由据此出 422，并且一行都不写。 */
export class InvalidRows extends Error {
  constructor(readonly violations: BatchViolation[]) {
    super('提交的数据不符合服务器规则')
    this.name = 'InvalidRows'
  }
}

/** 额度越界（在写事务里抛出，所以整批已经回滚）：路由据此出 413 + `QUOTA_EXCEEDED`。 */
export class QuotaExceeded extends Error {
  constructor(readonly limitKind: QuotaTable, readonly usage: number, readonly limit: number) {
    super('提交被拒：该账号的数据量已达上限')
    this.name = 'QuotaExceeded'
  }
}

const TABLE_SET: ReadonlySet<string> = new Set<string>(SYNCED_TABLES)
const LOCAL_SET: ReadonlySet<string> = new Set<string>(LOCAL_COLUMNS)

/** JSON 解出来的"对象"：`null` 与数组都得先挡住，否则下面每一处属性访问都是一次 TypeError。 */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** 表名有没有配额这一档。数字只有 `connection.ts` 的 `QUOTA` 一份来源，这里不复制。 */
function isQuotaTable(t: SyncedTable): t is QuotaTable {
  return Object.prototype.hasOwnProperty.call(QUOTA, t)
}

/** 一行在"占不占活跃额度"这一维上的三种状态。 */
type LiveState = 'absent' | 'live' | 'tomb'

/** 服务器现有什么：没有这一行 / 活行 / 墓碑。`readRow` 交回的是白名单列的开放形状，所以这里自己窄化。 */
function liveStateOf(cur: Record<string, unknown> | undefined): LiveState {
  if (cur === undefined) return 'absent'
  const d = cur.deleted_at
  return d === null || d === undefined ? 'live' : 'tomb'
}

/** 表名必须是 core 的同步表白名单成员（`ALLOWED_COLUMNS` 与 `SYNCED_TABLES` 同源，取前者即可定死）。 */
function isSyncedTable(t: string): t is SyncedTable {
  return TABLE_SET.has(t) && Object.prototype.hasOwnProperty.call(ALLOWED_COLUMNS, t)
}

/** 批级形状检查的结果：要么是一条结构违规，要么是一张认识的表 + 一个对象行。 */
type Shape = { violation: BatchViolation } | { table: SyncedTable; row: Record<string, unknown> }

/**
 * 一行的**结构**检查（不认识表名/列名这一级）。返回违规时不抛，因为批级问题要把整批的违规一次说完，
 * 客户端拿着一份完整名单才修得动 —— 逐条试错等于把一次协议缺陷摊成 500 次往返。
 */
function inspect(entry: unknown, index: number): Shape {
  const rowIdOf = (v: unknown): string => (isRecord(v) && isRecord(v.row) ? clean(v.row.id, 80) : '')
  const bad = (table: string, id: string, error: string): Shape => ({ violation: { index, table, id, error } })

  if (!isRecord(entry)) return bad('', '', '提交的内容不是合法的行（每行应为 {table, row} 对象）')
  const rawTable = entry.table
  if (typeof rawTable !== 'string' || !isSyncedTable(rawTable)) {
    return bad(clean(rawTable, 40), rowIdOf(entry), '未知的表名：同步负载只允许六张同步表')
  }
  if (!isRecord(entry.row)) return bad(rawTable, '', 'row 必须是一个对象')
  const row = entry.row
  const allowed = ALLOWED_COLUMNS[rawTable]
  for (const key of Object.keys(row)) {
    if (LOCAL_SET.has(key)) {
      return bad(rawTable, clean(row.id, 80), `本地专用列 ${key} 不许出现在同步负载里`)
    }
    if (!allowed.includes(key)) {
      return bad(rawTable, clean(row.id, 80), `不允许的列 ${key}`)
    }
  }
  return { table: rawTable, row }
}

/**
 * 执行一批 push。**必须在同一个写事务里**跑完：读基准、判额度、逐行写入三步之间不许有第二个
 * 写入者插进来，否则"额度够了"与"行还没写"之间的缝隙会被并发批撑开。
 * 抛出的两类错误都不是失败回滚的例外，而是这一层的正常出口：`InvalidRows`（整批 422，没动过库）、
 * `QuotaExceeded`（整批 413，事务已回滚）；其余异常（磁盘、语法）原样上抛，由路由记日志出 500 ——
 * 把真故障化妆成"你的数据有问题"会让人去改数据而不是去查服务器。
 */
export function applyPush(db: Db, userId: string, rows: readonly unknown[], serverNow: number): PushOutcome {
  const violations: BatchViolation[] = []
  const candidates: Array<{ table: SyncedTable; row: Record<string, unknown> }> = []
  for (const [index, entry] of rows.entries()) {
    const s = inspect(entry, index)
    if ('violation' in s) violations.push(s.violation)
    else candidates.push(s)
  }
  if (violations.length) throw new InvalidRows(violations)

  const out: PushOutcome = { accepted: [], conflicts: [], rejected: [], clockSkew: false }

  // 阶段 B：行级规则（归属 + core 的校验器）。不过判的只有那一行被拒，其余继续（R27-7）。
  const plan: Array<{ table: SyncedTable; row: PushedRow }> = []
  for (const c of candidates) {
    // 时钟判定对被拒的行同样成立，而且只按服务器时刻评（H14：不拿客户端自报的值当结论）。
    // 非数值的 client_updated_at 会被 Number 变成 NaN，isClockBroken 那条 `>` 恒假 → 不误报。
    out.clockSkew ||= isClockBroken(Number(c.row.client_updated_at), serverNow)
    if (String(c.row.user_id ?? '') !== userId) {
      out.rejected.push({ table: c.table, id: clean(c.row.id, 80), error: '行归属与当前登录用户不一致，服务器不代写别人的数据' })
      continue
    }
    const v = VALIDATORS[c.table](c.row)
    if (!v.ok) {
      out.rejected.push({ table: c.table, id: clean(c.row.id, 80), error: v.errors.join('；') })
      continue
    }
    plan.push({ table: c.table, row: v.value })
  }

  const writable: Array<{ table: SyncedTable; row: PushedRow }> = []
  /**
   * `channel='push'` **与 `channel='email'`** 的那一行，`delivered_at` **客户端写不动**
   * （R-P3-5 / spec §7.3；email 那一档由 P2 R-P2-9 扩入同一份判断）。
   *
   * 为什么 email 要并进来：邮件的投递真值是服务器扫描器写的（`services/mail-reminder-scheduler.ts`），
   * 它靠 `delivered_at IS NULL` 判断"这条还没发"。客户端按 LWW 把离线那份 `NULL` 推上来，
   * 就会把已经发过的邮件复活成"没发过"，下一轮扫描器再发一封 —— 用户收到重复邮件，而台账上看不出。
   *
   * 口径只有一条：**提交值与库内值不同才拒**（`null` 与"没这一行"都算库内值 `NULL`）。
   * 为什么不是"出现该字段即拒"：这条闸门只在 push/email 那两支生效（下面第一句就 return false 了），
   * 而既有夹具送的绝大多数是 `channel='local'` 的行。实测（控制器 2026-10-05 复跑）：把口径改成
   * "出现即拒"**只红 1 条**（server 腿 1 failed / 367 passed），再把上面那句 channel 守卫一起摘掉才红到
   * 8 条 / 3 个文件。所以窄口径的真正依据不是"怕碰到几份夹具"，而是：守法客户端交的 `null` 与库内 `NULL`
   * 本来就一致，拒它没有任何语义依据；而想拿离线那份 `NULL` 把服务器已发的推送/邮件复活成"没发过"的写法，
   * 在"不同才拒"这一条下当场被拒。
   *
   * 拒绝的形状沿用 `rejected[]` 的既有契约 `{table, id, error}`（中文在 `error` 里，
   * **没有 `code` 字段**，也不发明 `IMMUTABLE_FIELD`）—— 见 `packages/core/src/sync/protocol.ts`。
   * `local` 通道不受这条约束：那是端上自己的闹钟事实，端上另有 `notified_keys` 去重。
   */
  function deliveredAtTampered(table: SyncedTable, row: PushedRow, cur: Record<string, unknown> | undefined): boolean {
    if (table !== 'reminders') return false
    // 表名已经确认过，这里的断言是**同一件事的第二次**：`VALIDATORS.reminders` 交回来的就是 `ReminderPatch`。
    const rem = row as ReminderPatch
    if (rem.channel !== 'push' && rem.channel !== 'email') return false
    const norm = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))
    const stored = norm(cur?.delivered_at)
    const submitted = norm(rem.delivered_at)
    if (submitted === null) return stored !== null
    // `NaN`（客户端交来一个读不懂的数）在这里不等于 `NaN`：两侧都归一化过，比的是值而不是"有没有出现"。
    return !Number.isFinite(submitted) || stored !== submitted
  }

  /**
   * 本批对活跃行的**净**变化，按 `表|id` 记账而不是按条目数。
   * `from` 来自 C-1 读到的真实服务器行，`to` 是这一格将要落库的状态；同一个 id 在一批里出现两次时
   * 后写的覆盖先写的（与 C-3 逐行写入的次序一致，落库的确实是最后一格），于是"删了又建"这种批
   * 既不会被数成两次新增，也不会被数成两次归还。
   */
  const moves = new Map<string, { table: QuotaTable; from: LiveState; to: LiveState }>()

  db.transaction(() => {
    // 阶段 C-1：逐行读服务器版本，先分出冲突与新增，再谈额度。
    for (const p of plan) {
      const cur = readRow(db, p.table, userId, p.row.id)
      if (cur !== undefined && decidePush({ serverRow: { effective_updated_at: Number(cur.effective_updated_at) }, incoming: p.row, server_now: serverNow }) === 'reject') {
        // 回带的是整条服务器行，含 `effective_updated_at`：客户端 `stripServerOnly()` 要在落库前
        // 把它剥掉，而它本身正是下一轮 LWW 的比较基准（缺了它，采纳服务器版本的设备下一轮还是输）。
        out.conflicts.push({ table: p.table, id: p.row.id, row: cur })
        continue
      }
      // 顺序要紧：LWW 已经判"这一行归服务器"的那些（上面那条 `continue`）压根不写库，
      // 也就无所谓客户端改了什么列；只有**本来会被写下**的行才轮到这条不可变性检查。
      if (deliveredAtTampered(p.table, p.row, cur)) {
        out.rejected.push({
          table: p.table, id: p.row.id,
          error: 'push/email 通道提醒的 delivered_at 由服务器的投递台账决定（push 看 push_outbox、email 看扫描器写的这一列），客户端不能改这一格',
        })
        continue
      }
      if (isQuotaTable(p.table)) {
        moves.set(`${p.table}|${p.row.id}`, { table: p.table, from: liveStateOf(cur), to: p.row.deleted_at === null ? 'live' : 'tomb' })
      }
      writable.push(p)
    }

    // 阶段 C-2：额度。判定式 `countLive + delta <= limit` 里的 `delta` 必须是**净**变化：
    // 只有"本批结束后是活行、而现在不是"才 +1，"现在是活行、本批结束后成墓碑"才 -1，
    // 其余（活行改活行、墓碑改墓碑、新建就是一条墓碑）都是 0。
    // 少了一半会怎样：漏掉墓碑那一支（Task 20 §6-2 点名的破口），满额账号能把活跃行数免费顶过上限；
    // 多算了那一支（原本按条目数 +1），满额账号推送"删一条 + 恢复一条"（净 0，完全合法）就吃 413，
    // 而"新建时顺手删掉"的那一行在满额账号上永远推不上去 —— 客户端 `blocked:'quota'` 那面墙
    // 停掉的是整个账号的推送，出路只剩去设置页清回收站，那就是 R27-6 要避免的生产事故。
    const net = new Map<QuotaTable, number>()
    for (const m of moves.values()) {
      const d = m.to === 'live' ? (m.from === 'live' ? 0 : 1) : (m.from === 'live' ? -1 : 0)
      if (d !== 0) net.set(m.table, (net.get(m.table) ?? 0) + d)
    }
    // `Math.max(0, …)`：归还多于占用时增量为负，而负数会把这一档直接判空（`services/quota.ts` 的第 3 条）。
    // 净负意味着"结束时的活跃行数比开始时更少"，开始时既然合法，结束时必然合法。
    for (const [kind, delta] of net) {
      const q = assertQuota(db, userId, kind, Math.max(0, delta))
      if (!q.ok) throw new QuotaExceeded(q.limit_kind, q.usage, q.limit)
    }

    // 阶段 C-3：写入。序号由服务器分配（per-user 单调，`items.ts` 的 `nextRev`），
    // 比较基准由 `effectiveUpdatedAt(row, serverNow)` 决定 —— 同一个 serverNow，两处不许各取一次时刻。
    // `lostCredits` 收的是"C-2 按净变化扣过、实际却没落地"的那几格归还（见下面 catch 里那条）。
    const lostCredits = new Set<QuotaTable>()
    for (const w of writable) {
      const rev = nextRev(db, userId)
      try {
        writeRow(db, w.table, userId, w.row, effectiveUpdatedAt(w.row, serverNow), rev)
        out.accepted.push({ table: w.table, id: w.row.id, rev })
      } catch (e) {
        // 单行被存储约束打回（同名标签 / CHECK / 外键 / NOT NULL）也只拒那一行（I-2 + R27-7）：
        // 两台设备离线各建一个同名标签时，其中一台必须还能把自己的那一条推上去。
        // 非约束类的异常继续上抛 —— 那是服务器故障，不是用户的输入问题。
        if (!(e instanceof RowWriteError)) throw e
        out.rejected.push({ table: w.table, id: w.row.id, error: e.message })
        // 新增那一格被挡回只是白占了一格额度（偏保守，无害）。反过来，"活行改墓碑"这一格
        // 在 C-2 里已经把额度扣掉了，行没写成就等于没还 —— 不补这一刀，同一批里别的新增行
        // 就能踩着这格没还的额度把活跃行数真的顶过上限。写完之后对这几档复核一次（净多还的那档
        // 只会重新数一遍行数，不多放一行）。
        const m = moves.get(`${w.table}|${w.row.id}`)
        if (m !== undefined && m.from === 'live' && m.to === 'tomb') lostCredits.add(m.table)
      }
    }
    for (const kind of lostCredits) {
      const q = assertQuota(db, userId, kind, 0)
      if (!q.ok) throw new QuotaExceeded(q.limit_kind, q.usage, q.limit)
    }
  })()

  return out
}

/**
 * `GET /api/sync/pull` 的执行体（Task 19 后半段）：把**本用户**在六张同步表里 `rev > since` 的行
 * 合并成一页，并给出客户端能直接当水位线用的 `next_rev` / `has_more`。
 *
 * 这里只做合并，读法在 `repos/items.ts` 的 `rowsSinceRev`（R27-12 / H20）：归属过滤、`rev > ?`、
 * 分页上限、只出白名单列这四件事都必须在数据面那层结构成立，而不是靠路由记得加 where。
 * 本文件仍然一行 SQL 都没有（`sync-push.test.ts` 的源码守卫盯着这一句）。
 *
 * 三条不能错的语义：
 * 1. **表集合 = `SYNCED_TABLES`，一张不漏**：直接遍历 core 的那份白名单，不在这里维护第二份清单。
 *    漏掉一张（哪怕只是把 `task_tags` 当成"不重要"）的后果是"那张表的编辑与删除永远同步不下来"，
 *    而响应体看起来完全正常 —— 所以 `sync-pull.test.ts` 用一条逐表用例把它钉在行为上。
 * 2. **`rev` 是本用户跨六张表的水位线**：`nextRev` 一个计数器发号，所以它在同一用户内**唯一且单调**，
 *    但**允许有空洞**（配额回滚、被存储约束打回的行都会消耗序号 —— 见 `items.ts` 的 `nextRev`）。
 *    于是切页只能假设"单调"，绝不假设"连续"：按 rev 升序取前 `limit` 条之后，任何被挤到页外的行
 *    其 rev 必然大于本页最大值，下一跳 `rev > next_rev` 一定还能读到它 —— 空洞只是让序号跳几格，
 *    不会让任何一行落在两个水位线之间被跳过（那条一千二百行的走页用例就是验这件事）。
 * 3. **`has_more` 为真时 `next_rev` 必须严格前进**：客户端的循环是
 *    「`next_rev > since` 才推进水位线，`has_more` 为真就再打一跳」（`engine.ts:347-352`）。
 *    两者同时不成立就是原地打转，直到撞上它的 `PAGE_GUARD` —— 用户看到的是"同步卡住"。
 *    这一条由 `limit` 至少为 1 与「空页时 `next_rev` 原样回 `since`」共同保证。
 *
 * 输出的每一行都带 `effective_updated_at`（`rowColumns` 给的就是白名单 + 这一列）：客户端
 * `stripServerOnly()` 在落库前把它剥掉，而它本身是下一轮 LWW 的比较基准 —— 漏了这一列，
 * 两台时钟不一致的设备会在"谁更新"上永久分叉。与本文件的 `conflicts[].row` 同一口径。
 */
export function pullRows(db: Db, userId: string, since: number, limit: number): PullResponse {
  // 页大小至少 1：0 会让下面出现「has_more=true 而本页零行」的组合，
  // 客户端的水位线推不动、`has_more` 又一直为真，只能在 PAGE_GUARD 上把这一轮撞死。
  const page = Math.max(1, Math.trunc(limit))
  const merged: SyncRow[] = []
  for (const table of SYNCED_TABLES) {
    // 每表多取那一格只为回答"这张表后面还有没有"，它不进页。
    for (const row of rowsSinceRev(db, table, userId, since, page + 1)) merged.push({ table, row })
  }
  merged.sort((a, b) => Number(a.row.rev) - Number(b.row.rev))
  const hasMore = merged.length > page
  const rows = hasMore ? merged.slice(0, page) : merged
  const last = rows[rows.length - 1]
  // 空页（没有增量）就原样把 since 送回去：绝不返回一个"更大但没下发任何东西"的水位线，
  // 那等于把没读完的行永久跳过。
  return { rows, next_rev: last === undefined ? since : Number(last.row.rev), has_more: hasMore }
}
