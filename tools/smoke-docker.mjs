#!/usr/bin/env node
// 起容器 → 等 health → 打三个必须匿名可访问的端点 → 关掉。CI 与本地图都能跑。
//
// 为什么开头要先探测守护进程（R43-4①）：这台机器上 docker 客户端在、引擎没起，
// `docker build` 只会抛一句 npipe 连接失败的英文堆栈。若这里按"没有 docker 就 skip 并返回 0"处理，
// 下一轮读到的会是"冒烟通过"四个字，而它其实一次都没跑过 —— 本仓已经吃过一次"门看着在、其实看不见代码"的亏。
// 所以探测失败必须**非 0 退出**并给出一句可执行的下一步，绝不打 OK。
//
// 另外两处不是排版：
// - maxBuffer：docker build 的进度输出轻松超过 execFileSync 的 1 MB 默认上限，
//   不设就会在构建途中拿到 ENOBUFS 的异常，看起来像"镜像构建失败"。
// - 健康状态解析不到（镜像里没有 HEALTHCHECK 时 `{{.State.Health.Status}}` 直接报错）按失败处理，
//   而不是当成"还没健康、再等等"——那是把配置缺失换成一次 60 秒超时。
import { freePort } from './free-port.mjs'
import { docker, requireDaemon } from './docker-probe.mjs'

const IMAGE = 'tupor:smoke'
const NAME = `tupor-smoke-${String(Date.now())}`
const CONTAINER_PORT = 4310
const run = docker

requireDaemon('smoke-docker')

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

