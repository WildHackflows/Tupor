#!/usr/bin/env node
// Web Push 的端到端冒烟（P3 批2 / spec §7.5、计划 R-P3-P）。跑法：`npm run smoke:push`
// （= `node --import tsx tools/smoke-push.mjs` —— 本工具**必须**带 tsx 的 TS loader 起来，
//  因为它直接 import 服务器源码与 `test/helpers/mock-auth-center.ts`；这是仓库里第一把
//  需要 TS 运行时的 tools/ 工具，理由写在下面第 ① 条。）
//
// 它证明的是这条链上**唯一没人肉眼看得见的部分**：服务器真的发出去了、订阅方真的解得开。
//
// ① 起的是**真服务器**：`createApp` + 真 `better-sqlite3`（一次性临时 DATA_DIR）+ 向系统要的空闲端口
//    （`tools/free-port.mjs`），认证走真 HTTP 打到 `startMockAuthCenter`（与 e2e 栈同一个来源，
//    不再抄一份 mock）。入口那一层（就绪日志 / SIGINT / 端口占用）不归本工具，那是 `smoke:entry`。
// ② 假 endpoint 是**明文 http 的回环地址**。`web-push` 的 `sendNotification()` 对 `http://` endpoint
//    会直接 EPROTO（它只会拿 https 通道连），所以 2c 落地的通道走的是 `generateRequestDetails()` +
//    我们自己 `fetch` 那条路（见 `apps/server/src/routes/push.ts` 与 `push/channels.ts` 的注释）。
//    生产 endpoint 永远是 https，所以这是**夹具约束**，不是产品约束。
// ③ **独立解密**：明文是用 `node:crypto` 按 RFC 8291 §3.4 + RFC 8188 另解一遍得到的，
//    不是拿 `http_ece.decrypt()` 解 `web-push` 的产物 —— 后者只证明"同一个实现自洽"，
//    证明不了浏览器收得到。两个坑实测过、也确实会骗人，本文件按正确的形状写死：
//      · 载荷头是 `salt(16) | rs(4, 大端) | keyid_len(1) | keyid(65)`。把 `rs` 当**一个字节**读
//        会一路解到 GCM 报 `unable to authenticate data`，看着像密钥推错，其实偏移错。
//      · 最后一块的明文尾部是定界符 `0x02` **加补零**，不是"砍掉最后一个字节"。
// ④ 台账与开关的真值由本工具直接读库（`push_outbox` / `push_subscriptions` / `users`），
//    不看服务器打了什么日志 —— 日志会变，那两张表是 R-P3-5 承诺的唯一记录点。
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { freePort } from './free-port.mjs'
import { generateVapidPair } from './make-vapid.mjs'

const fromServer = (rel) => new URL(`../apps/server/${rel}`, import.meta.url).href

/** 服务器源码与 mock 认证中心：走 tsx 的 loader 才 import 得动（缺了它下面第一条就会抛）。 */
let loadConfig, openDb, createApp, startReminderDispatcher, DISPATCH_LOOKBACK_MS, startMockAuthCenter, uuidv7
try {
  ({ loadConfig } = await import(fromServer('src/config.js')))
  ;({ openDb } = await import(fromServer('src/db/connection.js')))
  ;({ createApp } = await import(fromServer('src/app.js')))
  ;({ startReminderDispatcher, DISPATCH_LOOKBACK_MS } = await import(fromServer('src/services/reminder-dispatcher.js')))
  ;({ startMockAuthCenter } = await import(fromServer('test/helpers/mock-auth-center.js')))
  ;({ uuidv7 } = await import(new URL('../packages/core/src/index.js', import.meta.url).href))
} catch (e) {
  console.error([
    'smoke:push 起不来：它要直接 import 服务器的 TS 源码，必须先挂上 tsx 的 loader。',
    '正确跑法是 `npm run smoke:push`（= node --import tsx tools/smoke-push.mjs），不是 `node tools/smoke-push.mjs`。',
    `底层错误：${String(e instanceof Error ? e.message : e)}`,
  ].join('\n'))
  process.exit(1)
}

