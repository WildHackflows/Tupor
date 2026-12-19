import 'dotenv/config'
import { loadConfig } from './config.js'
import { openDb } from './db/connection.js'
import { createApp } from './app.js'
import { startTrashJanitor, type TrashJanitor } from './services/trash-janitor.js'
import { startReminderDispatcher, type ReminderDispatcher } from './services/reminder-dispatcher.js'
import { startMailReminderScheduler, type MailReminderScheduler } from './services/mail-reminder-scheduler.js'
import { startNtfyReminderScheduler, type NtfyReminderScheduler } from './services/ntfy-reminder-scheduler.js'
import { startUnifiedPushReminderScheduler, type UnifiedPushScheduler } from './services/unifiedpush-reminder-scheduler.js'

// 启动入口的接线顺序（R22 第 3 条 / R24-4）：读配置 → 开库（含迁移）→ 装配 express → 监听。
// 读不出配置就直接抛：错误消息本身就是中文界面文案，不吞、不改写。
const config = loadConfig()
const db = openDb(config.dbFile)
const app = createApp({ db, config })

/**
 * 端口被占用时 Node 只会抛一句英文 `EADDRINUSE` 堆栈，然后以非 0 退出 —— 运维现场读不懂。
 * 这里换成中文、点名是哪个端口、给出下一步（换端口或腾出端口），并以 1 退出，让容器编排判定为启动失败。
 * 处理器必须**在 listen 之前**挂好：`EADDRINUSE` 是在 `listen()` 的同一轮里排出去的，
 * 晚一行就变成一次未捕获的 'error' 事件（默认行为是直接把进程带走，连那句中文都打不出来）。
 */
const onStartupFailure = (e: Error): void => {
  console.error(
    `启动失败：无法监听端口 ${config.port}（原因：${e.message}）。` +
      '请确认该端口没有被其他进程占用，或用环境变量 PORT 换一个端口后重新启动',
  )
  db.close()
  process.exit(1)
}

const server = app.listen(config.port)
server.on('error', onStartupFailure)

/**
 * 回收站的清理器（Task 20 / spec §5「保留 30 天，之后由服务器定时任务物理清除」）。
 * 两条接线纪律：
 * - **在 `listening` 成功之后才启动**：端口被占用时上面那条失败路径会以 1 退出，
 *   那时候不该已经有一个定时器挂在事件循环上（它会把"进程立刻退出"变成"等一个没人收的定时器"）。
 * - **它的定时器故意不 `unref`**（理由写在 `services/trash-janitor.ts`）：这条定时器从此是进程寿命
 *   的一部分，于是下面 `shutdown` 里忘了 `janitor.stop()` 就会让进程退不出去 ——
 *   `tools/smoke-entry.mjs` 那句「优雅关闭之后进程应当自然退出 0」因此第一次有了牙。
 * 就绪日志排在它后面：`smoke-entry` 断的是输出的第一行就是"服务已启动"，启动清理器不许插队。
 */
let janitor: TrashJanitor | null = null
/**
 * 到期提醒的推送投递器（P3 批2 / spec §7.3）。与清理器同一条链、同一套纪律：
 * 监听成功之后才启动、`finishClose()` 里排在 `db.close()` **之前**停，定时器故意不 `unref()`
 * —— 于是"`stop()` 忘了写"这件事第一次变得可观测：`tools/smoke-entry.mjs` 那句
 * 「优雅关闭之后进程应当自然退出 0」会直接红（理由全文在 `services/reminder-dispatcher.ts` 文件头）。
 */
let dispatcher: ReminderDispatcher | null = null
/**
 * 服务端邮件提醒扫描器（P2 Task 15 / spec R-P2-9）。与上面两条同一条链、同一套纪律：
 * 监听成功之后才启动、`finishClose()` 里排在 `db.close()` **之前**停、定时器故意不 `unref()`。
 * 它比前两条多一重"旁路"属性：没配 SMTP 或没装可选的 `nodemailer` 时，第一轮会自己把通道停掉
 * （一句中文提示）—— 服务器照常跑，邮件通道不启用，**不崩**（spec §10 第 5 格）。
 */
