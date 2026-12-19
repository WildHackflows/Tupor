import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Database } from 'better-sqlite3'
import { SYNCED_TABLES, type SyncedTable } from '@tupor/core'
import { openDb } from '../src/db/connection.js'
import * as items from '../src/repos/items.js'
import { countLive, findDueEmailReminders, findDueOutboxReminders, listRows, listTrash, markEmailReminderDelivered, nextRev, purgeAllForUser, purgeExpiredTrash, purgeRow, purgeTrash, readRow, rowColumns, rowsSinceRev, RowWriteError, writeRow } from '../src/repos/items.js'

const u1 = 'u1', u2 = 'u2'
const tid = '00000000-0000-7000-8000-000000000001'
const lid = '00000000-0000-7000-8000-000000000009'
// 补充用例用的第二组主键：`id` 在五张同步表里是**全局**主键，跨用户必须各用自己的 id。
const tid2 = '00000000-0000-7000-8000-000000000012'
const tid4 = '00000000-0000-7000-8000-000000000014'
const tid5 = '00000000-0000-7000-8000-000000000015'
const lid2 = '00000000-0000-7000-8000-000000000019'
const task = (over = {}) => ({
  id: tid, user_id: u1, list_id: lid, parent_id: null, title: 'x', note: '', due_at: null,
  all_day: 1, priority: 0, done_at: null, sort_order: 1, repeat_rule: null, repeat_from: null,
  deleted_at: null, client_updated_at: 1, updated_at: 1, ...over,
})

let db: Database
beforeEach(() => {
  db = openDb(':memory:')
  for (const id of [u1, u2]) db.prepare(`INSERT INTO users (id, username, role, timezone, created_at) VALUES (?,'n','user','UTC',1)`).run(id)
  db.prepare(`INSERT INTO lists (id,user_id,name,color,icon,sort_order,archived_at,rev,client_updated_at,updated_at,deleted_at,effective_updated_at)
    VALUES (?,?,'W','#3366ff','list',0,NULL,1,1,1,NULL,1)`).run(lid, u1)
})
afterEach(() => {
  db.close()
})

