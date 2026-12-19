import { Router, type Request, type Response } from 'express'
import { MAX_BATCH, MAX_PAGE, type PushErrorCode } from '@tupor/core'
import { applyPush, InvalidRows, pullRows, QuotaExceeded } from '../repos/sync.js'
import type { QuotaTable } from '../services/quota.js'
import type { AppDeps } from '../app.js'

/**
 * `POST /api/sync/push`：全系统**唯一**的写入口（spec §6）。三端所有离线编辑都从这一个口子进来，
 * 所以这一层的每一次拒绝都必须带上"客户端能分流"的机器码：
 *
 * - `200` + `accepted/conflicts/rejected`：批被收下。`rejected` 是逐行的（R27-7），其余行已提交。
 * - `413 + BATCH_TOO_LARGE`：行数超 `MAX_BATCH`，或序列化后超 `PUSH_BODY_LIMIT`。客户端对半砍批重发
 *   （`engine.ts` 的 `BATCH_TOO_LARGE` 分支），所以这一档**可重试**，不许和配额合并成同一个码。
 * - `413 + QUOTA_EXCEEDED`：新行数会把该档顶过上限（附 `limit_kind`/`usage`/`limit`）。客户端停手并
 *   置 `blocked:'quota'`，这一档**不可重试**，得用户自己去清数据。
 * - `422 + INVALID_ROW`：批级结构问题（`rows` 不是数组、未知表名/列名、夹带本地列）。
 * - `401 + AUTH_EXPIRED`：由 `app.ts` 挂的 `requireAuth` 发（`auth/middleware.ts` 的 `unauthorized()`
 *   是唯一出口）。本文件一行 401 都不写 —— 写成 `INVALID_ROW` 会让引擎抢在 401 分支之前置
 *   `blocked:'invalid'` 永久墙（R27-11 / H29）。
 *
 * `GET /api/sync/pull`：增量读回（Task 19 后半段，spec §6 第 2 步）。同一条挂载、同一个
 * `requireAuth`，所以未登录与垃圾凭据在 pull 上的行为和 push 上一字不差（401 + `AUTH_EXPIRED`）。
 * 读法本身在 `repos/sync.ts` 的 `pullRows`，分页 SQL 在 `repos/items.ts` 的 `rowsSinceRev`：
 * 本文件除了状态码与错误体，一行 SQL 都不许出现（`ownership.test.ts` 末条结构守卫 +
 * `sync-push.test.ts` 的路由形状用例，两道一起盯着）。
 */

/**
 * push 请求体的体积上限（H22 / R27-10）。这个数字是算出来的，不是抄来的：
 *
 * - 行数上限是 `MAX_BATCH = 500`，而单行最宽的是 `LIMITS.note = 20_000` **字符**；
 * - 中文（CJK）在 UTF-8 里是 3 字节/字符，JSON 又不转义它 ⇒ 一行 note 最坏 ≈ 60KB；
 * - 500 行全按最坏算 ≈ 30MB —— 跟整站那句 `express.json({limit:'2mb'})` 差三个数量级，
 *   所以既不能拿 2mb 当 push 的上限（一个正常的满批就会被拒），也不能反过来把整站放大到 30mb
 *   （那等于给每个未知接口开放 30MB 的解析成本）。
 *
 * 取 **8MB**：够 500 行平均 16KB/行（约每行 5,000 个汉字的笔记，日常量级），
 * 也够 100 行接近 note 上限的极端行；再胖就由 413 + `BATCH_TOO_LARGE` 让客户端**对半砍批**重发
 * （500 → 250 → 125 行，每档的单行预算随之翻倍），于是"笔记写得长"表现为批次变小，
 * 而不是同步失败。整站那一档保持 2mb 不动，本常量只作用于 `/api/sync/push` 这一条路径。
 */
export const PUSH_BODY_LIMIT = '8mb'

/** 三档配额的中文名词（只用于文案；控制流一律按 `limit_kind` 走，永不匹配中文 —— H5）。 */
const LABEL: Record<QuotaTable, string> = { tasks: '任务', lists: '清单', tags: '标签' }

/** 非负整数的十进制写法：只认这一种形态，其余（`-1`、`1.5`、`1e999`、`abc`、空串、数组）一律拒。 */
const UINT = /^\d+$/

/** `GET /pull` 的一个数字查询参数：要么解析成功，要么带上一句给人看的中文原因。 */
type Parsed = { value: number } | { error: string }

/**
 * `since` 是客户端存在本地 `meta` 里的水位线。读不懂就**大声 400**，两种兜底都不许：
 * - 兜成 `0`：老用户每一次 pull 都变成全量重放（几十万行翻页），比报错糟得多；
 * - 任它带着奇怪的值进仓库层：`rev > ?` 的右值一旦是 `NaN`/负数，SQLite 的排序与比较语义就漂了，
 *   而客户端会把漂完的水位线存回本地（`engine.ts:350`）—— 一次脏读变成永久漏行。
 *
 * 400 用 `INVALID_ROW` 与 `routes/me.ts` 的时区那一格同码（都是"这一格输入服务器不收"），
 * 也与 `app.ts` 里"请求体不是合法 JSON"那一支同码。R24-2 / R27-11 禁的是把**鉴权失败**报成
 * `INVALID_ROW`（那会让引擎抢在 401 分支之前置墙），而"参数形态不对"本来就该走 400/422 那一支
 * —— core 的映射表写得很清楚（`api/client.ts` 的 ③：只有 400/422 才送 `INVALID_ROW`）。
 * 真引擎永远送 `since=<非负整数>`，走不到这一支；走到就说明客户端有 bug，那就更要给它一个明确的码。
 */
