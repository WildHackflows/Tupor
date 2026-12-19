import type { Plugin } from 'vite'

/**
 * 把这一版 dist 里所有**会被懒加载**的文件列成 `precache.json`，交给 SW 在 install 时一次缓存完。
 *
 * 为什么需要它（2026-10-05 一条 e2e 抓出来的）：SW 对 `/assets/` 下的块是 stale-while-revalidate，
 * 于是某个路由块**只有在线访问过一次**才进得了缓存。离线时点侧栏里那屏从没去过的路由，
 * 拿到的不是"降级可用"，是 `Unable to preload CSS for /assets/SearchView-xxxx.css` →
 * 整条装配 reject、界面停在"正在载入…"。判据与那条用例在 `apps/web/e2e/app.spec.ts` 的
 * 「PWA 离线外壳」那一组；它在这次修复前必红。
 *
 * 为什么单独一个文件而不是写在 `vite.config.ts` 里：那份文件里 `import { defineConfig } from 'vite'`
 * 是运行时导入，会在 jsdom 环境下把 esbuild 拖进来并当场抛 "new TextEncoder().encode('') instanceof
 * Uint8Array is incorrectly false"。这里的 `Plugin` 是 `import type`，编译期就没了，
 * 于是 `apps/web/test/precache-manifest.test.ts` 能直接跑这份筛法。
 *
 * 三条写法上的取舍：
 * ① 用 `generateBundle` + `emitFile`，不 import `node:fs`/`node:path` —— apps/web 下的 ts 与 vue
 *   都在「前端不许拖进宿主能力」那条 lint 门里，为了列个文件名去开豁免不值。
 * ② 排除 `.map`：`sourcemap: true` 让 map 有 1.1MB 量级，缓存它换不来任何离线能力（map 只在 devtools 里读）。
 * ③ 不写 `/index.html`、`/manifest.webmanifest`、图标那几枚 —— 外壳桶 `SHELL_URLS` 已经管着，
 *   两处各写一份迟早对不上；这份清单只负责"懒加载的东西"。
 *
 * 筛的是 `fileName` 的后缀，不看 `item.type`：rollup 把 JS 产物记成 `chunk`、把 CSS 记成 `asset`
 * （vite 的 css 插件是 emitFile 出来的），只筛 `asset` 会得到一份"全是 css、没有一块 js"的清单。
 */
export const precacheManifest = (): Plugin => ({
  name: 'tupor-precache-manifest',
  // `enforce: 'post'` 才有资格看到最终产物；这个钩子的输出顺序不影响正确性，但意图要写明白。
  enforce: 'post',
  generateBundle(_options, bundle) {
    const urls = Object.values(bundle)
      .filter((item) => /\.(js|css)$/.test(item.fileName))
      .map((item) => `/${item.fileName}`)
      .sort()
    // 构建断言：precache 清单里的每一格都必须在 bundle 里真实存在。少了这一格，
    // 如果 precache.json 被误用（或产物与清单不同步），SW 会把一个不存在的文件塞进缓存，
    // 现场是"离线时白屏"。因为这份清单就是从 bundle 里筛出来的，所以正常构建不会触发；
    // 触发就意味着有外部逻辑改了清单或产物被部分删除。
    const fileNames = new Set(Object.values(bundle).map((item) => item.fileName))
    const missing = urls.filter((u) => !fileNames.has(u.slice(1)))
    if (missing.length > 0) {
      throw new Error(`precache.json 里有 ${String(missing.length)} 项在产物中不存在：${missing.slice(0, 5).join(', ')}…`)
    }
    this.emitFile({ type: 'asset', fileName: 'precache.json', source: `${JSON.stringify(urls, null, 0)}\n` })
  },
})
