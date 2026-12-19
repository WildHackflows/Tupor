import type { Database } from 'better-sqlite3'
import { ALLOWED_COLUMNS, SYNCED_TABLES, type SyncedTable } from '@tupor/core'

export type Db = Database

/**
 * 服务器写侧的失败分类（审查 I-2）。Task 19 的 push 处理按这个 `code` 决定线上状态码，
 * 中文 `message` 只给人看 —— 与 `sync/protocol.ts` 的 `PushErrorCode`、`storage/errors.ts` 的
 * `AdapterErrorCode` 同一条纪律：**控制流永远不按中文文案分支**（H5）。
 * 此前只有"归属不符"那一条分支是中文的，其余约束违背（标签重名 `uq_tags_user_name`、`channel` 的
 * CHECK、外键、NOT NULL）都让驱动的英文 `SqliteError` 直接逃出本层，Task 19 只能一律 500
 * "写入失败，请稍后重试"，并且整批原子回滚 —— 两台设备离线各建一个同名标签之后，其中一台会永久零进展。
 */
export type WriteRejectCode = 'ownership' | 'unique' | 'check' | 'not_null' | 'foreign_key' | 'constraint'

export class RowWriteError extends Error {
  constructor(readonly code: WriteRejectCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RowWriteError'
  }
}

/** 驱动原错误留在 `cause` 上：查"到底是哪一条约束"要看的是它，不是那句中文。 */
const CONSTRAINT_TEXT: Record<Exclude<WriteRejectCode, 'ownership'>, string> = {
  unique: '写入被拒：这张表里已经有一条相同的数据（唯一约束）',
  check: '写入被拒：某个字段的取值不在服务器允许的范围内',
  not_null: '写入被拒：缺少必填的值',
  foreign_key: '写入被拒：这行引用了一个不存在的记录',
  constraint: '写入被拒：这行不符合服务器的存储约束',
}

/**
 * 只翻译约束类错误，其余（磁盘、语法、版本）原样抛出 —— 把真故障伪装成"你的数据有问题"
 * 会让人去改数据而不是去查服务器。
 */
function classifyConstraint(e: unknown): unknown {
  const code = (e as { code?: unknown } | null)?.code
  if (typeof code !== 'string' || !code.startsWith('SQLITE_CONSTRAINT')) return e
  const kind: Exclude<WriteRejectCode, 'ownership'> =
    code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ? 'unique'
      : code === 'SQLITE_CONSTRAINT_CHECK' ? 'check'
        : code === 'SQLITE_CONSTRAINT_NOTNULL' ? 'not_null'
          : code === 'SQLITE_CONSTRAINT_FOREIGNKEY' ? 'foreign_key'
            : 'constraint'
  return new RowWriteError(kind, CONSTRAINT_TEXT[kind], { cause: e })
}

const IDENT = /^[a-z_]+$/
// 与 core 的存储适配器同一套写法：白名单成员判断走 Set，不做 `as readonly string[]` 那类强转。
const SYNCED_SET: ReadonlySet<string> = new Set<string>(SYNCED_TABLES)

/**
 * 表名白名单：先过"只剩小写字母与下划线"的正则，再必须在 `SYNCED_TABLES` 里。
 * 语句里唯一被插值的标识符来源就是这里，所以调用方（哪怕是将来新加的 handler）拼不出
 * `users; DROP TABLE tasks--` 这种名字 —— 在碰到 SQL 之前就抛 `未知表 …`。
 */
function safeTable(t: string): string {
  if (!IDENT.test(t) || !SYNCED_SET.has(t)) throw new Error(`未知表 ${t}`)
  return t
}

/**
 * 一张表里"可以被写进/读出"的列：客户端可写白名单（core 的 `ALLOWED_COLUMNS`，冻结契约）
 * 再加上服务器独占的 `effective_updated_at`。
 * 语句里所有插值的列名都只可能来自这里，绝不可能来自调用方或客户端负载 —— 这是本文件唯一
 * 允许把字符串拼进 SQL 的地方（表名同理，只能来自 `safeTable` 的白名单）。
 * 先验表名再取列：未知表走 `safeTable` 的中文错，而不是 `undefined` 展开出来的 TypeError。
 */
