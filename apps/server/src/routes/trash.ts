import { Router, type Request, type Response } from 'express'
import { SYNCED_TABLES, clean, type SyncRow, type SyncedTable } from '@tupor/core'
import { listTrash, purgeRow, purgeTrash } from '../repos/items.js'
import { TRASH_RETENTION_MS } from '../db/connection.js'
import type { AppDeps } from '../app.js'

/**
 * `/api/trash`：回收站（spec §5「回收站保留 30 天」、§7 API 面里那一行
 * `POST /api/trash/purge 清空回收站（物理删除）`）。三个端点，全部挂在 `requireAuth(deps)` 之后：
 *
 * - `GET /`：列出本用户还留在回收站里的墓碑（跨五张同步表，全部、不分页）。
 * - `POST /purge`：把本用户的全部墓碑物理删除 → `{ ok: true, removed: number }`。
 * - `DELETE /:table/:id`：只彻底删除回收站里的那一条 → `{ ok: true, removed: 1 }`，
 *   不存在 / 不是自己的 / 还活着的一律 404。
 *
 * **这里没有"恢复"端点，而且是故意的**（spec §6「唯一写路径 = push，不提供 REST CRUD 端点」）：
 * 恢复就是把 `deleted_at` 置空，那是一次普通的数据编辑，必须走 push 才会拿到服务器分配的 `rev`
 * 与 `effective_updated_at` —— 少了这两个，别的设备既收不到"它回来了"，下一轮 LWW 还会把这台
 * 设备的判断当基准。`trash.test.ts` 里那条"恢复 = 置空再推"钉的就是这个口径：恢复之后
 * `rev` 前进、比较基准按 push 的写法落、列表里不再有它、`countLive` 重新把它算进额度。
 *
 * 三条与 `/api/me`、`/api/sync` 一致的纪律：
 * 1. **身份只从 `req.user!` 取**。这三条处理器都靠 `app.ts` 挂上来的 `requireAuth` 保证 `req.user`
 *    存在（`me.ts` 顶部写明了理由）：这里再兜一层 `if (!req.user) return 401`，将来谁把
 *    `requireAuth` 从挂载链上摘掉，端点照样回 401、用例照样绿，而线上变成"不带头也能读别人的回收站"。
 *    让它红成 500 才对得起这条护栏。
 * 2. **本文件一行 SQL 都不写**，数据面全在 `repos/items.ts`（`listTrash` / `purgeTrash` / `purgeRow`）：
 *    归属过滤与列白名单在那一层是结构性的。越权读别人的行拿不到、别人的墓碑清不掉。
 * 3. **401 的唯一出口是 `auth/middleware.ts` 的 `unauthorized()`**（`AUTH_EXPIRED`）。本文件不写 401，
 *    更不许写 `INVALID_ROW` 的 401 —— 那会让同步引擎抢在 401 分支之前置一面不会自己消失的墙（R24-2）。
 *    这里出现的 `INVALID_ROW` 只有 400 一处（表名不认识），与 `me.ts` 的时区那一格同码同理：
 *    回收站不在引擎的 push/pull 通道上，走不进那条控制流。
 */

const SYNCED_SET: ReadonlySet<string> = new Set<string>(SYNCED_TABLES)

/** 表名只认 core 的同步表白名单：`users` / `sessions` 这类名字在碰到仓库层之前就被挡掉（400 而不是 500）。 */
function isSyncedTable(t: string): t is SyncedTable {
  return SYNCED_SET.has(t)
}

/**
 * `NOT_FOUND` 是本任务新加的子码：越权访问他人 id 出 404 而不是 403（spec §7「避免泄漏该记录存在」）。
 * core 的 `KNOWN_CODES`（冻结）认不出它时会按 status 兜成 `SERVER`，而回收站不在引擎通道上，
 * 那条兜底走不进 `blocked:` 的任何一格 —— 记进 task-20 报告，不为此动 `packages/core`。
 */
type TrashErrorCode = 'INVALID_ROW' | 'NOT_FOUND'

const fail = (res: Response, status: number, code: TrashErrorCode, message: string): void => {
  res.status(status).json({ error: { code, message } })
}

/** 请求参数一律先当 `unknown` 处理：express 的 `params` 在有索引签名的类型下可能是 undefined。 */
const paramOf = (v: unknown): string => (typeof v === 'string' ? v : '')

