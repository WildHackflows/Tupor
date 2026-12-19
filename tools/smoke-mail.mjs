#!/usr/bin/env node
// 服务端邮件提醒的端到端冒烟（P2 Task 15 / spec R-P2-9）。跑法：`npm run smoke:mail`
// （= `node --import tsx tools/smoke-mail.mjs` —— 它直接 import 服务器 TS 源码，必须挂 tsx 的 loader）。
//
// 判据只有一条是计划原文点名的：**本地假 SMTP 真收到那条含任务标题的 DATA**。为了不让这条判据
// 变成"跑了个空"，本工具一次跑完整条链：
//
//   真 SQLite 临时库（真迁移） → 到期 + channel='email' + delivered_at IS NULL 的行
//   → 调度器（真扫描、真写台账） → 注入的投递口 → **真 TCP 连接** → 本地假 SMTP（只认
//   EHLO / MAIL FROM / RCPT TO / DATA / QUIT 的极小服务） → 断言 DATA 正文里有任务标题、
//   收件人是用户邮箱、发件人是 SMTP_FROM，且 `delivered_at` 在发送成功之后才被写。
//
// 三条诚实边界（不许把未验伪装成已验）：
//
// 1. **`nodemailer` 不在依赖里**（本仓不引它，spec §10 第 5 格）。所以这里的投递口是**本工具自己写的
//    极简 SMTP 客户端**（同一份 `MailTransport` 端口契约），不是产品里 `mail-transport.ts` 的
//    nodemailer 适配。产品适配那一层要真发一封信才能验，需要 SMTP 凭证 —— 记在 §10 欠账。
//    本工具**顺带**用真的 `loadMailTransport()` 跑一遍本机现状：缺 nodemailer 时必须回 null
//    并打「没装 nodemailer，邮件通道关闭」（不是 ERR_MODULE_NOT_FOUND 崩进程）。装了 nodemailer
//    的机器会把这一格标成"环境已具备、本格跳过"，不假装跑过。
// 2. **只实现纯文本 SMTP、不实现 STARTTLS/AUTH**：假服务端只有那五个动词，所以注入的客户端也只能
//    说那五句。判据落在"信真的到了"这一层，不落在"TLS 握手成功"（那是 `nodemailer` + 真服务端的事）。
// 3. **"重启不重发"只在本进程里模拟**（换一个调度器实例 + 新投递口，读同一个库文件），不是真重启
//    进程；"真重启"由 `mail-reminder.test.ts` 的同一格逻辑 + `delivered_at` 的唯一台账语义兜底。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const fromServer = (rel) => new URL(`../apps/server/${rel}`, import.meta.url).href

/** 服务器源码：走 tsx 的 loader 才 import 得动。**裸 `node tools/smoke-mail.mjs` 也应当能跑**，
 *  所以没有 loader 时先自动用 `node --import tsx` 重新起一次自己（见 catch 分支）；再失败才大声退出。 */
let loadConfig, openDb, startMailReminderScheduler, loadMailTransport
try {
  ({ loadConfig } = await import(fromServer('src/config.js')))
  ;({ openDb } = await import(fromServer('src/db/connection.js')))
  ;({ startMailReminderScheduler } = await import(fromServer('src/services/mail-reminder-scheduler.js')))
  ;({ loadMailTransport } = await import(fromServer('src/services/mail-transport.js')))
} catch (e) {
  // 第一次进来没有 tsx loader：自动重起一次自己（`--import tsx` 是 devDependency，本仓都有）。
  // 用环境变量挡住无限重起；重起再失败才走下面那段"正确跑法"。
  if (process.env.TUPOR_SMOKE_MAIL_BOOTSTRAPPED !== '1') {
    console.log('· 没有 tsx loader：自动用 `node --import tsx tools/smoke-mail.mjs` 重新起一次')
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
      { stdio: 'inherit', env: { ...process.env, TUPOR_SMOKE_MAIL_BOOTSTRAPPED: '1' } },
    )
    if (child.status !== null) process.exit(child.status)
  }
  console.error([
    'smoke:mail 起不来：它要直接 import 服务器的 TS 源码，必须先挂上 tsx 的 loader。',
    '正确跑法是 `npm run smoke:mail`（= node --import tsx tools/smoke-mail.mjs）。',
    `底层错误：${String(e instanceof Error ? e.message : e)}`,
  ].join('\n'))
  process.exit(1)
}

const say = (line) => { console.log(line) }
const NOW = 1_700_000_000_000
const MIN = 60_000