describe('repos/items', () => {
  it('writeRow 落调用方给的 rev 与 effective_updated_at', () => {
    writeRow(db, 'tasks', u1, task(), 1234, 7)
    const r = readRow(db, 'tasks', u1, tid)!
    expect(r.rev).toBe(7)
    expect(r.effective_updated_at).toBe(1234)
  })
  it('nextRev 是 per-user 单调递增：新用户第一次发号就是 1，两个人的计数器互不夹号', () => {
    // spec §6 的水位线依据。`user_seq` 一行一个用户，`INSERT OR IGNORE` 建行 + `RETURNING` 取号
    // 必须合成一个调用，否则账号的第一次 push 会撞在一个不存在的计数器行上。
    expect(db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM user_seq`).get()!.c, '前置：谁也没建过计数器').toBe(0)
    expect(nextRev(db, u1)).toBe(1)
    expect(nextRev(db, u1)).toBe(2)
    expect(nextRev(db, u2), '另一个用户必须从 1 开始：共用一个计数器会让 pull 的水位线互相吞行').toBe(1)
    expect(nextRev(db, u1)).toBe(3)
    expect(db.prepare<[string], { next_rev: number }>(`SELECT next_rev FROM user_seq WHERE user_id = ?`).get(u1)!.next_rev).toBe(3)
    expect(db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM user_seq`).get()!.c).toBe(2)
  })
  it('用别人的 user_id 读 → undefined（路由据此转 404）', () => {
    writeRow(db, 'tasks', u1, task(), 1, 1)
    expect(readRow(db, 'tasks', u2, tid)).toBeUndefined()
  })
  it('listRows 只返回自己的行', () => {
    writeRow(db, 'tasks', u1, task(), 1, 1)
    // brief 原文这里给 u2 复用同一个 `tid`；五张表的 `id` 是全局主键（Task 14 建表如此），
    // 所以跨用户的合法形态是"各用自己的 id"，同 id 的对抗场景单独由下面那条用例钉住。
    writeRow(db, 'tasks', u2, { ...task(), id: tid2, user_id: u2 }, 1, 1)
    expect(listRows(db, 'tasks', u1)).toHaveLength(1)
    expect(listRows(db, 'tasks', u2)).toHaveLength(1)
    expect(listRows(db, 'tasks', u1).map((r) => r.id)).toEqual([tid])
    expect(listRows(db, 'tasks', u2).map((r) => r.id)).toEqual([tid2])
  })
  it('客户端 UUID 不会互相覆盖：别人拿同一个 id push 直接改写不动', () => {
    writeRow(db, 'tasks', u1, task(), 1, 1)
    // `id` 全局唯一（migrations.ts 的 `id TEXT PRIMARY KEY`），所以"同 id 跨用户两行"在这套 schema 下
    // 不成立；brief 这条用例真正要钉的是**不许互相覆盖**：顶名者既抢不走归属，也改不动内容。
    const steal = () => writeRow(db, 'tasks', u2, { ...task(), user_id: u2, effective_updated_at: 999, rev: 999 }, 2, 2)
    expect(steal).toThrow(/^写入被拒：/)
    const r = readRow(db, 'tasks', u1, tid)!
    expect(r.effective_updated_at).toBe(1)
    expect(r.rev).toBe(1)
    expect(r.user_id).toBe(u1)
    expect(readRow(db, 'tasks', u2, tid)).toBeUndefined()
    expect(countLive(db, 'tasks', u2)).toBe(0)
    expect(countLive(db, 'tasks', u1)).toBe(1)
  })
  it('白名单之外的列被忽略（防客户端注入任意列）', () => {
    const evil: Record<string, unknown> = { ...task(), is_admin: true }
    writeRow(db, 'tasks', u1, evil, 1, 1)
    expect(rowColumns('tasks')).not.toContain('is_admin')
    expect(Object.keys(readRow(db, 'tasks', u1, tid)!)).not.toContain('is_admin')
  })
  it('countLive 排除墓碑但含已完成', () => {
    writeRow(db, 'tasks', u1, task(), 1, 1)
    writeRow(db, 'tasks', u1, { ...task(), id: '00000000-0000-7000-8000-000000000002', deleted_at: 5 }, 1, 2)
    writeRow(db, 'tasks', u1, { ...task(), id: '00000000-0000-7000-8000-000000000003', done_at: 5 }, 1, 3)
    expect(countLive(db, 'tasks', u1)).toBe(2)
  })
  it('purgeTrash 物理删除本用户全部墓碑并返回条数', () => {
    writeRow(db, 'tasks', u1, { ...task(), deleted_at: 5 }, 1, 1)
    expect(purgeTrash(db, u1)).toBe(1)
    // 行类型写在 prepare 的显式类型参数上（get/all 自己没有类型参数，见 schema.test.ts 的说明）。
    expect(db.prepare<[], { c: number }>(`SELECT COUNT(*) c FROM tasks`).get()!.c).toBe(0)
  })
  it('purgeAllForUser 是"注销"不是"清空回收站"：各表的活行与墓碑一起物理删除，别人的一行不动', () => {
    // 两条必须各自存在：`purgeTrash` 只带走墓碑，注销（spec §13 最后一条）连活行都要带走。
    // 复用一条 = 注销之后用户的活行还躺在库里，而 users 行已经没了 —— 一堆谁也读不到、
    // 谁也删不掉、还要占磁盘与备份的孤儿数据。
    writeRow(db, 'tasks', u1, task(), 1, 1)
    writeRow(db, 'tasks', u1, { ...task(), id: tid4, deleted_at: 5 }, 1, 2)
    writeRow(db, 'tags', u1, seedRow('tags', u1), 1, 3)
    writeRow(db, 'task_tags', u1, seedRow('task_tags', u1), 1, 4)
    writeRow(db, 'reminders', u1, seedRow('reminders', u1), 1, 5)
    writeRow(db, 'tasks', u2, { ...task(), id: tid2, user_id: u2 }, 1, 6)
    writeRow(db, 'lists', u2, seedRow('lists', u2, { id: lid2 }), 1, 7)
    // u1 此刻：1 枚墓碑 + 活行 5 条（tasks/lists/tags/task_tags/reminders 各一，lists 来自 beforeEach）。
    expect(purgeTrash(db, u1), '对照：清空回收站只带走那一枚墓碑').toBe(1)
    expect(purgeAllForUser(db, u1), '注销带走 u1 在各表里的全部活行').toBe(5)
    for (const table of SYNCED_TABLES) {
      expect(listRows(db, table, u1), `注销后 ${table} 里还读得到 u1 的行`).toHaveLength(0)
    }
    expect(readRow(db, 'tasks', u2, tid2), '别人的任务行不许被牵连').toBeDefined()
    expect(listRows(db, 'lists', u2).map((r) => r.id)).toEqual([lid2])
    expect(purgeAllForUser(db, u2)).toBe(2)
    expect(purgeAllForUser(db, u1), '再来一次就是零行：注销这一步是可重入的（半途失败后重试不会报错）').toBe(0)
  })
})

