import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Windows 安装器的 `tupor://` 协议注册（2026-11-09 补）。
 *
 * 这一格存在的理由是一条实测事实：`electron-builder` 的 `protocols:` 配置**只被
 * macOS / Linux / AppX 目标读取**，NSIS 目标完全不读它。所以 Windows 上真正的安装期注册
 * 只能落在 `buildResources/installer.nsh` 的 `customInstall` 宏里。删掉那份文件、或者把宏名写错，
 * 装完从浏览器点 `tupor://` 就会找不到处理程序 —— 而开发态（argv 直接递深链）看不出来。
 *
 * 这里读源码而不跑 NSIS：安装器本身要 Windows 上真双击才能验（本机被策略拦住，见 README §9.4）；
 * 源码级能钉住"注册写在哪、写的是哪个键、卸载删不删"。
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..', '..')
const NSH = readFileSync(join(REPO, 'apps', 'desktop', 'build', 'installer.nsh'), 'utf-8')
const YML = readFileSync(join(REPO, 'apps', 'desktop', 'electron-builder.yml'), 'utf-8')

describe('Windows 安装器的 tupor:// 协议注册', () => {
  it('customInstall 写 SHELL_CONTEXT 下的 tupor 协议键（含 URL Protocol 与 open 命令）', () => {
    expect(NSH).toContain('!macro customInstall')
    expect(NSH).toContain('Software\\Classes\\tupor')
    expect(NSH).toContain('"URL Protocol"')
    expect(NSH).toContain('Software\\Classes\\tupor\\shell\\open\\command')
    expect(NSH).toContain('${APP_EXECUTABLE_FILENAME}')
    // 命令里必须带 "%1"，否则系统不会把被点的那条 URL 交给应用。
    expect(NSH).toContain('"%1"')
  })

  it('customUnInstall 删掉同一个键（卸载后不能留下一个指向已删除 exe 的处理程序）', () => {
    expect(NSH).toContain('!macro customUnInstall')
    expect(NSH).toContain('DeleteRegKey SHELL_CONTEXT "Software\\Classes\\tupor"')
  })

  it('electron-builder.yml 不再把 Windows 注册寄托在 protocols: 上（NSIS 不读它）', () => {
    expect(YML).not.toMatch(/^protocols:/m)
  })
})

/**
 * 便携包（2026-11-13 加）。
 *
 * 为什么要有它：本机实测 NSIS 安装器跑不动（`/S` 退出码 0 却不落文件、GUI 停在「正在安装」，
 * 同一个 0.1.0 包行为相同 —— 见 README §9.4 第 2 条）。便携包是"装不上时还能用"的那条路，
 * 它的存在必须**同时**钉在两处：`electron-builder.yml` 里真的产这个目标，README 里真的写了
 * 它与安装器的差别（不写注册表、不自动更新）—— 只改一处就会出现"文档承诺了但没产物"或反过来。
 */
describe('便携包（zip）目标', () => {
  it('win.target 同时有 nsis 与 zip（两条分发并行，不是二选一）', () => {
    expect(YML).toMatch(/-\s*target:\s*nsis/)
    expect(YML).toMatch(/-\s*target:\s*zip/)
  })

  it('README 写清了便携包的三条代价：不写注册表、不进开始菜单、不参与自动更新', () => {
    const readme = readFileSync(join(REPO, 'README.md'), 'utf-8')
    expect(readme).toContain('便携')
    expect(readme).toContain('不参与自动更新')
    expect(readme).toMatch(/不写注册表|不进开始菜单/)
  })
})
