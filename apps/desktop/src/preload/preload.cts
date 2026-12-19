import { contextBridge, ipcRenderer } from 'electron'

/**
 * 沙箱 preload（`.cts` → 编出 `.cjs`，`sandbox: true` 只认 CommonJS）。
 *
 * 这里**拿不到** node 内置模块，也拿不到完整的 `process`（沙箱只给 platform / arch / versions 那一小截），
 * 所以一切参数走 `additionalArguments`（P2 spec §2 M15 实测：沙箱 preload 里同步读得到 argv）。
 *
 * 这里**永不过令牌**（spec R-P2-3）：凭据只住主进程的 `token-vault.ts`，页面拿不到，
 * 注入脚本也偷不走 —— 渲染进程发出的每个请求都由主进程反代时现加 `Authorization`。
 *
 * 通道名不在这里写字面量：主进程把它们经 argv 递进来（`--tupor-*-channel=`），
 * 这样"两端各写一遍通道名"那类漂移在物理上不可能发生（`ipc.test.ts` 那条字面量护栏也扫这一份）。
 */
const readFlag = (prefix: string): string => {
  const hit = process.argv.find((a) => a.startsWith(prefix))
  return hit === undefined ? '' : hit.slice(prefix.length)
}

const remindersSet = readFlag('--tupor-reminders-set=')
const remindersFired = readFlag('--tupor-reminders-fired=')
const quickAddChannel = readFlag('--tupor-quickadd-channel=')
const authChannel = readFlag('--tupor-auth-channel=')
const focusTaskChannel = readFlag('--tupor-focustask-channel=')

contextBridge.exposeInMainWorld('__tuporDesktop', {
  platform: 'windows',
  webOrigin: readFlag('--tupor-web-origin='),
  appVersion: readFlag('--tupor-app-version='),

  /**
   * 应用内登录：**只发一次 invoke，不在渲染进程里碰任何令牌**。
   * 主进程开窗、走 SSO、拦 `tupor://auth#…`、把凭据写进加密凭据库；渲染进程拿到 `{ok, reason?}`
   * 之后自己 `location.reload()` 让 `probe()` 读到新会话。
   *
   * 通道名照旧由 argv 递进来（两端各写一遍通道名的漂移在物理上不可能发生）。
   * 拿不到通道名时回一句中文而不是 reject：登录屏要显示这句话，而不是一条 unhandled rejection。
   */
  startLogin: (): Promise<{ ok: boolean; reason?: string }> => {
    if (authChannel === '') {
      return Promise.resolve({ ok: false, reason: '桌面壳没有提供登录通道（preload 与主进程版本不一致），请更新到最新版。' })
    }
    return ipcRenderer.invoke(authChannel) as Promise<{ ok: boolean; reason?: string }>
  },

  /** 小窗提交过来的一行文字（主进程转发；渲染进程只接、不回）。 */
  onQuickAddText: (callback: (payload: { text: string }) => void): void => {
    if (typeof callback !== 'function' || quickAddChannel === '') return
    ipcRenderer.on(quickAddChannel, (_event, payload: unknown) => callback(payload as { text: string }))
  },

  /** 把"未来该响的提醒"整份交给主进程（全量替换语义；判据在 core 的 `upcomingReminders`）。 */
  scheduleReminders: (items: unknown): void => {
    if (remindersSet === '') return
    ipcRenderer.send(remindersSet, items)
  },

  /** 主进程弹完一条之后的回执：渲染进程据此写 `notified_keys`（去重的唯一落点）。 */
  onReminderFired: (callback: (key: string) => void): void => {
    if (typeof callback !== 'function' || remindersFired === '') return
    ipcRenderer.on(remindersFired, (_event, key: unknown) => callback(String(key)))
  },

  /**
   * 任务深链（点通知/小组件跳到某条任务）：主进程 `webContents.send(IPC.focusTask)` 发来的
   * `{ taskId }`，这里转发给渲染进程。判据与 `onReminderFired` 同一条：通道名由 argv 递进来，
   * 两端各写一遍通道名的漂移在物理上不可能发生。
   */
  onFocusTask: (callback: (payload: { taskId: string }) => void): void => {
    if (typeof callback !== 'function' || focusTaskChannel === '') return
    ipcRenderer.on(focusTaskChannel, (_event, payload: unknown) => {
      const id = (payload as { taskId?: unknown } | null)?.taskId
      if (typeof id === 'string') callback({ taskId: id })
    })
  },
})
