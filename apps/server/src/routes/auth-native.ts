import { Router, type Request, type Response } from 'express'
import { clean, type PushErrorCode } from '@tupor/core'
import { signAccess } from '../auth/jwt.js'
import {
  CLIENT_NONCE_MAX, CLIENT_NONCE_MIN, clientNonceOf, signState, verifyState, type StateVerdict,
} from '../auth/native-state.js'
import { issueSession } from '../repos/sessions.js'
import { upsertFromSso } from '../repos/users.js'
import { exchangeSsoCode, SsoError } from '../services/sso-client.js'
import { touchDevicesSeen } from '../repos/push.js'
import type { AppDeps } from '../app.js'

/**
 * 原生客户端（apk / 桌面 exe）的深链登录交接（spec §4）。
 *
 * ```
 * 应用自己生成一枚编号 → 系统浏览器 → GET /auth/native/start?nonce=<设备生成的编号>
 *   → 302 <认证中心>/authorize?client_id=tupor&redirect_uri=<本站>/auth/native/callback&state=签名一次性(编号编在 payload 里)
 *   → 用户在认证中心登录同意 → 带 sso_code 回到 /auth/native/callback
 *   → 服务器用 code + client_secret 换身份（secret 只在服务端，两跳的响应里都不出现）
 *   → 302 tupor://auth#access_token=…&refresh_token=…&expires_in=…&state=<那枚编号，不是签名串>
 * ```
 *
 * 为什么这一跳必须由**服务器**做：`client_secret` 只存在于服务器环境变量（spec §13 第一条），
 * 而 WebView 里没有我们可控的 cookie 域（apk 的文档 Origin 实测是 `https://localhost`）。
 * 所以"码换 token"发生在服务器，token 经深链交给应用，应用再把它放进 Keystore 支撑的
 * 加密首选项（`TuporSecureStore`，spec R-P3-2）。
 *
 * 四条铁律，每条都有用例：
 * 1. **Origin 必须在 `ALLOWED_ORIGINS` 里**：`redirect_uri` 是从请求的 Host 拼出来的，
 *    不校验就等于让来路不明的 Host 决定授权码回到哪去（WildAccount 那边有前缀白名单兜底，
 *    但我们不该把安全性寄托在"对面配置恰好是对的"上）。白名单为空是同源 Web 部署的常态，
 *    所以这一格回 400 并点名那枚环境变量 —— 深链登录本来就只在配了 Origin 白名单时可用。
 * 2. **state 无效就不发深链**：伪造 / 过期 / 重放三种都拒（`auth/native-state.ts`），
 *    错误页只回静态中文，一个字符的用户输入都不插进 HTML。
 * 3. **凭据只出现在 `Location` 的 fragment 里**：fragment 不进服务器日志、不进 `Referer`、
 *    也不被任何静态资源请求带上；查询串（`?access_token=`）是禁止的形状，测试直接钉这一条。
 *    同一句理由管着回显的那一枚编号之外的一切：**签名串不许进 fragment**（R-P3-W §3.3）——
 *    那是一枚能被拿去 `/callback` 再换一次凭据的东西，而 fragment 会落进 logcat 与工具日志。
 * 4. **`/start` 必须带端上那枚编号**（R-P3-W §3.1）：长度与字符集都有界，清洗只走 `core` 的 `clean`。
 *    缺了它，"这台设备发起过哪一次登录"就没有任何可比对的值 —— 第三方自己走完一遍
 *    `start`/`callback`，把**它自己账号**的合法深链塞进别人的手机，那台手机就登在了别人账号上。
 *    这一格 400 的错误体 `code` 用已定的那一档（`INVALID_ROW`，R20 / R24-2：新造一个码就是给客户端
 *    添一面它不知道怎么消失的墙）。
 */

