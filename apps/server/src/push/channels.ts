import webpush from 'web-push'
import type { ServerConfig, VapidKeys } from '../config.js'

/**
 * 推送通道的窄接口（spec §7 R-P3-6）。这一层存在的唯一理由是那句硬约束：
 * **"推送不要先接入手机厂商 kit"** —— 所以本期注册两个实现，一个是真的（`webpush`，自建 VAPID 的
 * 标准 Web Push），一个是**显式的 no-op**（`vendor-kit`）。将来接 HMS 是往 `PUSH_CHANNEL_NAMES`
 * 里加第三个名字、在这里多注册一个实现，`services/reminder-dispatcher.ts` 一行都不改。
 *
 * 三条形状纪律，各有点名的受害者：
 *
 * 1. **`send()` 回的是结论而不是布尔**（`'sent' | 'gone' | 'retry' | 'skipped'`）。
 *    合成一个布尔就把"订阅已失效"和"邻居抖动"混成一类：前者必须删订阅（继续往一个 410 的地址打
 *    是拿别人的推送服务当靶子），后者必须重试（删掉就等于让用户再也收不到）。
 *    第四种 `skipped` 是给 no-op 的：**它绝不算投递成功**，否则 `push_outbox` 那条权威台账
 *    （R-P3-5）里就会出现一条"发过了"的谎，而这条台账正是"发没发过"的唯一真值来源。
 * 2. **`isEnabled(cfg)` 是纯函数**，启用名单由它算：`webpush` 认 `cfg.vapid !== null`
 *    （spec §7.5「不许假装能推」—— 没私钥就没有签发能力），`vendor-kit` 恒假。
 * 3. **载荷形状定在这一层**，dispatcher 与 SW 都只认这一份。字段与上限写死，标题来自库内数据：
 *    服务器**不拼 HTML、不做实体转义**（没有 HTML 就没有 XSS 面，spec §12 第三条），
 *    长度上限是为 RFC 8188 的单记录载荷（`rs` 实测 4096）留的量 —— 超了就会变成多记录，
 *    而接收侧按单记录解，坏的是整条消息而不是一格字段。
 *
 * VAPID 私钥只从参数进来、只交给 `web-push` 签名，**不写日志、不进错误体**（spec §12 第二条）：
 * 见 `scrub()`，那是这一文件里唯一一处"对文本做处理"的地方。
 */

export const PUSH_CHANNEL_NAMES = ['webpush', 'vendor-kit'] as const
export type PushChannelName = (typeof PUSH_CHANNEL_NAMES)[number]

/** `send()` 的四种结论。控制流只认这四个字面量，永不匹配中文文案（H5 同一条纪律）。 */
export type DeliveryOutcome = 'sent' | 'gone' | 'retry' | 'skipped'

/** 一条订阅的投递目标（`push_subscriptions` 那四列，凭据本身不从这里出）。 */
export interface PushTarget {
  readonly endpoint: string
  readonly p256dh: string
  readonly auth: string
}

/** Web Push 的载荷（spec §7.3 第 4 点的前台抑制、§7.4 的 tag 去重与深链都靠这几个字段）。 */
export interface PushPayload {
  readonly title: string
  readonly body: string
  /** 站内相对路径；深链由 SW 用自己的 `location.origin` 拼，服务器不猜本站域名。 */
  readonly url: string
  readonly tag: string
  readonly channel: 'push'
  readonly silent_if_focused: true
  readonly deep: string
}

export interface PushChannel {
  readonly name: PushChannelName
  isEnabled(cfg: ServerConfig): boolean
  send(target: PushTarget, payload: PushPayload): Promise<DeliveryOutcome>
}

export interface ChannelDeps {
  /** 测试注入点：`vendor-kit` 用它证明"一个包都不发"，`webpush` 用它收请求头与密文。 */
  fetchImpl?: typeof fetch
  log?: { warn(msg: string): void; error(msg: string): void }
  /** 推送服务的消息存活时间（秒）。缺省 1 小时：过了这个点用户早就在应用里看过这条了。 */
  ttlSeconds?: number
}

/** 标题/正文的上界（字符按码点数，不按 UTF-16 长度 —— 表情符号不该把上限劈成半个）。 */
export const MAX_PUSH_TITLE = 120
export const MAX_PUSH_BODY = 240
/**
 * 序列化后的字节上界。RFC 8188 的记录大小 `rs` 实测 4096，明文还要留出"定界符 + 补零"的量，
 * 而 UTF-8 里一个汉字是 3 字节：**按字符上限算最坏 ≈ 1200 字节**，这一格是第二道闸
 * （有人以后把 `MAX_PUSH_BODY` 抬到四位数时，这里先红而不是等浏览器解不开）。
 */
