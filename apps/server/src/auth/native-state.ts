import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * 深链登录（P3 批4 / spec §4）里那一枚 `state` 的唯一出入口。
 *
 * 它要同时挡住的四件事，每一件都对应一条用例：
 * 1. **伪造**：没有 `JWT_SECRET` 就签不出可被接受的 state —— 否则任何人构造一个
 *    `tupor://auth#access_token=…` 之前，可以先构造一个"看起来是我们自己发的"回调；
 * 2. **重放**：签过的一次性 nonce 会被记在这里，同一枚 state 用第二次就拒。
 *    授权码本身在认证中心侧已经是一次性的，但"码 → token"这一跳是我们的代码，
 *    重放它等于把同一个会话凭据往深链里再吐一次；
 * 3. **过期**：10 分钟的寿命（登录这一跳的正常耗时是秒级），过期就当无效，
 *    不做"再签一枚"的自动续期 —— 用户重发一次 `/auth/native/start` 就行，
 *    换来一条中文错误比换成一个可以反复使用的凭据好。
 * 4. **冒名（R-P3-W）**：payload 里第三段 `clientNonce` 由设备生成、被签名锁住、回跳时原样回显，
 *    端上拿它比对"是不是我发出去的那一次"。这一段在本层只保证"改不动"与"不越界"，
 *    比对本身在端上 —— 见文件末尾那条"还有一条这一层挡不住的"。
 *
 * 已知边界（不许假装没有）：`consumed` 是**进程内**的集合，所以"一次性"只在单实例内成立。
 * 今天这个容器就是单实例（`deploy/docker-compose.yml` 没有 replicas），将来横向扩容要把它换成
 * SQLite 里的一张短表或会话表的一部分 —— 那时改的是这里，不是路由。
 * 集合有上限（`MAX_CONSUMED`）：登录被反复放弃也不许把这个进程吃穿，超了就按最早进来 eviction。
 *
 * 还有一条**这一层挡不住**的（计划 R-P3-W §2）：签名 / 一次性 / 过期挡的是网络侧伪造与重放，
 * 挡不住"第三方自己走完一遍 start/callback，把**它自己账号**的合法深链塞进受害者的设备"——
 * 那种 state 每一环都合法。补上的那一环是 payload 里的第三段 `clientNonce`：编号由设备生成、
 * 设备本地暂存、回跳时端上比对。服务器这一侧只负责把它锁进签名并原样回显，
 * **真正的门在端上**（`apps/web/src/lib/native-login.ts` 的 `nonceMatches`）。
 */
const TTL_MS = 10 * 60_000
const MAX_CONSUMED = 2048

/** 已用过的 nonce，按插入顺序淘汰（Set 本身就是插入序，配合一个队列够用）。 */
const consumed = new Set<string>()
const order: string[] = []

function markConsumed(nonce: string): void {
  if (consumed.has(nonce)) return
  consumed.add(nonce)
  order.push(nonce)
  while (order.length > MAX_CONSUMED) {
    const dead = order.shift()
    if (dead !== undefined) consumed.delete(dead)
  }
}

const signatureOf = (secret: string, payload: string): string => createHmac('sha256', secret).update(payload).digest('base64url')

/**
 * 端上那枚 `nonce`（`clientNonce`）的上下界。R-P3-W §3：编号由**设备**生成、服务器只负责把它编进
 * 签名 payload 并回显，所以这一层要替设备守住形状 —— 上界尤其要紧：这一枚是要原样进深链 fragment 的，
 * 不设界就等于允许任何人往 logcat 与工具日志里塞任意长的串。
 * 路由的清洗只走 `core` 的 `clean` 这一份，界值在这里导出，别让两处各写一个数字。
 */
export const CLIENT_NONCE_MIN = 16
export const CLIENT_NONCE_MAX = 64

/**
 * 签一枚 state。`now` 由调用方给（测试要能造过期那一格）。
 *
 * `clientNonce` 是**设备自己生成**那枚编号（计划 R-P3-W §3）。payload 从 `exp.nonce` 变成
 * `exp.nonce.clientNonce`：签名因此把"这一次登录是哪台设备发起的"也一起锁住了 ——
 * 第三方既改不了它（改了就验签不过），也不能拿自己那一趟的编号冒充别人的设备。
 * 缺省给空串只为让既有用例自己签一枚"没有编号"的 state 试旧形状；线上 `/start` 必须带。
 */
