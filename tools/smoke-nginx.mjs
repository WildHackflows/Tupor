#!/usr/bin/env node
// 真 nginx 下的模板与反代链路冒烟（README §9.1-12 / DEPLOY §11-⑧ 那一格的可复跑版本）。
//
// 为什么需要它：`deploy/nginx-tupor.conf` 此前只有 `validate-nginx-template.mjs` 那 31 条**结构**校验，
// 模板头部明写着「没有在真 nginx 上验证过」。2026-10-05 有了引擎，手跑一遍确实过了，但一次性手跑
// 不算验收 —— 下一次改这份模板的人拿不到任何信号。这里把那一次手跑里的每一步变成断言。
//
// 拓扑与线上同形：应用容器不发布任何宿主端口，nginx 用 `--network container:<app>` 进同一个网络命名空间，
// 于是模板里那句 `proxy_pass http://127.0.0.1:4310`（不带 URI）测的是它真实会走的那条路 ——
// 换成 bridge 网络就得改这行配置，测的就不再是这份模板。
//
// 三条不是排版的细节：
// ① 配置用 `docker cp` 放进去，不用 `-v 单文件` 挂载。本轮手跑时 `-v "$PWD/deploy/xxx.conf:..."`
//   在这个 Windows/WSL 组合下**静默变成了一个空目录**，`nginx -t` 于是测的是一份没有我们 server 块的
//   配置，照样"通过" —— 假绿长在工具里，比不跑更糟。所以第 1 条断言就是去 `nginx -T` 里数我们的
//   `server_name` 次数，先证明"这份配置真的被加载了"，再谈它合不合法。
// ② 证书得真存在：`nginx -t` 会去 `fopen` 那两行路径（缺证书时报 `cannot load certificate ... No such file`，
//   这一条也是实测到的），所以先自签一枚放到 certbot 那个路径下 —— 签这一下**优先在宿主上做**：nginx:alpine
//   里没有 openssl CLI（实测 `command -v openssl` 是空的），在容器里签就得 `apk add`，而那一跳要容器出网；
//   代理没开时容器里连 mirrors.aliyun.com 都拿 000，红的就不是这份模板了。这不代表 certbot 本身验过（见下）。
// ③ 没有引擎 / 没有镜像一律大声非 0，绝不 skip 成绿（与 `smoke-docker` 共用 `docker-probe.mjs`）。
//
// 仍然没验的（工具不许把自己没做的事说成做了）：真域名上的 `certbot --nginx` 改写与续期、
// `systemctl reload nginx`、服务器上宿主目录的属主与权限、`listen [::]:80` 那行的 IPv6 现场。
//
// 跑法：npm run smoke:nginx   （前置：`node tools/smoke-docker.mjs` 或带两个 --build-arg 的 docker build 先构出 tupor:0.1.1）
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { docker, requireDaemon } from './docker-probe.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const IMAGE = 'tupor:0.1.1'
const NGINX_IMAGE = 'nginx:alpine'
const STAMP = String(Date.now())
const APP = `tupor-nginx-app-${STAMP}`
const NGX = `tupor-nginx-${STAMP}`
const CONF = path.join(ROOT, 'deploy', 'nginx-tupor.conf')
const SERVER_NAME = 'tupor.wildcreator.top'

