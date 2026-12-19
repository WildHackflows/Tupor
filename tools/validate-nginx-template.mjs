#!/usr/bin/env node
// Task 35：`deploy/nginx-tupor.conf` 在**没有 nginx 的机器上**唯一能被执行的护栏（R46-8）。
//
// 为什么需要它：这台开发机没有 nginx 也没有 docker 引擎，`nginx -t` 与 `docker build` 两条都跑不了
// （控制器已确认）。于是那份站点配置的正确性只剩两种来源 —— 人读一遍（不是证据），
// 或者把「结构上能被机器判定的部分」钉成断言。这一工具做的是后者，且**只碰模板文本与它引用的源码数字**，
// 不解释 nginx 的运行语义：括号配对、指令收尾、server 块数量、listen/server_name 出现次数、
// 请求体限制与 `apps/server/src/routes/sync.ts` 那个字节数是否同值、proxy_pass 端口与
// `apps/server/src/config.ts` 的 DEFAULT_PORT 是否同值、X-Forwarded-For 用的是不是追加形态、
// 以及 R46-1 那个已知错（`client_max_body_size 4m`）有没有回来。
//
// 跑法：node tools/validate-nginx-template.mjs          人读输出，任一失败即非 0 退出
//       node tools/validate-nginx-template.mjs --json   机器读输出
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
const EXPECTED_CHECK_COUNT = 32

const CONF = 'deploy/nginx-tupor.conf'
const SYNC = 'apps/server/src/routes/sync.ts'
const CONFIG = 'apps/server/src/config.ts'
const APP = 'apps/server/src/app.ts'
const DEPLOY_MD = 'docs/DEPLOY.md'

/**
 * 逐行切成「指令部分 + 注释部分」。nginx 的 `#` 注释到行尾，但引号里的 `#` 不算注释
 * （本模板没有带 `#` 的引号串，这里仍按引号状态判断，免得将来加了一条 `set $x "#1"` 就整体误判）。
 * 分成两半是有用的：结构校验只看指令，而「文档有没有把某个前提写在某一块里」这类检查
 * 读的恰恰是注释 —— 只留一份就两头都得将就。
 */
const scanLines = (text) => {
  const out = []
  for (const raw of text.split('\n')) {
    let hash = -1
    let inQuote = null
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]
      if (inQuote) { if (ch === inQuote) inQuote = null; continue }
      if (ch === '"' || ch === "'") { inQuote = ch; continue }
      if (ch === '#') { hash = i; break }
    }
    const code = (hash === -1 ? raw : raw.slice(0, hash)).trim()
    const comment = hash === -1 ? '' : raw.slice(hash).trim()
    out.push({ code, comment })
  }
  return out
}
/** 去掉注释后的「有效行」（结构校验用的那一份）。 */
const activeLines = (text) => scanLines(text).map((l) => l.code).filter((l) => l !== '')

/**
 * 按花括号深度把顶层 `server` 块切开，**每块同时返回指令行与注释行**（注释按原样带回来，
 * 因为下面 `nginx:trust-proxy-premise-documented` 要读的就是注释）。
 * 深度只按指令部分算：模板的注释里有 `{error:{code:'BATCH_TOO_LARGE'}}` 这种带括号的句子，
 * 拿原文算深度会得到一条假的轨迹。
 */
const serverRegions = (text) => {
  const regions = []
  let depth = 0
  let cur = null
  for (const { code, comment } of scanLines(text)) {
    if (code === '' && comment === '') continue
    const opens = code.match(/\{/g)?.length ?? 0
    const closes = code.match(/\}/g)?.length ?? 0
    const isStart = depth === 0 && /^server\b/.test(code)
    if (isStart) { cur = { code: [], comment: [] }; depth += opens - closes; continue }
    if (cur !== null) {
      if (code !== '' && !/^\}+$/.test(code)) cur.code.push(code)
      if (comment !== '') cur.comment.push(comment)
    }
    depth += opens - closes
    if (cur !== null && depth === 0) { regions.push(cur); cur = null }
  }
  return regions
}

