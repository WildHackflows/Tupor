import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { LOCAL_ONLY_TABLES, SYNCED_TABLES } from '../src/columns.js'
import { asLockConflict, isBusyFailure, openSqliteAdapter } from '../src/storage/sqlite.js'
import { CLIENT_INDEXES, WRITE_REQUIRED_COLUMNS } from '../src/storage/schema.js'
import { closeAll, mkTask, type LocalCols } from './helpers/adapter-factory.js'
import type { Row, Task } from '../src/types.js'
import { AdapterError, type StorageAdapter } from '../src/storage/adapter.js'

// 这一档只测 SQLite 这一端的实现细节；跨端行为一律写在共享契约里，不放那儿。
// （R2 的"第二个实例"、R3 的 reopen、R1 的串行化都在契约里各有一条，这里补 SQLite 独有的证据：
 //  计数器确实住在 meta 里、PRAGMA 真的是那个值、高版本库真的开不起来。）
const dir = mkdtempSync(join(tmpdir(), 'tupor-sqlite-'))
let n = 0
const nextFile = (tag: string) => join(dir, `${tag}-${++n}.sqlite`)

const created: StorageAdapter[] = []
/** 登记起来让 afterEach 统一 close()（R7）：close 是幂等的，重复关不报错。 */
const track = async <T extends StorageAdapter>(a: Promise<T> | T): Promise<T> => {
  const adapter = await a
  created.push(adapter)
  return adapter
}
afterEach(async () => { await closeAll(created) })
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

/** 另开一条只用于观察的连接：适配器没有暴露 pragma / 原生 SQL 的入口，也不该暴露。 */
const observe = (file: string) => new Database(file)

const seqOf = (row: (Task & LocalCols) | undefined): number => {
  if (typeof row?._seq !== 'number') throw new Error('适配器没有给行分配 _seq')
  return row._seq
}