const results = []
const record = (id, ok, detail) => {
  results.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${detail}`)
  return ok
}
/** 容器里跑一条 sh，拿它的 stdout（`docker exec` 的失败要成为断言，不是异常堆栈）。 */
const inBox = (cmd) => {
  const r = spawnSync('docker', ['exec', NGX, 'sh', '-c', cmd], { encoding: 'utf-8', maxBuffer: 32 * 1024 * 1024 })
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

requireDaemon('smoke-nginx')

if (!existsSync(CONF)) {
  console.error(`找不到 ${CONF} —— 必须在仓库根（或它的工作树）里跑这条工具。`)
  process.exit(1)
}

const main = async () => {
  const images = docker(['images', '--format', '{{.Repository}}:{{.Tag}}', IMAGE])
  if (!String(images).includes(IMAGE)) {
    console.error(`本地没有镜像 ${IMAGE}，一步都没跑。`)
    console.error('  先构出来（两个 --build-arg 是必需的，少一个 Dockerfile 会按设计 exit 1）：')
    console.error('  docker build -f deploy/Dockerfile --build-arg VITE_SSO_BASE=https://<认证中心> --build-arg VITE_SSO_CLIENT_ID=<client_id> -t tupor:0.1.1 .')
    console.error('  或者直接 `node tools/smoke-docker.mjs`，它会把镜像构出来。')
    process.exit(1)
  }

  docker(['run', '-d', '--name', APP,
    '-e', 'NODE_ENV=production', '-e', 'SSO_BASE_URL=http://127.0.0.1:4000',
    '-e', 'SSO_CLIENT_ID=smoke', '-e', 'SSO_CLIENT_SECRET=' + 'x'.repeat(32), '-e', 'JWT_SECRET=' + 'y'.repeat(32),
    IMAGE])
  docker(['run', '-d', '--name', NGX, '--network', `container:${APP}`, NGINX_IMAGE, 'sleep', '900'])
  docker(['cp', CONF, `${NGX}:/etc/nginx/conf.d/tupor.conf`])

  // 等应用转 healthy：nginx 反代的是一个还没 listening 的后端时，第 2、3 条会红成 502，那是时序不是配置坏。
  let healthy = false
  for (let hop = 0; hop < 40 && !healthy; hop += 1) {
    const r = inBox('curl -fsS -o /dev/null -w "%{http_code}" http://127.0.0.1:4310/api/health || true')
    healthy = r.out.trim().endsWith('200')
    if (!healthy) await new Promise((res) => { setTimeout(res, 1000) })
  }
  if (!healthy) throw new Error('应用容器在 40 秒内没有答 127.0.0.1:4310/api/health，后面的断言没有意义')

  // 自签证书（`nginx -t` 会真去 fopen 那两条路径）。**先在宿主上签、再 docker cp 进容器**：
  // nginx:alpine 里没有 openssl CLI（实测 `command -v openssl` 空），在容器里签就得 `apk add`，
  // 那一跳要出网。本轮实测：Docker Desktop 的 HTTPS 代理指着 127.0.0.1:7897 而那个进程没在跑时，
  // 容器里连 mirrors.aliyun.com 都拿 000 —— 于是"验模板"的工具会红在"操作者的代理没开"上，
  // 而报告里看不出这两件事的区别。宿主上有 openssl（Git for Windows 自带 mingw64 那份）就走得通；
  // 真没有时退回容器里签，有网就照旧能跑，两条都失败才大声非 0，并把两条的原因都打出来。
  const CERT_DIR = '/etc/letsencrypt/live/' + SERVER_NAME
  const checkCert = () => inBox(`test -s ${CERT_DIR}/fullchain.pem && test -s ${CERT_DIR}/privkey.pem && echo CERT_OK || echo CERT_MISSING`).out.includes('CERT_OK')
  const hostSign = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tupor-nginx-cert-'))
    try {
      const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', path.join(dir, 'privkey.pem'), '-out', path.join(dir, 'fullchain.pem'),
        '-days', '1', '-subj', `/CN=${SERVER_NAME}`], { encoding: 'utf-8' })
      if ((r.status ?? 1) !== 0 || !existsSync(path.join(dir, 'fullchain.pem'))) {
        return { ok: false, why: `宿主 openssl 没签出来：${String(r.stderr || r.error || '').trim().slice(0, 160) || '(无输出)'}` }
      }
      inBox('mkdir -p ' + CERT_DIR)
      for (const name of ['fullchain.pem', 'privkey.pem']) docker(['cp', path.join(dir, name), `${NGX}:${CERT_DIR}/${name}`])
      return { ok: checkCert(), why: '宿主签好了但没进容器（docker cp 那一跳的问题）' }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const boxSign = () => {
    const r = inBox([
      'mkdir -p ' + CERT_DIR,
      'command -v openssl >/dev/null || apk add --no-cache openssl >/dev/null 2>&1',
      `openssl req -x509 -newkey rsa:2048 -nodes -keyout ${CERT_DIR}/privkey.pem -out ${CERT_DIR}/fullchain.pem -days 1 -subj "/CN=${SERVER_NAME}" >/dev/null 2>&1`,
    ].join(' && '))
    return { ok: checkCert(), why: `容器内签也没成（多半是要出网）：${r.out.trim().slice(0, 160) || '(无输出)'}` }
  }
  const first = hostSign()
  const cert = first.ok ? first : boxSign()
  const certDetail = cert.ok
    ? `certbot 那两个路径下的证书备好了（${first.ok ? '宿主 openssl 签的，容器不需要出网' : '退回容器内 apk 签的'}；缺它 \`nginx -t\` 报 cannot load certificate）`
    : `${first.why} ｜ ${cert.why}`
  if (!record('nginx:self-signed-cert-in-place', cert.ok, certDetail)) {
    throw new Error(`证书没生成：${certDetail}`)
  }
  inBox('rm -f /etc/nginx/conf.d/default.conf')

  // —— 断言 1：这份配置**真的被加载**了，然后才是"语法过"
  const dump = inBox('nginx -T 2>/dev/null | grep -c "server_name ' + SERVER_NAME + '" || true')
  const loaded = Number(dump.out.trim().split(/\r?\n/).pop() ?? '0')
  record('nginx:template-actually-loaded', loaded >= 2,
    `nginx -T 里带着我们这个 server_name 的块有 ${String(loaded)} 处（80 与 443 各一条；为 0 就是配置根本没进去 —— 挂载静默失败的形状）`)

  const t = inBox('nginx -t 2>&1')
  record('nginx:config-test-passes', t.code === 0 && t.out.includes('test is successful'),
    t.out.split(/\r?\n/).filter((l) => l.includes('nginx:')).slice(-2).join(' ｜ ') || '(无输出)')
  // 老写法那条 deprecation 是真的会打出来（模板注释里承诺的就是这句话），把它钉住：将来消掉老写法时这条会红，提醒同步改注释。
  record('nginx:http2-legacy-warning-as-documented', /listen \.\.\. http2" directive is deprecated/.test(t.out),
    '真 nginx 确实打那句「the "listen ... http2" directive is deprecated」（模板第 50 行那处；换成 `http2 on;` 后要回来改这条）')

  inBox('nginx -s stop 2>/dev/null; sleep 1; nginx; sleep 1; true')

  // —— 断言 2~3：经 443 真的能到应用
  const health = inBox('curl -sk https://127.0.0.1/api/health')
  record('nginx:https-proxies-to-app', /"ok":true/.test(health.out) && /"db":"up"/.test(health.out),
    `经 nginx 的 health：${health.out.trim().slice(0, 80) || '(空)'}`)
  const spa = inBox('curl -sk https://127.0.0.1/ | grep -c "<div id=\\"app\\">" || true')
  record('nginx:spa-served-through-proxy', Number(spa.out.trim().split(/\r?\n/).pop() ?? '0') >= 1,
    'SPA 外壳经 nginx 取得到（模板不写 try_files 的前提就是应用自己管回退）')

  // —— 断言 4~5：80 那块的两条顺序
  const redirect = inBox('curl -s -o /dev/null -w "%{http_code} %{redirect_url}" http://127.0.0.1/')
  record('nginx:port80-redirects-to-https', /^301 https:\/\//.test(redirect.out.trim()), `80 上那发请求：${redirect.out.trim()}`)
  const acme = inBox('curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1/.well-known/acme-challenge/probe')
  // 判据写死成"4xx"而不是"不是 301"：curl 连不上时 %{http_code} 给的是 000，而 000 也满足"不是 301" ——
  // 那样这一格就把「nginx 根本没在听」读成「ACME 顺序对了」（审查 I5 点的正是这一格）。
  record('nginx:acme-path-not-redirected', /^4\d\d$/.test(acme.out.trim()),
    `ACME 挑战路径的返回码=${acme.out.trim() || '(未取到)'}（必须是 4xx：既是 404 = 那一格真在 80 那块里被服务，又不是 301 = 没被通配跳转吃掉；000 一律算失败）`)

  // —— 断言 6~7：body 上限那两条，也就是模板里"看 Content-Type 定位是哪一层挡的"这句话
  inBox('head -c 9437184 /dev/urandom | base64 > /tmp/big.txt; head -c 700000 /dev/urandom | base64 > /tmp/mid.txt')
  const tooBig = inBox('curl -sk -o /dev/null -w "%{http_code} %{content_type}" -X POST --data-binary @/tmp/big.txt https://127.0.0.1/api/sync/push')
  record('nginx:client-max-body-size-enforced', /^413 text\/html/.test(tooBig.out.trim()),
    `9MB 过代理：${tooBig.out.trim() || '(未取到)'}（413 + text/html = 代理挡的，正是模板注释给的那把定位手法）`)
  const fits = inBox('curl -sk -o /dev/null -w "%{http_code} %{content_type}" -X POST --data-binary @/tmp/mid.txt -H "Content-Type: application/json" https://127.0.0.1/api/sync/push')
  record('nginx:legal-body-reaches-app', /^[45]\d\d application\/json/.test(fits.out.trim()),
    `0.7MB 到得了应用并拿到 JSON 错误体：${fits.out.trim() || '(未取到)'}（这一发的 4xx 内容不是验收点，验收点是"没被代理先截"）`)

  const failed = results.filter((r) => !r.ok)
  console.log(failed.length === 0
    ? `OK  真 nginx ${String(results.length - 1)} 条断言全过（模板与反代链路在 nginx 1.31 / Alpine 下跑得起来）`
    : `有 ${String(failed.length)} 条没过：${failed.map((r) => r.id).join(', ')}`)
  process.exitCode = failed.length === 0 ? 0 : 1
}

try {
  await main()
} finally {
  for (const name of [NGX, APP]) {
    try {
      docker(['rm', '-f', '-v', name], { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch { /* 清理失败不改结论：下一轮的名字带时间戳 */ }
  }
}
