import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import App from '../src/App.vue'

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string): string => readFileSync(path.join(WEB_ROOT, rel), 'utf8')

describe('前端骨架', () => {
  it('挂载后渲染出中文的空态文案，不是白屏', () => {
    const w = mount(App)
    expect(w.text()).toContain('正在载入')
    expect(w.find('#app-shell').exists()).toBe(true)
  })
  it('根节点带 data-theme=auto（浅色为默认，深色只在移动断点跟随系统）', () => {
    const w = mount(App)
    expect(w.attributes('data-theme')).toBe('auto')
  })
})

describe('脚手架结构守卫', () => {
  it('index.html 不许出现 CSP meta；manifest 与图标 link 必须挂上且指向的文件真在盘上（R42-1 翻正 R32-7 那两格）', () => {
    const html = read('index.html')
    // 大小写不敏感：`http-equiv` 的属性值在 HTML 里就是不区分大小写的，只比字面量会放过 `content-security-policy`。
    expect(/content-security-policy/i.test(html), 'CSP 的唯一权威来源是服务端下发的头（middleware/security.ts 的 CSP_HEADER）').toBe(false)
    // ↓ 下面两格原本是「Task 32 之前还不许挂」的临时守卫，现在翻成正向断言。
    //   只断「link 出现了」不够：指向一个不存在的文件同样是没人报错的假现场，所以还要 existsSync 那一路。
    const hrefsOf = (rel: string): string[] =>
      [...html.matchAll(/<link\b[^>]*>/gi)]
        .map((match) => match[0])
        .filter((tag) => new RegExp(`\\brel=["']${rel}["']`, 'i').test(tag))
        .map((tag) => /\bhref=["']([^"']+)["']/i.exec(tag)?.[1])
        .filter((href): href is string => href !== undefined)
    const manifestHrefs = hrefsOf('manifest')
    expect(manifestHrefs.length, '没挂 manifest link 就没有安装提示（Task 32 之后这一格不许是假的）').toBe(1)
    expect(hrefsOf('icon').length, '没挂 icon link：标签页与安装面板都是默认地球').toBeGreaterThan(0)
    for (const href of [...manifestHrefs, ...hrefsOf('icon')]) {
      const onDisk = path.join(WEB_ROOT, 'public', href.replace(/^\//, ''))
      expect(existsSync(onDisk), `link 指向 ${href}，public/ 下却没有这个文件（指向空气的 link 蒙不过去）`).toBe(true)
    }
  })

  it('index.html 保住 #app 挂载点与 /src/main.ts 入口', () => {
    const html = read('index.html')
    expect(/<div id=["']app["']>\s*<\/div>/i.test(html), 'main.ts 挂的是 #app，改了这一格 build 产物就白屏').toBe(true)
    expect(/<script type=["']module["'] src=["']\/src\/main\.ts["']><\/script>/i.test(html)).toBe(true)
    expect(/<html lang=["']zh-CN["']/i.test(html), '用户可见文案一律中文，lang 也得是 zh-CN').toBe(true)
  })

  it('tokens.css 把下游要用的设计令牌全定义出来', () => {
    const css = read('src/styles/tokens.css')
    const declared = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]))
    for (const token of ['--bg', '--fg', '--muted', '--line', '--accent', '--danger', '--radius', '--sp-1', '--sp-2', '--sp-3', '--sp-4']) {
      expect(declared.has(token), `${token} 被删掉了：M5 的视图与 Task 24 的外壳都在读它`).toBe(true)
    }
  })

  it('env.d.ts 只引 vite/client，不许放 *.vue 的 shim（R32-1）', () => {
    const dts = read('src/env.d.ts')
    expect(/reference types="vite\/client"/.test(dts), 'import.meta.env 与静态资源 import 要靠这一行').toBe(true)
    // shim 一进来 vue-tsc 就把每个组件当成 DefineComponent<{}, {}, any>，props 与模板一律不校验；M5 有人嫌烦就会加回来，得让它当场变红。
    expect(/declare\s+module\s+['"]\*\.vue['"]/.test(dts), '*.vue 的 shim 等于给前端开后门，与"禁止 as any"同条纪律').toBe(false)
  })
})
