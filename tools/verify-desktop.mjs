#!/usr/bin/env node
/**
 * `npm run verify:desktop` —— 桌面安装包产物的护栏（计划 Task 17；spec §6）。
 *
 * 存在的理由：`dist:desktop` 的输出目录 `out/` 是 gitignore 的 scratch，所以"上一次的成果"
 * 与"这一次的成果"在盘上长得一样。没有这份工具时，下面三件事都会静默变绿：
 * ① 忘记跑 dist:desktop（`out/` 空或只有上次的残留）—— 门禁照样 exit 0；
 * ② 版本号从 0.1.0 走到 0.2.0，`out/` 里还是 0.1.0 的包 —— 更新器永远给出旧版；
 * ③ `apps/web/dist/precache.json` 那条离线判据（38a5e0c）在打包这一层漂回去 ——
 *    装完离线点侧栏没去过的路由就停在"正在载入…"，而 dev 下一切正常。
 *
 * 每条断言都写清"摘掉它谁会红"的具名变异；两个必须真跑到的变异是：
 *   - 把 `out/latest.yml` 的 `version` 手改成另一个号 → `artifact:latest-version-matches-root` / `-desktop` 红；
 *   - 把 electron-builder.yml 里 `files` 的 `from: ../web/dist` 一段删掉 → `config:files-carry-web-dist`
 *     当场红；重打后 `asar:has-precache-manifest` 也红。
 *
 * 跑法：node tools/verify-desktop.mjs
 * 退出码：0 = 所有断言 PASS（WARN 不算失败）；1 = 任一 FAIL 或工具自身异常（绝不 skip 成绿）。
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const OUT = path.join(ROOT, 'out')
const YML_REL = 'apps/desktop/electron-builder.yml'
const CONFIG_URL_REL = 'docs/DEPLOY.md'

/** 与 electron-builder.yml 的 `publish.url` 保持同一串；改这里必须同时改配置与 DEPLOY 文档。 */
const EXPECTED_RELEASE_URL = 'https://tupor.wildcreator.top/releases/'

const checks = []
/** @param {'pass'|'fail'|'warn'} status */
const add = (id, status, detail) => checks.push({ id, status, detail })
const ok = (id, condition, detail) => add(id, condition ? 'pass' : 'fail', detail)

const readText = (rel) => fs.readFileSync(path.join(ROOT, ...rel.split('/')), 'utf-8').replace(/\r\n/g, '\n')
const readJson = (rel) => JSON.parse(readText(rel))
const existsRel = (rel) => fs.existsSync(path.join(ROOT, ...rel.split('/')))

