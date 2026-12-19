#!/usr/bin/env node
// 服务端配置面的三方对齐：`apps/server/src/config.ts` 读的环境变量 ↔ 两份 `.env.example`
// ↔ `docs/DEPLOY.md` §2 那张表，加上「ServerConfig 的每个字段都有人读」这一条防复活检查。
//
// 存在的理由不是补装饰：`task-35-report.md` §5 M3 与 README §9.1 第 1 条记着「表里某一行的内容没有任何
// 断言在守」，而摘掉 `WEB_ORIGIN` 这一格当场把 25 处 `config.ts:行号` 冲漂移 —— 也就是说这些引用此前
// 已经有过一轮没人发现的漂移。第 2 条（`WEB_ORIGIN` 是零消费者的死配置）同理：留着它，运维会相信
// "改了这个就等于声明了回调 origin"。这里把这两类都变成会红的东西。
//
// 跑法：node tools/validate-env-surface.mjs          人读输出，任一失败即非 0 退出
//       node tools/validate-env-surface.mjs --json   机器读输出（用例吃这一条）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, ...rel.split('/')), 'utf-8').replace(/\r\n/g, '\n')

/**
 * 本工具应发出的检查条数。`self:check-count` 那条自检会把**实际发出数**钉在这里：
 * 增删任何一条检查而忘记同步这个数，工具当场红（而不是等文档/测试在另一处漂走）。
 */
const EXPECTED_CHECK_COUNT = 14

/** 把注释行**置空**而不是删掉：删行会让 config.ts 的行号与文档引用错位（护栏自己漂了就没意义了）。 */
const blankComments = (src) => src.split('\n').map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l)).join('\n')

// ---- 1. config.ts：读了哪些环境变量名，ServerConfig 有哪些顶层字段 ----

const configRaw = read('apps/server/src/config.ts')
const configSrc = blankComments(configRaw)
/** 引用解析走**原始行**：文档里的行号也可能指着一句注释，那是写给人看的，不该判红。 */
const configLines = configRaw.split('\n')

