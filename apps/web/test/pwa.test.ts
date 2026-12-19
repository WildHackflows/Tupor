/**
 * Task 32 · PWA 可安装与离线外壳。
 *
 * 这个文件守的不变量，以及"破了谁受害"（R42 十条裁决逐条落在下面的用例名上）：
 *
 * | 不变量 | 破了现场的痛 |
 * | --- | --- |
 * | manifest 字段与 start_url/scope | Chrome 压根不提示安装；或装完冷启动落在错误的屏 |
 * | `shortcuts` 两条（今日/快速添加）与 `share_target` 的 GET + query 占位符 | 长按图标点了没反应；从别的应用分享过来停在原地（POST 那一发落到 `app.ts` 的 JSON 404） |
 * | link/清单指向的文件真在盘上 | "看着挂上了"其实指向空气：安装面板没图标、控制台一串 404 |
 * | 图标是**合法** PNG（签名/逐块 CRC/IHDR/IDAT/IEND） | 手写 CRC 一错，浏览器只留一句"图标加载失败"，没有人话 |
 * | dev 不注册 SW，且门在 `lib/sw.ts` 内部 | 装了 SW 之后 stale 外壳让"改了代码刷新看不到"成为常态，并与 vite HMR 抢 `/index.html` |
 * | `/api/*` 既不 respondWith 也不开缓存桶 | 缓存 API = 造出第二份真相，离线时读到旧的/别人的待办 |
 * | `/assets/*` 走 stale-while-revalidate | 要么离线拿不到旧资源，要么每次刷新都干等网络（hash 文件名本该秒开） |
 * | 导航 network-first、失败回落 `/index.html` | 离线打开是白屏 |
 * | install 逐格 fetch→判 ok→put | `addAll` 一格 404 就整盘失败：现场是"SW 装上了但一格都没缓存"，界面毫无提示 |
 * | install 把 `precache.json` 里每一块塞进 assets 桶 | 懒加载的路由块只有"在线访问过"才进缓存；离线点开没去过的屏停在"正在载入…" |
 * | activate 清掉旧版本桶 | 每次发版在用户磁盘上留一份全量外壳，永不清理 |
 * | **apk 里一次都不注册，且把上一版留下的那一份离线缓存注销掉**（R-P3-Z2） | 换一次安装包，旧 SW 继续从 CacheStorage 交出上一版的 `index.html` 与懒加载块 —— 用户看见"升级了应用界面还是旧的，清数据才好" |
 *
 * R42-5 决定了本文件的形状：**文本断言不许是唯一判据**。下面 `loadSw()` 那台垫片真的把
 * `public/sw.js` 的源码用 `new Function` 执行起来（最小 `self` 垫片：假 caches／假 fetch／
 * addEventListener 收 handler），喂进三条 GET，所以策略是跑出来的而不是读出来的。
 * 读文件一律走 `WEB_ROOT`（R42-7①），不按 CWD 解析。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, inflateSync } from 'node:zlib'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerServiceWorker } from '../src/lib/sw.js'
import { routes } from '../src/router.js'

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** `apps/web` 往上两级才是仓库根：写成一级会得到 `apps`，工具路径就指到空气上了。 */
const REPO_ROOT = path.resolve(WEB_ROOT, '..', '..')
const TOOL = path.join(REPO_ROOT, 'tools', 'make-icons.mjs')
const ORIGIN = 'http://localhost:5173'

/** 缓存桶名：与 `sw.js` 里的两个常量同字面量。最后那组源码护栏会钉住它们，改名就红。 */
const SHELL = 'tupor-shell-v1'
const ASSETS = 'tupor-assets-v1'

const read = (rel: string): string => readFileSync(path.join(WEB_ROOT, rel), 'utf8')
const abs = (u: string): string => new URL(u, ORIGIN).href

/** 读盘上文件，但把"文件不在"变成一条具名断言，而不是一坨 ENOENT 堆栈。 */
function readExisting(rel: string): Buffer {
  expect(existsSync(path.join(WEB_ROOT, rel)), `${rel} 不在磁盘上`).toBe(true)
  return readFileSync(path.join(WEB_ROOT, rel))
}

// ───────────────────────────── manifest 的最小收窄（R42-7②：不许带 `any`） ─────────────────────────────

interface ManifestIcon {
  src: string
  sizes: string
  type: string
  purpose: string
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function manifestDoc(): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readExisting('public/manifest.webmanifest').toString('utf8'))
  if (!isRecord(parsed)) throw new Error('manifest.webmanifest 的顶层不是对象')
  return parsed
}

function manifestString(key: string): string {
  const value = manifestDoc()[key]
  if (typeof value !== 'string' || value === '') {
    throw new Error(`manifest.${key} 不是非空字符串（实测 ${JSON.stringify(value)}）`)
  }
  return value
}

function manifestIcons(): ManifestIcon[] {
  const raw = manifestDoc()['icons']
  if (!Array.isArray(raw)) throw new Error('manifest.icons 不是数组')
  return raw.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`manifest.icons[${index}] 不是对象`)
    const pick = (field: keyof ManifestIcon): string => {
      const value = entry[field]
      if (typeof value !== 'string' || value === '') {
        throw new Error(`manifest.icons[${index}].${field} 缺失或不是非空字符串`)
      }
      return value
    }
    return { src: pick('src'), sizes: pick('sizes'), type: pick('type'), purpose: pick('purpose') }
  })
}

/**
 * Task 21 补的两把收窄（`shortcuts` 是数组、`share_target` 是对象），照 `manifestIcons()` 同一写法：
 * 形状不对就带着"是哪一格、实测是什么"抛出去，**不留 `any`、不留 `!` 非空断言**（R42-7②）。
 *
 * 为什么不用 `as` 一步到位：`expect(st.method).toBe('GET')` 那一句要是读的是 `unknown`，typecheck 当场拦；
 * 换成 `as Record<string, unknown>` 就通得过了 —— 而那正是"清单写歪了没人看见"的入口。
 */
function manifestArray(key: string): Record<string, unknown>[] {
  const raw = manifestDoc()[key]
  if (!Array.isArray(raw)) throw new Error(`manifest.${key} 不是数组（实测 ${JSON.stringify(raw)}）`)
  return raw.map((entry, index): Record<string, unknown> => {
    if (!isRecord(entry)) throw new Error(`manifest.${key}[${index}] 不是对象（实测 ${JSON.stringify(entry)}）`)
    return entry
  })
}

function manifestObject(key: string): Record<string, unknown> {
  const value = manifestDoc()[key]
  if (!isRecord(value)) throw new Error(`manifest.${key} 不是对象（实测 ${JSON.stringify(value)}）`)
  return value
}