export function rowColumns(table: SyncedTable): string[] {
  safeTable(table)
  return [...ALLOWED_COLUMNS[table], 'effective_updated_at']
}

/**
 * 每一条读取都强制 user_id —— 归属过滤在这里，不在各 handler 的自觉里。
 * `userId` 是必填位置参数，没有"不带归属"的重载或变体：漏传在 `tsc` 阶段就是错，
 * 越权读别人的行在本层结构性不可能（他人的行、他人的墓碑一律 undefined）。
 * 墓碑照实返回（pull 需要它），所以"读不到"只能是因为归属不对，而不是 `deleted_at`。
 */
export function readRow(db: Db, table: SyncedTable, userId: string, id: string): Record<string, unknown> | undefined {
  const t = safeTable(table)
  // 行类型写在 prepare 的显式类型参数上（get/all 自己没有类型参数），全文件零强转。
  return db.prepare<[string, string], Record<string, unknown>>(`SELECT ${rowColumns(table).join(',')} FROM ${t} WHERE id = ? AND user_id = ?`)
    .get(id, userId)
}

/** 同上：整表列举也只能列出本用户。返回行只含白名单列。 */
export function listRows(db: Db, table: SyncedTable, userId: string): Record<string, unknown>[] {
  const t = safeTable(table)
  return db.prepare<[string], Record<string, unknown>>(`SELECT ${rowColumns(table).join(',')} FROM ${t} WHERE user_id = ?`)
    .all(userId)
}

/**
 * `GET /api/sync/pull` 的分页读法（R27-12 / H20）：本用户在这张表里 `rev > since` 的行，
 * 按 `rev` 升序、最多 `limit` 条。四个条件缺任何一个都是线上事故，所以它们全在这一句里：
 * - `user_id = ?` —— 归属过滤在这层，不在调用方的自觉里（与 `readRow` / `listRows` 同一条纪律）；
 * - `rev > ?` —— 增量。少了它每次 pull 都成了全量重放，客户端的水位线形同虚设；
 * - `ORDER BY rev LIMIT ?` —— 分页上限，而且 `limit` 走占位符：它是请求方可控的值，
 *   拼进 SQL 就等于把注入面交回给客户端。调用方给的是「一页 + 1」，多出来的那一格是 `has_more`；
 * - 列名只可能来自 `rowColumns`（core 白名单 + 服务器独占的 `effective_updated_at`）。
 *
 * 这里刻意**不写** `SELECT *`：本文件顶部的结构守卫只认 120 字符窗口里出现的字面表名，
 * `SELECT * FROM ${table}` 那种插值它根本拦不住（R27-12 明说了别指望它），而 `SELECT *` 会把
 * 白名单之外的形态变化一并漏给客户端。所以「只出白名单列」靠的是这句写法，加上
 * `sync-pull.test.ts` 里那条逐表比较列序的用例 —— 两层，不是一层。
 *
 * 也刻意**不过滤 `deleted_at`**：墓碑必须能被拉走（spec §6 第 2 步「返回 rev > since 的行，含墓碑」），
 * 否则「另一端删掉的东西永远同步不下来」，而界面上一切看起来正常。
 */
export function rowsSinceRev(db: Db, table: SyncedTable, userId: string, since: number, limit: number): Record<string, unknown>[] {
  const t = safeTable(table)
  return db.prepare<[string, number, number], Record<string, unknown>>(
    `SELECT ${rowColumns(table).join(',')} FROM ${t} WHERE user_id = ? AND rev > ? ORDER BY rev LIMIT ?`,
  ).all(userId, since, limit)
}

