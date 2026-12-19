#!/usr/bin/env node
/**
 * 生成 Windows 安装包 / 应用图标 `apps/desktop/build/icon.ico`（计划 Task 16 Step 2）。
 *
 * 仓库里一个图像素材都没有（`tools/make-icons.mjs` 的注释里同一条理由），所以这是一枚
 * **自创的占位图形**：Web 图标那枚 #2563eb 的蓝色底 + 一个白色的「T」。
 *
 * 做法：不引任何依赖，用 Node 内置 `zlib` 先拼一张 256×256、8-bit RGB 的 PNG
 * （与 tools/make-icons.mjs 同一套最小合法 PNG 写法：IHDR + 一块 IDAT + IEND，每行 filter=0），
 * 再按 ICO 容器规范（ICONDIR + 1 条 ICONDIRENTRY + PNG 数据）包成 .ico。
 * Windows Vista 起 ICO 允许内嵌 PNG 条目；256×256 在目录项里宽高字节写 0（ICO 的约定）。
 *
 * 幂等：同一台机器上连跑两次，产出字节完全相同。
 *
 * 用法：node apps/desktop/build/make-icon.mjs   （按本文件位置解析输出，与 CWD 无关）
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const SIZE = 256
/** #2563eb —— 与 apps/web 的 PWA 图标、README 那一行同源。 */
const BG = [37, 99, 235]
const FG = [255, 255, 255]
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'icon.ico')

/** PNG 规范的 CRC-32（多项式 0xEDB88320）。 */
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

/** PNG 块：4 字节长度 + 4 字节类型 + 数据 + 4 字节 CRC（CRC 覆盖类型与数据）。 */
function chunk(type, data) {
  const header = Buffer.alloc(4)
  header.writeUInt32BE(data.length)
  const name = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32Of(Buffer.concat([name, data])))
  return Buffer.concat([header, name, data, crc])
}

/** 白色「T」字形：一根横杠 + 一根竖笔，坐标按 256 的方图手工定。 */
const isGlyph = (x, y) => (y >= 62 && y < 82 && x >= 44 && x < 212) || (x >= 118 && x < 138 && y >= 62 && y < 200)

function png() {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(SIZE, 0)
  ihdr.writeUInt32BE(SIZE, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type：真彩 RGB，无 alpha
  const stride = SIZE * 3
  const raw = Buffer.alloc((stride + 1) * SIZE)
  for (let y = 0; y < SIZE; y++) {
    const lineStart = y * (stride + 1)
    for (let x = 0; x < SIZE; x++) {
      const rgb = isGlyph(x, y) ? FG : BG
      const at = lineStart + 1 + x * 3
      raw[at] = rgb[0]
      raw[at + 1] = rgb[1]
      raw[at + 2] = rgb[2]
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** ICONDIR（6 字节）+ ICONDIRENTRY（16 字节）+ 条目数据。 */
function ico(pngBytes) {
  const dir = Buffer.alloc(6)
  dir.writeUInt16LE(0, 0) // reserved
  dir.writeUInt16LE(1, 2) // type：1 = icon
  dir.writeUInt16LE(1, 4) // 条目数
  const entry = Buffer.alloc(16)
  entry[0] = 0 // 宽 0 = 256
  entry[1] = 0 // 高 0 = 256
  entry[2] = 0 // 调色板数
  entry[3] = 0 // reserved
  entry.writeUInt16LE(1, 4) // color planes
  entry.writeUInt16LE(32, 6) // bits per pixel
  entry.writeUInt32LE(pngBytes.length, 8) // 数据长度
  entry.writeUInt32LE(6 + 16, 12) // 数据偏移
  return Buffer.concat([dir, entry, pngBytes])
}

mkdirSync(path.dirname(OUT), { recursive: true })
const bytes = ico(png())
writeFileSync(OUT, bytes)
console.log(`已生成 ${path.relative(process.cwd(), OUT)}（ICO，256×256 内嵌 PNG，${bytes.length} 字节）`)
