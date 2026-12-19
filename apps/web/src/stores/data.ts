import { reactive, computed } from 'vue'
import {
  VALIDATORS, NOTIFIED_KEY_KEEP_MS, formatRepeatRule, nextOccurrence, parseRepeatRule, planReminders,
  pruneNotifiedKeys as staleNotifiedKeys, relativeOffsetOfReminderId, reminderAbsoluteId, reminderRelativeId,
  repeatOccurrenceId, taskTagId, upcomingReminders, uuidv7, META_KEYS,
  type AnyRow, type CalendarEvent, type List, type MetaRow, type NotifiedKeyRow, type Reminder, type ReminderPlan, type ReminderViewInput,
  type Row, type ScheduledReminder, type StorageAdapter, type SyncedTable, type SyncLogRow,
  type Tag, type Task, type TaskTag, type UpcomingOptions, type ViewInput,
} from '@tupor/core'
import { api, isPurgeResult, isTrashList, serverMessage } from '../lib/api.js'
// 端上闹钟（链尾那一刀，见文件末尾的 `setSyncRoundObserver`）：`lib/alarms.ts` 只 import `lib/db.js` 与
// `lib/secure-store.js`，不认识任何 store，所以这一条边不会把装配层绕成环。
import { syncScheduledAlarms } from '../lib/alarms.js'
// 小组件那份快照（链尾的最后一刀，见文件末尾）：`lib/widget-snapshot.ts` 不认识任何 store，
// 这一条边也不会把装配层绕成环。原生门在那一层里（`isNativePlatform()`），这里不补第二道。
import { writeWidgetSnapshot } from '../lib/widget-snapshot.js'
import { drainShareOutbox } from '../lib/share-outbox.js'
import { pullSystemEvents } from '../lib/calendar-sync.js'
import { desktopFacade, type DesktopScheduleItem } from '../lib/native.js'
import { currentAdapter, currentUserId, ensureAdapter, nextStamp } from '../lib/db.js'
import type { ImportPlan } from '../lib/importplan.js'
import { requireUser, requireUserId, userTimezone } from './session.js'
import { engine, setSyncRoundObserver, takeCompactedAt } from './sync.js'

/**
 * 本地优先的数据装配层：界面（Task 24+ 的视图）与 IndexedDB 之间的唯一数据入口。
 *
 * 四条纪律，逐条都有用例守着（`apps/web/test/data.test.ts`）：
 * - **校验 → 写入 → 就地合并 → 通知引擎**，写入路径一次都不许全表 `reload()`（R33-9：
 *   `QUOTA.tasks = 20000`，`tx.all` 全表读 × 每次交互会把界面当场做卡）。`reload()` 只在
 *   `bootstrap()` 与一轮同步结束（`onStatus` 的 `syncing` 由真变假）之后调用 —— 而"一轮结束"这件事
 *   只有 `stores/sync.ts` 那一份判据，文件末尾那条链是它唯一的消费者（链尾那一刀排端上闹钟，
 *   由 `apps/web/test/round-end-alarms.test.ts` 钉"必须排在重读之后"）。
 * - **删除交给实现盖墓碑戳**（`adapter.delete` / `Tx.del`，core 契约 R6），**更新类走 `nextStamp`**
 *   （R33-4）。手搓 `deleted_at: Date.now()` 会同时弄坏「时钟落后的设备」和「删完立刻恢复」。
 * - **时钟只有一个源**（R33-8）：`state.now` 与所有写入戳都来自 `clock()`，`setClock()` 是注入接缝。
 * - **清空回收站只打服务器**（R33-5）：服务器物理删完，本地墓碑留在库里但退出待推送队列。
 */

const DEFAULT_LIST_COLOR = '#2563eb'
const DEFAULT_TAG_COLOR = '#7c3aed'
/** 同级排序的步长：留够中间插动的空间，拖拽排序不需要重写整张表。 */
const SORT_STEP = 1024

/**
 * `state` 装视图要读的**六张**同步表 —— 与 core 的 `SYNCED_TABLES` 一一对应，一张不缺。
 *
 * `reminders` 从 P3 批1 起住在这里（spec §6.0 订正的那条旧判断：表、列白名单、校验、同步、索引
 * 全都在，缺的从来只是"没有任何一处界面写它"）。这个联合类型就是装载的门：
 * `allOf()` 按它取值，少写一档连编译都过不了。
 *
 * `calendarEvents` 从 2026-12-16 起住在这里（CalDAV / Nextcloud 日程）。**桶名是驼峰**
 * （`calendarEvents` 而不是 `calendar_events`）：`state` 的其它桶都是驼峰的，混一个下划线进来
 * 只会让视图侧记错。表名与桶名的映射只在本文件这一处。
 *
 * 本地表 `notified_keys` **永远不许**出现在这里：「这一条我响过没有」是每台设备各自的事实
 * （spec §6.2 R-P3-4），进了视图读面就等于进了 push 负载 —— 那条边界由 core 的契约用例守着，
 * 这里由 `reminders.test.ts` 再钉一次。
 */
type StateTable = 'tasks' | 'lists' | 'tags' | 'task_tags' | 'reminders' | 'calendar_events'

export const state = reactive<{
  tasks: Task[]
  lists: List[]
  tags: Tag[]
  taskTags: TaskTag[]
  reminders: Reminder[]
  calendarEvents: CalendarEvent[]
  now: number
  tz: string
}>({ tasks: [], lists: [], tags: [], taskTags: [], reminders: [], calendarEvents: [], now: 0, tz: 'UTC' })

/**
 * 写入戳与 `state.now` 的唯一来源。默认墙上时钟；测试与宿主经 `setClock` 注入（R33-8）。
 *
 * 唯一的例外是删除：墓碑三个戳由存储实现自己盖（core 契约 R6 的实现位置就在 `delete` / `Tx.del` 里），
 * 而 core 是冻结契约，`idb.ts` / `sqlite.ts` 里没有注入时钟的形参 —— 所以删除那一格的时间戳
 * **不**跟着这里的 `clock` 走。装配层的应对是不去猜它，写完把那一行读回来（见 `refreshInto`）。
 */
let clock: () => number = Date.now

/** 测试专用接缝：`state.now` 与所有写入戳同源，视图用例测的才不会是挂钟运气。 */
export function setClock(fn: () => number): void {
  clock = fn
}

/** `reload()` 的调用计数（R33-9 的可验证接缝）：用例断「九次写入之后这一格没动」。 */
export const reloadCounter: { calls: number } = { calls: 0 }

const isTomb = (row: { deleted_at: number | null }): boolean => row.deleted_at !== null

async function db(): Promise<StorageAdapter> {
  const held = currentAdapter()
  if (held) return held
  // 已登录但连接没打开 → 打开它；未登录 → `requireUserId()` 抛那句中文（spec §5：未登录没有本地库）。
  return ensureAdapter(requireUserId())
}

/**
 * 全表读只在 `Tx` 句柄上有（`StorageAdapter` 的六个数据入口里没有第七种）；
 * `_seq` 从 1 起，所以 `byIndex('_seq', 0)` 是空集 —— 这两点是 Task 6 契约的直接后果。
 */
async function allOf<T extends AnyRow>(a: StorageAdapter, table: StateTable): Promise<T[]> {
  return a.tx((t) => t.all<T>(table))
}

/** 就地合并：找到同 id 那一格替换，没有就收到队尾。排序交给视图层（`views.ts` 的 `sortTasks`）。 */
function upsert<T extends { id: string }>(bucket: T[], row: T): void {
  const at = bucket.findIndex((x) => x.id === row.id)
  if (at === -1) bucket.push(row)
  else bucket.splice(at, 1, row)
}

/** 把库里那一行读回 `state`（删除类写完要用：墓碑戳由实现盖，本地不许自己猜）。 */
async function refreshInto<T extends Row>(table: SyncedTable, bucket: T[], ids: string[]): Promise<void> {
  if (!ids.length) return
  const a = await db()
  for (const id of ids) {
    const stored = await a.get<T>(table, id)
    if (stored) upsert(bucket, stored)
  }
}

export async function reload(): Promise<void> {
  reloadCounter.calls += 1
  const a = await db()
  const [tasks, lists, tags, taskTags, reminders, calendarEvents] = await Promise.all([
    allOf<Task>(a, 'tasks'), allOf<List>(a, 'lists'), allOf<Tag>(a, 'tags'), allOf<TaskTag>(a, 'task_tags'),
    allOf<Reminder>(a, 'reminders'), allOf<CalendarEvent>(a, 'calendar_events'),
  ])
  state.tasks = tasks
  state.lists = lists
  state.tags = tags
  state.taskTags = taskTags
  state.reminders = reminders
  state.calendarEvents = calendarEvents
  state.now = clock()
  // 时区是显示用的元数据：身份在就拿身份的，拿不到就保持上一次看到的（见 session.ts 的 userTimezone）。
  state.tz = userTimezone()
}

export function input(): ViewInput {
  return { tasks: state.tasks, lists: state.lists, tags: state.tags, taskTags: state.taskTags, now: state.now, tz: state.tz }
}

