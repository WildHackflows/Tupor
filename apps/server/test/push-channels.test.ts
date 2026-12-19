import { generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig, type ServerConfig, type VapidKeys } from '../src/config.js'
import {
  PUSH_CHANNEL_NAMES, buildPushPayload, enabledChannels, vendorKitChannel, webpushChannel,
  MAX_PAYLOAD_BYTES, MAX_PUSH_TITLE, MAX_PUSH_BODY,
} from '../src/push/channels.js'

/**
 * 推送通道这一层守的只有一件事：**"通道"是个窄接口，厂商通道是一个显式的 no-op**
 * （spec §7 R-P3-6 / 用户 2026-10-05 的硬约束"推送不要先接入手机厂商 kit"）。
 *
 * 逐条点名的不变量与受害者：
 *
 * 1. 「`enabledChannels()` 在有 VAPID 时只回 `['webpush']`」—— 不变量：厂商通道永不进启用名单。
 *    受害者：只要 `vendor-kit.isEnabled()` 有一天回真，dispatcher 就会往一个**根本没有实现**的通道
 *    投递，用户界面显示"已开启推送"而一条消息都发不出去（这正是 R-P3-6 拒的那种预埋）。
 * 2. 「`vendor-kit.send()` 一个包都不发、只打一句中文 warn 并回 `skipped`」—— 不变量：显式 no-op
 *    而不是静默成功。受害者：回 `'sent'` 就等于在权威台账 `push_outbox` 里写进一条假投递，
 *    而那条台账存在的唯一理由（R-P3-5）就是"它是真的"。
 * 3. 「载荷形状与长度上限写死在这一层」—— 不变量：标题来自库内数据，服务器不拼 HTML、不转义、
 *    只截断。受害者：不截断时一条 500 字的标题会撑破单条记录的 `rs`(4096) 变成多记录载荷，
 *    而接收侧（`smoke-push` 的独立解密与浏览器的 record layer）按单记录解 ⇒ 解不开的是整条消息。
 * 4. 「`send()` 发出去的是 `Content-Encoding: aes128gcm` 且密文里找不到明文」—— 不变量：本期只认
 *    RFC 8188 那一种编码（spec §7.5：`aesgcm` 已被现代浏览器淘汰）。受害者：回退成 `aesgcm`
 *    时库里一切自洽、单测全绿，只有真浏览器收不到 —— 所以这一格另有 `npm run smoke:push` 的
 *    **独立解密**做终局判据，本用例只钉"头是 aes128gcm、体不是明文"这两件本层能证的。
 * 5. 「404/410 → `gone`，5xx 与网络失败 → `retry`」—— 不变量：过期订阅必须被删掉，
 *    邻居服务抖动必须能重试。受害者：410 记成 `retry` 会永远往一个已注销的 endpoint 打（打邻居），
 *    503 记成 `gone` 会把用户唯一的订阅删掉 → 从此再也收不到。
 * 6. 「私钥不出现在任何日志与错误文本里」（spec §12 第二条）。受害者：一条带私钥的 warn 日志
 *    会把 `VAPID_PRIVATE_KEY` 送进容器日志聚合器，等于把签发权交给了所有能读日志的人。
 */

/**
 * 一对真 P-256 密钥（Node 原生，不经 `web-push`），私钥交出去的是**裸 d**。
 * 这里刻意给裸 d 而不是 PKCS#8 DER：`config.ts` 的 `normalizePrivateKey()` 会把 DER 折成裸 d，
 * 所以通道层拿到的永远是这一种（"DER 也配得上"那一格由 `config.test.ts` 与下面那条用例负责）。
 */
const keypair = (): VapidKeys => {
  const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = kp.publicKey.export({ format: 'jwk' })
  const raw = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x as string, 'base64'), Buffer.from(jwk.y as string, 'base64')])
  return {
    publicKey: raw.toString('base64url'),
    privateKey: kp.privateKey.export({ format: 'jwk' }).d as string,
    subject: 'mailto:dev@wildcreator.top',
  }
}

const cfgWith = (over: Record<string, string> = {}): ServerConfig => {
  const k = keypair()
  return loadConfig({
    NODE_ENV: 'test', JWT_SECRET: 'z'.repeat(48), SSO_CLIENT_ID: 'c', SSO_CLIENT_SECRET: 's',
    VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: k.privateKey, VAPID_SUBJECT: k.subject, ...over,
  })
}

