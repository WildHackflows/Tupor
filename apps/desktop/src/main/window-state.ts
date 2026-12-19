/**
 * 窗口位置与尺寸的恢复（计划 Task 11）。
 *
 * 这一格的全部价值在"钳位"那一半：存进去的坐标来自**上一次开机时接着的那个屏幕**。
 * 拔掉副屏、换显示器、投影仪拔线之后，那份 `x=4200` 还在 —— 窗口会开在屏幕外，
 * 用户看到的是"程序在任务栏里、点不出来、也拖不回来"。所以判据不是"数字合法"，
 * 而是**结果矩形必须与某个真实屏幕有交集**（`clampWindowState` 的第 ② 步）。
 */
export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface WindowState extends Rect {
  maximized: boolean
}

export const DEFAULT_WIDTH = 1180
export const DEFAULT_HEIGHT = 780
/** 比这更小，侧栏与列表会挤到不可用（界面上没有第二种布局）。 */
export const MIN_WIDTH = 720
export const MIN_HEIGHT = 480

const finite = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
const size = (v: unknown, fallback: number, min: number): number => {
  const n = finite(v, fallback)
  return n < min ? min : n
}

const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y

/**
 * 把盘上读来的那一坨（可能是半截、可能是上一个屏幕布局）修成一个能用的窗口状态。
 * 不抛异常是硬要求：这是启动路径上的一格，抛错就等于应用开不起来。
 */
export function clampWindowState(raw: Partial<WindowState>, displays: Rect[]): WindowState {
  const width = size(raw.width, DEFAULT_WIDTH, MIN_WIDTH)
  const height = size(raw.height, DEFAULT_HEIGHT, MIN_HEIGHT)
  const primary = displays.length > 0 ? displays[0]! : { x: 0, y: 0, width: 1920, height: 1080 }
  const candidate: Rect = {
    x: finite(raw.x, primary.x),
    y: finite(raw.y, primary.y),
    width,
    height,
  }
  if (displays.length === 0) return { ...candidate, maximized: raw.maximized === true }
  if (displays.some((d) => overlaps(candidate, d))) return { ...candidate, maximized: raw.maximized === true }
  // 谁都不挨着 = 那块屏幕不在了：留着尺寸，把窗口拉回主屏正中。
  const centered: Rect = {
    x: Math.round(primary.x + Math.max(0, (primary.width - width) / 2)),
    y: Math.round(primary.y + Math.max(0, (primary.height - height) / 2)),
    width,
    height,
  }
  return { ...centered, maximized: raw.maximized === true }
}

/**
 * 关窗口到底是藏起来还是退出。`quitting` 是"用户从托盘/菜单选了退出"那一档 ——
 * 漏了它，退出就永远退不掉（点退出 → 隐藏 → 进程活着 → 再点退出还是隐藏）。
 */
export const shouldHideOnClose = (opts: { minimizeToTray: boolean; quitting: boolean }): boolean =>
  opts.minimizeToTray && !opts.quitting
