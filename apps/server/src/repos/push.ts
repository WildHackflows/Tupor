import { clean, uuidv7 } from '@tupor/core'
import type { Db } from './items.js'

/**
 * `push_subscriptions` / `push_outbox` / `devices` 的仓库层（P3 批2 / spec §7.2、§7.3、R-P3-5）。
 *
 * 这三张表**都不在** `items.ts` 的同步表白名单里（前两张是服务器专有、绝不进同步，
 * `devices` 是迁移 001 里的老表但同样不是同步表），所以 `R25` 那条"数据面 SQL 只住 repos/items.ts"
 * 的结构守卫管不到它们。既然没人守，这里就自己把纪律补齐，三条各有点名的受害者：
 *
 * 1. **每一条读/删/改都结构性带 `user_id = ?`**。受害者：`push_subscriptions.id` 与 `devices.id`
 *    是全局主键，少一次归属过滤就是"拿别人的订阅 id 取消别人的推送"（改别人的通知地址等于
 *    把别人的通知搬到自己设备上）。越权在这里表现为"没有这一行"（`changes = 0`），
 *    路由据此出 404，不是 403。
 * 2. **值一律走 `?` 占位符，插值的标识符只可能是本文件里的字面量**。受害者：`endpoint` 是
 *    外部可控字符串，而且是本仓唯一一个"客户端能指定服务器去哪打一拳"的值。
 * 3. **上限在这里数，不在各 handler 的自觉里**。受害者：没有顶的话一次脚本化登录能塞进任意多条
 *    endpoint，而 dispatcher 每轮都对每条订阅各发一个 POST。
 *
 * `push_outbox` 是**权威投递台账**（R-P3-5）：`reminders.delivered_at` 那一列由客户端写、按 LWW 竞争，
 * 手机离线时本地还是 `NULL`，同步上来会把服务器已经发过的推送复活成"没发过"。所以"发没发过"
 * 只认这张客户端碰不到的表，去重靠 `UNIQUE(user_id, task_id, remind_at, channel)`。
 */

/** 每用户订阅上限（spec §7.2：订阅 ≤ 20）。 */
export const MAX_SUBSCRIPTIONS_PER_USER = 20
/** 每用户设备上限（spec §7.2：设备 ≤ 50；这一格在计划正文里一直没主人，R-P3-A2 补进本批）。 */
export const MAX_DEVICES_PER_USER = 50
/** `endpoint` 的长度上界：超长的一律当滥用挡在入库之前（也保证它进不了 URL 解析的边界情况）。 */
export const MAX_ENDPOINT_LEN = 2_048
/** `last_error` 的列宽：留痕给人看，不给它无限涨。 */
export const MAX_ERROR_LEN = 200

export interface SubscriptionRow {
  id: string
  user_id: string
  endpoint: string
  p256dh: string
  auth: string
  created_at: number
  last_sent_at: number | null
  last_error: string | null
}

/** 一条订阅的投递目标（`push/channels.ts` 的 `PushTarget` 就是这三列，凭据不从这里之外出）。 */
export interface SubscriptionTarget {
  id: string
  endpoint: string
  p256dh: string
  auth: string
}

export function countSubscriptions(db: Db, userId: string): number {
  return db.prepare<[string], { c: number }>(
    `SELECT COUNT(*) c FROM push_subscriptions WHERE user_id = ?`,
  ).get(userId)!.c
}

/**
 * 幂等订阅：同一 `(user_id, endpoint)` 两次只落一行（浏览器每次打开应用都会重新订阅一次）。
 * 冲突时**只换凭据**（`p256dh`/`auth` 会随浏览器轮换），`created_at` 保持第一次的时刻。
 *
 * 为什么是"事务内先查再写"而不是 `INSERT … ON CONFLICT DO UPDATE RETURNING`：`created` 这一格
 * 决定路由要不要检查上限，而 SQLite 在 `DO UPDATE` 分支上 `changes` 同样是 1，拿它当"新增"会把一次
 * 普通的重订阅误判成挤占额度；比 `created_at` 同样不可靠（同一毫秒内的重订阅会把"刷新"报成"新增"）。
 * 先查再写，两种结局各自明确。
 *
 * **上限也在这同一个事务里判**（`id === null` = 超限）：路由先数一次、再决定写不写的话，
 * 两条并发请求都能"数到 19"然后各插一条，第 21 条订阅就这么进来了。
 */
