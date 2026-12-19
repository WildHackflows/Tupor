/**
 * 端上闹钟（通道 A）的接线（P3 批4 / Task 25a，spec §7.1 与 §6.1）。
 *
 * 这一层只干一件事：把 core 算出来的那份排期投影，差集之后送到 Android 的本地通知上。
 * 四条纪律，每条都有名字点着的受害者（裁决 R-P3-X-1 全文见
 * `docs/superpowers/plans/2026-10-05-tupor-p3-mobile.md`）：
 *
 * ① **时刻与 id 都不许在这里再算一遍**（缺陷 A）。排出去的每一发都来自
 *   `packages/core/src/reminder.ts:397` 的 `upcomingReminders()`，它的 `:416` 那一格已经带着
 *   `notification_id = notificationId(task_id, remind_at)`。这里一旦自己按 `due_at - 5min` 现算，
 *   端上、Web、服务端就各有一份"提前多少算迟到"的真相，而带 dispatcher 窗口的那一支只在服务端。
 * ② **"上一次已经排的 id 集合"存本机 `meta`**（缺陷 B）：键名 `META_KEYS.scheduled_reminders`
 *   （那是一份闭合的 `as const` 名单，新增一枚必须一起改它）。每次写完之前把它**剪到与本次排期的交集**，
 *   不剪就是"旧 id 永远留在表里"：消失的那一条既不会被取消，也会在下一轮被当成没排过再排一次。
 * ③ **这座桥的方法名照插件的真实声明用**（缺陷 D）。`@capacitor/local-notifications` 的
 *   `definitions.d.ts` 里：`schedule`(:75) / `getPending`(:90) / `cancel`(:104) /
 *   `checkPermissions`(:196) / `requestPermissions`(:202) 是核心那几枚（`cancelAll`(:110) 是登出收尾那一格
 *   新加的，R-P3-Y-3：全清一次比按表算差集更省事，而表已经跟着整条库被 `dropLocalDb` 抹掉了），
 *   精确闹钟那一格再加 `changeExactNotificationSetting`(:216) 与 `checkExactNotificationSetting`(:224)。
 *   **没有** `pending()`（台账 T6 实测过），也**没有** `areNotificationsEnabled` /
 *   `canScheduleExactAlarms`（那两枚是 Android 原生 API 的名字）。所以调用一律走 `pluginCall(name)`
 *   那一次显式查表：桥上没有这一枚就当场抛中文，而不是 `undefined is not a function`，
 *   更不是静默什么也不做。`apps/web/test/alarms.test.ts` 拿 `definitions.d.ts` 原文比对这份名单。
 * ④ **门控用既有的 `isNativePlatform()`**（`secure-store.ts:41` 是唯一读者，与 Task 16 的
 *   "apk 一概不订阅"同形状）。浏览器里 `window.Capacitor` 不存在，那座桥根本不在：
 *   这里一次调用都不发生、`meta` 一格都不写 —— 否则 jsdom 与 web e2e 会拿到 undefined 插件。
 *
 * 失败口径：`schedule` / `cancel` 任一步没成就**不写表**（宁可下一轮重做一遍幂等的排程，
 * 也不留一句"表里说排过了，设备上什么都没有"）。
 */
import {
  META_KEYS, upcomingReminders,
  type MetaRow, type ReminderViewInput, type ScheduledReminder, type StorageAdapter, type UpcomingOptions,
} from '@tupor/core'
import { currentAdapter, notReady } from './db.js'
import { isNativePlatform } from './secure-store.js'

/** Java/JS 两边各写一次、改一边不改另一边就是"闹钟永远排不出去"，所以它导出成一个常量。 */
export const LOCAL_NOTIFICATIONS_PLUGIN = 'LocalNotifications'

/**
 * 这座桥的**调用面**（缺陷 D 的那五枚 + 精确闹钟那一格要的两枚）。
 * 名单之外不许有人再往 `pluginCall()` 里塞名字：`alarms.test.ts` 拿插件的 `definitions.d.ts` 逐名比对。
 */