function parseSince(raw: unknown): Parsed {
  if (raw === undefined) return { value: 0 }
  if (typeof raw !== 'string' || !UINT.test(raw)) return { error: '同步水位线 since 必须是不小于 0 的整数' }
  const n = Number(raw)
  if (!Number.isSafeInteger(n)) return { error: '同步水位线 since 超出服务器可表示的范围' }
  return { value: n }
}

/**
 * 页大小只是**提示**，不涉及数据完整性：非法值退回默认页，合法值夹进 `[1, MAX_PAGE]`，
 * 于是"一页绝不超过 `MAX_PAGE` 行"这件事与输入形态无关（客户端只会读到更小的页，不会读到更大的）。
 * 与 `since` 的处理故意不对称：水位线读错会永久改变客户端推进到哪一格，宁可 400 说清楚。
 */
function parseLimit(raw: unknown): number {
  if (typeof raw !== 'string' || !UINT.test(raw)) return MAX_PAGE
  const n = Number(raw)
  return Number.isSafeInteger(n) ? Math.min(Math.max(n, 1), MAX_PAGE) : MAX_PAGE
}

/** 请求体可能是 `null`、`"字符串"`、`[1,2,3]`（express 的 json 解析都放行），先验形态再取字段。 */
function bodyOf(req: Request): Record<string, unknown> {
  const b: unknown = req.body
  return b !== null && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, unknown> : {}
}

const fail = (res: Response, status: number, code: PushErrorCode, message: string, extra?: Record<string, unknown>): void => {
  res.status(status).json({ error: { code, message, ...(extra ?? {}) } })
}

export function createSyncRouter(deps: AppDeps): Router {
  const r = Router()
  const now = deps.now ?? Date.now

  r.post('/push', (req: Request, res: Response) => {
    const rows = bodyOf(req).rows
    if (!Array.isArray(rows)) {
      return void fail(res, 422, 'INVALID_ROW', '提交内容缺少 rows 数组')
    }
    if (rows.length > MAX_BATCH) {
      return void fail(res, 413, 'BATCH_TOO_LARGE', `单次最多提交 ${String(MAX_BATCH)} 行，请分批发送`, { limit: MAX_BATCH })
    }
    // 一次请求只取一次服务器时刻（R27-8 = H13）：它同时是 LWW 的降级基准与响应对齐用的 `server_now`。
    // 循环里取会把同一批的两行送到两个不同的时刻上去，冲突判定随之漂移。
    const serverNow = now()
    try {
      const out = applyPush(deps.db, req.user!.id, rows, serverNow)
      res.json({
        accepted: out.accepted,
        conflicts: out.conflicts,
        rejected: out.rejected,
        server_now: serverNow,
        clock_skew: out.clockSkew,
      })
    } catch (e) {
      if (e instanceof InvalidRows) {
        // 批级结构问题：整批不写。`violations` 带 index，客户端才知道该修哪一格（R27-13 的形状）。
        return void res.status(422).json({ error: { code: 'INVALID_ROW', message: e.message }, rejected: e.violations })
      }
      if (e instanceof QuotaExceeded) {
        return void res.status(413).json({
          error: {
            code: 'QUOTA_EXCEEDED',
            message: `${LABEL[e.limitKind]}数量已达上限（${String(e.limit)}），请先清理回收站或已完成的内容`,
            limit_kind: e.limitKind,
            usage: e.usage,
            limit: e.limit,
          },
        })
      }
      ;(deps.log ?? console).error('sync/push 写入失败', e)
      res.status(500).json({ error: { code: 'SERVER', message: '写入失败，请稍后重试' } })
    }
  })

  /**
   * `GET /api/sync/pull?since=&limit=`：增量下发本用户的行（含墓碑），一页最多 `MAX_PAGE` 行。
   * 归属由仓库层写死（`user_id = ?`），所以这里只把 `req.user!.id` 交下去，不给它任何"读全部"的变体。
   * 响应只有 `PullResponse` 那三个键，一行都不许多带 —— 客户端按 `next_rev` 推进本地水位线，
   * 多出来的字段不会被它读，只会让契约漂移（`sync/protocol.ts` 是冻结的）。
   */
  r.get('/pull', (req: Request, res: Response) => {
    const since = parseSince(req.query.since)
    if ('error' in since) {
      return void fail(res, 400, 'INVALID_ROW', since.error)
    }
    const page = pullRows(deps.db, req.user!.id, since.value, parseLimit(req.query.limit))
    res.json(page)
  })

  return r
}