export const MAX_PAYLOAD_BYTES = 2_048

/** 一次 `send()` 的 socket 超时。没有它，一台挂住的推送服务会把整轮投递按在事件循环上。 */
const SEND_TIMEOUT_MS = 10_000

const NOOP_WARN = '厂商推送通道未接入，已跳过（本期不接任何手机厂商 Kit，HMS/FCM/小米/OPPO/vivo 一概没有）'

const clampChars = (v: string, max: number): string => {
  const chars = [...v]
  return chars.length <= max ? v : chars.slice(0, max).join('')
}

/**
 * `task_id` 是库里的字符串（客户端生成 UUID v7，但形状闸门之外仍有 `../` 这类东西进来的历史教训）。
 * 深链与 `tag` 都要用它，所以这里做**编码**而不是截断：`encodeURIComponent` 之后
 * `../../etc/passwd` 就不可能跳出本站，而通知的 `tag` 仍然一一对应同一个任务。
 */
const idPart = (taskId: string): string => encodeURIComponent(clampChars(taskId, 80))

/** `Topic` 只许 `[A-Za-z0-9_-]{1,32}`（RFC 8030 §5.4）；UUID 去掉连字符正好 32 位十六进制。 */
const topicOf = (taskId: string): string => taskId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)

/**
 * 载荷的唯一构造点（dispatcher 与用例都走这里，不许有第二处拼装）。
 *
 * `body` 缺省时给一句中文而不是空串：通知正文为空时各家推送服务的表现不一致（有的整条丢掉），
 * 而"什么都没有"在现场读起来像推送坏了。
 */
export function buildPushPayload(input: {
  task_id: string
  title: string
  body?: string
  remind_at: number
}): PushPayload {
  const path = `/task/${idPart(input.task_id)}`
  let title = clampChars(input.title, MAX_PUSH_TITLE)
  let body = clampChars(input.body === undefined || input.body === '' ? '到期提醒' : input.body, MAX_PUSH_BODY)
  const serialize = (t: string, b: string): number => Buffer.byteLength(JSON.stringify(
    { title: t, body: b, url: path, tag: `tupor-${idPart(input.task_id)}`, channel: 'push', silent_if_focused: true, deep: path },
  ), 'utf8')
  // 字节闸门：先削正文再削标题（正文是可重建的信息，标题是用户认得这条提醒的依据）。
  while (serialize(title, body) > MAX_PAYLOAD_BYTES && body.length > 0) body = body.slice(0, Math.max(0, body.length - 32))
  while (serialize(title, body) > MAX_PAYLOAD_BYTES && title.length > 0) title = clampChars(title, Math.max(0, title.length - 8))
  return {
    title,
    body,
    url: path,
    tag: `tupor-${idPart(input.task_id)}`,
    channel: 'push',
    silent_if_focused: true,
    deep: path,
  }
}

/**
 * 私钥的**唯一**一处文本处理：任何要进日志的字符串先把它里面出现的私钥换成占位符。
 * 只替私钥，不替公钥（公钥是 `applicationServerKey`，本来就是发给前端的）。
 */
const scrub = (keys: VapidKeys | null, text: string): string =>
  keys === null ? text : text.replaceAll(keys.privateKey, '«VAPID_PRIVATE_KEY»')

/** 状态码 → 结论。404/410 是"这个订阅已经没了"，其余非 2xx 都还能重试。 */
export function outcomeOfStatus(status: number): DeliveryOutcome {
  if (status >= 200 && status < 300) return 'sent'
  if (status === 404 || status === 410) return 'gone'
  return 'retry'
}

/**
 * 标准 Web Push（RFC 8291/8292 + RFC 8188），服务端只发一个 HTTPS POST，端上零 SDK。
 *
 * 为什么用 `generateRequestDetails()` + 自己的 `fetch`，而不是库的 `sendNotification()`：
 * 实测 `sendNotification()` 对 `http://` 的 endpoint 直接 `EPROTO`（它只走 https 通道），
 * 于是 `smoke:push` 那条"假 endpoint 上真的收到一发"就没法走生产代码（计划 R-P3-P 第 3 条选的就是
 * 这条路）。`generateRequestDetails()` 不联网、产出的就是同一份加密结果与同一套头，
 * 网络那一跳由我们做，超时与状态码映射也因此有了接缝。
 * 密钥推导仍在库里（我们没有重写 RFC 8291 的打算），"独立"体现在 `smoke:push` 用
 * `node:crypto` 按 RFC 另解一遍，而不是拿 `http_ece.decrypt` 自解自。
 */