/**
 * 排程与徽章共用的那份输入：`ViewInput` + `reminders`（core 的 `upcomingReminders` 吃的就是这个形状，
 * `ViewInput` 本身是冻结契约，不含提醒 —— 所以这里加一层而不是去改它）。
 */
export function reminderInput(): ReminderViewInput {
  return { ...input(), reminders: state.reminders }
}

/**
 * 本机「接下来该响的提醒」，判据只有 core 那一份（窗口含下界不含上界、已完成与墓碑一律不排、
 * `delivered_at` 不参与筛选）。批4 的闹钟与 Task 16 的尽力而为排程读的都是这一格。
 */
export function scheduledReminders(opts: UpcomingOptions = {}): ScheduledReminder[] {
  return upcomingReminders(reminderInput(), opts)
}

/**
 * 桌面通知排期的纯投影（P2 Task 13）：把 core 的 `upcomingReminders` 交成主进程要的那份形状。
 *
 * 两道过滤都只在这里：
 * - **已响过的不再排** —— `notified_keys` 是每台设备各自的事实（R-P3-4），表里有的都跳过；
 * - 副标题直接用任务标题：主进程不许自己拼"提前几分钟"那类文案（那是第三份真相）。
 */
export function planDesktopSchedule(
  scheduled: readonly ScheduledReminder[],
  notified: ReadonlySet<string>,
): DesktopScheduleItem[] {
  return scheduled
    .filter((s) => !notified.has(s.key))
    .map((s) => ({ key: s.key, at: s.remind_at, title: s.title, body: '提醒：' + s.title, taskId: s.task_id }))
}

/**
 * 把"接下来该响的提醒"整份交给桌面主进程（全量替换语义）。
 *
 * 非桌面壳一次调用都不发生（`scheduleReminders` 缺席）；库没立起来（未登录/正在登出）返回 0 而不是抛：
 * 这条链跑在同步轮末，抛出去会变成没人接的 rejection（与链上其余几刀同一口径）。
 */
export async function syncDesktopReminders(): Promise<number> {
  const facade = desktopFacade()
  if (facade?.scheduleReminders === undefined) return 0
  const a = currentAdapter()
  if (a === null) return 0
  const rows = await a.tx((t) => t.all<NotifiedKeyRow>('notified_keys'))
  const items = planDesktopSchedule(scheduledReminders(), new Set(rows.map((r) => r.key)))
  facade.scheduleReminders(items)
  return items.length
}

/** 主进程回执一股"这一条已经响过"：写本地表 `notified_keys`（去重只认这里）。 */
export async function markReminderNotified(key: string, at: number = clock()): Promise<void> {
  const a = await db()
  await a.put('notified_keys', { key, at })
}

/** 某任务当前躺在视图里的活提醒，按 `remind_at` 升序 —— 编辑器那一行一条就照这个顺序画。 */
export function remindersOfTask(taskId: string): Reminder[] {
  return state.reminders
    .filter((r) => r.task_id === taskId && r.deleted_at === null)
    .sort((x, y) => x.remind_at - y.remind_at || (x.id < y.id ? -1 : 1))
}

/**
 * 「还欠着没响」的按任务计数，徽章与侧栏读的是这一份而不是自己再数一遍。
 *
 * 两条口径要写清楚，因为它们各自有受害者：
 * - 排程判据取自 core 的 `upcomingReminders`（含"任务已完成/在回收站/提醒是墓碑"三道过滤），
 *   窗口之外的那条今天排不上队，所以也不给徽章 —— 一枚不会兑现的铃铛就是骗人。
 * - 在这里额外滤掉 `delivered_at`：spec §7.3 把它降级成"给界面看的提示性字段"，
 *   排程不许看它（每台设备各自记的事住在 `notified_keys`），而**徽章**必须看它，
 *   否则响过的那条还挂着铃铛，用户以为还要提醒它。
 *
 * 用 `computed` 而不是函数：`TaskRow` 每行都要读一次，直算就是 O(任务 × 提醒) 每次渲染
 * （R33-9 拦的就是这类"界面当场做卡"）；跟着 `state` 走的话，一轮重读或一次走针才重算一遍。
 */
const pendingByTask = computed<Map<string, number>>(() => {
  const delivered = new Set(state.reminders.filter((r) => r.delivered_at !== null).map((r) => r.id))
  const counts = new Map<string, number>()
  for (const s of scheduledReminders({ nowMs: state.now })) {
    if (delivered.has(s.id)) continue
    counts.set(s.task_id, (counts.get(s.task_id) ?? 0) + 1)
  }
  return counts
})

/** 那一枚徽章上的数字：0 就是"不响铃"，TaskRow 的 `v-if` 直接靠它合上这一格。 */
export function unreadReminderCount(taskId: string): number {
  return pendingByTask.value.get(taskId) ?? 0
}

/** 装载：先把这条身份的连接立起来，再整表读一次（此后写入一律就地合并）。 */
export async function bootstrap(userId: string): Promise<void> {
  if (requireUserId() !== userId) throw new Error('身份与本地库不一致，请重新登录')
  state.tz = requireUser().timezone
  await ensureAdapter(userId)
  await reload()
}

/** 单行读：`Tx` / 适配器本来就是 `<T extends AnyRow>` 泛型入口，这里只做透传，不做类型蒙混（R33-2）。 */
export async function byId<T extends AnyRow>(table: SyncedTable, id: string): Promise<T | undefined> {
  const a = await db()
  return a.get<T>(table, id)
}

/**
 * 同步日志：本地专用表 `sync_log`（`packages/core/src/columns.ts:6` 的 `LOCAL_ONLY_TABLES`）里
 * 最近 `limit` 条，按 `at` 倒序。写它的是同步引擎（`sync/engine.ts` 的 `log` / `recordRoundError`），
 * 记账本身不标脏、不参与同步，所以永远不会被推上服务器。
 *
 * 三条口径：
 * - 读法只有 `tx((t) => t.all())` + 排序 + 截断**这一种**（R41-6②）：契约的六个数据入口里没有
 *   "按索引倒序取前 N"（`byIndex` 只吃精确值，`schema.ts:91` 那条 `idx_sync_log_at` 在这里帮不上忙），
 *   也不许为它加第七种入口（Task 6 契约原话、`adapter.ts:26-29` 写着同一句）。
 * - `limit` 必须**在这里**生效而不是在界面筛掉（R41-6①）：这张表会涨到几万行 —— 引擎撞一次
 *   `blocked:'invalid'` 就给批里每行各记一条（最多 500），切一次窗口再来一轮。全表交给界面
 *   就是自己把设置页做卡。
 * - 库没打开时 `db()` 抛那句「本地数据库尚未就绪」，由界面接住显示出来：未登录没有本地库（spec §5）。
 */
export async function readSyncLog(limit: number): Promise<SyncLogRow[]> {
  const a = await db()
  const rows = await a.tx((t) => t.all<SyncLogRow>('sync_log'))
  return rows.sort((x, y) => y.at - x.at).slice(0, limit)
}

/**
 * `sync_log` 的保留上限。上面那句「这张表会涨到几万行」是现状不是假设：引擎每一次冲突、
 * 每一行被拒、每一轮异常都追加一行，而这张本地表从不被清理 —— 界面只看最近 20 条，
 * 读法却是把整张表读进内存再排（契约不许加第七种入口）。把表钉在 O(上限) 之后，
 * 那条全表读才真正不再是隐患；上限取 1000 的理由是「一次 `blocked:'invalid'` 的整批（≤500）
 * 不该把同一轮别的记账挤掉」，不是随便一个整数。
 *
 * 三条口径：
 * - **住在装配层，core 一字不动**：用的全是契约里已有的 `tx.all` 与 `delete`
 *   （本地表是物理删，`sqlite.ts:351-357` 与 IDB 侧同一条）。`packages/core/**` 自 M3 起是冻结契约。
 * - **按 `at` 裁，`at` 相同再按 `id` 裁**：`tx.all()` 在 IDB 侧按 key 序返回、在 SQLite 侧按扫描序返回，
 *   两端给的数组顺序本来就不同，只按 `at` 排（`sort` 是稳定的）就成了"裁掉谁看哪一端在跑"。
 *   这里的按 id 不是"更晚写入"（`uuidv7` 同一毫秒内是随机位），要的就是那一份跨端确定性。
 *   不借 `_seq` 是因为 `SyncLogRow` 的类型里没有那一列。
 * - **逐行走公开 `delete`，不在同一笔 `tx` 里删完**：老库首次裁剪可能有几万行要删，
 *   一笔事务会占住实例队列那个槽（契约 R1），把同步引擎与界面写入一起卡住；逐行删每两行之间
 *   都放槽。代价是中途失败可能删了一半 —— 下一轮还会再试（同一判据、幂等），
 *   最坏是少几条诊断日志，不值得为它换一次秒级的写锁。
 *
 * 返回删掉的行数；没超限返回 0。失败原样交回调用方 —— 留痕与重试的口径由调用点定。
 *
 * 变异台账里记一句实话：那句 `if (rows.length <= keep) return 0` 是**等价变异**（摘掉它 37 条全绿），
 * 因为 `slice(keep)` 本来就给出空尾巴 —— 留着它只为省掉一次排序与一次切片，不许把它当成判据。
 */
