import { createRouter, createWebHistory, type RouteLocationNormalized, type RouteRecordRaw, type Router, type RouterHistory } from 'vue-router'
import { consumeSsoCode } from './lib/sso.js'
import { probe, session } from './stores/session.js'

/**
 * 路由与守卫（spec §4 的登录链路 + §10 的那九屏，P4 第五批之后是十屏：多了「专注」；Task 21 再多一屏
 * `/share-target` —— 它不在 §10 那十屏之内，是系统分享的落地屏，入口只有 manifest 那份 `share_target`）。
 * 每一屏都要在 `apps/web/test/shell.test.ts` 的 `LANDED` 名单里有一格 —— 那里有一条结构护栏
 * 拿这张路由表对照，漏一屏就红（`/focus` 当初就是靠这条护栏补上的）。
 *
 * `/auth/callback` 必须是**一条真的路由记录**（R35-14）：它是 sso.ts 里 `CALLBACK_PATH` 那条注册回跳
 * 地址，两边同字面量。缺它时现场看着"能用"——它会落到 `/:any(.*)` 兜底 `redirect: '/today'`，
 * 而兜底 redirect 先跑就等于把地址栏里的 `sso_code` 在挂载之前丢掉。
 */

declare module 'vue-router' {
  interface RouteMeta {
    /** 公开壳：身份没探明（unknown）或这台浏览器没有身份（anon）时只渲染这一类路由。 */
    public?: boolean
  }
}

export const routes: RouteRecordRaw[] = [
  { path: '/', redirect: '/today' },
  { path: '/login', component: () => import('./views/LoginView.vue'), meta: { public: true } },
  { path: '/auth/callback', component: () => import('./views/LoginView.vue'), meta: { public: true } },
  { path: '/today', component: () => import('./views/TodayView.vue') },
  { path: '/inbox', component: () => import('./views/InboxView.vue') },
  { path: '/list/:id', component: () => import('./views/ListView.vue'), props: true },
  { path: '/tags', component: () => import('./views/TagsView.vue') },
  { path: '/calendar', component: () => import('./views/CalendarView.vue') },
  { path: '/focus', component: () => import('./views/FocusView.vue') },
  { path: '/stats', component: () => import('./views/StatsView.vue') },
  { path: '/search', component: () => import('./views/SearchView.vue') },
  { path: '/trash', component: () => import('./views/TrashView.vue') },
  { path: '/settings', component: () => import('./views/SettingsView.vue') },
  // Task 21：manifest 里那份 `share_target` 的收件处。`method` 只能是 GET（R-P3-V-5②），
  // 于是三件内容从 query 进来（`action: '/share-target?title={title}&text={text}&url={url}'`）。
  // 写在 catch-all **之前**是为了读起来与匹配结果一致，不是因为顺序决定命中：
  // vue-router 4 的 matcher 按路径打分插入（`node_modules/vue-router/dist/vue-router.mjs:695` 的 `insertMatcher()`
  // → `:870` 的二分 → `:554` 的 `comparePathParserScore`，分数表 `:412-422`：`Static=40` / `Dynamic=20` / `BonusWildcard=−50`），
  // 静态段永远先于 `/:any(.*)` 命中。真正兜住"分享地址没被兜底 redirect 吃掉"的是 `share-target.test.ts` 与 e2e 那两格真导航。
  { path: '/share-target', component: () => import('./views/ShareTargetView.vue') },
  // Task 25a：装到手机上之后那三格权限（通知 / 精确闹钟 / 电池优化）。同样写在 `/:any(.*)` **之前**，
  // 但顺序在这里不决定命中 —— vue-router 4 的 matcher 按分数插入（源码行号见上面 `/share-target` 那条注释）：
  // 静态段 40 分、通配参数段 20−50 分，所以兜底那条永远排最后。
  // 真判据是 `phone-setup.test.ts` 那条**真导航**（落在这一屏并渲染出三条卡片）+ `shell.test.ts` 的 LANDED 名单；
  // 同文件里那条"顺序在前"钉的是写法一致（它有牙：把这条挪到兜底之后就红，但界面照样能进，别把它当行为兜底）。
  { path: '/phone-setup', component: () => import('./views/PhoneSetupView.vue') },
  // R35-11：P1 不打算做「这页不存在」那一屏，任意错地址都回到今日。
  { path: '/:any(.*)', redirect: '/today' },
]

/**
 * 公开壳的**唯一**判据（R35-2）：只有「身份还没探明」与「这台浏览器现在没有属于任何人的库」两种状态
 * 才把用户挡在应用之外。
 *
 * `'expired'`（会话失效）不在这一格里：那条链路的语义是"身份、本地库、未推的改动都还在、还能写"，
 * 把它当未登录处理等于用另一种形式把用户的数据藏起来 —— 违 spec §6「登录失效绝不清空本地数据」
 * 在读侧的那一半。`App.vue` 与本文件的守卫读的都是这里，正文那两处 `!== 'authed'` 已按裁决换掉。
 */
export const isPublicShell = (): boolean => session.state === 'unknown' || session.state === 'anon'

/**
 * 全局前置守卫：**只发现、不兑换**（R35-13）。
 *
 * 兑换归登录页上用户那一下点击（`confirmPendingLogin()`），守卫里做一次兑换就是把每次导航
 * 都变成一次可能的 `POST /api/sso/exchange`。`consumeSsoCode()` 现在是同步的发现函数，不 await。
 *
 * 身份还没探明时先 `probe()`，而 `probe()` 的失败从此分两种读（R45-2②）：
 * ① 服务器答了却没给身份 → `anon` → 这一跳落 `/login`（照旧）；
 * ② 连不上但本机记着上一次确认过的身份 → `expired` + 那条库已立起来 → **不是**公开壳，
 *    用户进的是自己的那一屏（本地优先的读侧）；
 * ③ 连不上且本机从没记过身份 → 异常照旧抛给下面那两处 `.catch`，状态留在 `unknown` → `/login`
 *    （R45-3 的诚实边界，不是漏实现）。
 * 关键是**不许把异常冒给 router.isReady()**，那会让 `main.ts` 在挂载之前就断掉，现场是白屏。
 */
async function guard(to: RouteLocationNormalized): Promise<string | boolean> {
  consumeSsoCode()
  if (session.state === 'unknown') await probe().catch((e: unknown): false => {
    console.error('身份探测失败（服务器不可达？），界面停在「正在载入…」：', e)
    return false
  })

  if (to.meta.public) {
    // 已登录的用户不必停在登录页；`expired` 主动来这里是要重新登录，不赶他走也不拦他。
    return session.state === 'authed' && to.path === '/login' ? '/today' : true
  }
  if (isPublicShell()) return '/login'
  return true
}

/** 造一台带着上述守卫的路由器（测试传 memory history，生产用默认的 web history）。 */
export function createAppRouter(history: RouterHistory = createWebHistory()): Router {
  const router = createRouter({ history, routes })
  router.beforeEach(guard)
  return router
}

export const router = createAppRouter()