/**
 * 回收站的列表读法：本用户在这张表里的**全部墓碑**，五张表各一次、不受 `rev` 水位线约束。
 *
 * 两条刻意，都来自 R30-7：
 * 1. **不复用 `rowsSinceRev`**。那张读法是为 pull 设计的，`rev > since` 与 `ORDER BY rev LIMIT ?`
 *    是它的语义本体。拿它当回收站列表用有两个各自致命的受害者：`since=0` 对**每一行**都成立，
 *    于是活行也被列成"已删除"；页数又被 `MAX_PAGE` 卡在一千条，于是用户看到的是"回收站里只有这些"，
 *    而真相是列表被分页截断。两条分别由 `trash.test.ts` 的"只出墓碑"与"1001 枚一次给全"钉住。
 * 2. **过滤写在服务器侧的语句里**，不是把整张表捞回 JS 再筛 —— 两万条活跃任务的用户点开回收站，
 *    后一种写法要先把两万行读进内存；而且"筛"这件事一旦交给调用方，就没人保证每个调用方都筛了
 *    （与 `readRow` / `listRows` 那条"归属过滤在这层，不在各 handler 的自觉里"同一套理由）。
 *
 * 列集合仍是 `rowColumns` 的白名单：与 `listRows` 逐字相同，`ownership.test.ts` 的列序用例与
 * `trash.test.ts` 的"列集合不许漂移"两层盯着，不许偷偷变成 `SELECT *`。
 */
export function listTrash(db: Db, table: SyncedTable, userId: string): Record<string, unknown>[] {
  const t = safeTable(table)
  return db.prepare<[string], Record<string, unknown>>(
    `SELECT ${rowColumns(table).join(',')} FROM ${t} WHERE user_id = ? AND deleted_at IS NOT NULL`,
  ).all(userId)
}

/**
 * upsert 一行，只写白名单列（`rowColumns`），并且：
 * - `user_id` 取入参 `userId`，不取 `row.user_id` —— 客户端在负载里塞别人的 id 偷渡不过去；
 * - `rev` 与 `effective_updated_at` 取入参 —— 序号与时钟基准归服务器，客户端给的同名值一律被覆盖；
 * - 白名单之外的键（`is_admin` 之类）连被读一次的机会都没有，映射表按 `rowColumns` 走。
 * `task_tags` 的冲突目标是复合主键 `(task_id, tag_id)`（Task 14 的建表语句），其余表是 `id`。
 * 值全部走 `?` 占位符；插值的只有表名与白名单列名。
 *
 * 归属过滤在写侧同样不可少：五张表的 `id` 是**全局**主键（Task 14 建表如此，客户端 UUID v7 才是这么定的），
 * 所以"另一个用户拿同一个 id push"会撞上冲突目标。`ON CONFLICT ... DO UPDATE ... WHERE excluded.user_id = <表>.user_id`
 * 让这条语句在归属不同时**什么都不做**（changes=0），于是"顶掉别人的行 / 把别人的行改成自己的"在 SQL 层就被挡死；
 * 我们再把 no-op 大声抛出来（静默 no-op 会让 push 谎报成功，客户端以为写进去了）。
 * 撞上这条分支意味着上游已经泄露过别人的 id（UUID v7 撞不上第二次），属异常而非流量。
 */
export function writeRow(
  db: Db, table: SyncedTable, userId: string,
  row: Record<string, unknown>, effective: number, rev: number,
): void {
  const t = safeTable(table)
  const cols = rowColumns(table)
  const values = cols.map((c) => {
    if (c === 'user_id') return userId
    if (c === 'rev') return rev
    if (c === 'effective_updated_at') return effective
    const v = row[c]
    if (v === undefined || v === null) return null
    return typeof v === 'boolean' ? (v ? 1 : 0) : v
  })
  const pk = table === 'task_tags' ? '(task_id, tag_id)' : '(id)'
  const updates = cols.filter((c) => c !== 'id' && c !== 'task_id' && c !== 'tag_id').map((c) => `${c}=excluded.${c}`).join(',')
  try {
    const res = db.prepare(`INSERT INTO ${t} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})
      ON CONFLICT${pk} DO UPDATE SET ${updates} WHERE excluded.user_id = ${t}.user_id`).run(...values)
    if (res.changes === 0) {
      throw new RowWriteError('ownership', `写入被拒：${table} 里该主键的行属于其他用户，服务器不会改写别人的数据`)
    }
  } catch (e) {
    // RowWriteError 自己没有 SQLITE_* 的 code，走到 classifyConstraint 会原样回来，不会被二次加工。
    throw classifyConstraint(e)
  }
}