/** 订阅方密钥：浏览器侧的 p256dh 是 65 字节未压缩点，auth 至少 16 字节。 */
const subscriber = () => {
  const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = kp.publicKey.export({ format: 'jwk' })
  const p256dh = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x as string, 'base64'), Buffer.from(jwk.y as string, 'base64')]).toString('base64url')
  return { endpoint: 'https://push.example.invalid/push/abc123', p256dh, auth: 'A'.repeat(22) }
}

const PAYLOAD = buildPushPayload({ task_id: '01931f2a-7c0d-7000-8000-0000000000ab', title: '提醒：买牛奶', body: '今天 18:30', remind_at: 1_700_000_000_000 })

/** 通道层要求的 log 是**两枚都要**的：少一枚就得在实现里加一层"有没有给 error"的分支，
 *  而那种分支永远没有用例覆盖（本仓口径：不许留测不着的代码）。 */
const captureLog = () => {
  const warn = vi.fn()
  const error = vi.fn()
  return { log: { warn, error }, line: () => [...warn.mock.calls, ...error.mock.calls].map((c) => String(c[0])).join(' ') }
}

afterEach(() => { vi.restoreAllMocks() })

describe('推送通道窄接口（R-P3-6：webpush 真发 + vendor-kit 显式 no-op）', () => {
  it('在册通道恰好只有 webpush 与 vendor-kit 两个名字', () => {
    expect([...PUSH_CHANNEL_NAMES]).toEqual(['webpush', 'vendor-kit'])
  })

  it('有 VAPID 时启用名单里只有 webpush：厂商通道永不进名单', () => {
    const cfg = cfgWith()
    expect(cfg.vapid, '前置条件：这一台是配齐了 VAPID 的').not.toBeNull()
    expect(enabledChannels(cfg).map((c) => c.name), 'vendor-kit.isEnabled() 回真就等于往没实现的通道投递').toEqual(['webpush'])
  })

  it('没有 VAPID 时启用名单是空的（spec §7.5"不许假装能推"在通道层的落点）', () => {
    const cfg = loadConfig({ NODE_ENV: 'test', JWT_SECRET: 'z'.repeat(48), SSO_CLIENT_ID: 'c', SSO_CLIENT_SECRET: 's' })
    expect(cfg.vapid).toBeNull()
    expect(enabledChannels(cfg), '缺私钥时一个通道都不该被启用').toEqual([])
  })

  describe('vendor-kit：显式 no-op', () => {
    it('isEnabled 恒假、send 一个包都不发、只回 skipped 并打一句中文', async () => {
      const fetchImpl = vi.fn(async () => new Response(null, { status: 201 }))
      const { log, line } = captureLog()
      const ch = vendorKitChannel({ fetchImpl: fetchImpl as unknown as typeof fetch, log })
      expect(ch.isEnabled(cfgWith()), 'VAPID 齐不齐都不许启用厂商通道').toBe(false)
      expect(await ch.send(subscriber(), PAYLOAD)).toBe('skipped')
      expect(fetchImpl.mock.calls.length, 'vendor-kit 发了包 = 接了厂商通道 = 违反本期硬约束').toBe(0)
      expect(line(), '跳过必须是显式的一句中文，不是静默').toContain('厂商推送通道未接入')
    })

    it('那句 warn 里不许出现载荷内容或 VAPID 私钥', async () => {
      const { log, line } = captureLog()
      const cfg = cfgWith()
      await vendorKitChannel({ log }).send(subscriber(), PAYLOAD)
      expect(line()).not.toContain(PAYLOAD.title)
      expect(line(), '日志里出现私钥 = 把签发权交给所有能读日志的人').not.toContain(cfg.vapid!.privateKey)
    })
  })

  describe('载荷形状（字段与长度上限写死在这里）', () => {
    it('七个字段一个不多一个不少，tag 用 tupor-<task_id> 让同一任务的通知互相覆盖', () => {
      expect(Object.keys(PAYLOAD).sort()).toEqual(
        ['body', 'channel', 'deep', 'silent_if_focused', 'tag', 'title', 'url'].sort())
      expect(PAYLOAD.tag).toBe('tupor-01931f2a-7c0d-7000-8000-0000000000ab')
      expect(PAYLOAD.channel).toBe('push')
      expect(PAYLOAD.silent_if_focused).toBe(true)
    })

    it('url/deep 是站内相对路径，任务 id 被编码过：拼不出越界路径也拼不出 HTML', () => {
      expect(PAYLOAD.url).toBe('/task/01931f2a-7c0d-7000-8000-0000000000ab')
      expect(PAYLOAD.deep).toBe(PAYLOAD.url)
      const weird = buildPushPayload({ task_id: '../../etc/passwd?x=1', title: 'a', body: 'b', remind_at: 1 })
      expect(weird.url, 'id 里带 ../ 与 ? 时必须被编码，否则点通知就跳出了本站').toBe('/task/..%2F..%2Fetc%2Fpasswd%3Fx%3D1')
    })

    it('标题与正文按上限截断，整条载荷序列化后不超过一个记录的大小', () => {
      const long = buildPushPayload({ task_id: 't1', title: '标'.repeat(MAX_PUSH_TITLE + 400), body: 'x'.repeat(MAX_PUSH_BODY + 400), remind_at: 1 })
      expect([...long.title].length).toBe(MAX_PUSH_TITLE)
      expect(long.body.length).toBe(MAX_PUSH_BODY)
      const bytes = Buffer.byteLength(JSON.stringify(long), 'utf8')
      expect(bytes, '超过 rs(4096) 会变成多记录载荷，接收侧按单记录解就整条解不开').toBeLessThanOrEqual(MAX_PAYLOAD_BYTES)
    })

    it('标题原样保留、不转义成 HTML 实体（服务器根本不产 HTML，所以没有 XSS 面）', () => {
      const p = buildPushPayload({ task_id: 't1', title: '<script>alert(1)</script>', body: 'a & b', remind_at: 1 })
      expect(p.title).toBe('<script>alert(1)</script>')
      expect(p.body).toBe('a & b')
    })

    it('缺正文时给一句中文兜底，界面不会显示 undefined', () => {
      const p = buildPushPayload({ task_id: 't1', title: '提醒：交周报', remind_at: 1_700_000_000_000 })
      expect(p.body.length).toBeGreaterThan(0)
      expect(p.body).not.toContain('undefined')
    })
  })

  describe('webpush：真发一个请求，头与体是本层的契约', () => {
    const capture = async (status = 201, init: { fetchImpl?: typeof fetch } = {}) => {
      const cfg = cfgWith()
      const seen: { url: string; headers: Record<string, string>; body: Buffer }[] = []
      const fetchImpl = init.fetchImpl ?? (async (input: unknown, req: RequestInit) => {
        const headers: Record<string, string> = {}
        for (const [k, v] of Object.entries((req.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = String(v)
        seen.push({ url: String(input), headers, body: Buffer.from(req.body as Uint8Array) })
        return new Response(null, { status })
      }) as typeof fetch
      const ch = webpushChannel(cfg.vapid!, { fetchImpl })
      const outcome = await ch.send(subscriber(), PAYLOAD)
      return { cfg, outcome, request: seen[0] }
    }

    it('发出去的请求是 Content-Encoding: aes128gcm，并且 VAPID 的 Authorization 与 TTL/Urgency/Topic 都在', async () => {
      const { request } = await capture()
      expect(request, '前置条件：必须真的发了一发').toBeDefined()
      expect(request!.headers['content-encoding'], '本期只认 RFC 8188 那一种编码').toBe('aes128gcm')
      expect(request!.headers['authorization'], '没有 VAPID 头的 POST 会被推送服务当匿名请求拒掉').toMatch(/^vapid t=[\w-]+\.[\w-]*\.[\w-]+, ?k=[\w-]+$/)
      expect(request!.headers['ttl']).toBeTruthy()
      expect(request!.headers['urgency']).toBeTruthy()
      expect(request!.headers['topic'], 'topic 让推送服务合并同一任务的多个通知').toMatch(/^[A-Za-z0-9_-]{1,32}$/)
      expect(request!.url).toBe(subscriber().endpoint)
    })

    it('请求体是密文：明文里那串中文标题不在体里', async () => {
      const { request } = await capture()
      const utf8 = request!.body.toString('utf8')
      expect(utf8).not.toContain('买牛奶')
      expect(request!.body.length, '体至少要有 RFC 8188 的 82 字节头（salt16+rs4+len1+keyid65）').toBeGreaterThan(82)
    })

    it('2xx=sent / 404 与 410=gone（过期订阅必须被删） / 5xx 与网络故障=retry', async () => {
      expect((await capture(201)).outcome).toBe('sent')
      expect((await capture(200)).outcome, '有的推送服务回 200 而不是 201').toBe('sent')
      expect((await capture(404)).outcome).toBe('gone')
      expect((await capture(410)).outcome).toBe('gone')
      expect((await capture(500)).outcome, '5xx 记成 gone 会把用户唯一的订阅删掉').toBe('retry')
      expect((await capture(503)).outcome).toBe('retry')
      expect((await capture(429)).outcome).toBe('retry')
      expect((await capture(201, { fetchImpl: async () => { throw new TypeError('fetch failed') } })).outcome,
        '网络抛错不许冒出去带走整轮投递').toBe('retry')
    })

    it('失败路径的文本里不许出现 VAPID 私钥（spec §12）', async () => {
      const cfg = cfgWith()
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const ch = webpushChannel(cfg.vapid!, { fetchImpl: async () => { throw new Error(`连不上 ${cfg.vapid!.privateKey}`) } })
      const outcome = await ch.send(subscriber(), PAYLOAD)
      expect(outcome).toBe('retry')
      const logged = errSpy.mock.calls.map((c) => String(c[0])).join(' ')
      expect(logged, '把私钥写进日志 = 交给所有能读日志的人').not.toContain(cfg.vapid!.privateKey)
      errSpy.mockRestore()
    })

    it('`.env` 里写 PKCS#8 DER 的私钥也真能发出去（config 必须折成裸 d 再交出去）', async () => {
      // 受害者（实测踩过）：`web-push` 的签名只认 `decoded.length === 32`，喂 DER 得到
      // "Vapid private key should be 32 bytes long when decoded"。config 若宽进不折，
      // 现场就是"配置齐了、dispatcher 每轮 retry、attempts 涨到上限、一条推送都没发"，
      // 而且没有任何一行日志说得出是密钥的形态问题。
      const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      const jwk = kp.publicKey.export({ format: 'jwk' })
      const publicKey = Buffer.concat([Buffer.from([0x04]),
        Buffer.from(jwk.x as string, 'base64'), Buffer.from(jwk.y as string, 'base64')]).toString('base64url')
      const der = kp.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
      const cfg = loadConfig({
        NODE_ENV: 'test', JWT_SECRET: 'z'.repeat(48), SSO_CLIENT_ID: 'c', SSO_CLIENT_SECRET: 's',
        VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: der, VAPID_SUBJECT: 'mailto:dev@wildcreator.top',
      })
      expect(cfg.vapid, '前置条件：DER 形态必须被 config 收下').not.toBeNull()
      expect(Buffer.from(cfg.vapid!.privateKey, 'base64url').length, '交出去的必须是 32 字节裸 d').toBe(32)
      expect(cfg.vapid!.publicKey, '公钥不许被顺手改写').toBe(publicKey)
      const seen: Array<{ headers: Record<string, string> }> = []
      const ch = webpushChannel(cfg.vapid!, {
        fetchImpl: (async (_u: unknown, req: RequestInit) => {
          const headers: Record<string, string> = {}
          for (const [hk, hv] of Object.entries((req.headers ?? {}) as Record<string, string>)) headers[hk.toLowerCase()] = String(hv)
          seen.push({ headers })
          return new Response(null, { status: 201 })
        }) as unknown as typeof fetch,
      })
      expect(await ch.send(subscriber(), PAYLOAD)).toBe('sent')
      expect(seen[0]!.headers['content-encoding']).toBe('aes128gcm')
    })

    it('公钥与私钥不是同一对时整套关闭（签出的 JWT 的 k= 与签名对不上，推送服务只会安静地拒）', () => {
      const a = keypair()
      const b = keypair()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const cfg = loadConfig({
        NODE_ENV: 'test', JWT_SECRET: 'z'.repeat(48), SSO_CLIENT_ID: 'c', SSO_CLIENT_SECRET: 's',
        VAPID_PUBLIC_KEY: a.publicKey, VAPID_PRIVATE_KEY: b.privateKey, VAPID_SUBJECT: 'mailto:dev@wildcreator.top',
      })
      expect(cfg.vapid, '错配的一对不是"启用"').toBeNull()
      expect(warn.mock.calls.map((c) => String(c[0])).join(' ')).toContain('同一对')
      warn.mockRestore()
    })

    it('没有私钥时 isEnabled 回假，且 send 直接给 retry 而不是抛', async () => {
      const cfg = cfgWith()
      const ch = webpushChannel(null)
      expect(ch.isEnabled(cfg), '手上没有密钥的实例不许宣告自己可用').toBe(false)
      expect(await ch.send(subscriber(), PAYLOAD)).toBe('retry')
    })
  })
})