/** 从收窄好的对象里取一个非空字符串字段（`manifestIcons()` 里那个 `pick` 的同一种事，只是键不再钉死）。 */
function manifestField(from: Record<string, unknown>, field: string, label: string): string {
  const value = from[field]
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${label}.${field} 缺失或不是非空字符串（实测 ${JSON.stringify(value)}）`)
  }
  return value
}

interface ManifestShortcut {
  name: string
  url: string
}

function manifestShortcuts(): ManifestShortcut[] {
  return manifestArray('shortcuts').map((entry, index) => {
    const name = manifestField(entry, 'name', `manifest.shortcuts[${index}]`)
    return { name, url: manifestField(entry, 'url', `manifest.shortcuts[${index}]（${name}）`) }
  })
}

/** 清单里的站内绝对路径 → public/ 下的真实文件路径。 */
function publicPathOf(src: string): string {
  if (!src.startsWith('/')) throw new Error(`清单/link 里的 src 必须是站内绝对路径，实测 ${src}`)
  return path.join(WEB_ROOT, 'public', src.replace(/^\//, ''))
}

// ───────────────────────────── index.html 的 link ─────────────────────────────

interface HtmlLink {
  href: string
  tag: string
}

function linksWithRel(rel: string): HtmlLink[] {
  const found: HtmlLink[] = []
  for (const match of read('index.html').matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0]
    const gotRel = /\brel=["']([^"']*)["']/i.exec(tag)?.[1]
    const href = /\bhref=["']([^"']*)["']/i.exec(tag)?.[1]
    if (gotRel === rel && href !== undefined) found.push({ tag, href })
  }
  return found
}

// ───────────────────────────── PNG 的最小解析（R42-6①：按字节验，不许只断文件存在） ─────────────────────────────

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

interface PngDoc {
  chunks: Array<{ type: string, data: Buffer }>
  width: number
  height: number
  bitDepth: number
  colorType: number
}

/**
 * 走一遍块链，逐块用 Node 自带的 `zlib.crc32` 复核 CRC —— 与工具里那份手写表**不同源**，
 * 所以工具算错 CRC 时这一格会红；自己抄一遍同样的表就只能证明"两处写错得一致"。
 */
function parsePng(bytes: Buffer, label: string): PngDoc {
  expect(bytes.subarray(0, 8).equals(PNG_SIGNATURE), `${label}：8 字节 PNG 签名不对`).toBe(true)
  const chunks: Array<{ type: string, data: Buffer }> = []
  let at = 8
  while (at + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(at)
    const type = bytes.subarray(at + 4, at + 8).toString('ascii')
    expect(bytes.length - (at + 8), `${label}：${type} 声明 ${len} 字节，文件只剩 ${bytes.length - (at + 8)}`).toBeGreaterThanOrEqual(len)
    expect(crc32(bytes.subarray(at + 4, at + 8 + len)), `${label}：${type} 块的 CRC 与内容对不上`).toBe(bytes.readUInt32BE(at + 8 + len))
    chunks.push({ type, data: bytes.subarray(at + 8, at + 8 + len) })
    at += 12 + len
  }
  expect(at, `${label}：块链没正好走到文件尾（多半是某块长度写错）`).toBe(bytes.length)
  const types = chunks.map((chunk) => chunk.type)
  expect(types[0], `${label}：第一块必须是 IHDR`).toBe('IHDR')
  expect(types[types.length - 1], `${label}：必须以 IEND 收尾`).toBe('IEND')
  expect(types.filter((type) => type === 'IDAT').length, `${label}：必须恰好一块 IDAT`).toBe(1)
  const ihdr = chunks[0]
  if (ihdr === undefined) throw new Error(`${label}：没有 IHDR`)
  expect(ihdr.data.length, `${label}：IHDR 必须是 13 字节`).toBe(13)
  return {
    chunks,
    width: ihdr.data.readUInt32BE(0),
    height: ihdr.data.readUInt32BE(4),
    bitDepth: ihdr.data[8] ?? -1,
    colorType: ihdr.data[9] ?? -1,
  }
}

/** 解压 IDAT 并校验扫描线长度与每行的 filter 字节，返回带 filter 前缀的原始串。 */
function scanlines(doc: PngDoc, label: string): Buffer {
  expect(doc.bitDepth, `${label}：位深必须是 8`).toBe(8)
  expect(doc.colorType, `${label}：colorType 必须是 2（RGB，无 alpha）`).toBe(2)
  const idat = doc.chunks.find((chunk) => chunk.type === 'IDAT')
  if (idat === undefined) throw new Error(`${label}：没有 IDAT`)
  const raw = inflateSync(idat.data)
  const stride = doc.width * 3
  expect(raw.length, `${label}：解压后 ${raw.length} 字节，不等于 height*(1+width*3)=${doc.height * (stride + 1)}，步长算错了`).toBe(
    doc.height * (stride + 1),
  )
  for (let y = 0; y < doc.height; y++) {
    if (raw[y * (stride + 1)] !== 0) throw new Error(`${label}：第 ${y} 行的 filter 字节不是 0`)
  }
  return raw
}

function uniformHex(doc: PngDoc, label: string): string {
  const raw = scanlines(doc, label)
  const stride = doc.width * 3
  const [r, g, b] = [raw[1], raw[2], raw[3]]
  if (r === undefined || g === undefined || b === undefined) throw new Error(`${label}：像素串比预期短`)
  for (let y = 0; y < doc.height; y++) {
    const lineStart = y * (stride + 1) + 1
    for (let x = 0; x < doc.width; x++) {
      const at = lineStart + x * 3
      if (raw[at] !== r || raw[at + 1] !== g || raw[at + 2] !== b) {
        throw new Error(`${label}：(${x}, ${y}) 与左上角不一致，不是纯色底（maskable 裁一圈就会露出花边）`)
      }
    }
  }
  return [r, g, b].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tupor-icons-'))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
  tempDirs.length = 0
})

/** 跑一次工具并把产物读回来。`--out` 让测试不碰 tracked 文件（变异自证时尤其要紧）。 */
function runTool(into: string): Map<string, Buffer> {
  execFileSync(process.execPath, [TOOL, '--out', into], { stdio: 'pipe', cwd: REPO_ROOT })
  const out = new Map<string, Buffer>()
  for (const name of ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png']) {
    const file = path.join(into, name)
    if (existsSync(file)) out.set(name, readFileSync(file))
  }
  return out
}

// ───────────────────────────── sw.js 的真跑垫片（R42-5） ─────────────────────────────

interface SwRequest {
  method: string
  url: string
}

interface SwResponse {
  tag: string
  ok: boolean
  status: number
  /** 真 Response 有这一手，垫片没有的话 install 里读清单那一段会当场 TypeError —— 那是垫片的洞，不是产品的洞。 */
  json(): Promise<unknown>
  clone(): SwResponse
}

interface SwEvent {
  request: SwRequest
  respondWith(response: SwResponse | Promise<SwResponse>): void
  waitUntil(promise: Promise<unknown>): void
  /**
   * `push` 事件才有：浏览器**已经解密**的载荷。测试这里给的是 `PushMessageData` 那一格里我们真会读的
   * `text()`；给这一个方法而不是给字符串，是因为 `data.text()` 与 `data.json()` 的行为差别正是
   * "载荷不是合法 JSON"那一格的现场（`json()` 会抛，`text()` 不会）。
   */
  data?: { text(): string } | undefined
  /** `notificationclick` 事件才有：浏览器替我们带回来的那次 `showNotification` 的 `data`。 */
  notification?: { data?: Record<string, unknown> } | undefined
}

interface FiredEvent extends SwEvent {
  responded: Array<Promise<SwResponse>>
  waits: Array<Promise<unknown>>
}

type SwHandler = (event: SwEvent) => void

/** 五个生命周期里本文件会喂的那五个（`install`/`activate`/`fetch` 之外那两个是 P3 批2 新加的）。 */
type SwEventKind = 'install' | 'activate' | 'fetch' | 'push' | 'notificationclick'

/** `fire()` 的两种入参：老写法直接给 `SwRequest`，新写法给一份事件初始化。 */
interface SwEventInit {
  request?: SwRequest
  data?: { text(): string }
  notification?: { data?: Record<string, unknown> }
}

interface SwNotificationCall {
  title: string
  options: Record<string, unknown>
}

interface SwHarness {
  handlers: Record<string, SwHandler>
  fire(kind: SwEventKind, arg?: SwRequest | SwEventInit): FiredEvent
  openCalls: string[]
  deleteCalls: string[]
  fetchCalls: SwRequest[]
  skipWaitingCalls(): number
  claimCalls(): number
  seed(cacheName: string, url: string, response: SwResponse): void
  storedTags(cacheName: string): Array<[string, string]>
  hasCache(cacheName: string): boolean
  /**
   * ── push / notificationclick 的观测面（Task 2d 加宽的那一格）。
   * 四格用例（前台抑制 / `tag` 去重 / 点击聚焦 vs 新开 / 载荷当纯文本）断的全是这四个数组。
   */
  notifications: SwNotificationCall[]
  badgeCalls: number[]
  focusCalls: string[]
  openWindowCalls: string[]
  /** 安排"此刻屏幕上开着哪些窗口"：`clients.matchAll({type:'window'})` 就回这些（可见的那一档）。 */
  seedWindows(...urls: string[]): void
  /** 同上，但 `visibilityState` 是 `hidden`：后台标签页不该参与前台抑制。 */
  seedHiddenWindows(...urls: string[]): void
}

/** `body` 就是那份 `precache.json` 解析出来的值；默认 null = "清单里什么都没有"，与 dev 下 404 同一效果。 */
function swResponse(tag: string, status = 200, body: unknown = null): SwResponse {
  return { tag, ok: status >= 200 && status < 300, status, json: async () => body, clone: () => swResponse(tag, status, body) }
}

/**
 * 最小 `self` 垫片：假 `caches`（含真实语义的 `addAll`：任一 URL 非 2xx 就整体 reject 且一格都不落，
 * 这正是 R42-3 说的那个坑，变异 M3 要用它）、假 `fetch`、`addEventListener` 收三个 handler。
 * 执行走 `new Function`，不为此新增依赖（R42-5）。
 */
function loadSw(source: string, options: { network?: (request: SwRequest) => Promise<SwResponse> } = {}): SwHarness {
  const handlers: Record<string, SwHandler> = {}
  const stores = new Map<string, Map<string, SwResponse>>()
  const openCalls: string[] = []
  const deleteCalls: string[] = []
  const fetchCalls: SwRequest[] = []
  const notifications: SwNotificationCall[] = []
  const badgeCalls: number[] = []
  const focusCalls: string[] = []
  const openWindowCalls: string[] = []
  /** 屏幕上开着哪些窗口：空数组 = "一条 `clients.matchAll` 都匹配不到"，这是默认状态。 */
  let windows: Array<{ url: string, visible: boolean }> = []
  let skipWaiting = 0
  let claim = 0

  const storeOf = (name: string): Map<string, SwResponse> => {
    const existing = stores.get(name)
    if (existing !== undefined) return existing
    const created = new Map<string, SwResponse>()
    stores.set(name, created)
    return created
  }
  const keyOf = (key: SwRequest | string): string => (typeof key === 'string' ? abs(key) : key.url)
  const network = async (request: SwRequest): Promise<SwResponse> => {
    fetchCalls.push(request)
    if (options.network === undefined) throw new Error('测试没给 SW 的网络实现')
    return options.network(request)
  }
  const fetchLike = (input: SwRequest | string): Promise<SwResponse> =>
    network(typeof input === 'string' ? { method: 'GET', url: abs(input) } : input)

  const cacheOf = (name: string) => ({
    match: async (key: SwRequest | string): Promise<SwResponse | undefined> => storeOf(name).get(keyOf(key)),
    put: async (key: SwRequest | string, response: SwResponse): Promise<void> => {
      storeOf(name).set(keyOf(key), response)
    },
    // 真实 Cache 的 keys() 回 Request[]，delete() 收 Request 或 URL 串：形状照真的给，
    // 否则 sw.js 里那句 `entry.url` 在垫片里会"恰好"以另一种形状通过（那是假绿）。
    keys: async (): Promise<Array<{ url: string }>> => [...storeOf(name).keys()].map((url) => ({ url })),
    delete: async (key: SwRequest | string): Promise<boolean> => storeOf(name).delete(keyOf(key)),
    addAll: async (urls: string[]): Promise<void> => {
      const gathered: Array<[string, SwResponse]> = []
      for (const url of urls) {
        const response = await fetchLike(url)
        if (!response.ok) throw new Error(`addAll(${name})：${url} 返回 ${response.status}`)
        gathered.push([keyOf(url), response])
      }
      for (const [key, response] of gathered) storeOf(name).set(key, response)
    },
  })

  const cachesShim = {
    open: async (name: string) => {
      openCalls.push(name)
      return cacheOf(name)
    },
    keys: async (): Promise<string[]> => [...stores.keys()],
    delete: async (name: string): Promise<boolean> => {
      deleteCalls.push(name)
      return stores.delete(name)
    },
    match: async (key: SwRequest | string): Promise<SwResponse | undefined> => {
      for (const store of stores.values()) {
        const hit = store.get(keyOf(key))
        if (hit !== undefined) return hit
      }
      return undefined
    },
  }

  const selfShim: Record<string, unknown> = {
    location: { origin: ORIGIN },
    addEventListener: (kind: string, handler: SwHandler): void => {
      handlers[kind] = handler
    },
    skipWaiting: async (): Promise<void> => {
      skipWaiting += 1
    },
    clients: {
      claim: async (): Promise<void> => {
        claim += 1
      },
      // 真的 `matchAll` 收 `{type:'window', includeUncontrolled:true}` 并回 Client[]，
      // 每个 Client 有 `url` 与 `focus()`。这里只认 `type`，形状照真的给（R42-5 同一条纪律：
      // 垫片给错形状，产品代码就会以另一种"恰好通过"的方式跑过去 —— 那是假绿）。
      matchAll: async (options?: { type?: string }): Promise<Array<{ url: string, visibilityState: string, focus(): Promise<void> }>> =>
        (options?.type === undefined || options.type === 'window'
          ? windows.map((window) => ({
            url: window.url,
            visibilityState: window.visible ? 'visible' : 'hidden',
            focus: async (): Promise<void> => {
              focusCalls.push(window.url)
            },
          }))
          : []),
      openWindow: async (url: string): Promise<null> => {
        openWindowCalls.push(url)
        return null
      },
    },
    // `scope.registration`：push handler 用它弹通知与更新角标。
    registration: {
      showNotification: async (title: string, options: Record<string, unknown> = {}): Promise<void> => {
        notifications.push({ title, options })
      },
      setAppBadge: async (count?: number): Promise<void> => {
        badgeCalls.push(count ?? 1)
      },
    },
  }

  const boot = new Function('self', 'caches', 'fetch', 'location', source) as (
    self: unknown,
    caches: unknown,
    fetch: (input: SwRequest | string) => Promise<SwResponse>,
    location: unknown,
  ) => void
  boot(selfShim, cachesShim, fetchLike, { origin: ORIGIN })

  return {
    handlers,
    openCalls,
    deleteCalls,
    fetchCalls,
    notifications,
    badgeCalls,
    focusCalls,
    openWindowCalls,
    seedWindows(...urls: string[]): void {
      // 真的 `Client#url` 是**绝对地址**，所以这里按 ORIGIN 展平：垫片给相对串，
      // 产品代码里那句"按 origin 拼"就会以另一种形状恰好通过（那是假绿）。
      windows = urls.map((url) => ({ url: abs(url), visible: true }))
    },
    seedHiddenWindows(...urls: string[]): void {
      windows = urls.map((url) => ({ url: abs(url), visible: false }))
    },
    fire(kind, arg) {
      const handler = handlers[kind]
      if (handler === undefined) throw new Error(`sw.js 没有注册 '${kind}' 监听器`)
      // 老写法 `fire('fetch', {method,url})` 与新写法 `fire('push', {data})` 共用一个入参位：
      // 按形状分辨，不是按 `kind` 分辨 —— 因为 `notificationclick` 也带 `request`。
      const init: SwEventInit = arg !== undefined && 'method' in arg ? { request: arg as SwRequest } : (arg as SwEventInit | undefined) ?? {}
      const fired: FiredEvent = {
        request: init.request ?? { method: 'GET', url: abs('/') },
        responded: [],
        waits: [],
        data: init.data,
        notification: init.notification,
        respondWith(response) {
          fired.responded.push(Promise.resolve(response))
        },
        waitUntil(promise) {
          fired.waits.push(promise)
        },
      }
      handler(fired)
      return fired
    },
    skipWaitingCalls: () => skipWaiting,
    claimCalls: () => claim,
    seed(name, url, response) {
      storeOf(name).set(abs(url), response)
    },
    storedTags(name) {
      return [...storeOf(name)].map(([url, response]) => [url, response.tag])
    },
    hasCache: (name) => stores.has(name),
  }
}

