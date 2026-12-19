// 同步协议的 HTTP 实现（spec §6 的传输层）：三端壳层都从这里拿 `SyncApi`，引擎（`sync/engine.ts`）
// 只管 push/pull 两个方法，其余全在本文件。
//
// 平台无关是第一约束：不 import 任何宿主能力，只用全局 `fetch`/`Response` 的**类型**
// （`tsconfig.base.json` 的 `lib.dom` 提供），真 `fetch` 走 `deps.fetchImpl` 注入 —— 所以测试
// 一次网络都不碰，桌面/安卓端也能塞自己的实现（带超时、带证书固定的那类）。
//
// 与引擎的三条不变量必须一直成立（`engine.ts:214-218` 靠它们分流文案）：
// ① fetch 本身失败 → `status: 0`（"真离线"），业务阻断一律带真实状态码；
// ② 413 底下的 `BATCH_TOO_LARGE`（重切批次）与 `QUOTA_EXCEEDED`（停手等配额窗口）各带各的码，
//    引擎按 `code` 分控制流，`rejected[].error` 那种自由中文文案永远不参与判断（H5）；
// ③ 只有 400/422 才送 `INVALID_ROW`，其余未知 4xx 一律 `SERVER`（R20）—— `blocked:'invalid'` 那面墙
//    是按这个码置起来的，也按它每行记一条 `sync_log`。
import {
  SyncApiError,
  type PullResponse, type PushErrorCode, type PushResponse, type SyncApi, type SyncRow,
} from '../sync/protocol.js'

/**
 * 依赖取结构化形状而不是 `typeof fetch`（R19）：后者带 `this: typeof globalThis` 与重载，
 * 测试里塞 `vi.fn()` 就得强转；这个形状测试侧零强转。
 */
export type FetchLike = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>

export interface HttpDeps {
  fetchImpl?: FetchLike
  /** 缺省空串 = 同源相对路径（Web）；桌面/安卓给 `https://api.example.com` 这类绝对地址。 */
  baseUrl?: string
  /** Web 同源用 `same-origin`；跨域桌面/安卓端要 `include` 才带上 cookie。 */
  credentials?: RequestCredentials
  /** 桌面/安卓走 Bearer；Web 走 httpOnly cookie，此处返回 null。 */
  authToken?: () => string | null
  /** 401 时敲一次：返回 true = 续期成功、允许重发一次（第二次仍 401 就大声失败，不再续期）；自己抛错按 false 处理。 */
  onUnauthorized?: () => Promise<boolean>
}

/** 已知的机器可读子码白名单：陌生 code 不许当已知码透传出去（服务器加子码是常态）。 */
const KNOWN_CODES: ReadonlySet<string> = new Set<PushErrorCode>(['BATCH_TOO_LARGE', 'QUOTA_EXCEEDED', 'INVALID_ROW', 'AUTH_EXPIRED', 'SERVER'])

/** 错误体是 `unknown`：只认 `{error:{code?,message?}}` 这一种形状，其余一律当没有。 */
function errorOf(body: unknown): { code?: unknown; message?: unknown } {
  if (typeof body !== 'object' || body === null) return {}
  const error = (body as { error?: unknown }).error
  if (typeof error !== 'object' || error === null) return {}
  return error as { code?: unknown; message?: unknown }
}

/** 空串与缺字段同等对待：没有内容就落到下面那句通用中文，别把 `""` 送进界面当文案。 */
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)

/**
 * R20 的映射表：缺省推断只认服务器**真的会发**的状态码。
 * 未知 4xx（404/405/406/408/409/429…）归 `SERVER` 而不是 `INVALID_ROW` —— 那种现场的真实原因是
 * baseUrl 配错或路由不存在，与用户的数据无关；归 `INVALID_ROW` 会让引擎置 `blocked:'invalid'`、
 * 给用户看"有数据不符合服务器规则"，并给一批最多 500 行各写一条 `sync_log`，而那面墙不会自己消失。
 * 归 `SERVER` 走 `BACKOFF_MS` 退避、不置 blocked、不逐行记账，最坏是每 5 分钟一次空转。
 */