export function createTrashRouter(deps: AppDeps): Router {
  const r = Router()

  /**
   * `GET /api/trash` → `{ rows: SyncRow[], retention_ms: number, server_now: number }`：
   * 本用户的全部墓碑，按 `deleted_at` 倒序（界面"最近删的在最前面"的根据；同刻的按主键排，
   * 于是这个顺序是可复现的）。
   *
   * 读法是 `listTrash`，**不是 `rowsSinceRev`**（R30-7）：后者带 `rev > since` 与 `LIMIT`，
   * 那两条对回收站都是错的 —— 前者会把活行一起列成"已删除"，后者会把第一〇〇一枚墓碑藏起来。
   * 也不在这里再筛一遍 `deleted_at`：过滤在仓库层的语句里，调用方拿不到"未经过滤"的那份数据。
   * 响应体的行形状与 `pull` 同一种（`{table, row}`）：客户端已有的 `stripServerOnly()` 直接可用。
   *
   * 多出来的两个字段是回收站倒计时的**唯一数字来源**（R40-3）：`retention_ms` 是 janitor
   * 正在用的那份常量原样透出（`connection.ts` 一处定义，界面显示的保留期与实际清除的口径
   * 不许分叉）；`server_now` 取的是 `AppDeps.now` 的接缝（H13，与 push 的落库基准同一个钟）。
   * 客户端拿本机时钟去减 `deleted_at`，一台偏 24 小时的设备就会显示"剩 29 天"而服务器已经清了
   * —— 所以倒计时只用"服务器给的 deleted_at + 这两个数"，本机时钟在这一屏没有发言权。
   */
  r.get('/', (req: Request, res: Response) => {
    const uid = req.user!.id
    const rows: SyncRow[] = []
    for (const table of SYNCED_TABLES) {
      for (const row of listTrash(deps.db, table, uid)) rows.push({ table, row })
    }
    rows.sort((a, b) =>
      Number(b.row.deleted_at) - Number(a.row.deleted_at) || String(a.row.id).localeCompare(String(b.row.id)))
    const now = deps.now ?? Date.now
    res.json({ rows, retention_ms: TRASH_RETENTION_MS, server_now: now() })
  })

  /**
   * `POST /api/trash/purge` → `{ ok: true, removed: number }`（spec §7 那一行）。
   * `removed` 是真实条数，不是"我打算删多少"：界面要告诉用户"清空了 12 条"，而 Task 21 的集成
   * 用例要拿它与 `/api/me` 的用量、库里的行数交叉验证，所以这个数字不许被丢弃（R30-6）。
   * 空回收站返回 `removed: 0` 而不是 404 —— 清空是可重入的动作，连点两次第二次就是空操作。
   */
  r.post('/purge', (req: Request, res: Response) => {
    res.json({ ok: true, removed: purgeTrash(deps.db, req.user!.id) })
  })

  /**
   * `DELETE /api/trash/:table/:id` → `{ ok: true, removed: 1 }`：彻底删除回收站里的那一条。
   *
   * 仓库层那条语句里的 `deleted_at IS NOT NULL` 是这个端点存在而不违约的关键：
   * 少了它，这里就是"按主键物理删除任意一行"的 REST DELETE，绕开 spec §6 的唯一写路径，
   * 并且让别的设备留下一份"服务器已经没有、本地还是活行"的副本 —— 那行会被它们再推回来。
   * 活行必须先被 push 成墓碑，才被这里受理。
   * 三种"删不到"（不存在 / 别人的 / 还活着）合并成同一个 404：对本用户来说结论都是
   * "这一条不在你的回收站里"，而把它拆开等于告诉猜测者"这个主键在服务器上存在"。
   */
  r.delete('/:table/:id', (req: Request, res: Response) => {
    const table = paramOf(req.params.table)
    if (!isSyncedTable(table)) {
      return void fail(res, 400, 'INVALID_ROW', '回收站只认同步用的那五张表，请检查要删除的表名')
    }
    const removed = purgeRow(deps.db, table, req.user!.id, clean(paramOf(req.params.id), 120))
    if (removed === 0) {
      return void fail(res, 404, 'NOT_FOUND', '回收站里没有这条记录：它可能已被清除、仍在待办里，或不属于当前账号')
    }
    res.json({ ok: true, removed })
  })

  return r
}