export const SYNC_LOG_KEEP = 1000

export async function trimSyncLog(keep: number = SYNC_LOG_KEEP): Promise<number> {
  const a = await db()
  const rows = await a.tx((t) => t.all<SyncLogRow>('sync_log'))
  if (rows.length <= keep) return 0
  const doomed = rows
    .sort((x, y) => y.at - x.at || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0))
    .slice(keep)
  for (const row of doomed) await a.delete('sync_log', row.id)
  return doomed.length
}

/**
 * 弹窗去重表的 30 天清理（spec §6.2 那一格「快照压缩时顺带删 `at` 早于 30 天的键」）。
 * 哪些键该走、边界含不含、`at` 不是数字的脏行、`at` 在未来的那一行 —— 判据全部在 core 的
 * `pruneNotifiedKeys` 里（`packages/core/src/reminder.ts`），这里只负责"读出来 → 逐行删 → 报数"。
 *
 * 三条口径，逐条都别改：
 * - **入口在装配层，不在 `storage/queue.ts`、也不在 `sync/engine.ts`**：`_seq` 的快照压缩
 *   （`SNAPSHOT_COMPACT_AT`，触发点 `sync/engine.ts`）只往 `meta` 写一个戳、一行都不删，
 *   而且 IDB 侧跑不了 `DELETE FROM`；本仓两端都走得通的先例就是上面那条 `trimSyncLog`
 *   （全表读 + 公开 `delete` 逐行删，本地表是物理删）。
 * - **与快照压缩谁先谁后**：同一轮里的顺序是 重读视图 → 裁 `sync_log` → 清 `notified_keys`
 *   （见文件末尾那个 observer）。清理排在最后：它与前两件事没有数据依赖，但"界面先看到新数据"
 *   必须排在"删东西"之前，这样删失败那一轮用户看到的仍是完整的一份。core 的 `_seq` 压缩戳
 *   由引擎在自己的那一轮里写，与本文件这两刀不在同一个事务，也不需要。
 * - **失败只留痕、下一轮再来**：判据幂等（按 `at` 与 30 天线算，删过的不会再出现），
 *   最坏是这张本地表这一轮没瘦身。
 *
 * 返回删掉的键数（没得删返回 0）。没身份时 `db()` 抛那句中文，由调用点接住。
 */
export async function pruneNotifiedKeys(nowMs: number = clock(), keepMs: number = NOTIFIED_KEY_KEEP_MS): Promise<number> {
  const a = await db()
  const rows = await a.tx((t) => t.all<NotifiedKeyRow>('notified_keys'))
  const doomed = staleNotifiedKeys(rows, nowMs, keepMs)
  for (const key of doomed) await a.delete('notified_keys', key)
  return doomed.length
}

/**
 * 两次快照压缩之间的最小间距。引擎在 dirty 总数越过 `SNAPSHOT_COMPACT_AT` 的那一轮成功收尾时发
 * `onCompacted(at)`，而一轮大同步之后的每一次写通知都可能再触发一轮越线（`pushAll` 对满批
 * 无条件多批推平，所以"越线"这件事在一段时间内会反复发生）；没有这道间距，压缩就会每一轮跑一遍。
 */
export const SNAPSHOT_COMPACT_MIN_GAP_MS = 6 * 3600_000

/** 上一次快照压缩的时刻（`meta.last_snapshot_compaction`）；没压过返回 null。 */
export async function lastSnapshotCompaction(): Promise<number | null> {
  const a = await db()
  const row = await a.get<MetaRow>('meta', META_KEYS.last_snapshot_compaction)
  const n = row ? Number(row.value) : NaN
  return Number.isFinite(n) ? n : null
}

/**
 * 快照压缩（spec §6 那一格"dirty 超 5000 触发"）在 Web/桌面端的落地：引擎发出 `onCompacted(at)`
 * 的那一轮轮末执行，顺序固定为 **裁 `sync_log` → 清 `notified_keys` → 写戳**。
 *
 * 三条口径：
 * - **间距门在前**：`at - 上次 < SNAPSHOT_COMPACT_MIN_GAP_MS` 直接返回 `skipped`，一行都不动、戳也不动。
 *   判据放在读戳之后而不是信步写回一个更早的值，是为了让"上次压缩"始终是**真发生过**的那一次。
 * - **失败不写戳**：两刀里任何一刀抛错，戳原样不动 —— 下一轮越线时这一刀会重跑（两刀的判据都幂等）。
 *   调用点接住异常只留痕（见文件末尾的轮末链）。
 * - **压的是什么**：`sync_log` 钉回 `SYNC_LOG_KEEP` 条（与轮末链里那刀同一函数、同一上限 —— 这里多裁
 *   一次是冗余但无害，真正只在这里发生的只有 `notified_keys` 的 30 天清理与那枚戳）。
 */
export async function compactLocalTables(at: number): Promise<{ compacted: boolean; removed: { syncLog: number; notifiedKeys: number } }> {
  const previous = await lastSnapshotCompaction()
  if (previous !== null && at - previous < SNAPSHOT_COMPACT_MIN_GAP_MS) {
    return { compacted: false, removed: { syncLog: 0, notifiedKeys: 0 } }
  }
  const syncLog = await trimSyncLog()
  const notifiedKeys = await pruneNotifiedKeys(at)
  const a = await db()
  await a.put('meta', { key: META_KEYS.last_snapshot_compaction, value: String(at) })
  return { compacted: true, removed: { syncLog, notifiedKeys } }
}

/**
 * 校验 → 落库 → 就地合并 → 通知引擎。
 *
 * `VALIDATORS` 交回的是**规范化后的那一行**（去 `<>`、trim、长度截断、字段兜底），落库的是它，
 * 合并进 `state` 的则是落库之后从库里读回来的那一行 —— 于是界面看到的与服务器迟早收到的同一个形状。
 */
async function commit<T extends Row>(table: SyncedTable, row: T, bucket: T[]): Promise<T> {
  const a = await db()
  const checked = VALIDATORS[table](row)
  if (!checked.ok) throw new Error(checked.errors.join('；'))
  await a.put(table, checked.value)
  const stored = (await a.get<T>(table, checked.value.id)) ?? row
  upsert(bucket, stored)
  engine()?.notifyLocalWrite()
  return stored
}

export async function addList(name: string, opts?: { archivedAt?: number }): Promise<List> {
  const at = clock()
  const max = state.lists.reduce((m, l) => Math.max(m, l.sort_order), 0)
  const row: List = {
    id: uuidv7(at), user_id: requireUserId(), name, color: DEFAULT_LIST_COLOR, icon: 'list',
    sort_order: max + SORT_STEP, archived_at: opts?.archivedAt ?? null, rev: 0, client_updated_at: at, updated_at: at, deleted_at: null,
  }
  return commit('lists', row, state.lists)
}

/**
 * 收集箱那条清单的**默认名**，只在装配层自己建那一条时用一次（R39-13）。
 *
 * 它不是找那条清单的钥匙：`ListManager`（Task 29）把重命名与归档/取消归档两个按钮交给了用户，
 * 拿名字当判据的话，用户把那条清单改成「收件盒」或取消归档，下一次 `ensureInboxList()` 就再建一条 ——
 * `lists` 没有唯一约束、服务器也不合并，界面上凭空多出一个「收集箱」。所以认载体只看「归档 + 未删」。
 */
const INBOX_LIST_NAME = '收集箱'

/**
 * 收集箱的载体：**任意一条**归档且没进回收站的清单（R39-13），没建过就没有。
 *
 * 判据里没有名字，与 core 的口径本来就一致：`inboxTasks` 收的是「`list_id` 不在未归档未删除清单集合里的
 * 根任务」（`packages/core/src/views.ts:63-70`），从来没有按名字挑过一条清单。
 *
 * 一条必须写明的后果（是 core 已定义的语义，不是这里新增的行为）：用户自己归档一条清单，
 * 那条清单就成了收集箱的载体 —— 归档清单里的任务本来就按「无归属」回收集箱。
 * 数组顺序里第一条归档清单胜出（`state.lists` 是就地合并维护的插入序，不含随机性）。
 */
const inboxRow = (): List | undefined =>
  state.lists.find((l) => l.archived_at !== null && l.deleted_at === null)

/** 收集箱清单的 id；还没建过（视图刚刚挂上、`ensureInboxList()` 在途）时是空串。 */
export function inboxListId(): string {
  return inboxRow()?.id ?? ''
}

/**
 * 落点还没建好时给用户的**唯一一句**话（R45-1）。
 *
 * 它住在装配层而不是某一座视图里，因为「收集箱载体清单还没建好」这一格同时出现在收集箱与今日两屏
 * （今日的快速添加落的也是这条清单，R38-3）。两处各写一份迟早写出两种说法，而这一句的判据
 * （`inboxListId()` 是空串）本来就只有这一个来源。
 */
export const INBOX_PENDING_NOTE = '正在准备收集箱…'

