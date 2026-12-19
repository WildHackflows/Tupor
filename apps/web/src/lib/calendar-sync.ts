import { uuidv7, type CalendarEvent } from '@tupor/core'
import { calendarAvailable, readSystemEvents, type NativeEvent } from './calendar-bridge.js'

/**
 * 系统日历 → Tupor 的**单向合并**（2026-12-16）。
 *
 * 这一层只回答一个问题：系统日历里那些日程，哪些要变成/更新本机的 `calendar_events` 行？
 *
 * 三条口径，每条都指向一种会把用户数据搞乱的具体写法：
 *
 * 1. **认身份靠 `uid`，不靠标题或时间**。同一场会在 Nextcloud 那边有 UID，DAVx⁵ 把它写进
 *    `CalendarContract.Events.UID_2445`，这里原样搬过来。拿"标题 + 开始时间"当键的话，
 *    用户改一下标题就会在 Tupor 里变成两条（一条新的、一条没人删的旧的）。
 * 2. **已经在本机的行，只在系统那边更新时才覆盖**。判据用 `start_at` / `title` / `note` /
 *    `location` / `end_at` 五个字段是否全等 —— 全等就**一个字都不写**。少这一句，每一轮同步
 *    都会把全部日程标脏再推一遍，服务器的 `rev` 计数器被白白消耗，而用户什么都没改。
 * 3. **不删**。系统日历里消失的日程，本机保留成原样、**不**自动写墓碑。理由：`CalendarContract`
 *    的读取受时间窗限制，用户只是翻到了三个月后、或者权限被临时收回，都会让"读不到"发生。
 *    拿"读不到"当"被删了"，一次权限抖动就能清空用户的日程。删除只由用户显式动作触发。
 *
 * 返回"需要写进本机的行"，由装配层一次 `tx` 落库 —— 本文件不碰库、不碰 store，
 * 与 `lib/importplan.ts` 那条"纯规划器"同一条纪律。
 */

export interface MergePlan {
  /** 要新增或覆盖的行（已经填好 `user_id` / `id` / 时间戳，装配层直接 put）。 */
  puts: CalendarEvent[]
  /** 本机已经有、且与系统那边一字不差的行数（预告里说"没有变化"要用它）。 */
  unchanged: number
  /** 系统里读到、但因为没有任何可写日历而被跳过的条数。 */
  skipped: number
}

const FIELDS = ['title', 'note', 'location', 'start_at', 'end_at', 'all_day', 'remind_minutes'] as const

/**
 * 两条日程的业务字段是不是一模一样（`id` / `uid` / 时间戳不参与）。
 *
 * `android_event_id` **不在这里**：它是"某台设备上一次写回时记下的指针"，跨设备没有意义。
 * 但下面 `planSystemMerge` 会单独判它 —— 换了设备之后同一个 UID 在系统日历里是另一个行号，
 * 不更新指针的话，那台设备上的"改日程"会打到一个不存在的 id 上。
 */
function sameBusinessFields(a: CalendarEvent, b: CalendarEvent): boolean {
  for (const f of FIELDS) if (a[f] !== b[f]) return false
  return true
}

/**
 * 把一个 `NativeEvent` 转成 Tupor 的行。
 *
 * `android_event_id` **必须带上**：它是"这条日程在系统日历里是哪一行"的唯一指针，
 * 写回（`updateEvent`）与删除（`deleteEvent`）都要它。少了它，`EventEditor` 那条写回路径
 * 会永远拿不到 id 而静默什么都不做 —— 而界面上看起来"保存成功"。
 *
 * `remind_minutes` 这里**留 null 而不是去读 `Reminders`**：读提醒要按 `eventId` 再查一次表，
 * 而那一格在本期没有消费者 —— 界面上"这条日程会不会响"由系统日历自己保证，Tupor 不重复显示。
 * 写回时用户设的提前量会覆盖它（`updateEvent` 里先删旧提醒再写新的）。
 */
function toRow(e: NativeEvent, userId: string, now: number): CalendarEvent {
  return {
    id: uuidv7(now),
    user_id: userId,
    uid: e.uid,
    title: e.title,
    note: e.note,
    location: e.location,
    start_at: e.startAt,
    end_at: e.endAt,
    all_day: e.allDay,
    source: 'caldav',
    calendar_name: e.calendarName,
    remind_minutes: null,
    android_event_id: e.eventId,
    rev: 0,
    client_updated_at: now,
    updated_at: now,
    deleted_at: null,
  }
}

/**
 * 规划一次合并。**纯函数**：给同样的输入永远给同样的输出，`now` 由调用方传（core 里不取时钟）。
 *
 * `existing` 是本机现有的 `calendar_events` 行（含墓碑）。墓碑不参与匹配 ——
 * 一条被用户删掉的日程不该因为"系统日历里还在"就复活（那是替用户撤销一次删除）。
 */
export function planSystemMerge(
  system: readonly NativeEvent[],
  existing: readonly CalendarEvent[],
  userId: string,
  now: number,
): MergePlan {
  const byUid = new Map<string, CalendarEvent>()
  for (const row of existing) {
    // 只看活行：墓碑那一条不再认领系统里的同一场会。
    if (row.deleted_at === null) byUid.set(row.uid, row)
  }
  const puts: CalendarEvent[] = []
  let unchanged = 0
  let skipped = 0
  for (const e of system) {
    if (e.uid === '' || e.title === '') { skipped += 1; continue }
    const incoming = toRow(e, userId, now)
    const local = byUid.get(e.uid)
    if (local === undefined) {
      puts.push(incoming)
      continue
    }
    if (sameBusinessFields(local, incoming) && local.android_event_id === incoming.android_event_id) {
      unchanged += 1
      continue
    }
    // 覆盖时**保留本机 id**：换 id 会让 `reminders` / 小组件快照里指向它的引用全断，
    // 而这一行在用户眼里还是同一场会。
    puts.push({
      ...incoming,
      id: local.id,
      // 指针永远跟系统那边最新一次读到的走：换了设备之后同一个 UID 是另一个行号，
      // 不更新的话这台设备上的"改日程"会打到一个不存在的 id 上（原生侧会 reject）。
      android_event_id: incoming.android_event_id,
      // 时间戳必须往上走（与 `nextStamp` 同一条理由）：拿 `now` 直接覆盖会让时钟落后的设备
      // 永远赢不了 LWW，改一次日程要等下一次系统同步才生效。
      client_updated_at: Math.max(now, local.client_updated_at + 1),
      updated_at: Math.max(now, local.updated_at + 1),
    })
  }
  return { puts, unchanged, skipped }
}

/**
 * 从系统日历拉一次并规划合并。非原生平台/无权限时返回空计划（**不抛**）——
 * 这一跳是旁路能力，不该让同步循环因为"这台是浏览器"而中断。
 */
export async function pullSystemEvents(
  existing: readonly CalendarEvent[],
  userId: string,
  now: number,
  windowDays = 90,
): Promise<MergePlan> {
  if (!calendarAvailable()) return { puts: [], unchanged: 0, skipped: 0 }
  // 窗口取 ±90 天：往前要能看见"昨天开过的会"，往后要能看见"下个月的安排"。
  // 再宽会让每次读取都扫几千行（`CalendarContract` 的查询是跨进程的，不是本地数组）。
  const day = 24 * 3600_000
  const from = now - windowDays * day
  const to = now + windowDays * day
  const system = await readSystemEvents(from, to)
  return planSystemMerge(system, existing, userId, now)
}
