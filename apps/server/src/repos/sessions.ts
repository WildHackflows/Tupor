import crypto from 'node:crypto'
import { uuidv7 } from '@tupor/core'
import type { Db } from './items.js'
import { getUser, type UserRow } from './users.js'
import type { ServerConfig } from '../config.js'

/**
 * `sessions` 表：Tupor 自有会话（spec §4「WildAccount 那枚 access token 只有 1 小时、且没有
 * refresh token，所以后端必须自建长效会话」）。
 *
 * 与 `users.ts` 同一条纪律：这张表不在 `items.ts` 的业务表白名单里，所以表名列名自己钉死成
 * 大写常量、值一律 `?` 占位符（用例 `session.test.ts > users / sessions 仓库层的 SQL 形状`）。
 *
 * 三行状态机（每个 refresh token 一行）：
 *   活着        revoked_at IS NULL AND rotated_to IS NULL AND expires_at > now
 *   被轮转走的  revoked_at = 轮转时刻 AND rotated_to = 下一代那一行   ← 只有这一类有宽限期
 *   被登出的    revoked_at = 登出时刻 AND rotated_to IS NULL          ← 直接拒，兑不回来
 * 到期与吊销的行由本文件最后的 `purgeDeadSessions` 收走（Task 20 / H25）：宽限期之内的吊销行
 * 是"救回输家标签页"的依据，收不得；之外它只是孤儿行，不能让它们永不删除地堆在这张表上。
 *
 * 链（003，R28-2）：一次登录 = 一条链，`chain_id` 在签发时等于自己的 id，轮转出的孩子与
 * 宽限期救回的兄弟行都继承父亲的 `chain_id`。登出与可疑复用都**按链**吊销整族，
 * 因为按行吊销留破口（实测：登出走空后链上赢家行仍活，旧 RT 还能兑换）。
 */

export type Platform = 'web' | 'windows' | 'android'

/**
 * 并发滚动轮转的重叠宽限期（R26-10）。
 *
 * 真实形态是两个标签页共用同一枚 cookie：两边各自遇到 401、各自敲一次 refresh
 * （`api/client.ts:94-105` 与 `sync/engine.ts:276-282` 都是每批只续一次），带的是同一枚旧
 * refresh token。赢家轮转成功之后，输家如果直接命中"已撤销"分支拿到 401，就会把
 * `needsRelogin` 点亮 —— **整个端被登出**。宽限期让输家也拿到一条可用会话，代价是一行孤儿
 * 会话（多一条记录，等 janitor 清），这个代价比把用户踢下线小得多。
 *
 * 30 秒的依据：同一次 401 风暴里两个请求的间隔是网络往返级别（毫秒到秒级），而"票据被带出
 * 浏览器之后再拿回来兑换"至少是分钟级 —— 中间隔着的那段就是攻击者复用的窗口。
 */
const REFRESH_REUSE_GRACE_MS = 30_000

const DAY_MS = 24 * 3600_000
/** 明文只存在于响应里这一次；库里只留 sha256（拿到库 dump 也换不来会话）。 */
const hash = (t: string): string => crypto.createHash('sha256').update(t).digest('hex')
const randomToken = (): string => crypto.randomBytes(32).toString('hex')

const SESSION_COLUMNS = ['id', 'user_id', 'token_hash', 'platform', 'app_version', 'created_at', 'expires_at', 'last_used_at', 'rotated_to', 'chain_id', 'grace_claimed'] as const

const IDENT = /^[a-z_]+$/

function colsOf(cols: readonly string[]): string {
  for (const c of cols) {
    if (!IDENT.test(c)) throw new Error(`启动失败：sessions 仓库层的列名白名单里有非法标识符：${c}`)
  }
  return cols.join(', ')
}

const SESSION_INSERT = colsOf(SESSION_COLUMNS)
/** 轮转/兑换路径要读的列：`revoked_at` 单独列出来是因为它是那一条语句的守卫条件。 */
const SESSION_LOOKUP = `id, user_id, platform, expires_at, revoked_at, rotated_to, chain_id`

interface Lookup { id: string; user_id: string; platform: Platform; expires_at: number; revoked_at: number | null; rotated_to: string | null; chain_id: string | null }

const lookupByHash = (db: Db, tokenHash: string): Lookup | undefined =>
  db.prepare<[string], Lookup>(`SELECT ${SESSION_LOOKUP} FROM sessions WHERE token_hash = ?`).get(tokenHash)

const lookupById = (db: Db, id: string): Lookup | undefined =>
  db.prepare<[string], Lookup>(`SELECT ${SESSION_LOOKUP} FROM sessions WHERE id = ?`).get(id)