/**
 * 这一跳用哪个 Origin 去拼 `redirect_uri`。
 *
 * 两个来源都接受，但**都必须先在 `ALLOWED_ORIGINS` 里点名过**：
 * - `Host` 推出来的那个：同源部署的正解（nginx 之后 `req.protocol`/`req.host` 由
 *   `TRUST_PROXY_HOPS` 撑起来）；
 * - 请求头 `Origin`：浏览器导航带得上，而开发期的深链登录经常是"站点在 A、API 在 B"
 *   （本机就是 `http://127.0.0.1:5173` 的站点打到 `:4310` 的 API），只看 Host 会把这一路堵死。
 *
 * 接受头里的值不是信任客户端：我们**从不往那个地址跳** —— 它只被拼进 `redirect_uri`，
 * 而"能不能回到那儿"由认证中心自己的前缀白名单裁决（`clients.json`，spec §4 那条外部前置）。
 * 也就是说这个值能造成的最坏后果，是把授权码发到一个**运营方已经写进白名单**的站点上。
 * 白名单为空时两条路都不通，直接 400（同源 Web 部署本来就不需要深链）。
 */
function pickOrigin(req: Request, allowed: readonly string[]): string | null {
  const derived = `${req.protocol}://${req.get('host') ?? ''}`
  if (allowed.includes(derived)) return derived
  const header = req.headers.origin
  if (typeof header === 'string' && header.length > 0 && allowed.includes(header)) return header
  return null
}

/** 交给原生应用的深链前缀（spec §8 的标识：scheme `tupor://`，host `auth`）。 */
const DEEP_LINK = 'tupor://auth'

const query = (req: Request, key: string): string | null => {
  const v = req.query[key]
  return typeof v === 'string' ? v : null
}

/** 错误页：只插固定字符串，绝不插用户输入（没有 HTML 就没有注入面）。 */
function errorPage(res: Response, status: number, sentence: string): void {
  res
    .status(status)
    .type('html')
    .send(
      `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>登录没有完成</title>` +
        `<body style="font:16px/1.6 system-ui;margin:2rem"><h1 style="font-size:20px">登录没有完成</h1>` +
        `<p>${sentence}</p><p style="color:#555">回到应用里再试一次即可。</p></body>`,
    )
}

/**
 * 这一族 400 的唯一出口。
 *
 * 默认还是那张 HTML 错误页 —— 站在这一跳前面的是**系统浏览器**，用户看得见的只有那句话。
 * 但工具与自动化（`tools/smoke-deeplink.mjs`、将来的 `smoke:android`）也要能读得懂失败，
 * 所以 `Accept: application/json` 时给 `{error:{code,message}}` 那个形状，`code` 只从
 * `@tupor/core` 的 `PushErrorCode`（客户端 `KNOWN_CODES` 认的那几档）里取：
 * 新造一枚码等于给客户端添一面它不知道怎么消失的墙（R20 / R24-2）。
 * 没有 `Accept` 或给的是通配（星号斜杠）时 Express 判 'html'，浏览器那一趟的形状一字不变。
 */
function fail(req: Request, res: Response, status: number, sentence: string, code: PushErrorCode): void {
  if (req.accepts(['html', 'json']) === 'json') {
    res.status(status).json({ error: { code, message: sentence } })
    return
  }
  errorPage(res, status, sentence)
}

const stateSentence = (verdict: StateVerdict): string =>
  verdict === 'expired'
    ? '这次登录放得太久了，请回到应用重新发起'
    : verdict === 'replayed'
      ? '这次登录已经被用过一次，请回到应用重新发起'
      : '这次登录的校验串不对，请回到应用重新发起'

/**
 * 端上那枚编号的规矩：清洗**只**走 `core` 的 `clean`（本仓唯一的清洗函数，不在这里再写一份），
 * 然后要"清洗没动过它"再加上字符集与长度两道界。
 *
 * 为什么"清洗动过就算拒"：`clean` 会去尖括号、trim、截断。截断后放行等于把"用户提交的值"
 * 换成"我们切出来的那截"编进签名，回跳时端上比对必然不等 —— 症状是登录永远回不来，
 * 而且 logcat 里读得出一个不属于任何人的编号。拒绝比这个好查得多。
 * 字符集固定成 base64url（`[A-Za-z0-9_-]`）：这一枚要原样进深链 fragment 与 `Location` 头，
 * 给它任何别的字符就是往日志里塞控制字符（这是"取值域"，不是第二份清洗）。
 */