/**
 * 找 / 建收集箱那条**归档**清单（R38-3）：按需调用，不在 `bootstrap()` 里无条件建。
 *
 * 「归档」是这条裁决的全部内容。core 的口径是 `inboxTasks` = 「`list_id` 不在**未归档未删除**清单集合里的
 * 根任务」（`packages/core/src/views.ts:63-70`，注释原话「归档与墓碑清单都不算有归属：里面的任务在用户
 * 眼里就是没处放，回收集箱」）。所以把默认清单建成活跃的，用户在「收集箱」标题下敲回车，那条任务立刻
 * 从这一屏消失；建成归档的，它永远留在这一屏。
 *
 * 也不在装载时无条件建（正文那句 `if (state.lists.length === 0) await addList('收集箱')`）：
 * ① 用户把清单删干净之后，下次打开又长回一条；② 两台设备各自首装会各建一条同名清单
 * （lists 没有唯一约束，服务器不会合并）。
 */
export async function ensureInboxList(): Promise<List> {
  const found = inboxRow()
  if (found) return found
  // 一次写入：`archived_at` 跟着创建那一笔落库。"建完再 patch 一次"是两笔写入，
  // 第二笔的 `nextStamp` 会把两个更新戳抬到 `archived_at` 之后，白多一次写放大。
  return addList(INBOX_LIST_NAME, { archivedAt: clock() })
}

export async function patchList(id: string, patch: Partial<List>): Promise<void> {
  const cur = state.lists.find((l) => l.id === id)
  if (!cur) throw new Error('清单不存在')
  // 墓碑不设防就会把编辑静默写在一条已删除的行上：用户看不见、也不报错，而 bump 上去的戳
  // 反而让"删除"在别的设备上更晚被覆盖（Task 27 复核点名的那一格）。恢复走 restoreTask / 重新 addList。
  if (isTomb(cur)) throw new Error('清单已在回收站里，先恢复再编辑')
  const at = nextStamp(cur, clock)
  await commit('lists', { ...cur, ...patch, id: cur.id, user_id: cur.user_id, rev: cur.rev, client_updated_at: at, updated_at: at }, state.lists)
}

/** 删清单：清单本身进墓碑，里面活着的任务一起进回收站（恢复时按任务逐条恢复）。 */
export async function removeList(id: string): Promise<void> {
  const cur = state.lists.find((l) => l.id === id)
  if (!cur) return
  const a = await db()
  const taskIds = state.tasks.filter((t) => t.list_id === id && !isTomb(t)).map((t) => t.id)
  // R33-4①：删除一律走实现（`adapter.delete` 里那份 R6 的 `Math.max(墙上时钟, prev + 1)`）。
  await a.delete('lists', id)
  for (const taskId of taskIds) await a.delete('tasks', taskId)
  await refreshInto('lists', state.lists, [id])
  await refreshInto('tasks', state.tasks, taskIds)
  engine()?.notifyLocalWrite()
}

export interface NewTaskInput {
  title: string
  list_id: string
  parent_id?: string | null
  due_at?: number | null
  priority?: 0 | 1 | 2 | 3 | 4
  note?: string
  all_day?: boolean
  /** `every:<间隔>:<d|w|m|y>` 的规范形；给了规则就必须给截止日（core 的 `validateTask` 判红，界面不许绕过）。 */
  repeat_rule?: string | null
}

export async function addTask(p: NewTaskInput): Promise<Task> {
  const at = clock()
  const max = state.tasks.reduce((m, t) => Math.max(m, t.sort_order), 0)
  const repeat_rule = p.repeat_rule ?? null
  const row: Task = {
    id: uuidv7(at), user_id: requireUserId(), list_id: p.list_id, parent_id: p.parent_id ?? null,
    title: p.title, note: p.note ?? '', due_at: p.due_at ?? null, all_day: p.all_day ?? true,
    priority: p.priority ?? 0, done_at: null, sort_order: max + SORT_STEP,
    // 锚点 = 第一次发生的截止日，整条链常数（`repeat.ts` 的月/年钳位从它取，不是从上一次发生取）。
    repeat_rule, repeat_from: repeat_rule === null ? null : p.due_at ?? null,
    rev: 0, client_updated_at: at, updated_at: at, deleted_at: null,
  }
  return commit('tasks', row, state.tasks)
}

export async function patchTask(id: string, patch: Partial<Task>): Promise<void> {
  const cur = state.tasks.find((t) => t.id === id)
  if (!cur) throw new Error('任务不存在')
  // 与 `patchList` 同一条：编辑器开着时那一行被删掉（本机或别的设备），随后的编辑不许静默落在墓碑上。
  if (isTomb(cur)) throw new Error('任务已在回收站里，先恢复再编辑')
  const at = nextStamp(cur, clock)
  await commit('tasks', { ...cur, ...patch, id: cur.id, user_id: cur.user_id, rev: cur.rev, client_updated_at: at, updated_at: at }, state.tasks)
  // **改期联动只有 core 那一份判据**（spec §6.1：相对型跟着截止日重算、绝对型一字不动）。
  // 只有截止日真的变了那一跳才去重算：一次改标题不该把提醒的 LWW 戳抬一遍。
  // 重算失败不许把截止日的保存一起做失败 —— 与 `spawnNextOccurrence` 同一条理由，
  // 而且 `setTaskReminders` 已经把中文原因放进取件队列，编辑器那一格会去拿（不许静默）。
  const nextDue = 'due_at' in patch ? patch.due_at ?? null : cur.due_at
  if (nextDue !== cur.due_at) {
    try {
      await rescheduleTaskReminders(id)
    } catch (e: unknown) {
      console.error('提醒没能跟着截止日重算（任务那一改已照常保存，下一轮还会再试）：', e)
    }
  }
}

export async function toggleTask(id: string): Promise<void> {
  const cur = state.tasks.find((t) => t.id === id)
  if (!cur) return
  const completing = cur.done_at === null
  const patch: Partial<Task> = { done_at: completing ? clock() : null }
  // **存量脏规则会在勾选之外再造一格死锁**：`patchTask` 走的是整行校验，收紧之后的 `validateTask`
  // 会拒绝 `repeat_rule: 'daily'`（或有规则却没截止日）那一行 —— 于是用户连"勾掉它"都做不到，
  // 那一行永远留在列表里。所以这一跳顺手把读不懂的规则清掉（不新增任何写入，就是同一笔 patch 的两个字段）：
  // 这一次勾选算数，规则与锚点归 null，界面上 ↻ 那一格随之合上（`repeatRuleLabel` 给空串）。
  // 丢掉的只有一条从来就读不懂的规则，不是任务本身。
  if (needsRepeatRepair(cur)) {
    patch.repeat_rule = null
    patch.repeat_from = null
    console.warn(`任务 ${id} 的重复规则读不懂（${String(cur.repeat_rule)}），这次勾选已把它清掉；要恢复请重新设一次。`)
  }
  await patchTask(id, patch)
  // 只有"勾上"那一跳才生下一次；取消勾不生成（否则用户每反悔一次就多一条任务），
  // 已生成的那一条也不撤 —— 它是一条真任务，用户要它消失就自己去删（回收站 30 天就是撤销路径）。
  if (completing) await spawnNextOccurrence(cur)
}

/** 这一行的重复配对是不是已经读不懂了（收紧校验之前的存量行，或规则与截止日不同步的行）。 */
const needsRepeatRepair = (t: Task): boolean =>
  t.repeat_rule !== null && (parseRepeatRule(t.repeat_rule) === null || t.due_at === null)

/**
 * 重复任务：勾掉这一次，排出自已的下一次（specs/2026-10-03 §4）。
 *
 * 四条口径，逐条都有用例守着：
 * - **生成新行而不是就地滚日期**：就地滚就没有「今天做过」那一格，用户勾完看见任务还在原地，
 *   只会以为没点上；生成新行时这一次留在 `completedToday`，下一次按自己的截止日进今日屏。
 * - **id 是名字派生的**（core 的 `repeatOccurrenceId`）：两台设备在一轮同步之前各自勾掉同一次，
 *   两边算出的 id 逐字相同 → LWW 收敛成一条。用随机 id 的现场是「每次双设备操作都凭空多一条重复任务」，
 *   而 spec §5 的 LWW 是整行的，认不了"内容相同的两行"。
 * - **幂等**：同 id 那一格已经在库里（活着的或已被删进回收站的）→ 本次不再生成。「取消勾选再勾回来」
 *   撞的是同一次发生，重新生成要么会把用户已经做完的下一次复活成未完成，要么会把用户删掉的那一条
 *   从回收站里拽回来 —— 两种都是改写用户的决定。
 * - **失败不许把勾选一起做失败**：这一格是勾选之后的附加写入，抛出去就变成 TaskRow 里一句
 *   没人接的 rejection（那颗勾选框看上去就是坏的）。落日志、让下一次自己再来一遍。
 *
 * 继承的：标题 / 备注 / 清单 / 优先级 / 全天标记 / 标签（逐条重打，走同一份复合键所以同样可收敛）/
 * 规则与锚点。不继承的：子任务（"下一次"该挂在哪棵父树下没有答案，规则本来就只开给根任务）与提醒
 * （P1 的提醒没有下发通道，README §2 已披露）。
 */