let mailer: MailReminderScheduler | null = null
/** ntfy 发布器（2026-11-08）：与上面三条同一条链、同一套停机纪律。 */
let ntfy: NtfyReminderScheduler | null = null
/** UnifiedPush 投递器（2026-11-08）：与上面四条同一条链、同一套停机纪律。 */
let unifiedPush: UnifiedPushScheduler | null = null
server.once('listening', () => {
  // 监听成功之后这条就要退场（审查 M3）：否则运行期任何一次 server 'error'（套接字层故障、
  // 文件描述符耗尽那一类）都会被打成"无法监听端口…请换端口"并以 1 退出 ——
  // 把运维指到一个根本不存在的端口问题上，还顺手绕过优雅关闭。
  server.off('error', onStartupFailure)
  janitor = startTrashJanitor(db)
  // 反代跳数打在这一行里，是因为它的后果要到第一次 429 才看得见：运维设了 2 而进程用的是 1（打错字、
  // `.env` 没挂上）时，这一行是唯一当场说出来的地方（与 PORT 那条"设了不生效也不说"同一个口径）。
  console.log(`Tupor 服务已启动 http://localhost:${config.port}（${config.env}，反代跳数 ${String(config.trustProxyHops)}）`)
  // 投递器排在就绪日志**之后**启动：它第一轮可能打一句"推送未启用"（缺 VAPID，spec §7.5 要求
  // 不许假装能推），而 `smoke-entry` 断的是**输出的第一行**必须是那句"服务已启动"。
  dispatcher = startReminderDispatcher(db, config)
  // 邮件扫描器同样排在就绪日志**之后**启动：它第一轮可能打一句"邮件通道未启用"（缺 SMTP/nodemailer），
  // 而 `smoke-entry` 断的是**输出的第一行**必须是那句"服务已启动"。
  mailer = startMailReminderScheduler(db, config)
  // ntfy 同样排在就绪日志之后：未配置 topic 时它第一轮安静地回 disabled，不抢第一行。
  ntfy = startNtfyReminderScheduler(db, config)
  unifiedPush = startUnifiedPushReminderScheduler(db, config)
})

/**
 * 优雅关闭：先停止接受新连接并摘掉空闲的 keep-alive，等在途请求跑完，再关清理器与库句柄。
 * 不写 `process.exit(0)` —— 事件循环里没有东西了进程自然就以 0 退出，而 `process.exit` 会截断
 * 还在管道里的 stdout（那句"服务已关闭"可能根本打不出来）。
 *
 * 强制上界（README §9 第 6 条那条遗留的修法）：改之前只有 `close()` 的回调链，
 * 一个不结束的在途请求（或一条半写的连接）会把关闭**无限期**占住，而 docker 与 systemd 各自的
 * 宽限期（10s / 90s）行为不同 —— 现场是"SIGTERM 之后进程还在，谁也不知道它在等什么"。
 */
const FORCE_CLOSE_MS = 8_000

let closing = false
let closed = false

/** 收尾只走这一份：`close()` 的正常回调与强制超时谁先到算谁，第二次进来什么都不做。 */
const finishClose = (why: string): void => {
  if (closed) return
  closed = true
  // 清理器必须排在关库**之前**（R30-2，这个承诺从 Task 16 起就一直写在注释里）：
  // 反过来的话，下一轮定时器会在已关闭的句柄上跑 `DELETE`，现场表现是关闭日志里多一条
  // "The database connection is not open"，而清理到底有没有做完没人知道（`stop()` 是幂等的，
  // 在途那一轮因为是同步驱动所以要么跑完要么没开始 —— 不存在"删一半"的中间态）。
  janitor?.stop()
  // 投递器同样排在关库**之前**：它的 `stop()` 之后还可能有一条在途 `POST <endpoint>` 没回来，
  // 而那一发回来后要写台账 —— 所以 `reminder-dispatcher.ts` 里停机之后的台账写入被整体跳过
  // （宁可少记一条 `sent_at`，也不在已经关闭的句柄上写、把关闭日志变成一串 "database is not open"）。
  dispatcher?.stop()
  // 邮件扫描器也必须排在关库之前：它的 `stop()` 之后可能还有一条在途 `sendMail` 没回来，
  // 而那一发回来后要写 `delivered_at` —— `mail-reminder-scheduler.ts` 里停机之后的台账写入被整体跳过
  // （宁可少记一条，也不在已经关闭的句柄上写）。
  mailer?.stop()
  ntfy?.stop()
  unifiedPush?.stop()
  db.close()
  console.log(`服务已关闭（${why}）`)
}

const shutdown = (signal: string): void => {
  if (closing) return
  closing = true
  console.log(`收到 ${signal}，正在关闭服务（停止接受新连接，等待在途请求完成）…`)
  // 空闲的 keep-alive 连接：Node 18 起 `close()` 自己也会收它们（实测摘掉下面这句，
  // `smoke-entry` 那一格仍是毫秒级断开），所以这一句是**把意图写明**，不靠版本行为。
  server.closeIdleConnections()
  const timer = setTimeout(() => {
    console.warn(`关闭超过 ${String(FORCE_CLOSE_MS)}ms 仍有请求没跑完，强制断开剩余连接（那些请求会以连接中断结束）`)
    server.closeAllConnections()
    finishClose('强制超时')
  }, FORCE_CLOSE_MS)
  // 这只定时器必须 `unref`：它不该变成"事件循环里没人收的东西"。正常路径上 `close()` 的回调会先
  // 清掉它，而清了之后循环就该空了、进程自然以 0 退出 —— `smoke-entry` 断的正是这一句（改之前
  // 那句"进程自然退出"量的其实是 janitor 那条故意不 unref 的定时器，见上面的 R30-2 注释）。
  timer.unref()
  server.close(() => {
    clearTimeout(timer)
    finishClose('在途请求已跑完')
  })
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => shutdown(signal))
