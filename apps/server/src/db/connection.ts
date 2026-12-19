import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { MIGRATIONS } from './migrations.js'

export { MIGRATIONS }

/** 每用户活跃行上限（spec §5）：push 与 /api/me 的用量都读这一处，两端不许各写一份数字。 */
export const QUOTA = { tasks: 20000, lists: 1000, tags: 500 } as const

/** 回收站保留期：墓碑超过 30 天由 Task 20 的 janitor 物理清除。 */
export const TRASH_RETENTION_MS = 30 * 24 * 3600_000

/**
 * 投递台账（`push_outbox`）保留期：**已发出**的记录留 30 天，之后由 janitor 收走。
 *
 * 为什么需要这一格（2026-12-17）：台账是"这条提醒发过没有"的唯一防线，但它此前**只增不删** ——
 * 全仓没有一句 `DELETE FROM push_outbox`（除了注销账号那一条）。于是一个天天用提醒的账号
 * 一年下来会攒下几万行，而 `findDueOutboxReminders` 的 `NOT EXISTS` 子查询每 60 秒
 * 就要在这张表上按 `(user_id, task_id, remind_at, channel)` 扫一遍 —— 唯一索引挡住了全表扫，
 * 但表本身仍然只涨不落，备份、`VACUUM`、迁移都在为历史行付代价。
 *
 * **只删 `sent_at IS NOT NULL` 的行**，理由有两条：
 * ① 没发出去的行（`sent_at IS NULL`）是"还欠着"的账，删了就会重发一条用户已经收到的提醒；
 *    它们由 `attempts >= MAX_DELIVERY_ATTEMPTS` 收口（`findPendingOutbox` 不再取），
 *    而不是由这里删。
 * ② 30 天之后那条提醒无论如何都已经不再出队（`findDueOutboxReminders` 的到期条件早就过去了），
 *    所以删掉它不会改变任何投递行为 —— 保留它只为了"运维能查最近一个月发过什么"。
 *
 * 与 `TRASH_RETENTION_MS` 用同一个数字是巧合而不是依赖：两者是两条独立的保留期裁决，
 * 各改各的（真要一起改，那也是两次有意的决定，不是一次重构）。
 */
export const PUSH_OUTBOX_RETENTION_MS = 30 * 24 * 3600_000

/**
 * 按 `user_version` 逐条应用迁移：每条一个事务，成功才把版本号 +1，失败回滚并大声抛出。
 * 已应用过的条目不再重复执行，所以 openDb 可以对着老库文件反复调用（幂等）。
 */
export function migrate(db: Database.Database): number {
  const from = db.pragma('user_version', { simple: true }) as number
  for (let i = from; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN')
    try {
      db.exec(MIGRATIONS[i]!)
      db.pragma(`user_version = ${String(i + 1)}`)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  return db.pragma('user_version', { simple: true }) as number
}

/** 失败句里把原始原因原样留着：运维要分辨到底是 EACCES、ENOTDIR 还是 EEXIST，排查从这一句开始。 */
function causeOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * H17 第一段：建目录 + 打开文件 + 配 pragma。这一段出错 = **存储不可用**（换目录、修权限、重挂卷之后可以
 * 原地重试启动）。半途建起来的句柄必须还回去：Windows 上不 `close`，sqlite 文件会锁到进程结束，
 * 连临时目录都删不掉 —— 迁移段的失败路径同理。
 */
function openStorage(file: string): Database.Database {
  let db: Database.Database | undefined
  try {
    if (file !== ':memory:') {
      // 数据目录只放本进程的 sqlite：0o700，属主之外一律不可达（Windows 无 POSIX 权限，此参数无副作用）。
      // sqlite 文件本身的 0600 与"NFS/CSI 共享卷不得放 WAL 库"由 Task 33 的 Docker 轮一并处理。
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    }
    db = new Database(file)
    db.pragma('journal_mode = WAL')
    // 归属隔离靠外键 ON DELETE CASCADE 兜底：删用户必须带走其全部业务行（注销的物理删除路径）。
    db.pragma('foreign_keys = ON')
    db.pragma('busy_timeout = 5000')
    return db
  } catch (e) {
    db?.close()
    throw new Error(`启动失败：无法打开数据库 ${file}（${causeOf(e)}）`, { cause: e })
  }
}

/**
 * 打开（必要时创建）服务器数据库并完成迁移。
 * 迁移写成 TS 常量而不是 .sql 文件：`tsc -b` 不拷贝非 TS 资源，Docker 就得额外一条 COPY；
 * 而且只有写成 TS，表结构才能被 schema.test 直接拿 `ALLOWED_COLUMNS` 对齐校验。
 *
 * 失败一律包成中文，并且**两段各一句、不许并成一句**（H17）：
 * - `启动失败：无法打开数据库 …` —— 存储不可用，是可以在同一版本上重试的（`openStorage`）。
 * - `启动失败：数据库迁移未完成 …` —— 文件已经打开、pragma 也已生效，只有迁移写错；
 *   重试启动只会撞回同一条 SQL，要修迁移或回滚部署。并成一句会把运维支到磁盘那边去，
 *   而裸 `EACCES`/`ENOTDIR`/`EEXIST` 是更早漏出来的东西 —— 文案全中文含错误态覆盖启动期。
 * 原始错误都留在 `cause` 上，调用栈与 errno 一样不丢。
 */
export function openDb(file: string): Database.Database {
  const db = openStorage(file)
  try {
    migrate(db)
    return db
  } catch (e) {
    db.close()
    throw new Error(
      `启动失败：数据库迁移未完成（库文件 ${file} 已成功打开，存储本身可用；原因：${causeOf(e)}）。` +
        '这不是可重试的启动错误：重启只会撞回同一条 SQL，请修迁移或回滚到上一个可用版本',
      { cause: e },
    )
  }
}
