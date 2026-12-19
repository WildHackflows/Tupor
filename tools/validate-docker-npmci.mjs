#!/usr/bin/env node
// Task 33 / R43-2、R43-5 的取证工具：把 deploy/Dockerfile 的 **runtime 阶段实际会有的文件布局**
// 在一个空目录里铺出来（只放 lockfile + 那几份 workspace manifest，不放源码、不放 node_modules），
// 然后真跑 `npm ci --omit=dev --dry-run`。存在的理由：本机没有 docker 引擎，镜像里那一条 RUN 无从执行，
// 而这一条 RUN 的成败完全由"锁与树对不对得上 + registry 通不通"决定 —— 这两样都不需要引擎。
//
// 两条断言（结论按实跑输出写，不按推测写）：
//   1) runtime-layout-installs：按 Dockerfile 描述的布局装，必须 exit 0。
//   2) missing-workspace-diverges：少给一份 workspace manifest（正文那种两份的写法）时，
//      装出来的包数必须与 1) 不同。注意这里**不**断言它报错 —— 实测它不报错（npm 11.19.0/node 24
//      与 npm 10 都会 exit 0），少掉的那 28 个包是静默消失的，这正是它危险的地方。
//
// 跑法：node tools/validate-docker-npmci.mjs                用本机 npm 缓存 + --dry-run，秒级
//       node tools/validate-docker-npmci.mjs --fresh-cache  一次性空缓存 + 真下载（--loglevel http 打主机分布）：
//         这一档回答 R43-5 —— 镜像里没有 .npmrc，那 36 条 npmmirror 的 resolved 到底要不要紧
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8').replace(/\r?\n/g, '\n')
const freshCache = process.argv.includes('--fresh-cache')

const instructions = (text) => text.split('\n').filter((l) => l.trim() !== '' && !/^\s*#/.test(l))
const runtimeStage = (() => {
  const lines = instructions(read('deploy/Dockerfile'))
  const start = lines.findIndex((l) => /^FROM\s+\S+\s+AS\s+runtime$/.test(l))
  if (start === -1) throw new Error('deploy/Dockerfile 里没有 AS runtime 阶段')
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => /^FROM\s/.test(l))
  return end === -1 ? rest : rest.slice(0, end)
})()

