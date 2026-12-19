import path from 'node:path'
import { createECDH, createPrivateKey } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const DEFAULT_PORT = 4310
const HERE = path.dirname(fileURLToPath(import.meta.url))

export interface ServerConfig {
  env: 'development' | 'test' | 'production'
  port: number
  dataDir: string
  dbFile: string
  sso: { baseUrl: string; publicBaseUrl: string; clientId: string; clientSecret: string }
  jwtSecret: string
  cookieSecure: boolean
  accessTtl: string
  /**
   * `accessTtl` 换算出的秒数，**全仓只在这里解析一次**（R26-7）。
   * 之前 access token 的寿命有三个互不同步的来源：cookie `maxAge: 900_000` 与响应体 `expires_in: 900`
   * 是字面量，而签名用的是可配的 `accessTtl`。运维设 `ACCESS_TTL=1h` 时 cookie 15 分钟先死、用户被迫
   * 重登；设 `5m` 时 JWT 先死，而桌面/安卓按 `expires_in` 定时续期 → 每 5 分钟一次连续 401。
   * 现在 cookie 的 `Max-Age`、响应体的 `expires_in`、JWT 的 `exp-iat` 三处都只可能来自这一个数字。
   */
  accessTtlSeconds: number
  refreshTtlDays: number
  /**
   * SPA 静态产物的目录（审查 M5）。它以前由 `app.ts` 直接读 `process.env.WEB_DIST_DIR`：
   * 那是本仓唯一一个"绕过 loadConfig 的环境变量"，既不进 config、也就没有任何用例覆盖它，
   * 而 R22-1 要求环境变量必须在启动处统一收口 —— Docker 里写错这个值时，现场只会看到
   * "前端尚未构建"那句回退文本，查不到是谁把它指错了地方。
   */
  webDistDir: string
  /**
   * express 的 `trust proxy` **跳数**（不是布尔）。缺省 1 = 「nginx 是唯一一跳」，也就是 `deploy/nginx-tupor.conf`
   * 那份拓扑；前面再加一层 CDN 就设 2，**0 是一个代理都不信**（`req.ip` 取 socket 地址，`X-Forwarded-For` 不参与）。
   *
   * 为什么要把它做成可配：这个数字进过两回事故账 —— 跳数与 `nginx` 那行 `proxy_set_header X-Forwarded-For`
   * 是不是追加形态必须成套，否则 `req.ip` 会是客户端自报的值，而认证限流（`RL_SSO`）就按那个值分桶。
   * 写死在 `app.ts` 里等于让运维只能改源码（README §9 第 5 条点的就是这一格）。
   * 上界只为止血：每多信一跳就是多交一段自己不信的 XFF 名单给客户端编。
   *
   * 消费点在 `app.ts:30`：`0` 落成**显式的** `false`，而不是把 `0` 直接交给 express。差别是实测的：
   * 两种写法下 `req.ip` 都退回 socket 地址（限流桶一致），但 `express-rate-limit` 的内置校验只在值为
   * `false` 时才喊 `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` —— 传 `0` 进去，直连部署里冒出来的自报 XFF
   * 就变成"安静地按 socket 分桶"，少一声本该有的报警（那一格由 `trust-proxy.test.ts` 的 0 跳用例钉住）。
   * 这个数字还必须与 nginx 那行**追加形态**的 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`
   * 成套：两边不对齐时 `req.ip` 变成客户端自报值，而 `RL_SSO` 那档防爆破就是按 `req.ip` 分桶的
   * （判据与三种拓扑的用例见 `apps/server/test/trust-proxy.test.ts`，运维口径见 `docs/DEPLOY.md` §4）。
   */
  trustProxyHops: number
  rateLimit: { sso: number; general: number } | null
  /**
   * `ALLOWED_ORIGINS`（逗号分隔）解析出来的跨源白名单。
   *
   * **空数组 = 一个 CORS 头都不发**（R-P3-3）：今天整站是同源部署，`connect-src 'self'` 之外没有任何
   * 跨源面，缺省放开等于给每个网页递上一把带 Bearer 打 API 的钥匙。白名单里只可能是**精确的 Origin**
   * —— 不做前缀匹配、不做通配（spec §12），解析与拒绝的理由都写在 `originList()` 那一节。
   * 消费点在 `middleware/cors.ts`（装配位置见 `app.ts` 的挂载注释）；读者不只有它：
   * `env-surface.test.ts` 的「每个字段都要有生产读者」那条护栏认的就是 cors 这一处。
   */
  allowedOrigins: string[]
  /**
   * 自建 VAPID 三件套（`VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT`），
   * 或者 `null` = **整套 Web Push 不启用**。
   *
   * 为什么可缺而不是必填：本机与开发环境不该被迫先生成一对推送凭据才能把服务跑起来
   * （brief 里点名"缺了就起不来"不适合本机）。为什么不做成"三枚各自可缺"：只设了公钥的那种半套
   * 形态一旦被当成启用，dispatcher 会在每一轮里拿一枚根本不存在的私钥去签 VAPID ——
   * spec §7.5「不许假装能推」拒的就是这一种。半套形态在 `vapidOf()` 里回 `null` 并点名缺哪一枚，
   * 于是现场读日志的人看得见"为什么没开"，而不是等第一条推送无声消失。
   * 私钥只活在这一枚进程内存里：不进日志、不进错误体、不进仓（`push/channels.ts` 那条用例钉着）。
   */
  vapid: VapidKeys | null
  /**
   * 邮件提醒的 SMTP 投递口（P2 Task 15 / spec R-P2-9）。`null` = **整套邮件通道不启用**。
   *
   * 为什么可缺而不是必填：本机与开发环境不该被迫先有一台 SMTP 才能把服务跑起来
   * （与 `vapid` 同一条"缺了就起不来不适合本机"的理由）。为什么不做成"五枚各自可缺"：
   * 只设了 `SMTP_HOST` 而没有 `SMTP_FROM` 的那种半套，一旦被当成启用，扫描器会在每一轮把
   * 到期提醒取出来、然后每条都因为发不出去而停在原地 —— 现场是"邮件就是不来"，
   * 而日志里没有任何一句指向配置。`smtpOf()` 因此只在**一套能真发信的最小集**齐全时返回对象。
   */
  smtp: SmtpConfig | null
  /**
   * ntfy 推送（2026-11-08 用户现场要求：默认 ntfy.sh + 全局 topic）。
   *
   * `null` = 未配置 topic，整条 ntfy 通道不启用。topic 是**一条共享频道**（用户明确选了"全局"），
   * 任何拿到 topic 的人都能在 ntfy App 里订阅到所有到期提醒的标题 —— 所以 topic 必须随机、
   * 只经登录后的 `/api/push/ntfy` 下发，不写进前端构建产物。
   *
   * 读者是 `services/ntfy-reminder-scheduler.ts`；URL 只允许 http(s)，token 只进 Authorization 头，
   * 不进日志、不回显给客户端。
   */
  ntfy: NtfyConfig | null
  /**
   * 单用户单轮最多发几封邮件（`MAIL_MAX_PER_USER_ROUND`，缺省 3）。
   *
   * 为什么需要它：扫描器每 60 秒把"到期且未投递"的行都取出来（补发停机期间积压），
   * 一个用户的坏数据（例如补录了 500 条同一天的提醒）就是 500 封 SMTP —— 既打满自己的发信配额，
   * 也把同一轮里别人的提醒挤到后面。上限挡住的是"一个账号把通道打满"，不是"这封邮件永不发"：
   * 被挡下的留在库里（`delivered_at` 仍为 NULL），下一轮继续。
   *
   * 读者是 `services/mail-reminder-scheduler.ts` 的每用户计数 —— `tools/validate-env-surface.mjs`
   * 的「每个字段都有 config.ts 之外的生产读者」会抓零读者字段（那面墙的机器版）。
   */
  mailMaxPerUserRound: number
}