/** 让 `void cache.put(...)` 那一类"不等回写"的后台分支落定。 */
const flushMicrotasks = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

async function responded(fired: FiredEvent, label: string): Promise<SwResponse> {
  const promise = fired.responded[0]
  if (promise === undefined) throw new Error(`${label}：SW 没调用 respondWith（离线时这一格没人兜）`)
  return promise
}

/** install / activate / push / notificationclick 必须 waitUntil，否则浏览器不认这次生命周期。 */
async function settled(kind: SwEventKind, fired: FiredEvent): Promise<void> {
  expect(fired.waits.length, `${kind} 没调用 waitUntil()`).toBe(1)
  const promise = fired.waits[0]
  if (promise === undefined) throw new Error(`${kind} 没登记 waitUntil`)
  await promise
}

function shellUrlsFrom(source: string): string[] {
  const block = /const SHELL_URLS\s*=\s*\[([\s\S]*?)\]/.exec(source)?.[1]
  if (block === undefined) throw new Error('sw.js 里找不到 SHELL_URLS 常量')
  return [...block.matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1] ?? '')
}

// ───────────────────────────── push 夹具（Task 2d） ─────────────────────────────

/** 一条真形状的 task_id（`channels.ts` 的 `tag`/`deep` 都由它派生）。 */
const TASK = '01940000-0000-7000-8000-000000000000'

/**
 * 载荷逐字段照抄服务器 `apps/server/src/push/channels.ts` 的 `buildPushPayload()` 产物
 * （`{title, body, url, tag, channel, silent_if_focused, deep}`）。**两边形状漂了要红在这里**，
 * 而不是等真机上一条通知什么都不显示。
 */
function pushText(over: Record<string, unknown> = {}): string {
  const base: Record<string, unknown> = {
    title: '买牛奶',
    body: '今天 20:00',
    url: `/task/${TASK}`,
    tag: `tupor-${TASK}`,
    channel: 'push',
    silent_if_focused: true,
    deep: `/task/${TASK}`,
  }
  return JSON.stringify({ ...base, ...over })
}

/** push / notificationclick 两条路都不碰网络与缓存，所以不必给 `network`（给了也是没用上的支路）。 */
const swWithPush = (): SwHarness => loadSw(read('public/sw.js'))

// ───────────────────────────── 用例 ─────────────────────────────

