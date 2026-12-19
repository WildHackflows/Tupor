/**
 * 前端环境变量（spec §4：登录跳转要知道认证中心地址与 client_id）。
 *
 * 只有 `pick` 一处兜底，取值一律写成"没给或是空串就用缺省"：
 * 空串是真实存在的现场（`.env` 里写了 `VITE_SSO_BASE=`），`??` 挡不住它，`as string` 连 undefined 都挡不住。
 * 变量的类型在 `src/env.d.ts` 的 `ImportMetaEnv` 里声明，这里不做断言（R34-6）。
 */
const pick = (value: string | undefined, fallback: string): string => (value && value.length > 0 ? value : fallback)

export const SSO_BASE = pick(import.meta.env.VITE_SSO_BASE, 'http://localhost:4000')
export const CLIENT_ID = pick(import.meta.env.VITE_SSO_CLIENT_ID, 'tupor-dev')
/**
 * API 的地址。缺省空串 = **同源相对路径**，那是 Web 部署的形态（nginx 把 SPA 与 `/api/*` 放在同一个 origin）。
 *
 * apk 里必须给绝对地址：外壳的文档 Origin 实测是 `https://localhost`（Capacitor 的 `androidScheme`），
 * 相对路径会打到那台本机文件服务器上去 —— 症状是"每个请求都 404/连不上，而界面看着像离线"。
 *
 * 两个已知约束，都不许在这一层偷偷绕开：
 * ① 跨 origin 就要 CORS —— 服务器只认 `ALLOWED_ORIGINS` 里点名过的那个 Origin，
 *    名单为空时**一个 ACAO 头都不发**（批2 Task 10 的口径），于是浏览器把每个响应吃掉；
 * ② 指 `http://` 的地址在 https 页面里是 mixed content，会被拦 —— 所以开发期用
 *    `adb reverse` 或本地同源代理，而不是把站点换成 http。
 */
export const API_BASE = pick(import.meta.env.VITE_API_BASE, '')
/**
 * 自建 VAPID 的**公钥**（base64url 的 65 字节未压缩 P-256 点，`0x04` 开头），
 * 也就是 `PushManager.subscribe({applicationServerKey})` 的那一枚。
 *
 * 为什么这一枚的缺省是空串而不是"随便给一枚"：另外两枚的缺省（本机认证中心地址、`tupor-dev`）是
 * "本地跑得起来"的形态，而推送公钥**不能凭空造一个** —— 随便填一串会让浏览器订上一条永远签不出去的
 * 订阅（现场是"推送不响"）。空串才是可诊断的：`lib/push.ts` 读到空串就回一句"本站没有配置推送公钥"，
 * 不开那一发订阅请求。私钥永远不在这里（它是服务器侧的 `VAPID_PRIVATE_KEY`，前端拿到就等于
 * 谁都能冒充本站签发推送）。兜底仍然只在 `pick` 里发生（R34-6 那条守卫认的就是这一格）。
 */
export const VAPID_PUBLIC_KEY = pick(import.meta.env.VITE_VAPID_PUBLIC_KEY, '')