/**
 * 一对 Web Push 的 VAPID 凭据（RFC 8292）。三枚键必须**齐全**才会以这个形状出现在配置里，
 * 所以类型上没有"半套"可表达的余地 —— `vapid === null` 与 `vapid` 是唯一的两种状态。
 */
export interface VapidKeys {
  /** base64url 的**未压缩** P-256 公钥点（65 字节、`0x04` 开头）；`applicationServerKey` 用的也是它。 */
  publicKey: string
  /** base64url 私钥：**一律是 32 字节的裸 d**。`.env` 里允许写运维从 openssl 拿到的 PKCS#8 DER，
   *  但 `vapidOf()` 会当场折算成裸 d 再交出去 —— 见 `normalizePrivateKey()` 那段（web-push 只吃裸 d）。 */
  privateKey: string
  /** RFC 8292 只认 `mailto:` 与 `https:` 两种 contact 形态。 */
  subject: string
}

/**
 * 一套能真发信的 SMTP 最小集（P2 Task 15 / R-P2-9）。
 *
 * `user`/`pass` 是 `null` 而不是 `string`：匿名中继（内网 SMTP 只按网段放行）是真实存在的一种部署，
 * 而"设了 user 却没设 pass"在 `smtpOf()` 里被判为半套 → 整套不启用。类型上把"要么两个都有、
 * 要么都没有"写成 `string | null` 而不是可选字段，是为了让消费方无法构造出第三种形态。
 */
