// Task 12：HTTP 客户端 —— 413 底下两个子码的分流、401 续期一次、非 2xx 映射成 SyncApiError（映射表按 R20）。
//
// 网络全靠注入的 `fetchImpl`：core 不许碰宿主能力（这里只用全局 `fetch`/`Response` 的**类型**，
// 真 fetch 一次都不调），测试也不许碰真网络。
//
// 桩一律写成 `vi.fn<FetchLike>(...)`（R19 的显式类型参数形态）：`mock.calls` 因此是带参元组，
// 读参数只需要 `calls[0]!` 的非空断言。全文件零 `any`、零 `eslint-disable`。
import { describe, it, expect, vi } from 'vitest'
import { createHttpSyncApi, type FetchLike } from '../src/api/client.js'
import { SyncApiError } from '../src/sync/protocol.js'

/** JSON 响应体（2xx 与错误体同一个入口）：`Response` 由 DOM lib 提供类型，node 环境里是真 global。 */
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('createHttpSyncApi', () => {
  it('push 走 POST /api/sync/push，带 rows，返回服务器结构', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => json({ accepted: [], conflicts: [], rejected: [], server_now: 1, clock_skew: false }))
    const api = createHttpSyncApi({ fetchImpl, authToken: () => 'T' })
    const r = await api.push([{ table: 'tasks', row: { id: 'x' } }])
    expect(r.server_now).toBe(1)
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe('/api/sync/push')
    expect(init?.method).toBe('POST')
    // 头由客户端独占：Bearer 与 Content-Type 都在这一处生成（桌面/安卓走 Bearer）。
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer T', 'Content-Type': 'application/json' })
    // 缺省 same-origin：Web 同源够用，跨域的桌面/安卓端要显式传 `include`。
    expect(init?.credentials).toBe('same-origin')
    const sentBody: { rows: unknown[] } = JSON.parse(String(init?.body))
    expect(sentBody.rows).toHaveLength(1)
  })

  it('pull 走 GET /api/sync/pull?since=，baseUrl 与 credentials 由宿主说了算', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => json({ rows: [], next_rev: 7, has_more: false }))
    // 桌面/安卓端给绝对地址 + `include`（跨域才带上 cookie）；Web 两个都不传 = 同源相对路径。
    const api = createHttpSyncApi({ fetchImpl, baseUrl: 'https://api.example.com', credentials: 'include' })
    expect((await api.pull(7)).next_rev).toBe(7)
    expect(fetchImpl.mock.calls[0]![0]).toBe('https://api.example.com/api/sync/pull?since=7')
    const [, init] = fetchImpl.mock.calls[0]!
    expect(init?.method).toBe('GET')
    expect(init?.credentials).toBe('include')
    // 没有 token 就不该编一个空 Bearer 出来（Web 走 httpOnly cookie）；GET 也没 body 可声明类型。
    expect(init?.headers).toEqual({})
  })

  it('413 带 QUOTA_EXCEEDED 子码 → SyncApiError.code 保留，detail 原样带上（引擎要读 limit_kind）', async () => {
    const api = createHttpSyncApi({
      fetchImpl: vi.fn<FetchLike>(async () => json({ error: { code: 'QUOTA_EXCEEDED', message: '任务数量已达上限', limit_kind: 'tasks' } }, 413)),
    })
    // 同一个 413 底下藏着两种控制流：这一条不许被 status 推断成 BATCH_TOO_LARGE（否则引擎会原地重切批次）。
    await expect(api.push([])).rejects.toMatchObject({
      status: 413, code: 'QUOTA_EXCEEDED', message: '任务数量已达上限', detail: { limit_kind: 'tasks' },
    })
  })

  it('401 → 调 onUnauthorized 续期成功则重试一次，仍失败抛 AUTH_EXPIRED', async () => {
    const onUnauthorized = vi.fn(async (): Promise<boolean> => true)
    const fetchImpl = vi.fn<FetchLike>(async () => json({ error: { code: 'AUTH_EXPIRED' } }, 401))
    const api = createHttpSyncApi({ fetchImpl, onUnauthorized })
    // 一次 pull 只许敲两下门：续期成功之后重发一次，第二次还是 401 就大声失败（不许无限续期循环）。
    const e = await api.pull(0).catch((err: SyncApiError) => err)
    expect(e).toBeInstanceOf(SyncApiError)
    expect(e).toMatchObject({ status: 401, code: 'AUTH_EXPIRED', message: '会话已失效' })
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('401 + 续期返回 false → 只敲一下门，直接 AUTH_EXPIRED', async () => {
    const onUnauthorized = vi.fn(async (): Promise<boolean> => false)
    const fetchImpl = vi.fn<FetchLike>(async () => json({ error: { code: 'AUTH_EXPIRED' } }, 401))
    const api = createHttpSyncApi({ fetchImpl, onUnauthorized })
    await expect(api.pull(0)).rejects.toMatchObject({ status: 401, code: 'AUTH_EXPIRED', message: '会话已失效' })
    // 没有新 token 就重发，只会再拿一个 401：续期失败时一次都不许多发。
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('401 + 续期成功且第二次被收下 → 正常返回结构，不抛', async () => {
    const onUnauthorized = vi.fn(async (): Promise<boolean> => true)
    let calls = 0
    const fetchImpl = vi.fn<FetchLike>(async () => {
      calls++
      return calls === 1
        ? json({ error: { code: 'AUTH_EXPIRED' } }, 401)
        : json({ rows: [], next_rev: 9, has_more: false })
    })
    const api = createHttpSyncApi({ fetchImpl, onUnauthorized })
    // 重发的那一次走的是 `retry=false`：拿到 200 就把体原样交回去。
    expect((await api.pull(0)).next_rev).toBe(9)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  it('401 + 宿主的续期实现自己抛错 → 按"续期失败"处理，冒出来的仍是 SyncApiError', async () => {
    const onUnauthorized = vi.fn(async (): Promise<boolean> => { throw new Error('刷新令牌那一下请求炸了') })
    const fetchImpl = vi.fn<FetchLike>(async () => json({ error: { code: 'AUTH_EXPIRED' } }, 401))
    const api = createHttpSyncApi({ fetchImpl, onUnauthorized })
    // 让宿主的原生 Error 从这儿冒出去，引擎就只能走"非协议异常"那一支（"同步出现异常，正在重试"），
    // §6 失败分类表里的"重新登录"永远亮不起来。续期抛错 = 没续上，不是另一种故障。
    const e = await api.pull(0).catch((err: unknown) => err)
    expect(e).toBeInstanceOf(SyncApiError)
    expect(e).toMatchObject({ status: 401, code: 'AUTH_EXPIRED', message: '会话已失效' })
    // 也绝不因为"续期好像可能成功了"再多发一下：一次都不重发。
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('网络 reject → SyncApiError(0, SERVER, 无法连接服务器)，底层原因留在 cause 上', async () => {
    const reason = new TypeError('Failed to fetch')
    const api = createHttpSyncApi({ fetchImpl: vi.fn<FetchLike>(async () => { throw reason }) })
    // status 必须是 0：引擎按 `status === 0` 认"fetch 本身失败 = 真离线"，给真状态码就换了一套文案。
    await expect(api.pull(0)).rejects.toMatchObject({ status: 0, code: 'SERVER', message: '无法连接服务器' })
    // H4：包装成协议错误不许把底层原因弄丢 —— 排查时看的是 cause，不是那句给人看的中文。
    await expect(api.pull(0)).rejects.toMatchObject({ cause: reason })
  })

  it('5xx → SERVER 且保留中文 message', async () => {
    const api = createHttpSyncApi({
      fetchImpl: vi.fn<FetchLike>(async () => json({ error: { code: 'SERVER', message: '服务器繁忙，稍后自动重试' } }, 503)),
    })
    // status 非 0 的 SERVER 走"服务器繁忙"那一支；服务器给了文案就用它的，不覆盖。
    await expect(api.push([])).rejects.toMatchObject({ status: 503, code: 'SERVER', message: '服务器繁忙，稍后自动重试' })
  })

  it('非 JSON 响应体不炸，降级为通用中文提示', async () => {
    const api = createHttpSyncApi({ fetchImpl: vi.fn<FetchLike>(async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })) })
    // 网关那种 HTML 错误页：解析失败当没有体，只按 status 推断，绝不让 SyntaxError 冒到引擎里。
    await expect(api.pull(0)).rejects.toMatchObject({ status: 502, code: 'SERVER', message: '服务器繁忙，稍后自动重试' })
  })

  it('未知 4xx（404/405/406/408/409/429）→ SERVER + 那句中文（R20）', async () => {
    // 反向代理吐的 404 页根本没有 JSON 体：这正是 baseUrl 配错 / 路由不存在的现场，
    // 与用户的数据无关，所以不许冒充 INVALID_ROW（那是"永久墙 + 每轮最多 500 行 sync_log"）。
    for (const status of [404, 405, 406, 408, 409, 429] as const) {
      const api = createHttpSyncApi({
        fetchImpl: vi.fn<FetchLike>(async () => new Response('<html>网关错误页</html>', { status })),
      })
      await expect(api.pull(0)).rejects.toMatchObject({
        status, code: 'SERVER', message: '服务器无法处理该请求，请稍后重试',
      })
    }
  })

  it('400 / 422 才是 INVALID_ROW，缺省文案是"请求不被服务器接受"', async () => {
    for (const status of [400, 422] as const) {
      // 有错误体、但体里不带 code/message：两个缺省值都要落对。
      const api = createHttpSyncApi({ fetchImpl: vi.fn<FetchLike>(async () => json({}, status)) })
      await expect(api.push([])).rejects.toMatchObject({ status, code: 'INVALID_ROW', message: '请求不被服务器接受' })
    }
  })

  it('陌生 code 一律不透传：回落到按 status 推断（R19 补充用例）', async () => {
    const api = createHttpSyncApi({
      fetchImpl: vi.fn<FetchLike>(async () => json({ error: { code: 'WEIRD', message: '服务器自创的子码' } }, 413)),
    })
    // 服务器加子码时客户端不许把它当已知码使：413 底下陌生 code 落回 BATCH_TOO_LARGE。
    await expect(api.push([])).rejects.toMatchObject({ status: 413, code: 'BATCH_TOO_LARGE', message: '服务器自创的子码' })
    const other = createHttpSyncApi({
      fetchImpl: vi.fn<FetchLike>(async () => json({ error: { code: 'FUTURE_SUBCODE' } }, 404)),
    })
    // 另一半方向：404 底下的陌生码落回 SERVER（R20），不是 INVALID_ROW。
    await expect(other.pull(0)).rejects.toMatchObject({ status: 404, code: 'SERVER' })
  })
})

describe('根导出（Task 12 追加的两行）', () => {
  it('客户端与状态文案都从 @tupor/core 根入口可见', async () => {
    // 走动态 import：这条测的是"根 index 有没有 re-export"，顶层 import 拼错名字只会编译期炸，看不出可见性。
    const root = await import('../src/index.js')
    expect(typeof root.createHttpSyncApi).toBe('function')
    expect(root.BACKOFF_MS).toEqual([5_000, 10_000, 30_000, 60_000, 300_000])
    expect(root.STATUS_TEXT.busy).toBe('服务器繁忙，稍后自动重试')
  })
})
