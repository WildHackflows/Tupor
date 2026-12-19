#!/usr/bin/env node
// Task 33：在没有 docker 引擎的机器上， Dockerfile / compose / .dockerignore 这四份产物里
// 唯一**能被执行**的护栏。存在的理由（R43-4②）：镜像构建、容器启动、health 转绿、SPA 托管、数据卷可写
// 这五格在本机完全无法验，而"读过一遍觉得对"不是证据。这里把每一格能静态钉住的部分钉成断言，
// 并由 apps/server/test/docker-deploy.test.ts 以「用例 id 集合 + 全部 ok」的形式吃掉 ——
// 摘掉任意一条检查，那条用例就红，于是"护栏在空转"这件事本身是有牙的。
//
// 跑法：node tools/validate-docker-artifacts.mjs          人读输出，任一失败即非 0 退出
//       node tools/validate-docker-artifacts.mjs --json   机器读输出（用例用这一条）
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
const EXPECTED_CHECK_COUNT = 26

/** 取 Dockerfile 某个阶段（`FROM ... AS name` 到下一个 FROM）的行；阶段名拼错就直接抛，不许静默返回空数组。 */
const stageOf = (dockerfile, name) => {
  const lines = dockerfile.split('\n')
  const starts = lines.map((l, i) => [l, i]).filter(([l]) => /^FROM\s/.test(l))
  const idx = starts.findIndex(([, i]) => new RegExp(`^FROM\\s+\\S+\\s+AS\\s+${name}$`).test(lines[i]))
  if (idx === -1) throw new Error(`Dockerfile 里没有名为 ${name} 的构建阶段`)
  const from = starts[idx][1]
  const to = idx + 1 < starts.length ? starts[idx + 1][1] : lines.length
  return lines.slice(from, to)
}
/** 去掉行尾注释后的非注释行：指令只在行首有意义，注释里出现的 "npm ci" 不该被算成一条指令。 */
const instructions = (lines) => lines.filter((l) => !/^\s*#/.test(l) && l.trim() !== '')
/** 续行（`\\` 结尾的 HEALTHCHECK）先拼成一条逻辑行，否则 CMD 那一行会被当成独立指令漏掉。 */
const joinContinuations = (lines) => {
  const out = []
  let pending = ''
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    if (!line.endsWith('\\')) { out.push(pending + line); pending = ''; continue }
    pending += line.slice(0, -1) + ' '
  }
  if (pending !== '') out.push(pending)
  return out
}

/**
 * .dockerignore 的匹配语义（moby patternmatcher 的子集）：
 * `**` 跨目录、`*` 只在一层里匹配；以双星开头再跟名字的模式（形如 双星/名称）同时匹配根目录下那一个；
 * 匹配到目录就等于匹配其下所有文件；最后一条命中的规则说了算（以 `!` 开头的是放行）。
 * 只用到这个子集里的写法，所以不需要花括号展开。
 */