/**
 * 插入一行活会话。列序 = SESSION_COLUMNS：`revoked_at` 不在列清单里（缺省 NULL = 未吊销），
 * `rotated_to` 与 `grace_claimed` 写成字面量 NULL / 0——新行既没被轮转、也没被宽限期兑过，
 * 只有 `chain_id` 是每行各不相同的值，走占位符。
 */
const insertRow = (db: Db, id: string, userId: string, tokenHash: string, platform: Platform, appVersion: string | null, expiresAt: number, now: number, chainId: string): void => {
  db.prepare(`INSERT INTO sessions (${SESSION_INSERT}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0)`).run(id, userId, tokenHash, platform, appVersion, now, expiresAt, now, chainId)
}

/** 这一行所属的链。003 已把存量行回填成 `chain_id = id`，`?? row.id` 只是类型层的防御性写法。 */
const chainOf = (row: Lookup): string => row.chain_id ?? row.id

/** 这一行的会话是否还作数：未吊销 **且未到期**（R26-11：到期不能只在 refresh 时挡一道）。 */
export function sessionAlive(db: Db, sid: string, now: number = Date.now()): boolean {
  const r = lookupById(db, sid)
  return !!r && r.revoked_at === null && r.expires_at > now
}

/**
 * 签发一条新会话：`appVersion` 只在这里落，轮转出的孩子沿用父亲的 platform（不带版本号）。
 * `chainId` 缺省时这一行就是**一条新链的链根**（一次登录 = 一条链，R28-2）；
 * 轮转/宽限兄弟行必须显式传父亲的 `chain_id`，否则登出按链收时会漏掉它（用例在 session.test.ts 钉住继承关系）。
 */
export function issueSession(
  db: Db, userId: string, platform: Platform, appVersion: string | null, cfg: ServerConfig, now: number = Date.now(), chainId?: string,
): { id: string; refreshToken: string } {
  const id = uuidv7()
  const refreshToken = randomToken()
  insertRow(db, id, userId, hash(refreshToken), platform, appVersion, now + cfg.refreshTtlDays * DAY_MS, now, chainId ?? id)
  return { id, refreshToken }
}

/**
 * 滚动轮转：兑换一枚 refresh token，换回一条新会话。
 * 返回 `null` = 这次兑换被拒（401）。`user` 是**当前**库里的用户行（角色可能在两次登录之间被改），
 * `id` 是**新**会话的 id —— 拿旧 id 去签 access token 会立刻被 `sessionAlive` 判死。
 */
export function rotateSession(
  db: Db, refreshTokenPlain: string, cfg: ServerConfig, now: number = Date.now(),
): { id: string; refreshToken: string; user: UserRow } | null {
  if (refreshTokenPlain.length === 0) return null
  const row = lookupByHash(db, hash(refreshTokenPlain))
  if (!row) return null

  if (row.revoked_at === null) {
    // 正常轮转：到期就作废，否则"领走这一行 + 种下下一代"。
    if (row.expires_at <= now) return null
    const user = getUser(db, row.user_id)
    if (!user) return null
    const taken = claimAndMint(db, row, cfg, refreshTokenPlain, now)
    if (taken) return { ...taken, user }
    // claim 失败 = 在我们读它与改它之间，另一个实例（多副本部署时的另一个进程）已经把这行领走了。
    // 这正好就是下面那条"被轮转走的行"的形态，所以直接按同一枚 token 再兑一次。
    // R28-7：这条回退分支**保留**——删掉它会把一次正常跨进程并发变成 401 踢用户下线。
    return redeemRotated(db, lookupByHash(db, hash(refreshTokenPlain)), refreshTokenPlain, cfg, now)
  }
  return redeemRotated(db, row, refreshTokenPlain, cfg, now)
}

/**
 * 领走这一行并种下下一代：**一条**条件 UPDATE 负责互斥（`AND revoked_at IS NULL`），
 * `changes` 负责把"没领到"这件事说出来；两条语句在一个事务里，所以不会出现"领到了但没有下一代"。
 * 孩子继承父亲的 `chain_id`（R28-2）——登出按链收时必须连这一行一起收掉。
 */
function claimAndMint(db: Db, row: Lookup, cfg: ServerConfig, plain: string, now: number): { id: string; refreshToken: string } | null {
  const id = uuidv7()
  const refreshToken = randomToken()
  const tokenHash = hash(plain)
  return db.transaction((): { id: string; refreshToken: string } | null => {
    const claimed = db.prepare(`UPDATE sessions SET revoked_at = ?, last_used_at = ?, rotated_to = ? WHERE token_hash = ? AND revoked_at IS NULL`)
      .run(now, now, id, tokenHash)
    if (claimed.changes !== 1) return null
    insertRow(db, id, row.user_id, hash(refreshToken), row.platform, null, now + cfg.refreshTtlDays * DAY_MS, now, chainOf(row))
    return { id, refreshToken }
  })()
}