async function spawnNextOccurrence(prev: Task): Promise<void> {
  const raw = prev.repeat_rule
  if (raw === null) return
  const rule = parseRepeatRule(raw)
  // 读不懂的规则（收紧校验之前存进库的老行）照旧完成这一次、不排下一次：
  // 一次勾选失败比「这条重复任务的规则读不懂」糟得多。
  if (rule === null || prev.due_at === null) return
  const anchor = prev.repeat_from ?? prev.due_at
  const due_at = nextOccurrence({ anchor, rule, tz: state.tz, after: Math.max(prev.due_at, clock()) })
  const id = repeatOccurrenceId(prev.id, due_at)
  // 同一次发生已经有那一格（活着的或已被用户删进回收站的）→ 本次不再生成。
  // 两条各自挡住的现场：① 用户已经把"下一次"做完了，父任务反悔再勾会把它盖回未完成；
  // ② 用户删掉了"下一次"，反悔再勾会把它从回收站里复活。两种都是把用户的决定改写了。
  // （墓碑也算：`state.tasks` 是整表读回来的，那一格一直在这儿。）
  if (state.tasks.some((t) => t.id === id)) return
  try {
    const at = clock()
    const max = state.tasks.reduce((m, t) => Math.max(m, t.sort_order), 0)
    // 逐字段列出来而不是 `...prev`：`prev` 带着 `_dirty`/`_seq`/`rev`/三个戳，
    // 那些都由这一笔写入与存储层重新盖（core 契约 R6），拿旧行的值混进来就是第二份真相。
    const row: Task = {
      id, user_id: requireUserId(), list_id: prev.list_id, parent_id: null,
      title: prev.title, note: prev.note, due_at, all_day: prev.all_day, priority: prev.priority,
      done_at: null, sort_order: max + SORT_STEP,
      repeat_rule: formatRepeatRule(rule), repeat_from: anchor,
      rev: 0, client_updated_at: at, updated_at: at, deleted_at: null,
    }
    await commit('tasks', row, state.tasks)
    for (const link of state.taskTags.filter((x) => x.task_id === prev.id && x.deleted_at === null)) {
      await attachTag(id, link.tag_id)
    }
  } catch (e: unknown) {
    console.error('重复任务的下一次没能排出来（这一次勾选已照常保存，下一轮还会再试）：', e)
  }
}

/** 删除 = 写墓碑（spec §5）。子任务一起进回收站，恢复时整枝回来。 */
export async function removeTask(id: string): Promise<void> {
  const targets = state.tasks.filter((t) => (t.id === id || t.parent_id === id) && !isTomb(t))
  if (!targets.length) return
  const a = await db()
  for (const t of targets) await a.delete('tasks', t.id)
  await refreshInto('tasks', state.tasks, targets.map((t) => t.id))
  engine()?.notifyLocalWrite()
}

/**
 * 恢复 = 一次「更新类写入」：`deleted_at` 归 null，比较值走 `nextStamp`。
 *
 * 这一格必须是本任务最容易写坏的那一处：墓碑那一行的 `client_updated_at` 已被实现抬成 `prev + 1`
 * （可能已经在墙上时钟之前），恢复若取 `Date.now()` 就比它更小 → LWW 把墓碑判给对端，
 * 用户看着任务又躺回回收站。
 */
export async function restoreTask(id: string): Promise<void> {
  const branch = state.tasks.filter((t) => (t.id === id || t.parent_id === id) && isTomb(t))
  for (const cur of branch) {
    const at = nextStamp(cur, clock)
    await commit('tasks', { ...cur, deleted_at: null, client_updated_at: at, updated_at: at }, state.tasks)
  }
}

export async function addTag(name: string, color: string = DEFAULT_TAG_COLOR): Promise<Tag> {
  const at = clock()
  const row: Tag = {
    id: uuidv7(at), user_id: requireUserId(), name, color,
    rev: 0, client_updated_at: at, updated_at: at, deleted_at: null,
  }
  return commit('tags', row, state.tags)
}

// —— 日程（CalDAV / Nextcloud，2026-12-16）————————————————————————————
//
// 三条纪律与任务那一族一字不差：校验 → 落库 → 就地合并 → 通知引擎，写入路径一次都不 `reload()`。
// 区别只有一处：**日程多一个"写回系统日历"的副作用**，而它不在这一层做 —— 这一层只负责让本地库
// 与服务器一致，写回由 `lib/calendar-bridge.ts` 在原生壳里按 `shouldWriteBack()` 决定。
// 分开的理由是同一句老话：`data.ts` 不认识任何宿主能力，写回要 `CalendarContract`，那是宿主能力。

export interface NewEventInput {
  title: string
  start_at: number
  end_at?: number | null
  all_day?: boolean
  note?: string
  location?: string
  calendar_name?: string
  remind_minutes?: number | null
  /** 从系统日历读回来的镜像带 `uid` 与 `source:'caldav'`；手建的两样都省。 */
  uid?: string
  source?: CalendarEvent['source']
}

/**
 * 新建一条日程。
 *
 * `uid` 的缺省值是**本行 id 派生的**而不是随机串：这样"两台设备离线各建一条同名日程"在
 * Nextcloud 那边也是两条（正确 —— 它们本来就是两场会），而"同一条日程被读回两次"靠行 id 收敛。
 * 用随机 uid 的唯一后果是每次重装应用都往用户的日历里多塞一批重复 VEVENT。
 */
export async function addEvent(p: NewEventInput): Promise<CalendarEvent> {
  const at = clock()
  const id = uuidv7(at)
  const row: CalendarEvent = {
    id,
    user_id: requireUserId(),
    uid: p.uid ?? `tupor-${id}`,
    title: p.title,
    note: p.note ?? '',
    location: p.location ?? '',
    start_at: p.start_at,
    end_at: p.end_at ?? null,
    all_day: p.all_day ?? false,
    source: p.source ?? 'local',
    calendar_name: p.calendar_name ?? '',
    remind_minutes: p.remind_minutes ?? null,
    // 手建的日程在系统日历里**还不存在**，所以这一格是 null；等 `EventEditor` 把它写进
    // `CalendarContract` 之后，那条路径会把返回的 `eventId` 写回来（`android_event_id` 是
    // "这条日程在系统日历里是哪一行"的唯一指针，缺了它写回与删除都打不到目标）。
    android_event_id: null,
    rev: 0,
    client_updated_at: at,
    updated_at: at,
    deleted_at: null,
  }
  return commit('calendar_events', row, state.calendarEvents)
}

/**
 * 改一条日程。`nextStamp` 与任务那一族同源（R33-4）：手搓 `Date.now()` 会让时钟落后的设备
 * 改不动自己刚改过的行。
 */
export async function patchEvent(id: string, patch: Partial<CalendarEvent>): Promise<void> {
  const cur = state.calendarEvents.find((e) => e.id === id)
  if (cur === undefined) throw new Error('这条日程已经不在本机了，刷新一下再看')
  if (isTomb(cur)) throw new Error('这条日程已在回收站里，先恢复再改')
  const at = nextStamp(cur, clock)
  await commit('calendar_events', { ...cur, ...patch, id, client_updated_at: at, updated_at: at }, state.calendarEvents)
}

/** 删除 = 写墓碑（与 `removeTask` 同一条口径：不物理删，回收站 30 天后由 janitor 清）。 */
export async function removeEvent(id: string): Promise<void> {
  const cur = state.calendarEvents.find((e) => e.id === id)
  if (cur === undefined || isTomb(cur)) return
  const a = await db()
  await a.delete('calendar_events', id)
  await refreshInto('calendar_events', state.calendarEvents, [id])
  engine()?.notifyLocalWrite()
}

/** 恢复：与 `restoreTask` 同一条陷阱 —— `deleted_at` 归 null 且比较值走 `nextStamp`。 */
export async function restoreEvent(id: string): Promise<void> {
  const cur = state.calendarEvents.find((e) => e.id === id)
  if (cur === undefined || !isTomb(cur)) return
  const at = nextStamp(cur, clock)
  await commit('calendar_events', { ...cur, deleted_at: null, client_updated_at: at, updated_at: at }, state.calendarEvents)
}

/**
 * 把系统日历并进本机（链尾第八刀）。返回写进去的行数。
 *
 * 三条与 `applyImport` 同族的纪律：
 * - 规划在 `lib/calendar-sync.ts`（纯函数，有用例），**落库在这里**且走 `adapter.tx` 一发事务：
 *   合并到一半失败会留下"一部分日程是新的、一部分还是旧的"，而用户看不出哪一半。
 * - 每一行都过 `VALIDATORS.calendar_events`（与本地写入、服务器 push 同一份规则）。
 * - 写完只 `notifyLocalWrite()` 一次，不逐行通知 —— 一次合并可能有几十条，
 *   逐行通知会让引擎的防抖窗口被反复重置（`applyReminderPlan` 那一格踩过同样的坑）。
 */