export interface SmtpConfig {
  host: string
  port: number
  user: string | null
  pass: string | null
  from: string
}

/** ntfy 的发布目标：`url` 是服务根（不带尾斜杠），`topic` 是共享频道，`token` 可空（公开 topic）。 */
export interface NtfyConfig {
  url: string
  topic: string
  token: string | null
}

type Raw = Record<string, string | undefined>

/**
 * 环境变量只有一套空值语义（R23）：**有缺省的键，空串视同没设并取缺省**（`.env` 半填是常态），
 * **没有缺省的键**（secret、clientId）空串仍然致命 —— 少一个字符的密钥不算"用缺省值启动"。
 * `positiveIntOf` / `ttlOf` 走的是同一条规则，不要再出现 `pick` 判空致命、助手判空取缺省的两套写法。
 */
function pick(raw: Raw, key: string, dflt?: string): string {
  const v = raw[key]
  if (v !== undefined && v !== '') return v
  if (dflt !== undefined) return dflt
  throw new Error(`启动失败：环境变量 ${key} 未设置（参见 apps/server/.env.example）`)
}

type Env = 'development' | 'test' | 'production'

const isEnv = (v: string): v is Env => v === 'development' || v === 'test' || v === 'production'

/**
 * `NODE_ENV` 决定 `cookieSecure` 与限流开关，所以 `Production` / `prod` 这类拼写错误以前会静默降级成
 * `development`：cookie 不再 Secure、限流整个关掉，而启动日志一片绿 —— 一个字符的运维失误换来一个不安全的运行时，
 * 这正是 R22 要防的那一类。未设（或空串）才取缺省 `development`（本地跑不配环境变量是常态）；设了就必须是三个字面量之一。
 */
const envOf = (raw: Raw): Env => {
  const v = raw.NODE_ENV
  if (v === undefined || v === '') return 'development'
  if (isEnv(v)) return v
  throw new Error(`启动失败：环境变量 NODE_ENV 只能是 development/test/production（当前值：${v}）`)
}

/** access token 寿命上界：1 天。比这更长的 access TTL 就是 R22 要防的"永不过期"换了个写法而已。 */
const MAX_ACCESS_TTL = { label: '1d', seconds: 24 * 60 * 60 } as const
/** refresh 天数与限流阈值同理：改之前只拦形态不拦量级，`99999` 天（273 年）照样启动成功。 */
const MAX_REFRESH_TTL_DAYS = 365
const MAX_RL_WINDOW_LIMIT = 100_000
/** 反代跳数的上界：真实链路里"CDN + LB + 内网 nginx"也就三跳，16 是富余量；再大基本等于把限流桶交给客户端。 */
const MAX_TRUST_PROXY_HOPS = 16
/** 单用户单轮邮件上限的上界：1000 是"一个账号一小时能打出去的封数"的富余量；再大就不叫防护了。 */
const MAX_MAIL_PER_USER_ROUND = 1000

