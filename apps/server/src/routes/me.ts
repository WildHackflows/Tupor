import { Router, type Request, type Response } from 'express'
import { canonicalIanaTimezone, clean, TIMEZONE_MAX_LENGTH } from '@tupor/core'
import { QUOTA } from '../db/connection.js'
import { countLive, purgeAllForUser } from '../repos/items.js'
import { getUser, setPushOptIn, setTimezone } from '../repos/users.js'
import { deleteAllForUser, revokeAllForUser } from '../repos/sessions.js'
import { deletePushDataForUser } from '../repos/push.js'
import { clearSessionCookies } from '../auth/cookies.js'
import type { AppDeps } from '../app.js'

/**
 * `/api/me`：当前账号的身份 + 用量 + 时区 + 注销（spec §7「当前用户、角色、数据量」、
 * §5「配额」「今日边界按 users.timezone」、§13「账号注销 = 物理删除含墓碑的全部数据」）。
 *
 * 这一条路由器整体挂在 `requireAuth(deps)` 之后（`app.ts`），所以三个处理器里
 * `req.user` 必然已经由 `auth/middleware.ts` 从**当前库行**读出来（不是 JWT 的签发时快照）。
 * 这里刻意用 `req.user!` 而不是再兜一层 `if (!req.user) return 401`：兜了的话，
 * 将来谁把 `requireAuth` 从挂载链上摘掉，端点仍然回 401、用例照样绿，而线上变成
 * "任何不带凭据的请求都能读到别人的身份与用量"。让它红成 500 才对得起这条护栏。
 */

/** `users.timezone` 的列宽（与 `repos/users.ts` 的 `setTimezone` 同一口径，两头不许各写一份）。 */
const MAX_TIMEZONE = TIMEZONE_MAX_LENGTH

/**
 * IANA 的形状闸门与规范化本身住在 `packages/core/src/timezone.ts`（R-P3-Z 裁决 2：形状判断只许有一份，
 * 服务端与 Web 侧上报前那道筛读的是同一枚 `canonicalIanaTimezone`）。这里只留一个本地名字，
 * 让 `PATCH /api/me` 那一格的 400 形状与那句中文**一字不改**（`me.test.ts` 钉着）。
 */
const canonicalTimezone = canonicalIanaTimezone

/** 请求体可能是 `null`、`"字符串"`、`[1,2,3]`（express 的 json 解析都会放行），先验形态再取字段。 */
function bodyOf(req: Request): Record<string, unknown> {
  const b: unknown = req.body
  return typeof b === 'object' && b !== null && !Array.isArray(b) ? b as Record<string, unknown> : {}
}

const fail = (res: Response, status: number, code: string, message: string): void => {
  res.status(status).json({ error: { code, message } })
}