/* ------------------------------------------------------------------ *
 * 以下为 brief 之外、由"归属过滤必须是结构性的"这条硬约束直接推出来的补充用例。
 * 硬约束的完整说法是：**任何调用方都拿不到一条不带 user_id 的读路径**，
 * 所以除了逐表验证隔离，还要把"导出面里没有未过滤变体""必填参数漏传即编译错误"钉住。
 * ------------------------------------------------------------------ */

/** 六张同步表各写一行完整夹具（列名与 `ALLOWED_COLUMNS` + NOT NULL 约束逐一对齐）。 */
const gid = '00000000-0000-7000-8000-000000000021'
const rid = '00000000-0000-7000-8000-000000000031'
const eid = '00000000-0000-7000-8000-000000000041'
const SEED: Record<SyncedTable, Record<string, unknown>> = {
  lists: { id: lid, name: 'W', color: '#3366ff', icon: 'list', sort_order: 0, archived_at: null },
  tasks: { id: tid, list_id: lid, parent_id: null, title: 'x', note: '', due_at: null, all_day: 1, priority: 0, done_at: null, sort_order: 1, repeat_rule: null, repeat_from: null },
  tags: { id: gid, name: 'tag', color: '#ff8800' },
  task_tags: { id: `${tid}|${gid}`, task_id: tid, tag_id: gid },
  reminders: { id: rid, task_id: tid, remind_at: 100, delivered_at: null, channel: 'local' },
  calendar_events: {
    id: eid, uid: 'evt-uid-1@tupor', title: '会', note: '', location: '',
    start_at: 1_700_000_000_000, end_at: 1_700_000_600_000, all_day: 0,
    source: 'local', calendar_name: '个人', remind_minutes: null,
  },
}

/** 一行的完整可写负载：共有列齐备，`rev` / `effective_updated_at` 由 writeRow 的入参决定。 */
const seedRow = (table: SyncedTable, userId: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...SEED[table], user_id: userId, client_updated_at: 1, updated_at: 1, deleted_at: null, ...over,
})

