/**
 * 分享去重的**唯一签名出口**（Task 27 的第一件事；任务书 §2 事实 1：计划 R-P3-X-3 ③ 那句
 * "Task 21 那份去重函数已经提到 apps/web/src/lib/ 的共享位置"在当时是假的 —— 这一文件把它做真）。
 *
 * 为什么必须提取：本仓现在有**两条**分享入口 —— PWA 的 `share_target`（GET query → `/share-target`）
 * 与原生 `SEND`（`ShareActivity` 追加写 outbox → JS drain）。两条入口必须共用同一份
 * `(title, 内容哈希)` 判据，各写一套就会出现"同一篇内容从系统分享进两次建两条、从 PWA 进一次建一条"
 * 这类对不上账的行为，而两边单测各自都绿（R-P3-X-3 的受害者原文）。
 * 提取之后 `apps/web/test/share-target.test.ts` 一条没动 —— 那是"没改语义"的唯一证明。
 *
 * 口径三条，逐条从 `ShareTargetView.vue` 逐字搬来，一个字没改：
 * ① 哈希走 `for…of` + `codePointAt`（**按码位**，emoji 那种代理对算一格）。它与
 *   `packages/core/src/reminder.ts` 的 `notificationId`（**逐 UTF-16 code unit**）是相反的两件事，
 *   各钉各的现场，不许互相"顺手统一"。Java 侧不参与任何哈希（任务书 §2 事实 2）：图省事在原生里
 *   再算一遍的话，它会在 emoji 那一条上永远对不上，症状是"同一篇分享每次进来都建一条新的"。
 * ② 引 `node:crypto` 才是错的 —— `apps/web/**` 里没有 Node（eslint 门 ④）。
 * ③ 判据只看**活着的**行：回收站里那一行不算重复，否则用户删完再分享就永远建不回来。
 *
 * 这里不 import `stores/data.js`：签名函数收**调用方给的行集合**（纯函数）。
 * 那样 `stores/data.ts → lib/share-outbox.js → 这里` 不会绕成 import 环（链尾那一刀是真的会走的路径）。
 */
import { LIMITS, clean, type Task } from '@tupor/core'

/** 一发分享带进来的三件（`share_target` 的 query 模板与原生 outbox 的条目形状在这里合流）。 */
export interface Shared { title: string; text: string; url: string }

/** `clean` 但不限长：只为算出"截之前本来多少字"，好把截了字这件事说出来。 */
export const unbounded = (s: string): string => clean(s, Number.POSITIVE_INFINITY)

export const firstLine = (s: string): string => s.split('\n')[0] ?? ''

/** 标题的三级退路：分享的 title → 正文第一行 → 链接（口径④，Task 21 原文照搬）。 */
export const titleSourceOf = (cur: Shared): string => {
  if (cur.title.trim() !== '') return cur.title
  const line = firstLine(cur.text)
  return line.trim() !== '' ? line : cur.url
}

/** `clean` 过两遍才是库里那一行的形状：一遍可能截出一个尾随空格，而 `validateTask` 那道 `clean` 会 trim 掉它。 */
export const settled = (s: string, max: number): string => clean(clean(s, max), max)

/** 正文 + 链接进 note（`<`/`>` 与首尾空白由 `clean` 去掉，与库里那一行同一个形状）。 */
export const noteSourceOf = (cur: Shared): string =>
  [cur.text, cur.url].filter((part) => part.trim() !== '').join('\n')

/** 最后会建出来的那一句标题与那一段正文（预告与落库逐字一致的那一份口径）。 */
export const finalTitleOf = (cur: Shared): string => settled(titleSourceOf(cur), LIMITS.title)
export const finalNoteOf = (cur: Shared): string => settled(noteSourceOf(cur), LIMITS.note)

/** 三件全空时不该摆任何写入入口（那一屏的空态与 drain 的跳过共用这一句判据）。 */
export const hasShareContentOf = (cur: Shared): boolean => finalTitleOf(cur) !== '' || finalNoteOf(cur) !== ''
/**
 * FNV-1a 32 位（`for…of` 走码点，emoji 那种代理对也算一格）。
 * 这里要的是"这一发分享的正文是不是同一份"，不是密码学意义上的不碰撞：真撞上了也只是多问一句。
 * 引 `node:crypto` 才是错的 —— `apps/web/**` 里没有 Node（eslint 门 ④）。
 */
export function contentHash(s: string): string {
  let h = 0x811c9dc5
  for (const ch of s) {
    h ^= ch.codePointAt(0) ?? 0
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

/** 幂等键 `(title, 内容哈希)`：两条入口各自的"这条是不是同一条"只认这一句（变异：只认 title 或只认 note 都各有一格红）。 */
export const signatureOf = (title: string, note: string): string => `${title}\u0000${contentHash(note)}`

/** 判据只看**活着的**行（口径③的既有半边，逐字搬来）：墓碑不算重复，删完再分享建得回来。 */
export const isShareDuplicated = (title: string, note: string, tasks: readonly Task[]): boolean =>
  tasks.some((t) => t.deleted_at === null && signatureOf(t.title, t.note) === signatureOf(title, note))