describe('SQLite 适配器实现细节', () => {
  it('打开即 WAL + user_version=1，表与索引按 CLIENT_INDEXES 建齐，必填列带 NOT NULL', async () => {
    const file = nextFile('wal')
    // 只需要库被建出来；句柄交给 afterEach 关。
    await track(openSqliteAdapter(file, 'u1'))
    const db = observe(file)
    try {
      expect(db.prepare<[], { journal_mode: string }>('PRAGMA journal_mode').get()?.journal_mode).toBe('wal')
      expect(db.prepare<[], { user_version: number }>('PRAGMA user_version').get()?.user_version).toBe(1)
      const objects = new Set(
        db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type IN ('table','index')").all().map((r) => r.name),
      )
      // 七张表一张都不能漏（漏了就是"打开能过、第一次写入才崩"）
      for (const t of [...SYNCED_TABLES, ...LOCAL_ONLY_TABLES]) expect(objects, `缺表 ${t}`).toContain(t)
      // 索引逐条核对，包括 R8 补上的 sync_log._seq：声明了却不建 = 一次全表扫描
      for (const ddl of CLIENT_INDEXES) {
        const m = /CREATE INDEX IF NOT EXISTS ([A-Za-z0-9_]+)/.exec(ddl)
        expect(objects, `缺索引 ${m?.[1]}`).toContain(m?.[1] ?? '')
      }
      expect(objects).toContain('idx_sync_log_seq')
      // R5：必填列必须真的是 NOT NULL，否则缺列的 put 会写出一条读不回来的行
      const notNullOf = (table: string) => new Set(
        db.prepare<[], { name: string; notnull: number }>(`PRAGMA table_info(${table})`).all()
          .filter((c) => c.notnull === 1)
          .map((c) => c.name),
      )
      for (const t of [...SYNCED_TABLES, ...LOCAL_ONLY_TABLES]) {
        for (const c of WRITE_REQUIRED_COLUMNS[t]) expect(notNullOf(t), `${t}.${c} 不是 NOT NULL`).toContain(c)
      }
      // `rev` / `_dirty` 不在 WRITE_REQUIRED 里，它们的 NOT NULL 只写在 DDL 那一句上：把那句摘掉，
      // 此前没有任何用例红（变异复验实测）。而 rev 为 NULL 的行会被 pull 的 `rev > since` 永久漏掉，
      // _dirty 为 NULL 的行则两边都不认（既不进 listDirty 也不被契约那条"读回一定带 _dirty"覆盖）。
      for (const t of SYNCED_TABLES) {
        expect(notNullOf(t), `${t}.rev 必须 NOT NULL（NULL 会让它被增量 pull 永久漏掉）`).toContain('rev')
        expect(notNullOf(t), `${t}._dirty 必须 NOT NULL（NULL 会让该行既不进待推送也读不回脏态）`).toContain('_dirty')
      }
      // rev 有默认值、deleted_at 可空：这两个不能被 NOT NULL 误伤
      const tasks = notNullOf('tasks')
      expect(tasks).not.toContain('deleted_at')
      expect(db.prepare<[], { dflt_value: string | null }>("SELECT dflt_value FROM pragma_table_info('tasks') WHERE name = 'rev'").get()?.dflt_value).toBe('0')
    } finally {
      db.close()
    }
  })

  it('uuid 型外键列建成 TEXT，不是启发式误判的 INTEGER', async () => {
    const file = nextFile('affinity')
    await track(openSqliteAdapter(file, 'u1'))
    const db = observe(file)
    try {
      const typesOf = (table: string) => new Map(
        db.prepare<[], { name: string; type: string }>(`PRAGMA table_info(${table})`).all()
          .map((c): [string, string] => [c.name, c.type]),
      )
      const tasks = typesOf('tasks')
      for (const c of ['id', 'user_id', 'list_id', 'parent_id', 'title', 'note', 'repeat_rule']) {
        expect(tasks.get(c), `tasks.${c}`).toBe('TEXT')
      }
      for (const c of ['due_at', 'done_at', 'priority', 'sort_order', 'deleted_at', 'rev', '_dirty', '_seq']) {
        expect(tasks.get(c), `tasks.${c}`).toBe('INTEGER')
      }
      expect(tasks.get('all_day')).toBe('INTEGER')
      const taskTags = typesOf('task_tags')
      expect(taskTags.get('task_id')).toBe('TEXT')
      expect(taskTags.get('tag_id')).toBe('TEXT')
      expect(typesOf('reminders').get('channel')).toBe('TEXT')
      expect(typesOf('meta').get('key')).toBe('TEXT')
    } finally {
      db.close()
    }
  })

  it('boolean 存成 0/1、读回 boolean：归一化只发生在适配器层', async () => {
    const file = nextFile('bool')
    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.put<Task>('tasks', mkTask('t1', { all_day: false }))
    const db = observe(file)
    expect(db.prepare<[string], { all_day: number }>('SELECT all_day FROM tasks WHERE id = ?').get('t1')?.all_day).toBe(0)
    db.close()
    expect((await a.get<Task>('tasks', 't1'))?.all_day).toBe(false)
    await a.put<Task>('tasks', mkTask('t1', { all_day: true }))
    const db2 = observe(file)
    expect(db2.prepare<[string], { all_day: number }>('SELECT all_day FROM tasks WHERE id = ?').get('t1')?.all_day).toBe(1)
    db2.close()
    expect((await a.get<Task>('tasks', 't1'))?.all_day).toBe(true)
    // 事务句柄里读的也是同一个形状（R11：契约那条用例的 SQLite 侧证据）
    expect(await a.tx(async (t) => (await t.get<Task>('tasks', 't1'))?.all_day)).toBe(true)
  })

  it('未登记的列名一律拒写，不会悄悄落库（服务器独占列也拦得住）', async () => {
    const a = await track(openSqliteAdapter(nextFile('cols'), 'u1'))
    const smuggled = { ...mkTask('t1'), effective_updated_at: 1 } as unknown as Row
    // 断的是适配器自己那句白名单错误：只靠 SQLite 报"no column named"的话，
    // 哪天白名单被删掉、改成别的层悄悄剥列，这条就会以看得懂的方式红。
    await expect(a.put('tasks', smuggled)).rejects.toThrow(/表 tasks 没有列 effective_updated_at/)
    expect(await a.get('tasks', 't1')).toBeUndefined()
    // 恶意列名（想拼进 SQL 的）同样进不去 —— 而且报的是白名单那句，不是必填列那句。
    await expect(a.put('tasks', { 'id) VALUES (1);--': 'x' } as unknown as Row)).rejects.toThrow(/非法列名/)
  })

  it('tx 的回调里再开一个 tx()：排队排不到，就由看门狗报死锁', async () => {
    // 注入小超时的意义就在这里 —— 默认 2000ms 会让这条用例变成一次慢等待。
    const a = await track(openSqliteAdapter(nextFile('nest'), 'u1', { lockTimeoutMs: 120 }))
    const started = Date.now()
    await expect(a.tx(async (t) => {
      await t.put<Task>('tasks', mkTask('outer'))
      // 这次内层 tx 排在"正在等它返回"的外层事务后面：永远送不到（R1 唯一的例外）。
      return a.tx(async (inner) => { await inner.put<Task>('tasks', mkTask('inner')) })
    })).rejects.toThrow(/死锁/)
    const waited = Date.now() - started
    // 等的是注入的那个值，不是默认的 2000ms。
    expect(waited).toBeGreaterThanOrEqual(100)
    expect(waited).toBeLessThan(2_000)
    // 外层回调被这次失败带走 → 整笔回滚，两条都不留。
    expect(await a.get('tasks', 'outer')).toBeUndefined()
    expect(await a.get('tasks', 'inner')).toBeUndefined()
    expect(await a.listDirty()).toHaveLength(0)
    // 看门狗只放弃那一次排队，队列与连接都没被卡在半个事务上：后续写入照常。
    await a.put<Task>('tasks', mkTask('after'))
    expect((await a.get<Task>('tasks', 'after'))?.title).toBe('任务')
    const count = await a.tx(async (t) => {
      await t.put<Task>('tasks', mkTask('in-tx'))
      return (await t.all<Task>('tasks')).length
    })
    expect(count).toBe(2)
  })

  it('看门狗量的是"排队等待"，不是"事务执行时长"：正常排队不会被它误伤', async () => {
    // 两次事务各持有 ~150ms（跨宏任务），中间还夹着四个入口：它们都要等，但等不到 1000ms。
    const a = await track(openSqliteAdapter(nextFile('watchdog-quiet'), 'u1', { lockTimeoutMs: 1_000 }))
    const slow = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })
    const one = a.tx(async (t) => {
      await t.put<Task>('tasks', mkTask('a1'))
      await slow(150)
      await t.put<Task>('tasks', mkTask('a2'))
    })
    await slow(0)
    const queuedWrite = a.put<Task>('tasks', mkTask('c1'))
    const queuedRead = a.get<Task>('tasks', 'a1')
    const queuedEmpty = a.markClean('tasks', [])
    const queuedReal = a.markClean('tasks', ['a1'])
    const two = a.tx(async (t) => {
      await t.put<Task>('tasks', mkTask('b1'))
      await slow(150)
      await t.put<Task>('tasks', mkTask('b2'))
      return (await t.all<Task>('tasks')).length
    })
    const settled = await Promise.all([one, queuedWrite, queuedRead, queuedEmpty, queuedReal, two])
    // 一个都没被看门狗拒掉：排队 ≠ 超时。
    expect(settled[4]).toBeUndefined()
    expect(settled[2]?.id).toBe('a1')
    expect(settled[5]).toBeGreaterThanOrEqual(5)
    // a1 不在脏队列里，正是那次排队的 markClean(['a1']) 生效的证据（它在事务提交之后才跑）。
    expect((await a.listDirty()).map((d) => d.row.id).sort()).toEqual(['a2', 'b1', 'b2', 'c1'])
    expect(await a.tx(async (t) => (await t.get<Task & LocalCols>('tasks', 'a1'))?._dirty)).toBe(0)
    expect(await a.tx(async (t) => (await t.get<Task & LocalCols>('tasks', 'a2'))?._dirty)).toBe(1)
  })

  it('看门狗不因"事务自己跑得久"误伤排在它后面的事务', async () => {
    // 量的是排队等待这一段：two 只等了几毫秒（等的是被我们控制的 release），
    // 但它自己执行 700ms > 500ms。"入队起算、到完成才停表"的实现会在这里把 two 拒掉。
    const a = await track(openSqliteAdapter(nextFile('watchdog-runtime'), 'u1', { lockTimeoutMs: 500 }))
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const one = a.tx(async (t) => {
      await t.put<Task>('tasks', mkTask('a1'))
      await held
      await t.put<Task>('tasks', mkTask('a2'))
    })
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    const two = a.tx(async (t) => {
      await t.put<Task>('tasks', mkTask('b1'))
      await new Promise((resolve) => { setTimeout(resolve, 700) })
      await t.put<Task>('tasks', mkTask('b2'))
    })
    release()
    await Promise.all([one, two])
    expect((await a.listDirty()).map((d) => d.row.id).sort()).toEqual(['a1', 'a2', 'b1', 'b2'])
  })

  it('客户端 busy_timeout 是"快速失败"档：第二条连接占着写锁时几十毫秒内给可重试的 LOCK_TIMEOUT', async () => {
    // better-sqlite3 是同步的：busy_timeout 期间整个事件循环都被堵住（JS 定时器都跑不了），
    // 而 Task 11 是从 UI 线程驱动这个适配器的。所以客户端把窗口压到几百毫秒，撞锁就快速失败，
    // 由同步层（Task 11 的 SyncEngine）按码退避重试 —— 那一层的退避表还不存在，所以这里不许假设它有。
    // 上一轮这条用例钉的是**裸 SqliteError（err.code === 'SQLITE_BUSY'）**，等于把"运行期撞锁不给中文、
    // 不给契约口径的码"写成了契约；控制器裁决修代码而不是弱化文档，所以现在钉的是包装后的错误，
    // 驱动那一层没有丢：它留在 `cause` 上，这一条同时钉住"快速失败"的时间档与"底层确实是 SQLITE_BUSY"。
    const file = nextFile('busy')
    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.put<Task>('tasks', mkTask('t1'))
    const blocker = observe(file)
    blocker.exec('BEGIN IMMEDIATE')
    const started = Date.now()
    const err = await a.put<Task>('tasks', mkTask('blocked')).catch((e: unknown) => e)
    const waited = Date.now() - started
    blocker.exec('ROLLBACK')
    blocker.close()
    expect(err).toBeInstanceOf(Error)
    if (!(err instanceof AdapterError)) {
      throw new Error(`期待 AdapterError，实际是 ${err instanceof Error ? `${err.constructor.name}: ${err.message}` : String(err)}`)
    }
    expect(err.code).toBe('LOCK_TIMEOUT')
    expect(err.retryable).toBe(true)
    // 中文说明 + 说清怎么办，且没把驱动那句英文端给调用方
    expect(err.message).toMatch(/写锁/)
    expect(err.message).not.toMatch(/SQLITE_BUSY|database is locked/)
    // 底层原因不许在包装时丢掉
    const cause = err.cause
    if (!(cause instanceof Error)) throw new Error(`驱动层原错误必须留在 cause 上，实际是 ${String(cause)}`)
    const { code } = cause as Error & { code?: string }
    expect(code).toBe('SQLITE_BUSY')
    expect(cause.message).toMatch(/database is locked/)
    // 真的重试过（不是 0：那等于没有这个 pragma），但远不到旧的 5000ms。
    expect(waited).toBeGreaterThanOrEqual(50)
    expect(waited).toBeLessThan(1_500)
    // 快速失败没把适配器搞坏：让锁消失后照常写。
    await a.put<Task>('tasks', mkTask('t2'))
    expect((await a.get<Task>('tasks', 't2'))?.title).toBe('任务')
    expect(await a.tx(async (t) => (await t.all<Task>('tasks')).length)).toBe(2)
  })

  it('SQLITE_BUSY_SNAPSHOT 不被当成可重试：重试同一笔写永远不会成功', async () => {
    // BUSY 家族里只有"等一等就可能拿到锁"的那几个码能标成 retryable。SQLITE_BUSY_SNAPSHOT 是
    // WAL 读快照已被别的写者改掉：这一笔事务能做的只有回滚重读，原地重发拿到的还是同一个错误，
    // 所以它既不是 LOCK_TIMEOUT，也不许被包成"退避后重试"（同步层照 retryable 无限重试就是死循环）。
    // 用真驱动错误取证（不是自己造的 code）：第二条连接先读拿到快照 → 适配器在这期间提交一笔写 →
    // 那条连接再写就报 BUSY_SNAPSHOT。
    const file = nextFile('busy-snapshot')
    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.put<Task>('tasks', mkTask('t1'))
    const stale = observe(file)
    stale.exec('BEGIN')
    stale.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM tasks').get()
    await a.put<Task>('tasks', mkTask('t2'))
    const err = (() => {
      try {
        stale.prepare<[string, string], void>('INSERT INTO meta (key, value) VALUES (?, ?)').run('snapshot', '1')
        return undefined
      } catch (e: unknown) {
        return e
      }
    })()
    if (!(err instanceof Error)) {
      stale.exec('ROLLBACK'); stale.close()
      throw new Error('这条连接在过期快照上的写入本该被拒，实际却成功了 —— 取证前提没了')
    }
    const { code } = err as Error & { code?: string }
    expect(code).toBe('SQLITE_BUSY_SNAPSHOT')
    // 驱动给的那句就是 "database is locked"：消息兜底因此绝不能把这类错误重新算成可重试
    expect(err.message).toMatch(/database is locked/)
    expect(isBusyFailure(err)).toBe(false)
    expect(asLockConflict(err, '写入 tasks')).toBe(err)
    // 对照：真·拿不到写锁（BUSY / BUSY_RECOVERY）才走包装那一支。
    const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
    const recovery = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY_RECOVERY' })
    expect(isBusyFailure(busy)).toBe(true)
    expect(isBusyFailure(recovery)).toBe(true)
    const wrapped = asLockConflict(busy, '写入 tasks')
    if (!(wrapped instanceof AdapterError)) {
      throw new Error(`真·SQLITE_BUSY 必须被包成 AdapterError，实际是 ${wrapped instanceof Error ? `${wrapped.constructor.name}: ${wrapped.message}` : String(wrapped)}`)
    }
    expect(wrapped.code).toBe('LOCK_TIMEOUT')
    expect(wrapped.retryable).toBe(true)
    expect(wrapped.cause).toBe(busy)
    stale.exec('ROLLBACK')
    stale.close()
    // 这次取证没把适配器与库搞坏：照常还能写。
    await a.put<Task>('tasks', mkTask('t3'))
    expect(await a.tx(async (t) => (await t.all<Task>('tasks')).length)).toBe(3)
  })

  it('构造期的初始化写入也在契约口径里：别人持写锁时 open 给中文可重试的 LOCK_TIMEOUT', async () => {
    // 交接项 T6-m4：`INSERT OR REPLACE INTO meta (user_id)` 与补 `_seq` 计数器那两步跑在队列与看门狗
    // **建立之前**（那时还没有槽位可排），而 busy_timeout 只有 250ms —— 同一个文件上有别的连接持着写锁时，
    // 失败本身是对的，但驱动只给一句英文 `SQLITE_BUSY`：Task 11 想区分"瞬时、退避重开"与"真坏了"
    // 就只能匹配字符串。这里钉的是：中文 + `code = 'LOCK_TIMEOUT'` + `retryable` + 不泄漏连接。
    const file = nextFile('open-lock')
    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.put<Task>('tasks', mkTask('t1'))
    const blocker = observe(file)
    blocker.exec('BEGIN IMMEDIATE')
    blocker.prepare<[string, string], void>('INSERT INTO meta (key, value) VALUES (?, ?)').run('hold', '1')
    const err = await openSqliteAdapter(file, 'u1').then(
      () => { throw new Error('第二个实例本该拿不到写锁、开不起来，但它成功了') },
      (e: unknown): unknown => e,
    )
    blocker.exec('ROLLBACK')
    blocker.close()
    // ① 是带码的适配器错误，不是裸的 SqliteError（不是 instanceof 就直接失败并打印实际类型与原文）
    if (!(err instanceof AdapterError)) {
      throw new Error(`期待 AdapterError，实际是 ${err instanceof Error ? `${err.constructor.name}: ${err.message}` : String(err)}`)
    }
    expect(err.code).toBe('LOCK_TIMEOUT')
    expect(err.retryable).toBe(true)
    // ② 中文说明，且没把驱动层的英文字漏进这句要给调用方的话里
    expect(err.message).toMatch(/写锁/)
    expect(err.message).not.toMatch(/SQLITE_BUSY|database is locked/)
    // ③ 打不开没把连接泄漏在半路，也没把库改坏：让锁消失后重开照常成功，序号接着上一个实例往上走。
    //    （open 失败时连接不关的话，Windows 上临时目录删不掉 —— 就是 R7 讲的那个危害。）
    const b = await track(openSqliteAdapter(file, 'u1'))
    expect((await b.get<Task>('tasks', 't1'))?.title).toBe('任务')
    await b.put<Task>('tasks', mkTask('t2'))
    expect(seqOf(await b.get<Task & LocalCols>('tasks', 't2')))
      .toBeGreaterThan(seqOf(await a.get<Task & LocalCols>('tasks', 't1')))
  })

  it('构造期读 user_version 也在同一套翻译里：那一步撞锁不给裸 SqliteError', async () => {
    // 轮 3 第 2 条（minor）：`PRAGMA user_version` 那次读上一轮在 outer try 里、却在 `bootstrap(...)` 外面，
    // 是构造期唯一一个还会漏英文的步骤。
    // 为什么在驱动的唯一入口处注入、而不是真造一把锁（探过）：能让这次**读**撞锁的那种锁
    //（另一条连接 `locking_mode = EXCLUSIVE`、提交后仍持锁）会让它**前面**那句 `PRAGMA journal_mode = WAL`
    // 先失败（同一次探针里 journal_mode 与 user_version 一起 THROW），而构造那一段是同步、没有 await 的，
    // 同进程里没有别人能插到这两句之间 —— 于是"这一步漏英文"在可复现的锁配置里观测不到。
    // 注入的错误是**驱动自己那个类**（better-sqlite3 的 SqliteError，code = SQLITE_BUSY、
    // message = database is locked），不是自己拼的假对象。
    // 这条钉的是**调用点在不在 bootstrap 里**：把 `bootstrap('读取库里的 user_version…', userVersion)`
    // 改回裸调用 `userVersion()`，它立刻拿着裸 SqliteError 红；翻译函数本身对不对归上面两条用例管。
    const file = nextFile('open-version-read')
    const proto = Database.prototype
    const original = proto.prepare
    const busyFromDriver = new Database.SqliteError('database is locked', 'SQLITE_BUSY')
    let armed = true
    const spy = vi.spyOn(proto, 'prepare').mockImplementation(function (this: Database.Database, source: string) {
      if (armed && source.includes('PRAGMA user_version')) {
        armed = false
        throw busyFromDriver
      }
      return original.call(this, source)
    } as typeof proto.prepare)
    let err: unknown
    try {
      err = await openSqliteAdapter(file, 'u1').then(
        () => { throw new Error('注入的那一步本该失败，open 却成功了 —— 注入没生效，这条用例是空跑') },
        (e: unknown): unknown => e,
      )
    } finally {
      spy.mockRestore()
    }
    // ① 注入确实落在这次读上（否则下面全是空断言，R12 讲的就是这种假通过）
    expect(armed, 'PRAGMA user_version 那次 prepare 没被调到：注入点错了').toBe(false)
    // ② 到调用方手里的是契约口径的中文可重试错误，而不是那句裸英文
    if (!(err instanceof AdapterError)) {
      throw new Error(`期待 AdapterError，实际是 ${err instanceof Error ? `${err.constructor.name}: ${err.message}` : String(err)}`)
    }
    expect(err.code).toBe('LOCK_TIMEOUT')
    expect(err.retryable).toBe(true)
    expect(err.message).toMatch(/user_version/)
    expect(err.message).toMatch(/写锁/)
    expect(err.message).not.toMatch(/SQLITE_BUSY|database is locked/)
    // ③ 驱动原错误留在 cause 上，就是注入的那一个对象（不是复制品、也不是丢掉）
    expect(err.cause).toBe(busyFromDriver)
    // ④ 这一步失败也走"失败即关连接"：让开之后重开照常成功，库没被这次半途而废改坏。
    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.put<Task>('tasks', mkTask('t1'))
    expect(seqOf(await a.get<Task & LocalCols>('tasks', 't1'))).toBe(1)
  })

  it('meta 的 seq 行由实现层守住：普通入口改不到它，内部计数器照常走', async () => {
    const file = nextFile('reserved-seq')
    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.put<Task>('tasks', mkTask('t1'))
    const db = observe(file)
    const valueOfSeqRow = (): string | undefined =>
      db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?').get('seq')?.value
    expect(valueOfSeqRow()).toBe('1')
    // 绕过适配器直接改库当然还改得动（那是数据库层的自由），但适配器入口必须挡住：
    // 这里同时验证"拒绝"与"计数器行没被动过"。
    await expect(a.put('meta', { key: 'seq', value: '0' })).rejects.toThrow(/seq/)
    await expect(a.delete('meta', 'seq')).rejects.toThrow(/seq/)
    expect(valueOfSeqRow()).toBe('1')
    db.close()
    await a.put<Task>('tasks', mkTask('t2'))
    expect(seqOf(await a.get<Task & LocalCols>('tasks', 't2'))).toBe(2)
    expect((await a.changesSince(1)).map((c) => c.row.id)).toEqual(['t2'])
  })

  it('_seq 住在 meta 的计数器行里，不在 JS 变量里', async () => {
    const file = nextFile('seq-store')
    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.put<Task>('tasks', mkTask('t1'))
    const db = observe(file)
    // 计数器就是 meta 里 key='seq' 的一行（R2）：它的值必须跟发出去的序号对上。
    expect(db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?').get('seq')?.value).toBe('1')
    // 直接把库里那一行改大，下一个写入就得跟着跳 —— 只读 JS 副本的实现会在这里红。
    db.prepare('UPDATE meta SET value = ? WHERE key = ?').run('500', 'seq')
    db.close()
    await a.put<Task>('tasks', mkTask('t2'))
    expect(seqOf(await a.get<Task & LocalCols>('tasks', 't2'))).toBe(501)
    expect((await a.changesSince(500)).map((c) => c.row.id)).toEqual(['t2'])
  })

  it('同一文件上的第二个实例只会拿到比库里已存水位线更大的 _seq', async () => {
    const file = nextFile('two-instances')
    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.put<Task>('tasks', mkTask('a1'))
    const a1 = seqOf(await a.get<Task & LocalCols>('tasks', 'a1'))
    // 第二个实例与第一个**同时活着**：两边的写入交替进行，序号仍必须严格往上走。
    const b = await track(openSqliteAdapter(file, 'u1'))
    await b.put<Task>('tasks', mkTask('b1'))
    await b.put<Task>('tasks', mkTask('b2'))
    await a.put<Task>('tasks', mkTask('a2'))
    const b1 = seqOf(await b.get<Task & LocalCols>('tasks', 'b1'))
    const b2 = seqOf(await b.get<Task & LocalCols>('tasks', 'b2'))
    const a2 = seqOf(await a.get<Task & LocalCols>('tasks', 'a2'))
    expect(Math.min(b1, b2, a2)).toBeGreaterThan(a1)
    expect(a2).toBeGreaterThan(b2)
    // 保证的落点：从 b2 的水位线出发，a 后来那次写入必须还看得见（漏行就是永久漏行）。
    expect((await b.changesSince(b2)).map((c) => c.row.id)).toEqual(['a2'])
    expect((await a.changesSince(a1)).map((c) => c.row.id)).toEqual(['b1', 'b2', 'a2'])
  })

  it('老库没有计数器行时，从各表 MAX(_seq) 补出来，水位线不倒退', async () => {
    const file = nextFile('seq-bootstrap')
    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.put<Task>('tasks', mkTask('t1'))
    // 模拟上一版（计数器在 JS 里、且库里已有一行 _seq=900）留下的库：删掉计数器行。
    const db = observe(file)
    db.prepare('UPDATE tasks SET _seq = 900 WHERE id = ?').run('t1')
    db.prepare('DELETE FROM meta WHERE key = ?').run('seq')
    db.close()
    const b = await track(openSqliteAdapter(file, 'u1'))
    await b.put<Task>('tasks', mkTask('t2'))
    expect(seqOf(await b.get<Task & LocalCols>('tasks', 't2'))).toBeGreaterThan(900)
    expect((await b.changesSince(900)).map((c) => c.row.id)).toEqual(['t2'])
    expect((await b.get<Task>('tasks', 't1'))?.title).toBe('任务')
  })

  it('库里的 user_version 高于本构建能理解的版本时拒绝打开', async () => {
    const file = nextFile('future-version')
    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.put<Task>('tasks', mkTask('t1'))
    await a.close?.()
    const db = observe(file)
    db.pragma('user_version = 99')
    db.close()
    // 静默按 v1 读写一个更新的库会直接毁数据（R9）：必须开不起来。
    await expect(openSqliteAdapter(file, 'u1')).rejects.toThrow(/数据库版本 99 高于/)
    // 拒绝打开也没把库改坏：那一行还原地躺着。
    const check = observe(file)
    expect(check.prepare<[string], { id: string }>('SELECT id FROM tasks WHERE id = ?').get('t1')?.id).toBe('t1')
    expect(check.prepare<[], { user_version: number }>('PRAGMA user_version').get()?.user_version).toBe(99)
    check.close()
  })

  it('close() 之后入口大声失败，文件句柄真的被释放', async () => {
    const file = nextFile('close')
    const a = await track(openSqliteAdapter(file, 'u1'))
    await a.put<Task>('tasks', mkTask('t1'))
    expect(typeof a.close).toBe('function')
    await a.close?.()
    await a.close?.() // 幂等：重复关不报错
    await expect(a.get('tasks', 't1')).rejects.toThrow(/已关闭/)
    await expect(a.put('tasks', mkTask('t2'))).rejects.toThrow(/已关闭/)
    // Windows 上句柄没释放时这一句会 EPERM —— close() 存在的意义就在这里（R7）。
    rmSync(file, { force: true })
    expect(existsSync(file)).toBe(false)
  })
})