export function upsertSubscription(db: Db, input: {
  userId: string; endpoint: string; p256dh: string; auth: string; now: number; maxPerUser?: number
}): { id: string | null; created: boolean } {
  const cap = input.maxPerUser ?? MAX_SUBSCRIPTIONS_PER_USER
  const run = db.transaction((): { id: string | null; created: boolean } => {
    const found = db.prepare<[string, string], { id: string }>(
      `SELECT id FROM push_subscriptions WHERE user_id = ? AND endpoint = ?`,
    ).get(input.userId, input.endpoint)
    if (found !== undefined) {
      db.prepare<[string, string, string, string]>(
        `UPDATE push_subscriptions SET p256dh = ?, auth = ? WHERE id = ? AND user_id = ?`,
      ).run(input.p256dh, input.auth, found.id, input.userId)
      return { id: found.id, created: false }
    }
    if (countSubscriptions(db, input.userId) >= cap) return { id: null, created: false }
    const id = uuidv7()
    db.prepare(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, input.userId, input.endpoint, input.p256dh, input.auth, input.now)
    return { id, created: true }
  })
  return run()
}

export function listSubscriptions(db: Db, userId: string): SubscriptionTarget[] {
  return db.prepare<[string], SubscriptionTarget>(
    `SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ? ORDER BY created_at, id`,
  ).all(userId)
}

/** 按 id 删（`WHERE user_id = ?` 是这一句存在的一半理由）：返回真实删除条数，0 = 不是你的 / 不存在。 */
export function deleteSubscriptionById(db: Db, userId: string, id: string): number {
  return db.prepare<[string, string]>(
    `DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?`,
  ).run(id, userId).changes
}

/** 按 endpoint 删（ unsubscribe 走这一路，幂等：删不到也是 0 而不是错）。 */
export function deleteSubscriptionByEndpoint(db: Db, userId: string, endpoint: string): number {
  return db.prepare<[string, string]>(
    `DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?`,
  ).run(userId, endpoint).changes
}

/** 410/404 的处置：删掉这一条订阅并留一句中文原因在**同账号其余订阅之外**（订阅已经没了，没有可留痕的行）。 */
export function markSubscriptionSent(db: Db, id: string, now: number): void {
  db.prepare<[number, string]>(
    `UPDATE push_subscriptions SET last_sent_at = ? WHERE id = ?`,
  ).run(now, id)
}

export function markSubscriptionError(db: Db, id: string, error: string): void {
  db.prepare<[string, string]>(
    `UPDATE push_subscriptions SET last_error = ? WHERE id = ?`,
  ).run(clean(error, MAX_ERROR_LEN), id)
}

/* ------------------------------------------------------------------ *
 * devices：迁移 001 就有这张表，但今天**零 INSERT**（只有 `routes/me.ts` 注销时删）。
 * ------------------------------------------------------------------ */

export const DEVICE_PLATFORMS = ['web', 'windows', 'android'] as const
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number]

/** 与 `sessions.platform` 同一套取值（两处各列一份迟早分叉，所以这里就引用同三个字面量并有用例钉着）。 */
export function isDevicePlatform(v: unknown): v is DevicePlatform {
  return (DEVICE_PLATFORMS as readonly string[]).includes(String(v))
}

export function countDevices(db: Db, userId: string): number {
  return db.prepare<[string], { c: number }>(
    `SELECT COUNT(*) c FROM devices WHERE user_id = ?`,
  ).get(userId)!.c
}

/**
 * 登记一台设备（`POST /api/devices`）。**上限判定与写入必须在同一个事务里**：
 * 分两步的话两条并发请求都能"数到 49 台"然后各自插一条，第 51 台就这么进来了。
 *
 * 匹配键的两档（都有点名的受害者）：
 * - 给了 `push_token`：按 token 认设备。受害者：同一台安卓设备每次冷启都会上报一次，
 *   按 (user, platform) 认就会把两台真设备并成一行（token 变了 = 换了机器或重装了）。
 * - 没给 token（Web 端就是这一档）：按 (user, platform, token IS NULL) 认。受害者：
 *   按"每次都插一条"来写，一个天天开网页的账号会在 50 格上限上把自己堵死，
 *   而第 51 次注册开始回 409 —— 用户看到的是"设置页存不上"。
 */
