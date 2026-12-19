/*
 * Tupor 离线外壳（Task 32）。原生 SW，不引 Workbox：策略只有三条，手写更可控。
 *
 * 三条策略，顺序即优先级：
 *   /api/*       一律不动 —— 本地优先已保证离线可写，缓存 API 等于造出第二份真相
 *   /assets/*    stale-while-revalidate —— 构建产物带 hash，旧那一格照样跑得动，秒开优先
 *   其余同源 GET  network-first，失败回落缓存里的 /index.html —— 离线打开不是白屏
 *
 * 没有给 /auth/ 开特例（R42-4）：`skipWaiting()` + `clients.claim()` 会当场接管页面，
 * 包括正在 `/auth/callback?sso_code=…` 的那一跳 —— 这不是 bug。已核实 `src/lib/sso.ts` 的
 * `consumeSsoCode()` 读的是 location 上的查询串与 sessionStorage，不读响应体，而 claim 之后
 * 那条导航走的正是下面的 network-first 分支（网络优先，失败才回落），登录链不受影响。
 * 一个不缓存 API、导航走网络的 SW，对 /auth/callback 的处理本来就该和普通导航一样；
 * 加特例只是多一条没人验证的代码路径。
 *
 * 桶名不带版本号也能保持干净：SHELL 那五枚每次 install 覆盖写，ASSETS 每次 install 按**当轮清单**回收多余的
 * 格子（见 precacheAll 里那一段）。真要改的是策略而不是文件名，才需要把两处 -v1 一起加一号 —— activate
 * 那一段会把旧桶整个清掉；桶名字面量由 apps/web/test/pwa.test.ts 的「两个缓存桶名」那条钉住。
 */
/// <reference lib="webworker" />
/**
 * `scope` 只是 `self` 的一个带类型的别名：`public/**` 不在 `apps/web/tsconfig.json` 的 include 里，
 * `npm run typecheck` 看不见这个文件（报告 §7 给控制器留了那条待办）。加上这层 JSDoc 之后，
 * 单跑 `npx tsc --checkJs --noEmit --allowJs --target ES2023 --lib ES2023,WebWorker
 * apps/web/public/sw.js` 是干净的 —— 没有它，`self` 只是 `WorkerGlobalScope`，
 * `skipWaiting` / `clients` / `event.respondWith` 全都不存在，写错一个方法名没有任何门禁会响。
 *
 * @type {ServiceWorkerGlobalScope}
 */
const scope = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self))
const SHELL = 'tupor-shell-v1'
const ASSETS = 'tupor-assets-v1'
const SHELL_URLS = ['/', '/index.html', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png']
/**
 * 懒加载清单：由 `vite.config.ts` 的 `precacheManifest()` 在构建时生成为 `dist/precache.json`，
 * 内容就是这一版的 `*.js` / `*.css`（不含 `.map`）。install 时把它们一次性放进 **ASSETS 桶**，
 * 之后 `/assets/*` 那条 stale-while-revalidate 自然命中 —— 离线点开一屏从没在线访问过的路由，
 * 拿到的不该是"停在正在载入"，而该是那一屏本身（判据见 e2e 的「PWA 离线外壳」那一组）。
 *
 * 为什么不单开一个桶：这些就是 assets，桶名一变 activate 那一段的清理逻辑要同步改，
 * 而多一个桶名只是让"发版时记得加一号"的地方多一处。
 */
const PRECACHE_URL = '/precache.json'

/** 清单的形状判据：只认字符串数组。dev 下这文件根本不存在（404），于是当成"没有清单"，不是报错。 */
const asUrlList = (/** @type {unknown} */ value) =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? /** @type {string[]} */ (value)
    : []

/**
 * install 的全部工作：外壳那一圈 + 懒加载清单那一圈。两圈用的是同一套写法 ——
 * 逐格 fetch、判 ok、put，坏一格就跳过那一格，绝不让 install 因此 reject。
 *
 * 为什么不用 `c.addAll`：它任一 URL 非 2xx 就整体 reject，现场是「SW 装上了但一格都没缓存，
 * 离线打开还是白屏」，而没有任何界面会告诉你（R42-3）。
 */
const precacheAll = async () => {
  const shell = await caches.open(SHELL)
  for (const url of SHELL_URLS) {
    const res = await fetch(url).catch(() => null)
    if (res !== null && res.ok) await shell.put(url, res)
  }

  const assets = await caches.open(ASSETS)
  const manifest = await fetch(PRECACHE_URL).catch(() => null)
  if (manifest === null || !manifest.ok) return
  /** @type {unknown} */
  const parsed = await manifest.json().catch(() => null)
  const list = asUrlList(parsed)
  // 先回收"这一版清单里没有"的那几格：每次发版换的是文件名里那个 hash，而桶名一直是 -v1，
  // 不清就是每发一版在用户磁盘上多留一份全量产物、永不回收（审查 I4 点出的就是这一格）。
  // 只在清单真拿到的时候清：dev 下它是 404，此刻桶里躺着的是 runtime 现缓存的正当产物，删了才是自残。
  const keep = new Set(list.map((url) => new URL(url, scope.location.origin).href))
  for (const entry of await assets.keys()) {
    if (!keep.has(entry.url)) await assets.delete(entry.url)
  }
  for (const url of list) {
    const res = await fetch(url).catch(() => null)
    if (res !== null && res.ok) await assets.put(url, res)
  }
}

scope.addEventListener('install', (event) => {
  event.waitUntil(precacheAll().then(() => scope.skipWaiting()))
})

scope.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== SHELL && key !== ASSETS).map((key) => caches.delete(key))))
      .then(() => scope.clients.claim()),
  )
})