export function loadConfig(over: Raw = {}): ServerConfig {
  const raw: Raw = { ...process.env, ...over }
  const env = envOf(raw)
  const dataDir = pick(raw, 'DATA_DIR', path.join(HERE, '..', 'data'))
  const access = ttlOf(raw, 'ACCESS_TTL', '15m', MAX_ACCESS_TTL)
  return {
    env,
    port: portOf(raw),
    dataDir,
    dbFile: path.join(dataDir, 'tupor.sqlite'),
    sso: {
      baseUrl: pick(raw, 'SSO_BASE_URL', 'http://localhost:4000').replace(/\/+$/, ''),
      // 浏览器要打开的认证中心地址（原生登录那一跳）。容器内 `SSO_BASE_URL` 往往是
      // `http://wildaccount:4000` 这类只有 Docker 网络能解析的名字；把它 302 给手机就是
      // `ERR_NAME_NOT_RESOLVED`。没配时退回 baseUrl，兼容本机/单机部署。
      publicBaseUrl: (pick(raw, 'SSO_PUBLIC_BASE_URL', '') || pick(raw, 'SSO_BASE_URL', 'http://localhost:4000')).replace(/\/+$/, ''),
      clientId: pick(raw, 'SSO_CLIENT_ID'),
      clientSecret: pick(raw, 'SSO_CLIENT_SECRET'),
    },
    jwtSecret: pick(raw, 'JWT_SECRET'),
    cookieSecure: env === 'production',
    accessTtl: access.label,
    accessTtlSeconds: access.seconds,
    refreshTtlDays: positiveIntOf(raw, 'REFRESH_TTL_DAYS', 60, MAX_REFRESH_TTL_DAYS),
    webDistDir: pick(raw, 'WEB_DIST_DIR', path.join(HERE, '..', '..', 'web', 'dist')),
    trustProxyHops: hopsOf(raw, 'TRUST_PROXY_HOPS', 1, MAX_TRUST_PROXY_HOPS),
    rateLimit:
      env === 'production'
        ? { sso: positiveIntOf(raw, 'RL_SSO', 6, MAX_RL_WINDOW_LIMIT), general: positiveIntOf(raw, 'RL_GENERAL', 120, MAX_RL_WINDOW_LIMIT) }
        : null,
    allowedOrigins: originList(raw, 'ALLOWED_ORIGINS'),
    vapid: vapidOf(raw),
    smtp: smtpOf(raw),
    ntfy: ntfyOf(raw),
    mailMaxPerUserRound: positiveIntOf(raw, 'MAIL_MAX_PER_USER_ROUND', 3, MAX_MAIL_PER_USER_ROUND),
  }
}

/**
 * 会话寿命与限流阈值都是 `Number(...)` 直接来的：一个错别字（`REFRESH_TTL_DAYS=abc`）得到 `NaN`，
 * `jsonwebtoken` 会把 `NaN` 当成时长用，签发即失效或永不过期，而现场只看到"登录不上"。
 * 所以启动时就拒绝，并且错误消息必须点名是哪一个变量 —— 这是运维唯一能读的那句话。
 * 上界同属这条防线：`REFRESH_TTL_DAYS=99999` 形态完全合法，但它是 273 年。
 */
/**
 * `TRUST_PROXY_HOPS` 专用：**0 是合法值**（谁都不信），所以不能复用 `positiveIntOf`（它把 0 判成非法，
 * 于是"关掉 XFF 信任"这句话在运维那里就写不出来）。形状规则与它一致：只收十进制数字串，
 * `0x2` / `1e1` / ` 2` 一律拒 —— 同一个理由：运维写的和他进程用的必须是同一个数。
 */
const hopsOf = (raw: Raw, name: string, fallback: number, max: number): number => {
  const v = raw[name]
  if (v === undefined || v === '') return fallback
  if (!/^\d+$/.test(v)) {
    throw new Error(`启动失败：环境变量 ${name} 必须是非负整数（0 = 不信任任何反代，1 = nginx 恰好一跳；当前值：${v}）`)
  }
  const n = Number(v)
  if (n > max) throw new Error(`启动失败：环境变量 ${name} 不得超过 ${max}（当前值：${v}）`)
  return n
}

const positiveIntOf = (raw: Raw, name: string, fallback: number, max: number): number => {
  const v = raw[name]
  if (v === undefined || v === '') return fallback
  // 先按"十进制数字串"收再 Number()：直接 Number(v) 会放行 `0x10`/`1e2`/`' 7 '`/`'+7'`（分别得 16/100/7/7），
  // 于是"必须是正整数"这句话在接纳侧说过头了 —— 运维写的是 `0x10`，进程用的却是 16，两边都以为没配错。
  if (!/^\d+$/.test(v) || Number(v) <= 0) throw new Error(`启动失败：环境变量 ${name} 必须是正整数（当前值：${v}）`)
  const n = Number(v)
  if (n > max) throw new Error(`启动失败：环境变量 ${name} 不得超过 ${max}（当前值：${v}）`)
  return n
}

/** `<数字><s|m|h|d>` → 秒；不是这个形状就 undefined。窄语法保留（R23）：扩成 `ms` 的全语法等于把无上界的口子重新打开。 */
const secondsOfTtl = (v: string): number | undefined => {
  const m = /^(\d+)([smhd])$/.exec(v)
  if (!m) return undefined
  const unitSeconds = m[2] === 's' ? 1 : m[2] === 'm' ? 60 : m[2] === 'h' ? 3600 : 86_400
  return Number(m[1] ?? '0') * unitSeconds
}

