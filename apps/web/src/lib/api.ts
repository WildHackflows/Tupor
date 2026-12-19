import { createHttpSyncApi, SYNCED_TABLES, type HttpDeps, type SyncedTable, type SyncApi } from '@tupor/core'
import { API_BASE } from '../env.js'
import { peekAccess } from './secure-store.js'

/**
 * 服务端 HTTP 边界（登录链路与清空回收站）。同步协议本身走 `@tupor/core` 的 `createHttpSyncApi`，
 * 这里只补它不管的那几条：`/api/sso`、`/api/auth`、`/api/me`、`/api/trash`。
 *
 * 返回体一律 `unknown`（R33-3）：本层不给调用方「形状靠猜」的余地 —— 取值必须过运行时守卫
 * （`isMeUser` / `isPurgeResult` / `isTimezoneAck` / `serverMessage`）。服务器给的中文**可以**
 * 当界面文案显示，但**永远不许**参与控制流（H5）：控制流只认 `status` 与守卫认下来的形状。
 */

export interface ApiInit {
  method?: string
  body?: unknown
}

export interface ApiResult {
  status: number
  body: unknown
}

/**
 * 同步 API 的唯一装配点：**续期只有这一个点**（R33-6）。
 *
 * `createHttpSyncApi` 的 `onUnauthorized`（`packages/core/src/api/client.ts`）已经是带重发的续期：
 * 成功就重发一次、第二次仍 401 就大声失败，宿主自己抛错降级成 false。再给引擎挂
 * `engine.onAuthExpired` 等于一次 401 打两发 `/api/auth/refresh`：第二发会让引擎手上那枚 AT 被第二次
 * 轮转作废，重发必再 401，`authRetried` 用尽之后换来 `needsRelogin` —— 用户明明在线却被弹去登录。
 * 续期失败时这里抛的是 `SyncApiError(401, 'AUTH_EXPIRED')`，引擎的 401 分支照样会把 `needsRelogin` 置上。
 *
 * `deps` 是测试注入点（真 `SyncEngine` 的用例要拿 `fetchImpl` 喂 401），生产调用方只给
 * `baseUrl` 与 `authToken` 那两枚（原生支路）。这里的依赖类型**直接取 core 的那一个**：
 * 在这一层再抄一份字段清单就是第二份真相 —— 上一版就是这么漏掉了 `authToken`，
 * 于是 `wire.ts` 传下来的凭据被静默丢掉，原生模式"登录过了而每个请求都 401"。
 */
export function makeSyncApi(
  onUnauthorized: () => Promise<boolean>,
  deps: Omit<HttpDeps, 'onUnauthorized'> = {},
): SyncApi {
  return createHttpSyncApi({ ...deps, onUnauthorized })
}

/**
 * 登录链路的薄薄一层。
 *
 * `body: null` 而不是 `undefined`：`tsconfig.base.json` 开了 `exactOptionalPropertyTypes`，
 * 可选属性上不许显式赋 `undefined`；而 GET 不带体本来就是 `null`，语义一致。
 * 传输失败（fetch 本身拒绝）照旧往外抛 —— 调用方是登出/清空回收站这种「必须告诉用户没成」的场合，
 * 在这里化妆成 200 会把失败变成假成功。
 *
 * **两条原生支路的差别就在这一层，不在各个调用点**（P3 批4）：
 * - `API_BASE` 空 = 同源相对路径（Web）；非空 = 绝对地址（apk 的文档 Origin 是 `https://localhost`，
 *   相对路径打不到服务器）。
 * - `Authorization` 只在**手上真有 token** 时带：Web 分支从头到尾读不到凭据（httpOnly cookie），
 *   `peekAccess()` 永远是 null，所以这里不需要一条 `if (isNative)` 的分支 —— 少一处真相。
 * 这两条与 `packages/core/src/api/client.ts` 的 `baseUrl` / `authToken` 是同一个形状，
 * 同步协议那一半在 `makeSyncApi` 的调用点接上（`lib/wire.ts`）。
 */
export async function api(path: string, init: ApiInit = {}): Promise<ApiResult> {
  const withBody = init.body !== undefined
  const token = peekAccess()
  const headers: Record<string, string> = {}
  if (withBody) headers['content-type'] = 'application/json'
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(API_BASE + path, {
    method: init.method ?? 'GET',
    credentials: 'same-origin',
    headers,
    body: withBody ? JSON.stringify(init.body) : null,
  })
  // 网关错误页那种非 JSON 体：解析失败就当没有体，只认 status 与守卫，绝不让 SyntaxError 冒进控制流。
  const body: unknown = await res.json().catch(() => null)
  return { status: res.status, body }
}

const asRecord = (v: unknown): Record<string, unknown> =>
  (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {})

/** 服务器错误体的唯一形状 `{error:{code?,message?}}`；缺 message 与非空串同等对待，别把 `""` 送进界面。 */
export function serverMessage(body: unknown): string | null {
  const error = asRecord(body)['error']
  const message = asRecord(error)['message']
  return typeof message === 'string' && message.length > 0 ? message : null
}

/** 同理只认 `code`：调用方按码分支（客户端按码，界面按文案），陌生形状一律 null。 */
export function serverCode(body: unknown): string | null {
  const code = asRecord(asRecord(body)['error'])['code']
  return typeof code === 'string' && code.length > 0 ? code : null
}

/** `POST /api/trash/purge` → `{ok:true, removed:number}`（权威形状，R30-6 要求把这个计数用掉）。 */
export function isPurgeResult(v: unknown): v is { ok: true; removed: number } {
  const o = asRecord(v)
  return o['ok'] === true && typeof o['removed'] === 'number' && Number.isInteger(o['removed']) && o['removed'] >= 0
}

/** `PATCH /api/me` → `{ok:true, timezone}`；服务器回声的时区才是最终值，不用本地拼的那一份。 */
export function isTimezoneAck(v: unknown): v is { ok: true; timezone: string } {
  const o = asRecord(v)
  return o['ok'] === true && typeof o['timezone'] === 'string' && o['timezone'].length > 0
}

/**
 * `GET /api/trash` → `{rows:[{table,row}]}`（Task 20 的 `listTrash`，服务器侧已按 `deleted_at` 倒序）。
 * 这里只认到"哪张表的哪一格"这一层：清空回收站要拿它当**权威名单**，
 * 因为「服务器回收站里躺着的那些」与「本地看起来是墓碑的那些」并不相同 ——
 * 本地删了还没推上去的那一行，服务器根本不知道它存在。
 */
export function isTrashList(v: unknown): v is { rows: Array<{ table: SyncedTable; row: { id: string } }> } {
  const rows = asRecord(v)['rows']
  if (!Array.isArray(rows)) return false
  return rows.every((entry) => {
    const o = asRecord(entry)
    const table = o['table']
    return typeof table === 'string' && (SYNCED_TABLES as readonly string[]).includes(table)
      && typeof asRecord(o['row'])['id'] === 'string'
  })
}