export function createMeRouter(deps: AppDeps): Router {
  const r = Router()
  const now = deps.now ?? Date.now

  r.get('/', (req, res) => {
    const u = req.user!
    // `push_opt_in` 从**当前库行**读（与 `requireAuth` 同一句理由：不是 JWT 的签发时快照）。
    // 设置页那一格的状态必须以服务器为准，不能是本机 localStorage —— 关掉之后"界面上没生效"
    // 是这一格最省事的错法。多一次按主键的读，换的是"界面显示的开关与 dispatcher 用的开关是同一个值"。
    const row = getUser(deps.db, u.id)!
    res.json({
      user: { id: u.id, username: u.username, role: u.role, timezone: u.timezone, push_opt_in: row.push_opt_in === 1 },
      // 配额数字取自 `QUOTA` 这一处（spec §5），与 push 侧 `assertQuota` 是同一个来源；
      // 用量只数活跃行（`countLive`），回收站里的墓碑不占额度、已完成的任务占。
      usage: {
        tasks: countLive(deps.db, 'tasks', u.id),
        lists: countLive(deps.db, 'lists', u.id),
        tags: countLive(deps.db, 'tags', u.id),
        quota: QUOTA,
      },
    })
  })

  /**
   * `PATCH /` → 账号上的两格设置：`timezone`（IANA 名）与 `push_opt_in`（推送总开关）。
   * 只接受合法的 IANA 时区名与非布尔以外的 `push_opt_in` 一律 400 + 中文。
   *
   * 四条口径，每条都有具名的受害者：
   * - **两个字段都不给 = 什么都没说**：400 `INVALID_ROW`，而不是静默 ok。受害者：一个把 body
   *   拼空的客户端会得到"设置成功"，界面从此显示着一个服务器上根本没生效的开关。
   * - **先验完再写**：两格都在请求里时，坏的那一格要把整个请求挡掉（`push_opt_in: 'true'` 配
   *   一个合法时区不能变成"时区改了、开关没改"这种半成功 —— 用户重进设置页会看见第三个状态）。
   * - **响应体只回显这次真的受理的格子**：只给 `timezone` 就只回 `timezone`。这一格是既有契约
   *   （`me.test.ts` 断的是 `toEqual({ok, timezone})`），扩字段不许把老形状改宽。
   * - 400 用 `INVALID_ROW` 与 `app.ts` 里"请求体不是合法 JSON"那一支同码（都是"这一格输入服务器不收"），
   *   而 401 永远由 `requireAuth` 的 `unauthorized()` 发 `AUTH_EXPIRED` —— 本文件一行 401 都不写。
   *   （R24-2 禁的是把**鉴权失败**报成 `INVALID_ROW`：那会让同步引擎抢在 401 分支之前置一面
   *   不会自己消失的墙。`/api/me` 不在引擎的 push/pull 通道上，这里的 400 走不进那条控制流。）
   */
  r.patch('/', (req, res) => {
    const body = bodyOf(req)
    const uid = req.user!.id
    const hasTimezone = 'timezone' in body
    const hasOptIn = 'push_opt_in' in body
    if (!hasTimezone && !hasOptIn) {
      return void fail(res, 400, 'INVALID_ROW', '至少要说清要改哪一格：时区（timezone）或推送开关（push_opt_in）')
    }
    // 两道校验都过了才动手写，写的时候一人一格，不存在"半成功"。
    const tz = hasTimezone ? canonicalTimezone(clean(body.timezone, MAX_TIMEZONE)) : null
    if (hasTimezone && tz === null) {
      return void fail(res, 400, 'INVALID_ROW', '时区不是合法的 IANA 名称（形如 Asia/Shanghai），请重新选择')
    }
    const optIn = hasOptIn ? body.push_opt_in : undefined
    if (hasOptIn && typeof optIn !== 'boolean') {
      return void fail(res, 400, 'INVALID_ROW', '推送开关必须是 true 或 false（它是账号上的一个设置，不是界面参数）')
    }
    const out: Record<string, unknown> = { ok: true }
    if (tz !== null) {
      setTimezone(deps.db, uid, tz)
      out.timezone = tz
    }
    if (typeof optIn === 'boolean') {
      setPushOptIn(deps.db, uid, optIn)
      out.push_opt_in = optIn
    }
    res.json(out)
  })

  /**
   * `DELETE /` → 账号注销：**物理删除含墓碑的全部数据**，并且把该用户全部会话一次吊销（R29-2/4）。
   *
   * 两步的顺序与各自的分工，三件事都必须成立：
   * 1. 先 `revokeAllForUser`：跨端、跨链把还活着的凭据全部判死。手上那枚 access token 的签名
   *    还有最多 15 分钟寿命，`requireAuth` 靠 `sessionAlive` 与"用户行还在"两道库侧检查拒掉它 ——
   *    这两道也正是 Task 19 的 `/api/sync/pull` 要过的门（`me.test.ts` 把"签名仍有效但两道门都关"
   *    断成可观测的结论，不留推断）。
   * 2. 再删行，而且**删在同一个事务里**：一半删成功一半失败留下的"账号没了但任务还在"
   *    是注销这条路径上最坏的结果（GDPR 意义上的"已删除"变成谎报）。
   * 3. `user_seq` 必须显式删：这张表没有外键（`db/migrations.ts` 的 `CREATE TABLE user_seq`），
   *    `ON DELETE CASCADE` 带不走它，留着就会让一个已经不存在的用户的 `next_rev` 继续增长。
   *    `devices` 同理显式删；`sessions` 由第 1 步判死、由这一句收走（不指望 pragma）。
   * 4. **推送三件**（`push_outbox` / `push_subscriptions` / `unifiedpush_subscriptions`）也必须显式删
   *    （2026-12-16 补的一格，此前漏了）。`push_outbox` 没有外键（004 号迁移那段注释写着理由），
   *    于是 `DELETE FROM users` 的级联**带不走它** —— 留下的是含 `title`（用户的**任务标题原文**）
   *    与 `url` 的孤儿台账行，"账号注销 = 物理删除含墓碑的全部数据"这句承诺在这里是假的。
   *    另外两张虽然有 `ON DELETE CASCADE`，但那条路依赖 `foreign_keys` pragma 一直开着；
   *    `me.test.ts` 有一条把 pragma 关掉的用例，显式删除才是唯一依据。
   *
   * 响应只有 `{ ok: true }`：删了多少行是服务器内部的事，前端只需要知道"注销完成了"。
   */
  r.delete('/', (req, res) => {
    const uid = req.user!.id
    revokeAllForUser(deps.db, uid, now())
    deps.db.transaction(() => {
      purgeAllForUser(deps.db, uid)
      deleteAllForUser(deps.db, uid)
      deletePushDataForUser(deps.db, uid)
      deps.db.prepare(`DELETE FROM devices WHERE user_id = ?`).run(uid)
      deps.db.prepare(`DELETE FROM user_seq WHERE user_id = ?`).run(uid)
      deps.db.prepare(`DELETE FROM users WHERE id = ?`).run(uid)
    })()
    // 浏览器里那两枚 httpOnly cookie 前端 JS 清不掉；不给删除指令，它会带着一个已死的
    // refresh token 活到自己的 Max-Age，现场表现为"注销完还能点进设置页"。
    clearSessionCookies(res)
    res.json({ ok: true })
  })

  return r
}
