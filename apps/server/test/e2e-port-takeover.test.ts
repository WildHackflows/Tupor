import { createServer, type Server } from 'node:net'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
// 具名那枚才是要测的：默认导出是 Playwright 的 globalSetup，它的返回值就是 teardown（拿到的是"一个函数"，
// 于是 `stack.close` 不存在 —— 第一发就这样红，红得对，但错在我的 import 姿势）。
import { startE2EStack } from './helpers/e2e-stack.js'

/**
 * `#22` 的另一半：端口被占时那句话必须**说得出怎么换**，而且换端口这件事是真的走 env（不改文件）。
 *
 * 为什么这一份是行为用例而不是读源码：`e2e-stack.ts` 是 `playwright.config.ts` 的 globalSetup，
 * 它按 `E2E_APP_PORT` 起那台一次性服务器。上一轮刚在"文本断言放行真语法错"上栽过（`tools/build-apk.mjs`），
 * 所以这里把栈真起一次 —— 让它撞在我自己占的端口上，读它**抛出来的那句**，而不是读它源码里写的句子。
 *
 * 顺带复证一条边界：失败路径上一次性 `DATA_DIR` 必须被清掉（`startE2EStack` 的 catch 里 rm 那一步）。
 * 少了那一步，每撞一次端口就在 gitignore 的 scratch 里留一座没人认领的库 —— 那种残留本仓记过不止一次。
 */

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const SCRATCH = path.join(REPO_ROOT, '.superpowers', 'sdd', '2026-09-30-tupor-p1', 'scratch')

/** 向系统要一枚空闲端口（这一处**可以**要空闲端口：它不是构建期烤进任何产物的东西，见 #22 的两边口径）。 */
async function freePort(): Promise<number> {
  const srv = createServer()
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  await new Promise<void>((resolve) => srv.close(() => resolve()))
  return port
}

/** 占住一枚端口，模拟"另一条车道已经在跑 e2e"。 */
async function occupy(port: number): Promise<Server> {
  const blocker = createServer()
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(port, '127.0.0.1', resolve)
  })
  return blocker
}

describe('e2e 那台一次性服务器：端口可以被 env 换，被占时那句话要给出可复制的下一步', () => {
  const saved = process.env.E2E_APP_PORT
  // 这座 marker 只为"目录存在"这一件事服务；断言用的是**前后差集**，不是"scratch 必须空"，
  // 因为那里躺着历史脚本与别人留的东西，拿绝对空去断会得到一条红在假位置上的用例。
  const markerDir = mkdtempSync(path.join(SCRATCH, 'tupor-e2e-portprobe-'))
  const oneTimeDirs = () => readdirSync(SCRATCH).filter((n) => n.startsWith('tupor-e2e-'))
  const before = new Set(oneTimeDirs())
  /** 本轮用例新增下来、又没被清掉的一次性目录。 */
  const leaked = () => oneTimeDirs().filter((n) => !before.has(n) && n !== path.basename(markerDir))

  afterAll(() => {
    if (saved === undefined) delete process.env.E2E_APP_PORT
    else process.env.E2E_APP_PORT = saved
    rmSync(markerDir, { recursive: true, force: true })
  })

  it('① 端口被占 ⇒ 抛出来的那句话里同时有那个端口号和 `E2E_APP_PORT=` 这条换法', async () => {
    const port = await freePort()
    const blocker = await occupy(port)
    process.env.E2E_APP_PORT = String(port)
    try {
      const err = await startE2EStack().then(
        () => new Error('startE2EStack 居然起来了：这一发等于没测到"被占"那一支'),
        (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
      )
      expect(err.message).toContain(String(port))
      expect(err.message, '换端口的方法必须写在错误里：上一版它叫读者去改 playwright.config.ts，那会污染工作树').toContain('E2E_APP_PORT=')
      expect(err.message).not.toMatch(/改 playwright\.config\.ts/)
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })

  it('② 撞端口失败之后，本轮没有留下没被清掉的一次性数据目录（catch 里那步 rm 真跑了）', () => {
    expect(leaked(), `失败路径没删干净：${leaked().join(', ')}`).toEqual([])
  })

  it('③ 换一个空闲口就真能起来（证明"换端口"不只是一句话，整条栈跟着走同一个数），teardown 也真收干净', async () => {
    const port = await freePort()
    process.env.E2E_APP_PORT = String(port)
    const stack = await startE2EStack()
    try {
      expect(stack.appUrl).toBe(`http://127.0.0.1:${String(port)}`)
      expect(path.basename(stack.dataDir)).toMatch(/^tupor-e2e-/)
    } finally {
      await stack.close()
    }
    expect(leaked(), `teardown 之后还留着一次性目录：${leaked().join(', ')}`).toEqual([])
  })

  it('④ env 是唯一的取数口：把同一枚端口连换两次，appUrl 每次都跟着走', async () => {
    const first = await freePort()
    process.env.E2E_APP_PORT = String(first)
    const a = await startE2EStack()
    await a.close()
    const second = await freePort()
    process.env.E2E_APP_PORT = String(second)
    const b = await startE2EStack()
    try {
      expect(b.appUrl).toBe(`http://127.0.0.1:${String(second)}`)
      expect(b.dataDir).not.toBe(a.dataDir)
    } finally {
      await b.close()
    }
    expect(leaked()).toEqual([])
  })
})
