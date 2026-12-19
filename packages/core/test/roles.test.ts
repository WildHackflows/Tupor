import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { ROLE_VALUES, isUserRole } from '../src/index.js'

/**
 * 角色名单只许有一份（specs/2026-10-03 之后的收口，本轮"修复全部剩余问题"里的一条）。
 *
 * 为什么要 core 的用例去扫**两个消费者**：`ROLE_VALUES` 住进 core 的唯一理由就是
 * web 与服务端不再各抄一份；而"不再抄"这件事本身需要一个会红的东西守着 —— 否则下一次有人
 * 在某个 `isXxxRole` 里顺手写回三个字面量，编译照样过，直到认证中心加第四档才露形。
 * core 平台无关那条纪律管的是**源码**（`src/**` 不许 import 宿主能力），测试读盘不属于那一格。
 */

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
/** 扫两端源码；`dist/`、`node_modules/` 与测试夹具（那里出现角色值是**数据**，不是名单）都不在内。 */
const SCAN_ROOTS = ['apps/web/src', 'apps/server/src', 'packages/core/src']
const SELF = 'packages/core/src/types.ts'

const sources = (root: string): string[] => {
  const abs = path.join(REPO, ...root.split('/'))
  return readdirSync(abs, { recursive: true, encoding: 'utf8' })
    .filter((f): f is string => typeof f === 'string' && /\.(ts|vue)$/.test(f) && !f.includes('node_modules'))
    .map((f) => `${root}/${String(f).replace(/\\/g, '/')}`)
    .filter((rel) => rel !== SELF)
}

/** 注释里的字面量是给人看的说明，不是声明：先剥注释再扫（与 `shell.test.ts` 的 `stripComments` 同一口径）。 */
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

/** 名单**声明**的三种形状：数组字面量、联合类型、`new Set([...])`。`role: 'superadmin'` 这种数据值不算。 */
const DECLARATION = /=\s*\[\s*'superadmin'|'superadmin'\s*\|\s*'admin'|new Set<string>\(\[\s*'superadmin'/

describe('角色名单的单一来源', () => {
  it('名单就是那三档，顺序与内容一字不差（界面那张中文对照表按它键死）', () => {
    expect([...ROLE_VALUES]).toEqual(['superadmin', 'admin', 'user'])
  })

  it('判据只认这三档，别的一律拒（外部输入：`/api/token`、`/api/me`、localStorage 里那份身份元数据）', () => {
    for (const ok of ROLE_VALUES) expect(isUserRole(ok), `${ok} 应当被认`).toBe(true)
    for (const bad of ['Superadmin', 'user ', '', 'owner', 'root', '__proto__', 'constructor']) {
      expect(isUserRole(bad), `不该被认：${bad}`).toBe(false)
    }
    expect(isUserRole(undefined)).toBe(false)
    expect(isUserRole(null)).toBe(false)
    expect(isUserRole(7)).toBe(false)
    expect(isUserRole({ role: 'user' })).toBe(false)
  })

  it('core 之外没有任何一份第二声明（抄回字面量就会在这一格红）', () => {
    const files = SCAN_ROOTS.flatMap(sources)
    expect(files.length, '扫描名单本身不能是空的，空集等于这条护栏在空转').toBeGreaterThan(10)
    const offenders = files
      .filter((rel) => DECLARATION.test(stripComments(readFileSync(path.join(REPO, ...rel.split('/')), 'utf8'))))
      .map((rel) => rel)
    expect(offenders, `这些地方又抄了一遍名单：${offenders.join(' ｜ ')}`).toEqual([])
  })
})