describe('PWA 清单（manifest.webmanifest）', () => {
  it('关键字段齐全，start_url 指向 /today 且 scope 是 /（R42-8：冷启动未登录会被守卫送去 /login，那是既定形状）', () => {
    expect(manifestString('name'), '应用名出现在安装面板与桌面标签上').toBe('Tupor 待办')
    expect(manifestString('short_name')).toBe('Tupor')
    expect(manifestString('start_url'), '冷启动落点，与 router 里那条 redirect 同一个地址').toBe('/today')
    expect(manifestString('scope'), 'scope 收窄就把站内一半路由关在安装包外面').toBe('/')
    expect(manifestString('display'), 'standalone 才没有浏览器那圈工具栏').toBe('standalone')
    expect(manifestString('lang')).toBe('zh-CN')
    expect(manifestString('description').length, '一句中文说明都不写，安装面板就是块空白').toBeGreaterThan(0)
  })

  it('background_color 与 theme_color 都在，且 theme_color 与 index.html 那枚 meta 同色', () => {
    expect(manifestString('background_color')).toMatch(/^#[0-9a-f]{6}$/)
    const manifestTheme = manifestString('theme_color')
    expect(manifestTheme).toMatch(/^#[0-9a-f]{6}$/)
    const metaTheme = /<meta name="theme-color" content="(#[0-9a-f]{6})"\s*\/?>/i.exec(read('index.html'))?.[1]
    expect(metaTheme, 'index.html 的 theme-color meta 不见了：安装动画会闪一块别的颜色').toBe(manifestTheme)
  })

  it('icons 覆盖 192x192 与 512x512 两档，src/sizes/type/purpose 四字齐全且 purpose 带 maskable（R42-6③）', () => {
    const icons = manifestIcons()
    expect(icons.map((icon) => icon.sizes), '缺 192 或 512 时 Chrome 直接不给安装入口').toEqual(
      expect.arrayContaining(['192x192', '512x512']),
    )
    for (const icon of icons) {
      expect(icon.type, `${icon.src} 的 type 不是 image/png`).toBe('image/png')
      expect(icon.purpose, 'maskable 与纯色底是配套的；只写 any 会被启动器裁出一圈边').toContain('maskable')
      const [width, height] = icon.sizes.split('x')
      expect(width, `${icon.src} 的 sizes 不是 WxH 形状（实测 ${icon.sizes}）`).toBe(height)
      const digits = /\d+/.exec(icon.src)?.[0]
      if (digits !== undefined) expect(width, `sizes(${icon.sizes}) 与 src(${icon.src}) 里的数字不一致`).toBe(digits)
    }
  })

  it('清单里每个 icon 的 src 都落在 public/ 下真实存在的文件上（指向空气也算缺陷）', () => {
    const icons = manifestIcons()
    expect(icons.length, 'icons 一条都没有').toBeGreaterThan(0)
    for (const icon of icons) {
      expect(existsSync(publicPathOf(icon.src)), `manifest 指向 ${icon.src}，但 public/ 下没有这个文件`).toBe(true)
    }
  })

  it('shortcuts 有「今日」与「快速添加」两格，url 落在路由表里真存在的那一屏（Task 21）', () => {
    const shortcuts = manifestShortcuts()
    expect(shortcuts.map((s) => s.name), '长按图标/开始菜单里那两条快捷方式：少一条就少一个入口').toEqual(['今日', '快速添加'])
    const routed = routes.map((r) => r.path)
    for (const s of shortcuts) {
      expect(s.url.startsWith('/'), `快捷方式「${s.name}」的 url 必须是站内绝对路径（实测 ${s.url}）`).toBe(true)
      expect(
        routed,
        `快捷方式「${s.name}」指向 ${s.url}，路由表里却没有这一屏 —— 点下去被 /:any(.*) 兜回 /today，用户读到的就是"按了没反应"`,
      ).toContain(s.url)
    }
    expect(shortcuts.map((s) => s.url), '两条各指一屏：都写 /today 时「快速添加」那条就成了重复入口').toEqual(['/today', '/inbox'])
  })

  it('share_target：method 只能是 GET，action 带 query 模板（R-P3-V-5② —— 正文那句 POST 是错的）', () => {
    const shareTarget = manifestObject('share_target')
    // 本站的 SPA 静态只发 GET（`apps/server/src/app.ts` 的 `express.static` + 那条 `app.get(/^\/(?!api).*/)` 回退）；
    // method 写成 POST 时，系统分享那一发落到 app.ts 的 JSON 404（`接口不存在`），而那条 404 由 `tools/smoke-entry.mjs` 钉着。
    expect(manifestField(shareTarget, 'method', 'manifest.share_target'), 'POST 的分享落点不是这一屏，界面什么都不发生').toBe('GET')

    const action = manifestField(shareTarget, 'action', 'manifest.share_target')
    const at = action.indexOf('?')
    expect(at, `GET 的取值只能从 query 进来，action 必须自带占位符（实测 ${action}）`).toBeGreaterThan(-1)
    const pathPart = action.slice(0, at)
    const query = new URLSearchParams(action.slice(at + 1))
    expect(routes.map((r) => r.path), `share_target 的落点 ${pathPart} 不在路由表上（系统分享进来就是一句"这页不存在"式兜底）`).toContain(pathPart)
    for (const name of ['title', 'text', 'url']) {
      expect(query.get(name), `action 的 query 模板里 ${name} 那一格没写成 {${name}}（实测 ${query.get(name)}）`).toBe(`{${name}}`)
    }

    // `params` 在 Web Share Target 规范里是**对象**（三个成员 title/text/url），不是数组：
    // 计划正文 Step 1 那句 `st.params.some((p) => p.name === 'text')` 是第三种形状，照抄进清单就是 Chrome 读不到的死清单。
    const params = shareTarget['params']
    if (!isRecord(params)) throw new Error(`manifest.share_target.params 不是对象（实测 ${JSON.stringify(params)}）`)
    for (const name of ['title', 'text', 'url']) {
      expect(
        manifestField(params, name, 'manifest.share_target.params'),
        `系统分享的「${name}」那一格没有入口：Chrome 不知道该把它塞进哪个 query 位`,
      ).toBe(name)
    }
    expect(Object.keys(params).sort(), 'params 里出现了规范之外的成员（Chrome 只认 title/text/url 三格）').toEqual(['text', 'title', 'url'])
  })

  it('清单里 share_target 的落点与 router.ts 那一屏同字面量（两边漂了，系统分享就落进兜底 redirect）', () => {
    // 这一对字面量分处两个文件：`action` 是 Chrome 发出去的那个地址，`router.ts` 里那条记录才是接它的那一屏。
    // 只改一边时的现场是"从微信分享过来，界面停在今日那一屏，分享内容一个字都没进来"，而 build 与 lint 都不会红。
    const action = manifestField(manifestObject('share_target'), 'action', 'manifest.share_target')
    const actionPath = action.split('?')[0] ?? action
    const routerSource = read('src/router.ts')
    expect(routerSource, `路由表里没有 ${actionPath} 这一屏（清单与路由两边漂了）`).toContain("path: '/share-target'")
    expect(routerSource, 'share_target 那一屏没接组件（点进去只有兜底 redirect）').toContain("import('./views/ShareTargetView.vue')")
  })
})

describe('index.html 的挂载点（R42-1：link 由本任务自己加，正文那句「已含 manifest link」是假的）', () => {
  it('挂着 rel=manifest 的 link，且 href 指向的文件真在 public/ 下', () => {
    const found = linksWithRel('manifest')
    expect(found.length, '没有 manifest link 就没有安装提示').toBe(1)
    const href = found[0]?.href
    if (href === undefined) throw new Error('manifest link 没有 href')
    expect(existsSync(publicPathOf(href)), `link 指向 ${href}，磁盘上却没有这一格`).toBe(true)
    expect(() => manifestDoc(), `${href} 读不出合法 JSON`).not.toThrow()
  })

  it('挂着 rel=icon 的 link，指向的 PNG 真在磁盘上（标签页与安装面板不能空着）', () => {
    const found = linksWithRel('icon')
    expect(found.length, '没有 icon link 时标签页是默认地球').toBeGreaterThan(0)
    for (const link of found) {
      expect(existsSync(publicPathOf(link.href)), `link 指向 ${link.href}，磁盘上却没有这一格`).toBe(true)
    }
  })

  it('挂着 rel=apple-touch-icon 的 link，指向的 180×180 PNG 真在磁盘上（iOS 只认这一行，不看 manifest）', () => {
    const found = linksWithRel('apple-touch-icon')
    expect(found.length, 'iOS「添加到主屏幕」没有这一行就会拿一张截图当图标').toBe(1)
    const link = found[0]
    if (link === undefined) throw new Error('没有 apple-touch-icon link')
    expect(existsSync(publicPathOf(link.href)), `link 指向 ${link.href}，磁盘上却没有这一格`).toBe(true)
    const sizes = /\bsizes=["']([^"']*)["']/i.exec(link.tag)?.[1]
    expect(sizes, 'sizes 写着是给 iOS 与各 home screen 工具看的').toBe('180x180')
    const doc = parsePng(readFileSync(publicPathOf(link.href)), link.href)
    expect(`${doc.width}x${doc.height}`, `${link.href} 的真实尺寸与 link 的 sizes 不符`).toBe('180x180')
    expect(uniformHex(doc, link.href), '底色与另外两枚不同 = 装到 iOS 上是一块别的颜色').toBe('2563eb')
  })
})

describe('图标：按字节验合法 PNG（R42-6①，不许只断文件存在）', () => {
  it('三枚图标（192 / 512 / apple-touch 180）的签名、逐块 CRC、块链收尾、IHDR 尺寸都成立', () => {
    for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]] as const) {
      const doc = parsePng(readExisting(`public/icons/${name}`), name)
      expect(doc.width, `${name} 的 IHDR width`).toBe(size)
      expect(doc.height, `${name} 的 IHDR height`).toBe(size)
    }
  })

  it('两枚图标的真实尺寸与 manifest 的 sizes 一格一品', () => {
    for (const icon of manifestIcons()) {
      const doc = parsePng(readFileSync(publicPathOf(icon.src)), icon.src)
      expect(`${doc.width}x${doc.height}`, `${icon.src} 的真实尺寸与 sizes 不符`).toBe(icon.sizes)
    }
  })

  it('IDAT 解得开、扫描线长度与 filter 字节对，而且是一整块纯色 #2563eb（tools/README.md 那句不是假话）', () => {
    for (const name of ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png']) {
      const doc = parsePng(readExisting(`public/icons/${name}`), name)
      expect(uniformHex(doc, name), '纯色底才扛得住 maskable 裁切；这里同时钉住 README 里那句 #2563eb').toBe('2563eb')
    }
  })

  it('工具幂等：node tools/make-icons.mjs --out 连跑两次，字节完全相同（R42-6②）', () => {
    const first = runTool(makeTempDir())
    const second = runTool(makeTempDir())
    expect([...first.keys()].sort(), '工具没把三枚图标都写出来').toEqual(['apple-touch-icon.png', 'icon-192.png', 'icon-512.png'])
    for (const [name, bytes] of first) {
      expect(second.get(name)?.equals(bytes), `${name} 两次生成的字节不同，工具不可重跑`).toBe(true)
    }
  })

  it('盘上的图标就是工具产的那两枚（按尺寸+像素比，不按字节比：zlib 换版本不该把用例弄红）', () => {
    const generated = runTool(makeTempDir())
    expect([...generated.keys()].sort()).toEqual(['apple-touch-icon.png', 'icon-192.png', 'icon-512.png'])
    for (const [name, bytes] of generated) {
      const a = parsePng(bytes, `工具产的 ${name}`)
      const b = parsePng(readExisting(`public/icons/${name}`), `盘上的 ${name}`)
      expect(`${a.width}x${a.height}`, `${name}：工具产的尺寸与盘上那份不符`).toBe(`${b.width}x${b.height}`)
      expect(uniformHex(a, `工具产的 ${name}`), `${name}：工具产的颜色与盘上那份不符（盘上的图标没跟着重跑工具）`).toBe(
        uniformHex(b, `盘上的 ${name}`),
      )
    }
  })
})