/* ------------------------------------------------------------------ *
 * 本地假 SMTP：只认 EHLO / MAIL FROM / RCPT TO / DATA / QUIT
 * ------------------------------------------------------------------ */

function startFakeSmtp() {
  /** 每一封信的 DATA 原文（按到达顺序）。判据只读它，不读任何日志。 */
  const received = []
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8')
    socket.write('220 tupor-smoke ESMTP\r\n')
    let buffer = ''
    let inData = false
    let dataLines = []
    socket.on('data', (chunk) => {
      buffer += String(chunk)
      let idx
      while ((idx = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        if (inData) {
          if (line === '.') {
            inData = false
            received.push(dataLines.join('\r\n'))
            dataLines = []
            socket.write('250 OK queued\r\n')
          } else {
            dataLines.push(line)
          }
          continue
        }
        const upper = line.toUpperCase()
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) socket.write('250-tupor-smoke\r\n250 OK\r\n')
        else if (upper.startsWith('MAIL FROM')) socket.write('250 OK\r\n')
        else if (upper.startsWith('RCPT TO')) socket.write('250 OK\r\n')
        else if (upper === 'DATA') {
          inData = true
          dataLines = []
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n')
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n')
          socket.end()
        } else socket.write('250 OK\r\n')
      }
    })
    socket.on('error', () => {})
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, received })
    })
  })
}

/** 按行读 SMTP 应答：多行应答（`250-...\r\n250 ...`）合并成一条。 */
function replyQueue(socket) {
  let buffer = ''
  let lines = []
  const ready = []
  const waiters = []
  const flush = () => {
    while (ready.length > 0 && waiters.length > 0) waiters.shift()(ready.shift())
  }
  socket.setEncoding('utf8')
  socket.on('data', (chunk) => {
    buffer += String(chunk)
    let idx
    while ((idx = buffer.indexOf('\r\n')) !== -1) {
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      lines.push(line)
      // 应答最后一行是「三位码 + 空格」，续行是「三位码 + 连字符」。
      if (/^\d{3} /.test(line)) {
        ready.push(lines.join('\n'))
        lines = []
        flush()
      }
    }
  })
  return () => new Promise((resolve) => {
    if (ready.length > 0) resolve(ready.shift())
    else waiters.push(resolve)
  })
}

/**
 * 注入用的极简 SMTP 客户端（实现的是 `MailTransport` 那一个 `send(message)` 契约）。
 * 只做明文会话，够跟上面的假服务端把一封信走完 —— 见文件头边界 2。
 */
