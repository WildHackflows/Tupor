import { clean } from '@tupor/core'
import type { Db } from './items.js'
import { SsoError, type SsoRole, type SsoUser } from '../services/sso-client.js'

/**
 * `users` 表：WildAccount 身份的本地投影（spec §5）。
 *
 * 这张表**不在** `items.ts` 的业务表白名单里（`SYNCED_TABLES` 只有五张同步表），所以 R25 那条
 * "数据面 SQL 只住 repos/items.ts"的结构守卫管不到它。既然没人守，这里就自己把表名列名钉死：
 * - 语句里插值的标识符只可能是下面那几个 `大写常量`（用例 `session.test.ts > users / sessions 仓库层的 SQL 形状` 把这条形状钉住）；
 * - 每一个值都走 `?` 占位符，绝不参与拼串；
 * - `getUser` 的列序 == 建表列序（用例拿 `PRAGMA table_info` 对照响应体键序，漂移当场红）。
 */

export interface UserRow {
  id: string
  username: string
  email: string | null
  role: SsoRole
  timezone: string
  created_at: number
  last_login_at: number | null
  push_opt_in: number
}

/** 与 `migrations.ts` 里 `CREATE TABLE users` 的列序逐字一致（用例双向对照）。 */
const USER_COLUMNS = ['id', 'username', 'email', 'role', 'timezone', 'created_at', 'last_login_at', 'push_opt_in'] as const
/** 客户端可写的长度上限：`clean()` 沿用 core 的同一套截断口径（spec §13「字段长度截断」）。 */
const MAX_USERNAME = 50
const MAX_EMAIL = 200

/**
 * 上游 `user.id` 的形态（R28-6，审查 H34）：**只验形态，绝不走 `clean()`**。
 * `clean` 会去掉尖括号再截断——`10<1>` 会被削成 `101`，与真实用户 `101` 归并成同一行，
 * `ON CONFLICT DO UPDATE` 顺手把 alice 的 role 覆盖成认证中心给的任何值。
 * 形态不合就直接拒绝登录：宁可用户重登一次，也不允许一个可被构造的 id 指到别人的行上。
 * 长度上限 64 保持原口径（MAX_ID 语义并入这一条正则的量词）。
 */
const USER_ID_SHAPE = /^[0-9a-zA-Z_-]{1,64}$/

const IDENT = /^[a-z_]+$/

/**
 * 白名单自检：把"只有小写字母与下划线能被拼进语句"这件事变成模块加载时就完成的检查，
 * 而不是指望调用方永远只传字面量。宁可启动即抛，也不让一个拼错的列名进到 SQL 里。
 */
function colsOf(cols: readonly string[]): string {
  for (const c of cols) {
    if (!IDENT.test(c)) throw new Error(`启动失败：users 仓库层的列名白名单里有非法标识符：${c}`)
  }
  return cols.join(', ')
}

const USER_SELECT = colsOf(USER_COLUMNS)
const USER_INSERT = colsOf(USER_COLUMNS)

/**
 * 登录时落/更新一行。`timezone` 与 `push_opt_in` 是用户自己的设置，**不在**冲突更新里 ——
 * 每次登录都把时区拍回 UTC 会让"今日"视图在第二次登录那天算错边界。
 * `id` 只过形态校验（USER_ID_SHAPE，不合就抛 SsoError 拒绝登录）；`username`/`email` 过 `clean()`：
 * 认证中心的返回值是可信身份的来源，但不是可以直接拼进语句的文本。
 */
export function upsertFromSso(db: Db, u: SsoUser, now: number = Date.now()): UserRow {
  if (!USER_ID_SHAPE.test(u.id)) throw new SsoError(502, '认证中心返回的用户标识不合法，已拒绝登录')
  const username = clean(u.username, MAX_USERNAME)
  const email = u.email === null ? null : clean(u.email, MAX_EMAIL)
  db.prepare(`INSERT INTO users (${USER_INSERT}) VALUES (?, ?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT(id) DO UPDATE SET username = excluded.username, email = excluded.email, role = excluded.role, last_login_at = excluded.last_login_at`)
    .run(u.id, username, email, u.role, 'UTC', now, now)
  return getUser(db, u.id)!
}

export function getUser(db: Db, id: string): UserRow | undefined {
  return db.prepare<[string], UserRow>(`SELECT ${USER_SELECT} FROM users WHERE id = ?`).get(id)
}

/** 设备时区变化时由 Task 18/24 的设置页调用（spec §5：日界按 users.timezone 算）。 */
export function setTimezone(db: Db, id: string, tz: string): void {
  db.prepare(`UPDATE users SET timezone = ? WHERE id = ?`).run(clean(tz, 64), id)
}

/**
 * 推送总开关（spec §7.2 / R-P3-5）。`users.push_opt_in` 在迁移 001 就有，但**至今没有任何 setter 路由**：
 * 登录时 `upsertFromSso` 的 `ON CONFLICT DO UPDATE` 名单里刻意没有它（否则每次登录都把用户的设置拍回 0），
 * 于是它一直是个只能被读、不能被写的列。本批让它第一次有写者，同时它是
 * `services/reminder-dispatcher.ts` 的**总开关**：关掉之后一条都不发（用例点名）。
 *
 * 入参是 `boolean` 而不是 `number`：把 0/1 的换算留在这一层，路由与 dispatcher 都不许各自再写一份
 * （`writeRow` 里那种 `typeof v === 'boolean'` 的转换是同步表的事，不是账号设置的事）。
 */
export function setPushOptIn(db: Db, id: string, on: boolean): void {
  db.prepare(`UPDATE users SET push_opt_in = ? WHERE id = ?`).run(on ? 1 : 0, id)
}
