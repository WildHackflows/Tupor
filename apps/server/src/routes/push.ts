import { Router, type Request, type Response } from 'express'
import {
  MAX_DEVICES_PER_USER, MAX_ENDPOINT_LEN, MAX_SUBSCRIPTIONS_PER_USER,
  deleteSubscriptionByEndpoint, deleteSubscriptionById, deleteUnifiedPushByEndpoint, isDevicePlatform,
  upsertDevice, upsertSubscription, upsertUnifiedPush, MAX_UNIFIEDPUSH_PER_USER,
  type DevicePlatform,
} from '../repos/push.js'
import type { AppDeps } from '../app.js'

/**
 * 推送订阅面（spec §7.2 / §12 第一条）。三个入口，全部挂在 `requireAuth` 之后：
 *
 * - `POST /api/push/subscribe {endpoint, keys:{p256dh, auth}}` → 幂等 upsert，`{ok, id}`
 * - `POST /api/push/unsubscribe {endpoint | id}` → 幂等删除
 * - `POST /api/devices {platform, push_token?, app_version}` → 幂等 upsert `devices`
 *
 * 这一层是本仓**唯一一个"客户端能指定服务器去哪打一拳"的入口**：`endpoint` 会被 dispatcher
 * 拿去 `POST`。所以门口的校验（`endpointRejection`）不是输入美化，是 SSRF 闸门 ——
 * 摘掉它必须红（`push-subscribe.test.ts` 的具名用例 + 变异 M1）。
 *
 * 三条与 `/api/me`、`/api/sync` 一致的纪律：身份只从 `req.user!` 取（兜一层 401 等于让
 * `requireAuth` 被摘掉时用例照样绿）；本文件一行 SQL 都不写（归属过滤在 `repos/push.ts` 的
 * `WHERE user_id = ?` 里，不在各 handler 的自觉里）；401 的唯一出口是 `unauthorized()`。
 */

/**
 * `SERVER` 用在 404 上而不是发明一个 `NOT_FOUND`：`push_subscriptions.id` 与 `devices.id`
 * 都是服务器侧的键，客户端（2d 的 `lib/push.ts`）只需要知道"这一格没成"，
 * 而 core 的 `KNOWN_CODES`（冻结）认不出的子码会按 status 兜成 `SERVER`，与其兜不如直接写对。
 * `INVALID_ROW` 只出现在 400 上（与 `me.ts` 的时区、`trash.ts` 的表名同码同理）：
 * 这三个端点都不在同步引擎的 push/pull 通道上，走不进 R24-2 那条 `blocked:'invalid'` 的控制流。
 */
type PushErrorCode = 'INVALID_ROW' | 'QUOTA_EXCEEDED' | 'SERVER'

const fail = (res: Response, status: number, code: PushErrorCode, message: string): void => {
  res.status(status).json({ error: { code, message } })
}

/** 请求体可能是 `null`、`"字符串"`、`[1,2,3]`（express 的 json 解析都会放行），先验形态再取字段。 */
function bodyOf(req: Request): Record<string, unknown> {
  const b: unknown = req.body
  return typeof b === 'object' && b !== null && !Array.isArray(b) ? b as Record<string, unknown> : {}
}

/* ------------------------------------------------------------------ *
 * SSRF 闸门
 * ------------------------------------------------------------------ */

/**
 * 非生产额外允许的**明文回环**主机：`tools/smoke-push.mjs` 与服务器测试的假 endpoint 靠它
 * （`web-push` 对 `http://` 走 https 通道会直接 EPROTO，所以取请求之后由我们自己 POST 到本地端口，
 * 见 `push/channels.ts` 的那段注释）。生产环境这一档整档不存在。
 */
const LOOPBACK_HTTP_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]'])

const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/

