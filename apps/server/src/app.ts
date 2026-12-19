import express, { type Express, type Request, type Response, type NextFunction } from 'express'
import path from 'node:path'
import type { ServerConfig } from './config.js'
import type { Db } from './repos/items.js'
import { apiLimiters, authLimiters, pushLimiters, securityMiddlewares } from './middleware/security.js'
import { corsMiddleware } from './middleware/cors.js'
import { createHealthRouter } from './routes/health.js'
import { createSsoRouter } from './routes/sso.js'
import { createAuthNativeRouter } from './routes/auth-native.js'
import { createAuthRouter } from './routes/auth.js'
import { createMeRouter } from './routes/me.js'
import { createSmtpRouter } from './routes/smtp.js'
import { createDevicesRouter, createPushRouter } from './routes/push.js'
import { createSyncRouter, PUSH_BODY_LIMIT } from './routes/sync.js'
import { createTrashRouter } from './routes/trash.js'
import { requireAuth } from './auth/middleware.js'

/**
 * `now` 是服务器侧唯一的时钟接缝（H13）：会话的签发、到期判定与吊销时刻全部走它，
 * 缺省 `Date.now`。测试要验"服务器认得过期"就拧这一个旋钮，而不是去
 * `UPDATE sessions SET expires_at = …` —— 那测的是"数据被测试改过之后"，
 * 而且 Task 19 还要回头改同一批行。
 */
export interface AppDeps {
  db: Db
  config: ServerConfig
  log?: { error(msg: string, e?: unknown): void }
  now?: () => number
}

