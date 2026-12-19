// 同步引擎对外暴露的状态形状与文案（spec §6 的"界面只读这一个对象"那一层）。
// 住在 core 而不是各端界面里：三端的状态条必须逐字同源，文案漂移在这里改一处就三端一起生效。

export interface SyncStatus {
  online: boolean
  syncing: boolean
  pending: number
  lastSyncAt: number | null
  needsRelogin: boolean
  clockSkew: boolean
  /**
   * 同步被业务原因暂停：`'quota'` = 服务器配额墙，`'invalid'` = 服务器拒收这一行的形状。
   * 两者同口径（R18-5）：置起来之后**兜底轮与写通知都不再推**，直到本地写入或用户手动重试才清。
   */
  blocked: 'quota' | 'invalid' | null
  /** **本轮**的冲突数（R18-1）：每轮 `run()` 开头归零，界面据此渲染就不会挂着上一轮的横幅。 */
  conflicts: number
  message: string | null
}

/** 逐字来自 spec §6：5s→10s→30s→1m→5m 封顶。 */
export const BACKOFF_MS = [5_000, 10_000, 30_000, 60_000, 300_000] as const

export const initialStatus = (): SyncStatus => ({
  online: true, syncing: false, pending: 0, lastSyncAt: null,
  needsRelogin: false, clockSkew: false, blocked: null, conflicts: 0, message: null,
})

/** 中文提示集中在这里，界面只负责渲染，不再各自造文案。 */
export const STATUS_TEXT = {
  offline: (n: number) => `离线，${n} 条待同步`,
  syncing: '正在同步…',
  idle: '已同步',
  conflict: (n: number) => `${n} 条任务以服务器版本为准`,
  relogin: '重新登录',
  busy: '服务器繁忙，稍后自动重试',
  /**
   * `AdapterError.code === 'LOCK_TIMEOUT'`（瞬时写锁占用）：退避后重发即可，
   * 与服务器侧的 `busy` 同口径——两者都"稍后自动重试"，但根因不同，文案必须分开，
   * 否则"服务器繁忙"会让用户以为要等服务器、而实际只是本机存储被别的实例占着写锁。
   */
  storageBusy: '本地存储暂时被占用，正在退避重试',
  error: '同步出现异常，正在重试',
  quota: (kind: string) => `${kind}数量已达上限，同步已暂停`,
  clockSkew: '本机时钟与服务器相差超过 24 小时，已按服务器时间同步',
} as const