/**
 * push 侧的 `rev` 分配（spec §6：序号由服务器发，per-user 单调递增）。
 *
 * 为什么住在这一层而不是路由里：`user_seq` 与五张同步表同属业务数据面，本文件是仓库层唯一
 * 允许把标识符拼进 SQL 的地方（`safeTable` + `rowColumns` 那两道白名单）。这里连插值都没有：
 * 两句全是字面常量，值一律走 `?` 占位符。
 * 先 `INSERT OR IGNORE` 建行（账号的第一次 push 时那一行还不存在），再递增并 `RETURNING` 取回，
 * 两句必须在同一个函数里完成 —— 调用方（`repos/sync.ts` 的 `applyPush`）是在**写事务内**逐行调它，
 * 所以同一账号并发两批也拿不到同一个 `rev`，而跨账号各数各的（`PRIMARY KEY (user_id)`）。
 *
 * 序号被消耗不等于那一行写成功：`applyPush` 里 `writeRow` 之后才记账 `accepted`，
 * 单行被存储约束打回时 `rev` 会留下空洞。空洞无害 —— 客户端的水位线只要求"单调"，
 * 不要求连续；反过来为了不留洞而复用序号，就会让 `rev > since` 的增量读漏行。
 */
const ENSURE_SEQ = `INSERT OR IGNORE INTO user_seq (user_id, next_rev) VALUES (?, 0)`
const BUMP_SEQ = `UPDATE user_seq SET next_rev = next_rev + 1 WHERE user_id = ? RETURNING next_rev`

export function nextRev(db: Db, userId: string): number {
  db.prepare<[string]>(ENSURE_SEQ).run(userId)
  return db.prepare<[string], { next_rev: number }>(BUMP_SEQ).get(userId)!.next_rev
}

/**
 * 活跃行配额计数（spec §5 的 20000/1000/500 走 `connection.ts` 的 `QUOTA`，这里只出数）。
 * 墓碑不计入、已完成计入 —— 回收站里的东西仍然占额度。
 * 数字写死在这三行常量里，不接受调用方拼串，所以 `user_id = ?` 同样绕不过去。
 */
const COUNT_LIVE: Record<'tasks' | 'lists' | 'tags', string> = {
  tasks: `SELECT COUNT(*) c FROM tasks WHERE user_id = ? AND deleted_at IS NULL`,
  lists: `SELECT COUNT(*) c FROM lists WHERE user_id = ? AND deleted_at IS NULL`,
  tags: `SELECT COUNT(*) c FROM tags WHERE user_id = ? AND deleted_at IS NULL`,
}

export function countLive(db: Db, table: 'tasks' | 'lists' | 'tags', userId: string): number {
  return db.prepare<[string], { c: number }>(COUNT_LIVE[table]).get(userId)!.c
}

/** "清空回收站"：物理删除本用户在五张同步表里的全部墓碑，返回删除条数。 */
export function purgeTrash(db: Db, userId: string): number {
  let n = 0
  for (const t of SYNCED_TABLES) n += db.prepare(`DELETE FROM ${t} WHERE user_id = ? AND deleted_at IS NOT NULL`).run(userId).changes
  return n
}

