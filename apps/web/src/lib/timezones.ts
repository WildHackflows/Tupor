/**
 * 设置页那一格时区选择器的候选来源（R-P3-Z 裁决 4）。
 *
 * **这里没有、也不许有一份时区白名单**（spec §5：全站不维护白名单，只认 IANA 名）。
 * 理由写在这里而不是只写在提交信息里：这一格最容易被下一个人"顺手优化"成
 * `const COMMON = ['Asia/Shanghai', 'UTC', …]` 二十枚常量 —— 那就是一枚谁也没维护的表，
 * 搬家去 `Pacific/Kiritimati` 的用户从此在界面上找不到自己的区，而代码看起来还在"支持时区"。
 *
 * 所以候选只有两个来源，按顺序：
 * ① **浏览器自己给的那一份**：`Intl.supportedValuesOf('timeZone')` 是宿主实现里那份 IANA
 *   数据库的快照（Node 24 / Chromium 113+ 有，实测 418 枚），我们只负责把它列出来。
 * ② 拿不到就**退回手输 + 服务器校验**：老引擎、非浏览器宿主、或 `supportedValuesOf` 缺席时，
 *   界面给一枚文本框，值照旧打 `PATCH /api/me`，收不收由 `packages/core` 那道形状门 +
 *   `Intl` 存在性说了算，非法就是服务器那句中文。这一条不是兜底装饰，它是②存在的意义：
 *   **没有候选清单也不能没有出口** —— 这一刀要修的正是"没有出口"。
 *
 * 账号自己那一个值永远并进候选里：`Intl.supportedValuesOf('timeZone')` 给的是**主要**时区，
 * 不含 `UTC`（Node 24 实测 `includes('UTC') === false`），而 `UTC` 恰好是库里那一列的缺省值 ——
 * 不并进来，设置页就会显示着一个"当前值不在选项里"的下拉，用户一打开就改掉了自己的设置。
 *
 * 同一句实测也要连着读：那一枚清单里也没有 `Etc/*` 与 `America/Argentina/Buenos_Aires` 这类
 * **链接名**（它们全是服务器收得下的合法 IANA 名）。也就是说下拉挑不到它们，
 * 而手输那一态只在该引擎没有 `supportedValuesOf` 时才出现 —— 这是这一格交回去时点名的
 * "已知不足"（`Etc/GMT+12` 那种地方总有对应的 primary 名可挑，如 `Pacific/Kwajalein`，
 * 所以缺陷是"挑不到那一枚名字"而不是"无处可去"）。补它要在下拉之外另开一格手输，
 * 那要动的是这一屏的控件形状，不归这一刀。
 */

/** 候选这一格的两态：有一份可以挑的清单，或者只能手输。 */
export type TimeZoneChoices = { kind: 'list'; options: string[] } | { kind: 'manual' }

/**
 * 宿主那一份清单；拿不到一律 `null`（不返回空数组 —— 空数组会被当成"清单是空的"而不是"没有清单"，
 * 于是界面会渲染出一枚谁也选不中的下拉，那正是这一格最不想要的样子）。
 */
export function hostTimeZones(): string[] | null {
  // `lib: ES2023` 里还没有 `Intl.supportedValuesOf` 的类型（它是 ES2024），所以按形状收窄一次，
  // 不用 `any`：拿不到这一枚方法就是这一格定义里的第二种情形，走手输那条路。
  const reader = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf
  if (typeof reader !== 'function') return null
  try {
    const list = reader.call(Intl, 'timeZone')
    return Array.isArray(list) && list.length > 0 ? list : null
  } catch {
    return null
  }
}

/** 纯函数那一半（用例直接喂清单，不碰宿主）：没有清单（`null` 或空数组）就是手输那一态。 */
export function choicesFrom(list: string[] | null, current: string): TimeZoneChoices {
  if (list === null || list.length === 0) return { kind: 'manual' }
  const merged = !current || list.includes(current) ? list : [...list, current].sort()
  return { kind: 'list', options: merged }
}

/** 视图唯一调的那一枚：把宿主那一份清单并进账号现值之后交出去。 */
export function timeZoneChoices(current: string): TimeZoneChoices {
  return choicesFrom(hostTimeZones(), current)
}
