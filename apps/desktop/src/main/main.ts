import type { BrowserWindow as BrowserWindowType } from 'electron'
import {
  app, BrowserWindow, globalShortcut, ipcMain, Notification, powerMonitor, protocol, safeStorage, screen,
} from './electron.js'
import { existsSync, readFileSync } from 'node:fs'
import { mkdirSync, writeFile } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { respond } from './scheme.js'
import { settingsFile, tokensFile, webDistDir, windowStateFile, pendingLoginFile, type PathDeps } from './paths.js'
import { createTokenVault, defaultIo } from './token-vault.js'
import { proxyApi } from './api-proxy.js'
import {
  findSchemeArg, isAllowedExternal, nonceMatches, parseDeepLink,
} from './deep-link.js'
import { createPendingLogin, type PendingLogin } from './pending-login.js'
import { createAuthWindow, type AuthWindowController } from './auth-window.js'
import { resolveSettings, type Settings } from './settings.js'
import { clampWindowState, shouldHideOnClose, type WindowState } from './window-state.js'
import { applyAutoStart, createTrayWindow, type TrayHandle } from './tray.js'
import { createReminderScheduler, type ReminderScheduler } from './notifications.js'
import { createQuickAdd, quickAddWindowOptions, type QuickAddController } from './quick-add.js'
import { installShortcut, uninstallShortcut, type ShortcutResult } from './shortcut.js'
import { createShutdown, type Shutdown } from './shutdown.js'
import { createUpdater, type Updater, type UpdaterApi } from './updater.js'
import { IPC, isScheduleList } from '../ipc.js'

/**
 * 装配（批 1 骨架 + 批 2 认证通路 + 批 3 托盘/窗口 + 批 4 通知与快速添加）。
 * 三条顺序上的硬约束都写在下面各自的格子里：
 * ① 特权协议必须在 `whenReady()` 之前注册；② 拿不到单实例锁的进程必须硬退出；
 * ③ 路径、设置、凭据库、窗口状态都要在 `whenReady()` 之后才算（`--user-data-dir` 到那时才生效）。
 *
 * 关闭链走 `shutdown.ts`（每一份活 handle 都要登记进去，见那里的三条判据）。
 */
const HERE = dirname(fileURLToPath(import.meta.url))
/** 仓库根：HERE = `<root>/apps/desktop/dist/main`，往上四层。开发态用它找 `apps/web/dist`。 */
const REPO_ROOT = join(HERE, '..', '..', '..', '..')

app.setAppUserModelId('top.wildcreator.tupor')

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
])

if (!app.requestSingleInstanceLock()) {
  // 拿不到锁 = 已经有一个实例在跑，这个进程**立刻硬退出**，一个字都不碰存储。
  // 用 `app.quit()` 不够（实测）：它不阻止本进程把 `whenReady()` 里那一串跑完，于是这个"第二实例"
  // 会去 `load()` 第一个实例**正在写**的那份凭据 —— 读到半截就按坏文件删掉。
  // 症状因此是：第一个实例打了「凭据已写入 …（461 字节）」，而盘上根本没有那个文件。
  app.exit(0)
}

/**
 * 缺省 origin。`SSO_BASE` 与 `apps/web/src/env.ts:10` 那一条取同一个来源（本机 dev 的 4000）：
 * 两处写不同的缺省，迟早出现"浏览器能登、桌面点了没反应"。
 * 优先级是 **环境变量 > `settings.json` > 这里**，三档只在 `settings.ts:resolveSettings()` 里判一次。
 */
const DEFAULT_WEB_ORIGIN = 'https://tupor.wildcreator.top'
const DEFAULT_SSO_BASE = 'http://localhost:4000'

/**
 * 版本号读自己那份 `package.json`，不用 `app.getVersion()`：开发态（`electron dist/main/main.js`）
 * 实测量到它返回的是 **Electron 自己的版本**（本机 `44.5.1`），而这一串要显示在设置页与更新提示里（M17）。
 */