/**
 * IP 字面量（v4 点分十进制，或 v6 的方括号形态 / 含冒号）。
 * 为什么 scheme 之外还要这一格：`https://169.254.169.254/latest/meta-data/` 是**合法的 https**，
 * 云元数据服务恰好就在这个地址上 —— 只验 scheme 拦不住它（测试里点名这一格）。
 */
const isIpLiteral = (host: string): boolean => IPV4_LITERAL.test(host) || host.startsWith('[') || host.includes(':')

/**
 * `endpoint` 的受理判断：合法返回 `null`，否则返回**给用户看的中文理由**。
 *
 * 六道闸，缺一道都是一个具体的靶子（逐条对应 `push-subscribe.test.ts` 里那串 hostile）：
 * 1. 字符串 + 长度 ≤ 2048：超长的一律当滥用，不给它进 URL 解析的机会；
 * 2. 必须是合法 URL（`https://`、`not-a-url` 这种在 `new URL` 就抛）；
 * 3. **scheme 必须是 `https:`**，明文 `http:` 只在**非生产**的**本机回环**三串上受理；
 * 4. host 非空；
 * 5. 不许带 userinfo：`https://user:pass@a.test/` 在不同解析器里读出的 host 不一致，
 *    而我们和推送服务连接的可能是两个东西（这也是 `web-push` 签 VAPID 时 `aud` 的来源）；
 * 6. host 不许是 IP 字面量（第 3 条那三串回环是唯一的例外，而且只在非生产）。
 *
 * **一条诚实的边界**：这里验的是**字符串**，不是"这个域名解析到哪里"。
 * `https://evil.test` 如果指到 `127.0.0.1`，这一道拦不住（要拦得在真正发请求时按解析结果再判一次）。
 * 记进 2c 报告的"发现但不动"，不在本批扩大成连接层策略。
 */
export function endpointRejection(raw: unknown, env: string): string | null {
  if (typeof raw !== 'string') return '订阅地址必须是字符串'
  const value = raw.trim()
  if (value === '') return '订阅地址不能为空'
  if (value.length > MAX_ENDPOINT_LEN) return `订阅地址过长（最多 ${String(MAX_ENDPOINT_LEN)} 个字符）`
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return '订阅地址不是合法的 URL'
  }
  const loopbackHttp = env !== 'production' && url.protocol === 'http:' && LOOPBACK_HTTP_HOSTS.has(url.hostname)
  if (url.protocol !== 'https:' && !loopbackHttp) {
    return env === 'production'
      ? '订阅地址必须是 https（生产环境不受理明文 http 的推送地址）'
      : '订阅地址必须是 https，或本机回环上的明文地址（仅测试与开发环境）'
  }
  if (url.hostname === '') return '订阅地址缺少主机名'
  if (url.username !== '' || url.password !== '') return '订阅地址里不许带用户名或密码'
  if (!loopbackHttp && isIpLiteral(url.hostname)) return '订阅地址不许是 IP 字面量（内网与云元数据地址都在这形态里）'
  return null
}

/** 订阅凭据的形态：`p256dh` 必须是 65 字节未压缩 P-256 点（`0x04` 开头），`auth` 至少 16 字节。 */
const B64URL = /^[A-Za-z0-9_-]+$/

export function keysRejection(raw: unknown): { ok: false; reason: string } | { ok: true; p256dh: string; auth: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, reason: '订阅凭据缺失或不合法（浏览器没有给出 p256dh 与 auth）' }
  const keys = raw as Record<string, unknown>
  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh.trim() : ''
  const auth = typeof keys.auth === 'string' ? keys.auth.trim() : ''
  if (!B64URL.test(p256dh) || !B64URL.test(auth)) {
    return { ok: false, reason: '订阅凭据不是 base64url 形态（p256dh 与 auth 都必须是浏览器 PushSubscription 里的那两串）'
    }
  }
  const point = Buffer.from(p256dh, 'base64url')
  if (point.length !== 65 || point[0] !== 0x04) {
    // 33 字节的压缩点（0x02/0x03 开头）在这里被拒：`web-push` 的 RFC 8291 推导要未压缩点，
    // 收下它等于订了一条"永远发不出去"的订阅，而现场只看到"推送不响"。
    return { ok: false, reason: 'p256dh 必须是 65 字节的未压缩 P-256 公钥点（0x04 开头）' }
  }
  if (Buffer.from(auth, 'base64url').length < 16) return { ok: false, reason: 'auth 至少要有 16 字节（推送加密的鉴权秘密）' }
  return { ok: true, p256dh, auth }
}