const escapeLiteral = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const toRegExp = (pattern) => {
  const segs = pattern.replace(/^\/+/, '').replace(/\/+$/, '').split('/')
  const parts = []
  segs.forEach((seg, i) => {
    // 双星这一段自己就把后面的分隔符吃掉了，所以不能再补一个 `/`：
    // 补了以后 `**/node_modules` 变成必须带前导斜杠，根目录下那份 node_modules 反而匹配不上（漏报=静默失效）。
    if (seg === '**') { parts.push('(?:[^/]*/)*'); return }
    parts.push(seg.split(/(\*|\?)/).filter((s) => s !== '').map((p) => (p === '*' ? '[^/]*' : p === '?' ? '[^/]' : escapeLiteral(p))).join(''))
    if (i < segs.length - 1) parts.push('/')
  })
  return new RegExp(`^${parts.join('')}(?:/.*)?$`)
}
export const isIgnored = (relPath, patterns) => {
  let ignored = false
  for (const raw of patterns) {
    const p = raw.trim()
    if (p === '' || p.startsWith('#')) continue
    const negated = p.startsWith('!')
    const body = negated ? p.slice(1) : p
    if (toRegExp(body).test(relPath)) ignored = !negated
  }
  return ignored
}
const dockerignorePatterns = (dockerfile) => dockerfile.split('\n').filter((l) => l.trim() !== '' && !/^\s*#/.test(l))

export function checkAll() {
  const checks = []
  const add = (id, ok, detail) => { checks.push({ id, ok, detail }) }
  const exists = (rel) => fs.existsSync(path.join(ROOT, ...rel.split('/')))
  const pkg = JSON.parse(read('package.json'))
  const lock = JSON.parse(read('package-lock.json'))
  const hasDockerfile = exists('deploy/Dockerfile') && exists('deploy/docker-compose.yml') && exists('deploy/.env.example') && exists('.dockerignore')
  add('artifacts:all-four-present', hasDockerfile, hasDockerfile ? 'deploy/Dockerfile、deploy/docker-compose.yml、deploy/.env.example、.dockerignore 四份都在' : '缺其中至少一份')
  if (!hasDockerfile) return checks

  const dockerfile = read('deploy/Dockerfile')
  const compose = read('deploy/docker-compose.yml')
  const dockerignore = read('.dockerignore')
  const runtime = joinContinuations(instructions(stageOf(dockerfile, 'runtime')))
  const buildStage = joinContinuations(instructions(stageOf(dockerfile, 'build')))
  const allInstructions = joinContinuations(instructions(dockerfile.split('\n')))

  // ---- R43-1：导出条件必须显式给，而且只给一处 ----
  const cmdLine = runtime.find((l) => /^CMD\s/.test(l)) ?? ''
  const inCmd = /--conditions=production/.test(cmdLine)
  const inNodeOptions = /ENV\s+NODE_OPTIONS=.*--conditions/.test(dockerfile)
  const conditionsOk = (inCmd || inNodeOptions) && !(inCmd && inNodeOptions) && /^CMD\s+\[\s*"node",\s*"--conditions=production",\s*".*dist\/index\.js"\s*\]$/.test(cmdLine)
  add('dockerfile:runtime-conditions-production', conditionsOk,
    `CMD=${cmdLine || '(无)'}；NODE_OPTIONS 里也带条件=${inNodeOptions} —— 两处只许写一处（R43-1）`)

  // ---- P0（Task 35 报告 §7-1 交下来，控制器复核后修）：构建期必须拿到前端那两处 SSO 配置 ----
  // `apps/web/src/env.ts:10-11` 读 VITE_SSO_BASE / VITE_SSO_CLIENT_ID，没给就退回 dev 缺省；
  // 不传也能构建成功、health 也绿，用户点登录却跳 localhost:4000 —— 所以 Dockerfile 要"缺了就构建失败"。
  {
    const argBase = buildStage.some((l) => /^ARG\s+VITE_SSO_BASE\s*$/.test(l))
    const argClient = buildStage.some((l) => /^ARG\s+VITE_SSO_CLIENT_ID\s*$/.test(l))
    const envPass = buildStage.some((l) => /^ENV\s+VITE_SSO_BASE=\$VITE_SSO_BASE\s+VITE_SSO_CLIENT_ID=\$VITE_SSO_CLIENT_ID(?:\s+VITE_VAPID_PUBLIC_KEY=\$VITE_VAPID_PUBLIC_KEY)?\s*$/.test(l))
    const at = buildStage.findIndex((l) => /^RUN\s+npm run build\b/.test(l))
    const guardBeforeBuild = at > 0 && buildStage.slice(0, at).some((l) => /-z\s+"?\$VITE_SSO_BASE"?/.test(l) && /-z\s+"?\$VITE_SSO_CLIENT_ID"?/.test(l))
    add('dockerfile:build-stage-requires-vite-sso-args', argBase && argClient && envPass && guardBeforeBuild,
      `ARG VITE_SSO_BASE=${String(argBase)}；ARG VITE_SSO_CLIENT_ID=${String(argClient)}；`
      + `ENV 透传两个=${String(envPass)}；`
      + `构建前有非空守卫=${String(guardBeforeBuild)}（缺任一条，镜像就会把登录烤成 dev 认证中心而无人报错）`)
  }
  // Dockerfile 那道闸门要求**每个**构建者都传这两个参数 —— 包括我们自己的冒烟工具。
  // 2026-10-04 第一次真跑引擎就红在这儿：`smoke-docker.mjs` 的 build 调用没带 ARG，
  // 而本机此前从无引擎，这条链路一次都没被走过（静态护栏当时全绿 —— 它只看四份部署产物的文本关系）。
  {
    const smokeTool = read('tools/smoke-docker.mjs')
    const passesBase = /--build-arg',\s*`VITE_SSO_BASE=/.test(smokeTool)
    const passesClient = /--build-arg',\s*`VITE_SSO_CLIENT_ID=/.test(smokeTool)
    add('smoke-docker:passes-required-vite-sso-args', passesBase && passesClient,
      `smoke-docker 的 build 调用带 VITE_SSO_BASE=${String(passesBase)}、VITE_SSO_CLIENT_ID=${String(passesClient)}`
      + '（不带就会被 Dockerfile 那道闸门挡死，而挡死的形状看起来像"镜像坏了"）')
  }

  // ---- R43-2①：runtime 的 workspace manifest 必须与锁文件里的 workspace 一字不差 ----
  // P2 追加（spec R-P2-1 / R-P2-2）：`apps/desktop` 是**故意不在这份镜像里**的第四个 workspace ——
  // 它是开发者机器上 `npm run dist:desktop` 的产物，服务端镜像既不需要 Electron（devDep，114MB），
  // 也不该带上 electron-updater。但"少 COPY 一份 manifest"在本仓的既定事实里是**静默少装**而不是报错，
  // 所以这条豁免必须由下面那条护栏一起断言：`.dockerignore` 真的挡了它，且 Dockerfile 里没有任何 COPY 它。
  const IMAGE_EXCLUDED_WORKSPACES = ['apps/desktop']
  const declared = (pkg.workspaces ?? []).length > 0 ? Object.keys(lock.packages).filter((k) => k !== '' && !k.includes('node_modules')) : []
  const missingCopies = declared.filter((k) => !IMAGE_EXCLUDED_WORKSPACES.includes(k) && !runtime.some((l) => /^COPY\s/.test(l) && l.includes(`${k}/package.json`)))
  add('dockerfile:runtime-copies-all-workspace-manifests', missingCopies.length === 0,
    `锁里的 workspace=${JSON.stringify(declared)}；镜像豁免=${JSON.stringify(IMAGE_EXCLUDED_WORKSPACES)}；`
      + `runtime 少 COPY=${JSON.stringify(missingCopies)}（少一份**非豁免**的 manifest 时 npm 不报错、只是静默少装 28 个包）`)

  // 上一条的豁免必须"看得见"：挡案在 .dockerignore 里，且 Dockerfile 一遍都不 COPY 它。
  const desktopIgnored = isIgnored('apps/desktop/package.json', dockerignorePatterns(dockerignore))
  const desktopCopied = allInstructions.filter((l) => /^COPY/.test(l) && /apps\/desktop/.test(l))
  add('dockerfile:desktop-excluded-from-image-context', desktopIgnored && desktopCopied.length === 0,
    `.dockerignore 挡住 apps/desktop=${String(desktopIgnored)}；Dockerfile 里 COPY apps/desktop 的行=${JSON.stringify(desktopCopied)}`
      + '（豁免不成立时桌面依赖会静默进镜像，而"服务端镜像不含 Electron"这句话就变成假话）')

  // ---- R43-2②：runtime 只跑一条 npm ci --omit=dev，且不许有 --if-present（那不是 npm ci 的选项）----
  const npmCiLines = runtime.filter((l) => /^RUN[\s\S]*npm ci/.test(l))
  const ciOk = npmCiLines.length === 1 && /^RUN\s+npm ci --omit=dev\s*$/.test(npmCiLines[0] ?? '')
  add('dockerfile:runtime-single-npm-ci', ciOk, `runtime 里的 npm ci 行=${JSON.stringify(npmCiLines)}（必须恰好一条、无 --if-present、无 --workspaces 二次安装）`)

  // ---- R43-8：healthcheck 只在 Dockerfile 里是权威 ----
  const healthLine = allInstructions.find((l) => /HEALTHCHECK/.test(l)) ?? ''
  const urlMatch = /curl\s+-fsS\s+http:\/\/([^:/]+):(\d+)(\/[^\s|]*)/.exec(healthLine)
  const appSrc = read('apps/server/src/app.ts')
  // 挂载点从 app.ts 的装配行里取（不是写死 '/api/health'）：将来改名时这条护栏跟着源码走，而不是跟着我的记忆走。
  const mounted = /app\.use\('(\/[^']+)',\s*createHealthRouter\(/.exec(appSrc)?.[1] ?? ''
  add('dockerfile:healthcheck-path-matches-app-mount', urlMatch?.[3] === mounted && mounted !== '',
    `HEALTHCHECK 打的路径=${urlMatch?.[3] ?? '(解析失败)'}，app.ts 里 health 路由挂载点=${mounted || '(解析失败)'}（拼错一个字母就是永久 unhealthy）`)
  const envPort = /ENV[^\n]*\bPORT=(\d+)/.exec(dockerfile)?.[1] ?? ''
  const exposePort = /EXPOSE\s+(\d+)/.exec(dockerfile)?.[1] ?? ''
  const portsAgree = urlMatch?.[2] === envPort && envPort === exposePort && exposePort !== ''
  add('dockerfile:healthcheck-port-matches-env-and-expose', portsAgree,
    `HEALTHCHECK 端口=${urlMatch?.[2] ?? '(无)'} / ENV PORT=${envPort || '(无)'} / EXPOSE=${exposePort || '(无)'}`)

  // ---- R43-5：不许把开发者机器的 registry 带进镜像 ----
  const npmrcCopied = allInstructions.filter((l) => /^COPY/.test(l) && /\.npmrc/.test(l))
  const npmrcIgnored = isIgnored('.npmrc', dockerignorePatterns(dockerignore))
  add('dockerfile:no-npmrc-and-context-excludes-it', npmrcCopied.length === 0 && npmrcIgnored,
    `Dockerfile 里 COPY .npmrc=${JSON.stringify(npmrcCopied)}；.dockerignore 是否忽略 .npmrc=${npmrcIgnored}`)

  // ---- R43-7：DATA_DIR 必须显式落在数据卷上；compose 的卷必须指到同一个路径 ----
  const dataDirEnv = /ENV[^\n]*\bDATA_DIR=(\/[^\s]+)/.exec(dockerfile)?.[1] ?? ''
  add('dockerfile:runtime-data-dir-explicit', dataDirEnv.startsWith('/app/'),
    `ENV DATA_DIR=${dataDirEnv || '(未显式设置)'} —— 缺省值从 dist/ 跑会落到 /app/apps/server/data，那不在数据卷上`)
  const volumeLine = compose.split('\n').find((l) => /^\s*-\s+\.\/data:(\/.+)$/.test(l.split('#')[0]))
  const containerPath = volumeLine ? /^[\s-]*\.\/data:(\/\S+)/.exec(volumeLine.split('#')[0])?.[1] ?? '' : ''
  add('compose:volume-target-matches-data-dir', containerPath !== '' && containerPath === dataDirEnv,
    `compose 挂到容器内 ${containerPath || '(没有 ./data 卷)'}，Dockerfile 的 DATA_DIR=${dataDirEnv || '(无)'}`)

  // ---- R43-6：宿主机侧必须收紧到 127.0.0.1 ----
  // 端口映射有两段和三种写法（`4310:4310`、`127.0.0.1:4310`、`127.0.0.1:4310:4310`）。
  // 只认三段那种的话，正文最容易犯的那个错（`4310:4310`）会连"这是一条端口映射"都识别不出来，
  // 失败详情写成 ports=[] —— 结果是对的（仍然红），但读的人看不出是谁坏了。护栏必须点名。
  const isPortMapping = (v) => /^[^\s:]+:\d+(?::\d+)?$/.test(v) && v.split(':').every((s) => /^\d+$/.test(s) || /^\d+\.\d+\.\d+\.\d+$/.test(s))
  const listItems = compose.split('\n').map((l) => (l.split('#')[0] ?? '').trimEnd()).map((l) => /^\s*-\s*['"]?([^'"\s]+)['"]?\s*$/.exec(l)?.[1] ?? '')
  const portMappings = listItems.filter(isPortMapping)
  const badMapping = portMappings.filter((p) => !/^127\.0\.0\.1:\d+:\d+$/.test(p))
  // 冒号三段：绑定的地址 : 宿主机端口 : 容器端口 —— 容器侧是最后一段，取 slice(1) 会把宿主机端口也卷进来。
  const containerSide = portMappings.map((p) => p.split(':').pop() ?? '')
  const loopbackOk = portMappings.length > 0 && badMapping.length === 0 && containerSide.every((c) => c === exposePort)
  add('compose:host-port-bound-to-loopback', loopbackOk,
    `ports=${JSON.stringify(portMappings)}；不带 127.0.0.1: 前缀=${JSON.stringify(badMapping)}；容器侧应等于 EXPOSE ${exposePort || '(无)'}`)
  const redeclared = compose.split('\n').filter((l) => /^\s*healthcheck\s*:/.test(l))
  add('compose:no-duplicate-healthcheck', redeclared.length === 0, `compose 里重复声明的 healthcheck=${JSON.stringify(redeclared)}（权威只许是 Dockerfile 那份）`)
  const imageLine = /^[\s]*image:\s*(\S+)/m.exec(compose)?.[1] ?? ''
  add('compose:image-tag-matches-root-version', imageLine === `tupor:${pkg.version}`, `compose image=${imageLine || '(无)'}，根 package.json version=${pkg.version}`)

  // ---- 版本一致性（ARCHITECTURE §11-4，2026-12-19）：五个 workspace 清单的 version 必须等于根 ----
  // 此前根与 desktop 在 0.1.1、web / server / android / core 停在 0.1.0，没有任何消费者读它们，
  // 所以没人发现 —— 这正是"下一个散文计数"。子包列表从根 `workspaces` glob 现取，不写死路径。
  const workspaceDirs = []
  for (const glob of (Array.isArray(pkg.workspaces) ? pkg.workspaces : [])) {
    const prefix = glob.replace(/\*$/, '')
    const base = path.join(ROOT, prefix)
    if (!glob.endsWith('*') || !fs.existsSync(base)) { workspaceDirs.push(glob.replace(/\/$/, '')); continue }
    for (const e of fs.readdirSync(base, { withFileTypes: true })) if (e.isDirectory()) workspaceDirs.push(path.join(prefix, e.name))
  }
  const versionMismatches = []
  for (const dir of workspaceDirs) {
    const p = path.join(ROOT, dir, 'package.json')
    if (!fs.existsSync(p)) continue
    const sub = JSON.parse(fs.readFileSync(p, 'utf8'))
    if (sub.version !== pkg.version) versionMismatches.push(`${dir}=${String(sub.version)}`)
  }
  add('package:workspace-versions-match-root', versionMismatches.length === 0,
    `根=${pkg.version}；不一致的子包=${JSON.stringify(versionMismatches)}（清单位于 ${workspaceDirs.join(', ')}）`)

  // ---- R43-3：.dockerignore 的三条硬要求 ----
  const patterns = dockerignorePatterns(dockerignore)
  const ignoredSamples = ['node_modules/express/index.js', 'apps/server/node_modules/better-sqlite3/build/Release/better_sqlite3.node', 'packages/core/node_modules/idb/build/index.js']
  const leaked = ignoredSamples.filter((p) => !isIgnored(p, patterns))
  // 阶段 2 的 COPY . . 会把上下文里的一切盖进 /app：node_modules 没被忽略时，阶段 1 的成果当场失效。
  const copiesEverything = buildStage.some((l) => /^COPY\s+\.\s+\.\s*$/.test(l))
  add('dockerignore:node_modules-never-reaches-copy-dot-dot', copiesEverything && leaked.length === 0,
    `build 阶段有 COPY . . =${copiesEverything}；仍会进上下文的 node_modules 路径=${JSON.stringify(leaked)}`)
  // 豁免列表与上面那条 manifest 护栏共用同一个来源：`IMAGE_EXCLUDED_WORKSPACES` 一变，
  // "必须不被忽略"与"必须不被 COPY"两边同时跟着变，不许一处认三处、另一处认四处。
  const mustNotIgnore = ['package.json', 'package-lock.json', ...declared.filter((k) => !IMAGE_EXCLUDED_WORKSPACES.includes(k)).map((k) => `${k}/package.json`), 'apps/server/src/index.ts', 'packages/core/src/index.ts', 'apps/web/src/main.ts', 'apps/web/index.html', 'deploy/Dockerfile', 'vitest.config.ts']
  const wronglyIgnored = mustNotIgnore.filter((p) => isIgnored(p, patterns))
  add('dockerignore:lockfile-and-manifests-and-sources-survive', wronglyIgnored.length === 0, `被错误忽略的路径=${JSON.stringify(wronglyIgnored)}`)
  add('dockerignore:env-example-survives-env-rules', isIgnored('deploy/.env', patterns) && !isIgnored('deploy/.env.example', patterns),
    `deploy/.env 忽略=${isIgnored('deploy/.env', patterns)}（应为 true），deploy/.env.example 忽略=${isIgnored('deploy/.env.example', patterns)}（应为 false）`)
  const userData = ['data/tupor.sqlite', 'apps/server/data/tupor.sqlite'].filter((p) => !isIgnored(p, patterns))
  add('dockerignore:user-data-excluded', userData.length === 0, `未忽略的用户数据路径=${JSON.stringify(userData)}`)

  // 不带 `**/` 的模式**只匹配上下文根那一级**。2026-10-04 真起引擎跑构建时红的就是这一格：
  // `*.tsbuildinfo` 挡不住 `packages/core/tsconfig.tsbuildinfo`，那份宿主陈旧的增量状态进了镜像之后
  // `tsc -b` 认为输出已最新、根本不产出 `packages/core/dist`，容器里的 `vite build` 当场报
  // `Rollup failed to resolve import "@tupor/core/sync/engine"` —— 本机全绿、镜像红。
  // 所以这里断的是**嵌套位置**的产物必须被忽略，而不只是根级那一份。
  const buildState = [
    'packages/core/tsconfig.tsbuildinfo', 'apps/server/tsconfig.tsbuildinfo',
    'apps/web/tsconfig.tsbuildinfo', 'apps/web/tsconfig.sw.tsbuildinfo',
    'packages/core/dist/index.js', 'apps/server/dist/index.js', 'apps/web/dist/index.html',
    'packages/core/src/sync/engine.mutbak',
  ]
  const stateLeaked = buildState.filter((p) => !isIgnored(p, patterns))
  add('dockerignore:nested-build-state-excluded', stateLeaked.length === 0,
    stateLeaked.length === 0 ? '嵌套的 .tsbuildinfo / dist / .mutbak 全部被忽略（只有根级模式的写法在这里会被抓出）' : `仍会进上下文的构建状态=${JSON.stringify(stateLeaked)}`)

  // ---- R43-6：容器里必须监听全部接口，别给 listen 加 host ----
  const listenLine = /app\.listen\([^)]*\)/.exec(read('apps/server/src/index.ts'))?.[0] ?? ''
  add('server:listen-has-no-host', listenLine === 'app.listen(config.port)', `apps/server/src/index.ts 里是 ${listenLine || '(找不到 listen 调用)'}（加了 host 就把容器打成只监听 loopback 的死容器）`)

  // ---- R43-7：.env.example 必须覆盖 config.ts 实际读的每一个环境变量 ----
  const configSrc = read('apps/server/src/config.ts')
  const readNames = new Set([...configSrc.matchAll(/\(\s*raw,\s*'([A-Z0-9_]+)'/g)].map((m) => m[1]))
  for (const m of configSrc.matchAll(/raw\.([A-Z0-9_]+)/g)) readNames.add(m[1])
  const envExample = read('deploy/.env.example')
  const declaredIn = new Set([...envExample.matchAll(/^([A-Z0-9_]+)=/gm)].map((m) => m[1]))
  const uncovered = [...readNames].filter((n) => !declaredIn.has(n)).sort()
  add('env-example:covers-every-config-env-name', uncovered.length === 0,
    `config.ts 读了 ${readNames.size} 个环境变量；.env.example 缺=${JSON.stringify(uncovered)}`)

  // ---- R43-9：package.json 只加 docker:build 这一条，且上下文必须是仓库根 ----
  const dockerBuild = pkg.scripts?.['docker:build'] ?? ''
  add('package:docker-build-script', dockerBuild === `docker build -f deploy/Dockerfile -t tupor:${pkg.version} .`,
    `scripts.docker:build=${dockerBuild || '(缺失)'}`)

  // ---- 基础镜像漂移 ----
  const froms = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1])
  const badBase = froms.filter((f) => f !== 'node:22-slim')
  add('dockerfile:every-stage-on-node-22-slim', froms.length === 3 && badBase.length === 0, `FROM=${JSON.stringify(froms)}（偏离 node:22-slim 的=${JSON.stringify(badBase)}）`)

  // 自身条数自检：上面每一条 `add` 的数量都必须等于 `EXPECTED_CHECK_COUNT`（含本条）。
  const selfCount = checks.length + 1
  add('self:check-count', selfCount === EXPECTED_CHECK_COUNT,
    `本工具应发 ${String(EXPECTED_CHECK_COUNT)} 条检查，实际发出 ${String(selfCount)} 条 —— 增删检查时同步改 ` +
    '`EXPECTED_CHECK_COUNT`（这条自检是"工具自己报了几条"这个数字的唯一机器判据）')

  return checks
}

const json = process.argv.includes('--json')
const checks = checkAll()
const failed = checks.filter((c) => !c.ok)
if (json) {
  console.log(JSON.stringify(checks, null, 2))
} else {
  for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.id}  ${c.detail}`)
  console.log(`${checks.length - failed.length}/${checks.length} 条静态护栏通过${failed.length ? `，失败：${failed.map((c) => c.id).join(', ')}` : ''}`)
}
process.exit(failed.length === 0 ? 0 : 1)