export function signState(secret: string, now: number, clientNonce = ''): string {
  const nonce = randomBytes(12).toString('base64url')
  const payload = `${now + TTL_MS}.${nonce}.${clientNonce}`
  return `${payload}.${signatureOf(secret, payload)}`
}

export type StateVerdict = 'ok' | 'malformed' | 'bad-signature' | 'expired' | 'replayed'

/**
 * 校验并**消费**一枚 state。只有返回 `ok` 时才算通过；返回别的值时调用方必须当作"这一跳作废"，
 * 尤其不许把 token 往深链里塞。失败原因分成枚举而不是拼一句中文，是因为错误文案归路由管，
 * 而这里要能被两种用例复用（callback 的 400 与测试里的直接断言）。
 *
 * 三步的顺序是有意的（R-P3-W §3.2）：**签名 → 过期 → 一次性**。
 * 先验签，坏的人才读不出任何结构；过期排在消费之前，一枚放太久的 state 不该顺手把 nonce 烧掉；
 * 一次性排最后 —— 只有真要放行的那一趟才烧掉它。
 *
 * **这一层不比编号**：服务器手里没有第二份可比对的编号（那枚是设备生成的，`/callback` 只带得回签名串，
 * 而签名串里那一段自己跟自己比永远相等）。所以这里只保证两件事：编号**被签名锁住**（改它就验签不过）、
 * 长度不越界。真正的门在端上 —— `apps/web/src/lib/native-login.ts` 的 `nonceMatches`，
 * 那里才有"我发出去的那一枚"。把比对写成这一层的一个可选入参会得到一条**生产上永远走不到的分支**
 * （2026-10-10 控制器复核时摘掉的就是它），而一条走不到的分支既不会被设备上的现场红，也不会被将来的改动红。
 */
export function verifyState(secret: string, state: unknown, now: number): StateVerdict {
  if (typeof state !== 'string') return 'malformed'
  const parts = state.split('.')
  if (parts.length !== 4) return 'malformed'
  const [expText, nonce, clientNonce, sig] = parts as [string, string, string, string]
  const exp = Number(expText)
  if (!Number.isFinite(exp) || nonce.length < 8 || sig.length < 16) return 'malformed'
  if (clientNonce.length > CLIENT_NONCE_MAX) return 'malformed'
  const payload = `${expText}.${nonce}.${clientNonce}`
  const want = Buffer.from(signatureOf(secret, payload), 'utf8')
  const got = Buffer.from(sig, 'utf8')
  // 长度不等时 timingSafeEqual 会抛，所以先比长度再比内容（比较本身要恒定时间，签名的字节数不该被读出）。
  if (want.length !== got.length || !timingSafeEqual(want, got)) return 'bad-signature'
  if (exp <= now) return 'expired'
  if (consumed.has(nonce)) return 'replayed'
  markConsumed(nonce)
  return 'ok'
}

/**
 * 读出 state 里那一枚 `clientNonce`（路由回显 fragment 用）。
 *
 * **只能在 `verifyState` 给了 `ok` 之后用** —— 它自己不做任何验签，只是把已经拆开的 payload
 * 里那一段交回去。之所以不直接把 `verifyState` 的返回类型改成对象：那枚枚举是路由错误文案的输入，
 * 也是既有 8 条用例的形状，改它等于把"校验"和"取值"两件事焊在一起（`StateVerdict` 一旦带上 payload，
 * 调用方就有理由在 `!=='ok'` 的分支里继续读它 —— 那正是这一刀要堵的形状）。
 * 非四段形状一律给空串：宁可不回显，也不回显一段来路不明的东西。
 */
export function clientNonceOf(state: string): string {
  const parts = state.split('.')
  if (parts.length !== 4) return ''
  const clientNonce = parts[2] ?? ''
  return clientNonce.length > CLIENT_NONCE_MAX ? '' : clientNonce
}

/** 只有测试用：把进程内的"已用过"清单清空，避免用例之间互相污染。 */
export function resetStateLedgerForTests(): void {
  consumed.clear()
  order.length = 0
}
