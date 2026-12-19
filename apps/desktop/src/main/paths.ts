import { join } from 'node:path'

/**
 * 主进程路径的唯一来源（spec §4 的 `paths.ts`）。
 *
 * 两条通路必须住在一个文件里：打包态 `web` 目录是 `resources/web`（`app.asar` 的**兄弟**，
 * 由 electron-builder 的 extraResources 放进去），开发态是仓库里的 `apps/web/dist`。
 * 分两处写迟早有一处漂，而"窗口白屏但日志没有线索"是那一格的唯一症状。
 *
 * 依赖全部注入、函数全是纯的：主进程测试起真 Electron 太贵，路径拼错这件事必须在 node 层就能断。
 */
export interface PathDeps {
  /** `app.isPackaged`。 */
  isPackaged: boolean
  /** Electron 的 `process.resourcesPath`，只在打包态有意义。 */
  resourcesPath: string
  /** `app.getPath('userData')`，Windows 上是 `%APPDATA%\Tupor`。 */
  userData: string
  /** 仓库根，开发态用它找 `apps/web/dist`。 */
  repoRoot: string
}

/** 静态产物的根。`scheme.ts` 的一切文件读取都以它为界（路径穿越的判据也在这里）。 */
export const webDistDir = (d: PathDeps): string =>
  d.isPackaged ? join(d.resourcesPath, 'web') : join(d.repoRoot, 'apps', 'web', 'dist')

/** 桌面自己的设置（`openAtLogin` / `minimizeToTray` / `apiBase` / `shortcut` / 窗口位置）。 */
export const settingsFile = (d: PathDeps): string => join(d.userData, 'settings.json')

/** safeStorage 加密后的会话凭据（spec R-P2-3：令牌只在这里出现，永不进渲染进程）。 */
export const tokensFile = (d: PathDeps): string => join(d.userData, 'tokens.enc')

/**
 * 窗口位置尺寸单独一份，不塞进 `settings.json`：它的写入频率是"每次改窗口"，
 * 与用户那一份设置混在一起就等于让一次拖拽去重写整份设置文件（读—改—写那条纪律见 `settings.ts`）。
 */
export const windowStateFile = (d: PathDeps): string => join(d.userData, 'window.json')

/**
 * "这一趟登录是我发起的"那一枚编号（`pending-login.ts`）。它不是密钥，
 * 单独一份是为了让应用在浏览器那一趟之间被关掉再打开时仍认得回来；TTL 由那一模块管。
 */
export const pendingLoginFile = (d: PathDeps): string => join(d.userData, 'pending-login.json')