const readAppVersion = (): string => {
  try {
    const parsed = JSON.parse(readFileSync(join(HERE, '..', '..', 'package.json'), 'utf-8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : ''
  } catch {
    return ''
  }
}
const APP_VERSION = readAppVersion()

/** 这一趟登录发出去的那枚编号（`pending-login.ts`：落盘 + 10 分钟 TTL + 读一次即作废）。 */
let pendingLogin!: PendingLogin
/** 「退出」与「关窗口」必须分得开：立了这个标记之后，关窗口才真的允许把应用带走。 */
let quitting = false

let distRoot = ''
let windowFile = ''
let vault!: ReturnType<typeof createTokenVault>
let settings: Settings = resolveSettings({ file: '', log: () => undefined, env: {} })
let restored: WindowState = clampWindowState({}, [])
const origins = { webOrigin: DEFAULT_WEB_ORIGIN, ssoBase: DEFAULT_SSO_BASE, apiBase: DEFAULT_WEB_ORIGIN }

const applyOrigins = (): void => {
  origins.webOrigin = settings.webOrigin || process.env['TUPO_WEB_ORIGIN'] || DEFAULT_WEB_ORIGIN
  origins.ssoBase = settings.ssoBase || process.env['TUPO_SSO_BASE'] || DEFAULT_SSO_BASE
  // 服务器地址缺省跟着部署站走（桌面与 API 同源），分开给是为了本机联调。
  origins.apiBase = settings.apiBase || process.env['TUPO_API_BASE'] || origins.webOrigin
}

/** 窗口状态：坏文件一律当"没有"，绝不让启动路径抛出去（抛错 = 应用开不起来）。 */
const readWindowState = (file: string): Partial<WindowState> => {
  try {
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Partial<WindowState>) : {}
  } catch {
    return {}
  }
}

const bootstrapPaths = (): void => {
  const paths: PathDeps = {
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    userData: app.getPath('userData'),
    repoRoot: REPO_ROOT,
  }
  distRoot = webDistDir(paths)
  windowFile = windowStateFile(paths)
  settings = resolveSettings({ file: settingsFile(paths), log: (m) => console.error(m) })
  applyOrigins()
  restored = clampWindowState(readWindowState(windowFile), screen.getAllDisplays().map((d) => d.bounds))
  vault = createTokenVault({
    file: tokensFile(paths),
    crypto: {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain) => safeStorage.encryptString(plain),
      decrypt: (bytes) => safeStorage.decryptString(Buffer.from(bytes)),
    },
    io: defaultIo,
    log: (message) => console.error(message),
  })
  // 冷启动灌一次：之后反代在请求路径上同步读内存镜像。
  vault.load()
  pendingLogin = createPendingLogin({
    file: pendingLoginFile(paths),
    log: (message) => console.error(message),
  })
}

const saveWindowState = (): void => {
  if (win === null || win.isDestroyed() || win.isMinimized()) return
  const b = win.getBounds()
  const next: WindowState = { ...b, maximized: win.isMaximized() }
  mkdirSync(dirname(windowFile), { recursive: true })
  writeFile(windowFile, JSON.stringify(next), { flag: 'w' }, (e) => {
    if (e !== undefined && e !== null) console.error(`窗口位置存不下来（${e.message}）：下次启动会回到默认大小与位置。`)
  })
}

const readOrNull = async (filePath: string): Promise<ArrayBuffer | null> => {
  try {
    // `Response` 的 body 类型要 `ArrayBuffer`，而 `Buffer` 在 TS 的 DOM 面里不匹配 `BodyInit`。
    const buf = await readFile(filePath)
    return new Uint8Array(buf).buffer
  } catch {
    return null
  }
}

