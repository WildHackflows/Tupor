#!/usr/bin/env node
// VAPID 密钥对生成器（P3 批2 / spec §7.5）。只用 `node:crypto`，不引任何第三方库。
//
// 为什么要有这把工具，而不是让运维去搜"怎么生成 web push 密钥"：实测 `web-push` 的 VAPID 签名
// **只认 decoded 长度 32 的裸私钥**，喂 PKCS#8 DER 得到的是
// `Vapid private key should be 32 bytes long when decoded` —— 而那句错要到第一次真投递时才冒出来，
// 现场只看到"推送就是不响"。也就是说**输出错的形态会让整套推送静默失效**。
// 所以本工具把"什么算一对可用的键"写成断言，自己先验一遍再交出去：
//
//  1. 公钥是 65 字节的**未压缩** P-256 点且首字节 `0x04`（压缩点 33 字节那一档服务器会拒收订阅）；
//  2. 私钥 base64url 折出来恰好 32 字节（就是库能吃下去的那一枚）；
//  3. 两枚**确实配对**：拿私钥做曲线标量乘法重新算一遍公钥，逐字节比回去
//     —— 这一步防的是"贴错了半套"：公钥来自另一对密钥时签出的 JWT `aud` 对得上、签名验不过，
//     浏览器只会安静地把推送丢掉。
//
// 三条里任何一条不过就以非 0 退出并说明是哪一条：一个会静默失效的东西必须有响的地方。
import assert from 'node:assert/strict'
import { createECDH, generateKeyPairSync } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** 缺省联系地址：RFC 8292 只认 `mailto:` / `https:` 两种形态，运维必须改成真有人看的那一个。 */
export const DEFAULT_SUBJECT = 'mailto:admin@your-domain.test'

/**
 * 生成一对 VAPID 凭据并**当场自证**。返回的就是要写进 `.env` 的那两串（base64url，无填充）。
 * @returns {{ publicKey: string, privateKey: string, subject: string }}
 */
export function generateVapidPair(subject = DEFAULT_SUBJECT) {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  /** @type {{ kty?: string, crv?: string, x?: string, y?: string, d?: string }} */
  const publicJwk = pair.publicKey.export({ format: 'jwk' })
  /** @type {{ kty?: string, crv: string, d: string }} */
  const privateJwk = pair.privateKey.export({ format: 'jwk' })
  assert.equal(privateJwk.crv, 'P-256', '曲线必须是 P-256（prime256v1）：Web Push 只认这一条')
  assert.ok(typeof publicJwk.x === 'string' && publicJwk.x !== '', '公钥 JWK 里没有 x')
  assert.ok(typeof publicJwk.y === 'string' && publicJwk.y !== '', '公钥 JWK 里没有 y')

  const publicKey = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(String(publicJwk.x), 'base64url'),
    Buffer.from(String(publicJwk.y), 'base64url'),
  ]).toString('base64url')
  // 断言 1：公钥形状。`0x04` + 32 + 32 = 65，少一个字节就不是未压缩点。
  const uncompressed = Buffer.from(publicKey, 'base64url')
  assert.equal(uncompressed.length, 65, `公钥折出来 ${String(uncompressed.length)} 字节，应当是 65（未压缩 P-256 点）`)
  assert.equal(uncompressed[0], 0x04, '公钥首字节不是 0x04：那是压缩点，`web-push` 与服务器都不收')

  const privateKey = String(privateJwk.d)
  // 断言 2：私钥折出来 32 字节 —— 就是上面注释里那句库内错误的判据，先在工具里过一遍。
  const rawD = Buffer.from(privateKey, 'base64url')
  assert.equal(rawD.length, 32, `私钥折出来 ${String(rawD.length)} 字节，必须是 32（裸 d）：不是的话库会拒绝签名，整套推送静默失效`)

  // 断言 3：两枚配对。用私钥重算公钥（Node 拒绝只带 `d` 的 EC 私有 JWK，所以走 ECDH 那条曲线乘法）。
  const curve = createECDH('prime256v1')
  curve.setPrivateKey(rawD)
  const derived = curve.getPublicKey('base64url', 'uncompressed')
  assert.equal(derived, publicKey, '私钥算出来的公钥与交出去的那一枚不一致：这不是同一对密钥')

  return { publicKey, privateKey, subject }
}

/** 那三段可直接粘进 `.env` 的成品。`VITE_` 那一枚与服务器公钥**必须同值**，否则订阅动作拿到旧键。 */
export function envBlock(keys) {
  return [
    '# ── 服务器（apps/server/.env 或 deploy/.env）──',
    `VAPID_PUBLIC_KEY=${keys.publicKey}`,
    `VAPID_PRIVATE_KEY=${keys.privateKey}`,
    `VAPID_SUBJECT=${keys.subject}`,
    '',
    '# ── 前端（apps/web/.env，构建期烤进 dist）──',
    `VITE_VAPID_PUBLIC_KEY=${keys.publicKey}`,
  ].join('\n')
}

const isMain = process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  const at = process.argv.indexOf('--subject')
  const subject = at > -1 && typeof process.argv[at + 1] === 'string' ? process.argv[at + 1] : DEFAULT_SUBJECT
  if (subject !== DEFAULT_SUBJECT && !/^(?:mailto:|https:)\S+$/.test(subject)) {
    console.error(`VAPID_SUBJECT 形态不对：${subject}（RFC 8292 只认 mailto: 或 https: 开头的一串联系地址）`)
    process.exit(1)
  }
  const keys = generateVapidPair(subject)
  console.log('VAPID 密钥对已生成（P-256，三条自证断言全过）：')
  console.log(`  公钥（65 字节未压缩点，base64url）= ${keys.publicKey}`)
  console.log(`  私钥（裸 d，32 字节，base64url）  = ${keys.privateKey}`)
  console.log('')
  console.log(envBlock(keys))
  console.log('')
  console.log([
    '三条注意事项：',
    '  ① 私钥**永不进仓**，也别留在 shell 历史里（这一屏的东西会被复制走就删：↑ 与 history 都算泄漏面）。',
    '  ② 公钥一旦换了，前端必须重新 `npm run build`：那一枚是构建期烤进 dist 的，',
    '     服务器与前端不是同一份时订阅动作会拿到旧键，现场是"订阅成功但一条都收不到"。',
    `  ③ VAPID_SUBJECT 现在是占位的 ${DEFAULT_SUBJECT}，改成真有人看的联系地址（推送服务出问题时用它找你）。`,
  ].join('\n'))
}
