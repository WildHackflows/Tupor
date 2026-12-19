#!/usr/bin/env node
// 启动入口冒烟：真起进程验 `apps/server/src/index.ts` 那一层。
// 存在的理由：那段代码没有任何单测覆盖 —— 入口 import 即 listen，而测试基座（test/helpers/test-server.ts）
// 走的是 `createApp`，绕过了就绪日志、端口占用与信号关闭这三条部署现场唯一会被读到的路径。
// 断言失败即以非 0 退出，可以直接进 Task 33/36 的出口清单。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
// 空闲端口那份在 `tools/free-port.mjs`（与 `smoke-docker.mjs` 共用一份口径，不各写一遍）。
import { freePort } from './free-port.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const tsx = createRequire(import.meta.url).resolve('tsx/cli')
const ENTRY = path.join(ROOT, 'apps', 'server', 'src', 'index.ts')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tupor-smoke-entry-'))
/** 信号那一档需要一个"import 入口之后再自己触发信号"的包装文件，放在临时目录里，跑完一起删。 */
const runner = path.join(dir, 'emit-signal.mts')
fs.writeFileSync(runner, [
  `await import(${JSON.stringify(pathToFileURL(ENTRY).href)})`,
  `// import 完成 = 入口已经挂好 SIGINT 监听器；同进程里自己触发一次，走的是 Linux/Docker 上 SIGTERM 的同一条链。`,
  `setTimeout(() => { process.emit('SIGINT') }, 400).unref()`,
].join('\n'))

const baseEnv = (port) => ({
  ...process.env, NODE_ENV: 'test', PORT: String(port), DATA_DIR: path.join(dir, `d-${String(port)}`),
  JWT_SECRET: 'y'.repeat(40), SSO_BASE_URL: 'http://127.0.0.1:1',
  SSO_CLIENT_ID: 'tupor-dev', SSO_CLIENT_SECRET: 's'.repeat(20),
  // 故意指向一个不存在的目录：SPA 回退分支要有东西可断，而本机没有 apps/web/dist（Task 22 才建）。
  WEB_DIST_DIR: path.join(dir, 'no-dist'),
})