describe('registerServiceWorker 的注册门（R42-2：门必须在 lib/sw.ts 内部）', () => {
  const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    if (originalServiceWorker === undefined) Reflect.deleteProperty(navigator, 'serviceWorker')
    else Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
  })

  it('PROD=false（也就是 dev）时 register 一次都不被调 —— 这一格守的是"改了代码刷新看不到"', async () => {
    const register = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'serviceWorker', { value: { register }, configurable: true })
    vi.stubEnv('PROD', false)
    await registerServiceWorker()
    expect(register, 'dev 也注册 SW：stale 外壳与 vite HMR 会抢 /index.html').not.toHaveBeenCalled()
  })

  it("PROD=true 时注册，参数恰好是 ('/sw.js', { scope: '/' })", async () => {
    const register = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'serviceWorker', { value: { register }, configurable: true })
    vi.stubEnv('PROD', true)
    await registerServiceWorker()
    expect(register, 'PROD=true 却没注册：装了 PWA 也没有离线外壳').toHaveBeenCalledWith('/sw.js', { scope: '/' })
  })

  it('这台浏览器没有 SW 支持（navigator.serviceWorker 的值是 undefined）时不抛错，只留一句 warn（R42-7④）', async () => {
    // 必须用 defineProperty 把值设成 undefined：`delete navigator.serviceWorker` 删的是本来就不存在
    // 的属性，那条断言会恒真（R42-7④ 点的那个坑）。jsdom 里 'in' 仍为真，所以门要认值不认 'in'。
    Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true })
    expect('serviceWorker' in navigator, '桩没生效：属性还是缺的，那这条用例就恒真').toBe(true)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubEnv('PROD', true)
    await expect(registerServiceWorker()).resolves.toBeUndefined()
    expect(warn, '不支持 SW 的现场要留下一句 warn：静默跳过不等于不留痕迹').toHaveBeenCalled()
  })

  it('register 自己失败时不把异常冒出去（安装失败不该拖垮挂载）', async () => {
    const register = vi.fn(async (): Promise<never> => {
      throw new Error('只有 https 或 localhost 才允许注册 SW')
    })
    Object.defineProperty(navigator, 'serviceWorker', { value: { register }, configurable: true })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubEnv('PROD', true)
    await expect(registerServiceWorker()).resolves.toBeUndefined()
    expect(warn, '注册失败一句都不说，现场就是"装了但没生效"').toHaveBeenCalled()
  })

  it('main.ts 只负责调用，PROD 门不在调用点（门挪到调用点就等于没门）', () => {
    const source = read('src/main.ts')
    expect(/from ['"]\.\/lib\/sw\.js['"]/.test(source), 'main.ts 没 import ./lib/sw.js：SW 永远不会装').toBe(true)
    expect(/void registerServiceWorker\(\)/.test(source), 'main.ts 没调用 registerServiceWorker()').toBe(true)
    expect(/import\.meta\.env\.PROD/.test(source), 'R42-2：门要放在 lib/sw.ts 内部，放在 main.ts 就测不到').toBe(false)
  })
})

/**
 * R-P3-Z2（P3 批5 这一刀）：apk 里那一份离线缓存。
 *
 * 台账与 `reverify-2026-10-10.md` 早就把这件事列成硬要求 —— 「SW 在 apk 里是能注册的，那段
 * `register('/sw.js')` 要么按平台关掉，要么承认它注册一份无意义的缓存，二选一不许含糊」，
 * 而 2026-10-10 控制器在同一台模拟器经 CDP 现量 `getRegistrations()` 回的是 `["https://localhost/"]`
 * —— **真的注册上了**，不是"想注册而失败"。
 *
 * 三格判据（每格都说得出用户看见什么）：
 * ① 原生这一趟一次 `register` 都不发生，**且预置的那条已存在 registration 真被注销**
 *    —— 阳性对照是这一族的牙：只做"不再注册"对**已有安装**什么都不会发生，旧 SW 会一直伺服旧包，
 *    现场就是"升级了应用界面还是旧的，清数据才好"。少了这一半，"我根本没实现注销"和
 *    "注销成功了"两种现场在测试里读起来一模一样。
 * ② 浏览器分支照旧注册 —— 防的是把门写成"永远不注册"这一刀切错（离线打开只剩登录屏）。
 * ③ 注销失败不冒异常、不挡挂载，只留一句点名「离线缓存」的中文，且下一趟冷启还会再试（幂等）。
 *
 * 原生判据用的是真 `isNativePlatform()`（往 `globalThis.Capacitor` 上装 `Plugins` 那一份实测形状，
 * 与 `secure-store.test.ts` 同一写法），不是把 `secure-store.js` 整枚 mock 掉 —— 门本身要被判到。
 * 装配层那一格（挂载完成之后才动 SW、失败不挡挂载）在 `cold-start-sw-cleanup.test.ts`，那里真跑 `main.ts`。
 */