/**
 * `ACCESS_TTL` 既要以"人写的形状"（`15m`）留在配置里给日志与运维看，要以"秒"给 JWT 与 cookie 用。
 * 关键是**只解析一次**：返回 `{ label, seconds }` 而不是让下游各自 `secondsOfTtl` 一遍，
 * 否则两处解析迟早算出两个寿命（R26-7 的病灶就是这个）。
 */
const ttlOf = (raw: Raw, name: string, fallback: string, max: { label: string; seconds: number }): { label: string; seconds: number } => {
  const v = raw[name]
  const label = v === undefined || v === '' ? fallback : v
  const seconds = secondsOfTtl(label)
  if (seconds === undefined) throw new Error(`启动失败：环境变量 ${name} 必须是 <数字><s|m|h|d> 形式的时长（当前值：${label}）`)
  if (seconds > max.seconds) throw new Error(`启动失败：环境变量 ${name} 不得超过 ${max.label}（当前值：${label}）`)
  // 下界（2026-12-16 补）：`0s` 形态合法而语义是"签出来就过期"。`/^(\d+)([smhd])$/` 收它，
  // 于是 `accessTtlSeconds = 0` → JWT 的 `exp` 就是签发那一刻、cookie 的 `Max-Age=0` ——
  // 进程起得来、日志一片正常，而每一次登录都当场失效（现场是"输对了密码却还是登录页"）。
  // 与上界那条同一句口径：形态合法不等于量级可用，而这一格恰好是形态校验最容易被骗过的一侧。
  if (seconds <= 0) throw new Error(`启动失败：环境变量 ${name} 必须大于 0（当前值：${label}）`)
  return { label, seconds }
}

/**
 * `PORT` 是这一族键里唯一一个"设了不生效也不说"的（README §9 第 4 条点名的那一格；键数以 §2 那张表为准，
 * 这里不写死数字，`validate-env-surface.mjs` 对齐的是那份表与两份 `.env.example`，注释里的计数没人核）：
 * `PORT=431O`（把 O 打成字母）、`PORT=0`、`PORT=70000` 以前都静默回落 4310，一句警告都不打，
 * 现场是"我明明设了 8080 怎么还在 4310"，而 nginx 按你原本想的端口反代就得到 502。
 *
 * 两条一起改掉：
 * ① 回落到现在会**大声说一句**，并点名是哪个值、落到哪个端口 —— 与 `NODE_ENV`/`RL_*`/`ACCESS_TTL`
 *    全都"大声拒绝"的口径终于一致了（它仍是回落而不是拒绝：dev 环境里端口写错不该让进程起不来）。
 * ② 形状改用与 `positiveIntOf` 同一条"先按十进制数字串收"的规则。以前 `Number('0x10')` = 16
 *    会**真的去监听 16 端口**：运维写的是 0x10，进程用的是 16，两边都以为没配错。
 */
const portOf = (raw: Raw): number => {
  const v = raw.PORT
  if (v === undefined || v === '') return DEFAULT_PORT
  const bad = (why: string): number => {
    console.warn(`启动警告：PORT=${v} ${why}，已回落到 ${DEFAULT_PORT}。`
      + '如果 nginx 按你原本想设的端口反代，现场会是 502 —— 请改对再重启。')
    return DEFAULT_PORT
  }
  if (!/^\d+$/.test(v)) return bad('不是十进制数字串')
  const n = Number(v)
  if (n < 1 || n > 65_535) return bad('不在 1..65535 之内')
  return n
}

/**
 * `ALLOWED_ORIGINS` → 精确 Origin 的白名单（R-P3-3 / spec §12）。
 *
 * 四条口径，每条都有具名的受害者：
 * - **逐项 `trim()`**：`.env` 里 `A, B` 带空格是常态。不 trim 的话白名单存的是 `' B'`，
 *   而浏览器发来的 `Origin` 头是 `'B'`，精确匹配永不命中 —— 现场表现为"配了白名单 apk 还是跨源失败"，
 *   且没有任何一行日志指向这里。
 * - **`*` 一律丢掉并点名**：通配是 CORS 的第二大门口（SSRF 之外），而且它会"看起来像配置生效了"。
 * - **带路径的条目（`https://a.test/app`）丢掉并点名**：`Origin` 头按规范只有 scheme+host+port，
 *   带路径的那一格永远匹配不上，留着等于让人守着一个不可能命中的白名单项。
 *   只剥掉一个**纯尾斜杠**（`https://b.test/` → `https://b.test`）：那是手写的常态，
 *   不是另一条规则，规范化之后仍然走同一套精确比较。
 * - **顺序保留、去重**：这一串要原样出现在启动日志与运维文档里，长度与实际条目数必须一致。
 *
 * 与 `PORT` 同一口径：**回而不抛**——dev 环境里白名单写错不该让进程起不来，但要大声说一句。
 */
