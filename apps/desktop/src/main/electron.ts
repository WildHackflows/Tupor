import { createRequire } from 'node:module'
import type * as Electron from 'electron'

/**
 * Electron 主进程 API 的唯一取用口。
 *
 * 为什么不用 `import { app } from 'electron'`：Electron 的入口是 CommonJS，而主进程产物是 ESM。
 * Node 的 `cjs-module-lexer` 从那份入口里静态认出哪些名字可以当命名导出 —— 2026-11 本机实测
 * `Menu` / `Tray` / `nativeImage` 没有被认出来，于是窗口还没开就抛
 * `SyntaxError: The requested module 'electron' does not provide an export named 'Menu'`
 * （`Playwright._electron` 只把它报成一句 "Process failed to launch!"，主进程日志里才有真话）。
 *
 * `createRequire(...)('electron')` 走的是 Electron 自己的 CJS 加载路径，不依赖静态导出探测，
 * 因此不会随 Node 版本的 lexer 行为漂。所有主进程模块都从这里取，别各自写一份。
 */
const require = createRequire(import.meta.url)
const electron = require('electron') as typeof Electron

export const {
  app, BrowserWindow, Menu, Tray, nativeImage, protocol, safeStorage, screen, shell,
  ipcMain, Notification, powerMonitor, dialog, globalShortcut,
} = electron