/**
 * 彻底删除回收站里的**那一条**。三个条件缺一个都会把这个入口变成别的东西：
 * - `user_id = ?` —— 归属（与其余每一条读法同一条纪律，不给"按主键删任意一行"的变体）；
 * - `id = ?` —— 主键；`task_tags` 的 `id` 是代理键 `${task_id}|${tag_id}`（建表上带 UNIQUE），
 *   与 `writeRow` 的冲突目标同一口径，所以五张表都能按同一句处理；
 * - `deleted_at IS NOT NULL` —— **只有回收站里的行**。少了这半句，这里就成了
 *   "按主键物理删除任意一行"的 REST DELETE，绕开 spec §6「唯一写路径 = push」：活行必须先被
 *   写成墓碑（走 push、占一个新 `rev`）再被彻底删除，否则别的设备永远收不到"这一行没了"这件事，
 *   而库里已经没有了 —— 下一次它把那枚本地墓碑恢复回来，就是复活。
 *
 * 返回真实删除条数（0 = 这一行不存在 / 不属于本用户 / 不在回收站里），调用方据此出 404，不许丢弃。
 */
export function purgeRow(db: Db, table: SyncedTable, userId: string, id: string): number {
  const t = safeTable(table)
  return db.prepare(`DELETE FROM ${t} WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL`).run(id, userId).changes
}

/**
 * 账号注销（spec §13 最后一条：「账号注销 = 物理删除含墓碑的全部数据」）。
 * 与 `purgeTrash` 的区别必须存在而不是复用：那条只清墓碑，这条连活行一起带走。
 * 表名同样只可能来自 `SYNCED_TABLES`（core 的白名单常量），值一律 `?` 占位符。
 *
 * 返回删掉的行数总和。调用方（`routes/me.ts`）拿它做不确定的事没有意义，但仓库层不说谎：
 * 注销之后这张库里属于该用户的数据行必须为零，这条由 `ownership.test.ts` 与 `me.test.ts` 分别钉住。
 */
export function purgeAllForUser(db: Db, userId: string): number {
  let n = 0
  for (const t of SYNCED_TABLES) n += db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(userId).changes
  return n
}

/**
 * 到期该推的提醒（P3 批2 / spec §7.3 第 1 步，`services/reminder-dispatcher.ts` 的出队读法）。
 *
 * 为什么这一条住在 `items.ts` 而不是 `repos/push.ts`：它读的是**业务表**（`reminders` 联 `tasks`），
 * 而 `ownership.test.ts` 那条结构守卫写明"业务表的数据面 SQL 只住 repos/items.ts，
 * 要新读法就给仓库层加方法"。守卫不许被改弱，所以方法加在这里 —— 这一层的归属与墓碑纪律
 * 本来也确实是这一层的事。
 *
 * 七个条件全在这一句里，dispatcher 里一行 SQL 都不写（与 `trash-janitor.ts` 同一条分层纪律）：
 * - `r.channel = 'push'` —— `local` 是端上闹钟的事，`email` 这一期没有投递方；
 * - `r.deleted_at IS NULL` —— 回收站里的提醒不许还发得出去（用户已经把它删了）；
 * - `t.deleted_at IS NULL AND t.done_at IS NULL` —— **联未完成的任务**：任务做完或删掉之后它的
 *   提醒就该安静（受害者：墓碑任务每天定时给人发"买牛奶"）；
 * - `u.push_opt_in = 1` —— 推送总开关在这里生效，不在界面里（关掉之后一条都不发，用例点名）；
 * - `remind_at <= now` 与 `remind_at >= minRemindAt` —— 到点才发，**迟到超过窗口的不发**；
 * - 最后那一对 `NOT EXISTS / EXISTS` —— 台账没记录的新提醒要发；台账有记录但
 *   `sent_at IS NULL AND attempts < 上限` 的是"上次没发成、这次补投"。
 *   少了后半截，一次邻居抖动就把那条提醒永久吞掉；少了前半截的否定条件，发过的会重发。
 *
 * `minRemindAt` 与 `maxAttempts` 由调用方给（窗口与重试上限是投递策略，不是数据面的事实），
 * 但归属联表、墓碑、开关这几件事**不许**交给调用方去补 —— 一旦在 JS 里筛，
 * 就没有任何保证下一个调用方也筛了（与本文件其余每条 `WHERE user_id = ?` 同一条理由）。
 * 值一律走命名占位符，语句里没有一处插值。
 *
 * **跨用户读法的口径与 `purgeExpiredTrash` 同一档**：这一条不带 `user_id`，因为它问的确实是
 * "全库谁的提醒到点了"。所以它**只许被进程内的定时器调用**（今天唯一的调用点是
 * `services/reminder-dispatcher.ts`），绝不许接到任何请求方可控的入口上 —— 那等于把
 * "读别人的任务标题"变成一个 API。它的存在由 `ownership.test.ts` 的导出面名单显式评审过一次。
 */