/* ------------------------------------------------------------------ *
 * /api/push
 * ------------------------------------------------------------------ */

export function createPushRouter(deps: AppDeps): Router {
  const r = Router()
  const now = deps.now ?? Date.now

  /**
   * ntfy 的订阅信息（2026-11-08）。只给已登录用户：topic 是全局共享频道，
   * 拿到它就能看到所有到期提醒的标题，所以它不烤进前端、也不匿名下发。
   */
  /**
   * UnifiedPush 端点注册（2026-11-08，FluffyChat 同款）：APK 自动发现 ntfy distributor，
   * 拿到 endpoint 后 POST 到这里；服务器只按 `user_id` 存，投递时也只列这个用户的端点。
   */
  r.post('/unifiedpush', (req: Request, res: Response) => {
    const uid = req.user!.id
    const body = bodyOf(req)
    const bad = endpointRejection(body.endpoint, deps.config.env)
    if (bad !== null) return void fail(res, 400, 'INVALID_ROW', bad)
    const endpoint = String(body.endpoint).trim()
    const out = upsertUnifiedPush(deps.db, { userId: uid, endpoint, now: now(), maxPerUser: MAX_UNIFIEDPUSH_PER_USER })
    if (out.id === null) return void fail(res, 409, 'QUOTA_EXCEEDED', `UnifiedPush 端点已达上限（${String(MAX_UNIFIEDPUSH_PER_USER)} 条）`)
    res.json({ ok: true, id: out.id, created: out.created })
  })

  r.delete('/unifiedpush', (req: Request, res: Response) => {
    const body = bodyOf(req)
    const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
    if (endpoint === '') return void fail(res, 400, 'INVALID_ROW', 'endpoint 不能为空')
    const changes = deleteUnifiedPushByEndpoint(deps.db, req.user!.id, endpoint)
    res.json({ ok: true, removed: changes })
  })

  r.get('/ntfy', (_req: Request, res: Response) => {
    const n = deps.config.ntfy
    res.json(n === null
      ? { enabled: false }
      : { enabled: true, url: n.url, topic: n.topic })
  })

  r.post('/subscribe', (req: Request, res: Response) => {
    const uid = req.user!.id
    const body = bodyOf(req)
    const bad = endpointRejection(body.endpoint, deps.config.env)
    if (bad !== null) return void fail(res, 400, 'INVALID_ROW', bad)
    const keys = keysRejection(body.keys)
    if (!keys.ok) return void fail(res, 400, 'INVALID_ROW', keys.reason)
    // 存的是**校验过的那一串**（trim 之后原样），不再过 `clean()`：
    // `clean` 会剥掉尖括号等字符，剥完就对不上浏览器后来 unsubscribe 时上报的同一个 endpoint。
    const endpoint = String(body.endpoint).trim()
    const out = upsertSubscription(deps.db, {
      userId: uid, endpoint, p256dh: keys.p256dh, auth: keys.auth, now: now(),
    })
    if (out.id === null) {
      return void fail(res, 409, 'QUOTA_EXCEEDED',
        `推送订阅已达上限（每个账号最多 ${String(MAX_SUBSCRIPTIONS_PER_USER)} 条），请先在设置里关掉不再使用的设备的通知`)
    }
    res.json({ ok: true, id: out.id, endpoint, updated_at: now() })
  })

  /**
   * 取消订阅的两种入参与两种"没删到"：
   * - 按 `endpoint`：幂等。删不到（没订过 / 已经删了）同样 200 —— 受害者：把它变成 404，
   *   前端就会在一个已经不存在的订阅上反复重试；410/404 之后端上清本地状态那一步也走不完。
   * - 按 `id`：删不到就是 **404，不是 403**。403 等于告诉探测者"这个 id 存在、只是不是你的"，
   *   而 404 说的才是"我这里没有这个东西"。归属过滤在 `repos/push.ts` 的 `WHERE user_id = ?` 里。
   */
  r.post('/unsubscribe', (req: Request, res: Response) => {
    const uid = req.user!.id
    const body = bodyOf(req)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (id !== '') {
      const removed = deleteSubscriptionById(deps.db, uid, id)
      if (removed === 0) {
        return void fail(res, 404, 'SERVER', '没有可以取消的订阅：它可能已经被取消，或不属于当前账号')
      }
      return void res.json({ ok: true, removed })
    }
    const raw = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
    if (raw === '' || raw.length > MAX_ENDPOINT_LEN) {
      return void fail(res, 400, 'INVALID_ROW', '取消订阅要给出订阅地址或订阅编号其中之一')
    }
    const removed = deleteSubscriptionByEndpoint(deps.db, uid, raw)
    res.json({ ok: true, removed })
  })

  return r
}