describe('归属过滤是结构性的', () => {
  it('五张表逐一：他人的行（活行与墓碑）一律读不到、列不出', () => {
    for (const table of SYNCED_TABLES) {
      writeRow(db, table, u1, seedRow(table, u1), 1, 1)
      const id = String(SEED[table]['id'])
      // 先证明"这一行确实写进去了"，否则下面的 undefined 可能只是写失败。
      expect(readRow(db, table, u1, id), `${table}：本主读不到自己刚写的行`).toBeDefined()
      expect(listRows(db, table, u1), table).toHaveLength(1)
      // 越权：未过滤的话这里就会漏出别人的行。
      expect(readRow(db, table, u2, id), `${table}：他人读到了本主的行`).toBeUndefined()
      expect(listRows(db, table, u2), `${table}：他人列出了本主的行`).toHaveLength(0)

      // 同一行改成墓碑：过滤依据必须仍然是 user_id，而不是"墓碑恰好顺带看不见"。
      writeRow(db, table, u1, seedRow(table, u1, { deleted_at: 5 }), 2, 2)
      expect(readRow(db, table, u1, id)!.deleted_at, `${table}：本主看不见自己的墓碑（pull 需要它）`).toBe(5)
      expect(readRow(db, table, u2, id), `${table}：他人读到了本主的墓碑`).toBeUndefined()
      expect(listRows(db, table, u2), `${table}：他人列出了本主的墓碑`).toHaveLength(0)
    }
  })

  it('rowsSinceRev 是分页读法的唯一入口：带归属、带 rev > ?、带页上限、只出白名单列（R27-12 / H20）', () => {
    writeRow(db, 'tasks', u1, task(), 1, 1)
    writeRow(db, 'tasks', u1, { ...task(), id: tid2, title: 'y' }, 2, 5)
    writeRow(db, 'tasks', u1, { ...task(), id: tid4, title: 'z' }, 3, 9)
    // u2 那一行故意也用 rev 1：与 u1 的第一条同号。归属过滤一旦漏掉，这一条就会混进 u1 的读法里，
    // 而"rev 单调"这件事跨用户根本不成立（`nextRev` 是一人一个计数器）。
    writeRow(db, 'tasks', u2, { ...task(), id: tid5, user_id: u2 }, 1, 1)

    expect(rowsSinceRev(db, 'tasks', u1, 0, 10).map((r) => r.rev), 'since=0 是首屏全量').toEqual([1, 5, 9])
    expect(rowsSinceRev(db, 'tasks', u1, 1, 10).map((r) => r.rev), 'rev > since：空洞（2~4、6~8）不影响增量').toEqual([5, 9])
    expect(rowsSinceRev(db, 'tasks', u1, 9, 10), '水位线之后的行一条都不许多给').toHaveLength(0)
    expect(rowsSinceRev(db, 'tasks', u1, 0, 2).map((r) => r.rev), '页上限就是上限，多一格都不给').toEqual([1, 5])
    expect(rowsSinceRev(db, 'tasks', u2, 0, 10).map((r) => r.user_id), '别人的增量一条都不许漏进来').toEqual([u2])

    // 墓碑照旧下发：pull 靠它把"另一端删了"这件事带到本机（spec §6 第 2 步）。
    writeRow(db, 'tasks', u1, { ...task(), id: '00000000-0000-7000-8000-000000000002', deleted_at: 7 }, 4, 12)
    expect(rowsSinceRev(db, 'tasks', u1, 11, 10).map((r) => r.deleted_at)).toEqual([7])
    // 列序逐字等于白名单（含 effective_updated_at）：这就是"没写成 SELECT *"的观测面。
    expect(Object.keys(rowsSinceRev(db, 'tasks', u1, 0, 1)[0]!), 'rowsSinceRev 的列集合不许漂移').toEqual(rowColumns('tasks'))
  })

  it('writeRow 的 user_id 只认入参：行负载里写别人的 id 也偷渡不过去', () => {
    writeRow(db, 'tasks', u1, task({ user_id: u2 }), 1, 1)
    expect(readRow(db, 'tasks', u1, tid)!.user_id, '归属由入参决定').toBe(u1)
    expect(readRow(db, 'tasks', u2, tid), '客户端不许把行塞进别人的库').toBeUndefined()
    expect(countLive(db, 'tasks', u2)).toBe(0)
    expect(countLive(db, 'tasks', u1)).toBe(1)
  })

  it('行负载里的 rev 与 effective_updated_at 同样被入参覆盖（时钟与序号不交给客户端）', () => {
    const evil: Record<string, unknown> = { ...task(), rev: 999, effective_updated_at: 999, updated_at: 999 }
    writeRow(db, 'tasks', u1, evil, 1234, 7)
    const r = readRow(db, 'tasks', u1, tid)!
    expect(r.rev).toBe(7)
    expect(r.effective_updated_at).toBe(1234)
    // updated_at 在白名单里，属于客户端可写列：它必须原样落库，否则白名单就是黑盒。
    expect(r.updated_at).toBe(999)
  })

  it('task_tags 按复合主键 upsert：同一 (task,tag) 不产生第二行', () => {
    writeRow(db, 'task_tags', u1, seedRow('task_tags', u1), 1, 1)
    writeRow(db, 'task_tags', u1, seedRow('task_tags', u1, { id: 'ignored' }), 2, 2)
    expect(listRows(db, 'task_tags', u1)).toHaveLength(1)
    expect(readRow(db, 'task_tags', u1, String(SEED['task_tags']['id']))!.rev).toBe(2)
  })

  it('purgeTrash 只清本用户的墓碑，跨表计数且不动他人数据', () => {
    writeRow(db, 'tasks', u1, task({ deleted_at: 5 }), 1, 1)
    writeRow(db, 'tags', u1, seedRow('tags', u1, { deleted_at: 5 }), 1, 1)
    writeRow(db, 'tasks', u2, task({ id: tid2, user_id: u2, deleted_at: 5 }), 1, 1)
    writeRow(db, 'tasks', u1, { ...task(), id: tid4 }, 1, 4)
    expect(purgeTrash(db, u1)).toBe(2)
    expect(listRows(db, 'tasks', u1).map((r) => r.id)).toEqual([tid4])
    expect(readRow(db, 'tags', u1, gid)).toBeUndefined()
    expect(readRow(db, 'tasks', u2, tid2)!.deleted_at, '别人的墓碑不归本次清理管').toBe(5)
    expect(purgeTrash(db, u2)).toBe(1)
  })

  it('purgeExpiredTrash 跨用户只清过期墓碑，未过期与活行不动', () => {
    writeRow(db, 'tasks', u1, task({ deleted_at: 100 }), 1, 1)
    writeRow(db, 'lists', u2, seedRow('lists', u2, { id: lid2, deleted_at: 100 }), 1, 1)
    writeRow(db, 'tags', u1, seedRow('tags', u1, { deleted_at: 900 }), 1, 1)
    writeRow(db, 'tasks', u1, { ...task(), id: tid5 }, 1, 2)
    expect(purgeExpiredTrash(db, 500)).toBe(2)
    expect(countLive(db, 'tasks', u1)).toBe(1)
    expect(readRow(db, 'tags', u1, gid)!.deleted_at, '未过期墓碑留着').toBe(900)
    expect(readRow(db, 'lists', u2, lid2), '过期墓碑被物理清掉了').toBeUndefined()
    expect(readRow(db, 'lists', u1, lid), '本用户的活清单不该被 janitor 碰').toBeDefined()
    expect(readRow(db, 'tasks', u1, tid5)).toBeDefined()
  })

  it('listTrash 只列本用户的墓碑（列集合 == 白名单）；purgeRow 只彻底删除回收站里的那一条', () => {
    // Task 20 的两条新读法/新写法，归属过滤同样必须是结构性的。
    writeRow(db, 'tasks', u1, task(), 1, 1)
    writeRow(db, 'tasks', u1, task({ id: tid2, deleted_at: 5 }), 1, 2)
    writeRow(db, 'tasks', u2, task({ id: tid4, user_id: u2, deleted_at: 5 }), 1, 1)
    writeRow(db, 'tags', u1, seedRow('tags', u1, { deleted_at: 5 }), 1, 3)

    const listed = listTrash(db, 'tasks', u1)
    expect(listed.map((r) => r.id), '活行不许被列成"已删除"（那就是 rowsSinceRev 的错法）').toEqual([tid2])
    expect(Object.keys(listed[0]!), '列集合/列序必须逐字等于白名单').toEqual(rowColumns('tasks'))
    expect(listTrash(db, 'tags', u1).map((r) => r.id)).toEqual([gid])
    expect(listTrash(db, 'tasks', u2).map((r) => r.id), 'u2 只看得见自己的那一枚，本主的三条一行都不漏出去').toEqual([tid4])
    expect(listTrash(db, 'lists', u1), 'lists 里没有墓碑就是空表，不是"漏了归属过滤"').toHaveLength(0)

    expect(purgeRow(db, 'tasks', u1, tid), '活行不是回收站里的东西：一条都不删').toBe(0)
    expect(readRow(db, 'tasks', u1, tid), '被拒的这一次那一行原样').toBeDefined()
    expect(purgeRow(db, 'tasks', u2, tid2), '别人的墓碑删不动（归属在语句里，不在调用方的自觉里）').toBe(0)
    expect(purgeRow(db, 'tasks', u1, 'no-such-id')).toBe(0)
    expect(purgeRow(db, 'tasks', u1, tid2)).toBe(1)
    expect(readRow(db, 'tasks', u1, tid2), '自己的墓碑被物理删除了').toBeUndefined()
    expect(readRow(db, 'tasks', u2, tid4), '他人的墓碑仍然在自己的归属下').toBeDefined()
  })

  it('五张表逐一：别人顶用同一主键 push 既抢不走归属，也改不动内容', () => {
    for (const table of SYNCED_TABLES) {
      writeRow(db, table, u1, seedRow(table, u1), 1, 1)
      const id = String(SEED[table]['id'])
      const before = readRow(db, table, u1, id)!
      // u2 拿着别人的主键（并把负载里的 user_id 换成自己）来 push。
      const steal = () => writeRow(db, table, u2, seedRow(table, u2, { name: '劫持', title: '劫持' }), 999, 999)
      expect(steal, `${table}：顶名写入必须被拒绝`).toThrow(/^写入被拒：/)
      const after = readRow(db, table, u1, id)!
      expect(after, `${table}：拒绝之后本主的行仍在`).toEqual(before)
      expect(after.user_id, `${table}：归属没被改写`).toBe(u1)
      expect(after.effective_updated_at, `${table}：时钟基准没被改写`).toBe(1)
      expect(readRow(db, table, u2, id), `${table}：顶名者没拿到别人的行`).toBeUndefined()
      expect(listRows(db, table, u2), `${table}：顶名者名下多出一行`).toHaveLength(0)
    }
  })

  it('导出面里没有"不带归属"的变体，且 userId 是必填位置参数', () => {
    // 想绕过归属过滤，唯一的路是新增一个未过滤导出 —— 这条用例让"悄悄加一个"变成显式改动。
    // `RowWriteError` 是写侧失败的机器可读分类（审查 I-2），不是数据入口，导出它是给 Task 19 分流用的。
    // `purgeAllForUser` 是注销（spec §13 最后一条）的物理删除入口：带 `userId`、按表遍历白名单，
    // 加它的时候这里必须跟着改一行 —— 名单就是一次显式评审。
    //
    // **P3 批2 显式登记一条跨用户读法**：`findDueOutboxReminders` 是推送投递器（Web Push / ntfy /
    // UnifiedPush 三条进程内定时器）共用的到期出队查询，按设计就是跨全库的（它读的是"谁的提醒到点了"），
    // 和 `purgeExpiredTrash` 同一档先例：跨用户的入口只许被进程内的定时任务调用，绝不许接到任何
    // 请求方可控的入口上（理由写在 `repos/items.ts` 那段注释里）。它进名单是因为 `ownership.test.ts`
    // 自己那条结构守卫要求"业务表的 SQL 只住 repos/items.ts"—— 新读法就得在这里加方法，而加方法就得过这次评审。
    // **P2 Task 15 显式登记**：`findDueEmailReminders` 与 `markEmailReminderDelivered` 是邮件扫描器
    // （进程内定时器）的到期读法与台账写入，和 `findDueOutboxReminders` 同一档：跨用户的读法只许被
    // 定时任务调用；写入带 `userId`，没有"按 id 改任意一行"的变体。
    expect(Object.keys(items).sort()).toEqual([
      'RowWriteError', 'countLive', 'findDueEmailReminders', 'findDueOutboxReminders', 'listRows', 'listTrash',
      'markEmailReminderDelivered', 'nextRev',
      'purgeAllForUser', 'purgeExpiredTrash',
      'purgeRow', 'purgeTrash', 'readRow', 'rowColumns', 'rowsSinceRev', 'writeRow',
    ])
    expect(readRow.length).toBe(4)
    expect(listRows.length).toBe(3)
    expect(writeRow.length).toBe(6)
    expect(countLive.length).toBe(3)
    expect(purgeTrash.length).toBe(2)
    expect(findDueOutboxReminders.length, '出队读法：(db, input) —— Web Push/ntfy/UnifiedPush 三条共用一份，参数里只有通道、时刻窗口与重试上限，没有任何"按请求方给的名单查"的入口').toBe(2)
    expect(findDueEmailReminders.length, '邮件出队读法：(db, now) —— 全库到期候选，只许被进程内定时器调用').toBe(2)
    expect(markEmailReminderDelivered.length, '邮件台账写入：(db, id, userId, at) —— 必须带 userId，没有按 id 改任意一行的变体').toBe(4)
    expect(purgeAllForUser.length, '注销入口也必须带 userId：没有"清空全库"这种变体').toBe(2)
    expect(rowsSinceRev.length, 'pull 的分页读法同样没有"不带归属"的重载（db, table, userId, since, limit）').toBe(5)
    expect(listTrash.length, '回收站列表的读法（Task 20）：(db, table, userId) —— 没有"列全库墓碑"的变体').toBe(3)
    expect(purgeRow.length, '彻底删除单条（Task 20）：(db, table, userId, id) —— 没有"按主键删任意一行"的变体').toBe(4)

    // 漏传归属在编译期就是错（本文件在 `npm run typecheck` 的 tsc -p apps/server/tsconfig.test.json 里）：
    // 定义成闭包、只被类型检查读到，永远不执行，所以不会真的发出缺参调用。
    // @ts-expect-error readRow 没有"不传 userId"的重载
    const unfilteredRead = (): unknown => () => readRow(db, 'tasks', tid)
    // @ts-expect-error listRows 同理
    const unfilteredList = (): unknown => () => listRows(db, 'tasks')
    // @ts-expect-error rowsSinceRev 同理：pull 的读法也必须带归属，没有"读全库增量"这种变体
    const unfilteredPull = (): unknown => () => rowsSinceRev(db, 'tasks', 0, 10)
    // @ts-expect-error listTrash 同理：回收站列表同样没有"不带归属"的重载
    const unfilteredTrash = (): unknown => () => listTrash(db, 'tasks')
    // @ts-expect-error purgeRow 同理：不给 userId 就编译不过，"清别人的行"这条路一开始就没修
    const unfilteredPurgeRow = (): unknown => () => purgeRow(db, 'tasks', tid)
    expect(typeof unfilteredRead).toBe('function')
    expect(typeof unfilteredList).toBe('function')
    expect(typeof unfilteredPull).toBe('function')
    expect(typeof unfilteredTrash).toBe('function')
    expect(typeof unfilteredPurgeRow).toBe('function')
  })

  it('表名必须落在同步表白名单里：拼进 SQL 之前就被拒（标识符注入的入口）', () => {
    for (const hostile of ['users; DROP TABLE tasks--', 'users', 'task_tags ', '']) {
      const table = hostile as unknown as SyncedTable
      expect(() => readRow(db, table, u1, tid), hostile).toThrow(/^未知表 /)
      expect(() => listRows(db, table, u1), hostile).toThrow(/^未知表 /)
      expect(() => listTrash(db, table, u1), hostile).toThrow(/^未知表 /)
      expect(() => purgeRow(db, table, u1, tid), hostile).toThrow(/^未知表 /)
      expect(() => writeRow(db, table, u1, task(), 1, 1), hostile).toThrow(/^未知表 /)
      expect(() => rowColumns(table), hostile).toThrow(/^未知表 /)
    }
    // 一句 SQL 都没执行：库结构完好无损。
    expect(db.prepare<[], { c: number }>('SELECT COUNT(*) c FROM users').get()!.c).toBe(2)
    expect(db.prepare<[], { c: number }>('SELECT COUNT(*) c FROM tasks').get()!.c).toBe(0)
  })

  it('SELECT 列表与 upsert 的列名全部来自白名单（不含调用方给的东西）', () => {
    // 插值的只有表名（safeTable 验过）与列名（ALLOWED_COLUMNS 派生），值一律走占位符。
    for (const table of SYNCED_TABLES) {
      const cols = rowColumns(table)
      expect(cols[0], table).toBe('id')
      expect(cols, `${table} 必须带上归属列`).toContain('user_id')
      expect(cols.filter((c) => !/^[a-z_]+$/.test(c)), table).toEqual([])
      // 读回来的键集合 == 白名单集合：既不把服务器内部列漏给客户端，也不许将来偷偷改成 `SELECT *`。
      // 这里刻意**不排序**：建表语句的物理列序与 `rowColumns` 的白名单序本就不同，
      // 排了序就等于放过 `SELECT *`（变异复验：改成 `SELECT *` 时排序断言照样绿），
      // 而现在这套 schema 下唯一能区分"按白名单取列"与"整行捞回来"的观测就是顺序。
      writeRow(db, table, u1, seedRow(table, u1), 1, 1)
      const id = String(SEED[table]['id'])
      expect(Object.keys(readRow(db, table, u1, id)!), `${table}：readRow 的列序必须逐字等于白名单`).toEqual(cols)
      expect(Object.keys(listRows(db, table, u1)[0]!), `${table}：listRows 的列序必须逐字等于白名单`).toEqual(cols)
    }
    // 白名单之外的列名绝不会进语句：这一条同时钉住 `evil` 用例的机制。
    expect(rowColumns('tasks')).not.toContain('is_admin')
    expect(rowColumns('tasks')).toContain('effective_updated_at')
  })
})