const main = async () => {
  // 那两个 `--build-arg` 是**必需**的：Dockerfile 的 build 阶段缺任一个就 `exit 1`（Task 35 那个 P0 的修法）。
  // 这一格在 2026-10-04 之前一直没被发现，因为这台机器从来没有引擎 —— 而 `smoke-docker` 自己写的
  // 那句"无引擎就大声失败"只管到了探测，没管到自己构建时用的是 `npm run docker:build` 那种不带参数的形状。
  // 冒烟要的是"这条链路走得通"，不是某个真的认证中心，所以默认给一个明显是假的域名，
  // 想验"注入的值真烤进产物了"那一格（DEPLOY §1.0 的判据）时用环境变量覆盖。
  const ssoBase = process.env.SMOKE_VITE_SSO_BASE ?? 'https://sso.smoke.invalid'
  const ssoClientId = process.env.SMOKE_VITE_SSO_CLIENT_ID ?? 'tupor-smoke'
  console.log(`构建期前端配置：SSO=${ssoBase} client_id=${ssoClientId}（冒烟用默认值，要换就设 SMOKE_VITE_SSO_BASE / SMOKE_VITE_SSO_CLIENT_ID）`)
  // 构建进度直接透传到终端，既看得见失败原因，也不受 maxBuffer 限制。
  run(['build', '-f', 'deploy/Dockerfile',
    '--build-arg', `VITE_SSO_BASE=${ssoBase}`, '--build-arg', `VITE_SSO_CLIENT_ID=${ssoClientId}`,
    '-t', IMAGE, '.'], { stdio: ['ignore', 'inherit', 'inherit'] })
  // 宿主侧端口向系统要，不写死 4399：这台机器上跑着什么都可能占着那个数（本机就有一个非 Tupor 进程
  // 占着 4310），写死会让这个工具自己变成不稳定源 —— 红的不是镜像，是端口。
  // 下面三发探测走的是 `docker exec` + 容器内 127.0.0.1，这条 `-p` 只是给人留一个能拿浏览器看的口子。
  const hostPort = await freePort()
  console.log(`宿主侧映射端口：127.0.0.1:${String(hostPort)} → 容器内 ${String(CONTAINER_PORT)}`)
  try {
    run(['run', '-d', '--name', NAME,
      '-e', 'NODE_ENV=production', '-e', 'SSO_BASE_URL=http://127.0.0.1:4000',
      '-e', 'SSO_CLIENT_ID=smoke', '-e', 'SSO_CLIENT_SECRET=' + 'x'.repeat(32), '-e', 'JWT_SECRET=' + 'y'.repeat(32),
      '-p', `127.0.0.1:${String(hostPort)}:${String(CONTAINER_PORT)}`, IMAGE])
    const deadline = Date.now() + 60_000
    let healthy = false
    let status = '(未读到)'
    while (Date.now() < deadline) {
      try {
        status = run(['inspect', '--format', '{{.State.Health.Status}}', NAME]).trim()
      } catch (e) {
        throw new Error(`镜像里没有 HEALTHCHECK（inspect 取不到健康状态）：${String(e?.stderr ?? e?.message).split(/\r?\n/)[0]}`)
      }
      if (status === 'healthy') { healthy = true; break }
      if (status === 'unhealthy') throw new Error(`容器健康检查失败：\n${run(['inspect', '--format', '{{json .State.Health}}', NAME])}\n--- logs ---\n${run(['logs', NAME])}`)
      await wait(1000)
    }
    if (!healthy) throw new Error(`60 秒内容器未转为 healthy（最后一次状态=${status}）\n${run(['logs', NAME])}`)

    // 正文这条是 `head -c 200`，量一下就知道它一定会假失败：本机 `npm run build` 之后的
    // apps/web/dist/index.html 共 964 字节，`<div id="app">` 出现在**第 780 字节**（vite 把 head 里的
    // meta/Link/脚本注入排在它前面）。取 200 或 400 都读不到那一串，容器再好也会报"SPA 外壳未托管"。
    const html = run(['exec', NAME, 'sh', '-c', `curl -fsS http://127.0.0.1:${String(CONTAINER_PORT)}/ | head -c 4000`])
    if (!html.includes('<div id="app">')) throw new Error(`SPA 外壳未托管：${html}`)
    const health = run(['exec', NAME, 'sh', '-c', `curl -fsS http://127.0.0.1:${String(CONTAINER_PORT)}/api/health`])
    const body = JSON.parse(health)
    // health 必须带着 production 导出条件解析到 dist 才可能返回：起不来的进程根本走不到这一发。
    if (body.ok !== true || body.db !== 'up') throw new Error(`health 返回异常：${health}`)
    const code = run(['exec', NAME, 'sh', '-c', `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:${String(CONTAINER_PORT)}/api/sync/pull`])
    if (code.trim() !== '401') throw new Error(`未带会话拉取应 401，实际 ${code.trim()}`)

    // 数据目录可写：默认 DATA_DIR 已被 Dockerfile 指到 /app/data，写一次再**读回来**，
    // "容器重建不丢任务"这句话才有证物。
    // 探针文件名以后补的教训为准：原先写的是 `/app/data/.smoke-write` + `ls /app/data`，
    // 而 `ls` 默认不列 `.` 开头的文件 —— 2026-10-04 第一次真跑引擎时它就因此假红
    // （`ls` 只吐出 `tupor.sqlite` 那三行，看不见探针本身）。现在用不带点的名字并读回内容：
    // 判据是"写进去的东西原样出来"，不是"目录里多了一个看不见的文件"。
    const marker = `smoke-write-${String(Date.now())}.txt`
    const probeFile = run(['exec', NAME, 'sh', '-c',
      `printf 'tupor-smoke' > /app/data/${marker} && cat /app/data/${marker} && rm /app/data/${marker}`])
    if (!probeFile.includes('tupor-smoke')) throw new Error(`数据目录不可写或读不回：${probeFile}`)
    console.log('OK  镜像可构建、容器健康、SPA 与 API 与鉴权拦截全部符合预期')
  } finally {
    try { run(['rm', '-f', '-v', NAME]) } catch { /* 清理失败不改写冒烟结论：容器已是临时物，下一轮 --name 带时间戳 */ }
  }
}

await main()