/* ------------------------------------------------------------------ *
 * /api/devices —— `devices` 这张表的第一次有写者
 * ------------------------------------------------------------------ */

const MAX_PUSH_TOKEN_LEN = 255
/** 与 `routes/sso.ts` 的 `clean(body.app_version, 20)` 同一口径，两处不许各写一份。 */
const MAX_APP_VERSION_LEN = 20

/** 只收字符串原样（长度封顶），不做 `clean()` 改写：`platform` 要与 CHECK/枚举逐字相等才有意义。 */
const stringOf = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s === '' || s.length > max ? null : s
}

const DEVICE_LIST_TEXT = "'web' / 'windows' / 'android'"

export function createDevicesRouter(deps: AppDeps): Router {
  const r = Router()
  const now = deps.now ?? Date.now

  r.post('/', (req: Request, res: Response) => {
    const uid = req.user!.id
    const body = bodyOf(req)
    const platform = typeof body.platform === 'string' ? body.platform.trim() : ''
    if (!isDevicePlatform(platform)) {
      return void fail(res, 400, 'INVALID_ROW',
        `设备平台只认 ${DEVICE_LIST_TEXT}（大小写敏感），请上报客户端真实所在的平台`)
    }
    const pushToken = body.push_token === undefined || body.push_token === null ? null : stringOf(body.push_token, MAX_PUSH_TOKEN_LEN)
    if (body.push_token !== undefined && body.push_token !== null && pushToken === null) {
      return void fail(res, 400, 'INVALID_ROW', `push_token 必须是非空字符串且不超过 ${String(MAX_PUSH_TOKEN_LEN)} 个字符`)
    }
    const appVersion = body.app_version === undefined || body.app_version === null ? null : stringOf(body.app_version, MAX_APP_VERSION_LEN)
    if (body.app_version !== undefined && body.app_version !== null && appVersion === null) {
      return void fail(res, 400, 'INVALID_ROW', `app_version 必须是非空字符串且不超过 ${String(MAX_APP_VERSION_LEN)} 个字符`)
    }
    const out = upsertDevice(deps.db, { userId: uid, platform: platform as DevicePlatform, pushToken, appVersion, now: now() })
    if (out.id === null) {
      return void fail(res, 409, 'QUOTA_EXCEEDED',
        `设备数量已达上限（每个账号最多 ${String(MAX_DEVICES_PER_USER)} 台），请先注销不再使用的设备`)
    }
    res.json({ ok: true, id: out.id, platform, updated_at: now() })
  })

  return r
}
