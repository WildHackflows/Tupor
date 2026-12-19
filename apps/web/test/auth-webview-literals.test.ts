import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * 应用内 WebView 登录的源码形状护栏（P3 鉴权整合）。
 *
 * 为什么是"读源码"而不是跑 Android 用例：本仓没有 Java 单测跑手，真机/模拟器那一格归 `smoke:android`
 * （批5），而"这扇窗只认 http/https、回跳只在 WebViewClient 这一层拦、成功出口只有 RESULT_OK 一条"
 * 这几件事在源码级就能钉死。形状借 `share-activity-literals.test.ts` / `widget-provider-literals.test.ts`
 * 那一族：**纯负向断言不许当唯一判据，每格配阳性对照**（否则文件被清空、正则扫了个寂寞也全绿）。
 *
 * 这里钉的是**形状**，不是行为：`shouldOverrideUrlLoading` 真被 WebView 调到、302 真被拦到，
 * 只有设备上那一条能证明。源码这一层能防的是"有人顺手把出口开在别处"。
 */

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string): string => readFileSync(path.join(WEB_ROOT, rel), 'utf8')

const AUTH_ACTIVITY = '../android/android/app/src/main/java/top/wildcreator/tupor/AuthWebViewActivity.java'
const PLUGIN = '../android/android/app/src/main/java/top/wildcreator/tupor/TuporDeepLinkPlugin.java'
const MANIFEST = '../android/android/app/src/main/AndroidManifest.xml'
const LAYOUT = '../android/android/app/src/main/res/layout/activity_auth_webview.xml'

/** 去注释（块注释 + 整行行注释），与 `share-activity-literals.test.ts` 同一形状：注释里提"不许用 X"不算用了 X。 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
}

/**
 * 取清单里某个 activity 的整块（自闭合或带子节点两种写法都认），找不到就抛。
 * 判"自闭合"必须看**开标签自己的** `>` —— 子节点里 `<action … />` 那些 `/>` 会先把 `indexOf` 骗走，
 * 于是 MainActivity 那一块会在第一个 intent-filter 中间被截断，`android:scheme="tupor"` 就扫不到。
 */
function activityBlock(xml: string, simpleName: string): string {
  const marker = `android:name=".${simpleName}"`
  const at = xml.indexOf(marker)
  if (at < 0) throw new Error(`清单里没有 .${simpleName} —— 注册没了，插件 startActivity 会 ActivityNotFound`)
  const open = xml.lastIndexOf('<activity', at)
  const openEnd = xml.indexOf('>', at)
  if (openEnd < 0) throw new Error(`.${simpleName} 的开标签没有收尾`)
  if (xml[openEnd - 1] === '/') return xml.slice(open, openEnd + 1)
  const close = xml.indexOf('</activity>', openEnd)
  if (close < 0) throw new Error(`.${simpleName} 那一块 activity 没找到 </activity>`)
  return xml.slice(open, close + '</activity>'.length)
}

