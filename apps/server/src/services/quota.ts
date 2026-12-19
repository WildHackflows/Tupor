import { QUOTA } from '../db/connection.js'
import { countLive, type Db } from '../repos/items.js'

/**
 * 配额服务（spec §5：每用户 20,000 行任务、1,000 个清单、500 个标签）。
 * 数字只有 `db/connection.ts` 的 `QUOTA` 这一份来源，本文件不许出现第二个字面量 ——
 * `GET /api/me` 报给前端的用量与 push 侧的判定必须出自同一处，否则界面显示"还有余量"
 * 而提交被 413 拒掉，用户看到的就是一台自相矛盾的服务器。
 */

/** 三档配额的表名（`QUOTA` 的键）。`task_tags` / `reminders` / `calendar_events` 不在其中（spec §5 只给这三档）。 */
export type QuotaTable = keyof typeof QUOTA

/**
 * 拒绝体带的是机器可读的四件东西：`code` 给客户端分流（413 的 `QUOTA_EXCEEDED` 走
 * `engine.ts` 的配额分支置 `blocked:'quota'`），`limit_kind` 与 `usage`/`limit` 给界面
 * 把"哪一档满了、现在多少、上限多少"说出来。中文文案不在这里生成（H5：控制流永不按中文分支）。
 */
export type QuotaResult =
  | { ok: true }
  | { ok: false; code: 'QUOTA_EXCEEDED'; limit_kind: QuotaTable; usage: number; limit: number }

/**
 * 表名必须真的有一档配额。`QuotaTable` 在编译期已经挡住，但调用方（Task 19 的 push）拿到的是
 * 负载里的字符串，那里迟早会有一次 `as` 收窄 —— 传进 `reminders` 之类的名字时，
 * `QUOTA[table]` 是 `undefined`，`usage + delta <= undefined` 恒假，于是那张表被永久判为"超额"。
 * 与其留下一个静默的永拒分支，不如在这里大声抛（500 是可重试的服务器错误，不是用户的墙）。
 */
function limitOf(table: QuotaTable): number {
  const limit = QUOTA[table]
  if (typeof limit !== 'number') throw new Error(`配额判定收到了没有配额这一档的表名：${String(table)}`)
  return limit
}

/**
 * 「再加上 `incomingDelta` 行还放得下吗」。
 *
 * 口径三条，缺一不可：
 * 1. **只数活跃行**（`countLive`：`deleted_at IS NULL`）。墓碑在回收站里，不该卡住新任务；
 *    超过 30 天的墓碑还会被 janitor（Task 20）清掉，把额度还回来。
 * 2. **已完成仍占额度**。勾掉不等于删除，服务器那一行还在，成本就是真的。
 * 3. `incomingDelta` **只能是"本批对活跃行数的净变化"**（R27-6 + Task 20 §6-2 + Task 21）：
 *    服务器还没有这个 id 的活行、从回收站被恢复的墓碑，各算 +1（墓碑本来不占额度，恢复成活行就是
 *    重新占一格）；本批把一条活行改成墓碑算 -1。把批内每一行都算成 +1 的话，
 *    一个已有 19,500 条任务的用户推送 500 行**旧任务的编辑**就会被判成 20,000+ 而撞 413，
 *    离线时"建了又删"的那一行在满额账号上也永远推不上去，而
 *    客户端置起 `blocked:'quota'` 那面不会自己消失的墙、同步彻底停摆 —— 那是生产事故，不是防误用。
 *    同时它必须是非负整数：负数会把这一档直接判空（`usage - 1 <= limit` 恒真）。
 *    净结果为负时由调用方夹到 0（`repos/sync.ts` 的 C-2）—— 归还多于占用意味着结束时比开始时更少，
 *    开始时合法则结束时必然合法。
 *
 * 边界是"到界放行"：`usage + delta <= limit`。刚好等于上限那一行仍可写，越界一条才拒。
 */
export function assertQuota(db: Db, userId: string, table: QuotaTable, incomingDelta: number): QuotaResult {
  if (!Number.isInteger(incomingDelta) || incomingDelta < 0) {
    throw new Error(`配额判定收到了非法的新增行数：${String(incomingDelta)}（必须是非负整数）`)
  }
  // 先取上限再数行：表名不在三档里时，`countLive` 会因为拿不到语句模板而先抛一句驱动的英文错，
  // 把这里想说的话（"这一档根本没有配额"）盖掉。顺序调过来才是那句中文。
  const limit = limitOf(table)
  const usage = countLive(db, table, userId)
  return usage + incomingDelta <= limit
    ? { ok: true }
    : { ok: false, code: 'QUOTA_EXCEEDED', limit_kind: table, usage, limit }
}
