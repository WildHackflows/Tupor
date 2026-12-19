/**
 * `tools/native-stack.mjs` 的声明（照 `tools/android-grids.d.mts` / `tools/deeplink-link.d.mts` 那两份的形状）。
 *
 * 为什么要有这一份：`tools/` 整目录在 `tsconfig` 的 `include` 外面，本仓不给工具层开 `allowJs`；
 * 而 `apps/server/test/android-gradle-invocation.test.ts` 要静态 import 这里的 `gradleInvocation`
 * —— 没有这一份，`tsc -p apps/server/tsconfig.test.json` 报 TS7016（隐式 any），`npm run typecheck` 就红，
 * 而 typecheck 是常设门禁之一。本仓在这件事上只有两种活法：写一份薄薄的声明，或者放宽 strict ——
 * 选前者（2026-10-11 实测：不写就是这两条错，build 因为先跑 typecheck 一起红）。
 *
 * 只声明有 TS 消费者的那一枚（`gradleInvocation`）与它的返回形状；其余导出（`run`/`jdkOrDie`/
 * `createApkBuilder`/`startServerStack`/`requireFreePort`/`netPortBusy`/`APK_PATH`/`APK_REL`）目前没有
 * TS 侧读者，**故意不声明** —— 哪天有 TS 文件去 import 它们，会当场报"没有那个导出成员"，
 * 那是一条响的失败，比"隐式 any 地用着"好。要加就顺手把签名与注释补真。
 */

export interface GradleInvocation {
  /** 绝对路径：win32 上是那个 gradle 工程目录里的 `gradlew.bat`，别的平台是不带后缀的 `gradlew`。 */
  exe: string
  /** 传给 gradle 的参数（含那条 JVM 覆盖参数）；`--quiet` 或 `--console=plain` 由 `opts.quiet` 决定。 */
  args: string[]
  /**  gradle 工程根（`apps/android/android`），不是 `apps/android` 那层包根。 */
  cwd: string
  /** 只带 `JAVA_HOME` 一枚 —— 与 `-D…` 那枚必须同时给，只给 `-D` 时 wrapper 脚本自己会报 JAVA_HOME is not set。 */
  env: { JAVA_HOME: string }
}

export interface GradleInvocationOptions {
  /** gradle 任务名，缺省 `assembleDebug`；只认字母数字与冒号。 */
  task?: string
  /** true 走 `--quiet`（设备冒烟要收输出），false 走 `--console=plain`（给人看进度）。 */
  quiet?: boolean
}

/**
 * "平台 → 可执行名 + 参数"的唯一出处（收 `#27`）。
 * 自己不读环境变量、不起进程；`jdk` 为空或任务名不合形就**抛**（不是 `process.exit`，否则单测里那条用例会变成"没跑成"而不是"跑红"）。
 */
export function gradleInvocation(
  platform: NodeJS.Platform | string,
  jdk: string,
  opts?: GradleInvocationOptions,
): GradleInvocation

/**
 * `run()` 的参数白名单判据（2026-11-07 加的 TS 消费者：`android-gradle-invocation.test.ts` 要断
 * "Windows 的反斜杠路径必须被接受、引号与 cmd 控制符仍拒"）。`run()` 内部用的就是这一枚，
 * 用例里不许抄第二份正则。
 */
export function isSafeArg(a: unknown): boolean