describe('原生（apk）分支：不注册，且把上一版留下的那一份离线缓存注销掉（R-P3-Z2）', () => {
  const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  const capScope = (): Record<string, unknown> => globalThis as unknown as Record<string, unknown>

  /** 一条真形状的旧 registration：`scope` 就是设备上量出来的那一个源，`unregister` 是注销的落点。 */
  function staleRegistration(scope = 'https://localhost/') {
    const unregister = vi.fn(async (): Promise<boolean> => true)
    return { scope, unregister }
  }

  /** 桩只给 `register` 与 `getRegistrations` 两枚方法：真容器上还有别的方法，本模块一样都不该碰。 */
  function stubContainer(register: () => Promise<unknown>, getRegistrations: () => Promise<unknown[]>): void {
    Object.defineProperty(navigator, 'serviceWorker', { value: { register, getRegistrations }, configurable: true })
  }

  beforeEach(() => {
    delete capScope()['Capacitor']
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    delete capScope()['Capacitor']
    if (originalServiceWorker === undefined) Reflect.deleteProperty(navigator, 'serviceWorker')
    else Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
  })

  it('apk 里 register 一次都不被调（安装包的资源本来就在包里，那份缓存的离线价值是零）', async () => {
    const register = vi.fn(async (): Promise<unknown> => undefined)
    const getRegistrations = vi.fn(async (): Promise<unknown[]> => [])
    stubContainer(register, getRegistrations)
    capScope()['Capacitor'] = { Plugins: {} }
    vi.stubEnv('PROD', true)
    await registerServiceWorker()
    expect(register, 'apk 里还注册 SW：换一次安装包，旧缓存就伺服上一版的界面').not.toHaveBeenCalled()
  })

  it('阳性对照：apk 里预置的那条已存在 registration 真被 unregister（只做"不再注册"对已有安装等于什么都没做）', async () => {
    const stale = staleRegistration()
    const register = vi.fn(async (): Promise<unknown> => undefined)
    const getRegistrations = vi.fn(async (): Promise<unknown[]> => [stale])
    stubContainer(register, getRegistrations)
    capScope()['Capacitor'] = { Plugins: {} }
    vi.stubEnv('PROD', true)
    await registerServiceWorker()
    expect(getRegistrations, 'apk 这一趟压根没去读已注册的名单 —— 那份旧缓存还在那台设备上伺服上一版').toHaveBeenCalledTimes(1)
    expect(stale.unregister, '读到了那一条旧 registration 却没注销它：升级后界面还是旧的，清数据才好').toHaveBeenCalledTimes(1)
    expect(register, '注销之余又在 apk 里注册了一份新的：这一格要的是包里那份，不是缓存里那份').not.toHaveBeenCalled()
  })

  it('apk 里那一份不止一条时逐条注销（清掉一条留一条 = 留下的那条照样伺服旧界面）', async () => {
    const first = staleRegistration('https://localhost/')
    const second = staleRegistration('https://localhost/list/abc')
    const register = vi.fn(async (): Promise<unknown> => undefined)
    const getRegistrations = vi.fn(async (): Promise<unknown[]> => [first, second])
    stubContainer(register, getRegistrations)
    capScope()['Capacitor'] = { Plugins: {} }
    vi.stubEnv('PROD', true)
    await registerServiceWorker()
    expect(first.unregister, '第一条没注销：它守的是根 scope，整个应用都归它伺服').toHaveBeenCalledTimes(1)
    expect(second.unregister, '只清了第一条就收工：剩下的那条同样在交上一版的页面').toHaveBeenCalledTimes(1)
    expect(register, '逐条注销的途中又回去注册了').not.toHaveBeenCalled()
  })

  it('浏览器分支照旧注册（防止把门写成"永远不注册"这一刀切错 —— 离线打开只剩登录屏）', async () => {
    const register = vi.fn(async (): Promise<unknown> => undefined)
    const getRegistrations = vi.fn(async (): Promise<unknown[]> => [staleRegistration()])
    stubContainer(register, getRegistrations)
    // 没有 Capacitor：这一趟是真浏览器（或 jsdom），离线外壳这一半边必须照旧装上。
    vi.stubEnv('PROD', true)
    await registerServiceWorker()
    expect(register, '门写成无条件 = 网页部署也没有离线外壳：离线打开只有登录屏，且一句 Tupor 的错都不留').toHaveBeenCalledWith('/sw.js', { scope: '/' })
    expect(getRegistrations, '浏览器里跑去注销 registration：把这一个部署自己的离线外壳拆掉了').not.toHaveBeenCalled()
  })

  it('apk 里注销失败不把异常冒出去，只留一句点名「离线缓存」的中文，且下一趟冷启还会再试（幂等）', async () => {
    const unregister = vi.fn(async (): Promise<never> => {
      throw new Error('桩：这一枚 registration 此刻注销不了')
    })
    const register = vi.fn(async (): Promise<unknown> => undefined)
    const getRegistrations = vi.fn(async (): Promise<unknown[]> => [{ scope: 'https://localhost/', unregister }])
    stubContainer(register, getRegistrations)
    capScope()['Capacitor'] = { Plugins: {} }
    vi.stubEnv('PROD', true)
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})
    // `resolves` 这一句断的就是"不成为未处理拒绝"：`main.ts` 那一脚是 `void`，冒出来就没人接。
    await expect(registerServiceWorker()).resolves.toBeUndefined()
    await expect(registerServiceWorker()).resolves.toBeUndefined()
    expect(unregister.mock.calls.length, '第一趟失败之后就没人再试：那份旧缓存会一直留在这台设备上').toBe(2)
    expect(register, '注销失败之后退回去注册：那正是这一格要消灭的东西').not.toHaveBeenCalled()
    const lines = errored.mock.calls.map((call) => String(call[0]))
    expect(lines.some((m) => /离线缓存/.test(m)), `那句中文没点名「离线缓存」，现场只留下一串堆栈：${lines.join(' / ')}`).toBe(true)
    expect(lines.some((m) => /注册失败/.test(m)), `把"注销不掉旧的那份"报成了"注册失败"，查的人会去查安装包：${lines.join(' / ')}`).toBe(false)
    errored.mockRestore()
  })

  it('apk 里连名单都读不到（getRegistrations 抛）时同样只留那句中文、不冒异常，且下一趟再试', async () => {
    const register = vi.fn(async (): Promise<unknown> => undefined)
    const getRegistrations = vi.fn(async (): Promise<never> => {
      throw new Error('桩：WebView 说这个源读不到 registration')
    })
    stubContainer(register, getRegistrations)
    capScope()['Capacitor'] = { Plugins: {} }
    vi.stubEnv('PROD', true)
    const errored = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(registerServiceWorker()).resolves.toBeUndefined()
    await expect(registerServiceWorker()).resolves.toBeUndefined()
    expect(getRegistrations.mock.calls.length, '读不到名单就当没有旧缓存：那是把这一格判成绿了').toBe(2)
    expect(register, '读不到名单就回去注册').not.toHaveBeenCalled()
    expect(errored.mock.calls.some((call) => /离线缓存/.test(String(call[0]))),
      `这句失败没留下点名「离线缓存」的中文：${errored.mock.calls.map((call) => String(call[0])).join(' / ')}`).toBe(true)
    errored.mockRestore()
  })
})