export const PLUGIN_METHODS = [
  'schedule', 'getPending', 'cancel', 'cancelAll', 'checkPermissions', 'requestPermissions',
  'checkExactNotificationSetting', 'changeExactNotificationSetting',
] as const
export type PluginMethod = (typeof PLUGIN_METHODS)[number]

/** 桥上取下来的那一枚代理（Capacitor 的插件代理在 JS 侧就是个方法表）。 */
type PluginTable = Record<string, unknown>

let bridge: PluginTable | null = null

/** 测试接缝：注入假桥；`null` = 这座桥不在（与"非原生"是两件事，见 `useNativeLocalNotifications`）。 */
export function attachLocalNotifications(plugin: PluginTable | null): void {
  bridge = plugin
}

export function localNotificationsAttached(): boolean {
  return bridge !== null
}

/**
 * 原生模式下真去 `Capacitor.Plugins` 里取那座桥；取不到就是"原生但插件没注册"，
 * 这是故障不是降级理由（与 `useNativeSecureStore()` / `useNativeDeepLink()` 同一口径）。
 * 非原生直接回 false，一格都不取。
 */
export function useNativeLocalNotifications(): boolean {
  if (!isNativePlatform()) return false
  const cap = (globalThis as unknown as Record<string, unknown>)['Capacitor'] as { Plugins?: Record<string, unknown> } | undefined
  const raw = cap?.Plugins?.[LOCAL_NOTIFICATIONS_PLUGIN] as PluginTable | undefined
  if (!raw) throw new Error(`原生模式下没有拿到 ${LOCAL_NOTIFICATIONS_PLUGIN} 插件，端上闹钟排不出去`)
  attachLocalNotifications(raw)
  return true
}

/**
 * 每一次调用都从这里过：桥上查不到那个名字就当场中文拒绝。
 * 方法名用**字符串字面量**传（不是属性访问链），于是"引用了一枚不存在的方法"在单测里红在
 * 这一句中文上，而不是红在一个没人读得懂的 TypeError 上。
 */
function pluginCall(name: PluginMethod, arg?: unknown): Promise<unknown> {
  const fn = bridge?.[name]
  if (typeof fn !== 'function') {
    throw new Error(`${LOCAL_NOTIFICATIONS_PLUGIN} 插件里没有 ${name} 这一枚方法（这台设备上的桥不是 @capacitor/local-notifications 那一份，或版本不对）`)
  }
  return (fn as (a?: unknown) => Promise<unknown>).call(bridge, arg)
}

/** 权限的四种真实读数 + 浏览器里那第五种"这一格在本机不成立"。 */
export type PermissionRead = 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale' | 'unavailable'

/**
 * 认不出来的读数按「还没问过」处理（`PermissionState` 是第三方插件的字面量，它会加值）。
 * 判成 `denied` 是把未知说成坏消息，判成 `granted` 是把未知说成好消息 —— 两头都比"再问一次"贵。
 */
function asRead(value: unknown): PermissionRead {
  return value === 'granted' || value === 'denied' || value === 'prompt-with-rationale' || value === 'prompt'
    ? value
    : 'prompt'
}

/**
 * 屏幕上那一句（唯一来源，与 `PUSH_FAILURE_TEXT` 同一口径：界面只读这里，不各抄一份）。
 * 判据是"下一步做什么"：`prompt` 那一档给的是一下点击，`denied` 那一档给的是去系统里改。
 */
export const PERMISSION_TEXT: Record<PermissionRead, string> = {
  granted: '已允许：到点了这一条能在通知栏里弹出来',
  denied: '还没允许：到点了什么也不会弹，这一格得去系统设置里改',
  prompt: '还没允许：这台设备还没被问过，下面那一下就是去问它',
  'prompt-with-rationale': '还没允许：可以再问一次（系统会先看本站说明的理由）',
  unavailable: '这一屏是给装到手机上的应用用的，浏览器里读不到这一格',
}

