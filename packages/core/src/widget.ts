// 小组件快照的**纯投影**（spec §3 R-P3-1 / 计划 Task 26 Step 1 + R-P3-Y-6）。
//
// 这一格只有一句话的职责：把 `ViewInput` 那一刻的"今天"与"未来 14 天该响的提醒"折成
// Android 小组件进程能直接解析的那份 JSON 形状。写出侧（`@capacitor/filesystem`）、
// 渲染侧（`TodayWidgetProvider.java`）都在别的包里 —— 本文件不许碰宿主能力，
// 也不许自己取时钟：`written_at` 与"现在"都由调用方传（R33-8：一个进程里时钟只能有一个源）。
//
// 为什么"今天"与"提醒"都不许在这里重算一遍：
// - 今天：`todayTasks()` 的口径（今日到期 + 往日逾期未完、日界只按 `v.tz` 算、优先级降→截止日升→sort_order 升）
//   是 web / server / 桌面壳三端共用的读侧唯一真相（views.ts 文件头那条纪律）。投影里再排一次或重算一次日界，
//   小组件就会与它下面那个应用界面在同一天界线上不一致 —— R-P3-Y-6 实测本机模拟器的**设备**时区是 GMT，
//   照设备时区算的那天，用户看见的是"昨天逾期那几条凭空不见"。
// - 提醒：`upcomingReminders()` 已经带了 `notification_id`（reminder.ts:382）。投影再算一遍就是
//   跨语言表之外的第四个口径，两侧算出不同 id 时同一条提醒会在同一台手机上响两遍（spec §3 末段）。
import { upcomingReminders, type ReminderViewInput, type ScheduledReminder } from './reminder.js'
import type { Task } from './types.js'
import { todayTasks } from './views.js'

/** 快照里"今天"那一栏的一条：字段集与 spec §3 那段字面量逐字一致，一个不多一个不少。 */
export interface WidgetTodayItem {
  id: string
  title: string
  due_at: number | null
  all_day: boolean
  priority: 0 | 1 | 2 | 3 | 4
  done_at: number | null
  list_id: string
}

/** 快照里"提醒"那一栏的一条：§7.1 通道 C（进程被杀后靠这份文件重排闹钟）的输入。 */
export interface WidgetReminderItem {
  notification_id: number
  task_id: string
  remind_at: number
  title: string
}

/** 盘上那份 `files/widget-snapshot.json` 的形状（原生侧只读，见 spec §3 R-P3-1）。 */
export interface WidgetSnapshot {
  /** 写出时刻的 epoch ms，由调用方给（投影不读时钟）。 */
  written_at: number
  /** 账号时区（IANA 名）：原生侧要拿它显示"今天"是哪一天，不许换成设备时区。 */
  timezone: string
  /** 今日清单的前 `limit` 条，顺序沿用 `todayTasks()` 的输出。 */
  today: WidgetTodayItem[]
  /** 未来 14 天该响的提醒全量：不受 `limit` 影响（截它就是在漏排闹钟）。 */
  reminders: WidgetReminderItem[]
  /** `today` 真的被 `limit` 截过：小组件据此显示"还有 N 条"，而不是让那几条凭空消失。 */
  truncated: boolean
}

/**
 * 今日那一栏的默认条数上界。**默认值只许住在 core**（R-P3-Y-5：Java 那侧"文件里给了几条就是几条"），
 * 装配层可以按 `opts.limit` 覆盖，原生侧不许再写第二个数。
 * 取 8 的理由（Task 26a 报告 §7 同一份）：手机 3x2 网格小组件在 40–44dp 行高下一屏真能显示 5–6 行，
 * 而 `todayTasks` 的口径是"今日到期 + 往日逾期未完"，逾期会堆积 —— 给到 8 条才能同时保住
 * "一屏读完的组块（7±2）"和"逾期堆积的用户也看得见最近那几条"，再多用户就不会读了。
 */
export const WIDGET_TODAY_LIMIT = 8

