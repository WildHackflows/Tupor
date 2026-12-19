import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Task 36 收尾（控制器）：把「README 会不会说谎」从人工核对变成断言。
 *
 * 起因是 Task 36 报告 §5 那条诚实结论 —— 它跑 R47-7 的三条变异（把 `smoke:entry` 改成不存在的
 * `smoke:entries`、整段删掉「因环境未验」、把规模数 869 改成 9999），**一条都不红**：
 * 全仓没有任何断言读根 README.md，那一句"README 里每条命令都真跑过"当时只有人眼看这一层。
 * 断言本体在 `tools/audit-readme-commands.mjs`，这边钉的是**护栏的 id 集合 + 退出码 + 两份文档都提到了它**，
 * 与 `docker-deploy.test.ts` 同一套做法：从工具里摘掉一条检查，这里就会红。
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..', '..', '..')
const TOOL = path.join(REPO, 'tools', 'audit-readme-commands.mjs')
const README = path.join(REPO, 'README.md')
const TOOLS_README = path.join(REPO, 'tools', 'README.md')
const read = (p: string): string => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

/** 七条检查的 id。摘一条、改名或让工具提前 return 都会让下面那条用例红。 */
const EXPECTED_IDS = [
  'readme:every-script-documented',
  'readme:file-line-refs-exist',
  'readme:named-line-refs-point-at-the-name',
  'readme:no-ghost-commands',
  'readme:per-leg-sums-equal-total',
  'readme:scale-numbers-agree',
  'readme:unverified-section-present',
  // `tools:` 前缀排在所有 `readme:` 之后 —— 那条用例比的是**排过序**的数组，位置错了不是判据错了，是这里没排。
  'self:check-count',
  'tools:every-tool-documented',
]

describe('README 的机器可读护栏（Task 36 §5 那条「只有人工核对」的补强）', () => {
  const run = spawnSync(process.execPath, [TOOL], { encoding: 'utf-8', timeout: 60_000 })
  const out = `${run.stdout ?? ''}${run.stderr ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '')
  const ids = [...out.matchAll(/^(?:PASS|FAIL)\s+(\S+)\s/gm)].map((m) => m[1] ?? '').filter((s) => s !== '')

  it('工具自己跑得出退出码 0（跑不出来就是 README 与仓库现状漂了，不是测试坏了）', () => {
    expect(run.status, `退出码 ${String(run.status)}，输出尾部：${out.slice(-400)}`).toBe(0)
  })

  it('护栏的 id 集合与用例里钉住的那一份一字不差', () => {
    expect([...ids].sort(), `实际发出的检查：${ids.join(' ')}`).toEqual(EXPECTED_IDS)
  })

  it('README 的命令矩阵与 tools/README.md 都提到了这条新护栏（否则它等于没交付）', () => {
    expect(read(README), 'README 里没有 node tools/audit-readme-commands.mjs 这一行').toContain('tools/audit-readme-commands.mjs')
    expect(read(TOOLS_README), 'tools/README.md 少那一行').toContain('audit-readme-commands.mjs')
  })

  it('存在性规则真的在跑，不是靠"整行豁免"糊过去的', () => {
    // 正文有一句「不存在 npm run dev:auth…」。豁免的存在性规则要能同时做到：
    // ① 这句不被当成谎（工具退 0 已由上面那条证明），② 换一个不带豁免措辞的行就必须报。
    const md = read(README)
    expect(md, '那句"不存在 npm run dev:auth"不见了 —— 豁免分支就没人在跑了').toContain('不存在** `npm run dev:auth`')
    const ghost = spawnSync(process.execPath, ['-e',
      'import("./tools/audit-readme-commands.mjs").then(m=>{const c=m.checkReadme();process.exit(c.some(x=>!x.ok)?1:0)})'],
      { cwd: REPO, encoding: 'utf-8', timeout: 60_000 })
    expect(ghost.status, '把 README 原样交给 checkReadme 应当全过').toBe(0)
  })
})
