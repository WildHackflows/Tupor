import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startMockAuthCenter } from './helpers/mock-auth-center.js'
import { startTestServer, type TestServer } from './helpers/test-server.js'

/**
 * `TRUST_PROXY_HOPS` 真的改变**认证限流按谁分桶**（README §9 第 5 条、`docs/DEPLOY.md` §4 那一格）。
 *
 * 为什么判据落在限流桶而不是"读 `req.ip`"：这一层没有那个出口 —— 全站没有任何端点回显调用方 IP，
 * 而把 `req.ip` 端点造出来只为测试就是加一条攻击面。限流器本来就在读 `req.ip`
 * （`middleware/security.ts` 用的是 `express-rate-limit` 的默认 keyGenerator），
 * 所以"同一个 XFF 串在不同跳数下落进同一个桶 / 不同桶"就是它真实后果的观测面，
 * 也正是手册说的"改跳数必须与认证限流一起重测"——现在它是一条会红的用例，不是一句提醒。
 *
 * 三组输入是刻意挑的：同一串 4 发，在 1 跳与 2 跳下**给出的状态序列不一样**，
 * 于是"跳数写错"这件事在 CI 里可见，而不是等到"一个人试密码把整站登录锁死"那天。
 */

let mock: Awaited<ReturnType<typeof startMockAuthCenter>>
let srv: TestServer

const SSO_MAX = 2
const open = async (trustProxyHops?: number): Promise<TestServer> => {
  srv = await startTestServer({
    ssoBaseUrl: mock.url, ssoClientId: 'tupor-dev', ssoClientSecret: 'test-secret',
    rateLimit: { sso: SSO_MAX, general: 1000 },
    ...(trustProxyHops === undefined ? {} : { trustProxyHops }),
  })
  return srv
}

/** 每发都要一枚新码（授权码一次一用），并刻意不带 cookie —— 要的是防爆破桶，不是会话。 */
const volley = async (s: TestServer, xffs: string[]): Promise<number[]> => {
  const out: number[] = []
  for (const xff of xffs) {
    const r = await s.fetchJson('/api/sso/exchange', {
      method: 'POST', body: { code: mock.codeFor('u_alice') }, cookie: '', headers: { 'x-forwarded-for': xff },
    })
    out.push(r.status)
  }
  return out
}
/** 前 SSO_MAX 发必须真的走到路由：否则"后面全是 429"可以由一个 400/500 冒充，那一格就是空话。 */
const assertLedger = (got: number[], want: number[], label: string): void => {
  expect(got.slice(0, SSO_MAX), `${label}：前 ${String(SSO_MAX)} 发不该被拒（实际 ${got.join(',')}）`).toEqual(want.slice(0, SSO_MAX))
  expect(got, label).toEqual(want)
}

afterEach(async () => {
  const errs = await Promise.allSettled([srv?.close(), mock?.close()])
  srv = undefined as unknown as TestServer
  const failed = errs.filter((r) => r.status === 'rejected')
  if (failed.length) throw failed[0]?.reason
})

describe('TRUST_PROXY_HOPS：跳数决定认证限流按哪个 IP 分桶', () => {
  it('缺省（不设）= 1 跳：XFF 的**尾项**是桶，前缀怎么变都共用一个桶（= 一人试密码锁全站那一格）', async () => {
    mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
    const s = await open()
    expect(s.config.trustProxyHops, '不设的时候必须正好是 1（nginx 恰好一跳）').toBe(1)
    assertLedger(
      await volley(s, ['10.0.0.1, 203.0.113.7', '10.0.0.9, 203.0.113.7', '10.0.0.1, 203.0.113.7', '10.0.0.9, 203.0.113.7']),
      [200, 200, 429, 429],
      '1 跳时四发共用尾项那一个桶：第 3 起就该 429',
    )
  })

  it('1 跳：两个不同的尾项是两个桶，互不影响（缺省拓扑的正常样子）', async () => {
    mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
    const s = await open()
    assertLedger(
      await volley(s, ['203.0.113.7', '203.0.113.7', '198.51.100.9', '198.51.100.9']),
      [200, 200, 200, 200],
      '尾项不同就必须是两个桶',
    )
  })

  it('2 跳（前面加了 CDN）：同一串输入按**倒数第二项**分桶，于是第 3 发不再是 429', async () => {
    mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
    const s = await open(2)
    assertLedger(
      await volley(s, ['10.0.0.1, 203.0.113.7', '10.0.0.9, 203.0.113.7', '10.0.0.1, 203.0.113.7', '10.0.0.1, 203.0.113.7']),
      [200, 200, 200, 429],
      '2 跳时 10.0.0.1 与 10.0.0.9 是两个桶；第 4 发才把 10.0.0.1 那一桶打满',
    )
  })

  it('0 跳：XFF 完全不参与，四发全落 socket 那一格（本机直连调试要的口径），而且限流器会大声说这不对', async () => {
    mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
    const s = await open(0)
    // express-rate-limit 有一条内置校验：`trust proxy` 关着却收到 XFF，就用 ERR_ERL_UNEXPECTED_X_FORWARDED_FOR
    // 喊一声（现场是控制台一段红）。这一格把它钉住两件事：0 跳的语义是"一个都不信"，而"不信"不等于"装看不见"——
    // 直连部署里冒出来的 XFF 只可能是客户端自报的，或者拓扑里多了一层你没记下来的代理。
    const noise: string[] = []
    const error = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { noise.push(a.map(String).join(' ')) })
    const warn = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { noise.push(a.map(String).join(' ')) })
    try {
      assertLedger(
        await volley(s, ['203.0.113.7', '203.0.113.7', '198.51.100.9', '198.51.100.9']),
        [200, 200, 429, 429],
        '设成 0 之后两个不同尾项必须共用同一个桶（自报值一个都不信）',
      )
    } finally {
      error.mockRestore()
      warn.mockRestore()
    }
    expect(noise.join('\n'), '关掉信任之后收到 XFF，限流器必须喊，而不是安静地按 socket 分桶')
      .toContain('ERR_ERL_UNEXPECTED_X_FORWARDED_FOR')
  })

  it('回归防线：跳数来自配置，`app.ts` 里不许再出现那个裸数字', () => {
    // 与 `validate-nginx-template.mjs` 的 `nginx:trust-proxy-premise-documented` 同源，但那条要单独跑工具，
    // 这一条在 `npm test` 里就红 —— 有人图省事把数字焊回 app.ts 时，`TRUST_PROXY_HOPS` 就成了假配置项，
    // 而运维改 `.env` 什么都不发生（这正是 README §9 第 5 条记的那个洞的复活形态）。
    const appSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'app.ts'), 'utf8')
    const line = appSrc.split(/\r?\n/).find((l) => l.includes("app.set('trust proxy'")) ?? '(找不到那一行)'
    expect(line).toMatch(/(?:deps\.)?config\.trustProxyHops === 0 \? false : (?:deps\.)?config\.trustProxyHops/)
    expect(line, '那个 1 必须只存在于 config 的缺省值里').not.toMatch(/app\.set\('trust proxy',\s*\d/)
  })
})
