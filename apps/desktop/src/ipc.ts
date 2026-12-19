/**
 * 主进程 ↔ 渲染进程的唯一契约（计划 Task 2）。
 *
 * 四条通道、四份 payload 守卫，两端都从这里 import —— 通道名一旦在两边各写一遍，
 * 漂掉的那一边不会报错，只会安静地什么都不发（`ipcRenderer.send` 打一个没人听的通道是成功返回的）。
 *
 * 守卫而不是 `as`：渲染进程递过来的东西在类型上是 `any`（IPC 跨进程，TS 帮不上），
 * 而主进程拿它去 `setTimeout`、去拼通知正文，一条 `at: NaN` 或 `title: {}` 就足够让排期整批失效。
 */
export const IPC = {
  /** 全量替换"接下来要响的提醒"：主进程不合并、不增删，收到什么就是什么（Task 13）。 */
  remindersSet: 'tupor:reminders:set',
  /** 主进程弹完一条之后回执，渲染进程据此写 `notified_keys`（去重的唯一落点）。 */
  remindersFired: 'tupor:reminders:fired',
  /** 快速添加小窗只交一行文字：它不碰库、不起第二个同步引擎（spec R-P2-6）。 */
  quickAddText: 'tupor:quick-add:text',
  /** 主进程 → 小窗的一句中文提示（"请先登录""这句话不能当标题"）；小窗没有第二条通道。 */
  quickAddNotice: 'tupor:quick-add:notice',
  /** 点通知或 `tupor://task/<id>` → 主窗口滚到那一条。 */
  focusTask: 'tupor:window:focus-task',
  /**
   * 应用内登录（invoke，渲染进程 → 主进程）：主进程开一扇自己的 SSO 窗口、拦下 `tupor://auth#…`
   * 回跳、把凭据落进加密凭据库，再回 `{ok, reason?}`。
   *
   * 为什么是 invoke 而不是 send：登录屏要把"窗口被关掉/超时/回跳校验失败"那句中文显示出来，
   * `send` 没有回程，只能靠第二条通道再传一次结果 —— 多一条通道就多一处两端会漂的名字。
   */
  authStart: 'tupor:auth:start',
} as const

/** 应用内登录的结果（与 `apps/web/src/lib/native.ts` 的 `AuthStartResult` 同形）。 */
export interface AuthStartResult {
  ok: boolean
  reason?: string
}

export type IpcChannel = (typeof IPC)[keyof typeof IPC]

/** 排期项：`key` 是 core 的 `notifyKey(taskId, remindAt)`，两边不许各算一遍。 */
export interface ScheduleItem {
  key: string
  at: number
  title: string
  body: string
  taskId: string
}

export interface QuickAddText {
  text: string
}

export interface TaskFocus {
  taskId: string
}

// 桌面主进程**不能** import `@tupor/core`：根入口在开发态解析到 `src/index.ts`（TS 源码），
// 而 Electron 里跑的是 Node 的 ESM 加载器 —— 实测报错是 `Cannot find module '…/packages/core/src/columns.js'`（spec §2 M18）。
// 所以这里的 500 是与 core 的 `LIMITS.title` 各写一遍的形状，靠 `test/ipc.test.ts` 那条逐字节比对钉住不许漂：
// 漂了的症状是"编辑器写得进去的标题，从小窗进来被当成非法 payload 丢掉"。
const TITLE_MAX = 500
const BODY_MAX = 200
const KEY_MAX = 200
/** 一次最多推这么多条：再多就是把"未来 N 天"写成了"未来 N 年"，排期表会吃掉整条定时器链。 */
export const MAX_SCHEDULE_ITEMS = 256

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max
/** 任务 id 是 uuid v7（36 个字符）：这里做形状校验而不是 import core 的正则，因为它没导出。 */
const isTaskId = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)

export function isScheduleItem(v: unknown): v is ScheduleItem {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const o = v as Record<string, unknown>
  return (
    isStr(o.key, KEY_MAX) &&
    typeof o.at === 'number' &&
    Number.isFinite(o.at) &&
    o.at > 0 &&
    isStr(o.title, TITLE_MAX) &&
    typeof o.body === 'string' &&
    o.body.length <= BODY_MAX &&
    isTaskId(o.taskId)
  )
}

export function isScheduleList(v: unknown): v is ScheduleItem[] {
  if (!Array.isArray(v) || v.length > MAX_SCHEDULE_ITEMS) return false
  return v.every(isScheduleItem)
}

export function isFiredKey(v: unknown): v is string {
  return isStr(v, KEY_MAX)
}

/** 空文本与纯空白都不算提交：小窗里回车按下但什么都没写，不该生出一条空任务。 */
export function isQuickAddText(v: unknown): v is QuickAddText {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const text = (v as Record<string, unknown>).text
  return isStr(text, TITLE_MAX) && text.trim() !== ''
}

export function isTaskFocus(v: unknown): v is TaskFocus {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  return isTaskId((v as Record<string, unknown>).taskId)
}