// ---------------------------------------------------------------------------
// electron-builder.yml 的极简读取：只认本仓实际用到的形状（顶层标量 + 一层 section + 列表项），
// 刻意不引 yaml 依赖 —— 门禁工具的依赖面越小越好，而且这份配置是自己的。
// ---------------------------------------------------------------------------
const yamlLines = readText(YML_REL).split('\n')
const indentOf = (line) => line.length - line.trimStart().length
const unquote = (raw) => {
  const value = raw.replace(/\s+#.*$/, '').trim()
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1)
  }
  return value
}
/** 顶层标量：`key: value`（缩进 0）。 */
const topScalar = (key) => {
  for (const line of yamlLines) {
    if (indentOf(line) !== 0) continue
    const m = new RegExp(`^${key}:\\s*(.+?)\\s*$`).exec(line)
    if (m) return unquote(m[1])
  }
  return null
}
/** 一层的 section：`key:` 之后、下一个顶行之前的所有行。 */
const sectionLines = (key) => {
  const start = yamlLines.findIndex((line) => indentOf(line) === 0 && new RegExp(`^${key}:\\s*$`).test(line))
  if (start < 0) return []
  const out = []
  for (let i = start + 1; i < yamlLines.length; i++) {
    const line = yamlLines[i]
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    if (indentOf(line) === 0) break
    out.push(line)
  }
  return out
}
/** section 里的标量子键。 */
const sectionScalar = (section, key) => {
  for (const line of sectionLines(section)) {
    const m = new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`).exec(line)
    if (m) return unquote(m[1])
  }
  return null
}

const productName = topScalar('productName')
const appId = topScalar('appId')
const rootPkg = readJson('package.json')
const desktopPkg = readJson('apps/desktop/package.json')
const version = rootPkg.version

// ---------------------------------------------------------------------------
// 一、配置本身（8 条，全部静态可判；摘掉配置的人当场红，不用等一次 111MB 的打包）
// ---------------------------------------------------------------------------
// 变异：把 appId 改成别的 → 与 main.ts 的 setAppUserModelId 分叉（红）。
ok('config:identity', appId === 'top.wildcreator.tupor' && productName === 'Tupor', `appId=${appId} productName=${productName}`)

// 变异：把 directories.app 删掉 → electron-builder 会把仓库根当 appDir，asar 里就没有 dist/main/main.js。
const dirApp = sectionScalar('directories', 'app')
const dirOut = sectionScalar('directories', 'output')
const dirBuild = sectionScalar('directories', 'buildResources')
ok(
  'config:directories',
  dirApp === 'apps/desktop' && dirOut === 'out' && dirBuild === 'apps/desktop/build',
  `app=${dirApp} output=${dirOut} buildResources=${dirBuild}`,
)

// 变异：删掉 files 里 `from: ../web/dist` 那一段 → asar 里不再有 precache.json（Task 17 ③ 红）。
const filesSection = sectionLines('files')
const filesCarryWebDist = filesSection.some((line) => /from:\s*\.\.\/web\/dist\s*$/.test(line))
ok('config:files-carry-web-dist', filesCarryWebDist, `files 里带 ../web/dist=${filesCarryWebDist}`)

// 变异：删掉 extraResources 那段 → 打包态 resources/web 不存在，窗口白屏（paths.ts 的约定断）。
const resourcesSection = sectionLines('extraResources')
const extraFrom = resourcesSection.some((line) => /from:\s*apps\/web\/dist\s*$/.test(line))
const extraTo = resourcesSection.some((line) => /to:\s*web\s*$/.test(line))
ok('config:extra-resources-web', extraFrom && extraTo, `from apps/web/dist=${extraFrom}，to web=${extraTo}`)

// 变异：signAndEditExecutable 改回 true → 本机没有证书，打包会去碰 winCodeSign/GitHub（M12 ③ 红）。
const signAndEdit = sectionScalar('win', 'signAndEditExecutable')
ok('config:win-sign-and-edit-off', signAndEdit === 'false', `win.signAndEditExecutable=${signAndEdit}`)

// 变异：perMachine 改成 true 或 oneClick 改成 false → 变成要管理员、可选目录的安装器（M12 裁决被推翻）。
const oneClick = sectionScalar('nsis', 'oneClick')
const perMachine = sectionScalar('nsis', 'perMachine')
ok('config:nsis-one-click-per-machine-false', oneClick === 'true' && perMachine === 'false', `oneClick=${oneClick} perMachine=${perMachine}`)

// 变异：publish 整段删掉 → M12 实测没有 latest.yml；改 url → 与 docs/DEPLOY.md 那条同一串断言红。
const publishProvider = sectionScalar('publish', 'provider')
const publishUrl = sectionScalar('publish', 'url')
ok(
  'config:publish-generic-url',
  publishProvider === 'generic' && publishUrl === EXPECTED_RELEASE_URL,
  `provider=${publishProvider} url=${publishUrl}（期望 ${EXPECTED_RELEASE_URL}）`,
)

// 变异：删 icon.ico 或把 win.icon 指到不存在的文件 → NSIS 退化成 Electron 默认图标，这里红。
const iconRel = 'apps/desktop/build/icon.ico'
let iconOk = false
let iconDetail = `${iconRel} 不存在`
if (existsRel(iconRel)) {
  const icon = fs.readFileSync(path.join(ROOT, ...iconRel.split('/')))
  // ICO 头：reserved=0、type=1、count>=1；单个 256×256 条目在目录项里宽/高字节写 0。
  const widthByte = icon.length > 22 ? icon[6] : -1
  iconOk = icon.length > 22 && icon.readUInt16LE(0) === 0 && icon.readUInt16LE(2) === 1 && icon.readUInt16LE(4) >= 1 && (widthByte === 0 || widthByte === 256)
  iconDetail = `${iconRel}（${icon.length} 字节，条目 ${icon.length > 6 ? icon.readUInt16LE(4) : 0}，首项宽字节=${widthByte}，0 表示 256）`
}
ok('config:icon-ico', iconOk, iconDetail)

// ---------------------------------------------------------------------------
// 二、安装包产物（5 条；`out/` 缺产物时逐条 FAIL，绝不因为"没东西可查"而 exit 0）
// ---------------------------------------------------------------------------
const expectedExe = `${productName ?? '<productName?>'} Setup ${version}.exe`
const outFiles = fs.existsSync(OUT) ? fs.readdirSync(OUT) : []

// 变异：跳过 dist:desktop → out/ 没有 Setup exe，这条红（Task 16 出口判据就靠它）。
const exeName = outFiles.find((name) => name === expectedExe) ?? null
const exeSize = exeName === null ? 0 : fs.statSync(path.join(OUT, exeName)).size
ok(
  'artifact:setup-exe',
  exeName !== null && exeSize > 0,
  exeName === null ? `out/ 里没有 ${expectedExe}（实际：${outFiles.length ? outFiles.join(', ') : '空/不存在'}）` : `${exeName} ${exeSize} 字节`,
)

// 变异：只保留 exe 不保留 .blockmap（或 electron-builder 没开差量）→ 这条红（§10 第 3 格的产物面）。
const blockmapName = exeName === null ? null : `${exeName}.blockmap`
const blockmapSize = blockmapName !== null && outFiles.includes(blockmapName) ? fs.statSync(path.join(OUT, blockmapName)).size : 0
ok('artifact:blockmap', blockmapName !== null && blockmapSize > 0, `${blockmapName ?? '(缺 exe)'} ${blockmapSize} 字节`)

const latestPath = path.join(OUT, 'latest.yml')
const latestText = fs.existsSync(latestPath) ? fs.readFileSync(latestPath, 'utf-8').replace(/\r\n/g, '\n') : null
// 变异：publish 段删掉（M12）→ latest.yml 不产出，这条红。
ok('artifact:latest-yml', latestText !== null && latestText.trim() !== '', latestText === null ? 'out/latest.yml 不存在' : `${latestText.length} 字节`)

const latestVersion = latestText === null ? null : (/^version:\s*(.+?)\s*$/m.exec(latestText)?.[1] ?? null)
// 变异（必跑）：把 latest.yml 的 version 手改成 0.9.9 → 这条红。
ok('artifact:latest-version-matches-root', latestVersion === version, `latest.yml=${latestVersion}；根 package.json=${version}`)
// 变异（必跑）：只改根版本不重新打包 → 这条红（两个 package.json 漂移时也能立刻看见）。
ok('artifact:latest-version-matches-desktop', latestVersion === desktopPkg.version, `latest.yml=${latestVersion}；apps/desktop/package.json=${desktopPkg.version}`)

const latestArtifactPath = latestText === null ? null : (/^path:\s*(.+?)\s*$/m.exec(latestText)?.[1] ?? null)
// 变异：把 latest.yml 的 path 指向一个不存在的文件名 → 更新器下载 404，这条红。
ok(
  'artifact:latest-path-matches-exe',
  latestArtifactPath !== null && exeName !== null && latestArtifactPath === exeName,
  `latest.yml path=${latestArtifactPath}；实际 exe=${exeName}`,
)
const latestSha = latestText === null ? null : (/^sha512:\s*(.+?)\s*$/m.exec(latestText)?.[1] ?? null)
// 变异：把 sha512 清空 → electron-updater 校验不过，这条红。
ok('artifact:latest-sha512', typeof latestSha === 'string' && latestSha.length >= 64, `sha512 长度=${latestSha === null ? 0 : latestSha.length}`)

// ---------------------------------------------------------------------------
// 三、app.asar 内容（5 条；asar 用 20 行手写读取器，不为一次断言引 @electron/asar）
// ---------------------------------------------------------------------------
const ASAR_REL = 'out/win-unpacked/resources/app.asar'
const UNPACKED_REL = 'out/win-unpacked/resources/app.asar.unpacked'

/** @returns {{ buffer: Buffer, dataOffset: number, entries: Map<string, any> }} */
function readAsar(rel) {
  const buffer = fs.readFileSync(path.join(ROOT, ...rel.split('/')))
  if (buffer.length < 16) throw new Error(`${rel} 太短，不是 asar`)
  const headerSize = buffer.readUInt32LE(4)
  const jsonLength = buffer.readUInt32LE(12)
  if (jsonLength <= 0 || 16 + jsonLength > 8 + headerSize) throw new Error(`${rel} 的 header pickle 形状不对`)
  const header = JSON.parse(buffer.subarray(16, 16 + jsonLength).toString('utf8'))
  const entries = new Map()
  const walk = (node, prefix) => {
    for (const [name, child] of Object.entries(node.files ?? {})) {
      const relPath = prefix === '' ? name : `${prefix}/${name}`
      if (child.files) walk(child, relPath)
      else entries.set(relPath, child)
    }
  }
  walk(header, '')
  return { buffer, dataOffset: 8 + headerSize, entries }
}

let asar = null
let asarError = null
if (existsRel(ASAR_REL)) {
  try {
    asar = readAsar(ASAR_REL)
  } catch (error) {
    asarError = error.message
  }
}
// 变异：files 里漏掉 dist/** → asar 没有主进程入口，装上就是白屏；这条与下一条一起红。
const mainEntry = desktopPkg.main ?? null
const mainInAsar = asar !== null && mainEntry !== null && asar.entries.has(mainEntry)
ok(
  'asar:main-entry',
  mainInAsar,
  asar === null ? `${ASAR_REL} 不存在${asarError ? `（${asarError}）` : ''}` : `main=${mainEntry} 在 asar 里=${mainInAsar}`,
)
// 变异：files 漏掉 dist/preload/** → BrowserWindow 的 preload 读不到，沙箱 preload 那一条整族红。
const preloadInAsar = asar !== null && asar.entries.has('dist/preload/preload.cjs')
ok('asar:preload-entry', preloadInAsar, `dist/preload/preload.cjs 在 asar 里=${preloadInAsar}`)

/** 从 asar 里读一个文件；unpacked 条目回落到 app.asar.unpacked。 */
const asarReadFile = (rel) => {
  if (asar === null) return null
  const entry = asar.entries.get(rel)
  if (entry === undefined) return null
  if (entry.unpacked === true) {
    const unpacked = path.join(ROOT, ...UNPACKED_REL.split('/'), ...rel.split('/'))
    return fs.existsSync(unpacked) ? fs.readFileSync(unpacked) : null
  }
  const offset = Number(entry.offset)
  const size = Number(entry.size)
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0) return null
  return asar.buffer.subarray(asar.dataOffset + offset, asar.dataOffset + offset + size)
}

let webPrecacheCount = null
try {
  webPrecacheCount = readJson('apps/web/dist/precache.json').length
} catch {
  webPrecacheCount = null
}
// 变异（必跑）：从 files 删掉 ../web/dist 一段并重打 → asar 里找不到 web/precache.json，这条红。
const asarPrecacheRel = asar === null ? null : [...asar.entries.keys()].find((key) => /(^|\/)precache\.json$/.test(key)) ?? null
let asarPrecache = null
if (asarPrecacheRel !== null) {
  const bytes = asarReadFile(asarPrecacheRel)
  try {
    const parsed = bytes === null ? null : JSON.parse(bytes.toString('utf8'))
    asarPrecache = Array.isArray(parsed) ? parsed : null
  } catch {
    asarPrecache = null
  }
}
const asarPrecacheOk = asarPrecache !== null && asarPrecache.length > 0
ok(
  'asar:has-precache-manifest',
  asarPrecacheOk,
  asarPrecacheRel === null ? 'asar 里没有 precache.json' : `${asarPrecacheRel} 条数=${asarPrecache === null ? '(解析失败)' : asarPrecache.length}`,
)
// 变异：打包前用了过期的 apps/web/dist（比如只重跑 dist:desktop 不重跑 build）→ 条数对不上，这条红。
const asarPrecacheCount = asarPrecache === null ? null : asarPrecache.length
ok(
  'asar:precache-count-matches-web-dist',
  asarPrecacheCount !== null && webPrecacheCount !== null && asarPrecacheCount === webPrecacheCount,
  `asar=${asarPrecacheCount}；apps/web/dist/precache.json=${webPrecacheCount}`,
)

// 变异：有人把 apps/server 的 .env / data/ 或 @tupor/server 拖进依赖 → 安装包带上服务端代码与用户数据，这条红。
const FORBIDDEN = [
  { id: '.env', test: (entry) => /(^|\/)\.env(\..+)?$/.test(entry) },
  { id: 'data/', test: (entry) => /^data\//.test(entry) },
  { id: 'node_modules/@tupor/server', test: (entry) => /^node_modules\/@tupor\/server(\/|$)/.test(entry) },
]
const forbiddenHits = asar === null ? ['(asar 不存在)'] : [...asar.entries.keys()].filter((entry) => FORBIDDEN.some((rule) => rule.test(entry))).slice(0, 5)
ok('asar:excludes-server-and-user-data', forbiddenHits.length === 0, `命中=${JSON.stringify(forbiddenHits)}`)

// ---------------------------------------------------------------------------
// 四、resources/web（2 条；paths.ts 的打包态唯一约定，读错这里窗口就是白屏）
// ---------------------------------------------------------------------------
const WEB_RES = 'out/win-unpacked/resources/web'
// 变异：extraResources 的 to 写成 web-dist → paths.ts 读 resources/web 落空，这条红。
ok(
  'resources:web-dist-present',
  existsRel(`${WEB_RES}/index.html`) && existsRel(`${WEB_RES}/precache.json`),
  `resources/web/index.html=${existsRel(`${WEB_RES}/index.html`)} precache.json=${existsRel(`${WEB_RES}/precache.json`)}`,
)
let resPrecacheCount = null
try {
  resPrecacheCount = readJson(`${WEB_RES}/precache.json`).length
} catch {
  resPrecacheCount = null
}
// 变异：extraResources 指向旧 dist → 装完的离线清单比本次构建旧，条数对不上，这条红。
ok(
  'resources:web-precache-matches-source',
  resPrecacheCount !== null && webPrecacheCount !== null && resPrecacheCount === webPrecacheCount,
  `resources/web=${resPrecacheCount}；apps/web/dist/precache.json=${webPrecacheCount}`,
)

// ---------------------------------------------------------------------------
// 五、文档同一串（1 条；docs 归 Lead 收口，本任务只读数）
// 变异：把 docs/DEPLOY.md 的 releases 地址改错 → 配置与文档分叉，这条红。
// 当前分支 DEPLOY.md 还没有「发布桌面版」一节（Task 18 的文档欠账）→ 记 WARN，绝不改 docs。
// ---------------------------------------------------------------------------
const deployText = readText(CONFIG_URL_REL)
const deployReleaseUrls = [...deployText.matchAll(/https?:\/\/[^\s`)"'<>]+\/releases\//g)].map((m) => m[0])
if (deployReleaseUrls.length === 0) {
  add(
    'docs:deploy-release-url-matches-config',
    'warn',
    `docs/DEPLOY.md 还没有 releases 地址（Task 18 应在「发布桌面版」一节写入 ${EXPECTED_RELEASE_URL}）；本任务不改 docs`,
  )
} else {
  const mismatched = deployReleaseUrls.filter((url) => url !== EXPECTED_RELEASE_URL)
  ok(
    'docs:deploy-release-url-matches-config',
    mismatched.length === 0,
    `DEPLOY 里的 releases 地址=${JSON.stringify(deployReleaseUrls)}；配置=${EXPECTED_RELEASE_URL}`,
  )
}

// ---------------------------------------------------------------------------
// 输出与退出码
// ---------------------------------------------------------------------------
const failed = checks.filter((check) => check.status === 'fail')
const warned = checks.filter((check) => check.status === 'warn')
for (const check of checks) {
  console.log(`${check.status === 'pass' ? 'PASS' : check.status === 'fail' ? 'FAIL' : 'WARN'}  ${check.id}  ${check.detail}`)
}
console.log(
  `${checks.length - failed.length - warned.length}/${checks.length} 条通过` +
    `${warned.length ? `，${warned.length} 条 WARN（欠账）` : ''}` +
    `${failed.length ? `，失败：${failed.map((check) => check.id).join(', ')}` : ''}`,
)
if (failed.length > 0) {
  if (!fs.existsSync(OUT)) {
    console.error('out/ 不存在：先跑 npm run build:desktop && npm run build && npm run dist:desktop。')
  }
  process.exit(1)
}
process.exit(0)