const readNames = new Set([...configSrc.matchAll(/\(\s*raw,\s*'([A-Z0-9_]+)'/g)].map((m) => m[1]))
for (const m of configSrc.matchAll(/raw\.([A-Z0-9_]+)/g)) readNames.add(m[1])

/** 顶层字段名：从 `export interface ServerConfig {` 起按花括号深度收，深度回到 0 就停。 */
const fieldsOf = (src) => {
  const start = src.indexOf('export interface ServerConfig {')
  if (start === -1) throw new Error('config.ts 里找不到 `export interface ServerConfig`')
  const out = []
  let depth = 0
  for (const line of src.slice(start).split('\n')) {
    for (const ch of line) depth += ch === '{' ? 1 : ch === '}' ? -1 : 0
    if (depth === 1) {
      const f = /^\s*([a-zA-Z]+)\??:/.exec(line)
      if (f) out.push(f[1])
    }
    if (depth <= 0 && out.length) break
  }
  return out
}
const fields = fieldsOf(configSrc)

/**
 * 没有生产读者的字段，连理由一起登记在这里（改这一份清单必须留得下名字）：
 * - `dataDir`：读者是 config.ts 自己（`:81` 用它拼 `dbFile`），出不了这个文件。
 * - `accessTtl`：给人读的那份形状（`R26-7` 要求只解析一次，秒数走 `accessTtlSeconds`）；
 *   它没有任何生产读者，只有用例在断它的形状 —— 与 `WEB_ORIGIN` 的区别就在这句"被用例钉住 + 注释写明意图"。
 */
const EXEMPT_FIELDS = { dataDir: 'config.ts 内部参与 dbFile 的构造', accessTtl: '给人读的形状，秒数另有 accessTtlSeconds（R26-7）' }

// ---- 2. 两份 .env.example ----

const keysOf = (rel) => new Set([...read(rel).matchAll(/^([A-Z0-9_]+)=/gm)].map((m) => m[1]))
const deployExample = keysOf('deploy/.env.example')
const devExample = keysOf('apps/server/.env.example')

// ---- 3. docs/DEPLOY.md §2 那张表 ----

const doc = read('docs/DEPLOY.md')
const docStart = doc.split('\n').findIndex((l) => l.startsWith('## 2. 环境变量表'))
if (docStart === -1) throw new Error('DEPLOY.md 里找不到「## 2. 环境变量表」')
const tableRows = doc.split('\n').slice(docStart).filter((l) => /^\| `[A-Z0-9_]+` \|/.test(l))
const tableKeys = tableRows.map((l) => /^\| `([A-Z0-9_]+)` \|/.exec(l)?.[1] ?? '')
/** 标题里那句「实测列全，N 键」与真实行数必须一致 —— 这一格漂过（摘掉 WEB_ORIGIN 那次）。 */
const headingCount = Number(/实测列全，(\d+) 键/.exec(doc.split('\n')[docStart])?.[1] ?? -1)

/** 某一行的 `config.ts:N[-M]` 引用里，只要有一处指向的行真的写着这个键名，就算命中。 */
const citedLineMentions = (row, key) => {
  const cites = [...row.matchAll(/config\.ts:(\d+)(?:-(\d+))?/g)]
  if (cites.length === 0) return { ok: false, why: '这一行没写 config.ts 行号' }
  const hit = cites.some((m) => {
    const from = Number(m[1])
    const to = m[2] ? Number(m[2]) : from
    return configLines.slice(from - 1, to).join('\n').includes(key)
  })
  const first = cites[0]
  return { ok: hit, why: `${first[0]} ⇒ ${configLines[Number(first[1]) - 1]?.trim().slice(0, 60)}（${key} 不在被引用的行里）` }
}

const checks = []
const add = (id, ok, detail) => checks.push({ id, ok, detail })
const diff = (a, b) => [...a].filter((x) => !b.has(x)).sort()

add('config:reads-something', readNames.size > 0, `config.ts 里读到 ${readNames.size} 个环境变量名=${JSON.stringify([...readNames].sort())}`)
add('config:has-fields', fields.length > 0, `ServerConfig 顶层字段 ${fields.length} 个=${JSON.stringify(fields)}`)

for (const [label, set, rel] of [['deploy/.env.example', deployExample, 'deploy/.env.example'], ['apps/server/.env.example', devExample, 'apps/server/.env.example']]) {
  const missing = diff(readNames, set)
  const extra = diff(set, readNames)
  add(`env-example:${path.basename(path.dirname(rel)) || 'root'}-covers-config`, missing.length === 0,
    `${label} 缺=${JSON.stringify(missing)}（config.ts 读了但例子里没写）`)
  add(`env-example:${path.basename(path.dirname(rel)) || 'root'}-has-no-dead-key`, extra.length === 0,
    `${label} 多=${JSON.stringify(extra)}（例子里列了没人读的键 = 死配置复活）`)
}

const tableSet = new Set(tableKeys)
const tableMissing = diff(readNames, tableSet)
const tableExtra = diff(tableKeys, readNames)
add('deploy-md:table-covers-config', tableMissing.length === 0,
  `DEPLOY §2 缺行=${JSON.stringify(tableMissing)}（config.ts 读了但表里没有）`)
add('deploy-md:table-has-no-extra-row', tableExtra.length === 0,
  `DEPLOY §2 多行=${JSON.stringify(tableExtra)}（表里写了但 config.ts 不读）`)
add('deploy-md:heading-count-matches-rows', headingCount === tableRows.length,
  `标题写「${headingCount} 键」而表里实际 ${tableRows.length} 行`)

const driftedRows = tableRows
  .map((row) => {
    const key = /^\| `([A-Z0-9_]+)` \|/.exec(row)?.[1] ?? ''
    const v = citedLineMentions(row, key)
    return v.ok ? null : `${key}: ${v.why}`
  })
  .filter((x) => x !== null)
add('deploy-md:row-citation-mentions-its-own-key', driftedRows.length === 0,
  driftedRows.length === 0 ? `${tableRows.length} 行的 config.ts 行号引用都命中自己的键名` : `行号漂了=${JSON.stringify(driftedRows)}`)

const srcFiles = fs.readdirSync(path.join(ROOT, 'apps', 'server', 'src'), { recursive: true, encoding: 'utf8' })
  .map((f) => (typeof f === 'string' ? f : f.name))
  .filter((f) => f.endsWith('.ts'))
  // config.ts 自己不算读者：一个字段在声明它的那个文件里被引用多少次都不算有人消费它。
  .filter((f) => f !== 'config.ts')
  .map((f) => read(`apps/server/src/${f}`))
  .join('\n')
const unread = fields.filter((f) => !(f in EXEMPT_FIELDS) && !new RegExp(`\\b${f}\\b`).test(srcFiles))
add('config:every-field-has-a-reader-outside-config', unread.length === 0,
  unread.length === 0
    ? `${fields.length} 个字段里 ${fields.length - Object.keys(EXEMPT_FIELDS).length} 个有 config.ts 之外的读者，登记豁免=${JSON.stringify(EXEMPT_FIELDS)}`
    : `没有生产读者的字段=${JSON.stringify(unread)}（零消费者的字段会让人去设一个没用的键，见 WEB_ORIGIN 那一格）`)

// ---- 6. 文档里那些"数出来的说法"：要么从代码现取，要么就别写 ----
//
// 存在的理由：2026-10-10 全仓核验抓到 README 三处写「13 个环境变量」（`config.ts` 实读 17），
// 而这类散文计数此前**一条断言都没有** —— `readme:scale-numbers-agree` 只管 §4/§6 那组命令与用例数字，
// 键数/枚数/表数这类句子全在护栏之外。漏点名一枚构建期变量的现场也不是"文档不好看"，
// 是"照文档配完 apk 打不到服务器"（`VITE_API_BASE` 就长期没被任何文档点过名）。
const proseDocs = ['README.md', 'docs/DEPLOY.md']
/** 历史叙述不参与：「当时实际读 13 个键」那种句子说的是过去，不是此刻。 */
const HIST = /(当时|原先|旧话|历史|过期|记着|曾经|本轮之前|那一次)/
const countBad = []
let countSkipped = 0
for (const rel of proseDocs) {
  for (const line of read(rel).split('\n')) {
    for (const m of line.matchAll(/(\d+)\s*个(?:服务端)?环境变量|(\d+)\s*个键/g)) {
      const n = Number(m[1] ?? m[2])
      if (HIST.test(line)) { countSkipped += 1; continue }
      if (n !== readNames.size) countBad.push(`${rel}：写「${m[0]}」而 config.ts 实读 ${String(readNames.size)} 枚 —— 行首：${line.trim().slice(0, 44)}`)
    }
  }
}
add('doc:env-key-count-agrees-with-config', countBad.length === 0,
  countBad.length === 0
    ? `README 与 DEPLOY 里每处「N 个环境变量 / N 个键」都等于 config.ts 现取的 ${String(readNames.size)} 枚（带「当时/原先」这类字样的历史叙述跳过 ${String(countSkipped)} 处）`
    : countBad.slice(0, 6).join(' ｜ '))

/** 前端构建期变量：`apps/web/src/env.ts` 是唯一读者，文档必须逐枚点名 —— 少点名一枚就是漏配一枚。 */
const webVars = [...new Set([...read('apps/web/src/env.ts').matchAll(/VITE_[A-Z0-9_]+/g)].map((m) => m[0]))].sort()
const docAll = proseDocs.map((rel) => read(rel)).join('\n')
const unnamedVars = webVars.filter((v) => !docAll.includes(v))
add('doc:web-build-vars-all-named', unnamedVars.length === 0,
  unnamedVars.length === 0
    ? `env.ts 读的 ${String(webVars.length)} 枚构建期变量（${webVars.join(' / ')}）在 README 或 DEPLOY 里都点到了名`
    : `这些构建期变量没有任何文档点名：${unnamedVars.join(' / ')}`)

// 自身条数自检：上面每一条 `add` 的数量都必须等于 `EXPECTED_CHECK_COUNT`（含本条）。
const selfCount = checks.length + 1
add('self:check-count', selfCount === EXPECTED_CHECK_COUNT,
  `本工具应发 ${String(EXPECTED_CHECK_COUNT)} 条检查，实际发出 ${String(selfCount)} 条 —— 增删检查时同步改 ` +
  '`EXPECTED_CHECK_COUNT`（这条自检是"工具自己报了几条"这个数字的唯一机器判据）')

const json = process.argv.includes('--json')
const failed = checks.filter((c) => !c.ok)
if (json) {
  console.log(JSON.stringify(checks, null, 2))
} else {
  for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.id}  ${c.detail}`)
  console.log(`${checks.length - failed.length}/${checks.length} 条配置面护栏通过${failed.length ? `，失败：${failed.map((c) => c.id).join(', ')}` : ''}`)
}
process.exit(failed.length === 0 ? 0 : 1)
