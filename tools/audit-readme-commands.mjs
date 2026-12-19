#!/usr/bin/env node
// README 的命令真实性与完备性护栏（Task 36 报告 §5/§7 交下来的那一格）。
//
// 为什么需要它：Task 36 的三条变异（把 `smoke:entry` 改成不存在的 `smoke:entries`、整段删掉"因环境未验"、
// 把规模数字 869 改成 9999）**一条都不红** —— 全仓没有任何断言读根 README.md，
// 那句"README 里每条命令都真跑过"只有人工核对这一层保障。本工具把它变成可复跑的判据。
//
// 规则清单（**这里不写条数** —— 头部那句"五条规则"曾和实际条数漂过，条数以输出那几行为准；每条都有 id）：
//  ① 存在性：README 里出现的每一条 `npm run X` / `npm -w <pkg> run X` / `node tools/Y.mjs`
//     都必须真的存在 —— **除非同一行就在说它不存在**（正文有这种句子，比如"不存在 npm run dev:auth 这类命令，
//     别去找，也别顺手再写第二份 mock"，那是对 Task 35 §7 那个坑的说明，不是文档说谎）。
//  ② 完备性：`package.json.scripts` 里每个脚本都必须在 README 的命令矩阵里出现过
//     —— 新加脚本却忘了写文档，正是这类交付最容易留的洞。
//
// 跑法：node tools/audit-readme-commands.mjs（退出码 0 = 两条规则都过；非 0 = README 与仓库现状漂移了）
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const read = (rel) => readFileSync(path.join(ROOT, ...rel.split('/')), 'utf8')

/**
 * 本工具应发出的检查条数。`self:check-count` 那条自检会把**实际发出数**钉在这里：
 * 增删任何一条检查而忘记同步这个数，工具当场红（而不是等文档/测试在另一处漂走）。
 */
const EXPECTED_CHECK_COUNT = 9