/**
 * 拿到的是一枚**已经被轮转走**的 token：宽限期内算并发轮转（再给一条可用会话），
 * 宽限期外只能解释为可疑复用（票据外泄）—— 按链吊销这条链。
 *
 * 为什么按链而不是按用户（R28-3，替代 R26-10 的"整族吊销"）：30 秒宽限 < 客户端退避表的
 * 5/10/30/60/300s，实测"web 的 refresh 响应丢失 → 60 秒后同一枚旧 RT 重试"在按用户的处置下
 * 会让 web **和桌面端**同时 401 —— 一次网络抖动把用户从所有端登出。P1 分不清受害者与攻击者，
 * 就不能牵连无关设备：攻击者拿到的那条链一并关掉已经足够，跨端牵连是比"被迫重新登录"严重得多的损失。
 *
 * 为什么宽限期兑换是一次性的（R28-1）：每命中就 `issueSession` 新建一行时，实测同一枚旧 RT
 * 在窗口内连兑三次全 200 —— 一枚离开浏览器的 RT 可以 mint 出任意多条活会话。现在用一条原子
 * `UPDATE ... SET grace_claimed = 1 WHERE token_hash = ? AND grace_claimed = 0` 抢占，
 * `changes !== 1` 直接 401：一枚被轮转走的 RT 最多救回**一个**输家（真实形态就是两个标签页）。
 * claim 失败只是"这一枚已经救过人了"，不是攻击信号——**不**触发链吊销，已救回的会话照常活着。
 *
 * 为什么不"返回同一组凭据"（R26-10 的原文）：库里只有 refresh token 的 sha256，
 * 明文只存在于下发那一次，物理上不可能把它再吐一遍；要能吐就只能存明文，
 * 而"只存 sha256"是这一层的立项理由（`session.test.ts > refresh token 只以 sha256 落库`）。
 * 所以宽限期兑出来的是一条**兄弟**会话：两条都活着，正是这条裁决要的结论（谁也不被踢下线），
 * 代价是最多多一行孤儿会话（一枚 RT 只兑一条），由 Task 20 的 janitor 收（H25）。
 */
function redeemRotated(db: Db, row: Lookup | undefined, plain: string, cfg: ServerConfig, now: number): { id: string; refreshToken: string; user: UserRow } | null {
  if (!row || row.rotated_to === null) return null
  const rotatedAt = row.revoked_at
  if (rotatedAt === null) return null
  const user = getUser(db, row.user_id)
  if (!user) return null
  if (now - rotatedAt >= REFRESH_REUSE_GRACE_MS) {
    // 可疑复用：一枚已被换走的 refresh token 在半个分钟后又被送回来，说明它离开了受害者的浏览器。
    // 处置按链吊销：这一条链（含输家被救回的那条兄弟会话）一并关掉，无关设备上的别的链不动。
    revokeChain(db, chainOf(row), now)
    return null
  }
  const target = lookupById(db, row.rotated_to)
  if (!target || target.revoked_at !== null || target.expires_at <= now) {
    // 目标那一行已经没了（被登出、被吊销、或已到期）：这不是并发，不能凭一枚旧 token 复活会话。
    return null
  }
  // 原子抢占宽限期名额：多进程同时放进来时也只有一个赢家拿得到兄弟会话。
  const claim = db.prepare(`UPDATE sessions SET grace_claimed = 1 WHERE token_hash = ? AND grace_claimed = 0`)
    .run(hash(plain))
  if (claim.changes !== 1) return null
  return { ...issueSession(db, row.user_id, row.platform, null, cfg, now, chainOf(row)), user }
}

/**
 * 按链吊销：把同一条链上所有还活着的行一次关掉，返回**真的收掉了多少行**。
 * 这就是 R28-2 的那条语句，`AND revoked_at IS NULL` 让它对已吊销行幂等（登出重复敲不重复计数）。
 * 没有索引支撑的按链扫是有意的：`sessions` 的行数由 janitor 收口（H25），P1 量级下不构成瓶颈。
 */
export function revokeChain(db: Db, chainId: string, now: number = Date.now()): number {
  if (chainId.length === 0) return 0
  return db.prepare(`UPDATE sessions SET revoked_at = ? WHERE chain_id = ? AND revoked_at IS NULL`)
    .run(now, chainId).changes
}