scope.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  const u = new URL(request.url)
  if (u.origin !== scope.location.origin) return
  // API 一律直连网络：既不 respondWith 也不碰 caches，留给浏览器那条直连通路。
  if (u.pathname.startsWith('/api/')) return
  if (u.pathname.startsWith('/assets/')) {
    event.respondWith(staleWhileRevalidate(request))
    return
  }
  event.respondWith(networkFirst(request))
})

/* ------------------------------------------------------------------ *
 * Web Push 的接收面（P3 批2 / spec §7.3 第 4 点、§7.4）
 * ------------------------------------------------------------------ */

/**
 * 载荷里读不出 `tag` 时的缺省值。**没有 tag 的通知每一条都是新的一摞**，
 * 所以缺省也必须是一个 tag（同一来源的缺省通知之间仍然互相覆盖，不会叠起来）。
 */
const NOTIFICATION_TAG = 'tupor-push'

/**
 * 站内路径的唯一判据：只收以 `/` 开头、且不是 `//` 开头的那一串。
 * 为什么要单独把 `//` 挑出来：`new URL('//evil.test/x', origin)` 得到的是 **evil.test** ——
 * 协议相对写法在浏览器眼里是另一个源，而 `data.deep` 是一个字符串，不是"任何地址都开得"的许可证。
 *
 * @param {unknown} value
 * @returns {string | null}
 */
const internalPath = (value) => {
  if (typeof value !== 'string' || value === '') return null
  if (!value.startsWith('/') || value.startsWith('//')) return null
  return value
}

/** 只认非空字符串，其余（数字、对象、`undefined`、空串）退到缺省值：通知里不许出现 "undefined"。 */
const textOr = (
  /** @type {unknown} */ value,
  /** @type {string} */ fallback,
) => (typeof value === 'string' && value !== '' ? value : fallback)

/**
 * 载荷是服务器 `apps/server/src/push/channels.ts` 的 `buildPushPayload()` 序列化出来的 JSON。
 * 顶层不是对象（`null` / 字符串 / 数组）一律算"读不出东西"：内容不明的通知比没有通知更糟，
 * 而这里读的是**已经解密**的文本，所以非 JSON 只可能是对面发错了东西或以后改了形状。
 *
 * @param {string | null} raw
 * @returns {Record<string, unknown> | null}
 */
const payloadOf = (raw) => {
  if (raw === null) return null
  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? /** @type {Record<string, unknown>} */ (parsed)
    : null
}

/**
 * 屏幕上有没有**看得见**的窗口：判据是 `visibilityState === 'visible'`，不是"存在任何一个 client"。
 * 后者是一个真实的错法：用户切到后台标签页时，按"存在窗口"抑制就等于一条都收不到（用例点名这一格）。
 *
 * @returns {Promise<boolean>}
 */
async function hasVisibleClient() {
  const windows = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true })
  return windows.some((client) => client.visibilityState === 'visible')
}

/**
 * `push` 事件：解密交给浏览器，这里只做三件事 —— 读字段、判前台抑制、把纯文本交给 `showNotification`。
 * 不拼 HTML、不做实体转义（spec §12 第三条：没有 HTML 就没有 XSS 面）。
 *
 * @param {PushEvent} event
 */