const say = (line) => { console.log(line) }
const MINUTE = 60_000
const HOUR = 3_600_000

/* ------------------------------------------------------------------ *
 * RFC 8291 / 8188 的独立解密（只看 node:crypto）
 * ------------------------------------------------------------------ */

const hkdfExtract = (salt, ikm) => crypto.createHmac('sha256', salt).update(ikm).digest()

/** RFC 5869 的 HKDF-Expand：T(i) = HMAC(PRK, T(i-1) || info || i)。`info` 里**不含**长度字节（见下）。 */
function hkdfExpand(prk, info, length) {
  const blocks = []
  let previous = Buffer.alloc(0)
  for (let counter = 1; previous.length < length; counter += 1) {
    previous = crypto.createHmac('sha256', prk).update(Buffer.concat([previous, Buffer.from(info, 'ascii'), Buffer.from([counter])])).digest()
    blocks.push(previous)
  }
  return Buffer.concat(blocks).subarray(0, length)
}

/**
 * 解开一发 `aes128gcm` 的推送体，返回明文 Buffer。
 * 参数里给的是**订阅方**那一对着：`uaPrivate` 只有我们（假订阅方）知道，服务器拿的是公钥 ——
 * 所以解得开就恰好证明"发给这条订阅的消息只有这条订阅能读"。
 *
 * @param {{ body: Buffer, uaPrivate: Buffer, uaPublic: Buffer, authSecret: Buffer }} input
 */
function decryptAes128Gcm({ body, uaPrivate, uaPublic, authSecret }) {
  assert.ok(body.length > 21, `载荷比 RFC 8188 的头还短：${String(body.length)} 字节`)
  const salt = body.subarray(0, 16)
  // `rs` 是 **4 字节大端**（这就是那个"读一个字节会骗人"的偏移）。
  const recordSize = body.readUInt32BE(16)
  const keyIdLength = body[20]
  const asPublic = body.subarray(21, 21 + keyIdLength)
  const cipher = body.subarray(21 + keyIdLength)
  assert.equal(recordSize, 4096, `rs 读到的是 ${String(recordSize)}：如果它是个莫名其妙的数，八成是把 4 字节读成了 1 字节`)
  assert.equal(keyIdLength, 65, `keyid_len 应当是 65（未压缩 P-256 点），读到 ${String(keyIdLength)}`)
  assert.equal(asPublic[0], 0x04, 'keyid 首字节不是 0x04：那不该是压缩点')
  assert.equal(cipher.length > 16, true, '密文比 GCM 的 16 字节 tag 还短')

  const ecdh = crypto.createECDH('prime256v1')
  ecdh.setPrivateKey(uaPrivate)
  const ecdhSecret = ecdh.computeSecret(asPublic)

  /*
   * RFC 8291 §3.4 的 IKM 那一层 + RFC 8188 §3.2 的 CEK/NONCE 那一层。两处**照浏览器实际会算的形状**写，
   * 与计划 R-P3-P 第 4 条的字面写法不同，差别是这台机器量出来的（`.probe` 一次性穷举过 16 组，只有这一组解得开）：
   *   · `info` 里不带那个"长度字节"——RFC 8291 的伪码把 `kdf_key_length` 也写进了 key_info，
   *     但各家实现（含 Firefox 那套 ece）按 RFC 5869 的原样展开，长度只在输出侧切；
   *   · nonce 的标签是 `"Content-Encoding: nonce\0"`（RFC 8188 §3.2 那一族），
   *     **不是**计划里写的 `"Content-Type: application/octet-stream\0"`。
   * 判据不变：**解得开服务器发的那一发、且只有这条订阅解得开**才算通；标签按线上形状订正，见 2d 报告。
   */
  const prk = hkdfExtract(authSecret, ecdhSecret)
  const ikm = hkdfExpand(prk, Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), uaPublic, asPublic]), 32)
  const prk2 = hkdfExtract(salt, ikm)
  const cek = hkdfExpand(prk2, 'Content-Encoding: aes128gcm\0', 16)
  const nonce = hkdfExpand(prk2, 'Content-Encoding: nonce\0', 12)

  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(cipher.subarray(cipher.length - 16))
  const plain = Buffer.concat([decipher.update(cipher.subarray(0, cipher.length - 16)), decipher.final()])

  // 尾部：**先剥掉补零的那些 0x00**，再要求剥到的那一个字节是定界符 0x02。
  // 写成 `plain.subarray(0, -1)` 的那种"砍掉最后一个字节"在这里会得到一个多出来的 0x00，
  // 于是 JSON.parse 当场炸 —— 这一格的存在理由就是这个。
  let end = plain.length
  while (end > 0 && plain[end - 1] === 0x00) end -= 1
  const delimiter = end > 0 ? plain[end - 1] : -1
  assert.equal(delimiter, 0x02, `末块定界符应当是 0x02（单块消息），实际尾部字节是 ${String(delimiter)}；补零是从这里往回剥的`)
  return plain.subarray(0, end - 1)
}