/**
 * 登出主路径：按明文 refresh token 找到它所在的链，**整条链**一起吊销（R28-2）。
 *
 * 旧写法（R26-8 的按行吊销）的实测破口：登出时手上那枚 RT 往往已被轮转走 → 按行吊销落空，
 * 而链上的赢家行与宽限期兄弟行还活着，"登出后再拿旧 RT 兑换"仍然 200。
 * 返回 `true` = 这条链上至少有一行是这次收掉的（调用方仍不许丢弃这个布尔）。
 */
export function revokeChainByToken(db: Db, refreshTokenPlain: string, now: number = Date.now()): boolean {
  if (refreshTokenPlain.length === 0) return false
  const row = lookupByHash(db, hash(refreshTokenPlain))
  if (!row) return false
  return revokeChain(db, chainOf(row), now) > 0
}

/**
 * 登出回退路径：手上的 refresh token 找不到行（输家标签页的 cookie 没跟上、或 RT 是垃圾）时，
 * 按 AT 的 `sid` 找到**当前真正在用**的那一行，同样吊销整条链（R28-2）。
 */
export function revokeChainBySessionId(db: Db, sid: string, now: number = Date.now()): boolean {
  if (sid.length === 0) return false
  const row = lookupById(db, sid)
  if (!row) return false
  return revokeChain(db, chainOf(row), now) > 0
}

/**
 * 把该用户当前所有活着的会话一次关掉（跨端、跨链）。
 * R28-3 之后可疑复用**不再**调用它——按链吊销已经够，跨端牵连会把一次网络抖动变成全端登出。
 * 唯一的运行时消费者是 Task 18 的账号注销（`routes/me.ts`）：注销才该是跨端的全局动作。
 * 这条"必须被注销路径消费、且排在物理删除之前"由 `me.test.ts > 注销的两步顺序` 钉住，
 * 它不是死出口（H30 在这一点上就此关闭）。
 */
export function revokeAllForUser(db: Db, userId: string, now: number = Date.now()): number {
  return db.prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`).run(now, userId).changes
}

/**
 * 注销的物理删除：把该用户的会话行**全部删掉**（跨端、跨链、含已吊销的历史行）。
 *
 * 为什么不指望 `DELETE FROM users` 的 `ON DELETE CASCADE`：那条路依赖 `foreign_keys` pragma
 * 一直开着（`connection.ts` 里开着的），而"给一个已经不存在的用户留着一行可用凭据"这种
 * 失败模式不该由一个连接参数的默认值来兜。显式删，删多少算多少。
 * 顺序上它排在 `revokeAllForUser` **之后**：先让凭据失效，再谈把行收走（`me.test.ts` 有形状守卫）。
 */
export function deleteAllForUser(db: Db, userId: string): number {
  return db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId).changes
}

/**
 * janitor（H25）：收走**已经不可能再被使用**的会话行。两类，一条语句：
 *
 * - `expires_at <= ?` —— 已到期。`sessionAlive` 与 `rotateSession` 都以 `expires_at > now` 为"还活着"，
 *   到期的行既换不出新会话也过不了 `requireAuth`，留着只占行数（`idx_sessions_user` 之外没有按
 *   到期过滤的查询，行数直接决定链吊销那一次全表扫的代价）。
 * - `revoked_at IS NOT NULL AND revoked_at < ?` —— 已吊销，而且**已经过了 R26-10 的那 30 秒宽限期**。
 *   右半边那个下界必须存在，不是保守：被轮转走的父行在宽限期内还是"救回输家标签页"的唯一依据
 *   （`redeemRotated` 要按 `token_hash` 找得到它才给得出兄弟会话）。立刻收走的现场表现是
 *   两个标签页共用同一枚 cookie 时输家直接吃 401 → `needsRelogin` → 整个端被登出，
 *   正是那条裁决要避免的失败（`trash.test.ts` 有专门一条钉这件事）。
 *   宽限期之外它只留着一个用途：可疑复用时按链吊销。这笔交换是 H25 明确要求做的
 *   ——"永不删除的孤儿行"换"30 秒之外的检测窗口"，代价记在 task-20 报告里。
 *
 * 时刻由调用方（`services/trash-janitor.ts`）给一次，本层不再自己取 `Date.now()`（H13 同一条纪律），
 * 也**不重复**调用方那道坏时钟守卫：两处都守，摘掉其中一处就永远测不出来。
 * 这张表不在 `items.ts` 的业务表白名单里，所以语句照本文件既有写法：表名列名写死、值走 `?` 占位符。
 * 返回真实条数，调用方不许丢弃。
 */
export function purgeDeadSessions(db: Db, now: number): number {
  return db.prepare<[number, number]>(
    `DELETE FROM sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at < ?)`,
  ).run(now, now - REFRESH_REUSE_GRACE_MS).changes
}