const codeFrom = (status: number, body: unknown): PushErrorCode => {
  const code = str(errorOf(body).code)
  // 未知 code 不认：照 status 推断（引擎拿到陌生码会走错控制流，比走错文案严重）
  if (code && KNOWN_CODES.has(code)) return code as PushErrorCode
  return status === 401 ? 'AUTH_EXPIRED' : status === 413 ? 'BATCH_TOO_LARGE' : status === 400 || status === 422 ? 'INVALID_ROW' : 'SERVER'
}

/** 服务器给了中文就用服务器的（错误消息就是界面文案）；没给才按 status 兜一句。 */
const messageFrom = (status: number, body: unknown): string => {
  const m = str(errorOf(body).message)
  if (m) return m
  if (status === 401) return '会话已失效'
  if (status === 413) return '单次同步的数据量过大，已自动拆分'
  if (status === 400 || status === 422) return '请求不被服务器接受'
  if (status >= 500) return '服务器繁忙，稍后自动重试'
  return '服务器无法处理该请求，请稍后重试'
}

async function call<T>(deps: HttpDeps, path: string, init: RequestInit, retry = true): Promise<T> {
  const doFetch: FetchLike = deps.fetchImpl ?? fetch
  const base = deps.baseUrl ?? ''
  const token = deps.authToken?.() ?? null
  // 请求头由本函数独占：`init` 全部由下面的 `createHttpSyncApi` 就地构造，没有外部头要合并
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = `Bearer ${token}`
  if (init.body) headers['Content-Type'] = 'application/json'
  let res: Response
  try {
    res = await doFetch(base + path, { ...init, headers, credentials: deps.credentials ?? 'same-origin' })
  } catch (e) {
    // H4：包装不许把底层原因弄丢，`adapter.ts` 对 `AdapterError.cause` 是同一条要求。
    // status 必须是 0：引擎按它认"fetch 本身失败 = 真离线"，给真状态码就换了一套文案。
    throw new SyncApiError(0, 'SERVER', '无法连接服务器', undefined, { cause: e })
  }
  // 网关错误页那种非 JSON 体：解析失败就当没有体，只按 status 推断，绝不让 SyntaxError 冒进引擎。
  const body: unknown = await res.json().catch(() => null)
  if (res.status === 401 && retry && deps.onUnauthorized) {
    // 宿主的续期实现自己炸了（refresh 请求超时、token 存储读不到）不等于"续上了"：这里降级成 false，
    // 让下面那句 throw 照旧给 401/AUTH_EXPIRED。放它带着宿主的原生 Error 冒出去，引擎只能认成
    // "非协议异常"（"同步出现异常，正在重试"），§6 分类表里那句"重新登录"就永远亮不起来了。
    let renewed = false
    try {
      renewed = await deps.onUnauthorized()
    } catch {
      renewed = false // 抛错的原因归宿主的续期实现自己记：客户端没有留痕面，也不该有第二种错误类型
    }
    if (renewed) return call<T>(deps, path, init, false)
  }
  // detail 带的是原样的错误对象：引擎的配额文案读 `detail.limit_kind`（`engine.ts:281-286`）。
  if (!res.ok) throw new SyncApiError(res.status, codeFrom(res.status, body), messageFrom(res.status, body), errorOf(body))
  // 200 的体不做校验（也不许在这里加校验）：形状由 Task 19–21 的服务器契约保证，其中一条是
  // **服务器必须始终返回 JSON 体** —— 204 或空体都算违约：那样这里返回 null，引擎读
  // `res.accepted.length` 会抛 TypeError，那条路径已被 R18-2 收成 `kind='error'` 留痕 + 退避，
  // 不会静默，但也只是不静默而已。Task 19 起服务器时把这条义务一起继承过去。
  return body as T
}

export function createHttpSyncApi(deps: HttpDeps = {}): SyncApi {
  return {
    push(rows: SyncRow[]) {
      return call<PushResponse>(deps, '/api/sync/push', { method: 'POST', body: JSON.stringify({ rows }) })
    },
    pull(since: number) {
      return call<PullResponse>(deps, `/api/sync/pull?since=${encodeURIComponent(String(since))}`, { method: 'GET' })
    },
  }
}