export function webpushChannel(keys: VapidKeys | null, deps: ChannelDeps = {}): PushChannel {
  const log = deps.log ?? console
  const fetchImpl = deps.fetchImpl ?? fetch
  /**
   * 两个条件都要，缺一就谎报：
   * - `keys !== null`：这一路通道实例**手上有没有**签发能力（`webpushChannel(null)` 造出来的是个空壳）；
   * - `cfg.vapid !== null`：那一份配置**宣告**启用了吗。
   * 只看后者，则 `webpushChannel(null).isEnabled(配齐的 cfg)` 回真 —— 于是"启用了但发不出去"，
   * 而接口上 `isEnabled` 的全部用处就是决定要不要为它写台账、要不要往它投递。
   */
  const isEnabled = (cfg: ServerConfig): boolean => keys !== null && cfg.vapid !== null
  return {
    name: 'webpush',
    isEnabled,
    async send(target, payload) {
      if (keys === null) {
        // 没有私钥就没有签发能力：这一格回 retry（不删订阅、不写 sent_at），并由调用方逐轮打日志。
        log.warn('Web Push 未启用（缺少 VAPID 私钥），本次投递按未发送处理')
        return 'retry'
      }
      let request: { method: 'POST'; endpoint: string; headers: Record<string, string>; body: Buffer | null }
      try {
        request = webpush.generateRequestDetails(
          { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
          JSON.stringify(payload),
          {
            contentEncoding: 'aes128gcm',
            vapidDetails: keys,
            TTL: deps.ttlSeconds ?? 3_600,
            urgency: 'normal',
            topic: topicOf(payload.tag.replace(/^tupor-/, '')) || undefined,
          },
        )
      } catch (e) {
        // 库在加密/签名阶段就抛：endpoint 与 keys 读不懂、或私钥形态不对。都是"这条没发出去"。
        log.error(`Web Push 载荷构造失败（按未发送处理）：${scrub(keys, String(e instanceof Error ? e.message : e)).slice(0, 200)}`)
        return 'retry'
      }
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), SEND_TIMEOUT_MS)
      try {
        const res = await fetchImpl(request.endpoint, {
          method: request.method,
          headers: request.headers,
          // `Buffer` 在 DOM 的 `BodyInit` 里没有位置（Node 的 undici 收得下，类型不认识），
          // 所以这里过一层 `unknown`：改成 `Uint8Array.from(…)` 会多复制一次密文，
          // 而这一发的体本来就是为了省一次复制才用 Buffer 的。
          body: request.body as unknown as BodyInit | null,
          signal: ac.signal,
        })
        return outcomeOfStatus(res.status)
      } catch (e) {
        log.warn(`Web Push 投递失败（稍后重试）：${scrub(keys, String(e instanceof Error ? e.message : e)).slice(0, 200)}`)
        return 'retry'
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/**
 * 厂商通道：**显式 no-op**，这是本期那句"一个厂商 Kit 都不装"的代码形态。
 *
 * `isEnabled()` 恒假 ⇒ 它连启用名单都进不去，dispatcher 不会为它写 `push_outbox` 行；
 * `send()` 仍然实现（接口上要有第三个名字就得有第三个可调用体），但它一个包都不发、
 * 只打一句中文，并回 `'skipped'` —— 回 `'sent'` 就是在权威台账里写谎。
 * 这里不许出现任何 SDK 名、账号字段或 `agconnect-services.json` 的读取路径。
 */
export function vendorKitChannel(deps: ChannelDeps = {}): PushChannel {
  const log = deps.log ?? console
  return {
    name: 'vendor-kit',
    isEnabled: () => false,
    async send(target, payload) {
      // 这一格**故意**什么都不做：接口语义要求它有参数，而 no-op 不许读它们、更不许据其发请求
      // （`void x` 这一写法与本仓 `sync/lww.ts:38`、`sync/protocol.ts:85` 同一口径）。
      void target
      void payload
      log.warn(NOOP_WARN)
      return 'skipped'
    },
  }
}

/**
 * 启用名单。dispatcher 每轮只认这一份，因此"接了厂商 Kit"这件事在本仓库里唯一的出现方式
 * 就是让 `vendorKitChannel().isEnabled()` 回真 —— 而那有一条具名用例挡着。
 */
export function enabledChannels(cfg: ServerConfig, deps: ChannelDeps = {}): PushChannel[] {
  return [webpushChannel(cfg.vapid, deps), vendorKitChannel(deps)].filter((c) => c.isEnabled(cfg))
}