/* ------------------------------------------------------------------ *
 * VAPID 那头：JWT 拆开验签（ES256），不用任何第三方 JWT 库
 * ------------------------------------------------------------------ */

/** JWS 的 `r‖s`（各 32 字节）→ DER `SEQUENCE{INTEGER,INTEGER}`：Node 的 `verify` 只吃 DER。 */
function joseSignatureToDer(signature) {
  const half = signature.length / 2
  const integer = (bytes) => {
    let at = 0
    while (at < bytes.length - 1 && bytes[at] === 0x00) at += 1
    const body = bytes.subarray(at)
    const highBit = body[0] >= 0x80
    return Buffer.concat([Buffer.from([0x02, body.length + (highBit ? 1 : 0), ...(highBit ? [0x00] : [])]), body])
  }
  const r = integer(signature.subarray(0, half))
  const s = integer(signature.subarray(half))
  return Buffer.concat([Buffer.from([0x30, r.length + s.length]), r, s])
}

/**
 * 验 `Authorization: vapid t=<JWT>, k=<base64url 65 字节公钥>`。
 * 三件事一起断：算法是 ES256、`aud` 等于 endpoint 的 **origin**（不是整条 URL —— 那条正是
 * "订阅地址被换走就拒发"的落点，R-P3-P）、签名用**本站那枚公钥**验得过。
 */
function verifyVapidAuthorization(authorization, { endpointOrigin, publicKey, subject }) {
  const match = /^vapid\s+t=([^,\s]+)\s*,\s*k=(\S+)/i.exec(String(authorization))
  assert.ok(match, `Authorization 不是 \`vapid t=<JWT>, k=<公钥>\` 的形状：${String(authorization).slice(0, 80)}`)
  const [, jwt, k] = match
  const [headerPart, claimsPart, signaturePart] = String(jwt).split('.')
  assert.ok(headerPart && claimsPart && signaturePart, 'VAPID JWT 不是三段式')
  const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'))
  const claims = JSON.parse(Buffer.from(claimsPart, 'base64url').toString('utf8'))
  assert.equal(header.alg, 'ES256', `VAPID JWT 的 alg 是 ${String(header.alg)}，只认 ES256`)
  assert.equal(claims.aud, endpointOrigin, `claims.aud 应当是 endpoint 的 origin ${endpointOrigin}，实际 ${String(claims.aud)}`)
  assert.equal(claims.sub, subject, `claims.sub 应当是 VAPID_SUBJECT（${subject}），实际 ${String(claims.sub)}`)
  assert.equal(claims.exp > Math.floor(Date.now() / 1000), true, 'VAPID JWT 已经过期或没带 exp')
  assert.equal(k, publicKey, 'k= 交回来的公钥不是本站那一枚：签名与钥匙对不上，推送服务会安静地丢掉整条消息')

  const point = Buffer.from(String(k), 'base64url')
  const key = crypto.createPublicKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33, 65).toString('base64url') },
  })
  const signed = crypto.verify('sha256', Buffer.from(`${headerPart}.${claimsPart}`, 'ascii'), key,
    joseSignatureToDer(Buffer.from(String(signaturePart), 'base64url')))
  assert.equal(signed, true, 'VAPID JWT 的签名验不过：这一发在推送服务那一头就是伪造')
  return { header, claims }
}