/** 非原生时所有读数都是这一枚：一个请求都不发，也不假装读过。 */
const NOT_NATIVE: PermissionRead = 'unavailable'

/** 界面上"这一格到手了没有"的唯一判据（只有 `granted` 算到手，其余一律标出来并可再问一次）。 */
export function isGrantedRead(read: PermissionRead): boolean {
  return read === 'granted'
}

/** 通知权限的**读**（`checkPermissions`）。与下面那一枚分开：读一次状态不该把系统弹窗顶出来。 */
export async function readNotificationPermission(): Promise<PermissionRead> {
  if (!isNativePlatform()) return NOT_NATIVE
  const got = await pluginCall('checkPermissions')
  return asRead((got as { display?: unknown }).display)
}

/** 通知权限的**问**（`requestPermissions`）：只有用户那一下点击才走到这里。 */
export async function askNotificationPermission(): Promise<PermissionRead> {
  if (!isNativePlatform()) return NOT_NATIVE
  const got = await pluginCall('requestPermissions')
  return asRead((got as { display?: unknown }).display)
}

/**
 * 精确闹钟的**读**（`checkExactNotificationSetting`）。
 * 计划正文写的是 `canScheduleExactAlarms()` —— 那是 Android `AlarmManager` 的方法名，
 * 这个插件面上没有它（缺陷 D），界面上要的那一句"到底准不准时"由这里给。
 */
export async function readExactAlarmPermission(): Promise<PermissionRead> {
  if (!isNativePlatform()) return NOT_NATIVE
  const got = await pluginCall('checkExactNotificationSetting')
  return asRead((got as { exact_alarm?: unknown }).exact_alarm)
}

/** 精确闹钟的**去系统设置**那一跳（`changeExactNotificationSetting`；Android 12 之前它直接回 granted）。 */
export async function openExactAlarmSettings(): Promise<PermissionRead> {
  if (!isNativePlatform()) return NOT_NATIVE
  const got = await pluginCall('changeExactNotificationSetting')
  return asRead((got as { exact_alarm?: unknown }).exact_alarm)
}

/**
 * 这台设备上还压着多少条待发通知（`getPending`）。
 * 这一枚存在的理由是把"排程看起来在工作"变成读得出的数：界面上它只是个数，
 * 而排查时它是唯一能证明"闹钟真的落进了系统"的本机读数（设备侧的实证是 25b 那一刀）。
 */
export async function pendingAlarmCount(): Promise<number> {
  if (!isNativePlatform()) return 0
  const got = await pluginCall('getPending') as { notifications?: unknown }
  return Array.isArray(got?.notifications) ? got.notifications.length : 0
}

/** 差集之后的那一份结果（`ran: false` 只有一种原因：这台设备不是应用内）。 */
export interface AlarmSyncResult {
  ran: boolean
  scheduled: number[]
  cancelled: number[]
  reason?: string
}

/** 写进 `meta` 那一格的形状：去重 + 升序，让同一批排程两次落盘是同一串字节。 */
async function writeScheduledIds(adapter: StorageAdapter, ids: readonly number[]): Promise<void> {
  const value = JSON.stringify([...new Set(ids)].sort((a, b) => a - b))
  await adapter.put('meta', { key: META_KEYS.scheduled_reminders, value })
}

/** 读回那一份；形状认不出来就当"这台设备上什么都没排"（重排是幂等的，同一枚 id 只会覆盖自己）。 */
async function readScheduledIds(adapter: StorageAdapter): Promise<number[]> {
  const row = await adapter.get<MetaRow>('meta', META_KEYS.scheduled_reminders)
  if (row === undefined) return []
  try {
    const parsed: unknown = JSON.parse(row.value)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
  } catch {
    console.error('meta 里那一枚 scheduled_reminders 读不回来，这一轮按「设备上什么都没排」重排')
    return []
  }
}