function originList(raw: Raw, name: string): string[] {
  const v = raw[name]
  if (v === undefined || v === '') return []
  const out: string[] = []
  const dropped: string[] = []
  for (const piece of v.split(',')) {
    const item = piece.trim()
    if (item === '') continue
    if (item === '*') { dropped.push(item); continue }
    let normalized: string
    try {
      const u = new URL(item)
      if (u.protocol !== 'https:' && u.protocol !== 'http:') { dropped.push(item); continue }
      if (u.hostname === '') { dropped.push(item); continue }
      // Origin 头不带路径/查询/片段：这三处一旦非空，这一格就永远匹配不上。
      const hasPath = u.pathname !== '' && u.pathname !== '/'
      if (hasPath || u.search !== '' || u.hash !== '') { dropped.push(item); continue }
      normalized = u.origin
    } catch {
      dropped.push(item)
      continue
    }
    if (!out.includes(normalized)) out.push(normalized)
  }
  if (dropped.length > 0) {
    console.warn(`启动警告：环境变量 ${name} 里有 ${String(dropped.length)} 项被丢掉：${dropped.join(', ')}。`
      + '白名单只认精确的 Origin（形如 https://a.test，不带路径、不用通配 *），被丢掉的项不会放行任何跨源请求。')
  }
  return out
}

/** RFC 8292 承认的两种 contact 形态（`mailto:` 或 `https:`），后面必须还有内容。 */
const VAPID_SUBJECT_SHAPE = /^(?:mailto:|https:)\S+$/

/** `web-push` 的 `generateVAPIDKeys()` 交出的公钥形状：65 字节的未压缩 P-256 点，`0x04` 开头。 */
const isUncompressedP256Point = (b64url: string): boolean => {
  const bytes = Buffer.from(b64url, 'base64url')
  return bytes.length === 65 && bytes[0] === 0x04
}

/**
 * 私钥的两条合法来源与**一次折算**：`web-push` 自己产出的 **32 字节裸 d**（base64url）原样收下，
 * 运维从 openssl 那条路拿到的 **PKCS#8 DER** 在这里就折成裸 d 再交出去。
 *
 * 为什么必须在 config 这一层折、而不是留给用的人：实测 `web-push` 的签名函数对私钥只认
 * `decoded.length === 32`，喂 DER 得到的是 `Vapid private key should be 32 bytes long when decoded` ——
 * 于是"config 收下了、通道构造载荷时才抛"，`isUsablePrivateKey` 那种"两种都收"的宽进会把一把
 * **永远签不出来的密钥**放进配置里：dispatcher 每一轮都拿到 `retry`、台账里 `attempts` 一路涨到上限，
 * 而现场只看到"推送就是不来的"。折在这里，交出去的那一枚必然是库能用的那一枚。
 * 其余（`ssh` 私钥、PEM 文本、半截 base64、非 P-256 曲线）一律不算密钥。
 */
function normalizePrivateKey(b64url: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(b64url)) return null
  const bytes = Buffer.from(b64url, 'base64url')
  if (bytes.length === 32) return b64url
  try {
    const key = createPrivateKey({ key: bytes, format: 'der', type: 'pkcs8' })
    if (key.asymmetricKeyType !== 'ec') return null
    const jwk = key.export({ format: 'jwk' }) as { crv?: string; d?: string }
    if (jwk.crv !== 'P-256' || typeof jwk.d !== 'string') return null
    return jwk.d
  } catch {
    return null
  }
}

/**
 * 三枚 VAPID 键的解析（spec §7.5）。三种结局：
 * 1. **一个都没设** → `null`，并且**不吭声**：这是本机与开发环境的常态，喊叫只会把真正的警告淹掉。
 * 2. **半套** → `null` + 中文点名缺哪一枚：设了一半的人真的以为推送开了，这一句是说给他听的。
 * 3. **齐全但形态不对** → `null` + 中文点名是哪一个键不对（公钥形状 / 私钥不可用 / subject 形态）。
 *
 * 三种结局都不抛：推送没配好不该让整台服务器起不来（与 `PORT` 同口径的"回而不抛"），
 * 但**绝不允许**留下一个"看着像已启用"的半成品配置 —— 那正是 brief 里"不许假装能推"那一格。
 */
