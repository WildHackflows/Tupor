/** 同步表共有列。effective_updated_at 是服务器独占列（时钟保护用，绝不进 ALLOWED_COLUMNS）。 */
const COMMON = `
  rev INTEGER NOT NULL,
  client_updated_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  effective_updated_at INTEGER NOT NULL`

export const MIGRATIONS: readonly string[] = [
  `
CREATE TABLE users (
  id TEXT PRIMARY KEY,                        -- = WildAccount user.id
  username TEXT NOT NULL,
  email TEXT,
  role TEXT NOT NULL DEFAULT 'user',          -- 只来自 /api/token 的 user.role
  timezone TEXT NOT NULL DEFAULT 'UTC',
  created_at INTEGER NOT NULL,
  last_login_at INTEGER,
  push_opt_in INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL CHECK (platform IN ('web','windows','android')),
  app_version TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE lists (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, color TEXT NOT NULL, icon TEXT NOT NULL,
  sort_order INTEGER NOT NULL, archived_at INTEGER, ${COMMON}
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  list_id TEXT NOT NULL, parent_id TEXT,
  title TEXT NOT NULL, note TEXT NOT NULL,
  due_at INTEGER, all_day INTEGER NOT NULL DEFAULT 1, priority INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER, sort_order INTEGER NOT NULL, repeat_rule TEXT, repeat_from INTEGER, ${COMMON}
);

CREATE TABLE tags (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, color TEXT NOT NULL, ${COMMON}
);

CREATE TABLE task_tags (
  id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL, tag_id TEXT NOT NULL, ${COMMON},
  PRIMARY KEY (task_id, tag_id)
);

CREATE TABLE reminders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL, remind_at INTEGER NOT NULL,
  delivered_at INTEGER,
  channel TEXT NOT NULL CHECK (channel IN ('local','email','push')), ${COMMON}
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL, push_token TEXT, app_version TEXT,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE user_seq (user_id TEXT PRIMARY KEY, next_rev INTEGER NOT NULL);

CREATE INDEX idx_tasks_user_rev ON tasks(user_id, rev);
CREATE INDEX idx_tasks_user_deleted_due ON tasks(user_id, deleted_at, due_at);
CREATE INDEX idx_tasks_user_parent ON tasks(user_id, parent_id);
CREATE INDEX idx_lists_user_rev ON lists(user_id, rev);
CREATE INDEX idx_tags_user_rev ON tags(user_id, rev);
CREATE INDEX idx_task_tags_user_rev ON task_tags(user_id, rev);
CREATE INDEX idx_reminders_user_rev ON reminders(user_id, rev);
CREATE UNIQUE INDEX uq_tags_user_name ON tags(user_id, name) WHERE deleted_at IS NULL;
CREATE INDEX idx_sessions_user ON sessions(user_id);
`,
  /**
   * 002（R26-10）—— 给 `sessions` 加 `rotated_to`：记录"这一行被滚动轮转到了哪一行"。
   *
   * 它同时承担两件事，缺一条都不成立：
   * - **并发轮转的宽限期**：两个标签页共用同一枚 cookie 时各自遇到 401、各自敲一次 refresh，
   *   带的是同一枚已被轮转走的旧 refresh token。没有这个列就没法区分"被轮转走的行"和
   *   "被登出的行"，输家只能吃 401 → `needsRelogin` 把整个端登出。
   * - **可疑复用的判据**：`revoked_at IS NOT NULL AND rotated_to IS NOT NULL` 才是"被滚动换掉的"，
   *   超过宽限期再被拿来兑换就按票据外泄处理（吊销该用户的整个会话族）；
   *   而登出/管理员吊销留下的行 `rotated_to` 为 NULL，兑换直接拒，不存在宽限期这条路。
   *
   * 只加这一列、不加索引：全仓没有任何按 `rotated_to` 过滤的查询（它是顺着链走的指针，
   * 每次都是 `WHERE id = ?` 的主键查），一条空索引只会让每次轮转多写一个 B 树页。
   */
  `
ALTER TABLE sessions ADD COLUMN rotated_to TEXT;
`,
  /**
   * 003（R28-1/2）—— 给 `sessions` 加 `chain_id` 与 `grace_claimed`，堵两条 Critical 的两个根：
   *
   * - `chain_id`（R28-2，C1 的另一半）：**一次登录 = 一条链**。签发时 `chain_id = 自己的 id`，
   *   轮转出的孩子与宽限期救回的兄弟行都继承父亲的 `chain_id`。登出与"可疑复用"从此按链吊销
   *   （`WHERE chain_id = ? AND revoked_at IS NULL`）。R26-8 的按行吊销留了破口：实测"登出只收走
   *   手上那一行，链上的赢家行还活着，旧 RT 登出后再兑换仍然 200"—— spec §4「服务端可吊销」的
   *   直接失效路径。
   * - `grace_claimed`（R28-1，C1 的一半）：**宽限期兑换改成一次性**。实测同一枚已被轮转走的
   *   旧 RT 在 30 秒窗口内连兑三次全 200 —— 一枚离开浏览器的 RT 可以 mint 出任意多条活会话。
   *   现在用一条原子 `UPDATE sessions SET grace_claimed = 1 WHERE token_hash = ? AND grace_claimed = 0`
   *   抢占，`changes !== 1` 就 401：一枚被轮转走的 RT 最多只允许救回**一个**输家（真实形态就是两个标签页）。
   *
   * 回填：存量行 `chain_id = 自己的 id`（各自是一条单行链，登出至少收得掉自己）。P1 未发布，
   * 这一步只为开发期遗留的旧库文件兜底。与 002 同一条纪律：不加索引——`sessions` 行数由 janitor
   * 收口（H25），按链吊销的全表扫在 P1 量级下不是瓶颈。
   */
  `
ALTER TABLE sessions ADD COLUMN chain_id TEXT;
ALTER TABLE sessions ADD COLUMN grace_claimed INTEGER NOT NULL DEFAULT 0;
UPDATE sessions SET chain_id = id WHERE chain_id IS NULL;
`,
  /**
   * 004（P3 批2 / spec §7.2、§7.3、R-P3-5）—— 两张**服务器专有、绝不进同步**的表。
   *
   * `push_subscriptions`：Web Push 的订阅（endpoint + p256dh + auth）。它是服务器侧的投递凭据，
   * 不是业务数据：客户端只负责"订阅一次然后把凭据交上来"，之后不许再读它、更不许按 LWW 覆盖它 ——
   * 那等于让任何一台设备能把别人的通知地址改掉（`repos/push.ts` 的每条读法因此结构性带 `user_id = ?`）。
   * `UNIQUE(user_id, endpoint)` 让"每次打开应用都重新订阅一次"落在同一行上（幂等 upsert），
   * 而 `ON DELETE CASCADE` 与 `routes/me.ts` 的显式删除各守一头：注销之后不许留着一把能发消息的地址。
   *
   * `push_outbox`：**权威投递台账**（R-P3-5）。为什么不信 `reminders.delivered_at`：那张表是同步表，
   * 那一列由客户端写、按 LWW 竞争，手机离线时本地还是 `NULL`，同步上来就会把服务器已经发过的推送
   * **复活**成"没发过"。台账因此必须有一处客户端碰不到的地方，`UNIQUE(user_id, task_id, remind_at, channel)`
   * 就是重复推送的唯一防线：dispatcher 每 60 秒一趟，同一提醒每趟都出队，靠这条约束把第二趟挡掉。
   * `user_id` 这里故意**不带外键**（与 001 的 `devices` 同一口径）：注销的路径是 `routes/me.ts` 里
   * 显式 `DELETE`，不指望 pragma —— 台账留着外键级联会让"这个账号的推送历史"变成删不掉的行。
   *
   * 不加索引：`attempts`/`sent_at` 上的过滤只覆盖单个用户（几百行量级），而 dispatcher 的
   * `NOT EXISTS` 走的就是这条唯一索引的前缀 `user_id`，再补空索引只会给每次投递多写一个 B 树页。
   */
  `
CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_sent_at INTEGER,
  last_error TEXT,
  UNIQUE(user_id, endpoint)
);

CREATE TABLE push_outbox (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  reminder_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  remind_at INTEGER NOT NULL,
  channel TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  UNIQUE(user_id, task_id, remind_at, channel)
);
`,
  /**
   * 005（2026-11-08）—— UnifiedPush 端点（FluffyChat 同款：ntfy 作为 distributor）。
   *
   * 与 `push_subscriptions` 分开：Web Push 的 endpoint 要 p256dh/auth 做 RFC 8291 加密，
   * UnifiedPush 的 endpoint 是 distributor 给的普通 URL（消息由 distributor 转发给 App），
   * 两者不能共用一张表 —— 共用会让 dispatcher 对 UP 端点也去签 Web Push 载荷。
   *
   * `UNIQUE(user_id, endpoint)`：同一台设备重复注册只落一行；`user_id` 外键级联，
   * 注销时随 users 一起删（注销路由另有显式 DELETE，双保险）。
   */
  `
CREATE TABLE unifiedpush_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_sent_at INTEGER,
  last_error TEXT,
  UNIQUE(user_id, endpoint)
);
`,
  /**
   * 006（2026-11-08）—— 用户自定义 SMTP（用户现场要求：每个账号用自己的发件邮箱）。
   *
   * 一行一个用户（`user_id` 主键）；`password_enc` 是 AES-256-GCM 密文，密钥由
   * `JWT_SECRET` 派生（`services/smtp-secret.ts`），**绝不存明文、绝不回显**。
   * `secure` 用 0/1 存（465 隐式 TLS 为 1；587 STARTTLS 为 0），与 nodemailer 的 `secure` 同义。
   */
  `
CREATE TABLE user_smtp_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  secure INTEGER NOT NULL DEFAULT 0,
  username TEXT,
  password_enc TEXT,
  from_addr TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`,
  /**
   * 007（2026-12-16）—— 日程表 `calendar_events`（CalDAV / Nextcloud 那一条链路）。
   *
   * 为什么与 `tasks` 分开而不是复用：任务有 `done_at` / `parent_id` / `list_id`，日程有
   * `start_at` / `end_at` / `location` / `uid` —— 塞进同一张表会让两侧的校验互相拖累，
   * 而 `done_at` 对一条日程没有语义。日历屏按 `start_at` 把两者合流显示，存储上各走各的。
   *
   * `uid` 是 **iCalendar 的 UID**（`VEVENT` 的身份），不是主键：主键仍是客户端生成的 UUID v7。
   * 两者分开是因为"同一场会在 Nextcloud 与 Tupor 两边都有身份"，而行 id 只在 Tupor 内部有效。
   * 它**不加唯一索引**：同一条日程在一台设备上被同步下来两次时，靠 LWW 收敛成一行，
   * 而唯一索引会把第二次写变成一次 SQL 约束错（`writeRow` 会把它报成 `rejected`，
   * 客户端看到的是"有数据不符合服务器规则"，而不是"这条我已经有了"）。
   *
   * `source` 决定能不能写回系统日历（`local` 手建 / `caldav` 从系统日历读回）；
   * `remind_minutes` 是提前量，`NULL` = 不提醒，写进 `CalendarContract.Reminders` 由系统日历自己响。
   *
   * **不给配额档**（`QUOTA` 仍只有 tasks/lists/tags 三档，spec §5）：日程是外部日历的镜像，
   * 数量由用户的 Nextcloud 决定，拿它卡额度等于让用户"删几条日程才能建任务"。
   * `services/quota.ts` 的 `limitOf` 对没有配额的表名大声抛错，所以这一格必须显式不在 `QUOTA` 里
   * —— 它在 `repos/sync.ts` 的 `isQuotaTable` 那一步就被跳过了，走不到 `assertQuota`。
   */
  `
CREATE TABLE calendar_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  uid TEXT NOT NULL,
  title TEXT NOT NULL, note TEXT NOT NULL, location TEXT NOT NULL,
  start_at INTEGER NOT NULL, end_at INTEGER, all_day INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'local', calendar_name TEXT NOT NULL,
  remind_minutes INTEGER, android_event_id TEXT, ${COMMON}
);

CREATE INDEX idx_calendar_events_user_start ON calendar_events(user_id, start_at);
CREATE INDEX idx_calendar_events_user_rev ON calendar_events(user_id, rev);
`,
  /**
   * 008（架构调优，2026-12-18）—— 给 `reminders` 加到期扫描的部分索引。
   *
   * `findDueEmailReminders` 与 `findDueOutboxReminders` 每 60 秒各跑一次，过滤条件是
   * `channel = ?` + `deleted_at IS NULL` + `remind_at <= now`（邮件那条还加 `delivered_at IS NULL`）。
   * 此前 `reminders` 只有 `idx_reminders_user_rev ON reminders(user_id, rev)` 一条索引，
   * 这两条跨用户查询每次都是**全表扫描**——提醒表越大，每轮投递的扫描成本越高。
   *
   * 部分索引的三条口径：
   * 1. **`WHERE deleted_at IS NULL`**：墓碑行永远不参与投递，把它排除在索引之外，
   *    索引更小、查询更快。与 `findDueOutboxReminders` / `findDueEmailReminders` 的
   *    `r.deleted_at IS NULL` 条件直接对应。
   * 2. **`(channel, remind_at)`**：投递器按 `channel` 精确等值过滤、按 `remind_at` 做范围扫描
   *    （`remind_at <= now` 与 `remind_at >= minRemindAt`），这个列序让两条查询都能走索引。
   * 3. **只建一条，不建两条**：邮件与推送的 `channel` 值不同，但索引的列序相同，
   *    一条部分索引覆盖两条查询。多建一条只会让每次写入多写一个 B 树页。
   */
  `
CREATE INDEX idx_reminders_channel_due ON reminders(channel, remind_at) WHERE deleted_at IS NULL;
`,
]
