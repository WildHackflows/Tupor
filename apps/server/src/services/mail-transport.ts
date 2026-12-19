import type { ServerConfig } from '../config.js'

/**
 * 邮件投递口（P2 Task 15 / spec R-P2-9）。
 *
 * 这一份里只有两样东西：一个**窄端口**（`MailTransport`）与它的唯一生产实现
 * （`nodemailer` 的可选适配）。为什么端口是注入的、而不是让调度器直接 new 一个 SMTP 客户端：
 * 本机没有 SMTP 凭证、`nodemailer` 至今不是依赖（spec §10 第 5 格），用例只能注入假口来点数
 * "发了几封、第几封抛错"；真 SMTP 那一格留在 `tools/smoke-mail.mjs`（本地假 SMTP 服务）与
 * 文档的欠账表，不假装在单测里验过。
 *
 * `nodemailer` **不进 `package.json`**，用**动态 import** 加载（spec R-P2-9 原文）。三条后果，每条都有受害者：
 *
 * 1. 写成静态 `import nodemailer from 'nodemailer'` → `npm run typecheck` / `build` 当场红
 *    （类型解析不到模块），于是 CI 在"装不装这个可选依赖"这件事上被焊死；动态 import 让
 *    "没装"只在运行期表现为**一条中文提示 + 通道关闭**，而不是 `ERR_MODULE_NOT_FOUND` 把进程带走。
 * 2. 动态 import 的说明符必须是**变量**（`const specifier = 'nodemailer'; await import(specifier)`）：
 *    写成字面量 `import('nodemailer')` 时 TypeScript 仍会去解析模块与类型，在没装的机器上
 *    照样报 `Cannot find module 'nodemailer'` —— 那就等于静态 import 了。
 * 3. 加载失败**只**关掉邮件通道，不抛：邮件提醒是旁路能力，不该让整台服务器起不来
 *    （与 `config.ts` 的 `vapidOf()` 同一条"回而不抛"口径；差别是这里要额外说清"没装"与"配错"是两回事）。
 */

/** 一条待投递的邮件。字段就是适配器要交给 SMTP 的那几样，没有第二层模型。 */
export interface MailMessage {
  from: string
  to: string
  subject: string
  text: string
}

/** 投递端口。生产实现是 `nodemailer`；用例与 `smoke-mail` 注入自己的实现。 */
export interface MailTransport {
  send(message: MailMessage): Promise<void>
}

/** 加载器只依赖这两个动作：用例可以传一个只收集警告的假 logger。 */
export interface MailLog {
  warn(message: string): void
  error(message: string): void
}

export type MailTransportLog = MailLog

/** `diff` 的最小形状：只认 `nodemailer` 实际交出来的那几个成员，避免把它的类型带进编译面。 */
interface NodemailerModule {
  createTransport?: (options: Record<string, unknown>) => {
    sendMail(message: Record<string, unknown>): Promise<unknown>
  } | null
}
interface NodemailerDefaultExport {
  createTransport?: NodemailerModule['createTransport']
}

export interface LoadMailTransportOptions {
  /**
   * 动态 import 的接缝。**缺省是真的 `await import(specifier)`**；用例传一个抛
   * `Cannot find module 'nodemailer'` 的假加载器，就能在没装的机器上稳定复现"缺依赖"那一支。
   */
  importModule?: (specifier: string) => Promise<unknown>
}

/**
 * 缺依赖时的那句中文。写成导出的常量而不是散在代码里的字面量：`mail-reminder.test.ts` 与
 * `tools/smoke-mail.mjs` 都要断同一句话，抄第二份就是"哪天改文案只改一处"的老病。
 */
export const NODEMAILER_MISSING_NOTICE =
  '没装 nodemailer，邮件通道关闭：邮件提醒本轮及以后都不会发出。' +
  '本仓不把 nodemailer 放进依赖（它是可选实现），需要真发信时由部署方自行安装，' +
  '不装也不影响服务器启动与其它通道。'

/** 模块形状不对（装了一个同名但没 `createTransport` 的东西）时的那句中文。 */
const NODEMAILER_BAD_SHAPE_NOTICE =
  'nodemailer 加载到了但不是可用的形状（没有 createTransport），邮件通道关闭：' +
  '这通常是同名包或损坏的安装，卸载重装正确的 nodemailer 之后重启即可。'

/**
 * 解析生产投递口。返回 `null` = **邮件通道不启用**（三种情形：配置里没有 smtp、没装 nodemailer、
 * 装了但形状不对），调用方（调度器）据此停摆；不抛异常。
 *
 * 为什么 `cfg.smtp === null` 时**不吭声**：那是本机与开发的常态（与 `vapidOf()` 的"三枚全空不喊"同一条），
 * 而半套/形态错已经在 `config.ts` 的 `smtpOf()` 里喊过一次了 —— 一个配置错误只在配置层说一遍。
 */
/** 一套 SMTP 连接参数；全局配置与用户自定义共用这一份形状。 */
export interface SmtpSettings {
  host: string
  port: number
  secure: boolean
  user: string | null
  pass: string | null
  from: string
}

/**
 * 按一套 SMTP 参数解析投递口（全局配置与用户自定义都走这里）。
 * 返回 `null` = 没装 nodemailer / 形状不对；`cfg.smtp === null` 的"未配置"由调用方先判。
 */
export async function loadSmtpTransport(
  smtp: SmtpSettings,
  log: MailTransportLog = console,
  opts: LoadMailTransportOptions = {},
): Promise<MailTransport | null> {
  const specifier = 'nodemailer'
  const importModule = opts.importModule ?? ((name: string): Promise<unknown> => import(name))
  let loaded: unknown
  try {
    loaded = await importModule(specifier)
  } catch {
    log.warn(NODEMAILER_MISSING_NOTICE)
    return null
  }

  const moduleShape = loaded as NodemailerModule & { default?: NodemailerDefaultExport } | null
  const createTransport = moduleShape?.createTransport ?? moduleShape?.default?.createTransport
  if (typeof createTransport !== 'function') {
    log.warn(NODEMAILER_BAD_SHAPE_NOTICE)
    return null
  }

  const options: Record<string, unknown> = { host: smtp.host, port: smtp.port, secure: smtp.secure }
  if (smtp.user !== null && smtp.pass !== null) options.auth = { user: smtp.user, pass: smtp.pass }
  const client = createTransport(options)
  if (client === null) {
    log.warn(NODEMAILER_BAD_SHAPE_NOTICE)
    return null
  }

  return {
    send: async (message: MailMessage): Promise<void> => {
      await client.sendMail({
        from: smtp.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
      })
    },
  }
}

/**
 * 全局 SMTP 配置的解析入口（保留原签名）。`cfg.smtp === null` 时安静地回 `null`：
 * 本机/开发环境不配 SMTP 是常态；用户自定义 SMTP 走 `loadSmtpTransport`。
 */
export async function loadMailTransport(
  cfg: ServerConfig,
  log: MailTransportLog = console,
  opts: LoadMailTransportOptions = {},
): Promise<MailTransport | null> {
  const smtp = cfg.smtp
  if (smtp === null) return null
  return loadSmtpTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465,
    user: smtp.user,
    pass: smtp.pass,
    from: smtp.from,
  }, log, opts)
}
