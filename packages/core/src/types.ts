// 行模型：字段名与 spec §5 表清单逐字一致（snake_case 原样保留，不做驼峰映射层）。

export interface RowBase {
  id: string
  user_id: string
  rev: number
  client_updated_at: number
  updated_at: number
  deleted_at: number | null
  // R14：本地读回来的行一定带这两列（`_dirty`/`_seq` 由存储层写入口盖上，见 storage/adapter.ts），
  // 所以它们属于行模型的一部分，用**可选**列表示：写业务行时不必给，读出来一定有。
  // 少了这两个字段，结构化参数（如 `shouldApplyRemote(local: { _dirty?: number })`）在 TS 的
  // weak-type 检查下会拒绝真正的 `Row`，调用方只能靠强转糊过去 —— 而强转在本仓库是 lint error。
  // 这两列**不在** ALLOWED_COLUMNS 里：线上格式由 stripLocal 负责剔除，本地库才是它们的家。
  _dirty?: 0 | 1
  _seq?: number
}

export interface List extends RowBase {
  name: string
  color: string
  icon: string
  sort_order: number
  archived_at: number | null
}

export interface Task extends RowBase {
  list_id: string
  parent_id: string | null
  title: string
  note: string
  due_at: number | null
  all_day: boolean
  priority: 0 | 1 | 2 | 3 | 4
  done_at: number | null
  sort_order: number
  repeat_rule: string | null
  repeat_from: number | null
}

export interface Tag extends RowBase {
  name: string
  color: string
}

export interface TaskTag extends RowBase {
  task_id: string
  tag_id: string
}

export interface Reminder extends RowBase {
  task_id: string
  remind_at: number
  delivered_at: number | null
  channel: 'local' | 'email' | 'push'
}

/**
 * 一条日程（CalDAV / Nextcloud，2026-12-16）。
 *
 * 与 `Task` 刻意分开的两处语义：
 * - **区间而不是单点**：`start_at` + `end_at`，`end_at` 可以为 null（零时长日程）；
 *   全天日程的 `all_day` 为真，此时两个时刻都是"当地那一天的 00:00 / 次日 00:00"，
 *   与 `tasks.due_at` 那套"日界按账号时区算"同源。
 * - **`uid` 是 iCalendar 的身份**，不是主键：主键仍是客户端生成的 UUID v7。
 *   同一场会在 Nextcloud 那边靠 UID 认，在 Tupor 这边靠行 id 认，两者不是同一个东西。
 *
 * `source` 决定这条能不能写回：`caldav` 的是从系统日历读回来的镜像，改它要把改动写回
 * `CalendarContract`（由 DAVx⁵ 转成 CalDAV PUT）；`local` 的只在 Tupor 里存在。
 */
export interface CalendarEvent extends RowBase {
  uid: string
  title: string
  note: string
  location: string
  start_at: number
  end_at: number | null
  all_day: boolean
  source: 'local' | 'caldav'
  calendar_name: string
  /** 提前多少分钟提醒；null = 不提醒。写进 `CalendarContract.Reminders`，由系统日历自己响。 */
  remind_minutes: number | null
  /**
   * 系统日历那边的 `Events._ID`（只有 `source='caldav'` 的行有）。
   *
   * **它是"这条日程在 Android 上是谁"的唯一关联**，而且**必须同步**：换一台设备登录时，
   * 那台设备上的 `CalendarContract` 行号与这台毫无关系（同一个 UID 在另一台机器上是另一个 `_ID`）。
   * 所以这一列的性质是"某台设备上一次写回时记下的指针"，跨设备传播它没有意义、但也不会出错 ——
   * 拿到一条 `eventId` 与本地系统日历对不上的行时，`updateEvent` 会抛"这条日程已经不在系统日历里了"，
   * 由界面提示用户重新同步，而不是静默改错一条别人的日程。
   *
   * 手建（`source='local'`）的行永远是 null：它在系统日历里还不存在。
   */
  android_event_id: string | null
}

export type Row = List | Task | Tag | TaskTag | Reminder | CalendarEvent

// 本地专用行结构（不参与同步）
export interface MetaRow {
  key: string
  value: string
}

export interface SyncLogRow {
  id: string
  table_name: string
  row_id: string
  kind: 'conflict' | 'rejected' | 'error'
  message: string
  server_row: string | null
  at: number
}

/**
 * 弹窗去重表 `notified_keys` 的行（spec §6.2 R-P3-4）：`key = "<task_id>|<remind_at>"`（`notifyKey()` 的产物）
 * 与 `at`（这台设备弹这条提醒的时刻）。
 *
 * 它是**本地专用表**，不是同步表："这一条我已经响过"是**每台设备各自**的事实，
 * 手机上弹过不该让浏览器不再响；同步它反而造出 §6 的 LWW 打架，还会把 30 天的弹窗记录塞进上行负载。
 * 主键列叫 `key` 不叫 `id`（与 `MetaRow` 同一条口径），所以它和 `RowBase` 那一族没有共用形状。
 */
export interface NotifiedKeyRow {
  key: string
  at: number
}

/**
 * 角色白名单的**唯一**来源（spec §4：角色只来自认证中心的 `user.role`）。
 *
 * 为什么这一格值得进 core：同一个三元组此前抄过三处 —— web 的 `ROLE_VALUES`、服务端 `SsoRole` 的联合类型、
 * `sso-client.ts` 里那只 `ROLE_SET`。认证中心加第四档角色时，三处里改漏一处的后果不是编译错误，而是
 * "这台设备悄悄把新角色当成 `user` 签发会话"或多出一种 `undefined` 角色渲染 —— 与 `repeat.ts` /
 * `pomodoro.ts` 那两族"三端只读一份"是同一个理由。
 *
 * 判据两侧仍然不同，那是有意的：服务端 `isSsoRole` 认不出来就**拒绝登录**（宁可让人进不来，
 * 也不给一个读不懂的角色签会话），web 的 `isMeUser` 认不出来就**当没登录**（不清空本地数据）。
 * 两边现在判的都是这一份名单。
 */
export const ROLE_VALUES = ['superadmin', 'admin', 'user'] as const

export type UserRole = (typeof ROLE_VALUES)[number]

/** 外部输入的形状判据（`/api/token`、`/api/me` 的响应、`localStorage` 里那份身份元数据都算）。 */
export function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (ROLE_VALUES as readonly string[]).includes(value)
}