const spawnEntry = (port, mode) => {
  const child = spawn(process.execPath, [tsx, mode === 'emit' ? runner : ENTRY], { cwd: ROOT, env: baseEnv(port) })
  let out = ''
  child.stdout.on('data', (d) => { out += d.toString() })
  child.stderr.on('data', (d) => { out += d.toString() })
  return { child, text: () => out, lines: () => out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const exitCode = (child, ms) => new Promise((resolve) => {
  child.on('exit', (code) => resolve(code))
  setTimeout(() => { child.kill(); resolve('未在时限内退出') }, ms)
})

const port = await freePort()

/**
 * ④ 用的包装文件：入口 import 完（SIGINT 监听器已挂上）之后，自己留一条**空闲的 keep-alive 连接**，
 * 读完响应再触发一次 SIGINT —— 走的是与 Linux/Docker 里 SIGTERM 完全同一个监听器。
 *
 * 为什么测的是"空闲连接被摘得快"而不是"在途请求被强制断开"：后者在本应用**观测不到** ——
 * 每一个 handler 自己都有上界（`/api/sso/exchange` 等上游那条有 8s abort，SQLite 是同步驱动），
 * 实测发一份 chunked 半截正文或 Content-Length 缺正文的连接，`close()` 都会当场回来。
 * 给一条永远触发不到的分支写断言就是留一段测不着的代码（与"关掉进程后 -wal 边车文件应当消失"
 * 那条被撤掉的假保证同一种错法）。强制超时那一只定时器仍然留着，它防的是**未来**会 pending 到底的
 * handler（P2 的服务端邮件 SMTP 就是第一个候选），到那天这一格再补断言。
 */
const idleRunner = (portNo) => {
  const file = path.join(dir, `idle-keepalive-${String(portNo)}.mts`)
  fs.writeFileSync(file, [
    `await import(${JSON.stringify(pathToFileURL(ENTRY).href)})`,
    `const net = await import('node:net')`,
    `let sigAt = 0`,
    `const sock = net.connect(${String(portNo)}, '127.0.0.1', () => {`,
    `  sock.write('GET /api/health HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: keep-alive\\r\\n\\r\\n')`,
    `})`,
    `let bytes = 0`,
    `sock.on('data', (d) => {`,
    `  bytes += d.length`,
    `  // 响应到手 = 这条连接从此是"空闲的 keep-alive"，正是只有 closeIdleConnections() 才会当场摘掉的那一种`,
    `  if (bytes > 40 && sigAt === 0) { sigAt = Date.now(); setTimeout(() => { process.emit('SIGINT') }, 150).unref() }`,
    `})`,
    `sock.on('close', () => { console.log('IDLE-CLOSED-MS=' + String(sigAt === 0 ? -1 : Date.now() - sigAt)) })`,
    `sock.on('error', () => {})`,
    // 兜底：响应没到手也要发一次信号，否则这一格会红在超时上而不是红在判据里。
    `setTimeout(() => { if (sigAt === 0) { sigAt = Date.now(); process.emit('SIGINT') } }, 8_000).unref()`,
  ].join('\n'))
  return file
}
const spawnRunner = (portNo, file) => {
  const child = spawn(process.execPath, [tsx, file], { cwd: ROOT, env: baseEnv(portNo) })
  let out = ''
  child.stdout.on('data', (d) => { out += d.toString() })
  child.stderr.on('data', (d) => { out += d.toString() })
  return { child, text: () => out }
}

/**
 * 期望的 `user_version` 向**同一个来源**要：以前这里写死 `1`，于是 Task 17 加第二条迁移
 * （`sessions.rotated_to`）就把本工具红在一个与部署无关的地方 —— 而"忘了同步这个字面量"
 * 恰恰是这类工具最常见的死法。"版本号 == 迁移条数"由 `schema.test.ts` 守住，这里只复用同一个数字。
 * tsx 以 `--import` 注册成 loader，于是能直接 import 那个 TS 常量而不必先 `npm run build`。
 */
const expectedUserVersion = await new Promise((resolve, reject) => {
  const migrationsUrl = pathToFileURL(path.join(ROOT, 'apps', 'server', 'src', 'db', 'migrations.ts')).href
  const script = `import(${JSON.stringify(migrationsUrl)})` +
    '.then((m) => process.stdout.write(String(m.MIGRATIONS.length)), (e) => { process.stderr.write(String(e && e.message ? e.message : e)); process.exit(1) })'
  const child = spawn(process.execPath, ['--import', 'tsx', '-e', script], { cwd: ROOT })
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => { out += d.toString() })
  child.stderr.on('data', (d) => { err += d.toString() })
  child.on('error', reject)
  child.on('exit', (code) => {
    const n = Number(out.trim())
    if (code === 0 && Number.isInteger(n) && n > 0) resolve(n)
    else reject(new Error(`启动失败：读不出 apps/server/src/db/migrations.ts 的迁移条数（exit ${String(code)}，stdout=${out}，stderr=${err}）`))
  })
})

// ① 启动日志 + 真实 HTTP 面
const a = spawnEntry(port, 'listen')
const health = await (async () => {
  for (let i = 0; i < 40; i++) {
    const r = await fetch(`http://127.0.0.1:${String(port)}/api/health`).catch(() => null)
    if (r) return r
    await wait(150)
  }
  return null
})()
assert.ok(health, `子进程没能把 /api/health 起起来：\n${a.text()}`)
assert.match(a.lines()[0] ?? '', new RegExp(`^Tupor 服务已启动 http://localhost:${String(port)}（test，反代跳数 1）$`),
  '就绪日志必须点名端口与环境；它排在 listen 成功之后，不许在还没监听时就打出来（运维会去 curl 一个没人应答的端口）')
assert.equal(health.headers.get('x-powered-by'), null, '响应头不许泄漏 Express')
assert.match(health.headers.get('content-security-policy') ?? '', /default-src 'self'/, '安全头要覆盖到入口装配出来的 app')
assert.deepEqual(await health.json(), { ok: true, db: 'up', user_version: expectedUserVersion }, '这个形状是 Task 33 Docker healthcheck 的判据')

const nope = await fetch(`http://127.0.0.1:${String(port)}/api/nope`)
assert.equal(nope.status, 404)
assert.deepEqual(await nope.json(), { error: { code: 'SERVER', message: '接口不存在' } },
  '404 送 INVALID_ROW 会让客户端置一面不会自己消失的墙（R24-2）')

const spa = await fetch(`http://127.0.0.1:${String(port)}/some/spa/route`)
assert.equal(spa.status, 404, '前端未构建时 SPA 路由回退 404')
assert.match(await spa.text(), /前端尚未构建/, '回退那句必须是中文')

// ② 端口被占用：第二个进程必须给中文的启动失败并以 1 退出（容器编排据此判定启动失败）
const b = spawnEntry(port, 'listen')
assert.equal(await exitCode(b.child, 8000), 1, '端口占用时进程应当立刻退出')
assert.match(b.text(), /启动失败：无法监听端口/, 'EADDRINUSE 那句英文堆栈必须被换成中文并点名端口')
assert.match(b.text(), /换一个端口/, '错误态文案要说清下一步')
// 这一句才是"就绪日志不许虚报"的真正判据（R23）：监听都没成功却先打了"服务已启动"，
// 上面那条 ① 的断言照样过（它只查第一行的形状）。运维照着这句去 curl 一个没人应答的端口，
// 是这一整类虚报里最省钱的现场表现。
assert.doesNotMatch(b.text(), /服务已启动/, '端口占用时不许打出"服务已启动"')

a.child.kill()
await wait(300)

// ③ 优雅关闭：停止接受新连接 → 关库句柄 → 打出第二句。
// Windows 上 `child.kill('SIGINT')` 投递不到 Node 的信号监听器，所以在同进程里 import 入口之后
// 自己 `process.emit('SIGINT')` —— 走的是与 Linux/Docker 里 SIGTERM 完全同一个监听器。
// 端口必须另要一个：上面 ① 刚退出，而 ② 的探测也用过同一个端口，复用会让这里红在"端口占用"上。
const port2 = await freePort()
const c = spawnEntry(port2, 'emit')
const cExit = await exitCode(c.child, 12_000)
assert.doesNotMatch(c.text(), /启动失败/, `关闭用的端口 ${String(port2)} 应当是干净的：\n${c.text()}`)
assert.match(c.text(), /收到 SIGINT，正在关闭服务/, '没进关闭分支：信号到达后进程会带着没关的库句柄直接消失')
assert.match(c.text(), /服务已关闭/, '关库句柄没走到：Windows 上 sqlite 文件会锁到进程结束，临时目录也删不掉')
assert.equal(cExit, 0, `优雅关闭之后进程应当自然退出 0，实际 ${String(cExit)}`)
// 诚实记录一条观测不到的边界：`db.close()` 这一句本身在这里**测不出来**。
// 试过"关完后 -wal/-shm 边车文件应当消失"那条断言，变异实测：把 `db.close()` 整句删掉，
// 本工具照样通过（进程退出时 OS 会回收连接，SQLite 的 checkpoint 副作用因此也发生了），
// 也就是说那句断言是个假保证，已经撤掉。
// 真正让它变得可观测的是 Task 20：回收站的 janitor 定时器会挂在事件循环上，
// 忘记 `janitor.stop()` 时上面那条 `exit 0` 断言会直接红（进程根本不退出）。

// ④ 关闭的**有界性**：SIGINT 之后，空闲的 keep-alive 连接必须马上断、进程必须退出 0。
// 这条测的是契约，不是某一句 API 的效果 —— 实测把 `index.ts` 里的 `server.closeIdleConnections()`
// 摘掉，那一格仍然是毫秒级断开（Node 18 起的 `server.close()` 自己就会收 idle keep-alive 连接）。
// 所以判据写成"< 2000ms 且退出 0"：它挡的是"关闭变成无界等待"这一整类回归
// （比如哪天有人加了个 pending 到底的 handler，或者把 close() 的回调链改坏了）。
const port3 = await freePort()
const d = spawnRunner(port3, idleRunner(port3))
const dExit = await exitCode(d.child, 20_000)
assert.match(d.text(), /收到 SIGINT，正在关闭服务/, `半路失败：\n${d.text()}`)
assert.match(d.text(), /服务已关闭（在途请求已跑完）/, '正常收尾链没走到：空闲连接的场景里强制超时那一档不该开火')
const idleMs = /IDLE-CLOSED-MS=(-?\d+)/.exec(d.text())
assert.ok(idleMs, `没拿到空闲连接的关闭耗时（响应可能根本没到手）：\n${d.text()}`)
const idleAfter = Number(idleMs[1])
assert.ok(idleAfter >= 0 && idleAfter < 2_000,
  `空闲 keep-alive 连接在 SIGINT 之后 ${String(idleAfter)}ms 才断 —— 那是被 Node 的 keepAliveTimeout(5s) 收走的，`
  + '不是被 closeIdleConnections() 摘的（摘掉应该是毫秒级）')
assert.equal(dExit, 0, `关闭之后进程应当自然退出 0，实际 ${String(dExit)}`)
// 红法说明：这一格变红的两种真实方式是"空闲连接在 SIGINT 之后还挂着 >2s"与"进程不退出"。
// 实测摘掉 `server.closeIdleConnections()` 不会让它红（Node 22 的 `close()` 自己会收 idle 连接），
// 那句 API 因此是**意图声明**而不是被这条工具钉住的行为 —— 别把它当成有覆盖。
// 强制超时那只定时器在本应用同样观测不到（每个 handler 自带上界，理由写在 `idleRunner` 注释里）。

fs.rmSync(dir, { recursive: true, force: true })
console.log(`OK  入口冒烟通过（就绪日志 / health 形状与安全头 / 404 契约 / SPA 回退 / 端口占用中文退出 / SIGINT 优雅关闭 / 关闭有界：空闲连接毫秒级断开且退出 0）`)