/** 括号深度轨迹 + 把每个顶层 `server` 块的正文切出来。深度为负=多余闭合，结束时非 0=没关完。 */
const blocksOf = (lines, name) => {
  const found = []
  const starter = new RegExp(`^${name}\\b`)
  let depth = 0
  let body = null
  for (const line of lines) {
    const isStart = depth === 0 && starter.test(line)
    const opens = line.match(/\{/g)?.length ?? 0
    const closes = line.match(/\}/g)?.length ?? 0
    if (isStart) body = []
    else if (body !== null) body.push(line)
    depth += opens - closes
    if (depth < 0) return { found, error: `多余的 } 出现在这一行：${line}` }
    if (body !== null && depth === 0) { found.push(body.filter((l) => l !== '}')); body = null }
  }
  if (depth !== 0) return { found, error: `括号不配对：文件结束时深度 ${String(depth)}` }
  if (body !== null) return { found, error: '有一个 server 块没有闭合' }
  return { found, error: null }
}

/** `client_max_body_size` 之类的体积写法 → 字节。nginx：k/K=1024，m/M=1024²，g/G=1024³。 */
const nginxBytes = (spec) => {
  const m = /^(\d+)([kmgt]?)$/i.exec(String(spec).trim())
  if (!m) return null
  const n = Number(m[1])
  const unit = (m[2] ?? '').toLowerCase()
  const mult = unit === '' ? 1 : unit === 'k' ? 1024 : unit === 'm' ? 1024 ** 2 : unit === 'g' ? 1024 ** 3 : 1024 ** 4
  return n * mult
}

/** 应用侧那个数字：从 sync.ts 里读 `PUSH_BODY_LIMIT = '8mb'`，不写死（改那边这条跟着走）。 */
const pushBodyLimit = () => {
  const src = read(SYNC)
  const m = /PUSH_BODY_LIMIT\s*=\s*'(\d+(?:kb|mb|gb|b))'/i.exec(src)
  if (!m) return { raw: null, bytes: null }
  const n = Number(/\d+/.exec(m[1])?.[0] ?? '')
  const unit = m[1].replace(/^\d+/, '').toLowerCase()
  const mult = unit === 'b' ? 1 : unit === 'kb' ? 1024 : unit === 'mb' ? 1024 ** 2 : 1024 ** 3
  return { raw: m[1], bytes: n * mult }
}

