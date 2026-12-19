export const REV_LOCAL_UNSET = 0

export type SyncedTable = 'lists' | 'tasks' | 'tags' | 'task_tags' | 'reminders' | 'calendar_events'
// 第六张表 `calendar_events` 是 2026-12-16 加的（CalDAV 日程）。**排在末尾**是刻意的：
// `engine.ts` 的 `countPending()` 与两套适配器的 `listDirty` / `changesSince` 都按这个顺序遍历，
// 而 `engine-suite.ts` 里有一格探针依赖"被卡住的那一发属于第一张表"。往中间插会让那条用例的
// 现场从 tasks 变成别的表，红得莫名其妙。
export const SYNCED_TABLES = ['lists', 'tasks', 'tags', 'task_tags', 'reminders', 'calendar_events'] as const satisfies readonly SyncedTable[]

// 本地专用表（spec §6.2 R-P3-4）：`notified_keys` 是弹窗去重表，**永远不许进 push 负载**。
// 它在这里点一次名，`schema.ts` 的三处登记（DDL / 必填列 / IDB store）与两个适配器就都必须跟着点一次 ——
// 少一处就是"声明了却没有 / 写了却读不到"，而这张表的漏登记不报错，只表现为同一条提醒反复响。
export type LocalTable = 'meta' | 'sync_log' | 'notified_keys'
export const LOCAL_ONLY_TABLES = ['meta', 'sync_log', 'notified_keys'] as const satisfies readonly LocalTable[]

// 契约里"任意本地可寻址的表"就是这个并集；定义放在两张名单旁边，存储适配器与索引能力表共用一个来源。
export type TableName = SyncedTable | LocalTable

export const LOCAL_COLUMNS = ['_dirty', '_seq'] as const

// 行模型定义本体在 types.ts；此处只 re-export，两处不得重复定义同名类型。
// SyncedTable / LocalTable 是列注册表的一部分，定义在本文件，types.ts 不重复声明。
export type { RowBase, List, Task, Tag, TaskTag, Reminder, CalendarEvent, Row, MetaRow, SyncLogRow, NotifiedKeyRow } from './types.js'

const COMMON = ['id', 'user_id', 'rev', 'client_updated_at', 'updated_at', 'deleted_at'] as const

export const ALLOWED_COLUMNS: Record<SyncedTable, readonly string[]> = {
  lists: [...COMMON, 'name', 'color', 'icon', 'sort_order', 'archived_at'],
  tasks: [...COMMON, 'list_id', 'parent_id', 'title', 'note', 'due_at', 'all_day', 'priority', 'done_at', 'sort_order', 'repeat_rule', 'repeat_from'],
  tags: [...COMMON, 'name', 'color'],
  task_tags: [...COMMON, 'task_id', 'tag_id'],
  reminders: [...COMMON, 'task_id', 'remind_at', 'delivered_at', 'channel'],
  // 日程（CalDAV / Nextcloud）。**刻意与 tasks 分开**：任务有完成态、子任务、清单归属，
  // 日程有开始/结束区间、全天标记、地点与参与人 —— 塞进同一张表会让两侧的校验互相拖累，
  // 而 `done_at` 对一条日程没有语义。日历屏按 `start_at` 把两者合流显示。
  //
  // `uid` 是 **iCalendar 的 UID**（`VEVENT` 的身份），不是本行的主键：主键仍由客户端生成 UUID v7。
  // 分开的理由是"同一条日程在 Nextcloud 与 Tupor 两边都有身份"，而行 id 只在 Tupor 内部有效。
  // `source` 记这条是从哪来的（`local` 手建 / `caldav` 从系统日历读回），用来决定能不能写回。
  calendar_events: [...COMMON, 'uid', 'title', 'note', 'location', 'start_at', 'end_at', 'all_day', 'source', 'calendar_name', 'remind_minutes', 'android_event_id'],
}
