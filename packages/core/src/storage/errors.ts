/**
 * 两个适配器（`storage/sqlite.ts` / `storage/idb.ts`）**共用**的用户可见文案与错误类型。
 *
 * 为什么单独成文件：这些字符串上一轮在两个适配器里各写一份、逐字节相同，注释写着"改一处必须改两处"，
 * 而没有任何东西在守这句话 —— 共享契约只按关键词匹配（`/seq/`、`/句柄/`、`/死锁/`），把其中一端改成
 * 别的说法它测不出来。收成一份之后漂移在结构上就不可能发生。
 *
 * 本文件必须平台无关（web 打包也会把它带进去）：不 import Node 内置、不 import 任何存储驱动。
 * 文案就是界面文案（Global Constraints：校验错误消息会被前端原样渲染），一律中文、一律说清"怎么办"。
 */

/**
 * 机器可读的错误码（交接项 T6-m1）。Task 11 的同步引擎按这个字段区分
 * "锁超时 = 瞬时状况，退避后重试"与"真故障 = 停下上报"，不许再去匹配中文文案。
 * 新增码时要同步更新 `RETRYABLE_CODES` 与 `storage/adapter.ts` 的 R1 ③。
 *
 * `LOCK_TIMEOUT` 覆盖三处（不是只给看门狗用的）：① 实例队列里排不到（死锁看门狗）；
 * ② 构造期的初始化写入撞不到存储；③ **运行期**的写路径（`BEGIN IMMEDIATE` / `tx()` 开事务）撞不到存储。
 * ②③ 两处都把驱动层原错误留在 `cause` 上，排查时看得见真实原因。
 * 反面同样重要：`SQLITE_BUSY_SNAPSHOT`（读快照已被别的写者改掉）那一类**不**是这个码，也不标可重试 ——
 * 原地重发只会拿到同一个错误，按码退避就成了死循环。
 */
export type AdapterErrorCode = 'LOCK_TIMEOUT'

/** 哪些码属于"同一操作退避后重发就可能成功"的瞬时故障（Task 11 的 BACKOFF_MS 走这一支）。 */
const RETRYABLE_CODES: ReadonlySet<AdapterErrorCode> = new Set<AdapterErrorCode>(['LOCK_TIMEOUT'])

/**
 * 带错误码的适配器错误。`code` 是给机器读的，`message` 是给人的中文说明；
 * `retryable` 由 `code` 推导，调用方既可以 `err.code === 'LOCK_TIMEOUT'` 也可以看 `err.retryable`。
 * `options` 原样交给 `Error`：驱动层那句原错误放在 `{ cause: e }` 里，包装不许把底层原因弄丢
 * （契约用例既断 `code`/`retryable`，也断 `cause`）。
 */
export class AdapterError extends Error {
  readonly code: AdapterErrorCode
  readonly retryable: boolean

  constructor(code: AdapterErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AdapterError'
    this.code = code
    this.retryable = RETRYABLE_CODES.has(code)
  }
}

/** 共享文案表：只放**两端逐字相同**的那些；后端专属的措辞（如 SQLite 的"数据库版本高于…"）留在各自文件里。 */
export const ADAPTER_MESSAGES = {
  /** 队列里排到的活儿轮到执行时适配器已经关了（R7）。 */
  closed: '适配器已关闭',

  /** 未知表：表名不在 `SYNCED_TABLES` 也不在 `LOCAL_ONLY_TABLES`。 */
  unknownTable: (table: string): string => `未知表：${table}`,

  /** 列名不是合法标识符（想拼进 SQL / 拼进索引名的那一类）。 */
  illegalColumn: (col: string): string => `非法列名：${col}`,

  /** R5：缺必填列的行写进去既读不回来、又会被当成待推送，所以入口就拒。 */
  missingRequired: (table: string, col: string): string =>
    `表 ${table} 缺少必填列 ${col}：这样的行写进去既读不回来、又会被当成待推送`,

  /** 未登记的列：SQLite 侧没有这一列，IndexedDB 侧会悄悄落库并跟着一起被 push 上去。 */
  unknownColumn: (table: string, col: string): string => `表 ${table} 没有列 ${col}`,

  /** R8：索引能力表（schema.ts 的 IDB_STORES）里没有这个索引。静默返回 [] 会被上层读成"没有东西"。 */
  unsupportedIndex: (table: string, index: string): string => `表 ${table} 不支持按 ${index} 查询`,

  /** R2：`meta` 里 `key='seq'` 那一行是序号分配器本身，普通入口既改不得也删不得。 */
  reservedSeq: 'meta 的 seq 行是 _seq 计数器的存放处（R2），不开放给 put/delete：' +
    '改写它会让序号退回已用过的值、changesSince 从此漏行，删掉它之后每次写入都取不到序号；要存别的东西请换一个 key',

  /** R1 ⑤：`Tx` 句柄绕开实例队列，所以过期继续使用必须失效。 */
  staleTxHandle: '事务句柄已失效：它属于的那次 tx() 已经结束（提交、回滚或随 close 结束）。' +
    '句柄绕开实例队列，继续用它会把读写悄悄落到此刻别的调用方正开着的事务里；' +
    '要改数据请重新调用 tx() 并用那次回调传进来的句柄',

  /** 计数器行被写坏成非整数时宁可停，也不许发出一个来历不明的序号。 */
  counterNotInteger: 'meta 里的 _seq 计数器不是整数，拒绝继续分配序号',

  /** 本地表（meta / sync_log）不参与脏标记：给它们清脏是调用方的误解。 */
  localTableNotDirty: '本地表不参与脏标记',

  /**
   * 交接项 T6-m4：构造期的初始化步骤发生在队列与看门狗**建立之前**（那时还没有队列可排），
   * 同一个文件上的第二个实例撞上别的连接持写锁时，驱动只会给一句英文 `SQLITE_BUSY`。
   * 这里把它换成同一口径的中文可重试错误（`code = 'LOCK_TIMEOUT'`），让 Task 11 不必解析英文。
   * 措辞是"初始化步骤"而不是"初始化写入"：构造期除了建表与两行 meta，还有一次
   * `PRAGMA user_version` 的**读**，它同样在这一层里（轮 3 第 2 条把它纳进来）。
   */
  bootstrapBusy: (step: string): string =>
    `打开适配器时的初始化步骤（${step}）没拿到存储的写锁：同一个存储上还有别的实例正占着写事务。` +
    '这不是数据坏了，等一会儿重新打开同一个文件即可（调用方请退避后重试，不要停掉同步）',

  /**
   * 运行期的写路径（`inWriteTx` 的 `BEGIN IMMEDIATE`、`tx()` 开事务）撞上别的实例持着写事务时，
   * 客户端只有几百毫秒的 busy_timeout，等不到就是同一件事：驱动给一句英文，调用方要的是
   * 一个能按码退避的中文错误。与 `bootstrapBusy` 分两条是因为发生时机不同（那边是"重开文件"，
   * 这边是"重发这一笔写"），但 `code` 与 `retryable` 完全一样。
   */
  runtimeBusy: (op: string): string =>
    `入口 ${op} 没拿到存储的写锁：同一个存储上还有别的实例正占着写事务，客户端的 busy_timeout 只有几百毫秒，等不到就快速失败。` +
    '这不是数据坏了，也不会丢已经提交的数据：这一笔写原样退避后重试即可（不要停掉同步）',
} as const