export function checkAll() {
  const checks = []
  const add = (id, ok, detail) => { checks.push({ id, ok, detail }) }

  if (!fs.existsSync(path.join(ROOT, ...CONF.split('/')))) {
    add('nginx:file-present', false, `${CONF} 不存在`)
    return checks
  }
  const conf = read(CONF)
  add('nginx:file-present', true, CONF)

  const act = activeLines(conf)

  // ---- 结构：括号与收尾分号 ----
  const top = blocksOf(act, 'server')
  add('nginx:braces-balanced', top.error === null, top.error ?? '花括号逐层配对，深度轨迹没有负数')
  const unterminated = act.filter((l) => !/[;{}]$/.test(l))
  add('nginx:directives-terminated', unterminated.length === 0,
    unterminated.length === 0 ? '每一条有效指令都以 ; 或 { 或 } 收尾' : `这些行没收尾分号：${JSON.stringify(unterminated.slice(0, 3))}`)

  const servers = top.found
  add('nginx:exactly-two-server-blocks', servers.length === 2, `顶层 server 块=${String(servers.length)}（本模板应为「80 只做跳转 + 443 真正服务」两块）`)

  const httpBlock = servers.find((b) => b.some((l) => /^listen\s+80\b/.test(l))) ?? null
  const httpsBlock = servers.find((b) => b.some((l) => /^listen\s+443\b/.test(l))) ?? null
  add('nginx:has-http-and-https-blocks', httpBlock !== null && httpsBlock !== null,
    `listen 80 块=${httpBlock ? '有' : '无'}，listen 443 块=${httpsBlock ? '有' : '无'}`)

  for (const [label, block] of [['80', httpBlock], ['443', httpsBlock]]) {
    if (block === null) continue
    const listens = block.filter((l) => /^listen\b/.test(l))
    const names = block.filter((l) => /^server_name\b/.test(l))
    add(`nginx:server-${label}-one-listen-one-server-name`, listens.length === 1 && names.length === 1,
      `listen 行数=${String(listens.length)}（${JSON.stringify(listens)}），server_name 行数=${String(names.length)}（${JSON.stringify(names)}）`)
  }

  // ---- 443 的 http2 写法：新老两代 nginx 的写法不许混着用，也不许只留一种却不说明 ----
  const listen443 = (httpsBlock ?? []).find((l) => /^listen\s+443\b/.test(l)) ?? ''
  const deprecatedForm = /\bhttp2\b/.test(listen443)
  const modernDirective = act.some((l) => /^http2\s+on;/.test(l))
  const documentsModern = /^\s*#.*http2 on;/m.test(conf)
  const documentsVersionTurn = /1\.25\.1/.test(conf)
  add('nginx:http2-form-coherent',
    (deprecatedForm && !modernDirective && documentsModern && documentsVersionTurn) || (!deprecatedForm && modernDirective),
    `listen 行=${JSON.stringify(listen443)}；老写法=${String(deprecatedForm)}，独立指令 http2 on=${String(modernDirective)}，注释里给了新写法=${String(documentsModern)}，点明 1.25.1 这个分界=${String(documentsVersionTurn)}（1.25.1 起 listen 上的 http2 参数废弃但仍生效，而 http2 指令在老版本上是 unknown directive）`)

  // ---- 请求体上限：R46-1 的那一处跨层不一致 ----
  const limitLines = act.filter((l) => /^client_max_body_size\b/.test(l))
  add('nginx:body-limit-single', limitLines.length === 1, `client_max_body_size 的有效行数=${String(limitLines.length)}（${JSON.stringify(limitLines)}）；两处数字迟早漂移，只许写一处`)
  const limitSpec = /client_max_body_size\s+(\S+);/.exec(limitLines[0] ?? '')?.[1] ?? null
  const limitBytes = limitSpec === null ? null : nginxBytes(limitSpec)
  const push = pushBodyLimit()
  add('nginx:body-limit-parses', limitBytes !== null, `值="${String(limitSpec)}" → ${String(limitBytes)} 字节`)
  add('nginx:no-known-bad-4m-body-limit', limitSpec !== null && !/^4m$/i.test(limitSpec),
    `模板取的是 ${String(limitSpec)}；R46-1 里那个 4m 是已知错 —— 它把满额批次截在代理层，应用那句 413 JSON 再也轮不到执行`)
  add('nginx:body-limit-ge-push-body-limit',
    limitBytes !== null && push.bytes !== null && limitBytes >= push.bytes,
    `nginx=${String(limitSpec)}(${String(limitBytes)} 字节) vs ${SYNC} 的 PUSH_BODY_LIMIT=${String(push.raw)}(${String(push.bytes)} 字节) —— 代理这一档必须 ≥ 应用那一档，否则 413 由 nginx 用 HTML 先答掉`)
  add('nginx:body-limit-in-server-context', limitLines.length === 1 && (httpsBlock ?? []).some((l) => /^client_max_body_size\b/.test(l)),
    '这条落在 443 那个 server 块里（server 上下文对块内所有 location 生效；写在 location 里就只覆盖那一条路径，别处照样是默认 1m）')

  // ---- proxy_pass：端口与 host 与 config.ts 同源，且不带 URI ----
  const proxyLines = act.filter((l) => /^proxy_pass\b/.test(l))
  const defaultPort = /DEFAULT_PORT\s*=\s*(\d+)/.exec(read(CONFIG))?.[1] ?? null
  const proxyTarget = /^proxy_pass\s+http:\/\/([^:/]+):(\d+);?$/.exec(proxyLines[0] ?? '')
  add('nginx:single-proxy-pass', proxyLines.length === 1, `proxy_pass 有效行数=${String(proxyLines.length)}（${JSON.stringify(proxyLines)}）`)
  add('nginx:proxy-pass-host-is-loopback', proxyTarget?.[1] === '127.0.0.1',
    `proxy_pass 的目标 host=${String(proxyTarget?.[1] ?? '(解析失败)')} —— 必须是回环地址：容器那侧 docker-compose 只把端口绑在 127.0.0.1，写宿主机外网 IP 等于绕开那层收紧`)
  add('nginx:proxy-pass-port-matches-config-default', proxyTarget !== null && defaultPort !== null && proxyTarget[2] === defaultPort,
    `模板端口=${String(proxyTarget?.[2] ?? '(解析失败)')}，${CONFIG} 的 DEFAULT_PORT=${String(defaultPort ?? '(解析失败)')}`)
  add('nginx:proxy-pass-has-no-uri', proxyLines.every((l) => /^proxy_pass\s+http:\/\/[^/]+:\d+;$/.test(l)),
    'proxy_pass 不带 URI 段（结尾没有 /）：带了就会把 location 的前缀剥掉再转发，改 location 时静默改路径')

  // ---- 三个必须存在的转发头 + XFF 用追加形态 ----
  const loc = (httpsBlock ?? []).filter((l) => /^proxy_set_header\b/.test(l))
  const has = (name) => loc.some((l) => new RegExp(`^proxy_set_header\\s+${name}\\b`).test(l))
  add('nginx:proxy-header-host', has('Host') && /Host\s+\$host;/.test(loc.join(' ')), `Host 头=${JSON.stringify(loc.find((l) => /^proxy_set_header\s+Host\b/.test(l)) ?? '(无)')}（实测：服务端并不读 Host/Origin，两枚 cookie 也不带 Domain —— 这一行是标准接线，留着是为了以后按 host 判定 origin 时不必回来改 nginx）`)
  const xffLine = loc.find((l) => /^proxy_set_header\s+X-Forwarded-For\b/.test(l)) ?? ''
  add('nginx:proxy-header-xff-append', /\$proxy_add_x_forwarded_for;?$/.test(xffLine),
    `X-Forwarded-For 那一行=${JSON.stringify(xffLine)}；追加形态与 app.set('trust proxy', 1) 才配得上（实测：追加时 req.ip 取的是 nginx 补的那一格=真实对端，客户端自报值进不去）`)
  add('nginx:proxy-header-xfp', has('X-Forwarded-Proto'), `X-Forwarded-Proto=${JSON.stringify(loc.find((l) => /^proxy_set_header\s+X-Forwarded-Proto\b/.test(l)) ?? '(无)')}`)

  // ---- 【恰好一跳】这句前提必须写在 443 那块里（R46-2），不能只在文件别处露一面 ----
  const regions = serverRegions(conf)
  const httpsRegion = regions.find((r) => r.code.some((l) => /^listen\s+443\b/.test(l))) ?? null
  const premiseText = httpsRegion === null ? '' : httpsRegion.comment.join('\n')
  const missing = ['trust proxy', '一跳', 'CDN', 'app.ts:30'].filter((k) => !premiseText.includes(k))
  // 这个数字从"写死在 app.ts"变成"来自 config"（TRUST_PROXY_HOPS）之后，这一格要钉的换成三件事：
  // ① app.ts 真的读 `config.trustProxyHops`（不再有裸字面量 —— 否则等于把出口又焊回去）；
  // ② config.ts 里那个**缺省值仍然是 1**（缺省一变，所有照 §4 那份拓扑装的人都会静默多信一跳）；
  // ③ 0 必须显式落成 `false`（`0` 是 falsy，交给 express 走哪条分支不该靠读者直觉）。
  const appTrustProxy = /app\.set\('trust proxy',\s*(\d+)/.exec(read(APP))?.[1] ?? null
  const appReadsConfig = /app\.set\('trust proxy',\s*(?:deps\.)?config\.trustProxyHops\s*===\s*0\s*\?\s*false\s*:\s*(?:deps\.)?config\.trustProxyHops\)/.test(read(APP))
  const defaultHops = /hopsOf\(raw,\s*'TRUST_PROXY_HOPS',\s*(\d+)/.exec(read('apps/server/src/config.ts'))?.[1] ?? null
  add('nginx:trust-proxy-premise-documented',
    httpsRegion !== null && missing.length === 0 && appTrustProxy === null && appReadsConfig && defaultHops === '1',
    `443 那块注释里缺的前提=${JSON.stringify(missing)}（要的是「trust proxy」+「一跳」+「CDN」+ 指回 app.ts:30 那一行）；` +
      `app.ts 里还有裸数字=${String(appTrustProxy ?? '没有')}；app.ts 读的是 config.trustProxyHops=${String(appReadsConfig)}；` +
      `config.ts 的缺省跳数=${String(defaultHops ?? '(读不到)')} —— 这个 1 只在「nginx 是唯一一跳」时成立，` +
      '前面再加一层 CDN 就要把 TRUST_PROXY_HOPS 改成真实跳数，并与认证限流一起重测')
  const deployText = fs.existsSync(path.join(ROOT, ...DEPLOY_MD.split('/'))) ? read(DEPLOY_MD) : ''
  const deployMissing = ['恰好一跳', 'trust proxy', 'CDN'].filter((k) => !deployText.includes(k))
  add('nginx:deploy-md-carries-trust-proxy-premise', deployMissing.length === 0,
    `${DEPLOY_MD} 里缺=${JSON.stringify(deployMissing)}（这三样要成一段话写在手册里：模板注释不许是唯一的出处，手册也不许只是抄一句口号）`)

  // ---- 不该出现的三样东西 ----
  add('nginx:no-spa-try-files', act.every((l) => !/\btry_files\b/.test(l)),
    '模板里没有 try_files：SPA 外壳与前端回退由应用自己管（app.ts:74 的 express.static + app.ts:75 那条 ^\\/(?!api) 正则路由），nginx 再兜一层会把「前端尚未构建」那句 404 变成查不到来源的白屏')
  add('nginx:no-duplicate-security-headers', act.every((l) => !/^add_header\s+(Content-Security-Policy|Strict-Transport-Security|X-Frame-Options|Referrer-Policy|X-Content-Type-Options)\b/i.test(l)),
    '不在 nginx 里重复 add_header 那五样：应用已发（middleware/security.ts:36-40），两份 CSP 同时下发时浏览器逐条取交集，而 HSTS 一旦带上就是一年')
  add('nginx:http-block-only-redirects', (httpBlock ?? []).every((l) => !/^proxy_pass\b/.test(l)) && (httpBlock ?? []).some((l) => /^return 301\b/.test(l)),
    '80 那块只跳转不反代：同一份内容两个源会让 cookie 的 SameSite/Secure 表现随「用户从哪边进来」漂移')

  // ---- 证书与 ACME ----
  const cert = act.find((l) => /^ssl_certificate\b/.test(l)) ?? ''
  const key = act.find((l) => /^ssl_certificate_key\b/.test(l)) ?? ''
  const domain = /server_name\s+([^;]+);/.exec(httpsBlock?.join(' ') ?? '')?.[1] ?? null
  add('nginx:ssl-cert-pair-under-letsencrypt', /ssl_certificate\s+\/etc\/letsencrypt\/live\/[^/]+\/fullchain\.pem;/.test(cert) && /ssl_certificate_key\s+\/etc\/letsencrypt\/live\/[^/]+\/privkey\.pem;/.test(key),
    `cert=${JSON.stringify(cert)} key=${JSON.stringify(key)}（缺证书时 nginx -t 报 cannot load certificate，reload 整个不生效）`)
  add('nginx:cert-domain-matches-server-name', domain !== null && cert.includes(`/${domain}/`),
    `server_name=${String(domain)}，证书路径里的目录=${JSON.stringify(/live\/([^/]+)\//.exec(cert)?.[1] ?? '(无)')} —— 不一致就是 certbot -d 与 server_name 各说各话`)
  const acmeIdx = (httpBlock ?? []).findIndex((l) => /location \/\.well-known\/acme-challenge\/ \{/.test(l))
  const redirectIdx = (httpBlock ?? []).findIndex((l) => /return 301 https:\/\//.test(l))
  add('nginx:acme-location-before-redirect', acmeIdx !== -1 && redirectIdx !== -1 && acmeIdx < redirectIdx,
    `ACME 那条 location 序号=${String(acmeIdx)}，通配 301 序号=${String(redirectIdx)}（顺序反了 http-01 挑战拿不到文件，两个月后续期静默失败）`)
  add('nginx:http-redirect-preserves-uri', /return 301 https:\/\/\$host\$request_uri;/.test((httpBlock ?? []).join(' ')),
    '跳转保留完整请求 URI：只写 $host 会把 /today 这类深链抹平成首页')

  // ---- DEPLOY 是否把「改那边要回来改这里」这句钉住了（R46-1 要求）----
  const deployMentions = fs.existsSync(path.join(ROOT, ...DEPLOY_MD.split('/'))) ? read(DEPLOY_MD) : ''
  add('nginx:deploy-md-states-the-ge-rule', /PUSH_BODY_LIMIT/.test(deployMentions) && /(≥|大于等于|不小于)/.test(deployMentions),
    `${DEPLOY_MD} 里写了「必须 ≥ 服务端 PUSH_BODY_LIMIT」=${String(/PUSH_BODY_LIMIT/.test(deployMentions))}（两处数字没有单一来源，只能靠文档钉住）`)
  add('nginx:deploy-md-references-template', deployMentions.includes(CONF), `${DEPLOY_MD} 点名了 ${CONF}=${String(deployMentions.includes(CONF))}`)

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
  console.log(`${String(checks.length - failed.length)}/${String(checks.length)} 条结构校验通过${failed.length ? `，失败：${failed.map((c) => c.id).join(', ')}` : ''}`)
}
process.exit(failed.length === 0 ? 0 : 1)
