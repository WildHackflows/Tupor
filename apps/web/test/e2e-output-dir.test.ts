import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * `#22` 收尾：两条 e2e 车道并行**红**的时候，Playwright 的 `outputDir`（trace/截图）原先指向同一个目录，
 * 两边产物混在一处、事后读不出哪一份属于哪条车道（§9.1-22 末段点名留着的那条小瑕疵）。
 *
 * 判据形状：**真执行**，不是"读 config 源码断字符串"。
 * ① 起两个子进程真 import `playwright.config.ts`（各自带一枚 `E2E_APP_PORT`），读出 config **求值之后**
 *    的 `outputDir`（顺带钉住端口在求值期就定下来了这条约束）；
 * ② 用 `fixtures/output-dir-probe.config.ts`（从真 config 继承 outputDir）**并行**起两个 Playwright 进程，
 *    各自跑一格真浏览器用例（`trace: 'on'` ⇒ 绿也落 `trace.zip`）；
 * ③ 回读两边用例自己报告的 `testInfo.outputDir`，再回读盘上 `trace.zip` 与附件 —— 两边各说一遍，
 *    要求它们各自落在这条车道的 `port-<端口>` 下、互不相同。
 *
 * 具名变异：把 `playwright.config.ts` 的 `outputDir` 改回静态目录（两条车道共用一个）⇒ ② 里两边
 * `testInfo.outputDir` 相等，本文件当场红在「两条车道的 outputDir 必须不同」那一句上（实测过）。
 */

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const WEB = path.join(ROOT, 'apps', 'web')
const CONFIG = path.join(WEB, 'playwright.config.ts')
const PROBE_CONFIG = path.join(import.meta.dirname, 'fixtures', 'output-dir-probe.config.ts')
const CLI = path.join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js')

/** 两条探针车道用的端口：不 bind 任何端口（探针 config 没有 webServer/globalSetup），只用来分目录。 */
const LANE_A = 4681
const LANE_B = 4682

interface LaneProbe {
  port: number
  /** 真 config 求值出来的 outputDir（相对 apps/web，与 Playwright 的解析口径一致）。 */
  outputDir: string
  /** 探针用例把自己 `testInfo.outputDir` 交回给本进程的那份文件。 */
  readback: string
  /** 探针的落盘根（车道目录下的 probe 一层，不与真 e2e 的现场混放）。 */
  probeRoot: string
}

interface Span { code: number; text: string }

/**
 * 起一个真进程去 import 那份 config，把**求值出来的** `outputDir` 交回来。
 *
 * 与 `e2e-port.test.ts` 同一条理由：不 `import` 静态模块 —— 那份 config 不在 `apps/web/tsconfig.json`
 * 的 `files` 清单里，静态 import 会被 `npm run typecheck` 判 TS2307；而"起进程真加载"还顺带把
 * config 的加载期（顶层 throw、语法错）也测到了。原生 `.ts` import 只在 Node 22.6+ 有，旧机器退回 tsx，
 * 两条路都失败才把原文交出去（不静默换实现）。
 */
function evaluatedOutputDir(port: number): string {
  const script = [
    `const m = await import(${JSON.stringify(pathToFileURL(CONFIG).href)})`,
    'process.stdout.write(String(m.default.outputDir))',
  ].join('\n')
  const run = (args: string[]): Span => {
    try {
      return {
        code: 0,
        text: execFileSync(process.execPath, args, {
          cwd: ROOT,
          encoding: 'utf8',
          env: { ...process.env, E2E_APP_PORT: String(port) },
        }),
      }
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string }
      return { code: err.status ?? 1, text: `${String(err.stderr ?? '')}${String(err.stdout ?? '')}` }
    }
  }
  const native = run(['--input-type=module', '-e', script])
  const chosen = native.code === 0 && native.text.trim().length > 0
    ? native
    : run(['--import', 'tsx', '--input-type=module', '-e', script])
  if (chosen.code !== 0 || chosen.text.trim().length === 0) {
    throw new Error(`原样与 tsx 两条路都起不来看这份 config（E2E_APP_PORT=${String(port)}）：\n${chosen.text}`)
  }
  return chosen.text.trim()
}

/** 并行起一条探针车道（真 Playwright、真浏览器、真 trace）。 */
function spawnLane(lane: LaneProbe): Promise<Span> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'test', '--config', PROBE_CONFIG, '--workers=1'], {
      cwd: WEB,
      env: {
        ...process.env,
        E2E_APP_PORT: String(lane.port),
        E2E_PROBE_LOG: lane.readback,
        // 真 config 求值出来的落点（见 `evaluatedOutputDir`），探针 config 只照这个数落盘。
        E2E_PROBE_OUTPUT_DIR: lane.probeRoot,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let text = ''
    child.stdout.on('data', (d) => { text += String(d) })
    child.stderr.on('data', (d) => { text += String(d) })
    child.on('close', (code) => { resolve({ code: code ?? 1, text }) })
  })
}

