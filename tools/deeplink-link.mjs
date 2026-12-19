/**
 * `tools/smoke-deeplink.mjs` 里那两只纯函数拆出来单独放一份，只有一个理由：
 * 那把工具的文件头一起 `requireDevice()`，没有设备时**根本 import 不进来**，
 * 于是"⑧ 用的编号是从设备上读回来的那一枚"这一格在没设备的机器上连测都测不了。
 * 拆出来之后形状可以单测（`apps/server/test/smoke-deeplink-link.test.ts`），
 * 运行时那半截仍只能在 `emulator-5554` 上验 —— 两边各说什么，见那把工具的头部。
 *
 * 口径来自计划 R-P3-W §3.4：`state` 那一位是**端上生成的编号**，
 * 手工拼出来的假编号从此不被应用认出（⑧ 必须用设备上真正发出去的那一枚）。
 */

/** 与 `apps/web/src/lib/secure-store.ts` 的 `PENDING_LOGIN_KEY` 同一串。 */
export const PENDING_KEY = 'tupor.pending_login_nonce'

/** 编号的下界，与 `native-login.ts` 生成那 16 字节 base64url 同口径；短到这个程度就当"没有"。 */
export const PENDING_MIN = 16

/**
 * 深链的形状：`tupor://auth#access_token=…&refresh_token=…&expires_in=…&state=<端上编号>`。
 * `nonce` 是**必填**的第二个参数 —— 少了它就得回到 `${tag}.S` 那种手工假链接，
 * 而那正是这一刀要废掉的口径（参数不设缺省值是有意的：漏传会当场编译/运行报错，而不是静默拼出一条应用不认的链）。
 */
export function linkFor(tag, nonce) {
  if (typeof nonce !== 'string' || nonce.length === 0) throw new Error('linkFor 必须给一台设备发出去的那枚编号')
  return `tupor://auth#access_token=${tag}.A&refresh_token=${tag}.R&expires_in=900&state=${nonce}`
}

/**
 * 那座桥的返回值摊平成"这一枚能不能用"：读不回来、不是字符串、短于下界都算"设备上还没有"。
 * 这一层必须存在而不是 `?? null` 一穿了事：应用比对时把空串也当可比对的值（`nonceMatches(x, '')`），
 * 工具要是把 `''` 当有效编号读回来，就会拼出一条"两边都空所以算认出"的链接 —— 那是假绿。
 */
export function pendingFromStore(raw) {
  const value = raw?.value?.value
  return typeof value === 'string' && value.length >= PENDING_MIN ? value : null
}
