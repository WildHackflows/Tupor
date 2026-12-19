/**
 * 更新器（P2 Task 18）。
 *
 * 四条口径，逐条有用例：
 * 1. **只在打包态启用**：开发态每一次 `npm run smoke:desktop` 都去线上拉 `latest.yml` 是没意义的，
 *    也会让一次门禁依赖外网。`isPackaged=false` 时 `check()` 一次都不打。
 * 2. **状态只有一份**：`idle | checking | available | downloading | error`，界面/托盘读同一个对象。
 * 3. **失败重试有上界**：下载失败最多 3 次，之后停在 `error`，不无限打服务器。
 * 4. **不弹模态**：只更新状态与一句中文，是否安装由用户点（`quitAndInstall`）。
 *
 * `api` 是注入的（真实现是 `electron-updater` 的 `autoUpdater`，测试给假实现）：
 * 主进程**不能**在顶部静态 import 它 —— 那个包会去摸 Electron 的 app 对象，dev 下 import 即抛。
 */
export type UpdateStatus = 'idle' | 'checking' | 'available' | 'downloading' | 'error' | 'disabled'

export interface UpdaterInfo {
  version: string
}

export interface UpdaterApi {
  checkForUpdates: () => Promise<{ updateInfo?: UpdaterInfo } | null>
  downloadUpdate?: () => Promise<unknown>
  quitAndInstall?: () => void
  on?: (event: string, callback: (payload?: unknown) => void) => void
  autoDownload?: boolean
  autoInstallOnAppQuit?: boolean
}

export interface UpdaterDeps {
  api: UpdaterApi
  isPackaged: boolean
  /** 测试接缝；也让"开发态手工验一次"有一个显式口子（只影响 check，不改变 isPackaged 的其它判断）。 */
  allowInDev?: boolean
  log: (message: string) => void
  onChange?: (status: UpdateStatus, info?: UpdaterInfo) => void
  timer?: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void }
  maxRetries?: number
}

export interface Updater {
  status: () => { state: UpdateStatus; version: string | null; message: string | null }
  check: () => Promise<UpdateStatus>
  /** 托盘/设置页的"现在装"：只有在 available/downloading 时才做（别让用户点一个空动作）。 */
  install: () => boolean
}

export function createUpdater(deps: UpdaterDeps): Updater {
  const maxRetries = deps.maxRetries ?? 3
  let state: UpdateStatus = deps.isPackaged || deps.allowInDev === true ? 'idle' : 'disabled'
  let version: string | null = null
  let message: string | null = null
  let retries = 0

  const emit = (next: UpdateStatus, info?: UpdaterInfo): void => {
    state = next
    if (info?.version !== undefined) version = info.version
    deps.onChange?.(next, info)
  }

  const api = deps.api
  if (typeof api.on === 'function') {
    // 事件是次要路径：某些版本会把可用更新只从事件里给出来，所以两条都接。
    api.on('update-available', (payload) => {
      const info = payload as UpdaterInfo | undefined
      if (info?.version !== undefined) {
        deps.log(`发现新版本 ${info.version}，等用户决定是否安装。`)
        emit('available', info)
      }
    })
    api.on('error', (payload) => {
      const e = payload as { message?: string } | undefined
      message = e?.message ?? '更新检查失败'
      deps.log(`更新检查失败：${message}`)
      emit('error')
    })
    api.on('update-downloaded', (payload) => {
      const info = payload as UpdaterInfo | undefined
      deps.log('更新已下载，下一次退出时会安装（也可以现在装）。')
      emit('available', info)
    })
  }

  const check = async (): Promise<UpdateStatus> => {
    if (!deps.isPackaged && deps.allowInDev !== true) {
      deps.log('开发态不检查更新（打包之后才会）。')
      return state
    }
    emit('checking')
    try {
      const result = await api.checkForUpdates()
      const info = result?.updateInfo
      if (info !== undefined && typeof info.version === 'string') {
        // 与当前版本比较由 electron-updater 自己做；这里只记录它说"有新版本"这一个结论。
        version = info.version
        deps.log(`发现新版本 ${info.version}。`)
        emit('available', info)
        return 'available'
      }
      deps.log('已经是最新版本。')
      emit('idle')
      retries = 0
      return 'idle'
    } catch (e) {
      retries += 1
      message = String(e instanceof Error ? e.message : e)
      deps.log(`检查更新失败（第 ${String(retries)} 次）：${message}`)
      if (retries < maxRetries) {
        const wait = Math.min(30_000, 2_000 * retries)
        const timer = deps.timer ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }
        timer.set(() => { void check() }, wait)
      } else {
        deps.log('更新检查连续失败，先停在错误状态，不自动重试打满服务器。')
        emit('error')
      }
      return 'error'
    }
  }

  return {
    status: () => ({ state, version, message }),
    check,
    install: () => {
      if (state !== 'available' && state !== 'downloading') {
        deps.log('没有已下载的更新可安装。')
        return false
      }
      api.quitAndInstall?.()
      return true
    },
  }
}