export async function mergeSystemCalendar(): Promise<number> {
  const uid = currentUserId()
  if (uid === null) return 0
  const plan = await pullSystemEvents(state.calendarEvents, uid, clock())
  if (plan.puts.length === 0) return 0
  const checked: CalendarEvent[] = []
  for (const row of plan.puts) {
    const v = VALIDATORS.calendar_events(row)
    // 系统日历里读回来的行过不了校验（比如 UID 里带了控制字符）就**跳过那一行**，不让整批失败：
    // 一台设备上有一条脏日程，不该让用户所有日程都同步不上。跳过的行在下一轮还会被读到，
    // 所以"坏一行"不会变成"永久少一条"。
    if (v.ok) checked.push(v.value as CalendarEvent)
  }
  if (checked.length === 0) return 0
  const a = await db()
  await a.tx(async (t) => {
    for (const row of checked) await t.put('calendar_events', row)
  })
  // **不调 `reload()`**：这一刀挂在轮末链尾，而那条链的第一刀就是 `reload()`。
  // 再调一次会让 `reloadCounter` 多计一次、并把整库重读两遍（两万行任务时是实打实的一秒）。
  // 就地合并就够：写进去的就是这几行，`put` 之后从库里读回来的形状与 `reload()` 会读到的一致。
  for (const row of checked) {
    const stored = await a.get<CalendarEvent>('calendar_events', row.id)
    if (stored) upsert(state.calendarEvents, stored)
  }
  engine()?.notifyLocalWrite()
  return checked.length
}

/**
 * 打标签用 `taskTagId(taskId, tagId)` 的复合代理键（R33-10：core 的 `UUID_OR_COMPOSITE_RE` 只对
 * task_tags 一张表开口）。已经关联过就复用那一行、把 `rev` 留下。
 */
export async function attachTag(taskId: string, tagId: string): Promise<void> {
  const id = taskTagId(taskId, tagId)
  const cur = state.taskTags.find((x) => x.id === id)
  // 复合键是确定性的：取消关联再关联回来撞的是同一格，所以老行存在时也必须走 `nextStamp`，
  // 否则新戳可能比那一格的墓碑更小，重新打的标签会被上一次取消吞掉。
  const at = cur ? nextStamp(cur, clock) : clock()
  const row: TaskTag = {
    id, user_id: requireUserId(), task_id: taskId, tag_id: tagId, rev: cur?.rev ?? 0,
    client_updated_at: at, updated_at: at, deleted_at: null,
  }
  await commit('task_tags', row, state.taskTags)
}

/** 取消关联写墓碑而不是物理删：同步要能把「取消」这个动作传播到另一台设备。 */
export async function detachTag(taskId: string, tagId: string): Promise<void> {
  const id = taskTagId(taskId, tagId)
  const cur = state.taskTags.find((x) => x.id === id)
  if (!cur || isTomb(cur)) return
  const a = await db()
  await a.delete('task_tags', id)
  await refreshInto('task_tags', state.taskTags, [id])
  engine()?.notifyLocalWrite()
}

/**
 * 提醒的作者面（spec §6.0 订正的那笔欠项：表一直在，界面从来没写过它）。
 *
 * 这一族的全部纪律是「**算的一律归 core，落库的只有 `commit()` 这一条路**」：
 * - 相对型展成绝对时刻、改期重算、行 id 的派生、8 条上限、"这个时刻永远不会响"，
 *   五个判据都在 `packages/core/src/reminder.ts` 的 `planReminders` 里，装配层一行都不再算
 *   （在组件里算 = 第四端各写一份，那正是本仓反复记过的三端漂移）。
 * - 删除走 `adapter.delete` 的墓碑（与 `detachTag` / `removeTask` 同一个形状），更新走 `commit()`，
 *   时间戳走 `nextStamp` —— 没有第二条写入通路。
 * - 通道只在**作者面**里定：`planReminders` 对新行一律给 `local`、对匹配上的行沿用库里的选择，
 *   所以"我这条要 push"这一跳由装配层在那一行落库之前盖上去（1a 报告 §7-6 点名的那一格）。
 * - `delivered_at` 由这里**原样沿用**库里那一行：spec §7.3 之后它是服务器侧另有台账的提示性字段，
 *   客户端一次改时刻就把它抹成 null，等于替服务器决定"这条还没发过"。
 */

/** 一条提醒的作者面输入：绝对时刻，或者"相对截止日提前 N 分钟"（后者在写入点就展平）。 */
export type ReminderSpec = { kind: 'at'; remind_at: number } | { kind: 'before'; minutes: number }

/** `planReminders` 的那两份输入（编辑器只管"用户想要哪些提醒"，展平与派生归 core）。 */
export interface ReminderDrafts {
  absoluteAts: number[]
  offsetMinutes: number[]
}

/**
 * 把库里此刻躺着的那批行还原成 `planReminders` 的输入形状。
 * 相对型的"几分钟"从**行 id** 里读回（`relativeOffsetOfReminderId` 的逐字回推），不是从本地 meta、
 * 也不是从 `due_at - remind_at` 的差值猜 —— 后两者都是 1a 报告里点名不成立的那两个候选。
 */
function draftsOfTask(taskId: string): ReminderDrafts {
  const drafts: ReminderDrafts = { absoluteAts: [], offsetMinutes: [] }
  for (const r of remindersOfTask(taskId)) {
    const minutes = relativeOffsetOfReminderId(taskId, r.id)
    if (minutes === null) drafts.absoluteAts.push(r.remind_at)
    else drafts.offsetMinutes.push(minutes)
  }
  return drafts
}

/**
 * 只算不写：编辑器顶部那句中文的唯一来源。
 *
 * 它是 裁-1 那条裁决的**可见性**入口：一条躺在库里的"过去时刻"会在下一次保存时被 `removeIds`
 * 撤下，用户若没看见那句原因，看到的就只是"提醒自己没了"。预览在还没写任何东西之前
 * 就能把同一句 core 的中文摆出来，所以编辑器打开那一屏就先钉住它。
 */
export function previewTaskReminders(taskId: string, drafts: ReminderDrafts = draftsOfTask(taskId)): ReminderPlan {
  const task = state.tasks.find((t) => t.id === taskId)
  if (!task) throw new Error('任务不存在')
  return planReminders(state.tasks, state.reminders, task, drafts.absoluteAts, drafts.offsetMinutes, clock())
}

/**
 * 待取走的中文提示：`patchTask` 那一跳的重算是**没有调用方**的（改期可能来自日历拖拽、别的设备、
 * 或抽屉里那次保存截止日），core 交回的错误若不落到一个地方，就只会被 `console.error` 吃掉。
 * 形状照 `stores/ui.ts` 的 `takeFocusAdd()`：登记一笔、被取走就归位，同一条原因不许复读第二遍。
 */
const reminderNotices = new Map<string, string[]>()

function pushReminderNotices(taskId: string, messages: string[]): void {
  if (messages.length === 0) return
  reminderNotices.set(taskId, [...(reminderNotices.get(taskId) ?? []), ...messages])
}

/** 编辑器打开一行、或写完一次截止日时取走属于它的那几句。 */
export function takeReminderNotices(taskId: string): string[] {
  const held = reminderNotices.get(taskId)
  if (!held || held.length === 0) return []
  reminderNotices.delete(taskId)
  return held
}

/** 计划交回的那批行落到库里（写 rows + 墓碑 removeIds），通道按 `channels` 那一份覆盖。 */
async function applyReminderPlan(plan: ReminderPlan, channels: Map<string, Reminder['channel']>): Promise<void> {
  for (const r of plan.rows) {
    const cur = state.reminders.find((x) => x.id === r.id)
    const at = cur ? nextStamp(cur, clock) : clock()
    await commit<Reminder>('reminders', {
      id: r.id, user_id: requireUserId(), rev: cur?.rev ?? 0,
      client_updated_at: at, updated_at: at, deleted_at: null,
      task_id: r.task_id, remind_at: r.remind_at,
      // 墓碑那一格不算"已有送达记录"：那是一条要重开的行，`delivered_at` 归 null 才对得上一次真投递。
      delivered_at: cur && cur.deleted_at === null ? cur.delivered_at : null,
      channel: channels.get(r.id) ?? r.channel,
    }, state.reminders)
  }
  if (plan.removeIds.length === 0) return
  const a = await db()
  for (const id of plan.removeIds) await a.delete('reminders', id)
  await refreshInto('reminders', state.reminders, plan.removeIds)
  engine()?.notifyLocalWrite()
}

/**
 * 用给定的那组草稿**替换**这一行的提醒（`planReminders` 的整批口径：要么全写要么不写）。
 * 返回 core 那份计划，中文原因既在返回值里、也进取件队列（两条读者：调用方与编辑器）。
 */
export async function setTaskReminders(taskId: string, drafts: ReminderDrafts = draftsOfTask(taskId)): Promise<ReminderPlan> {
  const plan = previewTaskReminders(taskId, drafts)
  await applyReminderPlan(plan, new Map())
  pushReminderNotices(taskId, plan.errors)
  return plan
}