/* ------------------------------------------------------------------ *
 * 审查 I-2 / I-4 / I-3 的落地用例（Task 15 修复轮）。
 * I-2：写侧失败必须带机器可读的 code。此前只有"归属不符"那一条是中文的，其余约束违背都让驱动的
 *      英文 SqliteError 逃出仓库层 —— Task 19 只能一律 500，并整批原子回滚；两台设备离线各建一个
 *      同名标签之后，其中一台永久零进展（用户看到的是"同步一直失败"，却没有任何一句话告诉他为什么）。
 * I-4：`changes === 0` 被判成顶名攻击，前提是"同用户重放一定拿到 changes=1"，这句话此前无人钉；
 *      一旦将来有人复用 rev，正常的幂等重发就会被报成攻击。
 * I-3：「业务表的数据面 SQL 只许住在 items.ts」这条硬约束只有注释在守，而计划自己的 Task 19
 *      示例就写了 `SELECT * FROM ${table}` —— 用 config.test.ts 的同一种结构守卫把它变成会红的东西。
 * ------------------------------------------------------------------ */

/** 取第一条抛出的错误（断言"是哪一个类 + 哪一个 code"需要真实对象，`toThrow` 只比文案）。 */
const firstError = (run: () => unknown): unknown => {
  try {
    run()
  } catch (e) {
    return e
  }
  throw new Error('这段调用本应抛错，却没抛')
}

