import { randomBytes } from 'node:crypto'

/**
 * `tupor://` 的接收与校验（计划 Task 9），外加"哪些远程 URL 允许被丢给系统浏览器"那道名单。
 *
 * 纯函数、不碰 Electron：交接的每一次形状错误都必须在 Node 层就能红
 * —— 真机上的症状只是"点了登录，应用什么也没发生"，那种缺陷没人能从 GUI 里查出来。
 *
 * ## 与 web/core 的关系（2026-11 并流）
 *
 * 解析与编号的**语义**只有一份，住在 `packages/core/src/deeplink.ts`；但桌面主进程在运行态
 * **不能** import `@tupor/core`（根入口在开发态解析到 `.ts`，Electron 的 Node ESM 加载器读不了，
 * spec §2 M18 实测报 `Cannot find module '…/packages/core/src/columns.js'`）。
 * 所以这里保留一份实现，并由 `test/deeplink-parity.test.ts` 拿同一组语料逐项对账：
 * 两边一旦漂了，`npm run test:desktop` 先红，而不是等到某台机器上"点了登录没反应"。
 *
 * ## 为什么不用 `new URL` 判路由
 *
 * 非特殊 scheme 在旧 WebView 与新引擎里解析结果相反（Chrome 113 给 host=''、Chrome 153 给 host='auth'）。
 * 桌面主进程这一侧其实只有 Node 一种实现，但"三端同一份形状"这条纪律要求解析规则不因宿主而变，
 * 所以照旧按字符串手工拆：`#` 之前是路由、之后是片段。
 */

const TASK_PREFIX = 'tupor://task/'
export const DEEP_LINK_BAD = '这条登录回跳读不出凭据'

export interface AuthHandoff {
  access: string
  refresh: string
  expiresIn: number
}

export type ParsedLink =
  | { kind: 'auth'; handoff: AuthHandoff; clientNonce: string }
  | { kind: 'task'; taskId: string }
  | { kind: 'reject'; reason: string }

/** 16 字节 → base64url 22 个字符，落在服务器 `CLIENT_NONCE_MIN..MAX` 之间。 */
export function newClientNonce(): string {
  return randomBytes(16).toString('base64url')
}

/**
 * 定长比较 + "没发起过登录就永远为假"。
 * `expected` 为空时返回 false 是这一格的全部价值：漏了它，任何页面都能把一份别人的会话塞进这台机器。
 */
export function nonceMatches(got: string, expected: string | null | undefined): boolean {
  if (expected === undefined || expected === null || expected === '') return false
  const a = Buffer.from(got, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  const n = Math.max(a.length, b.length)
  let diff = a.length ^ b.length
  for (let i = 0; i < n; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

/** 发起那一跳的地址：`<apiBase>/auth/native/start?nonce=<设备编号>`（与 core 的同名函数同一形状）。 */
export function startLoginUrl(apiBase: string, nonce: string): string {
  return `${apiBase.replace(/\/+$/, '')}/auth/native/start?nonce=${nonce}`
}

/** 一条深链的唯一解析口：登录回跳与任务跳转共用这一次手工拆。 */
export function parseDeepLink(raw: string): ParsedLink {
  const hashAt = raw.indexOf('#')
  const head = hashAt === -1 ? raw : raw.slice(0, hashAt)
  if (head.startsWith(TASK_PREFIX)) {
    const seg = head.slice(TASK_PREFIX.length)
    const id = seg.endsWith('/') ? seg.slice(0, -1) : seg
    if (id === '' || id.includes('/') || id.includes('?')) return { kind: 'reject', reason: DEEP_LINK_BAD }
    return { kind: 'task', taskId: id }
  }
  if (!/^tupor:\/\/auth\/?$/.test(head)) return { kind: 'reject', reason: DEEP_LINK_BAD }
  const q = new URLSearchParams(hashAt === -1 ? '' : raw.slice(hashAt + 1))
  const access = q.get('access_token')
  const refresh = q.get('refresh_token')
  if (!access || !refresh) return { kind: 'reject', reason: DEEP_LINK_BAD }
  const exp = Number(q.get('expires_in'))
  return {
    kind: 'auth',
    handoff: { access, refresh, expiresIn: Number.isFinite(exp) && exp > 0 ? exp : 0 },
    clientNonce: q.get('state') ?? '',
  }
}

export interface ExternalAllowlist {
  /** 认证中心 origin（`VITE_SSO_BASE` 那一个）。 */
  ssoBase: string
  /** 部署站 origin（壳层参数 `--tupor-web-origin=` 带进来的那一个）。 */
  webOrigin: string
}

/**
 * 窗口里任何一跳想离开 `app://tupor`，只有这两种可能被放行到系统浏览器：
 * 认证中心的 `/authorize`，与部署站的 `/auth/native/start`。其余一律拦下——
 * spec §8.2 那句"不加载远程 URL"不是靠自觉，是靠这张名单。
 */
export function isAllowedExternal(href: string, allow: ExternalAllowlist): boolean {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
  let sso: URL
  let site: URL
  try {
    sso = new URL(allow.ssoBase)
    site = new URL(allow.webOrigin)
  } catch {
    return false
  }
  if (url.origin === sso.origin && url.pathname === '/authorize') return true
  if (url.origin === site.origin && url.pathname === '/auth/native/start') return true
  return false
}

/** 从 argv 里找出那一条深链（`second-instance` 与冷启动两条通路共用这一个口）。 */
export function findSchemeArg(argv: readonly string[]): string | null {
  return argv.find((a) => a.startsWith('tupor://')) ?? null
}