/** `push_outbox.channel` 的合法取值：三条台账通道各占一档，去重键互不吞行。 */
export type ReminderOutboxChannel = 'push' | 'ntfy' | 'unifiedpush'

/**
 * 提醒"任务仍然活着且未完成"的判据。这一串条件是推送三通道与邮件扫描器**共享**的唯一来源：
 * 抄第二份的代价就是 A4 那一格 —— 某条通道漏掉 `t.done_at IS NULL`，用户看到的是
 * "同一个开关在不同通道上行为不同"。
 */
const LIVE_TASK_PREDICATE = 'r.deleted_at IS NULL AND t.deleted_at IS NULL AND t.done_at IS NULL'

export interface DuePushReminder {
  reminder_id: string
  user_id: string
  task_id: string
  remind_at: number
  title: string
}

/**
 * 三条出队投递（Web Push / ntfy / UnifiedPush）共用的到期读法（P3 批2 / spec §7.3）。
 *
 * 这三条查询过去是三份几乎逐字相同的 SQL（只有 `push_outbox.channel` 不同），是"同一条规则抄三遍、
 * 迟早漂移"的典型形状（A4 就是它最轻的一次漂移）。合并成这一个函数后，"哪条提醒该被投递"的判据只有一份实现：
 * 提醒本体 `channel='push'`、用户推送开关、提醒/任务的墓碑与完成判据、出队窗口、台账去重全部在这里；
 * `channel` 参数只决定去重台账走哪一档，三条投递器各传自己的值，逻辑不再各写一遍。
 *
 * 它是**跨用户**读法：问的是"全库谁的提醒到点了"，只许被进程内的定时任务调用（三条投递器的调用点），
 * 绝不许接到任何请求方可控的入口上（与 `purgeExpiredTrash` 同一档先例，理由同 `repos/push.ts` 顶部）。
 */
export function findDueOutboxReminders(
  db: Db, input: { channel: ReminderOutboxChannel; now: number; minRemindAt: number; maxAttempts: number },
): DuePushReminder[] {
  return db.prepare<{ now: number; minRemindAt: number; maxAttempts: number; channel: ReminderOutboxChannel }, DuePushReminder>(
    `SELECT r.id AS reminder_id, r.user_id AS user_id, r.task_id AS task_id, r.remind_at AS remind_at, t.title AS title
     FROM reminders r
     JOIN tasks t ON t.id = r.task_id AND t.user_id = r.user_id
     JOIN users u ON u.id = r.user_id
     WHERE r.channel = 'push'
       AND ${LIVE_TASK_PREDICATE}
       AND u.push_opt_in = 1
       AND r.remind_at <= @now
       AND r.remind_at >= @minRemindAt
       AND (NOT EXISTS (SELECT 1 FROM push_outbox o
                        WHERE o.user_id = r.user_id AND o.task_id = r.task_id AND o.remind_at = r.remind_at AND o.channel = @channel)
           OR EXISTS (SELECT 1 FROM push_outbox o
                      WHERE o.user_id = r.user_id AND o.task_id = r.task_id AND o.remind_at = r.remind_at AND o.channel = @channel
                        AND o.sent_at IS NULL AND o.attempts < @maxAttempts))
      ORDER BY r.remind_at, r.id`,
  ).all({ now: input.now, minRemindAt: input.minRemindAt, maxAttempts: input.maxAttempts, channel: input.channel })
}