function clientNonceFrom(req: Request): string | null {
  const raw = query(req, 'nonce')
  if (raw === null) return null
  const cleaned = clean(raw, CLIENT_NONCE_MAX)
  if (cleaned !== raw) return null
  if (cleaned.length < CLIENT_NONCE_MIN) return null
  return /^[A-Za-z0-9_-]+$/.test(cleaned) ? cleaned : null
}

export function createAuthNativeRouter(deps: AppDeps): Router {
  const r = Router()
  const now = deps.now ?? Date.now

  r.get('/start', (req, res) => {
    const origin = pickOrigin(req, deps.config.allowedOrigins)
    if (origin === null) {
      return void fail(req, res, 400, '这台服务没有把该来源列入 `ALLOWED_ORIGINS`，深链登录不可用', 'INVALID_ROW')
    }
    // 编号缺失就不签：这一跳签出去的 state 一旦不含编号，回跳时端上没有可比对的值，
    // 于是"别人账号的会话"也能把这台设备登上去（R-P3-W §2 的那个形状）。
    const clientNonce = clientNonceFrom(req)
    if (clientNonce === null) {
      return void fail(req, res, 400, '这次登录没有带上设备自己那枚编号（或那枚编号不合规矩），请回到应用重新发起', 'INVALID_ROW')
    }
    const state = signState(deps.config.jwtSecret, now(), clientNonce)
    const url = new URL('/authorize', deps.config.sso.publicBaseUrl)
    url.searchParams.set('client_id', deps.config.sso.clientId)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('redirect_uri', `${origin}/auth/native/callback`)
    url.searchParams.set('state', state)
    res.redirect(302, url.toString())
  })

  r.get('/callback', async (req, res) => {
    const raw = query(req, 'state')
    const verdict = verifyState(deps.config.jwtSecret, raw, now())
    if (verdict !== 'ok') return void fail(req, res, 400, stateSentence(verdict), 'INVALID_ROW')
    const code = clean(query(req, 'sso_code') ?? '', 200)
    if (!code) return void fail(req, res, 400, '认证中心没有把授权码交回来', 'INVALID_ROW')
    const origin = pickOrigin(req, deps.config.allowedOrigins)
    if (origin === null) {
      return void fail(req, res, 400, '这台服务没有把该来源列入 `ALLOWED_ORIGINS`，深链登录不可用', 'INVALID_ROW')
    }
    try {
      const identity = await exchangeSsoCode(deps.config, code)
      const user = upsertFromSso(deps.db, identity, now())
      // 与 `POST /api/sso/exchange` 的 android 分支同一套：platform 记 android，
      // 会话链与 refresh 的 60 天滚动都由 `issueSession` 负责。
      const sess = issueSession(deps.db, user.id, 'android', null, deps.config, now())
      touchDevicesSeen(deps.db, user.id, 'android', now())
      const access = signAccess(
        { uid: user.id, sid: sess.id, role: user.role, username: user.username },
        deps.config,
      )
      const fragment = new URLSearchParams({
        access_token: access,
        refresh_token: sess.refreshToken,
        expires_in: String(deps.config.accessTtlSeconds),
        // 回显的是**设备那枚编号**（`state` 这个名字留着，两条车道并回时它是同一个字段），
        // 不是那串签名：签名进设备没有意义，还会把一枚可重放凭据落进 logcat 与工具日志。
        // 取值来自已验签的 payload，不是 `req.query` —— 后者是外部输入面。
        state: clientNonceOf(raw ?? ''),
      })
      res.redirect(302, `${DEEP_LINK}#${fragment.toString()}`)
    } catch (e: unknown) {
      // SsoError 带的就是给用户看的那句中文（`services/sso-client.ts` 的口径），
      // 其它异常按"服务器自己的错"处理，两种都不许把 cause 原文吐到页面上。
      const sentence = e instanceof SsoError ? e.clientMessage : '服务器没能完成这次兑换，请稍后再试'
      fail(req, res, e instanceof SsoError ? e.status : 502, sentence, 'SERVER')
    }
  })

  return r
}