/** 改期联动：把这一行现有的提醒按新的截止日重算一遍（相对型跟着搬、绝对型不动、过点的撤下）。 */
async function rescheduleTaskReminders(taskId: string): Promise<void> {
  const drafts = draftsOfTask(taskId)
  if (drafts.absoluteAts.length + drafts.offsetMinutes.length === 0) return
  await setTaskReminders(taskId, drafts)
}

/**
 * 加一条提醒。`channel` 只对新落的那一行生效（沿用库里的选择是 core 的判据，见本节开头）。
 * 任何一条被 core 判红都**整批拒写并抛中文** —— 作者面没有"半条提醒"这种状态。
 */
export async function addReminder(
  taskId: string,
  spec: ReminderSpec,
  channel: Reminder['channel'] = 'local',
): Promise<Reminder> {
  const drafts = draftsOfTask(taskId)
  if (spec.kind === 'at') drafts.absoluteAts.push(spec.remind_at)
  else drafts.offsetMinutes.push(spec.minutes)
  const plan = previewTaskReminders(taskId, drafts)
  if (plan.errors.length > 0) throw new Error(plan.errors.join('；'))
  // 新那一行的 id 由它自己的输入派生（绝对型来自时刻、相对型来自分钟数），装配层不猜。
  const targetId = spec.kind === 'at'
    ? reminderAbsoluteId(taskId, spec.remind_at)
    : reminderRelativeId(taskId, spec.minutes)
  await applyReminderPlan(plan, new Map([[targetId, channel]]))
  const stored = state.reminders.find((r) => r.id === targetId && r.deleted_at === null)
  if (!stored) throw new Error('提醒没能落库，请重试')
  return stored
}

/**
 * 改一条提醒：`channel` 是原地改（id 与时刻一字不动），`remind_at` 是**换一行**。
 *
 * 后者不是偷懒，是 core 的身份规则决定的：绝对型的行 id 就是它自己的时刻派生出来的
 * （`reminderAbsoluteId(task_id, remind_at)`），把时刻改了而不换 id，那一行的身份就与内容说谎了；
 * 而改期联动要认的正是那个 id。所以旧行走墓碑、新行用新时刻的派生 id，通道跟着过去。
 */
export async function patchReminder(
  id: string,
  patch: { remind_at?: number; channel?: Reminder['channel'] },
): Promise<void> {
  const cur = state.reminders.find((r) => r.id === id)
  if (!cur) throw new Error('提醒不存在')
  if (isTomb(cur)) throw new Error('提醒已在回收站里，先恢复再编辑')
  const nextChannel = patch.channel === undefined ? cur.channel : patch.channel
  const nextAt = patch.remind_at === undefined ? cur.remind_at : patch.remind_at

  if (nextAt === cur.remind_at) {
    if (nextChannel === cur.channel) return
    const at = nextStamp(cur, clock)
    await commit<Reminder>('reminders', {
      ...cur, rev: cur.rev, channel: nextChannel,
      client_updated_at: at, updated_at: at, deleted_at: null,
    }, state.reminders)
    return
  }

  const drafts = draftsOfTask(cur.task_id)
  const minutes = relativeOffsetOfReminderId(cur.task_id, cur.id)
  if (minutes === null) drafts.absoluteAts = drafts.absoluteAts.filter((at) => at !== cur.remind_at)
  else drafts.offsetMinutes = drafts.offsetMinutes.filter((m) => m !== minutes)
  drafts.absoluteAts.push(nextAt)
  const plan = previewTaskReminders(cur.task_id, drafts)
  if (plan.errors.length > 0) throw new Error(plan.errors.join('；'))
  await applyReminderPlan(plan, new Map([[reminderAbsoluteId(cur.task_id, nextAt), nextChannel]]))
}

/** 删一条提醒：同步表一律墓碑（`detachTag` 同一个形状），硬删会让别的设备永远留着它。 */
export async function removeReminder(id: string): Promise<void> {
  const cur = state.reminders.find((r) => r.id === id)
  if (!cur) throw new Error('提醒不存在')
  if (isTomb(cur)) return
  const a = await db()
  await a.delete('reminders', id)
  await refreshInto('reminders', state.reminders, [id])
  engine()?.notifyLocalWrite()
}

/**
 * 导入落库（specs/2026-10-03 §12.4）：一次 `adapter.tx` 把计划里的行全写进去。
 *
 * 三条要紧的：
 * ① **全有或全无由这一发事务保证。** 规划器（`lib/importplan.ts`）判过的行到这里仍可能被存储层拒
 *   （列白名单与必填列都在 `prepareWrite` 那一层，比规划器更严的那一格是契约本身），
 *   那种"计划里看着挺好、落不进去"的行必须让整笔回滚 —— 导入了一半的库比一份都没导入的库难修得多，
 *   而用户没有任何办法只撤销后半截。
 * ② 写完 `reload()`：界面读数从库里来，不靠在这里猜一份新 state。R33-9 说全表重读只发生在
 *   装载与一轮同步结束之后，这里是第三种同构的情形（一整批外部写入落完），用的还是同一个读法。
 * ③ 不发请求、不自己推：推送仍然只有引擎那一条路（spec §6 的唯一写入口）。
 */
export async function applyImport(plan: ImportPlan): Promise<number> {
  const a = await db()
  await a.tx(async (t) => {
    for (const p of plan.puts) await t.put(p.table, p.row)
  })
  await reload()
  engine()?.notifyLocalWrite()
  return plan.puts.length
}

/**
 * 清空回收站 = **只**打服务器（`GET /api/trash` 拿权威名单 → `POST /api/trash/purge`），
 * 把它返回的 `removed` 计数交给界面（R30-6），然后**只把名单里那些**本地墓碑退出待推送队列。
 *
 * 正文那句 `t.put('tasks', {...x, client_updated_at: now})` 是这条裁决里最贵的一处：它让全部回收站行
 * 重新进推送队列，而服务器刚把它们物理删掉 —— 下一次 push 时服务器 `readRow` 读到 `absent`、入参是墓碑，
 * Task 21 的净变化口径记 `absent → tomb = 0`，于是照单落库、**回收站原地复活**（用量数字看着没变，
 * `GET /api/trash` 却又长出一堆）。`markClean` 只清脏标记、不改行内容，正是「留在库里但不进队列」。
 *
 * 名单必须来自服务器而不是本地 `state`：本地删了但**还没推上去**的那一行，服务器回收站里根本没有它，
 * 顺手把它一起清脏就等于把这次删除永久吞掉 —— 本端看不见了，别的端与 `/api/me` 的用量里它还是活的
 * （`reminders` 也在这一族里：它现在装在 `state` 上，可"躺在回收站"这件事仍然只有服务器说了才算，
 * 本地那一枚墓碑也许还排在待推送队列里，服务器根本还没见过它）。
 *
 * 也不 `reload()`：本函数没改任何行内容，全表重读在这儿只是开销（R33-9）。
 */
export async function purgeTrash(): Promise<number> {
  const listed = await api('/api/trash')
  const body = listed.body
  if (listed.status !== 200 || !isTrashList(body)) {
    throw new Error(serverMessage(body) ?? '读取回收站失败，请稍后重试')
  }
  const r = await api('/api/trash/purge', { method: 'POST', body: {} })
  if (r.status !== 200 || !isPurgeResult(r.body)) throw new Error(serverMessage(r.body) ?? '清空回收站失败，请稍后重试')

  const a = await db()
  const purged = new Map<SyncedTable, string[]>()
  for (const entry of body.rows) {
    const ids = purged.get(entry.table) ?? []
    ids.push(entry.row.id)
    purged.set(entry.table, ids)
  }
  for (const [table, ids] of purged) await a.markClean(table, ids)
  return r.body.removed
}

