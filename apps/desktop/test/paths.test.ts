import { describe, expect, it } from 'vitest'
import { sep } from 'node:path'
import { settingsFile, tokensFile, webDistDir, windowStateFile, type PathDeps } from '../src/main/paths.js'

/**
 * `paths.ts` 的四格判据（Task 1 Step 1）：打包内外两条 dist 通路、两份 userData 派生文件、
 * 以及一条"绝不落进 app.asar"的硬约束 —— extraResources 放进去的 `resources/web` 是 asar 的兄弟，
 * 拼成 `app.asar/web` 的话窗口只会白屏，日志里一句线索都没有。
 */
const packaged: PathDeps = { isPackaged: true, resourcesPath: `C:${sep}Program Files${sep}Tupor${sep}resources`, userData: `C:${sep}Users${sep}me${sep}AppData${sep}Roaming${sep}Tupor`, repoRoot: `X:${sep}never` }
const dev: PathDeps = { isPackaged: false, resourcesPath: `C:${sep}unused`, userData: `C:${sep}Users${sep}me${sep}AppData${sep}Roaming${sep}Tupor-dev`, repoRoot: `C:${sep}repo${sep}Tupor` }

describe('webDistDir：打包内外的两条通路', () => {
  it('打包态 = resourcesPath 旁边的 web 目录，且绝不落进 app.asar 里面', () => {
    const got = webDistDir(packaged)
    expect(got).toBe(`${packaged.resourcesPath}${sep}web`)
    expect(got).not.toContain('app.asar')
  })

  it('开发态 = 仓库里的 apps/web/dist（与打包态不同源，一份 dist 两端用的那条）', () => {
    expect(webDistDir(dev)).toBe(`${dev.repoRoot}${sep}apps${sep}web${sep}dist`)
    expect(webDistDir(dev)).not.toBe(webDistDir(packaged))
  })

  it('isPackaged 是唯一分岔口：resourcesPath 与 repoRoot 各自只在自己的那一支被读到', () => {
    // 开发态的 resourcesPath 是一个故意的诱饵值，出现在结果里就说明分岔写反了。
    expect(webDistDir(dev)).not.toContain('unused')
    expect(webDistDir(packaged)).not.toContain('never')
  })
})

describe('userData 派生的那两份文件', () => {
  it('settings.json、tokens.enc 与 window.json 都从同一个 userData 拼出来', () => {
    for (const deps of [packaged, dev]) {
      expect(settingsFile(deps).startsWith(deps.userData)).toBe(true)
      expect(tokensFile(deps).startsWith(deps.userData)).toBe(true)
      expect(windowStateFile(deps).startsWith(deps.userData)).toBe(true)
    }
  })

  it('三份文件各是各的名字（凭据与窗口状态混在一份里，一次拖拽就会重写整份设置）', () => {
    expect(tokensFile(packaged).endsWith('tokens.enc')).toBe(true)
    expect(settingsFile(packaged).endsWith('settings.json')).toBe(true)
    expect(windowStateFile(packaged).endsWith('window.json')).toBe(true)
  })
})
