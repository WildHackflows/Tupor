import { afterAll, describe, expect, it } from 'vitest'
import { openDb, QUOTA } from '../src/db/connection.js'
import { writeRow, type Db } from '../src/repos/items.js'
import { assertQuota, type QuotaTable } from '../src/services/quota.js'

/**
 * Task 18 的配额服务直测（spec §5：每用户 20,000 行任务、1,000 个清单、500 个标签）。
 *
 * R27-1：**不经过任何 HTTP 端点种库**。计划正文用 `POST /api/sync/push` 播种，而那条端点是
 * Task 19 的产物 —— 在本任务里它必然 404，`usage` 恒 0，于是"越界必撞"那几条会退化成空断言。
 * 这里一律用 `repos/items.ts` 的 `writeRow` 直接写库（与 `ownership.test.ts` 同一套夹具纪律）。
 *
 * R27-3：三档配额**各有各的界内与越界**，`limit_kind` 分支逐条打到。正文那两条
 * （空库 + `incomingDelta: 0` → `ok === true`）是恒真断言：把 `assertQuota` 整颗上限换成
 * `Infinity` 它照样绿。现在每一条"放行"都紧挨着一条"越界一条就拒"，两侧同库同用户，
 * 上限一改就红。
 */

const ALICE = '101'
const BOB = '202'

/** 有配额的那三档（`QUOTA` 的键）。`task_tags` / `reminders` / `calendar_events` 不在 spec §5 的配额口径里。 */
type QuotaKey = 'tasks' | 'lists' | 'tags'

/**
 * 行夹具：列名逐字对齐 core 的 `ALLOWED_COLUMNS`。`writeRow` 只写白名单列（多余的键静默丢掉），
 * 少一个 NOT NULL 列就当场抛约束错 —— 所以这里宁可写全，让"种了半行"这种形态根本发生不了。
 * `tags.name` 与 `lists.name` 带 id 后缀：`uq_tags_user_name` 是 `(user_id, name) WHERE deleted_at IS NULL`
 * 的部分唯一索引，重名的那一行会被判成"更新"而不是"新增"，种出来的行数就不是我以为的那个数字。
 */
const FIXTURES: Record<QuotaKey, (id: string, userId: string, over: Record<string, unknown>) => Record<string, unknown>> = {
  tasks: (id, userId, over) => ({
    id, user_id: userId, list_id: `${userId}-inbox`, parent_id: null, title: 't', note: '', due_at: null,
    all_day: 1, priority: 0, done_at: null, sort_order: 1, repeat_rule: null, repeat_from: null,
    deleted_at: null, client_updated_at: 1, updated_at: 1, ...over,
  }),
  lists: (id, userId, over) => ({
    id, user_id: userId, name: `L${id}`, color: '#3366ff', icon: 'list', sort_order: 1, archived_at: null,
    deleted_at: null, client_updated_at: 1, updated_at: 1, ...over,
  }),
  tags: (id, userId, over) => ({
    id, user_id: userId, name: `g${id}`, color: '#ff8800',
    deleted_at: null, client_updated_at: 1, updated_at: 1, ...over,
  }),
}

const opened: Db[] = []
function newDb(): Db {
  const db = openDb(':memory:')
  opened.push(db)
  for (const id of [ALICE, BOB]) {
    db.prepare(`INSERT INTO users (id, username, role, timezone, created_at) VALUES (?, 'n', 'user', 'UTC', 1)`).run(id)
  }
  return db
}

/** 批量种 `n` 行。`first` 是主键序号的起点：两批之间必须错开，否则后一批是在覆盖前一批的行。 */
function seed(db: Db, table: QuotaKey, userId: string, n: number, over: Record<string, unknown> = {}, first = 1): void {
  db.transaction(() => {
    for (let i = 0; i < n; i++) {
      writeRow(db, table, userId, FIXTURES[table](`${userId}-${table}-${String(i + first)}`, userId, over), 1, i + first)
    }
  })()
}

const rowCount = (db: Db, table: QuotaKey, userId: string): number =>
  db.prepare<[string], { c: number }>(`SELECT COUNT(*) c FROM ${table} WHERE user_id = ?`).get(userId)!.c