function createSmtpClientTransport({ host, port }) {
  return {
    send: async (message) => {
      const socket = net.connect({ host, port })
      const nextReply = replyQueue(socket)
      const expect = async (prefix) => {
        const reply = await nextReply()
        if (!reply.startsWith(prefix)) throw new Error(`假 SMTP 回了「${reply.replace(/\n/g, ' | ')}」，期望 ${prefix}`)
        return reply
      }
      try {
        await expect('220')
        socket.write('EHLO tupor-smoke\r\n')
        await expect('250')
        socket.write(`MAIL FROM:<${message.from}>\r\n`)
        await expect('250')
        socket.write(`RCPT TO:<${message.to}>\r\n`)
        await expect('250')
        socket.write('DATA\r\n')
        await expect('354')
        const body = [
          `From: ${message.from}`,
          `To: ${message.to}`,
          `Subject: ${message.subject}`,
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=UTF-8',
          '',
          message.text.replace(/\r?\n/g, '\r\n'),
        ].join('\r\n')
        socket.write(`${body}\r\n.\r\n`)
        await expect('250')
        socket.write('QUIT\r\n')
        await expect('221')
      } finally {
        socket.end()
      }
    },
  }
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

let fake = null
let db = null
let dir = null
let failed = false

const check = (ok, label) => {
  if (ok) say(`✓ ${label}`)
  else { failed = true; console.error(`✗ ${label}`) }
}

try {
  fake = await startFakeSmtp()
  say(`· 假 SMTP 已监听 127.0.0.1:${String(fake.port)}（只认 EHLO/MAIL FROM/RCPT TO/DATA/QUIT）`)

  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tupor-smoke-mail-'))
  db = openDb(path.join(dir, 'mail.sqlite'))
  const cfg = loadConfig({
    NODE_ENV: 'test', JWT_SECRET: 'z'.repeat(48), SSO_CLIENT_ID: 'c', SSO_CLIENT_SECRET: 's',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(fake.port), SMTP_FROM: 'tupor-smoke@example.test',
    MAIL_MAX_PER_USER_ROUND: '5',
  })
  assert.ok(cfg.smtp !== null, '前置：SMTP 配置应当解析成对象')

  // ① 本机现状：缺 nodemailer 时必须「中文提示 + 回 null」，不许 ERR_MODULE_NOT_FOUND 崩。
  {
    const warns = []
    const real = await loadMailTransport(cfg, { warn: (m) => { warns.push(m) }, error: () => {} })
    if (real === null) {
      check(warns.join('\n').includes('没装 nodemailer'), '缺 nodemailer：回 null 且打一句中文「没装 nodemailer，邮件通道关闭」（不崩）')
    } else {
      say('· 本机装了 nodemailer：缺失分支这一格跳过（本仓不把它放进依赖；装了也只用在这里作对照）')
    }
  }

  // ② 真库 + 真迁移：一个上海用户、一条到点的 email 提醒。
  db.prepare(`INSERT INTO users (id, username, email, role, timezone, created_at) VALUES ('smoke-u1','smoke-u1','smoke-u1@example.test','user','Asia/Shanghai',1)`).run()
  db.prepare(`INSERT INTO tasks (id, user_id, list_id, parent_id, title, note, due_at, all_day, priority, done_at,
                                sort_order, repeat_rule, repeat_from, rev, client_updated_at, updated_at,
                                deleted_at, effective_updated_at)
              VALUES ('smoke-t1','smoke-u1','smoke-list',NULL,'冒烟：买牛奶','',NULL,1,0,NULL,1,NULL,NULL,1,1,1,NULL,1)`).run()
  db.prepare(`INSERT INTO reminders (id, user_id, task_id, remind_at, delivered_at, channel,
                                     rev, client_updated_at, updated_at, deleted_at, effective_updated_at)
              VALUES ('smoke-r1','smoke-u1','smoke-t1',?,NULL,'email',1,1,1,NULL,1)`).run(NOW - MIN)

  const transport = createSmtpClientTransport({ host: '127.0.0.1', port: fake.port })
  const scheduler = startMailReminderScheduler(db, cfg, 0, { transport })
  const round = await scheduler.runOnce(NOW)
  scheduler.stop()

  assert.equal(round.sent, 1, `调度器应当报告发出 1 封，实际 ${String(round.sent)}`)

  // ③ 假 SMTP 真收到了那条 DATA（计划原文的判据）。
  assert.equal(fake.received.length, 1, `假 SMTP 应当收到 1 封信，实际 ${String(fake.received.length)} 封`)
  const wire = fake.received[0]
  check(wire.includes('冒烟：买牛奶'), '假 SMTP 的 DATA 里真有任务标题「冒烟：买牛奶」')
  check(wire.includes('Subject: [Tupor] 提醒：冒烟：买牛奶'), 'SMTP 报文带的 Subject 是那条提醒的标题')
  check(wire.includes('To: smoke-u1@example.test'), '收件人是 users.email 那一枚')
  check(wire.includes('From: tupor-smoke@example.test'), '发件人是配置里的 SMTP_FROM')

  // ④ 发送成功才写 delivered_at：库里那一刻就是 runOnce 的时刻接缝。
  const delivered = db.prepare(`SELECT delivered_at FROM reminders WHERE id = 'smoke-r1'`).get()?.delivered_at ?? null
  check(delivered === NOW, `发送成功之后 delivered_at == 本轮时刻（实际 ${String(delivered)}）`)

  // ⑤ 重启不重发：新调度器 + 新投递口，读同一个库文件。
  const transport2 = createSmtpClientTransport({ host: '127.0.0.1', port: fake.port })
  const scheduler2 = startMailReminderScheduler(db, cfg, 0, { transport: transport2 })
  const round2 = await scheduler2.runOnce(NOW + MIN)
  scheduler2.stop()
  check(round2.sent === 0 && fake.received.length === 1, '第二轮（模拟重启）一封都不重发：delivered_at 是唯一台账')

  if (failed) {
    console.error('\n❌ 邮件提醒冒烟失败（上面有 ✗ 的格子）')
    process.exitCode = 1
  } else {
    say(`\nOK  邮件提醒冒烟通过（1 封真走 SMTP 的 DATA、delivered_at=${String(delivered)}、第二轮 0 封重发）`)
  }
} catch (e) {
  console.error(`\n❌ 邮件提醒冒烟失败：${e instanceof Error ? e.stack ?? e.message : String(e)}`)
  process.exitCode = 1
} finally {
  try { db?.close() } catch { /* 关库失败不该盖住上面的判据 */ }
  if (dir !== null) fs.rmSync(dir, { recursive: true, force: true })
  if (fake !== null) await new Promise((resolve) => fake.server.close(resolve))
}
