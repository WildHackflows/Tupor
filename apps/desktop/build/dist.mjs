#!/usr/bin/env node
/**
 * 本机可复跑的 electron-builder 入口（计划 Task 16 Step 2）。
 *
 * 为什么不在 electron-builder.yml 里写 mirror：`ELECTRON_MIRROR` 与
 * `ELECTRON_BUILDER_BINARIES_MIRROR` 是**本机网络特有的坑**（2026-10-05 spike：本机 GitHub
 * 完全不通，npmmirror 才下得动 Electron 与 NSIS/7zip），不是项目约定；写进 `.npmrc` / CI
 * 会把一台机器的网络问题变成所有环境的隐式前提。放在这个 npm script 里，跑 `npm run dist`
 * 的人才拿到这两枚，且是可读可改的一行。
 *
 * 根 package.json 的 `dist:desktop` 目前是裸 `electron-builder --config …`（Lead 统一收口，
 * 本任务不改）。本脚本与它等价，只是多注入两枚环境变量并固定 CWD = 仓库根 —— 于是
 * `npm -w @tupor/desktop run dist` 与 `npm run dist:desktop` 产出落在同一个 out/。
 *
 * 用法：npm -w @tupor/desktop run dist [-- --dir]
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** build → apps/desktop → apps → 仓库根。 */
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')

const MIRRORS = {
  ELECTRON_MIRROR: 'https://cdn.npmmirror.com/binaries/electron/',
  ELECTRON_BUILDER_BINARIES_MIRROR: 'https://npmmirror.com/mirrors/electron-builder-binaries/',
}

/** 解析 electron-builder 的 CLI 入口；解析不到时回落到 hoisted node_modules 的确定路径。 */
const resolveCli = () => {
  try {
    return createRequire(import.meta.url).resolve('electron-builder/cli.js')
  } catch {
    return path.join(REPO_ROOT, 'node_modules', 'electron-builder', 'cli.js')
  }
}

const child = spawn(
  process.execPath,
  [resolveCli(), '--config', path.join('apps', 'desktop', 'electron-builder.yml'), ...process.argv.slice(2)],
  { cwd: REPO_ROOT, env: { ...process.env, ...MIRRORS }, stdio: 'inherit' },
)

child.on('error', (error) => {
  console.error(`跑不起来 electron-builder：${error.message}`)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  if (signal !== null) {
    console.error(`electron-builder 被信号 ${signal} 结束`)
    process.exit(1)
  }
  process.exit(code ?? 1)
})