// 装载这个模块就登记「一轮同步结束 → 重读本地表 → 裁剪同步日志 → 清过期的弹窗去重键 → 排一遍端上闹钟
// → 写小组件那份快照 → drain 系统分享那份清单」（R33-9）。
// 用注册而不是直接 import 反向依赖，是为了让 `data → sync` 保持单向；这六件事都只留痕不外抛：引擎的
// `emit` 是同步回调，把一次重读的失败升级成未处理拒绝就是让整条同步停摆（core 契约 R18-6 同一条理由），
// 裁剪、清理与排程同理 —— 最坏是那张本地表这轮没裁成 / 那一枚闹钟这轮没排上，下一轮还会再试（判据都是幂等的）。
// 顺序就写在这一处：重读排在最前（界面先拿到新数据），两刀清理排在它之后各占一次队列槽，
// 比挤在同一笔事务里对引擎友好（`trimSyncLog` 的说明）。`pruneNotifiedKeys` 删的是本地表 `notified_keys`，
// 与视图读面、push 负载都没有交集（spec §6.2 R-P3-4）。
//
// **链上最后两刀是端上闹钟（Task 25c）与小组件那份快照（Task 26b），而它们必须在 `reload()` 完成之后**：`main.ts` 在 `await wire(...)` 之后
// 立刻排的那一脚，读的是刚装载的本地库 —— 那一时刻第一轮 `pull` 还没把服务器那条提醒写进库，视图输入是空的，
// 于是排了 0 条（真机 `smoke:alarms` 的格⑧ 红出来的就是这个现场，不是"没接"而是"接早了"）。
// 落点选在**这条既有链的链尾**而不是给 `sync.ts` 加第二个订阅者，理由是顺序而不是偏好：
// 那个观察者里 `void reload()` 发出去就不等，任何与它**并列**的订阅者都会跑在重读完成之前，读到的还是上一轮的
// `state` ⇒ 0 条原地复现；只有链上的 `.then` 才站在"重读已经落进 `state`"之后。要让并列订阅者排队就得把
// 观察者签名从 `() => void` 改成可 await 的，那是把引擎同步 `emit` 的那一头也拖下水，代价与收益不成比例。
// 也不在这里再写一份"一轮结束"的判据 —— 判据只有 `stores/sync.ts:54` 那一份（`syncing` 的 `true→false` 跳变）。
// 非原生（浏览器）那两脚在各自那一层当场早退：`alarms.ts` 里一次插件调用都不发生、`meta` 一格都不写，
// `widget-snapshot.ts` 里一次文件操作都不发生（先 tmp 再 rename 那两步一次都不敲），
// 所以这两刀都不给 Web 端添任何副作用（`round-end-alarms.test.ts` 与 `round-end-widget-snapshot.test.ts` 各钉着），
// 门也只在各那一层设一道 —— 链上不许再补第二道（补一道就多一处"这一脚到底该不该跑"的真相）。
setSyncRoundObserver(() => {
  // **后面那几刀不许在库被放下之后把它开回来**（`chainOwner` 那一句不是排版，是一条隐私线）：
  // `signOut()` 的顺序是「先 `dropLocalDb` → 最后才清 `session.user`」，所以在"删库"与"清身份"之间
  // 那一小段里，链条里任何一次 `db()` 都会拿着还活着的身份重新 `ensureAdapter` 开一条连接 ——
  // 而 `deleteDatabase` 碰上还开着的连接只走 `onblocked`，现场是登出时报「本地数据库仍被另一个
  // 连接占用」，更糟的是下一个用户在这台浏览器上登录会看见上一个人的任务（`lib/db.ts` 那条注释
  // 记的同一个洞）。判据直接用 `lib/db.ts` 记的那位归属：`dropLocalDb` 第一件事就是把 `ownedBy`
  // 归 null，所以"这一轮的库还在不在"只看它。少了这一句，`apps/web/test/session.test.ts` 整条红。
  const chainOwner = currentUserId()
  const stillOurs = (): boolean => chainOwner !== null && currentUserId() === chainOwner
  void reload()
    .catch((e: unknown) => {
      console.error('同步结束后的本地重读失败，界面暂时停在上一轮的数据：', e)
    })
    .then(() => (stillOurs() ? trimSyncLog() : 0))
    .catch((e: unknown) => {
      console.error('同步日志裁剪失败，本轮跳过（不影响同步与界面数据，下一轮再试）：', e)
    })
    // 压缩那一刀只在引擎发过 `onCompacted` 的那一轮跑（`takeCompactedAt` 读一次即清）；没越线的轮次
    // 它返回 null，这一格就是一次 `null` 直通，不碰库。`notified_keys` 的 30 天清理**只在这里**发生：
    // spec §6.2 把它归在"快照压缩时顺带删"，而不是每一轮都扫一遍去重表。
    .then(() => {
      const at = stillOurs() ? takeCompactedAt() : null
      return at === null ? null : compactLocalTables(at)
    })
    .catch((e: unknown) => {
      console.error('快照压缩这一轮没做成（本地表维持原样，下一次越线再压）：', e)
    })
    // 链尾那一刀吃的是**重读之后**的那份视图输入（与 `main.ts` 那一脚同一个表达式、同一个函数），
    // 差集与 id 派生都在 `alarms.ts` 那一侧，所以这一脚与冷启动那一脚不会把同一枚排两遍。
    .then(() => (stillOurs() ? syncScheduledAlarms(reminderInput()) : null))
    .catch((e: unknown) => {
      console.error('端上闹钟这一轮没排上，到点不会响（下一轮同步或「手机通知」那一屏的重排按钮会再试一次）：', e)
    })
    // 桌面通知排期（P2 Task 13）：与上面那一脚同一个判据（重读之后、仍属于本身份），
    // 非桌面壳里 `syncDesktopReminders()` 第一句就返回 0（一次 IPC 都不发）。
    .then(() => (stillOurs() ? syncDesktopReminders() : 0))
    .catch((e: unknown) => {
      console.error('桌面通知这一轮没排上，到点不会响（下一轮同步或重启应用会再试一次）：', e)
    })
    // 链尾最后一刀：把小组件那份快照写出去（Task 26b / R-P3-Y-1）。吃的仍是**重读之后**的那份
    // `reminderInput()`，与上面那一脚同一个表达式 —— 这一刀的病与闹钟那一刀是同一种"接早了"：
    // 给 `stores/sync.ts` 加第二个订阅者（与 `void reload()` 并列）就会跑在重读之前，写出去的是
    // "上一轮的那个今天"，而界面上完全看不出来（界面自己会重读，只有小组件停在旧那份）。
    // 25c 的 M2 变异实测过：那一发与"根本没接"那一发红得一模一样，所以落点只能是链尾。
    //
    // **冷启动不补这一脚**（R-P3-Y-2，与 `main.ts:108` 那一脚相反，别照着它的样子对称地补）：闹钟排在
    // **系统侧**、进程被杀就丢，那一脚是兜底；这份文件是**盘上的持久态**，冷启动再写一遍不改变内容，
    // 而 `await wire(...)` 之后立刻那一读正是真机格⑧ 红过的"第一轮 pull 还没落地"—— 补上去就是
    // 把一份"今天什么都没有"的快照压给小组件，它一直显示到第一轮同步结束为止。
    // 判据在 `apps/web/test/cold-start-widget-snapshot.test.ts`（装配那一趟写出次数为 0）。
    //
    // 失败口径与链上其余几刀一致：只留一句中文（点名"小组件那份快照"），不成为未处理拒绝、
    // 不把整条同步弄停摆；写出是整份重写同一个文件，所以下一轮还会再试（判据幂等）。
    .then(() => (stillOurs() ? writeWidgetSnapshot(reminderInput()) : null))
    .catch((e: unknown) => {
      console.error('小组件那份快照这一轮没写出来，桌面小组件还停在上一份（下一轮同步会再试一次）：', e)
    })
    // 链尾最后一刀（Task 27）：drain 原生分享面板追加写的那份 outbox，把认领摆进 `pendingShares`。
    // 它与闹钟那一脚同为"要兜底"的一族、与快照那一脚相反：条目躺在盘上等确认，进程死了也不会丢（不需要
    // 复写），但"离线 / 这一轮根本没落地"那一支少了它就没人在场接（所以 `main.ts` 还有一脚冷启动兜底，
    // 理由与上面闹钟注释①同族）。而"接早了"那一族它**免疫**：读的是那份文件，不吃 pull 还没落地的
    // 视图输入。唯一吃视图的一步是"同内容补划"（崩在中间恢复），所以这一脚仍必须站在重读之后：
    // 与 `void reload()` 并列会拿上一轮的 state 判重，把已经同步来的重复再摆一遍确认屏（25c M2 / 26b MA 同一条实测）。
    // 归属线复用 `stillOurs()`（不新写第二份）：登出之后下一个人不该在自己屏上看见上一个人的分享。
    // 浏览器里的门在 `share-outbox.ts` 那一道，这里不补第二道 —— 非原生交出空清单、一次文件操作都不发生。
    .then(() => (stillOurs() ? drainShareOutbox(state.tasks) : []))
    .catch((e: unknown) => {
      console.error('系统分享那一条这一轮没接住，它还躺在盘上等下一轮（下一轮同步会再试一次）：', e)
    })
    // 链尾第八刀（2026-12-16）：把系统日历里（DAVx⁵ 从 Nextcloud 同步下来的）日程并进本机。
    //
    // 落点仍然是链尾，理由与上面几刀同一条：它吃的是**重读之后**的 `state.calendarEvents` ——
    // 与 `void reload()` 并列会拿上一轮的数组去比对，于是"系统里有的、本机也有的"那一条
    // 会被判成"本机没有"而每次同步都新建一遍。
    //
    // 顺序排在分享那一刀**之后**是刻意的：分享那一刀会建任务、可能触发一次引擎通知，
    // 而日程合并只读系统日历、不产生新的同步轮次；把它放最后，就不会有一轮同步里
    // "刚合并进来的日程又被同一个观察者重读一遍"这种自噬。
    //
    // 非原生（浏览器/桌面）那一道门在 `calendar-sync.ts` 的 `calendarAvailable()`：
    // 一次插件调用都不发生、返回空计划，所以 Web 端一个副作用都没有。
    .then(() => (stillOurs() ? mergeSystemCalendar() : null))
    .catch((e: unknown) => {
      console.error('系统日历这一轮没并进来，本机日程停在上一份（下一轮同步会再试一次；不给权限时这句每轮都会出现）：', e)
    })
})
