#!/usr/bin/env node
/**
 * 生成 PWA 图标（Task 32 · R42-6）。
 *
 * 仓库里一个图像素材都没有，所以这几枚是**自创的占位图形** —— 「素材原样使用」那条纪律禁的是
 * 重画用户给的东西，这里用户什么都没给。
 *
 * 只用 Node 内置的 `zlib` 与 `fs`：为两枚纯色图标引一个图像库不值得。产物是 8-bit RGB、
 * 无 alpha、每行 filter=0（None）的最小合法 PNG，CRC 按 PNG 规范对 `类型 + 数据` 计算。
 * 幂等：同一台机器上连跑两次，产出字节完全相同（`pwa.test.ts` 里那一条会真的连跑两次比字节）。
 *
 * 用法：
 *   node tools/make-icons.mjs                  写进 apps/web/public/icons/（默认，按本文件位置解析，与 CWD 无关）
 *   node tools/make-icons.mjs --out <目录>      写进别的目录 —— 测试用它，免得变异自证时把 tracked 的图标改掉
 *
 * 颜色改动要同时改 `RGB` 与 `tools/README.md` 里那一行：`pwa.test.ts` 有一条按 #2563eb 断言，
 * 那就是防"文档与产物不一致"的那道闸。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const ICON_SIZES = [192, 512, 180]
/**
 * iOS「添加到主屏幕」认的是 `<link rel="apple-touch-icon">` 指向的那一枚，**不看 manifest**，
 * 而约定的文件名就是 `apple-touch-icon.png`（180×180 用于现代 iPhone）。以前这里只出 192/512，
 * 所以 iOS 会拿截图当图标（README §9.3 那一条）。文件名单独映射而不是 `icon-180.png`，
 * 是因为那一格没有 sizes 属性可写、也没有后缀约定可循。
 */
const ICON_NAMES = { 192: 'icon-192.png', 512: 'icon-512.png', 180: 'apple-touch-icon.png' }
/** #2563eb —— 与 manifest 的两条 icon、README 那一行同源。 */
const RGB = [37, 99, 235]
const DEFAULT_OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'web', 'public', 'icons')

/** PNG 规范的 CRC-32（多项式 0xEDB88320）。`pwa.test.ts` 用 Node 自带的 zlib.crc32 复核这一份。 */
const crc32Of = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return (buf) => {
    let c = -1
    for (const byte of buf) c = (table[(c ^ byte) & 255] ?? 0) ^ (c >>> 8)
    return (c ^ -1) >>> 0
  }
})()

/** 一个 PNG 块：4 字节长度 + 4 字节类型 + 数据 + 4 字节 CRC（CRC 覆盖类型与数据）。 */
function chunk(type, data) {
  const header = Buffer.alloc(4)
  header.writeUInt32BE(data.length)
  const name = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32Of(Buffer.concat([name, data])))
  return Buffer.concat([header, name, data, crc])
}

/** 纯色方块：IHDR + 一块 IDAT + IEND，每行一个 filter=0 的前缀字节。 */
function png(size, rgb) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type：真彩 RGB，无 alpha（maskable 图标要的就是一块实心底）
  const stride = size * 3
  const raw = Buffer.alloc((stride + 1) * size)
  for (let y = 0; y < size; y++) {
    const lineStart = y * (stride + 1)
    raw[lineStart] = 0 // filter：None
    // 逐像素写 RGB 三元组：字节位 x 的通道是 x % 3，不是 x / size。
    // （正文那份写法 `rgb[Math.floor(x / size) % 3]` 把一行切成三段，第一段全填 R、第二段全填 G ——
    //   结构是合法 PNG，颜色却是三道灰带；只断"文件存在"的守卫永远发现不了。）
    for (let pixel = 0; pixel < size; pixel++) {
      const at = lineStart + 1 + pixel * 3
      raw[at] = rgb[0] ?? 0
      raw[at + 1] = rgb[1] ?? 0
      raw[at + 2] = rgb[2] ?? 0
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const argv = process.argv.slice(2)
let outDir = DEFAULT_OUT
if (argv.length > 0) {
  if (argv.length !== 2 || argv[0] !== '--out') {
    console.error('用法：node tools/make-icons.mjs [--out <目录>]')
    process.exit(2)
  }
  outDir = path.resolve(argv[1])
}

mkdirSync(outDir, { recursive: true })
const written = []
for (const size of ICON_SIZES) {
  const file = path.join(outDir, ICON_NAMES[size])
  writeFileSync(file, png(size, RGB))
  written.push(file)
}
console.log(`已生成 ${written.join(' 与 ')}（纯色 #${RGB.map((byte) => byte.toString(16).padStart(2, '0')).join('')}）`)
