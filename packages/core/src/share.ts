/**
 * 系统分享那份 outbox 的**跨语言契约**（Task 27 / 判据 7，照 `widget.ts` 的 `WIDGET_SNAPSHOT_FILE` 先例）。
 *
 * 现场：手机系统分享面板把一段文字分享进 Tupor，走的是原生 `SEND` intent —— `ShareActivity` 拿到
 * `EXTRA_TEXT` 后**只追加写这一份文件**（不碰网络、不算哈希，任务书 §2 事实 2），JS 侧在轮末与
 * 冷启动把它 drain 掉、复用 `/share-target` 那一屏确认后经 `addTask` 唯一写路径落库。
 * 写出侧在 Java、读取侧在 JS：文件名与条目字段名两边各写一份就是下一个漂移点 ——
 * 名字漂一个字符，症状是"分享了半天，应用永远说没收到"，而两边各自单测都绿
 * （Java 没有测试跑手，对账钉子见 `apps/web/test/share-activity-literals.test.ts`）。
 */

/**
 * 盘上那份分享清单的文件名。**裸文件名**：目录由读侧与写侧各自的那一句给
 * （JS 用 `Directory.Data`、Java 用 `context.getFilesDir()`，Android 上实测同一个目录，R-P3-Y-4），
 * 名字里带路径就等于把那条同源路径拆成两处。
 */
export const SHARE_OUTBOX_FILE = 'share-outbox.json'

/**
 * 一条待确认的分享。字段名就是 JSON 里的字面量 —— Java 侧 `JSONObject.put("title", …)` 那些串
 * 与这里逐字符同源（由源码级用例钉住）。`id` 由 Java 生成（`UUID.randomUUID()`，人类分享动作
 * 的节奏下不会相撞），JS 侧按它做**认领/划除**：写回前重读盘上那份、不认识的一律保留（任务书 §4 并发形状）。
 * `title`/`url` 允许空串 —— 系统分享纯文本是常态，标题的三级退路住在 `apps/web/src/lib/share-dedup.ts`。
 */
export interface ShareOutboxEntry {
  id: string
  title: string
  text: string
  url: string
  /** 原生收到的那一刻（epoch ms，`System.currentTimeMillis()`）：只作排查读数，不参与任何判据。 */
  received_at: number
}

const isString = (v: unknown): v is string => typeof v === 'string'

/** 形状护栏：半截条目/串了类型的条目进不了 drain（判据 6 的纯层半边 —— 宁可当没看见，不许建出一条缺德任务）。 */
export function isShareOutboxEntry(v: unknown): v is ShareOutboxEntry {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const o = v as Record<string, unknown>
  return isString(o['id']) && o['id'] !== ''
    && isString(o['title']) && isString(o['text']) && isString(o['url'])
    && typeof o['received_at'] === 'number' && Number.isFinite(o['received_at'])
}