/** 从 runtime 阶段的 COPY 指令里还原"镜像里到底有哪些 manifest"，而不是由我在这里手写一份清单。 */
const copyTargets = () => {
  const files = []
  for (const line of runtimeStage) {
    const m = /^COPY\s+(.+)$/s.exec(line)
    if (!m) continue
    const parts = m[1].trim().split(/\s+/)
    // `--from=<stage>` 的 COPY 搬的是前一阶段的产物（dist 那些），宿主机上根本没有，不参与"有哪些 manifest"的还原。
    if (parts[0]?.startsWith('--from=')) continue
    if (parts.length < 2) throw new Error(`COPY 指令读不懂：${line}`)
    const dest = parts[parts.length - 1] ?? ''
    for (const src of parts.slice(0, -1)) {
      if (src === '.' || src === './') continue
      const rel = src.replace(/^\.\//, '')
      if (!fs.existsSync(path.join(ROOT, rel))) throw new Error(`Dockerfile 里 COPY 了不存在的文件：${rel}`)
      if (fs.statSync(path.join(ROOT, rel)).isDirectory()) continue
      files.push(path.posix.join(dest.replace(/^\.\//, '').replace(/^\/app\/?/, ''), rel.split('/').pop()).replace(/^\//, ''))
    }
  }
  return files
}

/**
 * 找到 npm 本体。Windows 上 PATH 里那个 `npm` 是 `.cmd` 垫片，Node 20 之后不带 shell 直接 spawn 它会抛
 * `spawnSync npm ENOENT`（实测）；`npm-cli.js` 在 node.exe 旁边，用它等于用同一个 npm 版本、且不经过 shell。
 * 找不到（比如 npm 装在别处）才退回裸命令名。
 */
const npmInvocation = () => {
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return fs.existsSync(cli) ? { cmd: process.execPath, prefix: [cli] } : { cmd: 'npm', prefix: [] }
}

const runNpmCi = (files, tag) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tupor-npmci-${tag}-`))
  // 空 userconfig：镜像里没有开发者机器的 ~/.npmrc，也不该有仓库根的 .npmrc（R43-5），
  // 不带这一条的话本机测出来的 registry 与镜像里的根本不是一回事。
  fs.writeFileSync(path.join(dir, 'empty-npmrc'), '')
  for (const rel of files) {
    const abs = path.join(dir, ...rel.split('/'))
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, read(rel))
  }
  // runtime 阶段还有 dist 与 node_modules 之外的东西，但 npm ci 只看 manifest 与锁；--ignore-scripts 是给本机的
  // 取用约束（这台机器的 npm 开了 allowScripts 闸门），镜像里 better-sqlite3 的编译由 node:22-slim 的工具链承担。
  // --dry-run 只证"照这把锁能建出树"，一个 tarball 都不下载；registry 通不通（R43-5）必须真装一遍才回答得了，
  // 所以 --fresh-cache 这一档把 --dry-run 去掉，配一次性空缓存 + --loglevel http：输出里的主机分布就是答案。
  const args = ['ci', '--omit=dev', '--no-audit', '--ignore-scripts', '--userconfig', path.join(dir, 'empty-npmrc')]
  if (freshCache) args.push('--cache', path.join(dir, 'one-shot-cache'), '--loglevel', 'http')
  else args.push('--dry-run')
  let out = ''
  let code = 0
  let note = ''
  const { cmd, prefix } = npmInvocation()
  // 超时是必需的：真下载那一档在本机观察到 npm 卡在 registry 上超过 15 分钟（一次实跑只有 15 秒完成，
  // 说明是网络侧偶发的停顿而不是布局问题）。没有 timeout 的话这个工具会把"没验成"表现成"还在跑"。
  const timeout = freshCache ? 180_000 : 90_000
  // 用 spawnSync 而不是 execFileSync：**execFileSync 只返回 stdout，npm 的 `--loglevel http` 打在 stderr**，
  // 用前者时 `hosts` 恒等于 {} —— R43-5 那条"主机分布"就成了只有人眼看终端才拿得到、工具自己无法重生成的数。
  // （`added N packages` 那行确实在 stdout，所以包数一直是真的；漏掉的只有 registry 这一半。）
  const r = spawnSync(cmd, [...prefix, ...args], {
    cwd: dir, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, timeout,
  })
  out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  code = typeof r.status === 'number' ? r.status : 1
  if (r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM') note = `超过 ${String(timeout)} ms 被杀掉（registry 那一侧停了）`
  if (r.error && !note) note = `npm 起不来：${r.error.message}`
  const added = /added (\d+) package/.exec(out)?.[1] ?? '0'
  const hosts = {}
  for (const m of out.matchAll(/https:\/\/([a-zA-Z0-9._-]+)/g)) hosts[m[1]] = (hosts[m[1]] ?? 0) + 1
  fs.rmSync(dir, { recursive: true, force: true })
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('npm warn'))
  return { code, added, hosts: JSON.stringify(hosts), note, tail: lines.slice(-3).join(' | ') }
}

const files = copyTargets()
// 复现正文那种"只给 core + server 两份 manifest"的 runtime 布局：这一档不是猜的，是把少一份的锁真装一遍。
const withoutWeb = files.filter((f) => f !== 'apps/web/package.json')
if (withoutWeb.length === files.length) throw new Error(`runtime 布局里没有 apps/web/package.json，第二条断言无从构造：${JSON.stringify(files)}`)

// 每一档跑完立刻打印：中途被超时或 Ctrl-C 打断时，盘上的日志里仍然留有已完成那一档的数字。
const report = (tag, r) => {
  console.log(`stage=${tag}  exit=${String(r.code)} added=${r.added} hosts=${r.hosts}${r.note === '' ? '' : `  note=${r.note}`}`)
  if (r.code !== 0) console.log(`  ${tag} npm 输出尾部：${r.tail}`)
}
const base = runNpmCi(files, 'runtime')
report('runtime', base)
const two = runNpmCi(withoutWeb, 'two')
report('two', two)
console.log(`files=${JSON.stringify(files)}  freshCache=${String(freshCache)}`)
const checks = [
  {
    id: 'npmci:runtime-layout-installs',
    ok: base.code === 0 && Number(base.added) > 0,
    detail: `按 Dockerfile 描述的 runtime 布局跑 npm ci --omit=dev --dry-run：退出码=${String(base.code)}、包数=${base.added}`,
  },
  {
    id: 'npmci:missing-workspace-diverges',
    ok: Number(two.added) !== Number(base.added),
    detail: `少一份 workspace manifest 时退出码=${String(two.code)}（实测**不**报错）、包数=${two.added} vs ${base.added} —— 差异是静默的，所以这条只能断"装出来的东西不同"`,
  },
  // 这一格是**这条工具自己的牙齿**：hosts 那份计数曾经恒等于 {}（npm 的 http 日志在 stderr，
  // 而工具只读 stdout），于是"307 次命中全在某一个主机"这种话只能靠人眼看终端、工具无法重生成。
  // 真下载那一档要是数不到任何主机，就说明取证通道又断了 —— 直接判失败，不许打印空对象当结论。
  ...(freshCache
    ? [{
        id: 'npmci:host-distribution-observed',
        ok: base.note === '' && Object.keys(JSON.parse(base.hosts)).length > 0,
        detail: `空缓存真下载时必须数得到 registry 主机分布（拿到的是 ${base.hosts}）；空对象＝取证通道断了，不算验过`,
      }]
    : []),
]

// 自身条数自检：`--fresh-cache` 档多一条主机分布取证，默认档两条；本条自检也计入总数。
const expectedCheckCount = freshCache ? 4 : 3
const actualCheckCount = checks.length
checks.push({
  id: 'self:check-count',
  ok: actualCheckCount + 1 === expectedCheckCount,
  detail: `本工具应发 ${String(expectedCheckCount)} 条检查（fresh-cache=${String(freshCache)}），实际发出 ${String(actualCheckCount + 1)} 条 —— 增删检查时同步改这一格（` +
    '这条自检是"工具自己报了几条"这个数字的唯一机器判据）',
})

for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.id}  ${c.detail}`)
process.exit(checks.every((c) => c.ok) ? 0 : 1)
