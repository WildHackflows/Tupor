import { describe, expect, it } from 'vitest'
import { precacheManifest } from '../precache-plugin.js'

/**
 * `precache.json` 那份清单的筛法。它存在的理由只有一句话：**离线时点开一屏从没在线访问过的路由，
 * 现在进得去**（判据由 `apps/web/e2e/app.spec.ts`「PWA 离线外壳」那一组盯着，那次是它先红的）。
 * e2e 只能证到"路由块确实在清单里"，证不到"map、图片、外壳那几枚没混进来"—— 后三条是本文件管的，
 * 它们各自对应一次会静默发生、没人会看见的浪费（缓存 1.1MB 的 map、两处各写一份迟早对不上的外壳）。
 */
type BundleItem = { type: string; fileName: string }

const FAKE_BUNDLE: Record<string, BundleItem> = {
  'assets/index-Cdn7UPfs.js': { type: 'chunk', fileName: 'assets/index-Cdn7UPfs.js' },
  'assets/SearchView-D62xiTPz.js': { type: 'chunk', fileName: 'assets/SearchView-D62xiTPz.js' },
  'assets/SearchView-CCCssREg.css': { type: 'asset', fileName: 'assets/SearchView-CCCssREg.css' },
  'assets/index-Cdn7UPfs.js.map': { type: 'asset', fileName: 'assets/index-Cdn7UPfs.js.map' },
  'assets/logo-D1uezmM8.svg': { type: 'asset', fileName: 'assets/logo-D1uezmM8.svg' },
  'index.html': { type: 'asset', fileName: 'index.html' },
  'manifest.webmanifest': { type: 'asset', fileName: 'manifest.webmanifest' },
  'icons/icon-192.png': { type: 'asset', fileName: 'icons/icon-192.png' },
}

/** 跑一次钩子，把 emitFile 的内容收成 `{ fileName -> source }`；钩子不是函数就直接判失败，不许静默跳过。 */
const emitPrecache = (bundle: Record<string, BundleItem>): Record<string, string> => {
  const emitted: Record<string, string> = {}
  const hook = precacheManifest().generateBundle
  if (typeof hook !== 'function') throw new Error('generateBundle 钩子不是函数：插件形态变了，这一格等于没测')
  const context = { emitFile: (file: { type: string; fileName: string; source: string }) => {
    if (file.type !== 'asset') throw new Error(`emitFile 的 type=${file.type}，清单应当是 asset`)
    emitted[file.fileName] = file.source
  } }
  // 钩子只用到 `this.emitFile` 与 bundle，前两参数都不碰，所以这里给最小形状而不是真 Rollup 类型。
  // `this` 必须由 `.call` 绑上 —— 写成 `f(context, {}, bundle)` 是普通调用，钩子里的 this 就是 undefined
  // （这一步我先踩过一次：四格全红在 `Cannot read properties of undefined (reading 'emitFile')`）。
  const invoke = hook as unknown as (this: unknown, options: unknown, bundle: unknown) => void
  invoke.call(context, {}, bundle)
  return emitted
}

const readList = (bundle: Record<string, BundleItem>): string[] => {
  const emitted = emitPrecache(bundle)
  expect(Object.keys(emitted), '钩子必须恰好发出一份文件').toEqual(['precache.json'])
  const source = emitted['precache.json']
  if (source === undefined) throw new Error('钩子只报了文件名，没带内容')
  const parsed: unknown = JSON.parse(source)
  if (!Array.isArray(parsed)) throw new Error('precache.json 不是数组')
  return parsed as string[]
}

describe('precacheManifest：install 时预缓存的那份清单怎么筛', () => {
  it('只留 js 与 css，其余一律不进（map / 图片 / 外壳那几枚）', () => {
    expect(readList(FAKE_BUNDLE)).toEqual([
      '/assets/SearchView-CCCssREg.css',
      '/assets/SearchView-D62xiTPz.js',
      '/assets/index-Cdn7UPfs.js',
    ])
  })

  it('路由的 js 块一定在清单里 —— 离线进不去的那一屏就是缺这一条', () => {
    // rollup 把 JS 记成 `chunk`、把 CSS 记成 `asset`（vite 的 css 插件是 emitFile 出来的）。
    // 这一条盯的就是"顺手按 type==='asset' 筛"会得到一份全是 css、一块 js 都没有的清单。
    const list = readList(FAKE_BUNDLE)
    expect(list).toContain('/assets/SearchView-D62xiTPz.js')
    expect(list).toContain('/assets/index-Cdn7UPfs.js')
  })

  it('外壳那五枚由 SHELL_URLS 管，清单里不许重复出现', () => {
    const list = readList(FAKE_BUNDLE)
    const shell = list.filter((u) => u.endsWith('.html') || u.endsWith('.png') || u.endsWith('.webmanifest'))
    expect(shell, '清单只负责懒加载的东西，两处各写一份迟早对不上').toEqual([])
  })

  it('空 bundle 也发一份空清单，不抛 —— 装不上清单不等于装不上外壳', () => {
    expect(readList({})).toEqual([])
  })
})