describe('sw.js 真的跑起来（R42-5：文本断言不算证明）', () => {
  it('/api/tasks：respondWith 一次都没被调，caches.open 一次都没被调（API 绝不缓存 = 绝不造第二份真相）', () => {
    const harness = loadSw(read('public/sw.js'), { network: async () => swResponse('不该被用到') })
    const fired = harness.fire('fetch', { method: 'GET', url: abs('/api/tasks') })
    expect(fired.responded, 'SW 接下了 /api/tasks：它要开始插手 API 响应了').toHaveLength(0)
    expect(harness.openCalls, 'SW 为 /api/tasks 开了缓存桶：缓存 API 就是第二份真相').toEqual([])
    expect(harness.fetchCalls, 'SW 自己替 /api/tasks 发了请求：浏览器那条直连通路被劫成代理').toEqual([])
  })

  it('/assets/x.js 有命中时：立刻回缓存那一格，但仍然发网络并回写（stale-while-revalidate 的"两条都动"）', async () => {
    const harness = loadSw(read('public/sw.js'), { network: async () => swResponse('fresh') })
    harness.seed(ASSETS, '/assets/x.js', swResponse('hit'))
    const fired = harness.fire('fetch', { method: 'GET', url: abs('/assets/x.js') })
    expect((await responded(fired, '/assets/x.js')).tag, '命中时该秒回缓存那一格，干等网络就不是 SWR').toBe('hit')
    expect(harness.fetchCalls.map((r) => r.url), '命中之后没发网络：缓存里的资源永远不会更新').toEqual([abs('/assets/x.js')])
    await flushMicrotasks()
    expect(harness.storedTags(ASSETS), '网络回来了却没回写').toEqual([[abs('/assets/x.js'), 'fresh']])
  })

  it('/assets/x.js 有命中但网络 reject：回落到命中那一格（断网也拿得到旧资源）', async () => {
    const harness = loadSw(read('public/sw.js'), {
      network: async () => {
        throw new Error('离线')
      },
    })
    harness.seed(ASSETS, '/assets/x.js', swResponse('hit'))
    const fired = harness.fire('fetch', { method: 'GET', url: abs('/assets/x.js') })
    expect((await responded(fired, '/assets/x.js 网络失败')).tag).toBe('hit')
  })

  it('/assets/x.js 首次没有命中：等网络并写进 assets 桶（这一格反了就是首访白屏）', async () => {
    const harness = loadSw(read('public/sw.js'), { network: async () => swResponse('fresh') })
    const fired = harness.fire('fetch', { method: 'GET', url: abs('/assets/x.js') })
    expect((await responded(fired, '/assets/x.js 首访')).tag).toBe('fresh')
    await flushMicrotasks()
    expect(harness.storedTags(ASSETS), '首访成功后没进缓存：离线就带不走这一格').toEqual([[abs('/assets/x.js'), 'fresh']])
  })

  it('/today：网络优先，并把成功响应写进外壳桶', async () => {
    const harness = loadSw(read('public/sw.js'), { network: async () => swResponse('net-today') })
    const fired = harness.fire('fetch', { method: 'GET', url: abs('/today') })
    expect((await responded(fired, '/today')).tag, '导航命中旧缓存而不是网络：改了代码刷新看不到').toBe('net-today')
    await flushMicrotasks()
    expect(harness.storedTags(SHELL), '成功的导航没进外壳桶，离线时这一跳没兜底').toEqual([[abs('/today'), 'net-today']])
  })

  it('/today 网络失败：回落到缓存里的 /index.html（R42-5③，离线打开不是白屏）', async () => {
    const harness = loadSw(read('public/sw.js'), {
      network: async () => {
        throw new Error('离线')
      },
    })
    harness.seed(SHELL, '/index.html', swResponse('shell-index'))
    const fired = harness.fire('fetch', { method: 'GET', url: abs('/today') })
    expect((await responded(fired, '/today 离线')).tag, '离线时没能回落 /index.html').toBe('shell-index')
  })

  it('/today 网络失败且缓存里什么都没有：不许把 undefined 交给 respondWith', async () => {
    const harness = loadSw(read('public/sw.js'), {
      network: async () => {
        throw new Error('离线')
      },
    })
    const fired = harness.fire('fetch', { method: 'GET', url: abs('/today') })
    const promise = fired.responded[0]
    if (promise === undefined) throw new Error('没调用 respondWith：离线时这一跳没人兜')
    await expect(promise, 'respondWith 拿到 undefined 也算应答失败：浏览器会当成 SW 故障').rejects.toBeInstanceOf(Error)
  })

  it('非 GET 与跨源请求一概不动（不挡写请求，也不劫持别的源）', () => {
    const harness = loadSw(read('public/sw.js'), { network: async () => swResponse('不该被用到') })
    const post = harness.fire('fetch', { method: 'POST', url: abs('/api/sync/pull') })
    const cross = harness.fire('fetch', { method: 'GET', url: 'https://account.example.com/authorize' })
    expect(post.responded, 'SW 接下了一个 POST：写请求被离线策略挡住了').toHaveLength(0)
    expect(cross.responded, 'SW 接下了跨源请求：SSO 那一跳被劫进离线策略里了').toHaveLength(0)
    expect(harness.openCalls, '非 GET/跨源请求也开了缓存桶').toEqual([])
  })

  it('install：SHELL_URLS 里有一格 404 时 install 仍然 resolve，其余各格都进了缓存（R42-3）', async () => {
    const urls = shellUrlsFrom(read('public/sw.js'))
    expect(urls.length, 'SHELL_URLS 是空的').toBeGreaterThan(1)
    const broken = urls[urls.length - 1]
    if (broken === undefined) throw new Error('SHELL_URLS 是空的')
    const harness = loadSw(read('public/sw.js'), {
      network: async (request) => swResponse(request.url === abs(broken) ? '404' : 'ok', request.url === abs(broken) ? 404 : 200),
    })
    const fired = harness.fire('install')
    await settled('install', fired)
    const stored = harness.storedTags(SHELL).map(([url]) => url)
    expect(stored, '404 那一格被写进缓存了').not.toContain(abs(broken))
    expect(stored.sort(), '其余各格没全进缓存：离线外壳残缺，而现场一句提示都没有').toEqual(
      urls.filter((url) => url !== broken).map(abs).sort(),
    )
    expect(harness.skipWaitingCalls(), 'install 末尾没 skipWaiting：新版本要等旧标签全关才生效')
      .toBe(1)
  })

  it('install：一格 fetch 直接 reject 时同样不拖垮 install', async () => {
    const urls = shellUrlsFrom(read('public/sw.js'))
    const broken = urls[0]
    if (broken === undefined) throw new Error('SHELL_URLS 是空的')
    const harness = loadSw(read('public/sw.js'), {
      network: async (request) => {
        if (request.url === abs(broken)) throw new Error('这一格连不上')
        return swResponse('ok')
      },
    })
    const fired = harness.fire('install')
    await settled('install', fired)
    expect(harness.storedTags(SHELL).length, '一格的网络异常把整盘缓存带走了').toBe(urls.length - 1)
  })

  it('install：precache.json 里每一块都进 assets 桶（离线点开没在线访问过的路由，靠的就是这一条）', async () => {
    const urls = shellUrlsFrom(read('public/sw.js'))
    const listed = ['/assets/SearchView-aaaa.js', '/assets/SearchView-bbbb.css', '/assets/index-cccc.js']
    const harness = loadSw(read('public/sw.js'), {
      network: async (request) => {
        if (request.url === abs('/precache.json')) return swResponse('manifest', 200, listed)
        const at = listed.map(abs).indexOf(request.url)
        return at < 0 ? swResponse('ok') : swResponse(`listed-${String(at)}`)
      },
    })
    await settled('install', harness.fire('install'))
    expect(harness.storedTags(ASSETS).map(([url]) => url).sort(), '清单里的块没全进缓存：那一屏离线还是进不去')
      .toEqual(listed.map(abs).sort())
    expect(harness.storedTags(SHELL).length, '清单那一圈挤掉了外壳那一圈').toBe(urls.length)
  })

  it('install：清单里没有的那几格被回收（桶名一直是 -v1，靠这一条不无限增长）', async () => {
    // 上一版留下的 hash 文件名先种进桶里；这一版清单只列两枚，那两枚之外的必须消失。
    const listed = ['/assets/TodayView-new.js', '/assets/index-new.js']
    const harness = loadSw(read('public/sw.js'), {
      network: async (request) => {
        if (request.url === abs('/precache.json')) return swResponse('manifest', 200, listed)
        return swResponse(request.url.endsWith('old.js') ? 'stale-should-die' : 'ok')
      },
    })
    harness.seed(ASSETS, '/assets/index-old.js', swResponse('stale-should-die'))
    harness.seed(ASSETS, '/assets/TodayView-old.js', swResponse('stale-2'))
    await settled('install', harness.fire('install'))
    expect(harness.storedTags(ASSETS).map(([url]) => url).sort(), '旧 hash 没被回收：每次发版都在用户磁盘上多一份全量产物')
      .toEqual(listed.map(abs).sort())
  })

  it('install：清单 404（dev 现场）时不许回收 —— 桶里那是 runtime 现缓存的正当产物', async () => {
    const harness = loadSw(read('public/sw.js'), {
      network: async (request) => (request.url === abs('/precache.json') ? swResponse('no-manifest', 404) : swResponse('ok')),
    })
    harness.seed(ASSETS, '/assets/RuntimeCached.js', swResponse('keep-me'))
    await settled('install', harness.fire('install'))
    expect(harness.storedTags(ASSETS).map(([url]) => url), 'dev 下一次激活把正当缓存清了：这一格删的是用户的秒开')
      .toEqual([abs('/assets/RuntimeCached.js')])
  })

  it('install：precache.json 拿不到（dev 现场就是 404）时 install 仍 resolve，外壳那一圈照旧', async () => {
    const urls = shellUrlsFrom(read('public/sw.js'))
    const harness = loadSw(read('public/sw.js'), {
      network: async (request) => (request.url === abs('/precache.json') ? swResponse('no-manifest', 404) : swResponse('ok')),
    })
    await settled('install', harness.fire('install'))
    expect(harness.storedTags(SHELL).length, '清单 404 把外壳那一圈也带走了').toBe(urls.length)
    expect(harness.storedTags(ASSETS), '404 的清单也往里写了东西').toEqual([])
    expect(harness.skipWaitingCalls(), '清单缺失就不 skipWaiting：dev 下 SW 永远装不完').toBe(1)
  })

  it('install：清单形状不对就整份跳过，不抛也不落一格', async () => {
    // 混进一个非字符串 / 是对象 / 是 null / 是字符串 —— 四种都不是"字符串数组"，
    // 逐格 typeof 检查比 try/catch 便宜，也更该由这一格钉住：清单是构建产物，产歪了没人会看见。
    for (const body of [['/assets/a.js', 42], { 0: '/assets/a.js' }, null, '/assets/a.js']) {
      const harness = loadSw(read('public/sw.js'), {
        network: async (request) => (request.url === abs('/precache.json') ? swResponse('manifest', 200, body) : swResponse('ok')),
      })
      await settled('install', harness.fire('install'))
      expect(harness.storedTags(ASSETS), `形状不对的清单没被整份拒掉：${JSON.stringify(body)}`).toEqual([])
    }
  })

  it('install：清单里坏一格（reject 或 404）只丢那一格，其余各格仍进缓存', async () => {
    const listed = ['/assets/good.js', '/assets/reject.js', '/assets/gone.js']
    const harness = loadSw(read('public/sw.js'), {
      network: async (request) => {
        if (request.url === abs('/precache.json')) return swResponse('manifest', 200, listed)
        if (request.url === abs('/assets/reject.js')) throw new Error('这一块下不来')
        if (request.url === abs('/assets/gone.js')) return swResponse('gone', 404)
        return swResponse(request.url === abs('/assets/good.js') ? 'good' : 'ok')
      },
    })
    await settled('install', harness.fire('install'))
    expect(harness.storedTags(ASSETS), '一格下不来就把整份清单丢了').toEqual([[abs('/assets/good.js'), 'good']])
  })

  it('activate：只留当前两个桶，旧版本的桶全清掉，并 clients.claim 接管', async () => {
    const harness = loadSw(read('public/sw.js'), { network: async () => swResponse('不该被用到') })
    harness.seed(SHELL, '/index.html', swResponse('current-shell'))
    harness.seed(ASSETS, '/assets/x.js', swResponse('current-asset'))
    harness.seed('tupor-shell-v0', '/index.html', swResponse('old-shell'))
    harness.seed('tupor-assets-v0', '/assets/x.js', swResponse('old-asset'))
    harness.seed('tupor-experiment', '/x', swResponse('junk'))
    const fired = harness.fire('activate')
    await settled('activate', fired)
    expect(harness.deleteCalls.slice().sort(), '清旧桶的名单不对：留下的就是永久占盘的旧外壳').toEqual(
      ['tupor-assets-v0', 'tupor-experiment', 'tupor-shell-v0'].sort(),
    )
    expect(harness.hasCache(SHELL), '当前外壳桶被自己清掉了').toBe(true)
    expect(harness.hasCache(ASSETS), '当前资源桶被自己清掉了').toBe(true)
    expect(harness.claimCalls(), '没 claim：skipWaiting 之后旧标签页还拿不到新 SW').toBe(1)
  })
})