let win: BrowserWindowType | null = null
/** 应用内登录窗口（`auth-window.ts`）：唯一一条登录通路，不再调 `shell.openExternal`。 */
let authWindow: AuthWindowController | null = null
let tray: TrayHandle | null = null
let quickAdd: QuickAddController | null = null
let scheduler: ReminderScheduler | null = null
let shortcut: ShortcutResult = { ok: false, active: '', reason: null }
let shutdown: Shutdown | null = null
let updater: Updater | null = null
/** `before-quit` 可能来两次（托盘退出 + 系统关机）；第一次拦下跑关闭链，跑完再放行。 */
let quitReady = false
let shutdownStarted = false

/**
 * 更新器（Task 18）：**只在打包态启用**，动态 import —— `electron-updater` 摸 Electron 的 app 对象，
 * 开发态顶层 import 就会抛。事件与状态都只落日志与托盘菜单，不弹模态。
 */
async function initUpdater(): Promise<void> {
  if (!app.isPackaged) {
    console.log('开发态不启用更新器（打包之后才会检查更新）。')
    return
  }
  try {
    const mod = await import('electron-updater')
    const autoUpdater = mod.autoUpdater
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = true
    updater = createUpdater({
      api: autoUpdater as unknown as UpdaterApi,
      isPackaged: app.isPackaged,
      log: (m) => console.log(m),
      onChange: (state, info) => console.log(`更新状态：${state}${info === undefined ? '' : `（${info.version}）`}`),
    })
    void updater.check()
  } catch (e) {
    console.error('更新器没装上（electron-updater 缺失或当前环境不可用），应用照常可用：', e)
  }
}

