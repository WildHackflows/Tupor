import { PUSH_OUTBOX_RETENTION_MS, TRASH_RETENTION_MS } from '../db/connection.js'
import { purgeExpiredTrash, type Db } from '../repos/items.js'
import { purgeSentOutbox } from '../repos/push.js'
import { purgeDeadSessions } from '../repos/sessions.js'

/**
 * 回收站的 30 天物理清除（spec §5「回收站保留 30 天，之后由服务器定时任务物理清除」）
 * 外加 H25 要求的会话收口（已吊销与已到期），以及投递台账的保留期清理（2026-12-17）。
 *
 * 本文件一行 SQL 都没有：`sessions` 也不在业务表白名单里，但它的数据面住在
 * `repos/sessions.ts`；`push_outbox` 同理住在 `repos/push.ts`。同一套分层纪律
 * （路由与服务只编排，仓库层才有语句）。
 */

/**
 * 缺省频率：每 6 小时一轮。30 天的保留期面前，这个频率上的误差可以忽略；
 * 它换来的是"一次部署重启不会把清理推到第二天"，以及一句 `[trash] 物理清除 …` 的留痕。
 * `intervalMs <= 0` 表示"只给我 `runOnce`，不挂定时器"，测试基座与手工触发用的都是这一档。
 */
const EVERY = 6 * 3600_000

export interface TrashJanitor {
  /** 幂等：停机路径可能被敲两次（SIGINT 与 SIGTERM 同时到）。同步驱动，调用返回时最后一轮已经跑完。 */
  stop(): void
  /**
   * 跑一轮清理，返回**真实**删除条数（墓碑 + 失效会话 + 过期台账）。`now` 是给用例的接缝（H13），
   * 缺省 `Date.now()`。传进来一个读不懂的时刻时，这一轮清理 0 条而不是清光全库 —— 见下面那道守卫。
   */
  runOnce(now?: number): number
}

export function startTrashJanitor(db: Db, intervalMs: number = EVERY): TrashJanitor {
  const runOnce = (now: number = Date.now()): number => {
    // **H21 的那道守卫，缺一个条件都会出事，两个条件各挡一类坏时钟：**
    // - `Number.isFinite(now)`：`Infinity - TRASH_RETENTION_MS` 仍是 `Infinity`，而 better-sqlite3
    //   绑 `Infinity` **不抛**（实测：`DELETE ... WHERE deleted_at < Infinity` 返回 changes>0）。
    //   于是"传一个未来时刻"就变成**跨全库**清空所有人的墓碑，`expires_at <= Infinity` 再把所有人
    //   的活会话一起收走 = 全场登出。`NaN` 那一头在 SQLite 里比较恒假（表现为"清理器悄悄不干活"），
    //   同样是读不懂的时刻，一并拒掉。
    // - `now > TRASH_RETENTION_MS`：一个比保留期还早的时刻（`0` = epoch 当年、容器时钟没同步那一类），
    //   减出来的 `beforeTs` 是负数或 0 —— 不是"删错了"而是"清理器从此什么都删不动"，
    //   而这正是没人会去看的失败。两种情况都返回 0：坏时钟不是把用户的数据抹掉的理由，
    //   也不是让后台任务炸掉进程的理由。
    if (Number.isFinite(now) && now > TRASH_RETENTION_MS) {
      // 顺序是先墓碑后会话，两者共用**同一个** `now`：一轮里取两次时刻的话，
      // 边界那一枚墓碑就会被两半各自的标准判成"还没超期"（H13 同一条理由）。
      // 台账那一句同样共用这一个 `now`（它的保留期见 `connection.ts` 的 `PUSH_OUTBOX_RETENTION_MS`）。
      // `now > TRASH_RETENTION_MS` 这道下界对台账也成立：两条保留期同为 30 天，所以
      // "现在比保留期还早"意味着台账的 `beforeTs` 也是负数 —— 一起被这道守卫挡住。
      return (
        purgeExpiredTrash(db, now - TRASH_RETENTION_MS) +
        purgeDeadSessions(db, now) +
        purgeSentOutbox(db, now - PUSH_OUTBOX_RETENTION_MS)
      )
    }
    return 0
  }

  let timer: ReturnType<typeof setInterval> | null = null
  if (intervalMs > 0) {
    timer = setInterval(() => {
      const removed = runOnce()
      if (removed > 0) console.log(`[trash] 物理清除 ${String(removed)} 条（超过保留期的回收站数据、失效会话与已发投递台账）`)
    }, intervalMs)
    // **故意不 `unref()`**（与计划正文那段示例唯一的差别，R30-2）：`unref` 的定时器不把进程挂在
    // 事件循环上，于是"停机时忘了 `janitor.stop()`"这件事在现场是看不见的 ——
    // `tools/smoke-entry.mjs` 那句"优雅关闭之后进程应当自然退出 0"会一直绿，
    // 而 `index.ts` 里"清理器必须排在 `db.close()` 之前"的承诺就永远没有牙。
    // 现在这条定时器是进程寿命的一部分：没 stop 就不退出，冒烟脚本立刻红。
  }

  return {
    runOnce,
    // 幂等：清空句柄再清一次不会抛。这里的 `runOnce` 是同步的（better-sqlite3 是同步驱动），
    // 单线程里 `stop()` 不可能打断一轮正在跑的清理，所以"等在途那一轮跑完"天然成立。
    stop: () => {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    },
  }
}