const NEGA = /(不存在|没有这条|未提供|别去找|不存在于|并不存在|没有 `npm|不要执行)/

export function checkReadme() {
  const md = read('README.md')
  const rootScripts = Object.keys(JSON.parse(read('package.json')).scripts ?? {})
  const webScripts = Object.keys(JSON.parse(read('apps/web/package.json')).scripts ?? {})
  const serverScripts = Object.keys(JSON.parse(read('apps/server/package.json')).scripts ?? {})
  const coreScripts = Object.keys(JSON.parse(read('packages/core/package.json')).scripts ?? {})
  // `packages/*` 与 `apps/*` 里的每一枚脚本名都算"存在"（原来只认根 + web + server + core 四份，
  // 于是 `@tupor/android` 那三枚在文档里写不出完整命令 —— 见下面 ① 那段与本文件所属的 README §9.1-19）。
  const pkgScripts = new Map()
  for (const dir of ['packages', 'apps']) {
    for (const e of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      const pj = path.join(ROOT, dir, e.name, 'package.json')
      if (!existsSync(pj)) continue
      const j = JSON.parse(readFileSync(pj, 'utf8'))
      if (typeof j.name === 'string') pkgScripts.set(j.name, new Set(Object.keys(j.scripts ?? {})))
    }
  }
  const known = new Set([...rootScripts, ...webScripts, ...serverScripts, ...coreScripts,
    ...[...pkgScripts.values()].flat()])
  const tools = new Set(readdirSync(path.join(ROOT, 'tools')).filter((f) => f.endsWith('.mjs')))

  const checks = []
  const add = (id, ok, detail) => checks.push({ id, ok, detail })
  const lines = md.split(/\r?\n/)

  // ① 存在性
  //
  // 2026-10-11 的收紧：原来 `known` 只读根 + web + server + core 四份 manifest，而根 `package.json` 的
  // workspaces 是 `["packages/*","apps/*"]` ⇒ `npm -w @tupor/android run apk` 这种**真实存在**的命令会被判成幽灵，
  // 文档只能改写成"那枚 `apk` 脚本"这种含糊说法（README §9.1 第 19 项记的就是这次反噬）。
  // 现在带 `-w <包名>` 的那一条按包解析：包名不在 workspaces 里 → 幽灵；包在、脚本不在那个包里 → 幽灵
  // （后一种"张冠李戴"以前根本抓不到 —— 只放宽不收紧等于把判据丢掉）。
  const ghosts = []
  for (const line of lines) {
    if (NEGA.test(line)) continue
    for (const m of line.matchAll(/npm\s+(?:-w\s+(\S+)\s+)?run\s+([a-zA-Z0-9:_-]+)/g)) {
      const pkg = m[1]
      const name = m[2]
      if (pkg === undefined) { if (!known.has(name)) ghosts.push(`npm run ${name}`); continue }
      const set = pkgScripts.get(pkg)
      if (set === undefined) ghosts.push(`${pkg} 这个包不在 workspaces 里（npm -w ${pkg} run ${name}）`)
      else if (!set.has(name)) ghosts.push(`${pkg} 里没有 ${name} 这条脚本（npm -w ${pkg} run ${name}）`)
    }
    for (const m of line.matchAll(/node\s+(?:[\w./-]*?tools[/\\])([\w.-]+\.mjs)/g)) {
      if (!tools.has(m[1])) ghosts.push(`tools/${m[1]}`)
    }
  }
  add('readme:no-ghost-commands', ghosts.length === 0,
    ghosts.length ? `README 引用了仓库里不存在的命令：${[...new Set(ghosts)].join(' ｜ ')}` : 'README 里每条命令都在 package.json.scripts 或 tools/ 里真实存在')

  // ② 完备性
  const missing = rootScripts.filter((s) => !new RegExp(`npm\\s+(?:-w\\s+\\S+\\s+)?run\\s+${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(md))
  add('readme:every-script-documented', missing.length === 0,
    missing.length ? `这些脚本没在 README 里出现过：${missing.join(' ')}` : `根 scripts 全部 ${String(rootScripts.length)} 条都出现在 README 里`)

  // ⑦ 工具面的完备性：② 那格管的是 `package.json.scripts`，这一格管的是 `tools/` 里的文件。
  //    加它的理由就在本轮：批4 收尾时 `tools/README.md` 静默漏了 `smoke-widget.mjs` 与 `deeplink-link.mjs` 两份，
  //    而那时这个工具照样 6/6 通过（补记录见提交 `ed00f30`，它的消息自己就写着"这两处都没有护栏会红"）。
  //    A 半：盘上每个 `tools/*.mjs` 都必须被那份索引**点名**（整份漏掉 = 红）。
  //    B 半：只在别人那一行里被顺带提到、自己没有一行的，必须等于下面登记过的那几枚 ——
  //          新工具要么给自己写一行，要么显式登记进 `ROWLESS`（照 `validate-env-surface.mjs` 的 `EXEMPT_FIELDS` 那套：
  //          豁免必须是看得见、可审的东西，不是一张空白的放行条）。
  const ROWLESS = ['audit-readme-commands.mjs', 'docker-probe.mjs', 'free-port.mjs', 'smoke-entry.mjs']
  const toolsMd = read('tools/README.md')
  const toolFiles = readdirSync(path.join(ROOT, 'tools')).filter((f) => f.endsWith('.mjs'))
  const undocumented = toolFiles.filter((f) => !toolsMd.includes(f))
  const firstCol = toolsMd.split(/\r?\n/).filter((l) => l.startsWith('| ')).map((l) => (l.split('|')[1] ?? ''))
  const rowless = toolFiles.filter((f) => !firstCol.some((c) => c.includes(f))).sort()
  const rowDiff = [...new Set([...rowless, ...ROWLESS])].filter((f) => rowless.includes(f) !== ROWLESS.includes(f))
  add('tools:every-tool-documented', undocumented.length === 0 && rowDiff.length === 0,
    undocumented.length > 0
      ? `这些工具有文件、没登记（那份索引里一次都没提到）：${undocumented.join(' ｜ ')}`
      : rowDiff.length > 0
        ? `这些工具没有自己那一行、也没登记进 ROWLESS：${rowDiff.join(' ｜ ')}（现登记 ${String(ROWLESS.length)} 枚）`
        : `tools/ 下 ${String(toolFiles.length)} 枚 .mjs 全被点名；没有自己那一行的 ${String(ROWLESS.length)} 枚都已登记`)

  //  ④ 引用存在性：README 与 `docs/**` 正文里每一处**根相对**的 `路径:行号`（或 `路径:起-止`）都要指得到 ——
//     本轮修 DEPLOY/README 的过时陈述时发现的：代码一改，那些 `index.ts:57-71`、`me.ts:70-75` 就悄悄指到
//     别处或越界，而全仓只有 `validate-env-surface.mjs` 对配置表那一种引用做过这件事。带 `/` 的路径才检，
//     `engine.ts:39` 那种裸文件名有歧义（同名文件散在三个包里），跳过并计数，正文里把跳过的数量说出来。
//
// ③ 钉住"因环境未验"那一**节**还在（Task 36 的 M2 变异正是整段删它，删了就等于把未验折叠掉）。
  // 判据必须是标题行而不是"这句话在文中出现过"：本工具自己那行说明里就写着「因环境未验」，
  // 用后者时把整节删掉护栏照样 PASS —— 控制器实测过一次，判据太松等于没有。
  const hasUnverified = /^#{2,4}[^\n]*因环境未验/m.test(md)
  add('readme:unverified-section-present', hasUnverified,
    hasUnverified ? 'README 保留了"因环境未验"那一节（docker 与真机 PWA 的未验格不许被折叠）' : '「因环境未验」那一节不见了 —— 未验清单必须原文留在 README 里')

  // ④ 文档里的 `路径:行号` 引用存在性（README + docs/** 全部 markdown）
  //
  // **扫描范围只限"描述现状"的文档**：`docs/superpowers/plans/**` 是当时的实施计划，正文里
  // `src/wildauth/index.ts:1` 这类引用指的是"打算要建的文件"，让它参与存在性判定就是把历史当谎言。
  // README / DEPLOY / specs 三类不一样 —— 它们说的是此刻的仓库，指不到就是漂了。
  const docs = ['README.md']
  for (const f of readdirSync(path.join(ROOT, 'docs'), { recursive: true, encoding: 'utf8' })) {
    const rel = typeof f === 'string' ? f.replace(/\\/g, '/') : ''
    if (!rel.endsWith('.md') || rel.startsWith('superpowers/plans/')) continue
    docs.push(`docs/${rel}`)
  }
  // 扩展名表是**白名单**：只检代码与配置类目标，`tupor:0.1.0`、`127.0.0.1:4310` 这类天然不落在里面。
  const REF = /([\w./-]+\.(?:ts|mjs|cjs|js|vue|json|sql|md|css|html|conf|example|yml|sh)):(\d+)(?:-(\d+))?/g
  // 文档里的短写法（`sync/engine.ts`、`routes/sso.ts` 这种**包根相对**）也得能指得到：先按仓库根试，
  // 再按这几个已知包根试，**唯一命中**才算指得到。零命中 = 路径写错或文件已删（判红，这正是本格的值）；
  // 多命中 = 真有歧义，不猜，计入"跳过"并在通过消息里说出数量。
  const PREFIXES = ['', 'packages/core/src/', 'apps/web/src/', 'apps/server/src/', 'apps/web/', 'apps/server/', 'packages/core/', 'apps/server/test/', 'apps/web/test/', 'tools/', 'deploy/']
  const resolveRef = (target) => {
    const hits = PREFIXES.filter((p) => existsSync(path.join(ROOT, ...`${p}${target}`.split('/'))))
    return hits.length === 1 ? `${hits[0]}${target}` : null
  }
  const badRefs = []
  const linesOf = new Map()
  let skippedBare = 0
  let skippedAmbiguous = 0
  for (const rel of docs) {
    const doc = read(rel)
    for (const m of doc.matchAll(REF)) {
      const target = String(m[1])
      const from = Number(m[2])
      const to = m[3] === undefined ? from : Number(m[3])
      if (!target.includes('/')) { skippedBare += 1; continue }
      const resolved = resolveRef(target)
      if (resolved === null) {
        const anyHit = PREFIXES.filter((p) => existsSync(path.join(ROOT, ...`${p}${target}`.split('/')))).length
        if (anyHit > 1) { skippedAmbiguous += 1; continue }
        badRefs.push(`${rel} → ${target} 这个文件在仓库里指不到（既不在根，也不在任何已知包根下）`)
        continue
      }
      if (resolved === rel) continue
      if (!linesOf.has(resolved)) linesOf.set(resolved, read(resolved).split(/\r?\n/).length)
      const total = Number(linesOf.get(resolved))
      if (from < 1 || to < from || to > total) badRefs.push(`${rel} → ${resolved} 只有 ${String(total)} 行，引用写的是 ${String(from)}${m[3] === undefined ? '' : `-${String(to)}`}`)
    }
  }

  // ④b 点名式行号引用：写成 `名字()`（`路径:行号`）或 `名字`（`路径:行号-行号`）的那些，
  //     被指的那一段里必须真的出现这个名字。只验"文件在、行号在界内"挡不住漂移 —— 漂走的引用往往
  //     指着同文件里另一段合法代码，看起来一切都对（本轮往 config.ts 插了字段注释就制造了十几处这种"看着没事"）。
  const namedBad = []
  let namedSkipped = 0
  const NAMED = /`([A-Za-z_$][\w$]*)\(\)`（`([^`]+?):(\d+)(?:-(\d+))?`）/g
  const NAMED2 = /`([A-Za-z_$][\w$]*)`（`([^`]+?):(\d+)(?:-(\d+))?`）/g
  const namedCache = new Map()
  for (const rel of docs) {
    const doc = read(rel)
    for (const re of [NAMED, NAMED2]) {
      re.lastIndex = 0
      for (const m of doc.matchAll(re)) {
        const name = String(m[1])
        const target = String(m[2])
        const resolved = resolveRef(target)
        if (resolved === null) {
          namedSkipped += 1 // 多重命中或根本指不到：那类由 ④ 管，这里只报数不重复报
          continue
        }
        if (resolved === rel) continue
        if (!namedCache.has(resolved)) namedCache.set(resolved, read(resolved).split(/\r?\n/))
        const from = Number(m[3])
        const to = m[4] === undefined ? from : Number(m[4])
        const all = namedCache.get(resolved)
        if (to > all.length) continue // 越界由 ④ 报，这里不重复报
        const body = all.slice(from - 1, to).join('\n')
        if (!new RegExp(`\\b${name}\\b`).test(body)) {
          const preview = body.replace(/\s+/g, ' ').trim().slice(0, 60)
          namedBad.push(`${rel} → ${name} 点名指 ${resolved}:${String(from)}-${String(to)}，那一段里没有这个名字（实际是：${preview.length === 0 ? '(空)' : preview}）`)
        }
      }
    }
  }
  add('readme:named-line-refs-point-at-the-name', namedBad.length === 0,
    namedBad.length === 0
      ? `点名式行号引用（\`名字()\`（\`路径:行号\`）这种写法）全部指着那个名字本身；解析不出/歧义而跳过的 ${String(namedSkipped)} 处不计入`
      : `这些点名引用漂了：${namedBad.slice(0, 8).join(' ｜ ')}${namedBad.length > 8 ? ` ……共 ${String(namedBad.length)} 处` : ''}`)

  add('readme:file-line-refs-exist', badRefs.length === 0, badRefs.length === 0
    ? `根对/包根的 \`路径:行号\` 全部指得到（扫了 ${String(docs.length)} 份文档；裸文件名 ${String(skippedBare)} 处有歧义、多重命中 ${String(skippedAmbiguous)} 处不猜，都不归这一格管）`
    : `这些引用漂了：${badRefs.slice(0, 10).join(' ｜ ')}${badRefs.length > 10 ? ` ……共 ${String(badRefs.length)} 处` : ''}`)

  // ⑤ §4 命令矩阵与 §6 规模快照必须是同一组数字。
  //    为什么这一条值得存在：本轮就是被这两张表打脸的 —— §6 已经写着 57 文件 / 1157 条 / 32 passed / 151 modules，
  //    §4 那张"每一条都在本机实跑过"的矩阵还留着上一批的 50 / 1007 / 26 / 136，而全仓没有任何断言读它们。
  //    §5–§5.4 那些**按批次归档**的快照不参与（它们就该一直写当时的那个数），只对齐"此刻状态"这两张。
  const pair = (re, src) => {
    const m = src.match(re)
    return m ? [Number(m[1]), Number(m[2] ?? 0)] : null
  }
  const one = (re, src) => {
    const m = src.match(re)
    return m ? Number(m[1]) : null
  }
  const mismatches = []
  const matrixTest = pair(/`npm test` \| (\d+) 个测试文件 \/ (\d+) 条用例/, md)
  const snapTest = pair(/\*\*合计\*\* \| `npm test` \| \*\*(\d+)\*\* \| \*\*(\d+)\*\*/, md)
  if (matrixTest === null || snapTest === null) mismatches.push('§4 的 `npm test` 那一行或 §6 的「合计」那一行读不出来（表格形状改了，这一格要跟着改）')
  else if (matrixTest[0] !== snapTest[0] || matrixTest[1] !== snapTest[1]) mismatches.push(`用例规模两边不一：§4=${String(matrixTest[0])} 文件/${String(matrixTest[1])} 条，§6=${String(snapTest[0])} 文件/${String(snapTest[1])} 条`)

  const matrixE2e = one(/`npm run test:e2e`[^\n]*?\| 退出码 0，`(\d+) passed/, md)
  const snapE2e = one(/端到端[^\n]*\| \*\*(\d+) passed/, md)
  if (matrixE2e === null || snapE2e === null) mismatches.push('§4 的 e2e 那一行或 §6 的端到端那一行读不出来')
  else if (matrixE2e !== snapE2e) mismatches.push(`e2e 条数两边不一：§4=${String(matrixE2e)}，§6=${String(snapE2e)}`)

  const matrixModules = one(/`npm run build`[^\n]*?✓ (\d+) modules transformed/, md)
  const snapModules = one(/前端构建规模[^\n]*\*\*(\d+) modules transformed/, md)
  if (matrixModules === null || snapModules === null) mismatches.push('§4 的 build 那一行或 §6 的「前端构建规模」那一行读不出来')
  else if (matrixModules !== snapModules) mismatches.push(`构建模块数两边不一：§4=${String(matrixModules)}，§6=${String(snapModules)}`)

  add('readme:scale-numbers-agree', mismatches.length === 0,
    mismatches.length === 0 ? '§4 命令矩阵与 §6 规模快照讲的是同一组数字' : mismatches.join(' ｜ '))

  // ⑧ §6 那张逐腿表自己相加必须等于「合计」那一行（2026-10-11 抓到一条老漂账：`web` 那行写 52 / 893，
  //    而同节上一句写 53/903 —— 上面第 ⑤ 条只对齐"§4 与 §6 的头号数"，从不核四行相加，所以表是错的而护栏绿）。
  //    四枚 project 一枚都不许缺：少读出一条就当"读不出来"处理，不许让"改坏了表格形状"退化成"这一格安静地不放言"。
  const legRe = /^\| `(core-node|core-idb|server|web)`（[^）]*） \| `npm test` \| (\d+) \| (\d+) \|/gm
  const legs = [...md.matchAll(legRe)]
  const totalRow = /\| \*\*合计\*\* \| `npm test` \| \*\*(\d+)\*\* \| \*\*(\d+)\*\* \|/.exec(md)
  const legProblems = []
  if (legs.length !== 4 || totalRow === null) {
    legProblems.push(`§6 的逐腿表读不出四条 project 或读不出「合计」那一行（现在读到 ${String(legs.length)} 条腿）—— 表格形状改了，这一格要跟着改，不许静默放行`)
  } else {
    const files = legs.reduce((a, m) => a + Number(m[2]), 0)
    const tests = legs.reduce((a, m) => a + Number(m[3]), 0)
    if (files !== Number(totalRow[1]) || tests !== Number(totalRow[2])) {
      legProblems.push(`§6 逐腿相加不等于合计：四腿 = ${String(files)} 文件 / ${String(tests)} 条，合计那行 = ${totalRow[1]} / ${totalRow[2]}`)
    }
    if (matrixTest !== null && (files !== matrixTest[0] || tests !== matrixTest[1])) {
      legProblems.push(`§6 逐腿相加不等于 §4 的 \`npm test\` 那行：四腿 = ${String(files)}/${String(tests)}，§4 = ${String(matrixTest[0])}/${String(matrixTest[1])}`)
    }
  }
  add('readme:per-leg-sums-equal-total', legProblems.length === 0, legProblems.length === 0
    ? `§6 那四腿（core-node / core-idb / server / web）相加正等于「合计」那一行与 §4 的 \`npm test\` 行`
    : legProblems.join(' ｜ '))

  // 自身条数自检：上面每一条 `add` 的数量都必须等于 `EXPECTED_CHECK_COUNT`（含本条）。
  const selfCount = checks.length + 1
  add('self:check-count', selfCount === EXPECTED_CHECK_COUNT,
    `本工具应发 ${String(EXPECTED_CHECK_COUNT)} 条检查，实际发出 ${String(selfCount)} 条 —— 增删检查时同步改 ` +
    '`EXPECTED_CHECK_COUNT`（这条自检是"工具自己报了几条"这个数字的唯一机器判据）')

  return checks
}

const checks = checkReadme()
let bad = 0
for (const c of checks) {
  if (!c.ok) bad += 1
  console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.id}  ${c.detail}`)
}
console.log(`${checks.length - bad}/${checks.length} 条 README 护栏通过`)
process.exit(bad === 0 ? 0 : 1)