const reveal = (): void => {
  if (win === null || win.isDestroyed()) {
    openWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

/**
 * 收到一条 `tupor://`：先认 task 那一种，再认登录交接。
 *
 * 登录交接的判据只有一条：深链里回显的编号 == 本机发起那一趟存下的编号。
 * 编号由主进程在拦下 `/auth/native/start` 那一跳时生成并落盘（10 分钟 TTL、读一次即作废）；
 * 渲染进程从不接触它，也没法伪造它。拿不到/对不上就整条丢弃 —— 任何网页都能
 * `location = 'tupor://auth#…'`，不认识这一枚就说明不是这台机器发起的。
 */
const handleDeepLink = (href: string): void => {
  const link = parseDeepLink(href)
  if (link.kind === 'task') {
    reveal()
    win?.webContents.send(IPC.focusTask, { taskId: link.taskId })
    return
  }
  if (link.kind === 'reject') {
    console.error(`丢弃一次深链：${link.reason}`)
    return
  }
  const expected = pendingLogin.take()
  if (!nonceMatches(link.clientNonce, expected)) {
    console.error('丢弃一次登录交接：编号与本机发起的那一趟对不上号（可能是别的页面试图塞进来一份会话），或这一趟已经超过 10 分钟')
    return
  }
  const saved = vault.save({ access: link.handoff.access, refresh: link.handoff.refresh, expiresAt: Date.now() + link.handoff.expiresIn * 1000 })
  if (!saved) console.error('会话凭据没能加密落盘，这一次登录只在当前进程里有效')
  reveal()
  void win?.loadURL('app://tupor/today')
}

const openWindow = (): void => {
  win = new BrowserWindow({
    x: restored.x,
    y: restored.y,
    width: restored.width,
    height: restored.height,
    minWidth: 720,
    minHeight: 480,
    title: 'Tupor',
    show: false,
    webPreferences: {
      // 沙箱 + 隔离 + 不带 Node：spec §8.2 与上游 §13 那一条"Electron 关闭 nodeIntegration"的形状。
      preload: join(HERE, '..', 'preload', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 壳层参数走 argv：沙箱 preload 里同步读得到（实测见 spec §2 M15），首屏就要用，不等 IPC 往返。
      // 三个通道名也从这里递：preload 不写字面量，两端只有 `ipc.ts` 一份来源。
      additionalArguments: [
        `--tupor-web-origin=${origins.webOrigin}`,
        `--tupor-app-version=${APP_VERSION}`,
        `--tupor-reminders-set=${IPC.remindersSet}`,
        `--tupor-reminders-fired=${IPC.remindersFired}`,
        `--tupor-quickadd-channel=${IPC.quickAddText}`,
        `--tupor-auth-channel=${IPC.authStart}`,
        `--tupor-focustask-channel=${IPC.focusTask}`,
      ],
    },
  })
  if (restored.maximized) win.maximize()
  win.once('ready-to-show', () => win?.show())
  win.on('closed', () => {
    win = null
  })
  // 「关闭按钮 = 最小化到托盘」：判据集中在 `shouldHideOnClose`，`quitting` 那一条是
  // "从托盘点退出却退不掉、再点还是退不掉"那种事故的防线。
  win.on('close', (event) => {
    if (shouldHideOnClose({ minimizeToTray: settings.minimizeToTray, quitting })) {
      event.preventDefault()
      win?.hide()
      return
    }
    saveWindowState()
  })
  win.on('resize', saveWindowStateDebounced)
  win.on('move', saveWindowStateDebounced)
  win.on('maximize', saveWindowState)
  win.on('unmaximize', saveWindowState)
  // 窗口里永远只有本地协议：想离开 `app://tupor` 的跳转一律拦下。
  //
  // 这里**不再调 `shell.openExternal`**。旧实现在这一格把 `/auth/native/start` 交给系统浏览器，
  // 而 Windows 的 `ShellExecuteW` 跑在主进程 UI 线程上：默认浏览器关联坏掉/被安全软件接管时它
  // 一直不返回，整扇窗口就点不动了 —— 那是「安装后点登录卡死」的直接现场（`auth-window.ts` 文件头
  // 有完整口径）。现在登录起点改成**应用内登录窗口**：主进程自己开窗、自己拦回跳。
  //
  // 渲染进程递上来的 URL 仍然不参与编号的决定（它拿不到也不需要那一枚），
  // 所以"渲染进程被注入"也伪造不了一次登录发起。
  win.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('app://tupor')) return
    event.preventDefault()
    if (!isAllowedExternal(url, { ssoBase: origins.ssoBase, webOrigin: origins.webOrigin })) {
      console.error(`拦下一次跳转，它不在这条链的名单上：${url.slice(0, 120)}`)
      return
    }
    if (new URL(url).pathname === '/auth/native/start') {
      void authWindow?.start()
      return
    }
    // 名单上只剩认证中心 `/authorize` 这一条旧路径。它现在也不该由主窗口发起（`LoginView` 走
    // `lib/auth-entry.ts` → `desktop.startLogin`）；真到了这里只记一句，绝不再交给系统浏览器。
    console.error(`拦下一次本不该由主窗口发起的登录跳转：${url.slice(0, 120)}`)
  })
  // `target="_blank"`（手机页那枚 APK 下载链接）不进系统浏览器：只放行本部署站的 `/download/`，
  // 走 Electron 自己的下载通路（会弹保存对话框）。其余一律拒绝并留日志。
  win.webContents.setWindowOpenHandler(({ url }) => {
    let sameSite = false
    let download = false
    try {
      const target = new URL(url)
      sameSite = target.origin === new URL(origins.webOrigin).origin
      download = sameSite && target.pathname.startsWith('/download/')
    } catch {
      sameSite = false
    }
    if (download) {
      win?.webContents.downloadURL(url)
      return { action: 'deny' }
    }
    console.error(`拦下一次新窗口请求（${sameSite ? '站内但不是下载' : '站外'}）：${url.slice(0, 120)}`)
    return { action: 'deny' }
  })
  void win.loadURL('app://tupor/')
}

let saveTimer: NodeJS.Timeout | null = null
const saveWindowStateDebounced = (): void => {
  if (saveTimer !== null) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    saveWindowState()
  }, 500)
}