function vapidOf(raw: Raw): VapidKeys | null {
  const publicKey = raw.VAPID_PUBLIC_KEY ?? ''
  const privateKey = raw.VAPID_PRIVATE_KEY ?? ''
  const subject = raw.VAPID_SUBJECT ?? ''
  if (publicKey === '' && privateKey === '' && subject === '') return null

  const named = (why: string): VapidKeys | null => {
    console.warn(`启动警告：${why}，Web Push 通道本次不启用（reminder 的推送投递会被逐轮跳过）。`
      + '需要开启就用 node tools/make-vapid.mjs 生成一对密钥，三枚键一起设进 .env。')
    return null
  }

  const missing = [
    ...(publicKey === '' ? ['VAPID_PUBLIC_KEY'] : []),
    ...(privateKey === '' ? ['VAPID_PRIVATE_KEY'] : []),
    ...(subject === '' ? ['VAPID_SUBJECT'] : []),
  ]
  if (missing.length > 0) return named(`VAPID 三枚键只设了 ${String(3 - missing.length)} 枚，缺 ${missing.join(', ')}`)
  if (!isUncompressedP256Point(publicKey)) return named('VAPID_PUBLIC_KEY 不是 base64url 的 65 字节未压缩 P-256 点（0x04 开头）')
  const privateKeyRaw = normalizePrivateKey(privateKey)
  if (privateKeyRaw === null) return named('VAPID_PRIVATE_KEY 读不出一把 P-256 私钥（要 base64url 的 32 字节裸密钥或 PKCS#8 DER）')
  if (!VAPID_SUBJECT_SHAPE.test(subject)) return named('VAPID_SUBJECT 必须是 mailto: 或 https: 开头的一串联系地址（RFC 8292 只认这两种）')
  // 公钥与私钥必须是**同一对**：半套的另一半（公钥来自另一对密钥）签出来的 JWT，`aud` 对得上、
  // 签名却验不过，浏览器只会安静地把这条推送丢掉 —— 所以这里用私钥重新导出公钥比对一次。
  const publicFromPrivate = publicPointOfPrivateKey(privateKeyRaw)
  if (publicFromPrivate !== null && publicFromPrivate !== publicKey) {
    return named('VAPID_PUBLIC_KEY 与 VAPID_PRIVATE_KEY 不是同一对密钥（公钥指到别人的私钥上，签出的 JWT 没人验得过）')
  }
  return { publicKey, privateKey: privateKeyRaw, subject }
}

/**
 * 邮箱地址的**形态**闸门。只挡"一眼就不像地址"的那类（没有 `@`、有空白、`@` 后面没有点），
 * 不做 RFC 5322 全语法 —— 这一层的目的不是判真伪（那只有真发一封信才知道），
 * 而是让 `SMTP_FROM=admin` 这种手滑在启动时就被点名，而不是等第一封投递时由 SMTP 服务器回 501。
 */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** `SMTP_PORT` 的缺省：587（STARTTLS 的提交端口；465 是隐式 TLS，由 `mail-transport.ts` 按端口判）。 */
const DEFAULT_SMTP_PORT = 587

/**
 * 邮件提醒投递口的解析（P2 Task 15 / spec R-P2-9）。三种结局，与 `vapidOf()` 同一套口径：
 *
 * 1. **一个键都没设** → `null`，并且**不吭声**：本机与开发环境的常态，喊叫只会淹掉真正的警告。
 * 2. **半套 / 形态不对** → `null` + 中文点名是哪一格不对。半套（只给 host 不给 from、只给 user
 *    不给 pass）绝不"部分启用"：邮件是服务器代发的东西，用半套配置发出去的信会带着错的身份
 *    到收件人那里，而现场只会看到"邮件就是不来"。
 * 3. **齐全** → `SmtpConfig`。`user`/`pass` 要么一起给、要么一起不给（匿名中继）。
 *
 * 与 `PORT` 同一条"回而不抛"：邮件是旁路能力，配错了不该让整台服务器起不来；但**也不许**
 * 留下一个"看着像已启用"的半成品（spec §7.5「不许假装能推」的同一条理由搬到邮件上）。
 */
