import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'

/**
 * P3 批2（spec §7.2 / §12 第一条）—— 订阅与设备注册这四个入口，是服务器**第一次**往外发消息的地方。
 *
 * 每条断言点名的不变量与受害者：
 *
 * 1. 「`endpoint` 必须是 https，长度有顶，host 非空，且**不许是 IP 字面量**」—— 不变量：服务器会
 *    主动 POST 到这一个字符串，所以它是本仓唯一一个"客户端能指定服务器去哪打一拳"的入口。
 *    受害者：不校验就是一个标准 SSRF 靶子 —— `http://169.254.169.254/`（云元数据）、`file://`、
 *    `gopher://`、内网 `http://10.0.0.5:8000/` 都能借我们的进程走一跳。这一格被摘掉必须红（变异 M1）。
 * 2. 「`http://127.0.0.1` / `localhost` / `[::1]` 只在**非生产**放行」—— 不变量：测试夹具与生产
 *    白名单不是同一份。受害者：把这条判断反着写（或让它在生产也生效），线上就能把订阅地址指到
 *    宿主机的回环端口上（容器里那台 nginx、邻居的调试服务）。
 * 3. 「每用户 20 条订阅、50 台设备，超限 409 + 中文」—— 不变量：注册面必须有顶。
 *    受害者：没有顶的话一次脚本化登录能塞进任意多条 endpoint，而 dispatcher 每条都要发一发出去。
 * 4. 「越权按 404，不按 403」—— 不变量：归属过滤在仓库层的 `WHERE user_id = ?` 里，结构性注入。
 *    受害者：403 是在告诉探测者"这个 id 存在，只是不是你的"；404 才是"我这里没有这个东西"。
 * 5. 「unsubscribe 幂等：删不到也回 ok」—— 不变量：端上不必重试。
 *    受害者：让"没删到"变成 404，前端就会在一个已经不存在的订阅上反复重试。
 * 6. 「`devices` 与 `users.push_opt_in` 第一次有了写者，而打点**不多发一次客户端调用**」。
 *    受害者：为打点新开一个前端调用 = 每次开应用多一跳网络；把总开关做成界面参数 = 关掉之后还在发。
 */

/**
 * 一台 mock 认证中心 + 一台共享服务器。side stack（`up()` 出来的那几台）**共用同一个 mock**：
 * 授权码是一次性的、由 mock 记账，所以"每台服务器自己起一个 mock"会让 `codeFor()` 与服务器指的
 * 那台不是同一台，登录当场 400；共用一台既省进程也顺手证明多服务器读同一个认证中心没串味。
 */
let mock: Awaited<ReturnType<typeof startMockAuthCenter>>
let srv: TestServer

const ALICE = '101'

const p256dh = (): string => {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' })
  return Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x as string, 'base64'), Buffer.from(jwk.y as string, 'base64')]).toString('base64url')
}
/** 浏览器 `PushSubscription.toJSON()` 交出来的那两枚：p256dh 65 字节未压缩点、auth 16 字节。 */
const KEYS = () => ({ p256dh: p256dh(), auth: randomBytes(16).toString('base64url') })
const sub = (n: number): string => `https://push.example.invalid/push/${String(n)}`

