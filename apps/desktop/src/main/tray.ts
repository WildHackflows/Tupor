import type { MenuItemConstructorOptions } from 'electron'
import { Menu, app, nativeImage, Tray } from './electron.js'
import { existsSync } from 'node:fs'

/**
 * 托盘与"关窗口 = 最小化"这一族（计划 Task 11）。
 *
 * 三条不是可选的：
 * ① `appUserModelId` 必须在 `app.whenReady()` 之前设好，否则 Windows 上一条通知都不会弹
 *    （上游 §8.2 写的这条在本仓不是洁癖，是 spec §2 M7 量的那个前提）；
 * ② 「退出」必须走一条真正的退出路径：先立 `quitting` 标记再 `app.quit()`。
 *    漏了标记就是"点退出没反应、再点还是没反应"（`shouldHideOnClose` 的那条 `quitting` 判据就是它）；
 * ③ 图标用 `apps/web/dist/icons/icon-192.png` —— 与 PWA 同一份资产，不在这儿再画一遍品牌图。
 *    找不到时退回一张 1×1 的空图并留一句中文：托盘按钮点不开比看不见更难查。
 */
export interface TrayDeps {
  iconPath: string
  onShow: () => void
  onQuickAdd: () => void
  onQuit: () => void
  /** 托盘里的「检查更新」；开发态不接（更新器自己也是 disabled）。 */
  onCheckUpdate?: () => void
  /** 有已下载的更新时，用户点这一项才安装（不弹模态打扰）。 */
  onInstallUpdate?: () => void
  log: (message: string) => void
}

export interface TrayHandle {
  destroy: () => void
}

export function createTrayWindow(deps: TrayDeps): TrayHandle {
  const image = existsSync(deps.iconPath) ? nativeImage.createFromPath(deps.iconPath) : nativeImage.createEmpty()
  if (!existsSync(deps.iconPath)) deps.log(`托盘图标找不到（${deps.iconPath}），先用空白图顶上：托盘还能点，但看不见图案。`)

  const tray = new Tray(image)
  tray.setToolTip('Tupor 待办')
  const menu: MenuItemConstructorOptions[] = [
    { label: '显示主窗口', click: () => deps.onShow() },
    { label: '快速添加', click: () => deps.onQuickAdd() },
  ]
  if (deps.onCheckUpdate !== undefined) {
    menu.push({ type: 'separator' }, { label: '检查更新', click: () => deps.onCheckUpdate?.() })
    if (deps.onInstallUpdate !== undefined) menu.push({ label: '安装已下载的更新', click: () => deps.onInstallUpdate?.() })
  }
  menu.push({ type: 'separator' }, { label: '退出 Tupor', click: () => deps.onQuit() })
  tray.setContextMenu(Menu.buildFromTemplate(menu))
  tray.on('click', () => deps.onShow())
  tray.on('double-click', () => deps.onShow())

  return {
    destroy: () => tray.destroy(),
  }
}

/**
 * 开机自启。**只在用户明确要求时才写**：`openAtLogin` 缺省 false，此时一次 `setLoginItemSettings` 都不调
 * （spec §2 M11：连读都只读不写；改用户机器的启动项是需要他点一次的动作）。
 */
export function applyAutoStart(enable: boolean, log: (message: string) => void): void {
  if (!enable) return
  try {
    app.setLoginItemSettings({ openAtLogin: true, name: 'Tupor' })
    log('已按设置项把 Tupor 加入开机自启。')
  } catch (e) {
    log(`开机自启设不上（${String(e instanceof Error ? e.message : e)}）：应用照常可用，可以到 Windows 设置里自己加。`)
  }
}