/** 插件那侧的一行（`id` 必须是 `notification_id`，时刻必须是 core 给的那一枚 —— 见本文件纪律 ①）。 */
function toSchema(d: ScheduledReminder): {
  id: number
  title: string
  body: string
  schedule: { at: Date }
  extra: { reminder_id: string; task_id: string; key: string }
} {
  return {
    id: d.notification_id,
    title: d.title,
    body: '到点了，去看一眼这条任务',
    schedule: { at: new Date(d.remind_at) },
    // 带过去的是同一份投影里的三个标识：点通知落到哪条任务、去重表里那一行是哪一把键。
    extra: { reminder_id: d.id, task_id: d.task_id, key: d.key },
  }
}

/**
 * 排一次：与"上次已排的 id 集合"做差集 —— 只排新增、只取消已消失的（正文 Step 1 的那句话）。
 *
 * 三步的顺序是有意的：**取消 → 排程 → 写表**。写表排在最后是因为它是那一轮"成没成"的唯一凭据；
 * 中途抛出就不写，下一轮同一批 id 再排一次是幂等的（Android 那边同一枚 id 只会覆盖自己）。
 */
export async function syncScheduledAlarms(v: ReminderViewInput, opts: UpcomingOptions = {}): Promise<AlarmSyncResult> {
  if (!isNativePlatform()) return { ran: false, scheduled: [], cancelled: [], reason: '这一台设备不是应用内，闹钟不归本站管' }
  const adapter = currentAdapter()
  if (adapter === null) throw notReady()

  const due = upcomingReminders(v, opts)
  const dueIds = new Set(due.map((d) => d.notification_id))
  const previous = await readScheduledIds(adapter)
  const previousIds = new Set(previous)

  const toCancel = previous.filter((id) => !dueIds.has(id))
  const toSchedule = due.filter((d) => !previousIds.has(d.notification_id))

  if (toCancel.length > 0) await pluginCall('cancel', { notifications: toCancel.map((id) => ({ id })) })
  if (toSchedule.length > 0) await pluginCall('schedule', { notifications: toSchedule.map(toSchema) })

  // 剪集（缺陷 B 的那一步）：留在表里的只许是"上一次排过、这一次仍然该排"的那几枚，加上本次新增。
  // 去掉这一步（写成并集）的症状：已消失的 id 永远在表里，下一轮既再取消一次，也不会把改回来的那条重排。
  const stillPending = previous.filter((id) => dueIds.has(id))
  await writeScheduledIds(adapter, [...stillPending, ...toSchedule.map((d) => d.notification_id)])

  return { ran: true, scheduled: toSchedule.map((d) => d.notification_id), cancelled: toCancel }
}

/**
 * 把这台设备上本站排过的通知**全取消**（登出与注销收尾，R-P3-Y-3；Task 25c 交回的"发现但不动 #2"）。
 *
 * 受害者：`stillOurs()` 只保证"登出之后不再排、不再写"，**已经排进系统的那些一枚都不会动** ⇒
 * A 在这台手机上登出、B 登录之后，到点仍然弹出 A 的旧提醒。它与"小组件还显示 A 的今天"是同一个现场、
 * 同一次清理动作就能一起解决（`stores/session.ts` 的那两个落点），拆成两刀反而各多一次装配。
 *
 * 为什么是 `cancelAll()` 而不是按 `meta` 那一张表算差集逐枚 `cancel()`：那张表所在的整条库正被
 * `dropLocalDb()` 删掉（既有语义见 `session.test.ts` 的「signOut 三件都做成」，`meta.scheduled_reminders`
 * 跟着库一起归零，所以这里**不**再清一次、否则就是第二个口径），而系统里那些通知不会因为库没了就自己消失。
 * 非原生一次调用都不发生（纪律 ④ 那一道门，与写侧、与 `syncScheduledAlarms` 同一道）。
 */
export async function cancelAllAlarms(): Promise<boolean> {
  if (!isNativePlatform()) return false
  await pluginCall('cancelAll')
  return true
}
