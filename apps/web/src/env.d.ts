/// <reference types="vite/client" />

/**
 * 前端构建期注入的三个变量（R34-6）。
 *
 * 窄化写在这里而不是 `env.ts` 里写 `import.meta.env.VITE_SSO_BASE as string`：
 * `import.meta.env` 的索引签名是 `any`，`as string` 只是"我已经知道它是 string"的断言 ——
 * 断言之后的 `??` 在类型上恒不触发，运行时却可能真是 `undefined`，于是登录跳到 `undefined/authorize`。
 * 声明成可选属性，取值侧就必须真的处理"没给"这一格。
 */
interface ImportMetaEnv {
  readonly VITE_SSO_BASE?: string
  readonly VITE_SSO_CLIENT_ID?: string
  /**
   * 推送订阅要用的 VAPID **公钥**（base64url，65 字节未压缩 P-256 点）。
   * 同样声明成可选：没配就是"本站开不了浏览器通知"，`lib/push.ts` 认的是这一个空值形态。
   */
  readonly VITE_VAPID_PUBLIC_KEY?: string
  /**
   * API 的地址。空 = 同源相对路径（Web 部署），apk / 桌面这类"文档 Origin 不是服务器 Origin"的
   * 壳必须给它一个绝对地址。同样声明成可选：没给就是同源那一路，`env.ts` 的 `pick` 负责兜。
   */
  readonly VITE_API_BASE?: string
}