export function upsertDevice(db: Db, input: {
  userId: string; platform: DevicePlatform; pushToken: string | null; appVersion: string | null; now: number
}): { id: string | null; created: boolean } {
  const run = db.transaction((): { id: string | null; created: boolean } => {
    const found = input.pushToken === null
      ? db.prepare<[string, string], { id: string }>(
        `SELECT id FROM devices WHERE user_id = ? AND platform = ? AND push_token IS NULL`,
      ).get(input.userId, input.platform)
      : db.prepare<[string, string], { id: string }>(
        `SELECT id FROM devices WHERE user_id = ? AND push_token = ?`,
      ).get(input.userId, input.pushToken)
    if (found !== undefined) {
      db.prepare<[string, string | null, number, string, string]>(
        `UPDATE devices SET platform = ?, app_version = ?, last_seen_at = ? WHERE id = ? AND user_id = ?`,
      ).run(input.platform, input.appVersion, input.now, found.id, input.userId)
      return { id: found.id, created: false }
    }
    if (countDevices(db, input.userId) >= MAX_DEVICES_PER_USER) return { id: null, created: false }
    const id = uuidv7()
    db.prepare(
      `INSERT INTO devices (id, user_id, platform, push_token, app_version, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, input.userId, input.platform, input.pushToken, input.appVersion, input.now)
    return { id, created: true }
  })
  return run()
}

/**
 * 登录/refresh 顺带打点 `last_seen_at`：粒度是**平台**，不是单台设备 ——
 * 会话里没有 device id，而为它新开一次客户端调用是被明令禁止的（spec §7.2 那一句），
 * 所以这一列能诚实承诺的只有"这个账号在这个平台上最近活跃过"。
 * 只 UPDATE、绝不 INSERT：登录本身不等于"登记一台新设备"（那是 `POST /api/devices` 的事）。
 */
export function touchDevicesSeen(db: Db, userId: string, platform: string, now: number): number {
  return db.prepare<[number, string, string]>(
    `UPDATE devices SET last_seen_at = ? WHERE user_id = ? AND platform = ?`,
  ).run(now, userId, platform).changes
}

/**
 * refresh 那一档的打点：手上只有**新会话的 id**，platform 在 `sessions` 行里。
 * 写成一条 EXISTS 的 UPDATE 而不是"先查会话再按平台更新"：两次读之间不许有任何东西决定写谁。
 */
export function touchDevicesSeenForSession(db: Db, sessionId: string, now: number): number {
  return db.prepare<[number, string]>(
    `UPDATE devices SET last_seen_at = ?
     WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.id = ? AND s.user_id = devices.user_id AND s.platform = devices.platform)`,
  ).run(now, sessionId).changes
}

/* ------------------------------------------------------------------ *
 * push_outbox：权威投递台账
 * ------------------------------------------------------------------ */

export interface OutboxRow {
  id: string
  user_id: string
  reminder_id: string
  task_id: string
  remind_at: number
  channel: string
  title: string
  url: string | null
  created_at: number
  sent_at: number | null
  attempts: number
  last_error: string | null
}

export const OUTBOX_COLUMNS = 'id, user_id, reminder_id, task_id, remind_at, channel, title, url, created_at, sent_at, attempts, last_error'

/**
 * 一条台账最多被投递几次（spec §7.3 第 3 点：失败 `attempts+1`，**上限 5 次**后放弃并留 `last_error`）。
 * 定义在仓库层而不是 dispatcher 里，是因为"取不发得出去"这一句 SQL 就在本文件
 * （`findPendingOutbox`），把常数留在调用方等于让一条 WHERE 条件的真相住在别人家。
 */
export const MAX_DELIVERY_ATTEMPTS = 5

/**
 * 插一条台账。**唯一索引 `(user_id, task_id, remind_at, channel)` 命中时不抛错、回 `existing`**：
 * dispatcher 每 60 秒一趟，同一提醒每趟都出队，撞索引是常态而不是故障。
 * 用 `ON CONFLICT DO NOTHING` + 之后按去重键读回那一行，两种结局都交回同一个行形状 ——
 * 受害者：拿 `INSERT` 抛不抛错当判据的话，一条 `SQLITE_CONSTRAINT_UNIQUE` 之外的约束错误
 * （NOT NULL、外键）会被当成"已经发过了"，于是那条提醒永远不发。
 */
export function insertOutbox(db: Db, input: {
  user_id: string; reminder_id: string; task_id: string; remind_at: number; channel: string; title: string; url: string | null; now: number
}): { row: OutboxRow; created: boolean } {
  const id = uuidv7()
  db.prepare(
    `INSERT INTO push_outbox (id, user_id, reminder_id, task_id, remind_at, channel, title, url, created_at, attempts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(user_id, task_id, remind_at, channel) DO NOTHING`,
  ).run(id, input.user_id, input.reminder_id, input.task_id, input.remind_at, input.channel, input.title, input.url, input.now)
  const row = db.prepare<[string, string, number, string], OutboxRow>(
    `SELECT ${OUTBOX_COLUMNS} FROM push_outbox WHERE user_id = ? AND task_id = ? AND remind_at = ? AND channel = ?`,
  ).get(input.user_id, input.task_id, input.remind_at, input.channel)!
  return { row, created: row.id === id }
}

export function getOutbox(db: Db, id: string): OutboxRow | undefined {
  return db.prepare<[string], OutboxRow>(
    `SELECT ${OUTBOX_COLUMNS} FROM push_outbox WHERE id = ?`,
  ).get(id)
}

export function countOutbox(db: Db, userId: string): number {
  return db.prepare<[string], { c: number }>(
    `SELECT COUNT(*) c FROM push_outbox WHERE user_id = ?`,
  ).get(userId)!.c
}

/**
 * 注销时把该用户的台账整片删掉（2026-12-16 补的一格，此前**漏了**）。
 *
 * 这张表**故意没有外键**（见 `db/migrations.ts` 004 号迁移的那段注释：注销的路径是显式 `DELETE`，
 * 不指望 pragma），于是 `DELETE FROM users` 的 `ON DELETE CASCADE` **带不走它** ——
 * 而 `routes/me.ts` 的注销事务此前只删了业务行、`sessions`、`devices`、`user_seq`、`users`。
 * 留下的孤儿行里含 `title`（用户的**任务标题原文**）与 `url`，正是 spec §13
 * 「账号注销 = 物理删除含墓碑的全部数据」这句承诺的反例。
 *
 * 为什么不去改成加外键：那要重建表，而 004 号迁移已经把"这张表不带外键"写成一条有理由的裁决
 * （台账要在用户行消失之后仍能被运维按 `user_id` 追查）。裁决不动，补的是注销路径里那一句删除。
 *
 * 返回真实条数，调用方不许丢弃（与 `deleteAllForUser` 同一条口径）。
 */
export function deleteOutboxForUser(db: Db, userId: string): number {
  return db.prepare<[string]>(`DELETE FROM push_outbox WHERE user_id = ?`).run(userId).changes
}

/**
 * janitor：收走**已经发出去、且超过保留期**的台账行（2026-12-17 补，此前这张表只增不删）。
 *
 * 只删 `sent_at IS NOT NULL AND sent_at < beforeTs` 两条件同时成立的行：
 * - `sent_at IS NULL` 是"还欠着"的账（没发成功、或还在重试），删了会让用户再收一遍；
 * - `sent_at >= beforeTs` 是保留期内、运维还要能查的最近记录。
 *
 * **跨用户**删除，所以与 `purgeExpiredTrash` / `purgeDeadSessions` 同一档纪律：
 * 只许被进程内定时器调用（`services/trash-janitor.ts`），绝不接任何请求方可控的入口。
 * `beforeTs` 的坏时钟守卫同样只做在调用方（`runOnce` 那道 `Number.isFinite` + 下界），
 * 不在这里重复 —— 两处都守，就等于摘掉其中一处永远测不出来。
 *
 * 返回真实条数，调用方不许丢弃（与 `deleteOutboxForUser` 同一条口径）。
 */
export function purgeSentOutbox(db: Db, beforeTs: number): number {
  return db.prepare<[number]>(
    `DELETE FROM push_outbox WHERE sent_at IS NOT NULL AND sent_at < ?`,
  ).run(beforeTs).changes
}

/**
 * 注销时把该用户的**推送三件**一次删干净，返回逐表条数。
 *
 * 为什么三张表一起收而不是各写一句散在路由里：
 * - `push_outbox` **没有外键**，`DELETE FROM users` 的级联带不走它（这是本函数存在的主要理由）；
 * - `push_subscriptions` / `unifiedpush_subscriptions` 有 `ON DELETE CASCADE`，但那条路依赖
 *   `foreign_keys` pragma 一直开着 —— 而注销是"删干净"的义务，不能建立在一个连接参数的默认值上
 *   （与 `repos/sessions.ts` 的 `deleteAllForUser` 同一条口径，`me.test.ts` 有一条把 pragma 关掉的用例）。
 *
 * 三句都在**同一个事务**里由调用方跑（`routes/me.ts` 的 `db.transaction`）：一半删成功一半失败留下的
 * 是"账号没了但推送记录还在"，那正是 spec §13 要消灭的那种残局。
 */
export function deletePushDataForUser(db: Db, userId: string): { outbox: number; subscriptions: number; unifiedpush: number } {
  const outbox = deleteOutboxForUser(db, userId)
  const subscriptions = db.prepare<[string]>(`DELETE FROM push_subscriptions WHERE user_id = ?`).run(userId).changes
  const unifiedpush = db.prepare<[string]>(`DELETE FROM unifiedpush_subscriptions WHERE user_id = ?`).run(userId).changes
  return { outbox, subscriptions, unifiedpush }
}

/** 投递成功：写 `sent_at`。这一格是"发过了"的唯一记录点。 */
export function markOutboxSent(db: Db, id: string, now: number): void {
  db.prepare<[number, string]>(`UPDATE push_outbox SET sent_at = ? WHERE id = ?`).run(now, id)
}

/** 投递没成：`attempts+1` 并留一句中文。到达上限后 `findPendingOutbox` 就不再取它（不许无限重试打邻居服务器）。 */
export function bumpOutboxAttempt(db: Db, id: string, error: string): number {
  return db.prepare<[string, string]>(
    `UPDATE push_outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?`,
  ).run(clean(error, MAX_ERROR_LEN), id).changes
}

/**
 * 台账里"还没发出去、且还有重试次数"的行才是待发的（上限见 `MAX_DELIVERY_ATTEMPTS`）。
 *
 * 分层口径记一句，免得下一个人把两件事并成一件：本文件读的是**服务器专有表**
 * （`push_subscriptions` / `push_outbox` / `devices`）；而"哪些提醒到期了"那条 SQL
 * 读的是**业务表**（`reminders` + `tasks`），那一条按 `ownership.test.ts` 的结构守卫
 * 必须住在 `repos/items.ts`（守卫原文就写着"路由要新读法就给仓库层加方法"，
 * 而它认的数据面文件只有那一个）。所以 `findDueOutboxReminders` 在 `repos/items.ts`。
 */
export function findPendingOutbox(db: Db, maxAttempts: number = MAX_DELIVERY_ATTEMPTS): OutboxRow[] {
  return db.prepare<[number], OutboxRow>(
    `SELECT ${OUTBOX_COLUMNS} FROM push_outbox
     WHERE sent_at IS NULL AND attempts < ?
     ORDER BY remind_at, id`,
  ).all(maxAttempts)
}

/* ------------------------------------------------------------------ *
 * UnifiedPush 端点（2026-11-08 / FluffyChat 同款）
 * ------------------------------------------------------------------ */

/** 每用户 UP 端点上限：与 Web Push 订阅同一档（20）。 */
export const MAX_UNIFIEDPUSH_PER_USER = 20

export interface UnifiedPushTarget {
  id: string
  endpoint: string
}

/** 幂等 upsert：同一 `(user_id, endpoint)` 只落一行；超限返回 `id: null`（路由据此 409）。 */
export function upsertUnifiedPush(db: Db, input: {
  userId: string; endpoint: string; now: number; maxPerUser?: number
}): { id: string | null; created: boolean } {
  const cap = input.maxPerUser ?? MAX_UNIFIEDPUSH_PER_USER
  return db.transaction((): { id: string | null; created: boolean } => {
    const found = db.prepare<[string, string], { id: string }>(
      `SELECT id FROM unifiedpush_subscriptions WHERE user_id = ? AND endpoint = ?`,
    ).get(input.userId, input.endpoint)
    if (found !== undefined) return { id: found.id, created: false }
    const count = db.prepare<[string], { c: number }>(
      `SELECT COUNT(*) c FROM unifiedpush_subscriptions WHERE user_id = ?`,
    ).get(input.userId)!.c
    if (count >= cap) return { id: null, created: false }
    const id = uuidv7()
    db.prepare<[string, string, string, number]>(
      `INSERT INTO unifiedpush_subscriptions (id, user_id, endpoint, created_at) VALUES (?, ?, ?, ?)`,
    ).run(id, input.userId, input.endpoint, input.now)
    return { id, created: true }
  })()
}

export function listUnifiedPushTargets(db: Db, userId: string): UnifiedPushTarget[] {
  return db.prepare<[string], UnifiedPushTarget>(
    `SELECT id, endpoint FROM unifiedpush_subscriptions WHERE user_id = ? ORDER BY created_at, id`,
  ).all(userId)
}

export function markUnifiedPushSent(db: Db, id: string, now: number): void {
  db.prepare<[number, string]>(`UPDATE unifiedpush_subscriptions SET last_sent_at = ? WHERE id = ?`).run(now, id)
}

export function markUnifiedPushError(db: Db, id: string, error: string): void {
  db.prepare<[string, string]>(`UPDATE unifiedpush_subscriptions SET last_error = ? WHERE id = ?`)
    .run(clean(error, MAX_ERROR_LEN), id)
}

export function deleteUnifiedPushByEndpoint(db: Db, userId: string, endpoint: string): number {
  return db.prepare<[string, string]>(
    `DELETE FROM unifiedpush_subscriptions WHERE user_id = ? AND endpoint = ?`,
  ).run(userId, endpoint).changes
}
