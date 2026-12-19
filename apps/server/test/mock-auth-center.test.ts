import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MOCK_USERS, startMockAuthCenter } from './helpers/mock-auth-center.js'

/**
 * Task 16 审查 C1 的落地用例。两件事：
 * ① 这个 mock 与测试跑在**同一个进程**里，所以它任何一条分支都不许抛到进程层 ——
 *    一句未捕获异常会带走整个 vitest worker，报告形态是"某个用例没跑完就退出"，
 *    排查的人会去改业务代码，而坏的是基座。
 * ② 它对真实认证中心的保真度此前只写在注释里（还引了一个本仓库读不到的上游行号），
 *    五条分支没有任何断言。Task 17 的登录用例会把这些分支当**已知正确的事实**来消费，
 *    所以顺序与一次性语义必须在这里钉成可红的东西。
 */
let mock: Awaited<ReturnType<typeof startMockAuthCenter>>
beforeEach(async () => { mock = await startMockAuthCenter({}) })
afterEach(async () => { await mock?.close() })

const token = (body: string, url = mock.url) =>
  fetch(`${url}/api/token`, { method: 'POST', body, headers: { 'content-type': 'application/json' } })
const good = (code: string) => JSON.stringify({ client_id: 'tupor-dev', client_secret: 'test-secret', code })