const up = (over: { allowedOrigins?: string[]; rateLimit?: { sso: number; general: number } } = {}): Promise<TestServer> =>
  startTestServer({ ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret', ...over })

beforeAll(async () => {
  mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
  srv = await up()
  await srv.login(mock.codeFor('u_alice'))
})

afterEach(async () => {
  // 用例之间清空注册面：上限那一族用例数的是"当前有几条"，留 residue 会让下一条红在错误的原因上。
  srv.db.prepare(`DELETE FROM push_subscriptions`).run()
  srv.db.prepare(`DELETE FROM devices`).run()
  srv.db.prepare(`UPDATE users SET push_opt_in = 0`).run()
})

afterAll(async () => {
  await Promise.all([srv?.close(), mock?.close()])
})

const rows = (table: string) => srv.db.prepare<[], Record<string, unknown>>(`SELECT * FROM ${table}`).all()
const subscribe = (endpoint: string, keys = KEYS()) =>
  srv.fetchJson('/api/push/subscribe', { method: 'POST', body: { endpoint, keys } })

describe('POST /api/push/subscribe', () => {
  it('正常订阅 → 200，并且同一 (user, endpoint) 两次只落一行（幂等 upsert）', async () => {
    const first = await subscribe(sub(1))
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    const second = await subscribe(sub(1))
    expect(second.status).toBe(200)
    expect(rows('push_subscriptions'), '浏览器每次打开应用都会重新订阅一次，多一行就是给同一个人发两遍').toHaveLength(1)
    expect(second.body.id, '重订阅要认得还是那一行').toBe(first.body.id)
    // 换一个 endpoint 必须能再订一条（同一账号在多台机器上各有一条订阅）。
    expect((await subscribe(sub(2))).status).toBe(200)
    expect(rows('push_subscriptions')).toHaveLength(2)
  })

  it('未登录一律 401 + AUTH_EXPIRED，且库里一行都不留', async () => {
    const bare = await up()
    try {
      const r = await bare.fetchJson('/api/push/subscribe', { method: 'POST', body: { endpoint: sub(3), keys: KEYS() } })
      expect(r.status).toBe(401)
      expect(r.body.error.code).toBe('AUTH_EXPIRED')
      expect(bare.db.prepare<[], { c: number }>('SELECT COUNT(*) c FROM push_subscriptions').get()?.c).toBe(0)
    } finally {
      await bare.close()
    }
  })

  it('endpoint 不是 https / 是 IP 字面量 / 带凭据段 / 超长 → 400 中文，而且一条都不入库（SSRF 门口）', async () => {
    const hostile = [
      'http://evil.test/push/1',                      // 明文 http：生产与测试都不收
      'file:///etc/passwd',                            // spec §12 点名要拒
      'gopher://127.0.0.1:11211/',                     // 同上
      'https://169.254.169.254/latest/meta-data/',     // 云元数据：它是 https，所以 scheme 闸门拦不住，靠 IP 字面量那一格
      'https://127.0.0.1:6379/',                       // 本机 Redis 那一类
      'https://10.0.0.5:8000/push',                    // 内网
      'https://[::1]:9200/',                           // IPv6 字面量回环
      'https://user:pass@push.example.invalid/x',      // userinfo 段：不同解析器会读出不同的 host
      'https://',                                      // host 空
      'not-a-url',
      `https://push.example.invalid/${'x'.repeat(2_100)}`, // 超长（上界 2048）
    ]
    for (const endpoint of hostile) {
      const r = await subscribe(endpoint)
      expect(r.status, endpoint).toBe(400)
      expect(r.body.error.code, endpoint).toBe('INVALID_ROW')
      expect(/[一-龥]/.test(String(r.body.error.message)), `${endpoint} 的拒绝理由必须中文：${String(r.body.error.message)}`).toBe(true)
    }
    expect(rows('push_subscriptions'), '被拒的订阅绝不许落库（落了就等于下一轮真往它发消息）').toHaveLength(0)
  })

  it('测试白名单只在非生产生效：同一串 http://127.0.0.1 在 dev/test 收、在生产 400', async () => {
    for (const loopback of ['http://127.0.0.1:9/push/a', 'http://localhost:9/push/a', 'http://[::1]:9/push/a']) {
      expect((await subscribe(loopback)).status, `${loopback} 在 NODE_ENV=test 下应当收（假 endpoint 靠它）`).toBe(200)
    }
    const prod = await up({ rateLimit: { sso: 1_000, general: 1_000 } })
    try {
      await prod.login(mock.codeFor('u_alice'))
      expect(prod.config.env, '前置条件：这一台是生产形状').toBe('production')
      for (const loopback of ['http://127.0.0.1:9/push/a', 'http://localhost:9/push/a']) {
        const r = await prod.fetchJson('/api/push/subscribe', { method: 'POST', body: { endpoint: loopback, keys: KEYS() } })
        expect(r.status, `${loopback} 在生产必须 400（测试白名单在 NODE_ENV=production 不生效）`).toBe(400)
      }
      expect(prod.db.prepare<[], { c: number }>('SELECT COUNT(*) c FROM push_subscriptions').get()?.c).toBe(0)
    } finally {
      await prod.close()
    }
  })

  it('keys 形态不过也 400：p256dh 必须是 65 字节未压缩点，auth 至少 16 字节', async () => {
    const good = KEYS()
    for (const keys of [
      {},
      { p256dh: good.p256dh },
      { p256dh: 'AAAA', auth: good.auth },
      { p256dh: Buffer.concat([Buffer.from([0x02]), Buffer.from(good.p256dh, 'base64url').subarray(1, 33)]).toString('base64url'), auth: good.auth },
      { p256dh: good.p256dh, auth: 'short' },
    ]) {
      const r = await srv.fetchJson('/api/push/subscribe', { method: 'POST', body: { endpoint: sub(9), keys } })
      expect(r.status, JSON.stringify(keys)).toBe(400)
    }
    expect(rows('push_subscriptions')).toHaveLength(0)
  })

  it('第 21 条订阅 409 + 中文（每用户上限 20），已有的 20 条不受影响', async () => {
    for (let i = 0; i < 20; i++) expect((await subscribe(sub(i + 100))).status, `第 ${String(i + 1)} 条应当收`).toBe(200)
    expect(rows('push_subscriptions')).toHaveLength(20)
    const over = await subscribe(sub(999))
    expect(over.status, '第 21 条必须被挡住：dispatcher 会对每条订阅各发一 POST').toBe(409)
    expect(/[一-龥]/.test(String(over.body.error.message))).toBe(true)
    expect(rows('push_subscriptions')).toHaveLength(20)
    // 换成别人的账号订同一条 endpoint 不算"挤掉"我那一行（归属由 user_id 分开）。
    const other = await up()
    try {
      await other.login(mock.codeFor('u_root'))
      expect((await other.fetchJson('/api/push/subscribe', { method: 'POST', body: { endpoint: sub(999), keys: KEYS() } })).status).toBe(200)
    } finally {
      await other.close()
    }
  })

  it('订阅端点有自己的一档小限流：第 11 发 429，而它不吃 /api/* 那 120 次的预算', async () => {
    // 生产形状（pushLimiters 的 10 次/小时只在 production 生效；非生产放宽 100 倍，那一格在
    // `security.test.ts` 的桶隔离用例里同样成立）。
    const tight = await up({ rateLimit: { sso: 1_000, general: 1_000 } })
    try {
      await tight.login(mock.codeFor('u_alice'))
      const codes: number[] = []
      for (let i = 0; i < 12; i++) codes.push((await tight.fetchJson('/api/push/subscribe', { method: 'POST', body: { endpoint: sub(i + 1), keys: KEYS() } })).status)
      expect(codes.slice(0, 10), `前 10 发应当在阈值之内：${JSON.stringify(codes)}`).toEqual(Array.from({ length: 10 }, () => 200))
      expect(codes[10], '订阅会引发外发动作，所以它单独一档；让它继续吃 general 就等于拿 120 次刷满 20 个槽位').toBe(429)
      expect(codes[11]).toBe(429)
      // 阳性对照：general 那一档确实没被它挤爆（/api/me 连着打仍然 200）。
      expect((await tight.fetchJson('/api/me')).status, '订阅落的是 push 桶，不是 general 桶').toBe(200)
      const blocked = await tight.fetchJson('/api/push/subscribe', { method: 'POST', body: { endpoint: sub(500), keys: KEYS() } })
      expect(/[一-龥]/.test(String(blocked.body.error.message)), '限流那句也要中文').toBe(true)
    } finally {
      await tight.close()
    }
  })
})

describe('POST /api/push/unsubscribe', () => {
  it('删得掉就删，删不掉（没订过 / 已经删了）一律回 ok：端上不必重试', async () => {
    expect((await subscribe(sub(1))).status).toBe(200)
    const first = await srv.fetchJson('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub(1) } })
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect(rows('push_subscriptions')).toHaveLength(0)
    const again = await srv.fetchJson('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub(1) } })
    expect(again.status, '重复取消订阅必须是幂等的 200').toBe(200)
    const never = await srv.fetchJson('/api/push/unsubscribe', { method: 'POST', body: { endpoint: 'https://push.example.invalid/push/nope' } })
    expect(never.status).toBe(200)
  })

  it('按 id 取消别人的订阅 → 404（不是 403），而且别人的那一行原样还在', async () => {
    expect((await subscribe(sub(1))).status).toBe(200)
    const mine = String((rows('push_subscriptions')[0] as { id: string }).id)
    const attacker = await up()
    try {
      await attacker.login(mock.codeFor('u_root'))
      const r = await attacker.fetchJson('/api/push/unsubscribe', { method: 'POST', body: { id: mine } })
      expect(r.status, '越权按 404：403 等于告诉探测者"这个 id 存在，只是不是你的"').toBe(404)
      expect(r.body.error.code).toBe('SERVER')
      expect(/[一-龥]/.test(String(r.body.error.message))).toBe(true)
      expect(srv.db.prepare<[string], { c: number }>('SELECT COUNT(*) c FROM push_subscriptions WHERE id = ?').get(mine)?.c,
        '别人的订阅按 id 删不掉：归属过滤在仓库层的 WHERE 里，不在各 handler 的自觉里').toBe(1)
      // 反过来：自己按 id 删得掉（证明上面那个 404 不是因为"id 这一路根本没实现"）。
      expect((await srv.fetchJson('/api/push/unsubscribe', { method: 'POST', body: { id: mine } })).status).toBe(200)
    } finally {
      await attacker.close()
    }
  })
})

describe('POST /api/devices（这张表今天零 INSERT，本期第一次有写者）', () => {
  it('注册一台设备 → 200；同 push_token 再注册只落一行', async () => {
    const r = await srv.fetchJson('/api/devices', { method: 'POST', body: { platform: 'android', push_token: 'vendor-token-1', app_version: '0.1.0' } })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(rows('devices')).toHaveLength(1)
    expect((await srv.fetchJson('/api/devices', { method: 'POST', body: { platform: 'android', push_token: 'vendor-token-1', app_version: '0.2.0' } })).status).toBe(200)
    expect(rows('devices'), '同一台设备重复注册不许长出第二行：设备清单会变成两倍').toHaveLength(1)
    expect((rows('devices')[0] as { app_version: string }).app_version).toBe('0.2.0')
  })

  it('platform 只认 web/windows/android，其余 400 中文；缺 push_token 也照样能登记', async () => {
    for (const platform of ['iphone', 'ANDROID', '', 'symbian', 42]) {
      const r = await srv.fetchJson('/api/devices', { method: 'POST', body: { platform } })
      expect(r.status, JSON.stringify(platform)).toBe(400)
      expect(/[一-龥]/.test(String(r.body.error.message))).toBe(true)
    }
    expect(rows('devices')).toHaveLength(0)
    expect((await srv.fetchJson('/api/devices', { method: 'POST', body: { platform: 'web' } })).status, 'Web 端没有 push_token，但也该登记得上一台设备').toBe(200)
  })

  it('第 51 台设备 409 + 中文（每用户上限 50）', async () => {
    for (let i = 0; i < 50; i++) {
      const r = await srv.fetchJson('/api/devices', { method: 'POST', body: { platform: 'android', push_token: `tok-${String(i)}`, app_version: '0.1.0' } })
      expect(r.status, `第 ${String(i + 1)} 台应当收`).toBe(200)
    }
    expect(rows('devices')).toHaveLength(50)
    const over = await srv.fetchJson('/api/devices', { method: 'POST', body: { platform: 'android', push_token: 'tok-overflow', app_version: '0.1.0' } })
    expect(over.status).toBe(409)
    expect(/[一-龥]/.test(String(over.body.error.message))).toBe(true)
    expect(rows('devices')).toHaveLength(50)
  })

  it('登录与 refresh 顺带打点 last_seen_at：不为它多发一次客户端调用，也不凭空造设备行', async () => {
    const one = await up()
    try {
      await one.login(mock.codeFor('u_alice'))
      expect(one.db.prepare<[], { c: number }>('SELECT COUNT(*) c FROM devices').get()?.c,
        '登录本身不注册设备：设备是 POST /api/devices 登记的那一台').toBe(0)
      const seeded = one.db.prepare(`INSERT INTO devices (id, user_id, platform, push_token, app_version, last_seen_at) VALUES ('d1', ?, 'web', NULL, '0.1.0', 1000)`).run(ALICE)
      expect(seeded.changes).toBe(1)
      // refresh 一次（这是客户端本来就会发的那一跳，不是为打点新开的）
      const refreshed = await one.fetchJson('/api/auth/refresh', { method: 'POST', body: { refresh_token: oneAtRefresh(one) } })
      expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200)
      const seen = one.db.prepare<[string], { last_seen_at: number }>('SELECT last_seen_at FROM devices WHERE id = ?').get('d1')?.last_seen_at
      expect(seen, 'refresh 之后这一台设备的 last_seen_at 必须被推前').toBeGreaterThan(1000)
    } finally {
      await one.close()
    }
  })
})

describe('PATCH /api/me 的 push_opt_in（总开关的写入口）', () => {
  it('它是账号上的一个布尔设置：写进去读得回来，且不影响时区那一格', async () => {
    const on = await srv.fetchJson('/api/me', { method: 'PATCH', body: { push_opt_in: true } })
    expect(on.status, JSON.stringify(on.body)).toBe(200)
    expect(on.body.push_opt_in).toBe(true)
    expect(srv.db.prepare<[string], { push_opt_in: number }>('SELECT push_opt_in FROM users WHERE id = ?').get(ALICE)?.push_opt_in).toBe(1)
    const off = await srv.fetchJson('/api/me', { method: 'PATCH', body: { push_opt_in: false } })
    expect(off.status).toBe(200)
    expect(off.body.push_opt_in).toBe(false)
    expect(srv.db.prepare<[string], { push_opt_in: number }>('SELECT push_opt_in FROM users WHERE id = ?').get(ALICE)?.push_opt_in).toBe(0)
    // GET 也读得回来（设置页那一格的状态以服务器为准，不是本机 localStorage）
    expect((await srv.fetchJson('/api/me')).body.user.push_opt_in).toBe(false)
  })

  it('非布尔的 push_opt_in 一律 400 中文；两个字段一起给就一起改', async () => {
    for (const bad of ['true', 1, 0, null, [true], {}]) {
      const r = await srv.fetchJson('/api/me', { method: 'PATCH', body: { push_opt_in: bad } })
      expect(r.status, JSON.stringify(bad)).toBe(400)
    }
    expect(srv.db.prepare<[string], { push_opt_in: number }>('SELECT push_opt_in FROM users WHERE id = ?').get(ALICE)?.push_opt_in).toBe(0)
    const both = await srv.fetchJson('/api/me', { method: 'PATCH', body: { push_opt_in: true, timezone: 'Asia/Shanghai' } })
    expect(both.status, JSON.stringify(both.body)).toBe(200)
    expect(both.body.timezone).toBe('Asia/Shanghai')
    expect(both.body.push_opt_in).toBe(true)
  })

  it('两个字段都不给 = 什么都没说：400，而不是静默 ok', async () => {
    const r = await srv.fetchJson('/api/me', { method: 'PATCH', body: {} })
    expect(r.status).toBe(400)
    expect(r.body.error.code).toBe('INVALID_ROW')
  })
})

/** 从 jar 里取出 refresh token（`login()` 已经把两枚 cookie 收进来了）。 */
function oneAtRefresh(s: TestServer): string {
  const line = s.cookie
  const rt = /(?:^|;\s*)tupor_rt=([^;]+)/.exec(line)?.[1]
  expect(rt, `拿不到 refresh token，cookie 是：${line}`).toBeTruthy()
  return String(rt)
}
