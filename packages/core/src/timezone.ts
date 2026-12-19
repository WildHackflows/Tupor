/**
 * R-P3-Z 裁决 2：账号时区那一格的**形状判断只许有一份**，它住在这里。
 *
 * 为什么必须离开 `apps/server/src/routes/me.ts`：那台 Android 14 模拟器的 apk WebView
 * （Chrome/153.0.8010.57）里 `Intl.DateTimeFormat().resolvedOptions().timeZone` 量到的读数是
 * `+00:00`（控制器 2026-10-10 取证，`.superpowers/sdd/2026-10-05-tupor-p3/tz-finding-2026-10-10.md`），
 * 而 `+00:00` 过不了服务器那道闸门 ⇒ 那一跳永远是 400。端上要在发请求**之前**用同一道门筛它，
 * 就只有一个选择：门搬到两端都 import 得到的地方。抄第二份正则 = 迟早漂出第三份（本仓抓过多次）。
 *
 * 全站不维护时区白名单（spec §5 只要 IANA 名）：这里有的只是"像不像一个区名"的形态判断，
 * 存在性交给宿主 `Intl`，候选清单由浏览器自己给（`Intl.supportedValuesOf('timeZone')`，
 * 见 `apps/web/src/views/SettingsView.vue` 那一格）。
 */

/**
 * `users.timezone` 的列宽（与 `apps/server/src/repos/users.ts` 的 `setTimezone` 同一口径，
 * 两头不许各写一份）：形状闸门与写入前的截断读的都是这一枚。
 */
export const TIMEZONE_MAX_LENGTH = 64

/**
 * IANA 时区名的**形态**闸门：`Region/City`、`Region/City/Sub`，以及没有斜杠的 `UTC`
 * （`{0,2}` 而不是计划正文的 `{1,2}` —— 库里 `users.timezone` 的缺省值就是 `UTC`，
 * 把用户设回自己国家之外的"UTC"判成非法输入，等于让设置页存不回它自己默认的那一格）。
 *
 * 形态先行、`Intl` 在后，是有意的两道：正则把 `UTC'); DROP TABLE users;--` 这类
 * 根本不像时区的字符串在碰到 SQL 之前就挡掉（顺带把长度钉在 64 以内），`Intl` 只负责
 * "这个名字在 IANA 数据库里到底存不存在"。两道都不能省：省掉形状那一道，
 * `+00:00` / `+08:00` 这种**偏移形态**会被 `Intl` 原样收下（宿主 Node 24 实测），
 * 于是 `views.ts` 的 `dayBounds` 收到一个它算不出 DST 的值。
 */
const IANA_SHAPE = /^[A-Za-z]{1,32}(?:\/[A-Za-z0-9_+-]{1,32}){0,2}$/

/**
 * 合法就返回 IANA 的**规范名**（`resolvedOptions().timeZone`），非法返回 `null`。
 * 规范化不是顺手的美化：`Intl` 认大小写与空白不敏感（`asia/shanghai` 也收），
 * 原样入库就会让同一个时区在库里以七八种写法共存，而 Task 24 的"今日边界"按这一列算日界。
 */
export function canonicalIanaTimezone(raw: string): string | null {
  if (!IANA_SHAPE.test(raw)) return null
  try {
    const zone = new Intl.DateTimeFormat('en-CA', { timeZone: raw }).resolvedOptions().timeZone
    return zone.length <= TIMEZONE_MAX_LENGTH ? zone : null
  } catch {
    return null
  }
}