describe('sw.js 的 push 与 notificationclick（Task 2d / spec §7.3 第 4 点、§7.4）', () => {
  it('push：silent_if_focused 为真且屏幕上有可见窗口时不弹通知，只更新角标（前台抑制）', async () => {
    const harness = swWithPush()
    harness.seedWindows('/today')
    await settled('push', harness.fire('push', { data: { text: () => pushText() } }))
    expect(harness.notifications, '页面就开着还弹一条：用户当着面被喊第二次').toHaveLength(0)
    expect(harness.badgeCalls, '抑制不等于什么都不做：角标是这一发唯一的痕迹').toHaveLength(1)
    // 阳性对照：同一份载荷，屏幕上没有窗口 —— 必须弹得出来，否则上面那两条是"永远不弹"的假绿。
    const bare = swWithPush()
    await settled('push', bare.fire('push', { data: { text: () => pushText() } }))
    expect(bare.notifications, '前台抑制那一支把 showNotification 整个摘掉时，这一格就是那条红').toHaveLength(1)
    // 后台标签页不算"看得见"：抑制的条件是**可见**的 client，不是"任何一个窗口"。
    const hidden = swWithPush()
    hidden.seedHiddenWindows('/today')
    await settled('push', hidden.fire('push', { data: { text: () => pushText() } }))
    expect(hidden.notifications, '把判据写成"有窗口就抑制"，切到后台的人就一条都收不到了').toHaveLength(1)
    expect(hidden.badgeCalls, '隐藏那一支不该动角标').toHaveLength(0)
  })

  it('push：tag 用的是载荷里的 tupor-<task_id>，同一任务的多条通知互相覆盖而不是叠一摞', async () => {
    const harness = swWithPush()
    await settled('push', harness.fire('push', { data: { text: () => pushText({ title: '买牛奶' }) } }))
    await settled('push', harness.fire('push', { data: { text: () => pushText({ title: '再买一次牛奶' }) } }))
    await settled('push', harness.fire('push', { data: { text: () => pushText({ title: '交周报', tag: 'tupor-other', deep: '/task/other' }) } }))
    expect(harness.notifications.map((n) => n.options.tag),
      '两条同 tag + 一条别的 tag：tag 丢了或每条换一个，通知栏就叠一摞"买牛奶"').toEqual(
      [`tupor-${TASK}`, `tupor-${TASK}`, 'tupor-other'],
    )
    // 载荷里没有 tag（服务器以外的来源、或以后加了第二种载荷形状）：不许留下 undefined ——
    // 没有 tag 的通知每一条都是新的一摞。
    const notag = swWithPush()
    await settled('push', notag.fire('push', { data: { text: () => pushText({ tag: undefined }) } }))
    expect(String(notag.notifications[0]?.options.tag), '缺省 tag 也要有，否则同一任务的通知会叠起来')
      .toMatch(/^tupor-/u)
  })

  it('notificationclick：屏幕上已有窗口就聚焦它，一个都没有才 openWindow 到 data.deep', async () => {
    const warm = swWithPush()
    warm.seedWindows('/today')
    await settled('notificationclick', warm.fire('notificationclick', { notification: { data: { deep: `/task/${TASK}` } } }))
    expect(warm.focusCalls, '已有窗口时再开一个是把同一个人变成两个标签页').toEqual([abs('/today')])
    expect(warm.openWindowCalls, '聚焦那一支不许同时再开一扇窗').toEqual([])

    const cold = swWithPush()
    await settled('notificationclick', cold.fire('notificationclick', { notification: { data: { deep: `/task/${TASK}` } } }))
    expect(cold.openWindowCalls, '没有窗口时必须开到那条任务那一屏（深链由 SW 自己的 origin 拼）')
      .toEqual([abs(`/task/${TASK}`)])
    expect(cold.focusCalls).toEqual([])

    // `data.deep` 是字符串，不是"任何地址都开得"的许可证：站外的值一律退到站内首页。
    const hostile = swWithPush()
    await settled('notificationclick', hostile.fire('notificationclick', { notification: { data: { deep: 'https://evil.test/steal' } } }))
    expect(hostile.openWindowCalls, '点击通知跳到别人的域名：通知是钓鱼链接的另一块皮')
      .toEqual([abs('/')])
    const relative = swWithPush()
    await settled('notificationclick', relative.fire('notificationclick', { notification: { data: { deep: '//evil.test/steal' } } }))
    expect(relative.openWindowCalls, '协议相对写法（//host）在 new URL 里会变成另一个源，同样不许跟').toEqual([abs('/')])
  })

  it('push 载荷里的标题与正文当纯文本：带 <script> 也只是字符串，SW 不拼 HTML（spec §12 第三条）', async () => {
    const harness = swWithPush()
    const dirty = '<img src=x onerror=alert(1)>'
    await settled('push', harness.fire('push', { data: { text: () => pushText({ title: dirty, body: dirty }) } }))
    expect(harness.notifications).toHaveLength(1)
    expect(harness.notifications[0]?.title, '标题被改写 = 有人在 SW 里动了 HTML').toBe(dirty)
    expect(harness.notifications[0]?.options.body, '正文被改写 = 同上').toBe(dirty)
    expect(harness.notifications[0]?.options.data, 'deep 要原样带回去给 notificationclick 用').toEqual({ deep: `/task/${TASK}` })
    const source = read('public/sw.js')
    expect(source, 'SW 里出现了 HTML 拼装面：没有 HTML 就没有 XSS 面').not.toMatch(/innerHTML|outerHTML|document\.write|createContextualFragment|insertAdjacentHTML/)
  })

  it('push：载荷读不出对象时一句 warn、一条通知都不弹（内容不明的通知比没有通知更糟）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const raw of ['not json', 'null', '"只有一串字"', '[1,2]', '']) {
      const harness = swWithPush()
      await settled('push', harness.fire('push', { data: { text: () => raw } }))
      expect(harness.notifications, `载荷 ${JSON.stringify(raw)} 不该弹出任何东西`).toHaveLength(0)
    }
    expect(warn, '一声不吭地丢掉一条推送，现场读起来就是"推送坏了"').toHaveBeenCalled()
    warn.mockRestore()
  })

  it('push 与 notificationclick 都走 waitUntil（不 waitUntil 浏览器就当成处理失败，通知可能根本不显示）', async () => {
    const harness = swWithPush()
    const fired = harness.fire('push', { data: { text: () => pushText() } })
    expect(fired.waits, 'push 没调用 waitUntil：SW 可能在处理完之前就被杀掉了').toHaveLength(1)
    const click = harness.fire('notificationclick', { notification: { data: { deep: `/task/${TASK}` } } })
    expect(click.waits, 'notificationclick 没调用 waitUntil：同上').toHaveLength(1)
  })
})

describe('sw.js 源码级护栏（保留，但按 R42-5 不再是唯一判据）', () => {
  it('两个缓存桶名与本文件的常量同字面量（改版本后缀请连同上面那组行为用例一起改）', () => {
    const names = read('public/sw.js').match(/tupor-[a-z]+-v\d/g) ?? []
    expect(names, '桶名出现了本文件没预料到的写法，行为用例会静默失配').toEqual(expect.arrayContaining([SHELL, ASSETS]))
    expect(new Set(names).size, '除 SHELL/ASSETS 之外还出现了第三个桶名：行为用例读不到它').toBe(2)
  })

  it('API 那一格在 respondWith 之前 return，也没有任何 cacheableResponse 式的兜底', () => {
    const source = read('public/sw.js')
    expect(source).toContain("u.pathname.startsWith('/api/')")
    expect(source).toMatch(/networkOnly|fetch\(request\)/)
    expect(source).not.toMatch(/cacheableResponse[\s\S]{0,80}\/api\//)
  })

  it('activate 段真的在删旧桶（keys + delete）', () => {
    const source = read('public/sw.js')
    // 允许换行缩进：`caches\n  .keys()` 与 `caches.keys()` 是同一件事，源码排版不该成为判据。
    expect(source).toMatch(/caches\s*\.\s*keys\s*\(/)
    expect(source).toMatch(/caches\s*\.\s*delete\s*\(/)
  })

  it('install 走的是逐格 fetch→判 ok→put，而不是 c.addAll（R42-3：一格 404 就全盘失败）', () => {
    const source = read('public/sw.js')
    expect(source, 'addAll 回来了：一格 404 就整盘 install 失败').not.toMatch(/\.addAll\(/)
    expect(source, '没看到逐格 put').toMatch(/\.put\(/)
  })

  it('SW 取的清单地址 == vite 插件发的那份文件名（改一边不改另一边，离线就是静默降级）', () => {
    // 这一对字面量分处两个文件、由两个 hook 消费：`fileName: 'precache.json'` 是构建期写盘的那个名字，
    // `PRECACHE_URL = '/precache.json'` 是 install 期去取它的那个地址。谁被重命名而另一边没跟上，
    // 现场都是"清单 404 → 一块路由都没缓存 → 离线进不去没访问过的屏"，而 build 与 test 都不会红。
    const inSw = /const PRECACHE_URL\s*=\s*['"]([^'"]+)['"]/.exec(read('public/sw.js'))?.[1]
    const inPlugin = /fileName:\s*['"]([^'"]+)['"]/.exec(read('precache-plugin.ts'))?.[1]
    if (inSw === undefined || inPlugin === undefined) {
      throw new Error(`没在两处各找到那份字面量：sw.js=${String(inSw)} 插件=${String(inPlugin)}`)
    }
    expect(inSw, `清单地址与构建产物的名字对不上（插件发 ${inPlugin}，SW 取 ${inSw}）`).toBe(`/${inPlugin}`)
  })
})
