import { API_BASE, CLIENT_ID, SSO_BASE } from '../env.js'
import { desktopFacade, type AuthStartResult } from './native.js'
import { openLoginPage } from './native-login.js'
import { isNativePlatform } from './secure-store.js'
import { startLogin } from './sso.js'

/**
 * 「用户点了登录」这一件事的唯一入口（三端各一条实现，界面只调这一个函数）。
 *
 * 为什么要把三端收成一份：`LoginView.vue` 此前直接拼了三条分支（桌面导航、原生开外部浏览器、
 * 网页跳认证中心），每加一条端上登录通路就要在视图里再插一条 `if`，而"哪一端走哪条"这件事
 * 与登录视图的排版毫无关系。收成一份之后，视图只关心 `{ok, reason}` 这两个字段。
 *
 * 三条通路的现状：
 * ① **桌面壳**：交给主进程开一个**应用内登录窗口**（`desktopFacade().startLogin`）。渲染进程不导航、
 *    不碰令牌；主进程在窗口里拦下 `tupor://auth#…` 回跳并落凭据。**不再走 `shell.openExternal`**
 *    —— 那是安装版"点登录整窗卡死"的现场（Windows 上 `ShellExecuteW` 在 UI 线程里等 shell 解析
 *    关联，默认浏览器/UWP 关联坏掉时把主进程一起吊住），也不再依赖 `tupor://` 协议键是否注册。
 * ② **原生壳（apk）**：交给 `lib/native-login.ts` 的 `openLoginPage`。它优先走**应用内 WebView**
 *    （`TuporDeepLink.openAuth`），没有那座桥时才回落到系统浏览器 + 深链。
 * ③ **网页**：整页跳认证中心，回跳由 `/auth/callback` 消费（既有口径一字未改）。
 *
 * 失败一律回 `{ok:false, reason}` 而不是抛：登录屏要把那句话显示出来，而不是让它变成一条
 * 没人接的 unhandled rejection（视图里那一格 `role="alert"` 就是它的落点）。
 */

export type { AuthStartResult }

/** 当前这一份产物跑在哪一种壳里。只用于文案与测试，不用来分支业务。 */
export function authEntryKind(): 'desktop' | 'native' | 'web' {
  if (desktopFacade() !== null) return 'desktop'
  if (isNativePlatform()) return 'native'
  return 'web'
}

export async function startAuth(): Promise<AuthStartResult> {
  const desktop = desktopFacade()
  if (desktop !== null) {
    if (desktop.startLogin === undefined) {
      // 旧壳（preload 还没有这一枚方法）没有应用内登录窗口。**不许**回落到 `location.href`：
      // 那条路会再走一遍 `shell.openExternal`，也就是把这一版要修掉的卡死重新引回来。
      return { ok: false, reason: '当前桌面版本不支持应用内登录，请更新到最新版后重试。' }
    }
    try {
      return await desktop.startLogin()
    } catch (e: unknown) {
      return { ok: false, reason: `应用内登录窗口没能打开：${e instanceof Error ? e.message : String(e)}` }
    }
  }

  if (isNativePlatform()) {
    // 没配 API 地址就把 apk 构建出来是一个静默的坑：相对路径会打到壳内的文件服务器上，
    // 症状是"点了登录什么也没发生"。与其让用户猜，不如在这一格把缺的那枚变量说出来。
    if (!API_BASE) return { ok: false, reason: '这个安装包没有配置 API 地址（构建前的 VITE_API_BASE），登录发起不了。' }
    try {
      return await openLoginPage(API_BASE)
    } catch (e: unknown) {
      return { ok: false, reason: `没能打开登录页：${e instanceof Error ? e.message : String(e)}` }
    }
  }

  // 网页：整页跳转由浏览器接管，回跳落在 `/auth/callback`。
  startLogin(SSO_BASE, CLIENT_ID, '/today')
  return { ok: true }
}