function lane(port: number): LaneProbe {
  const outputDir = evaluatedOutputDir(port)
  const probeRoot = path.join(path.resolve(WEB, outputDir), 'probe')
  return {
    port,
    outputDir,
    probeRoot,
    readback: path.join(os.tmpdir(), `tupor-e2e-output-dir-${String(process.pid)}-${String(port)}.json`),
  }
}

/** 车道目录下递归找 trace.zip（Playwright 每格一份，探针这里恰好一份）。 */
function findTrace(dir: string): string | null {
  if (!existsSync(dir)) return null
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.name === 'trace.zip') return full
    if (!entry.isDirectory()) continue
    const nested = findTrace(full)
    if (nested !== null) return nested
  }
  return null
}

const norm = (p: string): string => p.replace(/\\/g, '/')

interface ProbeFact { outputDir: string; title: string; project: string }

function readProbeFact(file: string): ProbeFact {
  return JSON.parse(readFileSync(file, 'utf8')) as ProbeFact
}

describe('e2e 的 outputDir：两条并行车道各写各的，不许混在一处（§9.1-22 末段）', { timeout: 180_000 }, () => {
  it('真起两个 Playwright 进程并行各跑一格（trace: on）：两边的 testInfo.outputDir 与盘上的 trace.zip 落在各自的 port-<端口> 下', async () => {
    const a = lane(LANE_A)
    const b = lane(LANE_B)
    // 上一轮探针（同一端口）留下的东西先清掉：不然回读到的可能是旧文件，"这一轮真的写了"就成空话。
    for (const item of [a, b]) {
      rmSync(item.probeRoot, { recursive: true, force: true })
      rmSync(item.readback, { force: true })
    }

    // 真并行：两条进程同时在跑，不是先后各跑一遍。
    const [spanA, spanB] = await Promise.all([spawnLane(a), spawnLane(b)])
    expect(spanA.code, `A 车道（port-${String(a.port)}）没跑绿：\n${spanA.text.slice(-2_000)}`).toBe(0)
    expect(spanB.code, `B 车道（port-${String(b.port)}）没跑绿：\n${spanB.text.slice(-2_000)}`).toBe(0)

    const factA = readProbeFact(a.readback)
    const factB = readProbeFact(b.readback)

    // ① 判据本体：两条车道拿到的落点必须不同。把 outputDir 改回静态目录，这一句就是唯一的红点。
    expect(factA.outputDir, '两条并行车道拿到了同一个 testInfo.outputDir —— trace/截图会混在一处').not.toBe(factB.outputDir)
    // ② 而且要各自落在**自己那条车道**的目录下（只有"不同"还不够：换成按进程/时间戳分的目录同样混账）。
    expect(norm(factA.outputDir), `A 车道没有落在 port-${String(a.port)} 下：${factA.outputDir}`).toContain(`/port-${String(a.port)}/probe`)
    expect(norm(factB.outputDir), `B 车道没有落在 port-${String(b.port)} 下：${factB.outputDir}`).toContain(`/port-${String(b.port)}/probe`)

    // ③ 盘上真有产物，且真的各在各的目录里（用例自报的落点与磁盘对得上才叫"真落盘"）。
    const traceA = findTrace(factA.outputDir)
    const traceB = findTrace(factB.outputDir)
    expect(traceA, `A 车道声称落在 ${factA.outputDir}，但那里没有 trace.zip`).not.toBeNull()
    expect(traceB, `B 车道声称落在 ${factB.outputDir}，但那里没有 trace.zip`).not.toBeNull()
    expect(norm(traceA ?? ''), `A 的 trace.zip 不在 A 的车道目录下：${String(traceA)}`).toContain(`/port-${String(a.port)}/probe`)
    expect(norm(traceB ?? ''), `B 的 trace.zip 不在 B 的车道目录下：${String(traceB)}`).toContain(`/port-${String(b.port)}/probe`)

    // ④ 附件内容 = 用例自报的 outputDir（附件与 trace 是同一次落盘的同一个目录）。
    const attached = readFileSync(path.join(factA.outputDir, 'probe.txt'), 'utf8')
    expect(attached).toBe(factA.outputDir)

    // 收尾：探针产物清掉（它们只是这一格的证据，不该在 .superpowers 里越堆越多），回读文件同理。
    for (const item of [a, b]) {
      rmSync(item.probeRoot, { recursive: true, force: true })
      rmSync(item.readback, { force: true })
    }
  })
})
