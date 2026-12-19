import path from 'node:path'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// 服务端配置面的三方对齐：`config.ts` 读的环境变量 ↔ 两份 `.env.example` ↔ `docs/DEPLOY.md` §2 那张表，
// 再加一条「ServerConfig 的每个字段都得有人读」。断言本体在 `tools/validate-env-surface.mjs`，
// 这里钉的是「护栏的 id 集合 + 全部 ok」—— 摘掉工具里任意一条检查，这条用例就红，
// 护栏不会静默变成空壳（与 `docker-deploy.test.ts` 同一份纪律）。
//
// 为什么要有这一份：`task-35-report.md` §5 M3 记着「表里某一行的内容没有任何断言在守」，
// 而摘掉 `WEB_ORIGIN` 那一格当场把 25 处 `config.ts:行号` 冲漂移 —— 说明这类漂移此前已经发生过而没人看见。
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..', '..', '..')
const TOOL = path.join(REPO, 'tools', 'validate-env-surface.mjs')

const EXPECTED_IDS = [
  'config:every-field-has-a-reader-outside-config',
  'config:has-fields',
  'config:reads-something',
  'deploy-md:heading-count-matches-rows',
  'deploy-md:row-citation-mentions-its-own-key',
  'deploy-md:table-covers-config',
  'deploy-md:table-has-no-extra-row',
  'doc:env-key-count-agrees-with-config',
  'doc:web-build-vars-all-named',
  'env-example:deploy-covers-config',
  'env-example:deploy-has-no-dead-key',
  'env-example:server-covers-config',
  'env-example:server-has-no-dead-key',
  'self:check-count',
]

interface Check { id: string, ok: boolean, detail: string }

const runTool = (): { status: number | null, stderr: string, checks: Check[] } => {
  const r = spawnSync(process.execPath, [TOOL, '--json'], { encoding: 'utf-8', cwd: REPO, maxBuffer: 16 * 1024 * 1024 })
  return { status: r.status, stderr: r.stderr, checks: JSON.parse(r.stdout || '[]') as Check[] }
}

const read = (rel: string): string => fs.readFileSync(path.join(REPO, ...rel.split('/')), 'utf-8')

describe('服务端配置面的三方对齐', () => {
  const run = runTool()

  it('护栏脚本自己跑得出退出码 0（跑不出来就是配置面坏了，不是测试坏了）', () => {
    expect(run.status, `stderr:\n${run.stderr}\nstdout 前 4000 字：\n${JSON.stringify(run.checks).slice(0, 4000)}`).toBe(0)
  })

  it('护栏的 id 集合与用例里钉住的那一份一字不差', () => {
    expect(run.checks.map((c) => c.id).sort()).toEqual(EXPECTED_IDS)
  })

  it('每一条护栏都通过，并且带着一句可独立读懂的诊断', () => {
    expect(run.checks.filter((c) => !c.ok).map((c) => `${c.id}  ${c.detail}`)).toEqual([])
    for (const c of run.checks) expect(c.detail, c.id).not.toBe('')
  })

  // 下面两条**不依赖工具**：工具与用例同时被人改松时，配置面本身的错仍然会被这里逮住。
  it('`WEB_ORIGIN` 这条死配置不许复活（config 与两份 `.env.example` 里都不该再有它）', () => {
    // 只管机器要消费的那三份：手册与 README 里按名字讲一段历史是应该的，
    // 而"表里多出一行 WEB_ORIGIN"这种事由 deploy-md:table-has-no-extra-row 那条拦。
    for (const rel of ['apps/server/src/config.ts', 'deploy/.env.example', 'apps/server/.env.example']) {
      expect(read(rel), rel).not.toMatch(/WEB_ORIGIN|webOrigin/)
    }
  })

  it('手册表里每一行的出处行号都指向真的写着那个键的那一行', () => {
    // 这一条与工具里 `deploy-md:row-citation-mentions-its-own-key` 同一条不变量的独立版本：
    // 自己按原文再算一次，不复用工具的输出。
    const cfg = read('apps/server/src/config.ts').replace(/\r\n/g, '\n').split('\n')
    const doc = read('docs/DEPLOY.md').replace(/\r\n/g, '\n').split('\n')
    const start = doc.findIndex((l) => l.startsWith('## 2. 环境变量表'))
    expect(start, 'DEPLOY.md 里找不到「## 2. 环境变量表」').toBeGreaterThanOrEqual(0)
    const rows = doc.slice(start).filter((l) => /^\| `[A-Z0-9_]+` \|/.test(l))
    expect(rows.length, '§2 表里一行都没有').toBeGreaterThan(0)
    for (const row of rows) {
      const key = /^\| `([A-Z0-9_]+)` \|/.exec(row)?.[1] ?? ''
      const cites = [...row.matchAll(/config\.ts:(\d+)(?:-(\d+))?/g)]
      expect(cites.length, `${key} 那一行没写 config.ts 行号`).toBeGreaterThan(0)
      const hit = cites.some((m) => {
        const from = Number(m[1])
        const to = m[2] ? Number(m[2]) : from
        return cfg.slice(from - 1, to).join('\n').includes(key)
      })
      expect(hit, `${key}: 所有 config.ts 行号引用都没写着这个键名（行号漂了）`).toBe(true)
    }
  })
})