/**
 * 盘上那份文件的名字。**这是一枚跨语言契约，不是一个内部实现细节**：
 * 写出侧（`apps/web/src/lib/widget-snapshot.ts`，先写 `${这一枚}.tmp` 再 rename 到它）与读取侧
 * （26c 的 `TodayWidgetProvider.java` 读 `new File(context.getFilesDir(), 这一枚)`）拿的是同一枚名字，
 * 对账命令也是它（R-P3-Y-4：`adb shell run-as top.wildcreator.tupor cat files/widget-snapshot.json`）。
 * 所以它住在 core 而不是写出侧 —— 两边任何一处自己再拼一次字面量，改了另一边不会红，
 * 症状却是"同步明明好好的，小组件说'打开 Tupor 同步一次'"（JS 侧一切正常、日志里一个错都没有）。
 * 它是一枚**裸文件名**：目录由 `Directory.Data`（Android 实测落 `context.getFilesDir()`）那一边给，
 * 名字里带路径就等于把那条同源路径拆成两处（Y-4 禁的正是这个）。
 */
export const WIDGET_SNAPSHOT_FILE = 'widget-snapshot.json'

export interface WidgetSnapshotOptions {
  /** 写出快照的那一刻（epoch ms）：必填，投影内部不取当前时刻。 */
  writtenAt: number
  /** `today` 的条数上界；缺省 `WIDGET_TODAY_LIMIT`。 */
  limit?: number
}

/** 把调用方给的 limit 折成能用的条数上界：非整数截断，负数与 NaN 折成 0（一条不留）。 */
const capOf = (limit: number): number => (Number.isNaN(limit) ? 0 : Math.max(0, Math.trunc(limit)))

/**
 * 白名单取值而不是 `{ ...t }`：行上还有 `user_id` / `rev` / `_dirty` / `_seq` / `note` / `parent_id` 这些
 * 契约外的列，写进盘上那份文件就是让小组件进程读到 spec §3 没承诺的字段（共享设备上还多暴露一层账号内部 id）。
 */
const todayItem = (t: Task): WidgetTodayItem => ({
  id: t.id,
  title: t.title,
  due_at: t.due_at,
  all_day: t.all_day,
  priority: t.priority,
  done_at: t.done_at,
  list_id: t.list_id,
})

/** `notification_id` 直接搬 `ScheduledReminder` 那一枚，不重算（文件头那条纪律）。 */
const reminderItem = (r: ScheduledReminder): WidgetReminderItem => ({
  notification_id: r.notification_id,
  task_id: r.task_id,
  remind_at: r.remind_at,
  title: r.title,
})

/**
 * 一次同步周期末尾（或冷启之外的任何时刻）拿它把当前视图折成快照，交给写出侧序列化。
 * 纯函数：同样的输入永远交出同样的 `today` / `reminders`，`written_at` 只跟着入参走。
 */
export function buildWidgetSnapshot(v: ReminderViewInput, opts: WidgetSnapshotOptions): WidgetSnapshot {
  const cap = capOf(opts.limit ?? WIDGET_TODAY_LIMIT)
  // 只吃 todayTasks 的输出与它的顺序（views.ts:49）；slice 交出的是新数组，不动调用方手里那份。
  const all = todayTasks(v)
  const kept = all.slice(0, cap)
  // truncated 的口径是"真丢过行"而不是"到了上限"：今天恰好 limit 条时那是完整清单，不许报截断。
  const truncated = kept.length < all.length
  // 提醒段的窗口口径全权交给 `upcomingReminders()`（默认从 `v.now` 起算、未来 14 天，reminder.ts:397）：
  // 这里不传窗口参数，也就没有第二套口径；`limit` 只管今日那一屏，绝不套到提醒上（那是通道 C 的漏排）。
  return {
    written_at: opts.writtenAt,
    timezone: v.tz,
    today: kept.map(todayItem),
    reminders: upcomingReminders(v).map(reminderItem),
    truncated,
  }
}