describe('写侧失败的机器可读分类', () => {
  const gid2 = '00000000-0000-7000-8000-000000000022'

  it('同一用户重复标签名给中文 + code=unique，而不是裸英文 SqliteError', () => {
    writeRow(db, 'tags', u1, seedRow('tags', u1), 1, 1)
    const dup = () => writeRow(db, 'tags', u1,
      { ...SEED.tags, id: gid2, name: 'tag', user_id: u1, client_updated_at: 2, updated_at: 2, deleted_at: null }, 2, 2)
    expect(dup).toThrow(/^写入被拒：/)
    const e = firstError(dup)
    expect(e, '必须是仓库层自己的错误类型，Task 19 才知道这是客户端数据问题而不是服务器故障').toBeInstanceOf(RowWriteError)
    expect((e as RowWriteError).code).toBe('unique')
    expect((e as RowWriteError).cause, '驱动原错误留在 cause 上，排查要看的是它').toBeInstanceOf(Error)
    expect(listRows(db, 'tags', u1), '被拒之后不许留下半写状态').toHaveLength(1)
  })

  it('CHECK / NOT NULL / 外键三类约束各自给出可分流的 code', () => {
    const cases: Array<{ name: string; run: () => unknown; code: 'check' | 'not_null' | 'foreign_key' }> = [
      { name: 'reminders.channel 不在 local/email/push 里', run: () => writeRow(db, 'reminders', u1, seedRow('reminders', u1, { channel: 'sms' }), 1, 1), code: 'check' },
      { name: 'tasks.title 必填', run: () => writeRow(db, 'tasks', u1, seedRow('tasks', u1, { title: null }), 1, 1), code: 'not_null' },
      { name: 'user_id 指向不存在的用户', run: () => writeRow(db, 'tasks', 'ghost-user', seedRow('tasks', 'ghost-user'), 1, 1), code: 'foreign_key' },
    ]
    for (const c of cases) {
      const e = firstError(c.run)
      expect(e, c.name).toBeInstanceOf(RowWriteError)
      expect((e as RowWriteError).code, `${c.name} 的 code 要能被机器分流`).toBe(c.code)
      expect((e as RowWriteError).message, c.name).toMatch(/^写入被拒：/)
    }
  })

  it('不是约束类的错误绝不许被换成"你的数据有问题"（真故障不许伪装成数据问题）', () => {
    db.exec('DROP TABLE tasks')
    const e = firstError(() => writeRow(db, 'tasks', u1, seedRow('tasks', u1), 1, 1))
    expect(e, 'no such table 是服务器故障，不是客户端负载问题').not.toBeInstanceOf(RowWriteError)
  })

  it('归属不符那条分支也带 code=ownership（与其余分支同一套分流方式）', () => {
    writeRow(db, 'tasks', u1, task(), 1, 1)
    const e = firstError(() => writeRow(db, 'tasks', u2, { ...task(), user_id: u2 }, 2, 2))
    expect(e).toBeInstanceOf(RowWriteError)
    expect((e as RowWriteError).code).toBe('ownership')
  })

  it('同一行原样重放两次第二次不抛：幂等重发不许被当成顶名攻击', () => {
    // 五张表都跑一遍 —— `task_tags` 的冲突目标是复合主键，是最容易被漏掉的那一张。
    for (const table of SYNCED_TABLES) {
      writeRow(db, table, u1, seedRow(table, u1), 1, 1)
      expect(() => writeRow(db, table, u1, seedRow(table, u1), 2, 2), `${table}：重放被误判成攻击`).not.toThrow()
      const id = String(SEED[table]['id'])
      expect(readRow(db, table, u1, id)!.rev, `${table}：重放要真的把新 rev 落进去`).toBe(2)
      expect(listRows(db, table, u1), `${table}：重放多出一行`).toHaveLength(1)
    }
  })

  it('除 repos/items.ts 之外，apps/server/src 里不许出现业务表的数据面 SQL', () => {
    const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
    const files = fs.readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts'))
      .map((f) => path.join(SRC, f))
    // 粗粒度去注释：先剥块注释再剥行注释（代价是含 `http://` 的那一行会被提前截断，
    // 而"同一行既写 URL 又写业务表 SQL"不是本仓的写法）。
    const DATA_SQL = /\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[\s\S]{0,120}?\b(?:tasks|lists|tags|task_tags|reminders)\b/i
    const ALLOWED = path.join('repos', 'items.ts')
    const offenders = files
      .filter((f) => !f.endsWith(ALLOWED))
      .filter((f) => DATA_SQL.test(fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')))
    expect(offenders.map((f) => path.relative(SRC, f)),
      '业务表的 SQL 只能住在 repos/items.ts：路由要新读法就给仓库层加方法，别在 handler 里裸拼').toEqual([])
  })
})