export function createApp(deps: AppDeps): Express {
  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', deps.config.trustProxyHops === 0 ? false : deps.config.trustProxyHops)
  // CORS 排在**体积闸门与两层限流之前**（R-P3-3 / spec §5），三个后果都要：
  // - 413（`entity.too.large`，body-parser 在路由之前就抛）与 400（`entity.parse.failed`）也带上
  //   `Access-Control-Allow-Origin`。这一条是把它提到 json 之前的**唯一**理由：413 由错误处理层发出，
  //   而 CORS 若排在 json 之后根本不会被跑到 —— 判据是 `cors.test.ts` 那条 3MB 的 PATCH。
  // - 404（下面那条 catch-all）与 500 同样带头，否则 apk 遇到错误时拿到的是"没有 ACAO 的网络错误"，
  //   前端只能显示"同步失败"而查不到真原因；
  // - `OPTIONS` 预检在这里就被 204 结掉，**不会**走到 `apiLimiters`：预检是浏览器自发的额外一跳，
  //   让它吃用户流量的预算等于把「每 5 分钟 120 次」的实际容量砍掉一半（判据见 `cors.test.ts`）。
  // 白名单为空时这一层是个纯 no-op，今天同源部署的行为一字不改。
  app.use(corsMiddleware(deps))
  // H22 / R27-10：`/api/sync/push` 有自己的一档体积上限，数字的来路写在 `routes/sync.ts`。
  // 必须排在整站那一行**之前**：body-parser 见到 `req._body` 已经置真就直接放行，所以同一条请求
  // 只会被第一个匹配上的解析器读一次 —— 反过来挂就等于 push 仍然被 2mb 卡死，而 500 行的合法满批
  // 会被判成"内容过大"。除这一条路径之外，整站仍是 2mb（放大只发生在一个有明确算法的入口上）。
  app.use('/api/sync/push', express.json({ limit: PUSH_BODY_LIMIT }))
  app.use(express.json({ limit: '2mb' }))
  app.use(securityMiddlewares(deps))
  // 探针先于限流挂载（审查 I3）：`RL_GENERAL=120/5min` 平均 2.5 秒一个请求，而 Docker HEALTHCHECK
  // 与 nginx/K8s 存活探测每 5-30 秒就来一次。让探针吃用户流量的预算，最坏结果是"负载一高，
  // 健康检查被自己 429 掉 → 编排系统判定容器不健康 → 重启 → 冷启动把流量再顶一遍"的自放大故障。
  // spec §13 要求限流覆盖的三个前缀里本来也没有 health。
  app.use('/api/health', createHealthRouter(deps))
  // R24-1：两层限流各挂各的路径，登录防爆破的窗口不许把同步与探针一起关掉。
  // R28-4 分桶 + R29-1 回收探针：防爆破只该打在"换凭据"的入口上 —— /api/sso/* 与 /api/auth/refresh。
  // /api/me 与 /api/auth/logout 落 general 桶：正常多标签用户不该因为探针被 429 而
  // "看起来像未登录"（/api/me 是前端启动时问"我还活着吗 + 我还有多少余量"的那一发，
  // 被限流等于把自己踢下线）。`GET /api/auth/me` 那条临时探针已被 /api/me 取代（H27 关闭）。
  app.use('/api', apiLimiters(deps))
  app.use(['/api/sso', '/api/auth/refresh', '/auth/native'], authLimiters(deps))
  // R26-2：认证与账号路由必须挂在**两层限流之后**。正文那句"在 /api/health 之后加"会把它们插到
  // 限流器前面（health 已被 R25 提到限流之前），结果是 spec §13 里"限流覆盖 /api/sso/*、/api/auth/*"
  // 这一格静默失效 —— 而当时的护栏用例观测的是 404 路径，红不起来。
  // 现在这条顺序由 `sso.test.ts > 两个认证路由必须挂在两层限流之后` 钉住：真路由存在时连打仍然出 429；
  // 桶的边界由 `sso.test.ts > 分桶：防爆破窗口不打到 /api/me 与 logout` 与
  // `me.test.ts > 挂载位置：两层限流都在 /api/me 之前` 钉住，覆盖面不许因为挪桶而变窄。
  app.use('/api/sso', createSsoRouter(deps))
  app.use('/api/auth', createAuthRouter(deps))
  // 账号面：`requireAuth` 挂在这一条路由器之前（不是挂在各处理器里），
  // 未登录一律 401 + `AUTH_EXPIRED`（`auth/middleware.ts` 的 `unauthorized()` 是唯一出口）。
  app.use('/api/me/smtp', requireAuth(deps), createSmtpRouter(deps))
  app.use('/api/me', requireAuth(deps), createMeRouter(deps))
  // 同步面（Task 19）：同样排在两层限流之后，并且 `requireAuth` 挂在路由器**之前** ——
  // 与 /api/me 共用同一条 401 出口（`unauthorized()` 发 `AUTH_EXPIRED`，R27-11 / H29）。
  // `POST /push` 与 `GET /pull` 挂在这同一条链上：pull 的读法必须过同一道归属门，没有第二种挂载。
  app.use('/api/sync', requireAuth(deps), createSyncRouter(deps))
  // 回收站面（Task 20）：与上面两条同一个挂载形状 —— 排在两层限流之后，`requireAuth` 挂在路由器之前，
  // 所以未登录在回收站三个端点上的行为与 push/pull 一字不差（401 + `AUTH_EXPIRED`）。
  // 这里只清墓碑与列墓碑，不写业务行：spec §6「唯一写路径 = push」，恢复走 push 不走这里。
  app.use('/api/trash', requireAuth(deps), createTrashRouter(deps))
  // 推送订阅面（P3 批2 / spec §7.2）：同样排在两层限流之后，`requireAuth` 挂在路由器之前。
  // 在它**之前**还多压了一档 `pushLimiters`：`subscribe`/`unsubscribe` 会引发**外发动作**
  // （服务器主动往客户端给的 URL 打一个 POST），所以它单独一档，不许继续吃 `/api/*` 那 120 次/5 分钟
  // （判据与"为什么不做成第 18 枚环境变量"写在 `middleware/security.ts`，用例在
  // `push-subscribe.test.ts > 订阅端点有自己的一档小限流`）。
  // 顺序是「限流 → requireAuth → 路由器」：未登录的一发同样要先过桶，否则这道门只保护已登录的流量。
  app.use('/api/push', pushLimiters(deps), requireAuth(deps), createPushRouter(deps))
  // 设备登记不会引发外发（只写 `devices` 那一行），所以它落 general 桶，与 `/api/me` 同一档。
  app.use('/api/devices', requireAuth(deps), createDevicesRouter(deps))
  // 深链登录交接（P3 批4 / spec §4）：只把"授权码 → token → tupor://"这一跳做在服务器，
  // 因此排在两层限流之后、静态与 404 之前（挂在 404 后面会被那条 JSON 404 吞掉）。
  // 它是系统浏览器地址栏里的那一跳，不需要 requireAuth（这一跳正是去换凭据的），
  // 但必须吃防爆破那一档桶：拿着一个真授权码反复试 state 就是它的攻击面。
  // 两条子路由：`/start?nonce=` 签一次性 state 并 302 去认证中心；`/callback` 收 code、换令牌，
  // 再发一句 `302 Location: tupor://auth#…`。桌面壳（P2）与 apk（P3）共用这一条，不再各挂一份。
  app.use('/auth/native', createAuthNativeRouter(deps))

  // 生产：同一容器托管 SPA 静态产物（deploy/Dockerfile 把 web/dist 拷到 WEB_DIST_DIR）。
  // 这个值走 config（审查 M5）：它是本仓唯一一个曾经由 app.ts 直读 process.env 的变量，
  // 不收口就没有任何用例覆盖它，Docker 里指错时只剩那句"前端尚未构建"可查。
  const webDist = deps.config.webDistDir
  app.use(express.static(webDist, { index: false, maxAge: '1h' }))
  app.get(/^\/(?!api).*/, (_req, res) => {
    res.sendFile(path.join(webDist, 'index.html'), (err) => { if (err) res.status(404).end('前端尚未构建') })
  })

  // R24-2：路由不存在的 code 是 SERVER，绝不是 INVALID_ROW —— 后者会让客户端置
  // `blocked: 'invalid'` 那面不会自己消失的墙，并给一批最多 500 行各记一条 sync_log（R20）。
  app.use((_req: Request, res: Response) => res.status(404).json({ error: { code: 'SERVER', message: '接口不存在' } }))
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    // 头已经发过就绝不能再 `res.json` —— 那只会得到一句 `ERR_STREAM_WRITE_AFTER_END`，
    // 把中文错误体换成连接层的崩溃。此时按 Express 的规矩把错误交还给下一个处理者兜底。
    // （也是错误处理必须是四参签名的原因：三参会被当成普通中间件，永远收不到 `err`。）
    if (res.headersSent) return void next(err)
    const type = (err as { type?: string } | null)?.type
    if (type === 'entity.too.large') return void res.status(413).json({ error: { code: 'BATCH_TOO_LARGE', message: '提交内容过大' } })
    if (type === 'entity.parse.failed') return void res.status(400).json({ error: { code: 'INVALID_ROW', message: '请求体不是合法 JSON' } })
    ;(deps.log ?? console).error('未捕获异常', err)
    res.status(500).json({ error: { code: 'SERVER', message: '服务器内部错误' } })
  })
  return app
}