describe('mock 认证中心（Task 17 的对照面）', () => {
  it('正常兑换给 200 + user，role 原样带出（superadmin 不许被压成 user）', async () => {
    const r = await token(good(mock.codeFor('u_root')))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.user).toMatchObject({ id: '1', username: 'root', role: 'superadmin' })
    expect(body.access_token).toBeTruthy()
    expect(body.refresh_token, '真实中心不签 refresh token，mock 也不许多给').toBeUndefined()
  })

  it('同一个码重放第二次必须 400（一次性消费）', async () => {
    const code = mock.codeFor('u_alice')
    expect((await token(good(code))).status).toBe(200)
    expect((await token(good(code))).status, '授权码可重放 = 会话可被窃听后反复兑换').toBe(400)
  })

  it('禁用账号给 403，并且码同样被消费', async () => {
    const code = mock.codeFor('u_banned')
    const first = await token(good(code))
    expect(first.status).toBe(403)
    expect(((await first.json()).error ?? '').toString()).toMatch(/禁用/)
    expect((await token(good(code))).status, '403 之后同一个码还能再换，说明"一次性"只在成功路径成立').toBe(400)
  })

  it('凭据不符给 401，且这一步不作废码（顺序与真实中心一致：先验应用凭据再验码）', async () => {
    const code = mock.codeFor('u_alice')
    const bad = await token(JSON.stringify({ client_id: 'tupor-dev', client_secret: 'wrong', code }))
    expect(bad.status).toBe(401)
    expect((await token(good(code))).status, '没有 client_secret 的人本来就兑换不动，所以不该顺手烧掉用户的码').toBe(200)
  })

  it('认证中心短暂不可用（503）不消费授权码：重试必须能成', async () => {
    const m2 = await startMockAuthCenter({ failTokenTimes: 1 })
    const code = m2.codeFor('u_alice')
    expect((await token(good(code), m2.url)).status).toBe(503)
    expect((await token(good(code), m2.url)).status, '503 就把码吃掉，Task 17 的退避重试用例永远不可能成功').toBe(200)
    await m2.close()
  })

  /** R28-5 的基座能力扩展：`delayMs` 只挪"什么时候答"，不改变"答什么"。 */
  it('delayMs 旋钮：响应被真的推迟、内容不变，与 503 注入的顺序也不变', async () => {
    const m = await startMockAuthCenter({ delayMs: 300 })
    const t0 = Date.now()
    const r = await token(good(m.codeFor('u_alice')), m.url)
    const elapsed = Date.now() - t0
    expect(r.status).toBe(200)
    expect(((await r.json()) as { user: { id: string } }).user.id, '延迟不许改变响应内容').toBe('101')
    expect(elapsed, 'delayMs 不真的生效，Task 17 的超时分支（8 秒 abort）就构造不出来').toBeGreaterThanOrEqual(200)
    await m.close()

    const m2 = await startMockAuthCenter({ failTokenTimes: 1, delayMs: 120 })
    const code = m2.codeFor('u_alice')
    expect((await token(good(code), m2.url)).status).toBe(503)
    expect((await token(good(code), m2.url)).status, '延迟之后 503 依旧不消费授权码').toBe(200)
    await m2.close()
  }, 15_000)

  it('畸形 JSON 只回错误码，不许把宿主进程打死', async () => {
    for (const body of ['{这不是 JSON', '', '[1,2,3]', '"字符串"', 'null']) {
      const r = await token(body)
      expect(r.status, `负载：${body || '<空>'}`).toBeLessThan(500)
      expect(await r.json(), `负载：${body || '<空>'} 也要给 {error}`).toHaveProperty('error')
    }
    // 关键在这句：上面任何一条把异常漏到进程层，这里就读不到计数。
    expect(mock.calls(), '进程必须还活着').toBeGreaterThan(0)
  })

  it('未注册的 userKey 给 400，不是 TypeError 读 undefined', async () => {
    const r = await token(good(mock.codeFor('u_ghost')))
    expect(r.status, 'USERS[userKey] 是 undefined 时读 .disabled 会直接抛').toBe(400)
    expect((await token(good(mock.codeFor('u_alice')))).status, '一次坏输入不许把后面的用例带下水').toBe(200)
  })

  it('未知路径与 GET 一律 404，且不计进 calls()', async () => {
    expect((await fetch(`${mock.url}/api/other`)).status).toBe(404)
    expect((await fetch(`${mock.url}/api/token`)).status, 'GET 也算方法不符').toBe(404)
    expect(mock.calls()).toBe(0)
  })

  /**
   * e2e 的现场发码端点（`mintEndpoint`）。这两条钉的是同一件事的两面：
   * ① 缺省关着 —— 上面那条「未知路径一律 404」的契约不许因为加了个测试用端点就漂掉；
   * ② 开着才发，而且发出来的是**真码**（能兑换、只兑换得了一次）。
   *
   * 为什么要有这个端点而不是"启动时预发一批码交给 env"：Playwright 在一条用例失败之后会换新的
   * worker 进程跑下一条，env 里那份批次数组对新进程是同一份快照，它从末尾领到的正是上一个进程
   * 已经兑换掉的码 —— 于是 400「授权码无效或已过期」把一条红放大成十几条红（实跑 pid 49540 → 31112
   * 复现过）。码由持有它的一方在要用的那一刻发，跨进程就没有"谁用过哪一枚"。
   */
  it('mintEndpoint 缺省关着：/api/mock/new-code 与未知路径同罪（404），不碰兑换计数', async () => {
    const r = await fetch(`${mock.url}/api/mock/new-code?user=u_alice`, { method: 'POST' })
    expect(r.status, '这个端点是 e2e 专用的，默认形状必须还是 404').toBe(404)
    expect(mock.calls(), '发码不是兑换，一次都不该计进 calls()').toBe(0)
  })

  it('mintEndpoint 开着：发出来的码真的能兑换一次，第二次 400', async () => {
    const m = await startMockAuthCenter({ mintEndpoint: true })
    const res = await fetch(`${m.url}/api/mock/new-code?user=u_alice`, { method: 'POST' })
    expect(res.status).toBe(200)
    const code = ((await res.json()) as { code: string }).code
    expect(code).toMatch(/^code-/)
    expect((await token(good(code), m.url)).status).toBe(200)
    expect((await token(good(code), m.url)).status, '现场发的码也必须是一次性的').toBe(400)
    expect(m.calls(), '两条 mint 不许计进兑换计数').toBe(2)
    const bad = await fetch(`${m.url}/api/mock/new-code?user=u_ghost`, { method: 'POST' })
    expect(bad.status, '未注册的 userKey 只能是一个错误码，不能是读 undefined 抛出去的 500').toBe(400)
    expect(((await bad.json()) as { error: string }).error).toMatch(/未注册/)
    const noUser = await fetch(`${m.url}/api/mock/new-code`, { method: 'POST' })
    expect(noUser.status).toBe(400)
    const getish = await fetch(`${m.url}/api/mock/new-code?user=u_alice`)
    expect(getish.status, 'GET 一样不认：只有 POST 才发码').toBe(404)
    await m.close()
  })

  it('MOCK_USERS 暴露的三个夹具账号正是上面断言用到的那三个', () => {
    expect(Object.keys(MOCK_USERS)).toEqual(['u_alice', 'u_root', 'u_banned'])
  })
})