app.whenReady().then(() => {
  bootstrapPaths()

  // `tupor://` 协议注册：**兜底，不再承担登录**。安装包里由 electron-builder 的 `protocols:` 写注册表
  // （NSIS 的 per-user 键），这里再补一次运行期注册，覆盖"绿色版/注册表被清理/从旧版本升上来"的现场。
  // 开发态不注册：那会把 electron.exe 挂成系统里的 Tupor 处理器，污染开发机（冒烟用 argv 递深链，不需要它）。
  if (app.isPackaged && !app.setAsDefaultProtocolClient('tupor')) {
    console.error('tupor:// 协议注册失败：从浏览器点深链不会唤起本应用（应用内登录不受影响）。')
  }

  // 应用内登录窗口：登录的唯一通路（`auth-window.ts`）。独立 session 分区是为了让认证中心的 cookie
  // 与主窗口的 `app://tupor` 完全隔离；没有 preload / nodeIntegration，登录页拿不到壳的任何能力。
  authWindow = createAuthWindow({
    makeWindow: () => {
      const options: ConstructorParameters<typeof BrowserWindow>[0] = {
        width: 520,
        height: 720,
        minWidth: 400,
        minHeight: 520,
        title: '登录 Tupor',
        autoHideMenuBar: true,
        show: true,
        webPreferences: {
          partition: 'persist:tupor-auth',
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
        },
      }
      if (win !== null && !win.isDestroyed()) options.parent = win
      return new BrowserWindow(options)
    },
    apiBase: () => origins.apiBase,
    pending: pendingLogin,
    saveTokens: (tokens) => vault.save(tokens),
    log: (message) => console.error(message),
    now: () => Date.now(),
  })
  // 渲染进程只发一次 invoke：主进程开窗、走 SSO、拦回跳、落凭据，最后回 `{ok, reason?}`。
  ipcMain.handle(IPC.authStart, () => authWindow?.start() ?? Promise.resolve({ ok: false, reason: '登录窗口还没准备好，请稍后重试。' }))

  protocol.handle('app', (request) =>
    respond(request, {
      distRoot,
      read: readOrNull,
      proxy: async (req) =>
        proxyApi(
          {
            method: req.method,
            url: req.url,
            headers: req.headers,
            body: req.method === 'GET' || req.method === 'HEAD' ? null : await req.text(),
          },
          { apiBase: origins.apiBase, fetchImpl: fetch, vault, log: (line) => console.log(line), clock: () => Date.now() },
        ),
    }),
  )
  scheduler = createReminderScheduler({
    notify: (item) => {
      if (!Notification.isSupported()) {
        // 系统通知服务不可用时仍要回执一次：否则同一条会在下一轮被无限重排（`notified_keys` 永远不写）。
        console.error('这台机器没有可用的系统通知服务，提醒只在界面上回执、不会弹窗。')
        return
      }
      const notice = new Notification({ title: item.title, body: item.body })
      notice.on('click', () => {
        reveal()
        win?.webContents.send(IPC.focusTask, { taskId: item.taskId })
      })
      notice.show()
    },
    onFired: (key) => win?.webContents.send(IPC.remindersFired, key),
    log: (message) => console.error(message),
  })
  // 睡眠/唤醒：睡一夜回来时把已经过点的立刻补响（spec §10 第 7 格；算法可验，真机睡眠仍记欠账）。
  powerMonitor.on('resume', () => scheduler?.rearm())

  quickAdd = createQuickAdd({
    createWindow: () => new BrowserWindow(quickAddWindowOptions(
      join(HERE, '..', 'preload', 'quick-add.cjs'), IPC.quickAddText, IPC.quickAddNotice,
    )),
    noticeChannel: IPC.quickAddNotice,
    hasSession: () => vault.accessToken() !== null,
    focusMain: reveal,
    forward: (payload) => win?.webContents.send(IPC.quickAddText, payload),
    log: (message) => console.error(message),
  })

  // 两条 IPC 入口各只有一个：提醒排期（全量替换）与快速添加（一行文字）。
  // 校验都在这里做：渲染进程递进来的是 `any`，一条坏 payload 足够让排期整批失效。
  ipcMain.on(IPC.remindersSet, (_event, payload: unknown) => {
    if (!isScheduleList(payload)) {
      console.error('提醒排期被拒：payload 形状不对（不是数组 / 超过 256 条 / 某条缺字段）')
      return
    }
    scheduler?.set(payload)
  })
  ipcMain.on(IPC.quickAddText, (_event, payload: unknown) => {
    quickAdd?.submit(payload)
  })

  tray = createTrayWindow({
    iconPath: join(distRoot, 'icons', 'icon-192.png'),
    onShow: reveal,
    onQuickAdd: () => quickAdd?.open(),
    onCheckUpdate: () => { void updater?.check() },
    onInstallUpdate: () => { updater?.install() },
    onQuit: () => {
      quitting = true
      app.quit()
    },
    log: (m) => console.error(m),
  })
  // 更新器：打包态才真检查（`initUpdater` 内部再判一次 `app.isPackaged`，这里调用点不再写第二道门）。
  void initUpdater()
  // 全局快捷键：首选失败回落到缺省键，两者都失败就留一句中文（注册结果会显示在设置页）。
  shortcut = installShortcut(settings.shortcut, () => quickAdd?.open(), {
    registry: { register: (a, cb) => globalShortcut.register(a, cb), unregister: (a) => globalShortcut.unregister(a) },
    log: (m) => console.error(m),
  })
  if (!shortcut.ok && shortcut.reason !== null) console.error(shortcut.reason)

  shutdown = createShutdown({
    steps: [
      { name: '全局快捷键', run: () => uninstallShortcut(shortcut.active, { register: () => false, unregister: (a) => globalShortcut.unregister(a) }) },
      { name: '提醒排期', run: () => scheduler?.stop() },
      { name: '快速添加小窗', run: () => quickAdd?.close() },
      // 登录窗口也是"活 handle"：退出时先按"没有完成"落定那一趟，再让进程走。
      { name: '登录窗口', run: () => authWindow?.close() },
      { name: '托盘', run: () => { tray?.destroy(); tray = null } },
      { name: '窗口状态', run: () => { saveWindowState(); if (saveTimer !== null) { clearTimeout(saveTimer); saveTimer = null } } },
    ],
    log: (m) => console.error(m),
  })
  // 缺省 `openAtLogin:false` 时这一句一次都不写注册表（spec R-P2-7、§2 M11）。
  applyAutoStart(settings.openAtLogin, (m) => console.log(m))
  const first = findSchemeArg(process.argv.slice(1))
  openWindow()
  if (first !== null) handleDeepLink(first)
})

// 装机后从浏览器点深链、应用**已经开着**的那一条：argv 交给第一个实例（spec §2 M10）。
app.on('second-instance', (_event, argv) => {
  const href = findSchemeArg(argv)
  if (href !== null) handleDeepLink(href)
  else reveal()
})

app.on('before-quit', (event) => {
  quitting = true
  if (quitReady) return
  // 第一次：拦下退出，跑关闭链（每一步都有上界，见 `shutdown.ts`），跑完再真正退。
  event.preventDefault()
  if (shutdownStarted) return
  shutdownStarted = true
  void (shutdown?.run() ?? Promise.resolve({ ok: [], failed: [] })).finally(() => {
    quitReady = true
    app.quit()
  })
})

app.on('window-all-closed', () => {
  // 关窗口=最小化时窗口是被藏起来的，走到这里说明确实没有窗口了：该退就退。
  app.quit()
})

app.on('activate', () => {
  if (win === null || win.isDestroyed()) openWindow()
  else reveal()
})
