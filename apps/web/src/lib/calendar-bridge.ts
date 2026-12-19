import { isNativePlatform } from './secure-store.js'
import { shouldWriteBack, type CalendarEvent } from '@tupor/core'

/**
 * 系统日历桥（2026-12-16，CalDAV / Nextcloud 那一条链路）。
 *
 * **分工**：Nextcloud 的登录、CalDAV 的发现与传输、ETag 冲突、iCalendar 解析，全归 **DAVx⁵**。
 * 它把 Nextcloud 日历同步进 Android 的 `CalendarContract`；Tupor 只读写 `CalendarContract`。
 * 所以本模块里**没有一行网络代码、没有一个密码**——它只跟一个原生插件说话。
 *
 * **为什么提醒能响**：写日程时带一条 `CalendarContract.Reminders`，到点是**系统日历 App** 在响。
 * 这一格补的正是 `apps/android/README.md` 记的那条边界 —— Tupor 自己被 ROM 杀掉之后，
 * 它用 `AlarmManager` 排的闹钟会跟着没，而系统日历不会被同一个理由杀掉。
 *
 * 三条口径与 `lib/alarms.ts` 同族：
 * ① 插件方法名写成**显式名单**（`CALENDAR_METHODS`），引用一个不存在的名字当场中文抛错，
 *    而不是静默 `undefined is not a function`；
 * ② 非原生平台（浏览器/桌面）**一次调用都不发生**，全部返回"不可用"，由界面把入口藏起来；
 * ③ 权限缺失**不许伪装成"没有日程"**：`listEvents` 在没权限时抛中文，不返回空数组。
 */

/** 原生插件暴露的六个方法。与 `TuporCalendarPlugin.java` 的 `@PluginMethod` 逐字对应。 */
const CALENDAR_METHODS = ['listCalendars', 'listEvents', 'insertEvent', 'updateEvent', 'deleteEvent', 'requestPermissions'] as const

export interface NativeCalendar {
  id: string
  name: string
  account: string
  writable: boolean
}

export interface NativeEvent {
  eventId: string
  title: string
  note: string
  location: string
  startAt: number
  endAt: number | null
  allDay: boolean
  timezone: string
  calendarId: string
  calendarName: string
  uid: string
}

interface CalendarBridge {
  listCalendars(): Promise<{ calendars: NativeCalendar[] }>
  listEvents(o: { from: number; to: number }): Promise<{ events: NativeEvent[] }>
  insertEvent(o: Record<string, unknown>): Promise<{ eventId: string }>
  updateEvent(o: Record<string, unknown>): Promise<{ ok: boolean }>
  deleteEvent(o: { eventId: string }): Promise<{ ok: boolean }>
  requestPermissions(): Promise<{ calendar: { granted: boolean } }>
}

let bridgePromise: Promise<CalendarBridge> | null = null

/**
 * 只在**真原生**时动态加载 core —— 静态 import 会在浏览器里挂上 `window.Capacitor`，
 * 把 web 误判成原生（与 `lib/unified-push.ts` 里那一条同源，2026-11-08 的教训）。
 */
function bridge(): Promise<CalendarBridge> {
  if (bridgePromise === null) {
    bridgePromise = import('@capacitor/core').then((m) => {
      const p = m.registerPlugin<CalendarBridge>('TuporCalendar')
      // 显式名单校验：插件没注册时 `p` 上的方法全是 undefined，调用会抛一句英文
      // `p.listCalendars is not a function`，而现场看起来像"日历功能坏了"。
      const missing = CALENDAR_METHODS.filter((name) => typeof (p as unknown as Record<string, unknown>)[name] !== 'function')
      if (missing.length > 0) {
        throw new Error(`系统日历插件没有装上（缺 ${missing.join('/')}）：这个版本的 apk 与页面代码不匹配，请重装应用。`)
      }
      return p
    })
  }
  return bridgePromise
}

/** 这台设备上"能不能用系统日历"。非原生平台一律 false，界面据此藏掉整块入口。 */
export function calendarAvailable(): boolean {
  if (!isNativePlatform()) return false
  const cap = (globalThis as unknown as { Capacitor?: { Plugins?: Record<string, unknown> } }).Capacitor
  return Boolean(cap?.Plugins?.TuporCalendar)
}

/**
 * 申请日历权限。**必须由用户手势触发**（Android 的运行时权限要求），
 * 所以它只在设置页那个按钮里调，不在挂载时自动跑 —— 冷启动弹一个权限框是最招人烦的那一类。
 */
export async function requestCalendarPermission(): Promise<boolean> {
  if (!calendarAvailable()) return false
  const p = await bridge()
  const out = await p.requestPermissions()
  return out.calendar?.granted === true
}

export async function listCalendars(): Promise<NativeCalendar[]> {
  if (!calendarAvailable()) return []
  const p = await bridge()
  return (await p.listCalendars()).calendars
}

/**
 * 把系统日历里 `[from, to)` 的日程读成 `CalendarEvent` 行（**只读投影，不落库**）。
 *
 * 落库与否由调用方决定（`lib/calendar-sync.ts` 做 LWW 合并）：本函数是纯读，
 * 它连 `state` 都不认识 —— 与 `lib/alarms.ts` 那条"只 import db 与 secure-store"同族。
 */
export async function readSystemEvents(from: number, to: number): Promise<NativeEvent[]> {
  if (!calendarAvailable()) return []
  const p = await bridge()
  return (await p.listEvents({ from, to })).events
}

/**
 * 把一条 Tupor 日程写进系统日历，返回 `eventId`（要存回那一行，后续更新与删除都靠它）。
 *
 * `calendarId` 必须是可写的（`listCalendars()` 里的 `writable`）—— 只读日历会让原生侧 reject，
 * 这里不预先判是因为"哪个日历可写"只有系统知道，重复判一次只会多一个会漂的第二来源。
 */
export async function writeSystemEvent(e: CalendarEvent, calendarId: string, tz: string): Promise<string> {
  if (!calendarAvailable()) throw new Error('这台设备上没有系统日历（只有 apk 里能用）')
  const p = await bridge()
  const out = await p.insertEvent({
    calendarId,
    title: e.title,
    note: e.note,
    location: e.location,
    startAt: e.start_at,
    endAt: e.end_at,
    allDay: e.all_day,
    // 提前量直接就是 `Reminders.MINUTES` 的语义（0 = 开始时提醒），不需要像 VALARM 那样翻符号。
    remindMinutes: e.remind_minutes,
    timezone: tz,
  })
  return out.eventId
}

export async function updateSystemEvent(eventId: string, e: CalendarEvent): Promise<void> {
  if (!calendarAvailable()) return
  const p = await bridge()
  await p.updateEvent({
    eventId,
    title: e.title,
    note: e.note,
    location: e.location,
    startAt: e.start_at,
    endAt: e.end_at,
    allDay: e.all_day,
    remindMinutes: e.remind_minutes,
  })
}

export async function deleteSystemEvent(eventId: string): Promise<void> {
  if (!calendarAvailable()) return
  const p = await bridge()
  await p.deleteEvent({ eventId })
}

/**
 * 这条日程该不该写回系统日历 —— 判据在 core（`shouldWriteBack`），本文件只转发。
 *
 * 抄一份判据在这里的代价很具体：`local` 的日程被写回去之后，用户的 Nextcloud 里会凭空多出
 * 一条他从没建过的会，而且删 Tupor 里的那一条并不会删掉它（两边的身份不同）。
 */
export const needsWriteBack = shouldWriteBack
