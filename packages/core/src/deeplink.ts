/**
 * `tupor://` 深链的唯一语义来源（P3 批4 / P2 并流）。
 *
 * 这里只放**纯函数**：解析、编号生成、定长比对、发起 URL 的拼接。三端（apk、桌面、将来的
 * 其它壳）读的是同一份形状 —— 两份拆串逻辑各自漂的代价不是编译错误，而是"手机能登、桌面收不到"
 * 这种只在某一端出现的死路。
 *
 * ## 为什么不用 `new URL` 判路由
 *
 * 非特殊 scheme 的 `tupor://…` 在不同引擎里解析不一样：Chrome 113 给 `host=''`、`pathname='//auth'`，
 * Chrome 153 与 jsdom / whatwg-url 给 `host='auth'`。同一串输入、两种相反的答案，
 * 按 `new URL` 的 host 判路由的写法在单测里全绿、在旧引擎真机上永远收不到东西
 * （深链登录那一格就是这么红的）。所以这里按字符串手工拆：`#` 之前是路由、之后是片段。
 */

export interface AuthHandoff {
  access: string
  refresh: string
  expiresIn: number
}

export type ParsedLink =
  | { kind: 'auth'; handoff: AuthHandoff; clientNonce: string }
  | { kind: 'task'; taskId: string }
  | { kind: 'reject'; reason: string }

export const DEEP_LINK_BAD = '这条登录回跳读不出凭据'

/** `tupor://task/` 前缀（小组件每行的 PendingIntent 就是按这一枚形状拼的，两边逐字符一致）。 */
const TASK_PREFIX = 'tupor://task/'

/** 编号的字节数：16 字节 → base64url 22 个字符，落在服务器 `CLIENT_NONCE_MIN..MAX` 之间。 */
const NONCE_BYTES = 16

/**
 * 生成这一趟登录的编号（base64url）。
 *
 * 只有 `crypto.getRandomValues` 这一条路：它不在就是环境坏了，而不是"那就用 Math.random"——
 * 一枚可预测的编号等于这一环没上。
 */
export function newClientNonce(): string {
  const c = (globalThis as unknown as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto
  if (typeof c?.getRandomValues !== 'function') throw new Error('这台设备没有可用的随机数来源，登录发起不了')
  const bytes = new Uint8Array(NONCE_BYTES)
  c.getRandomValues(bytes)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * 定长比对两枚编号。
 *
 * 为什么不是 `a === b`：字符串的 `===` 在第一个不同的字符处就返回，读得出"第几位开始不同"。
 * 编号不是长期密钥（它一次一换、也不出这台设备），所以这里要的不是密码学强度，而是
 * **"别在比对之前先按长度短路"** —— 长度差本身就是第一位差异，折进 diff 里继续走完。
 *
 * `expected` 为空 / null 时永远为假：没有发起过登录却收到一份交接，是自定义协议处理器的标准攻击面。
 */
export function nonceMatches(got: string, expected: string | null | undefined): boolean {
  if (expected === undefined || expected === null || expected === '') return false
  const enc = new TextEncoder()
  const a = enc.encode(got)
  const b = enc.encode(expected)
  const n = Math.max(a.length, b.length)
  let diff = a.length ^ b.length
  for (let i = 0; i < n; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

/**
 * 发起那一跳的地址：`<apiBase>/auth/native/start?nonce=<设备编号>`。
 *
 * 编号走查询串是有意的：服务器只有拿到它才能把"哪台设备发起的"编进签名，回跳时才有东西可比。
 * 它一次一换、也不出这台设备，所以不必当成长期密钥藏起来。
 */
export function startLoginUrl(apiBase: string, nonce: string): string {
  return `${apiBase.replace(/\/+$/, '')}/auth/native/start?nonce=${nonce}`
}

/**
 * 一条深链的解析口（登录回跳与任务跳转共用这一次手工拆）。
 *
 * 登录回跳的严格形状：`tupor://auth#` 后面四件 `access_token` / `refresh_token` / `expires_in` /
 * `state`（`state` 是端上自己那枚编号，服务器只回显它）。缺凭据整条拒；`expires_in` 读不懂时
 * 给 0（"不知道"），不把格式问题伪装成"凭据坏了"。
 *
 * 任务那一支的严格形状：`tupor://task/<一段非空 id>`，可带尾斜杠、可带 fragment。
 * id 从字符串上原样截出，逐字符等于小组件 PendingIntent 拼进去的那一枚。
 */
export function parseDeeplink(raw: string): ParsedLink {
  const hashAt = raw.indexOf('#')
  const head = hashAt === -1 ? raw : raw.slice(0, hashAt)
  if (head.startsWith(TASK_PREFIX)) {
    const seg = head.slice(TASK_PREFIX.length)
    const id = seg.endsWith('/') ? seg.slice(0, -1) : seg
    // 空 id、第二段、查询串混进路由段 —— 一律不算任务深链。
    if (id === '' || id.includes('/') || id.includes('?')) return { kind: 'reject', reason: DEEP_LINK_BAD }
    return { kind: 'task', taskId: id }
  }
  if (!/^tupor:\/\/auth\/?$/.test(head)) return { kind: 'reject', reason: DEEP_LINK_BAD }
  const q = new URLSearchParams(hashAt === -1 ? '' : raw.slice(hashAt + 1))
  const access = q.get('access_token')
  const refresh = q.get('refresh_token')
  if (!access || !refresh) return { kind: 'reject', reason: DEEP_LINK_BAD }
  const exp = Number(q.get('expires_in'))
  return {
    kind: 'auth',
    handoff: { access, refresh, expiresIn: Number.isFinite(exp) && exp > 0 ? exp : 0 },
    // 缺字段就当空串交下去，让比对那一环去拒 —— 在这里判成"格式错"会把
    // "别人塞进来的旧口径深链"与"读不出凭据"混成同一句话，查现场时分错类。
    clientNonce: q.get('state') ?? '',
  }
}