/* ------------------------------------------------------------------ *
 * 假 endpoint：把收到的请求原样记下来，按路径决定回 201 还是 410
 * ------------------------------------------------------------------ */

function startFakeEndpoint(port) {
  const received = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => { chunks.push(chunk) })
    req.on('end', () => {
      received.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body: Buffer.concat(chunks) })
      const gone = (req.url ?? '').startsWith('/gone')
      res.writeHead(gone ? 410 : 201, { 'content-type': 'text/plain' })
      res.end(gone ? 'gone' : 'accepted')
    })
  })
  return {
    received,
    listen: () => new Promise((resolve) => { server.listen(port, '127.0.0.1', resolve) }),
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }),
  }
}

/* ------------------------------------------------------------------ *
 * 正文
 * ------------------------------------------------------------------ */

const appPort = await freePort()
const endpointPort = await freePort()
const vapid = generateVapidPair('mailto:smoke-push@tupor.test')
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tupor-smoke-push-'))
const ALICE = '101'

/** 订阅方那对 P-256：私钥只有本工具知道，公钥与 auth 上报给服务器（也就是浏览器手上那两枚凭据）。 */
const subscriber = crypto.createECDH('prime256v1')
subscriber.generateKeys()
const uaPublic = subscriber.getPublicKey()
const uaPrivate = subscriber.getPrivateKey()
const authSecret = crypto.randomBytes(16)
const p256dh = uaPublic.toString('base64url')
const auth = authSecret.toString('base64url')

const endpointOf = (name) => `http://127.0.0.1:${String(endpointPort)}/${name}`

let db = null
let httpServer = null
let mock = null
let dispatcher = null
let fake = null
let closed = false

const cleanup = async () => {
  if (closed) return
  closed = true
  dispatcher?.stop()
  if (httpServer !== null) await new Promise((resolve) => { httpServer.closeAllConnections(); httpServer.close(resolve) })
  if (mock !== null) await mock.close()
  if (fake !== null) await fake.close()
  db?.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
}

