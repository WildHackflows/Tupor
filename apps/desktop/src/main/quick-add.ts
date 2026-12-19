import type { QuickAddText } from '../ipc.js'
import { isQuickAddText } from '../ipc.js'

/**
 * 快速添加小窗（P2 Task 12 / spec R-P2-6）。
 *
 * 这个窗只做一件事：收一行文字，交给主进程，再由主窗口走**既有写路径**（`QuickAdd.vue` 背后那套
 * `parseQuickAdd` + `stores/data.ts`）。它自己：
 * - **不碰库、不碰 API、不起第二个同步引擎** —— 小窗的 preload 与主窗口那份是两个文件，
 *   主窗口那份的 `scheduleReminders` 之类能力它一个都没有；
 * - **只发一条 IPC**（`IPC.quickAddText`），没有第二条通道；
 * - 没登录时给一句中文并把主窗口拉到前面，不许静默丢弃。
 *
 * 这里把"开窗"与"提交"写成可注入的形状，Node 层就能断上面三条；真 Electron 的窗口参数
 * 由 `main.ts` 传给 `open`（见 `main.ts` 里 `createQuickAdd` 的调用点）。
 */
export interface QuickAddWindowLike {
  loadURL: (url: string) => Promise<void>
  show: () => void
  focus: () => void
  isDestroyed: () => boolean
  close: () => void
  webContents: { send: (channel: string, payload: unknown) => void }
}

export interface QuickAddDeps {
  /** 开一扇新窗（真实现是 `new BrowserWindow`；测试给假对象）。 */
  createWindow: () => QuickAddWindowLike
  noticeChannel: string
  hasSession: () => boolean
  focusMain: () => void
  /** 把一行文字交给主窗口（主进程转发到渲染进程的那一处）。 */
  forward: (payload: QuickAddText) => void
  log: (message: string) => void
}

export interface QuickAddController {
  open: () => void
  submit: (payload: unknown) => 'forwarded' | 'rejected' | 'not-logged-in'
  notify: (message: string) => void
  close: () => void
}

/**
 * 小窗加载的 HTML（内联，不新增一条构建产物）。
 *
 * `__tuporQuickAdd` 由 `preload/quick-add.cts` 注入；页面脚本只依赖它，不直接碰 Electron。
 * 空文本与纯空白在页面与主进程各挡一次：页面挡的是"回车没反应"，主进程挡的是"别的进程递进来的坏 payload"。
 */
export const QUICK_ADD_HTML = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>快速添加</title>
<style>
  body { margin:0; font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; background:#fff; color:#111; }
  form { display:flex; flex-direction:column; gap:8px; padding:14px; }
  input { font:inherit; padding:10px 12px; border:1px solid #d4d4d8; border-radius:8px; }
  input:focus { outline:2px solid #2563eb; border-color:#2563eb; }
  .hint { margin:0; color:#6b7280; font-size:12px; min-height:16px; }
  .err { color:#b91c1c; }
  @media (prefers-color-scheme: dark) { body { background:#18181b; color:#f4f4f5; } input { background:#27272a; border-color:#3f3f46; color:inherit; } }
</style>
<form id="f"><input id="t" autofocus placeholder="写一件事，回车保存（支持 今天 / 周五 / #标签 / !3）" />
<p class="hint" id="h">回车保存，Esc 关闭</p></form>
<script>
  const input = document.getElementById('t')
  const hint = document.getElementById('h')
  const api = window.__tuporQuickAdd
  const fail = (message) => { hint.textContent = message; hint.className = 'hint err' }
  if (!api) fail('小窗没有接上主进程（preload 没加载）')
  api && api.onNotice && api.onNotice((message) => fail(message))
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { api && api.close && api.close(); return }
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault()
      const text = input.value
      if (text.trim() === '') return
      api.submit(text)
      input.value = ''
    }
  })
</script>`

/** `data:` 是最短的"本地页面"：不新增路由、不经过网络、不写进 dist。 */
export const quickAddUrl = (html: string = QUICK_ADD_HTML): string =>
  `data:text/html;charset=utf-8,${encodeURIComponent(html)}`

/**
 * 小窗的窗口参数（唯一来源；主进程直接把它交给 `new BrowserWindow`）。
 *
 * 三条不是可选的：`preload` 必须是**小窗自己那一份**（主窗口那份带 `scheduleReminders` 等能力，
 * 给小窗就是让一行文本拥有整壳的权限）；`sandbox`/`contextIsolation` 与主窗口同档；
 * 两个通道名走 `additionalArguments` —— 沙箱 preload 里同步读得到，也不用在 preload 里写字面量。
 */
export interface QuickAddWindowOptions {
  width: number
  height: number
  frame: boolean
  resizable: boolean
  skipTaskbar: boolean
  alwaysOnTop: boolean
  show: boolean
  webPreferences: {
    preload: string
    sandbox: true
    contextIsolation: true
    nodeIntegration: false
    additionalArguments: string[]
  }
}

export function quickAddWindowOptions(preloadPath: string, channel: string, noticeChannel: string): QuickAddWindowOptions {
  return {
    width: 520,
    height: 132,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [`--tupor-quickadd-channel=${channel}`, `--tupor-quickadd-notice=${noticeChannel}`],
    },
  }
}

export function createQuickAdd(deps: QuickAddDeps): QuickAddController {
  let win: QuickAddWindowLike | null = null

  const ensureWindow = (): QuickAddWindowLike => {
    if (win !== null && !win.isDestroyed()) return win
    win = deps.createWindow()
    void win.loadURL(quickAddUrl()).catch((e: unknown) => {
      deps.log(`快速添加小窗加载失败：${String(e instanceof Error ? e.message : e)}`)
    })
    return win
  }

  const close = (): void => {
    if (win === null) return
    if (!win.isDestroyed()) win.close()
    win = null
  }

  const notify = (message: string): void => {
    if (win === null || win.isDestroyed()) return
    win.webContents.send(deps.noticeChannel, message)
  }

  return {
    open: () => {
      const w = ensureWindow()
      w.show()
      w.focus()
    },
    submit: (payload: unknown) => {
      if (!isQuickAddText(payload)) {
        notify('这句话不能当任务标题（空文本或超长），请改一下再试。')
        return 'rejected'
      }
      if (!deps.hasSession()) {
        // 没登录时不许静默丢：把主窗口拉出来让用户看见登录屏（小窗自己留一句中文）。
        notify('请先在主窗口登录，再用快速添加。')
        deps.focusMain()
        return 'not-logged-in'
      }
      deps.forward(payload)
      close()
      return 'forwarded'
    },
    notify,
    close,
  }
}