function smtpOf(raw: Raw): SmtpConfig | null {
  const host = (raw.SMTP_HOST ?? '').trim()
  const portRaw = raw.SMTP_PORT ?? ''
  const user = (raw.SMTP_USER ?? '').trim()
  const pass = raw.SMTP_PASS ?? ''
  const from = (raw.SMTP_FROM ?? '').trim()

  // 一个键都没设 = 这套通道没开（空串与没设同值，R23）。
  if (host === '' && portRaw === '' && user === '' && pass === '' && from === '') return null

  const named = (why: string): SmtpConfig | null => {
    console.warn(`启动警告：${why}，邮件提醒通道本次不启用（到期提醒不会发出）。`
      + '需要开启就按 docs/DEPLOY.md §2 那张表把 SMTP_HOST / SMTP_FROM（以及可选的 SMTP_PORT / SMTP_USER / SMTP_PASS）配齐。')
    return null
  }

  if (host === '') return named('SMTP_HOST 没设')
  if (from === '') return named('SMTP_FROM 没设（没有发件人地址就发不出信）')
  if (!EMAIL_SHAPE.test(from)) return named('SMTP_FROM 不是一个邮箱地址')
  if ((user === '') !== (pass === '')) return named(`SMTP_USER 与 SMTP_PASS 只设了 ${user === '' ? 'SMTP_USER' : 'SMTP_PASS'}（认证要么两枚一起给，要么两枚都不给）`)

  let port = DEFAULT_SMTP_PORT
  if (portRaw !== '') {
    // 与 `positiveIntOf` 同一条"先按十进制数字串收"：`0x1d`/`1e3`/`' 587'` 一律不当端口。
    if (!/^\d+$/.test(portRaw)) return named('SMTP_PORT 不是十进制数字串')
    const n = Number(portRaw)
    if (n < 1 || n > 65_535) return named('SMTP_PORT 不在 1..65535 之内')
    port = n
  }

  return { host, port, user: user === '' ? null : user, pass: pass === '' ? null : pass, from }
}

/**
 * ntfy 发布目标的解析（2026-11-08）。与 `smtpOf()` 同一条"半套不许假装启用"：
 *
 * - `NTFY_TOPIC` 为空 → `null`，整条通道不启用（本机与开发环境常态）。
 * - `NTFY_URL` 缺省 `https://ntfy.sh`（用户明确要默认地址）；只收 http(s)，去掉尾斜杠。
 * - `NTFY_TOKEN` 可空；给了就只放进 Authorization 头，不进日志、不回显。
 *
 * topic 的形状收窄到 URL path 一段：它会被拼进 `${url}/${topic}`，允许 `/`、`?`、`#`
 * 就等于让运维把发布地址改成任意路径。这里不接受这种"灵活"。
 */
function ntfyOf(raw: Raw): NtfyConfig | null {
  const topic = (raw.NTFY_TOPIC ?? '').trim()
  if (topic === '') return null
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) {
    console.warn('启动警告：NTFY_TOPIC 只允许字母、数字、下划线与连字符（1..64 位），ntfy 推送本次不启用。')
    return null
  }
  const url = (raw.NTFY_URL ?? '').trim().replace(/\/+$/, '') || 'https://ntfy.sh'
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    console.warn('启动警告：NTFY_URL 不是一个合法 URL，ntfy 推送本次不启用。')
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    console.warn('启动警告：NTFY_URL 只支持 http(s)，ntfy 推送本次不启用。')
    return null
  }
  const token = (raw.NTFY_TOKEN ?? '').trim()
  return { url, topic, token: token === '' ? null : token }
}

/**
 * 由裸 d 反推未压缩公钥点（65 字节 base64url）。
 * 走 `createECDH().setPrivateKey(d).getPublicKey('uncompressed')` 而不是 JWK：
 * 实测 Node **拒绝**只带 `d` 的 EC 私有 JWK（`Invalid JWK EC key`，x/y 也必须给），
 * 而这一格要的恰恰是"只有私钥也能把公钥算出来"—— 所以用曲线上的标量乘法那条路。
 * 推不出来就回 null 并**放行**（不把"验不了"当成"不匹配"，那会让一把好密钥因为 Node 版本差异起不来）。
 */
function publicPointOfPrivateKey(rawD: string): string | null {
  try {
    const curve = createECDH('prime256v1')
    curve.setPrivateKey(Buffer.from(rawD, 'base64url'))
    return curve.getPublicKey('base64url', 'uncompressed')
  } catch {
    return null
  }
}