/* 逼近上限的那份库：alice 有 19,997 条活跃任务 + 3 枚墓碑（库里整整两万行）、999 个清单、499 个标签；
   bob 只有 5 条任务 —— 同库同表，用来钉"额度是按用户各自算的"。 */
const near = newDb()
seed(near, 'tasks', ALICE, QUOTA.tasks - 3)
// 墓碑那三行的主键序号必须接在活行后面（`first` 是起点而不是偏移量之外的数）：
// 写成与上一批重叠的序号，后一批就变成"把已有的活行改成墓碑"，种出来的行数就不是我要钉的那个数字。
seed(near, 'tasks', ALICE, 3, { deleted_at: 5 }, QUOTA.tasks - 2)
seed(near, 'lists', ALICE, QUOTA.lists - 1)
seed(near, 'tags', ALICE, QUOTA.tags - 1)
seed(near, 'tasks', BOB, 5)

/* 已完成仍占额度那份库：1 条未做 + 2 条已做，全是活跃行。 */
const doneMix = newDb()
seed(doneMix, 'tasks', ALICE, 1)
seed(doneMix, 'tasks', ALICE, 2, { done_at: 5 }, 2)

afterAll(() => {
  for (const db of opened) db.close()
})

describe('assertQuota（spec §5 的 20,000 / 1,000 / 500）', () => {
  it('上限数字只有一个来源，且逐字对齐 spec §5', () => {
    expect(QUOTA).toEqual({ tasks: 20000, lists: 1000, tags: 500 })
  })

  it('tasks 档：19,997 活跃行压线放行，越界一条拒绝', () => {
    // 先把"到底种了多少行"钉死：不钉的话，下面的 ok/reject 可能只是空库上的巧合。
    expect(rowCount(near, 'tasks', ALICE), '前置：库里必须有整两万行任务').toBe(QUOTA.tasks)
    expect(assertQuota(near, ALICE, 'tasks', 3), '19,997 + 3 = 20,000：刚好到界仍然可写').toEqual({ ok: true })
    expect(assertQuota(near, ALICE, 'tasks', 4), '再加一条就越过 20,000：必须拒').toEqual({
      ok: false, code: 'QUOTA_EXCEEDED', limit_kind: 'tasks', usage: QUOTA.tasks - 3, limit: QUOTA.tasks,
    })
  })

  it('额度只数活跃行：三枚墓碑不占额度，拒绝体里的 usage 也是活跃行数', () => {
    // 这一条与上一条同库不同断法：墓碑如果被算进额度，`usage` 就成了两万，
    // 压线那条当场红；`usage` 报出来的数字要是行数而不是活跃行数，回收站的行就悄悄吃掉了用户的额度
    //（spec §5 的回收站保留 30 天，期间那行数据既看不见也占不得额度）。
    expect(rowCount(near, 'tasks', ALICE) - 3).toBe(QUOTA.tasks - 3)
    const over = assertQuota(near, ALICE, 'tasks', 4)
    expect(over, '越界那条必须把 usage 说清楚：界面要告诉用户"你现在占了多少"').toEqual({
      ok: false, code: 'QUOTA_EXCEEDED', limit_kind: 'tasks', usage: QUOTA.tasks - 3, limit: QUOTA.tasks,
    })
  })

  it('lists 档与 tags 档各有各的上限与 limit_kind：越界一条各拒各的', () => {
    // `limit_kind` 分支此前一条都没测到（R27-3）。这两条把 1,000 与 500 各自钉死：
    // 把 `QUOTA.lists` 或 `QUOTA.tags` 改成 `Infinity`，或者把两档的数字对调，这里就红。
    expect(rowCount(near, 'lists', ALICE)).toBe(QUOTA.lists - 1)
    expect(rowCount(near, 'tags', ALICE)).toBe(QUOTA.tags - 1)
    expect(assertQuota(near, ALICE, 'lists', 1)).toEqual({ ok: true })
    expect(assertQuota(near, ALICE, 'lists', 2)).toEqual({
      ok: false, code: 'QUOTA_EXCEEDED', limit_kind: 'lists', usage: QUOTA.lists - 1, limit: QUOTA.lists,
    })
    expect(assertQuota(near, ALICE, 'tags', 1)).toEqual({ ok: true })
    expect(assertQuota(near, ALICE, 'tags', 2)).toEqual({
      ok: false, code: 'QUOTA_EXCEEDED', limit_kind: 'tags', usage: QUOTA.tags - 1, limit: QUOTA.tags,
    })
  })

  it('三档互不干扰：任务满额不许把清单与标签一起判死', () => {
    // 同一个库、同一个用户、同一时刻：越界的是 tasks，放行的是 lists/tags。
    // 三档如果共用一个计数器（`countLive` 传错了表名），这条会替 Task 19 挡下来。
    expect(assertQuota(near, ALICE, 'tasks', 4).ok, '越界的是 tasks').toBe(false)
    expect(assertQuota(near, ALICE, 'lists', 1).ok).toBe(true)
    expect(assertQuota(near, ALICE, 'tags', 1).ok).toBe(true)
  })

  it('已完成的任务仍然占额度：勾掉不等于删除，服务器那一行还在', () => {
    expect(rowCount(doneMix, 'tasks', ALICE), '前置：3 条活跃行（1 未做 + 2 已做）').toBe(3)
    expect(assertQuota(doneMix, ALICE, 'tasks', QUOTA.tasks - 3), '3 + 19,997 = 20,000：到界可写').toEqual({ ok: true })
    expect(assertQuota(doneMix, ALICE, 'tasks', QUOTA.tasks - 2), '已做的两条也算进额度：多一条就越界').toEqual({
      ok: false, code: 'QUOTA_EXCEEDED', limit_kind: 'tasks', usage: 3, limit: QUOTA.tasks,
    })
  })

  it('按用户各自计额度：别人满额不算在我头上', () => {
    // 同一个库里（R27-2 的口径：另开一个测试服务器只是"两个互不相干的库"，测不出归属过滤）。
    expect(rowCount(near, 'tasks', BOB)).toBe(5)
    expect(assertQuota(near, BOB, 'tasks', QUOTA.tasks - 5), 'bob 自己压线：放行').toEqual({ ok: true })
    expect(assertQuota(near, BOB, 'tasks', QUOTA.tasks - 4), 'bob 自己越界一条：拒绝，且 usage 只数他自己的 5 行').toEqual({
      ok: false, code: 'QUOTA_EXCEEDED', limit_kind: 'tasks', usage: 5, limit: QUOTA.tasks,
    })
    expect(assertQuota(near, ALICE, 'tasks', 4).ok, 'alice 在同一条判断里仍然是满额方').toBe(false)
  })

  it('incomingDelta 必须是非负整数：负数会把这一档直接判空', () => {
    // R27-6 的另一半：额度只该数"服务器还没有的新行数"。传成负数（比如把"删除行数"减进去了）
    // 就是 `usage - n <= limit` 恒真，整个配额形同虚设 —— 这一条让它变成响错误而不是静默放行。
    for (const bad of [-1, -QUOTA.tasks, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => assertQuota(near, ALICE, 'tasks', bad), String(bad)).toThrow(/非负整数/)
    }
    expect(assertQuota(near, ALICE, 'tasks', 0), '零增量是合法值（整批都是更新时就是 0）').toEqual({ ok: true })
  })

  it('没有配额这一档的表名大声抛错，不许静默变成"永远超额"', () => {
    // `QUOTA['reminders']` 是 undefined：`usage + delta <= undefined` 恒假，于是 reminders 的每一批
    // 都被判成超额，客户端收到 413 + `blocked:'quota'` 那面不会自己消失的墙（R24-2 同一条纪律）。
    // `calendar_events` 同理：日程是外部日历的镜像，数量由用户的 Nextcloud 决定，
    // 拿它卡额度等于让用户"删几条日程才能建任务"（migrations 007 那段写着这条裁决）。
    for (const bogus of ['reminders', 'task_tags', 'calendar_events']) {
      expect(() => assertQuota(near, ALICE, bogus as unknown as QuotaTable, 1), bogus).toThrow(/没有配额这一档/)
    }
  })
})