describe('应用内登录窗口：只加载 http/https，回跳只认 tupor://', () => {
  it('scheme 白名单落在两条导航入口上（shouldOverrideUrlLoading + onPageStarted）', () => {
    const bare = stripComments(read(AUTH_ACTIVITY))
    // 阳性对照：两条入口都在（只写一条时"有些重定向不走 shouldOverrideUrlLoading"就没人接）。
    expect((bare.match(/shouldOverrideUrlLoading/g) ?? []).length,
      'shouldOverrideUrlLoading 没了 —— 302 到 tupor:// 那一跳没人接，窗口停在错误页上').toBeGreaterThanOrEqual(1)
    expect((bare.match(/onPageStarted/g) ?? []).length,
      'onPageStarted 没了 —— WebView 版本差异下有些重定向不走 shouldOverrideUrlLoading，真机上会"偶尔收不到凭据"')
      .toBeGreaterThanOrEqual(1)
    // 判据本身：两个 scheme 都在白名单里比较，且只认这两个。
    expect(bare).toContain('"http"')
    expect(bare).toContain('"https"')
    for (const ghost of ['"file"', '"content"', '"javascript"']) {
      expect(bare.includes(ghost), `白名单里出现了 ${ghost} —— 登录窗口不该能加载本地文件/内联脚本`)
        .toBe(false)
    }
  })

  it('`tupor://` 回跳在这一层被拦下，且 RESULT_OK 只有一处（唯一成功出口）', () => {
    const bare = stripComments(read(AUTH_ACTIVITY))
    expect(bare).toContain('"tupor://"')
    // 唯一成功出口：多一条 setResult(RESULT_OK) 就是多一种"凭据从哪儿来"的答案。
    expect((bare.match(/setResult\(\s*RESULT_OK/g) ?? []).length,
      'RESULT_OK 的出口不止一处 —— 成功路径必须只有 succeed() 那一条').toBe(1)
    expect((bare.match(/RESULT_CANCELED/g) ?? []).length,
      '取消那一支不见了 —— 关窗/返回键就回不出"这一趟没成"').toBeGreaterThanOrEqual(1)
    // 成功时原样交回 URL，不在原生侧解析凭据（口径 3：解析与落盘只归 JS）。
    expect(bare).toContain('putExtra(EXTRA_RESULT_URL')
  })

  it('不给页面开 JS 桥 / 本地文件 / 混合内容（这是登录页，不是浏览器）', () => {
    const bare = stripComments(read(AUTH_ACTIVITY))
    for (const ghost of [
      'addJavascriptInterface',
      'setAllowUniversalAccessFromFileURLs',
      'setJavaScriptCanOpenWindowsAutomatically',
      'MIXED_CONTENT_ALWAYS_ALLOW',
      'MIXED_CONTENT_COMPATIBILITY_MODE',
    ]) {
      expect(bare.includes(ghost), `AuthWebViewActivity 里出现了 ${ghost} —— 登录页是外部站点，不该拿到壳的能力`)
        .toBe(false)
    }
    // 文件/内容访问：只许关一次，且必须是 false（写成参数或再补一条 true 都会被数出来）。
    for (const setter of ['setAllowFileAccess(', 'setAllowContentAccess(']) {
      expect(bare.split(setter).length - 1,
        `${setter} 出现了不止一次 —— 后一条很可能把前一条关掉的门又打开了`).toBe(1)
      expect(bare).toContain(`${setter}false)`)
    }
    // 阳性对照：登录页本身要能跑（JS + DOM storage），且只加载插件传进来那一个地址。
    expect(bare).toContain('setJavaScriptEnabled(true)')
    expect(bare).toContain('setDomStorageEnabled(true)')
    expect(bare).toContain('MIXED_CONTENT_NEVER_ALLOW')
    expect((bare.match(/\.loadUrl\(/g) ?? []).length,
      'loadUrl 不止一处 —— 这扇窗只该加载插件传进来的登录页').toBe(1)
  })

  it('两条取消路径都在（返回键 + 关闭按钮），onDestroy 真的销毁 WebView', () => {
    const bare = stripComments(read(AUTH_ACTIVITY))
    expect(bare).toContain('onBackPressed')
    expect(bare).toContain('canGoBack()')
    expect(bare).toContain('goBack()')
    expect(bare).toContain('setOnClickListener')
    expect(bare).toContain('cancelAndFinish()')
    // 阳性对照：两条路径收在同一个方法上，且那个方法回的是 RESULT_CANCELED（不是 RESULT_OK）。
    const cancel = /private void cancelAndFinish\(\) \{([\s\S]*?)\n    \}/.exec(bare)
    if (cancel === null) throw new Error('cancelAndFinish 没找到 —— 取消路径的形状要跟着重写')
    const cancelBody = cancel[1] ?? ''
    expect(cancelBody).toContain('RESULT_CANCELED')
    expect(cancelBody).not.toContain('RESULT_OK')
    expect(bare).toContain('onDestroy')
    expect(bare).toContain('.destroy()')
  })

  it('布局里有 WebView 与关闭按钮（第二道取消出口是看得见的，不只是返回键）', () => {
    const xml = read(LAYOUT)
    expect(xml).toContain('@+id/auth_webview')
    expect(xml).toContain('<WebView')
    expect(xml).toContain('@+id/auth_close')
  })
})

describe('插件那一侧：openAuth 只开应用内窗口，回跳只从 RESULT_OK 取', () => {
  it('openAuth 与 openExternal 同一道 scheme 门（url 非空 + 只放 http/https）', () => {
    const bare = stripComments(read(PLUGIN))
    // `@PluginMethod` 不能少：Capacitor 按它把方法编进插件表，JS 侧代理只认表里那几枚 ——
    // 少了注解，`openAuth` 在 JS 上就是 Unimplemented（而 Java 侧看起来一切正常）。
    const method = /@PluginMethod\s+public void openAuth\(PluginCall call\) \{([\s\S]*?)\n    \}/.exec(bare)
    if (method === null) throw new Error('openAuth 没找到（或缺 @PluginMethod）—— JS 侧 openAuth 会落到 Unimplemented')
    const body = method[1] ?? ''
    expect(body).toContain('"http"')
    expect(body).toContain('"https"')
    expect(body).toContain('call.reject')
    // 应用内这一条不许退化成"再开一次外部浏览器"：那正是这一刀要换掉的东西。
    expect(body).not.toContain('ACTION_VIEW')
    expect(body).not.toContain('openExternal')
  })

  it('用 startActivityForResult 拉起 AuthWebViewActivity，回调名 authResult', () => {
    const bare = stripComments(read(PLUGIN))
    expect(bare).toContain('AuthWebViewActivity.class')
    expect(bare).toMatch(/startActivityForResult\(\s*call\s*,\s*intent\s*,\s*"authResult"\s*\)/)
    // 注解与方法名必须成对：Capacitor 在插件 load 时按注解把名字配对，写错就是"调用永远不回来"。
    expect(bare).toMatch(/@ActivityCallback\s+private void authResult\(PluginCall call, ActivityResult result\)/)
  })

  it('RESULT_OK + 非空 url 才 resolve {url}，其余一律空对象（关窗 → JS 侧 {url:null}）', () => {
    const bare = stripComments(read(PLUGIN))
    const cb = /@ActivityCallback\s+private void authResult\(PluginCall call, ActivityResult result\) \{([\s\S]*?)\n    \}/.exec(bare)
    if (cb === null) throw new Error('authResult 没找到 —— 上一格会先红，这一格不该单独空转')
    const body = cb[1] ?? ''
    expect(body).toContain('Activity.RESULT_OK')
    expect(body).toContain('ret.put("url"')
    expect(body).toContain('call.resolve(ret)')
    expect(body).toContain('call.resolve(new JSObject())')
    // 顺序有意义：成功那一支必须先 return，兜底放在前面会把真回跳也吞成"登录没有完成"。
    expect(body.indexOf('call.resolve(ret)'),
      '兜底的空对象写在成功分支之前 —— 真回跳也会被吞成"登录没有完成"')
      .toBeLessThan(body.indexOf('call.resolve(new JSObject())'))
  })

  it('回跳那枚 extra 的键只有一处定义：插件读的是 Activity 的常量，不是手敲的字面量', () => {
    const bare = stripComments(read(PLUGIN))
    expect(bare).toContain('AuthWebViewActivity.EXTRA_START_URL')
    expect(bare).toContain('AuthWebViewActivity.EXTRA_RESULT_URL')
    // 手敲 `putExtra("url", …)` / `getStringExtra("url")` 就是两份口径；拼错那一次的症状是静默"登录没有完成"。
    for (const call of ['putExtra(', 'getStringExtra(']) {
      expect(bare.includes(`${call}"`), `插件里手敲了 ${call}"…" 的字面量键 —— 键名只能来自 Activity 的常量`)
        .toBe(false)
    }
  })
})

describe('清单：这扇窗不导出、也不是深链入口', () => {
  it('.AuthWebViewActivity 是 exported=false，且没有任何 intent-filter', () => {
    const xml = read(MANIFEST)
    const block = activityBlock(xml, 'AuthWebViewActivity')
    expect(block).toContain('android:exported="false"')
    expect(block.includes('intent-filter'),
      '给了 intent-filter —— 这扇窗就变成外部应用能开的入口，登录页可以由别人挑').toBe(false)
    expect(block).toContain('android:theme="@style/AppTheme.NoActionBar"')
  })

  it('`tupor://` 的入口仍然只有 MainActivity 一处（回跳不靠这扇窗收）', () => {
    const xml = read(MANIFEST)
    const main = activityBlock(xml, 'MainActivity')
    expect(main).toContain('android:scheme="tupor"')
    expect(xml.match(/android:scheme="tupor"/g) ?? [],
      '`tupor://` 被注册到了不止一个 activity 上 —— 系统会问用户"用哪个打开"，回跳从此不确定').toHaveLength(1)
  })
})