/** 带着 cookie 打真 HTTP：这一层不发 token，会话全靠那两枚 cookie（与浏览器一模一样）。 */
let cookie = ''
async function call(method, path, body) {
  const res = await fetch(`http://127.0.0.1:${String(appPort)}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie === '' ? {} : { cookie }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  for (const line of res.headers.getSetCookie?.() ?? []) {
    const [pair = ''] = line.split(';')
    if (pair.includes('=')) cookie = cookie === '' ? pair : `${cookie}; ${pair}`
  }
  return { status: res.status, body: await res.json().catch(() => null) }
}

const countWhere = (sql) => db.prepare(sql).get().c

try {
  /* 0. 起假 endpoint、mock 认证中心、真服务器 */
  fake = startFakeEndpoint(endpointPort)
  await fake.listen()
  mock = await startMockAuthCenter({ clientId: 'tupor-dev', clientSecret: 'test-secret' })
  db = openDb(path.join(dataDir, 'tupor.sqlite'))
  const config = loadConfig({
    NODE_ENV: 'test', PORT: String(appPort), DATA_DIR: dataDir,
    JWT_SECRET: 'p'.repeat(48), SSO_BASE_URL: mock.url, SSO_CLIENT_ID: 'tupor-dev', SSO_CLIENT_SECRET: 'test-secret',
    WEB_DIST_DIR: path.join(dataDir, 'no-dist'),
    VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: vapid.subject,
  })
  assert.ok(config.vapid !== null, 'config.vapid 是 null：三枚 VAPID 键没被 config 认下来，后面每一发都会静默不成立')
  assert.equal(config.vapid.publicKey, vapid.publicKey, 'config 读回来的公钥与工具手上那枚不是同一份')
  assert.equal(config.vapid.privateKey, vapid.privateKey, 'config 读回来的私钥与工具手上那枚不是同一份（裸 d 那一形态没对上）')
  assert.equal(config.env, 'test', '前置：这一台必须是 test —— 生产那一支不受理 http 回环的 endpoint')
  httpServer = createApp({ db, config }).listen(appPort, '127.0.0.1')
  await new Promise((resolve) => { httpServer.once('listening', resolve) })

  const health = await call('GET', '/api/health')
  assert.equal(health.status, 200, `/api/health 不是 200：${JSON.stringify(health.body)}`)
  say(`① 真服务器已就绪（127.0.0.1:${appPort}，DATA_DIR 是一次性临时目录），假 endpoint 在 ${endpointOf('ok')}`)

  /* 1. mock 认证中心登录（真 HTTP 打过去，走的是 sso/exchange 那条生产路径） */
  const login = await call('POST', '/api/sso/exchange', { code: mock.codeFor('u_alice'), platform: 'web' })
  assert.equal(login.status, 200, `登录没成：${JSON.stringify(login.body)}`)
  assert.notEqual(cookie.indexOf('tupor_at='), -1, `登录之后 cookie jar 里没有 tupor_at：${cookie}`)
  assert.equal(db.prepare('SELECT COUNT(*) c FROM users WHERE id = ?').get(ALICE).c, 1, '登录没有把账号落进真库')

  /* 2. 总开关：`push_opt_in` 的缺省是 **0**，所以这一发 PATCH 是"真的开了推送"的那一步 */
  const arm = await call('PATCH', '/api/me', { push_opt_in: true })
  assert.equal(arm.status, 200, `打开总开关失败：${JSON.stringify(arm.body)}`)
  assert.equal(arm.body.push_opt_in, true, '服务器回声的不是 true')
  assert.equal(countWhere(`SELECT COUNT(*) c FROM users WHERE id = '${ALICE}' AND push_opt_in = 1`), 1, '库里的 push_opt_in 没被写成 1')
  say('② 已登录并打开账号总开关（push_opt_in=1；库里缺省是 0，这一格不成立时整套推送一条都不发）')

  /* 3. 订阅一条本地假 endpoint（`endpointRejection` 在 test 环境收 http 回环，生产不收） */
  const goodEndpoint = endpointOf('ok')
  const subscribed = await call('POST', '/api/push/subscribe', { endpoint: goodEndpoint, keys: { p256dh, auth } })
  assert.equal(subscribed.status, 200, `订阅没被受理：${JSON.stringify(subscribed.body)}`)
  assert.equal(countWhere(`SELECT COUNT(*) c FROM push_subscriptions WHERE endpoint = '${goodEndpoint}'`), 1, '订阅没有落库')
  say(`③ 已订阅假 endpoint（p256dh ${uaPublic.length} 字节未压缩点 / auth 16 字节）`)

  /* 4. 造一条 `channel='push'` 且落在窗口内的到期提醒：走真 /api/sync/push，不开后门 */
  const now = Date.now()
  const taskRow = (title, id = uuidv7()) => ({
    table: 'tasks',
    row: {
      id, user_id: ALICE, list_id: uuidv7(), parent_id: null, title, note: '', due_at: null,
      all_day: true, priority: 0, done_at: null, sort_order: 1024, repeat_rule: null, repeat_from: null,
      rev: 0, client_updated_at: now, updated_at: now, deleted_at: null,
    },
    id,
  })
  const reminderRow = (taskId, remindAt, id = uuidv7()) => ({
    table: 'reminders',
    row: {
      id, user_id: ALICE, task_id: taskId, remind_at: remindAt, delivered_at: null, channel: 'push',
      rev: 0, client_updated_at: now, updated_at: now, deleted_at: null,
    },
    id,
  })
  const dueTaskId = uuidv7()
  const dueTask = taskRow('买牛奶', dueTaskId)
  const dueReminder = reminderRow(dueTaskId, now - 60_000)
  const seeded = await call('POST', '/api/sync/push', { rows: [{ table: dueTask.table, row: dueTask.row }, { table: dueReminder.table, row: dueReminder.row }] })
  assert.equal(seeded.status, 200, `种提醒失败：${JSON.stringify(seeded.body)}`)
  assert.equal(seeded.body.accepted.length, 2, `应当受理两行：${JSON.stringify(seeded.body)}`)
  assert.equal(seeded.body.rejected.length, 0, `不该有被拒的行：${JSON.stringify(seeded.body.rejected)}`)
  say(`④ 已造出一条到期提醒（remind_at = now-60s，窗口是 10 分钟：${DISPATCH_LOOKBACK_MS / 60_000} 分钟）`)

  /* 5. 跑一趟 dispatcher（`intervalMs=0` 那一把钥匙：只跑一轮，不留定时器） */
  const enabled = (await import(fromServer('src/push/channels.js'))).enabledChannels(config)
  assert.deepEqual(enabled.map((c) => c.name), ['webpush'], '启用名单里只该有 webpush：厂商 Kit 一个都不接（R-P3-6），vendor-kit 的 isEnabled 恒假')
  dispatcher = startReminderDispatcher(db, config, 0)
  const round = await dispatcher.runOnce(now)
  assert.equal(round.candidates, 1, `这一轮该出队 1 条，实际 ${String(round.candidates)}`)
  assert.equal(round.sent, 1, `该发出 1 发，实际 sent=${String(round.sent)} retry=${String(round.retry)} gone=${String(round.gone)} noChannel=${String(round.noChannel)}`)
  assert.equal(fake.received.length, 1, `假 endpoint 该收到 1 发，实际 ${String(fake.received.length)} 发`)
  say('⑤ dispatcher 跑了一轮：candidates=1、sent=1、假 endpoint 收到 1 发')

  /* 6. 那一发的头与体 */
  const wire = fake.received[0]
  assert.equal(wire.method, 'POST', '推送不是 POST')
  assert.equal(wire.headers['content-encoding'], 'aes128gcm',
    `Content-Encoding 是 ${String(wire.headers['content-encoding'])}：spec §7.5 只认 aes128gcm，aesgcm 那一套已被现代浏览器淘汰`)
  assert.equal(wire.headers['content-type'], 'application/octet-stream', `content-type 是 ${String(wire.headers['content-type'])}`)
  assert.equal(wire.headers.ttl, '3600', `TTL 头不是我们设的那一个（${String(wire.headers.ttl)}）：消息存活时间是通道层写的`)
  assert.equal(wire.headers.topic, dueTaskId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32), `Topic 头不对：${String(wire.headers.topic)}`)
  assert.equal(wire.headers['urgency'], 'normal', `Urgency 头是 ${String(wire.headers['urgency'])}：通道层写的是 normal（R-P3-P 第 3 条：只断我们真设过的那几个头）`)
  say(`⑥ 收到的头：Content-Encoding=${wire.headers['content-encoding']} / TTL=${wire.headers.ttl} / Urgency=${wire.headers.urgency} / Topic=${String(wire.headers.topic)}`)

  const plain = decryptAes128Gcm({ body: wire.body, uaPrivate, uaPublic, authSecret })
  const payload = JSON.parse(plain.toString('utf8'))
  assert.deepEqual(payload, {
    title: '买牛奶',
    body: '到期提醒',
    url: `/task/${dueTaskId}`,
    tag: `tupor-${dueTaskId}`,
    channel: 'push',
    silent_if_focused: true,
    deep: `/task/${dueTaskId}`,
  }, `独立解出来的明文与服务器该发的那一份不一致：${plain.toString('utf8')}`)
  say(`⑦ 用订阅方密钥**独立**解出明文（RFC 8291 §3.4 + RFC 8188，只用 node:crypto）：${JSON.stringify(payload.title)} / tag=${payload.tag}`)

  verifyVapidAuthorization(wire.headers.authorization, {
    endpointOrigin: new URL(goodEndpoint).origin, publicKey: vapid.publicKey, subject: vapid.subject,
  })
  say('⑧ VAPID 验签通过：alg=ES256、claims.aud == endpoint 的 origin、k= 是本站公钥、签名用那枚公钥验得过')

  /* 7. 去重：同一轮再跑一遍不许产生第二条 outbox、也不许再打一发 */
  const again = await dispatcher.runOnce(now + 60_000)
  assert.equal(again.candidates, 0, `第二轮该连出队都不出（台账有 sent_at 就不是候选），实际 ${String(again.candidates)}`)
  assert.equal(fake.received.length, 1, `第二轮又打了一发：用户会每分钟收到一次"买牛奶"`)
  assert.equal(countWhere('SELECT COUNT(*) c FROM push_outbox'), 1, '台账长出了第二行：唯一索引 (user_id, task_id, remind_at, channel) 没起作用')
  say('⑨ 去重成立：第二趟不出队、不打第二发、台账仍只有一行')

  /* 8. 迟到超过窗口的那一条不发 */
  const lateTask = taskRow('两小时前的买牛奶', uuidv7())
  const lateReminder = reminderRow(lateTask.id, now - DISPATCH_LOOKBACK_MS - HOUR)
  const late = await call('POST', '/api/sync/push', { rows: [{ table: lateTask.table, row: lateTask.row }, { table: lateReminder.table, row: lateReminder.row }] })
  assert.equal(late.status, 200, `种那条迟到的提醒没成：${JSON.stringify(late.body)}`)
  const lateRound = await dispatcher.runOnce(now)
  assert.equal(lateRound.candidates, 0, `迟到 ${String(Math.round((DISPATCH_LOOKBACK_MS + HOUR) / 60_000))} 分钟的那一条也出队了（窗口那一格被摘掉就是这一句红）`)
  assert.equal(fake.received.length, 1, '迟到的那条真打出去了')
  say(`⑩ 迟到超过窗口的提醒不发（remind_at = now-${String(Math.round((DISPATCH_LOOKBACK_MS + HOUR) / MINUTE))} 分钟），一条都没出队`)

  /* 9. 总开关关掉之后一条都不发（变异 M2 的靶子），并有阳性对照 */
  const off = await call('PATCH', '/api/me', { push_opt_in: false })
  assert.equal(off.status, 200, `关总开关没成：${JSON.stringify(off.body)}`)
  const freshTask = taskRow('关了之后新建的', uuidv7())
  const freshReminder = reminderRow(freshTask.id, now - 90_000)
  assert.equal((await call('POST', '/api/sync/push', { rows: [{ table: freshTask.table, row: freshTask.row }, { table: freshReminder.table, row: freshReminder.row }] })).status, 200)
  const offRound = await dispatcher.runOnce(now)
  assert.equal(offRound.candidates, 0, 'push_opt_in=0 之后仍然出队了：关掉通知的人照样被打')
  assert.equal(fake.received.length, 1, '关掉之后还发出去了')
  assert.equal(countWhere(`SELECT COUNT(*) c FROM push_outbox WHERE task_id = '${freshTask.id}'`), 0, '没出队也不许留台账')
  // 阳性对照：开关打开就该发得出去 —— 否则上面那三条可能是"整条链本来就不通"的假绿。
  assert.equal((await call('PATCH', '/api/me', { push_opt_in: true })).status, 200)
  const onRound = await dispatcher.runOnce(now)
  assert.equal(onRound.sent, 1, '阳性对照红：开关打开都发不出去，那上面那三条"没发"就没有意义')
  assert.equal(fake.received.length, 2, '阳性对照：第二发要真打到假 endpoint 上')
  say('⑪ 总开关关掉时一条都不发（也不留台账），打开就发得出去（阳性对照）')

  /* 10. 假 endpoint 回 410 时**那一条**订阅被删（同一账号另有一条活订阅同时在场，所以这一格还顺带证明
   *     删除是按 endpoint 落点、不是按账号扫。台账里"410 不写 sent_at"那一格由
   *     `push-dispatcher.test.ts` 钉，这里两条订阅混在一行台账上量不出来，不重复断。 */
  const deadEndpoint = endpointOf('gone')
  assert.equal((await call('POST', '/api/push/subscribe', { endpoint: deadEndpoint, keys: { p256dh, auth } })).status, 200)
  const deadTask = taskRow('发给死订阅', uuidv7())
  const deadReminder = reminderRow(deadTask.id, now - 120_000)
  assert.equal((await call('POST', '/api/sync/push', { rows: [{ table: deadTask.table, row: deadTask.row }, { table: deadReminder.table, row: deadReminder.row }] })).status, 200)
  const deadRound = await dispatcher.runOnce(now)
  assert.deepEqual([deadRound.sent, deadRound.gone], [1, 1],
    `这一条提醒该对两条订阅各打一发（活的那发 201、死的那发 410）：实际 sent=${String(deadRound.sent)} gone=${String(deadRound.gone)}`)
  assert.equal(countWhere(`SELECT COUNT(*) c FROM push_subscriptions WHERE endpoint = '${deadEndpoint}'`), 0,
    '410 之后那条订阅还在库里：等于拿别人的推送服务当靶子（spec §7.2）')
  assert.equal(countWhere(`SELECT COUNT(*) c FROM push_subscriptions WHERE endpoint = '${goodEndpoint}'`), 1,
    '活订阅不该被别人的那一发 410 连带删掉（删除按 endpoint 落点，不是按账号扫）')
  const deadRow = db.prepare('SELECT sent_at s, attempts a, last_error e FROM push_outbox WHERE task_id = ?').get(deadTask.id)
  assert.ok(Number(deadRow.a) >= 1, `410 那一发要占一次 attempts（台账是"发没发过"的唯一记录点），实际 ${String(deadRow.a)}`)
  assert.match(String(deadRow.e), /失效/u, `留下的痕要中文并且说清是订阅失效，实际：${String(deadRow.e)}`)
  say('⑫ 假 endpoint 回 410 → 只删那一条订阅、活订阅不受牵连、台账留下中文的失效痕')

  /* 11. 没配 VAPID 时不许假装能推（spec §7.5） */
  const bareConfig = loadConfig({
    NODE_ENV: 'test', DATA_DIR: dataDir, JWT_SECRET: 'p'.repeat(48),
    SSO_CLIENT_ID: 'c', SSO_CLIENT_SECRET: 's',
  })
  assert.equal(bareConfig.vapid, null, '一个 VAPID 键都没设时 config 该给出 null')
  assert.deepEqual((await import(fromServer('src/push/channels.js'))).enabledChannels(bareConfig).map((c) => c.name), [],
    '没配 VAPID 却还有启用通道 = 假装能推')
  say('⑬ 没配 VAPID 的同一份库上启用名单是空的（缺私钥就不发，也不假装发过）')

  await cleanup()
  say('OK  Web Push 冒烟通过（真服务器 + 真 SQLite + 假 endpoint：独立解出明文且是 aes128gcm、VAPID 验签、台账去重、开关与窗口与 410 与无 VAPID 各按预期）')
} catch (e) {
  await cleanup()
  console.error(`smoke:push 红在：${String(e instanceof Error ? e.message : e)}`)
  process.exitCode = 1
  throw e
}