/**
 * 邮件提醒扫描器的到期候选（P2 Task 15 / R-P2-9）。
 *
 * 与 `findDueOutboxReminders` 同一档跨用户读法：它问的是"全库谁的邮件提醒到点了"，
 * **只许被进程内定时器调用**（`services/mail-reminder-scheduler.ts`），绝不接任何请求方入口。
 * 判据：`channel='email'` + `delivered_at IS NULL` + 提醒/任务都不是墓碑 + **任务未完成** + 用户有邮箱。
 * 没有下限窗口 —— 停机一夜之后要把积压补上，补发量由调度器的"单用户单轮上限 M"收住。
 *
 * `t.done_at IS NULL` 是 2026-12-16 补上的一格（此前**漏了**，而 push / ntfy / UnifiedPush
 * 三条扫描器都有它）。漏掉的现场很具体：勾掉一条任务，到点仍然收到一封邮件提醒，并写 `delivered_at`。
 * 三个投递器读的是同一句"到期了没有"，任何一条少一个条件，用户看到的就是"同一个开关在不同通道上行为不同"。
 */
export interface DueEmailReminder {
  reminder_id: string
  user_id: string
  task_id: string
  remind_at: number
  title: string
  email: string
  timezone: string
}

export function findDueEmailReminders(db: Db, now: number): DueEmailReminder[] {
  return db.prepare<{ now: number }, DueEmailReminder>(
    `SELECT r.id       AS reminder_id,
            r.user_id  AS user_id,
            r.task_id  AS task_id,
            r.remind_at AS remind_at,
            t.title    AS title,
            u.email    AS email,
            u.timezone AS timezone
     FROM reminders r
     JOIN tasks t ON t.id = r.task_id AND t.user_id = r.user_id
     JOIN users u ON u.id = r.user_id
     WHERE r.channel = 'email'
       AND r.delivered_at IS NULL
        AND ${LIVE_TASK_PREDICATE}
       AND r.remind_at <= @now
       AND u.email IS NOT NULL AND u.email <> ''
     ORDER BY r.user_id, r.remind_at, r.id`,
  ).all({ now })
}

/**
 * 邮件投递台账的唯一写入口：`delivered_at` 只在**发送成功之后**由服务器写。
 * `delivered_at IS NULL` 再判一次是单线程里的第二次保险（未来若把一轮拆成并发，也不会写两遍）。
 * 返回 true = 这一封确实是本次记上的；false = 台账已经被别人写过（计为延后而不是成功）。
 */
export function markEmailReminderDelivered(db: Db, id: string, userId: string, at: number): boolean {
  return db.prepare<{ id: string; user_id: string; at: number }>(
    `UPDATE reminders
     SET delivered_at = @at
     WHERE id = @id AND user_id = @user_id AND delivered_at IS NULL`,
  ).run({ id, user_id: userId, at }).changes === 1
}

/**
 * janitor：超过保留期的墓碑**跨用户**物理清除（保留期取 `connection.ts` 的 `TRASH_RETENTION_MS`）。
 *
 * 这里是本文件唯一一条不带 `user_id` 的删除，所以它只许被进程内的定时任务调用，绝不许接到任何
 * 请求方可控的入口上。而且 `beforeTs` 必须是一个"真的减得动"的时刻：驱动绑 `Infinity` 不抛，
 * 而 `deleted_at < Infinity` 对每一条墓碑都成立 —— 传进去一个坏时钟就是清空全库（H21）。
 * 这一格守卫故意只做在调用方（`services/trash-janitor.ts` 的 `runOnce`）里、不在这里重复一遍：
 * 两处都守，就等于摘掉其中一处永远测不出来。
 */
export function purgeExpiredTrash(db: Db, beforeTs: number): number {
  let n = 0
  for (const t of SYNCED_TABLES) n += db.prepare(`DELETE FROM ${t} WHERE deleted_at IS NOT NULL AND deleted_at < ?`).run(beforeTs).changes
  return n
}
