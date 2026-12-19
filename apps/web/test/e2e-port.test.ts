import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * `#22`：e2e 那台一次性服务器原先**只有** `E2E_PORT = 4411` 这一个形状，而它是 Playwright 求值 config 时
 * 就定下来的（config 早于 globalSetup 跑，所以端口必须写在这里 —— `playwright.config.ts` 顶部第 ③ 条记着这条约束）。
 * 后果实测过：两条车道同时跑整条 e2e，第二台 `listen` 直接 `EADDRINUSE`，只能串行。
 *
 * 为什么这里没有 `import { E2E_PORT } from '../playwright.config'`：那枚 config **不在** `apps/web/tsconfig.json`
 * 的文件清单里（它跑在 Playwright 的运行时，不在浏览器产物里），静态 import 会被 `npm run typecheck` 判
 * TS2307 —— 本轮就是这么红过一次。宁可全部走"起真进程去 import"这条路：它同时把
 * **config 的加载期**也测到了（语法错、顶层抛错、`use.baseURL` 拼错，都在真 import 里现形，
 * 而不是等 e2e 跑起来才炸）—— 上一刀刚被"`readFileSync` 型用例对真语法错全绿"教育过。
 */
const CONFIG = path.resolve(import.meta.dirname, '..', 'playwright.config.ts')
const ROOT = path.resolve(import.meta.dirname, '..', '..', '..')

interface Probed { port: number; base: string; handedOff: string }

const SCRIPT = [
  `const m = await import(${JSON.stringify(pathToFileURL(CONFIG).href)})`,
  'const cfg = m.default',
  'process.stdout.write(JSON.stringify({ port: m.E2E_PORT, base: cfg.use.baseURL, handedOff: process.env.E2E_APP_PORT }))',
].join('\n')

/** 起一个真进程去 import 那份 config，并把它的顶层副作用（把端口交回 env）一起量回来。 */
function probeConfig(env: Record<string, string | undefined>): Probed {
  return JSON.parse(spawnNode(SCRIPT, env).text) as Probed
}

/**
 * 优先用 Node 的原生去型（本机实测 0.63s，而 `--import tsx` 要 1.2–1.8s —— 那半秒的差在整条腿并行时
 * 会把旁边几条 5 秒预算的用例顶超时，本轮就是这么红的三条）。
 * 但仓库的 `engines` 写的是 `>=22.0.0`，而原生 `.ts` import 要到 22.6/22.18 才有 ⇒ 那种机器上退回 tsx，
 * 两条路都失败才把原文交出去（不许静默换实现而不告诉读的人）。
 */
function spawnNode(script: string, env: Record<string, string | undefined>): { code: number; text: string } {
  const run = (args: string[]) => {
    try {
      return { code: 0, text: execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env } }) }
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string }
      return { code: err.status ?? 1, text: `${String(err.stderr ?? '')}${String(err.stdout ?? '')}` }
    }
  }
  const native = run(['--input-type=module', '-e', script])
  if (native.code === 0 && native.text.trim().length > 0) return native
  const viaTsx = run(['--import', 'tsx', '--input-type=module', '-e', script])
  if (viaTsx.code === 0 && viaTsx.text.trim().length > 0) return viaTsx
  return { code: 1, text: `原生与 tsx 两条路都起不来看这份 config：\n[原生] ${native.text}\n[tsx] ${viaTsx.text}` }
}

/** 非法值那两发要拿到子进程的原文，所以单独一条能留 stderr 的路径。 */
function probeFails(raw: string): { code: number; text: string } {
  const p = spawnNode(SCRIPT, { E2E_APP_PORT: raw })
  return p.code === 0 ? { code: 0, text: p.text } : { code: 1, text: p.text }
}

describe('e2e 的端口：env 可以指定，非法就拒绝启动（不是悄悄回落缺省）', { timeout: 20_000 }, () => {
  it('① `E2E_APP_PORT` 设了就用它，`baseURL` 跟着走同一个数', () => {
    const p = probeConfig({ E2E_APP_PORT: '4599' })
    expect(p.port).toBe(4599)
    expect(p.base).toBe('http://127.0.0.1:4599')
  })

  it('② 没设的时候缺省还是 4411（文档 §4 那些实跑原文引用的就是这个缺省）', () => {
    const p = probeConfig({ E2E_APP_PORT: undefined })
    expect(p.port).toBe(4411)
    expect(p.base).toBe('http://127.0.0.1:4411')
  })

  it('③ config 把选中的数交回 `process.env.E2E_APP_PORT`，栈那边只认 env —— 两处必须同一个数', () => {
    const p = probeConfig({ E2E_APP_PORT: '4602' })
    expect(p.handedOff).toBe('4602')
    expect(p.base, 'baseURL 与交给栈的那枚不是同一个数，就是各写两份又漂了').toBe(`http://127.0.0.1:${String(p.port)}`)
  })

  it('④ 非法端口当场拒绝（`abc` 与 70000 各一发），报错里要点名那枚环境变量', () => {
    for (const raw of ['abc', '70000']) {
      const r = probeFails(raw)
      expect(r.code, `E2E_APP_PORT=${raw} 应当非 0 退出`).not.toBe(0)
      expect(r.text).toContain('E2E_APP_PORT')
    }
  })

  it('⑤ 换端口不影响用例发现：Playwright 真跑 `--list` 两遍（缺省口与覆盖口），那一行必须一字不差', () => {
    // 这一发同时管两件事：端口不是被"发现"依赖的东西（换口不影响 49 条这套用例），
    // 而且**换了口之后 config 仍然能被 Playwright 自己加载**（第 ④ 那两发是 node 直接 import，
    // 这一发才是走 Playwright 的加载器 —— 它要是在求值期抛，`--list` 会直接失败）。
    const list = (env: Record<string, string | undefined>): string => {
      // 走 `process.execPath` + cli.js，而不是 `.bin/playwright`（那是个 .cmd）——
      // 本轮变异脚本前两版就是被 `execFileSync('npx')` 骗过一次：Windows 上不带 shell 直接 spawn .cmd 会 EINVAL，
      // 结果拿到"非 0 + 空输出"这种看着像红、其实一条都没跑的读数。
      const out = execFileSync(process.execPath,
        [path.join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '--list'],
        { cwd: path.join(ROOT, 'apps', 'web'), encoding: 'utf8', env: { ...process.env, ...env } })
      const m = /Total: \d+ tests in \d+ files/.exec(out)
      if (m === null) throw new Error(`--list 没打出 "Total: N tests in M files" 那一行：${out.slice(0, 200)}`)
      return m[0]
    }
    const asDefault = list({ E2E_APP_PORT: undefined })
    const asOverride = list({ E2E_APP_PORT: '4631' })
    expect(asOverride).toBe(asDefault)
  })
})