async function handlePush(event) {
  const payload = payloadOf(typeof event.data === 'object' && event.data !== null ? event.data.text() : null)
  if (payload === null) {
    console.warn('Tupor 收到一条读不出内容的推送，已丢弃（载荷不是本站那个形状）')
    return
  }
  const deep = internalPath(payload.deep) ?? internalPath(payload.url)
  const tag = textOr(payload.tag, NOTIFICATION_TAG)
  if (payload.silent_if_focused === true && (await hasVisibleClient())) {
    // 前台抑制：这一发不发通知，改为把角标顶起来 —— 用户就在页面上，不该再当着面喊第二次，
    // 但"有一条到期了"这件事仍然要留下痕迹（什么都不做的话，现场读起来像推送坏了）。
    // `setAppBadge` 是 Badging API，TypeScript 的 DOM/WebWorker 两份 lib 里都还没有它，
    // 所以在这里自带一份窄声明而不是 `any`：只有"有没有这个方法"这一格需要类型可查。
    const withBadge = /** @type {ServiceWorkerRegistration & { setAppBadge?: (count?: number) => Promise<void> }} */ (
      scope.registration
    )
    if (typeof withBadge.setAppBadge === 'function') await withBadge.setAppBadge(1)
    return
  }
  await scope.registration.showNotification(
    textOr(payload.title, 'Tupor 提醒'),
    {
      body: textOr(payload.body, '有一条提醒到期了'),
      tag,
      data: { deep },
    },
  )
}

scope.addEventListener('push', (event) => {
  event.waitUntil(handlePush(event))
})

/**
 * `notificationclick`：先聚焦已有的窗口，一条都没有才开新窗。
 * 两件事故意**没**做，各有一句理由：
 * - 不给已有的窗口导航到 `data.deep` —— 那需要应用侧有一个 `message` 监听器，本期没有实现它，
 *   加一句没人收的 `postMessage` 等于留一段观测不到的代码（spec §7.4 那句也只承诺"聚焦已有窗口"）。
 *   这一格已交回控制器（2d 报告）。
 * - 不调 `event.notification.close()` —— 浏览器在 click 之后自己关，写出来只是一行没人验过的代码。
 *
 * @param {NotificationEvent} event
 */
async function handleNotificationClick(event) {
  const data = /** @type {Record<string, unknown> | undefined} */ (
    typeof event.notification === 'object' && event.notification !== null ? event.notification.data : undefined
  )
  const deep = internalPath(data?.deep) ?? '/'
  const windows = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const first = windows[0]
  if (first !== undefined) {
    await first.focus()
    return
  }
  await scope.clients.openWindow(new URL(deep, scope.location.origin).href)
}

scope.addEventListener('notificationclick', (event) => {
  event.waitUntil(handleNotificationClick(event))
})

/**
 * 有命中就先回缓存那一格，同时仍然发网络并回写（"两条都动"）；
 * 没有命中才等网络。网络失败时命中那一格照样端得出来。
 *
 * @param {RequestInfo} request
 * @returns {Promise<Response>}
 */
async function staleWhileRevalidate(request) {
  const cache = await caches.open(ASSETS)
  const hit = await cache.match(request)
  const fresh = fetch(request).then((res) => {
    if (res.ok) void cache.put(request, res.clone())
    return res
  })
  if (hit !== undefined) {
    // 后台这一发失败就什么也不做：命中那一格已经答出去了，不该因为断网把一个成功的应答改成 rejection。
    void fresh.catch(() => undefined)
    return hit
  }
  return fresh
}

/**
 * 网络优先；只有网络真的打不出去才读缓存，最后兜到 /index.html。
 *
 * @param {RequestInfo} request
 * @returns {Promise<Response>}
 */
async function networkFirst(request) {
  const res = await fetch(request).catch(() => null)
  if (res !== null) {
    if (res.ok) {
      const cache = await caches.open(SHELL)
      await cache.put(request, res.clone())
    }
    return res
  }
  const hit = await caches.match(request)
  if (hit !== undefined) return hit
  const shell = await caches.match('/index.html')
  if (shell !== undefined) return shell
  // 离线且外壳桶里连 /index.html 都没有：宁可这一跳大声失败，也不把 undefined 交给 respondWith ——
  // 后者在浏览器里是一句 TypeError，而现场只留下「页面打不开」。
  throw new Error('Tupor 离线外壳里没有 /index.html')
}
