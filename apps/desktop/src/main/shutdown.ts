/**
 * 关闭链（P2 Task 14 / spec §2 M14）。
 *
 * 桌面壳的退出不是"调一下 `app.quit()`"：托盘、全局快捷键、通知定时器、更新器、窗口状态写入
 * 各持一份活着的 handle。少关一个的现场是 `app.quit()` 之后进程还在（用户看到的是"点了退出没反应"），
 * 而那一步抛错又不能把后面的步骤一起带走（否则一个坏 handle 会让数据库/窗口状态永远写不回去）。
 *
 * 三条判据（`test/shutdown.test.ts` 逐条钉住）：
 * 1. **每一步各自 try/catch**：某一步抛错只留一句中文，继续跑后面的；
 * 2. **每一步都有上界**：卡住的 handle（一个永远不会 resolve 的 promise）到点后继续，
 *    整条链不会因为某一家 SDK 的 bug 把退出拖死；
 * 3. **每一步只跑一次**：`before-quit` 可能被触发多次（托盘退出 + 系统关机），
 *    第二次进来什么都不做（幂等），否则窗口状态会被写两遍、托盘会被 destroy 两次。
 */
export interface ShutdownStep {
  /** 给人看的中文名（日志与失败报告都点它）。 */
  name: string
  run: () => void | Promise<void>
}

export interface ShutdownDeps {
  steps: readonly ShutdownStep[]
  log: (message: string) => void
  /** 单步上界；缺省 2000ms（够一次 flush，又短于 docker 默认 10s 宽限）。 */
  timeoutMs?: number
  /** 测试接缝：让"超时"那一格不必真等 2 秒。 */
  timer?: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void }
  now?: () => number
}

export interface Shutdown {
  /** 跑整条链；重复调用返回同一条 promise（幂等）。 */
  run: () => Promise<{ ok: string[]; failed: string[] }>
  /** 已经跑过没有（主进程用它决定 before-quit 是"再走一遍"还是"放行"）。 */
  done: () => boolean
}

const DEFAULT_TIMEOUT_MS = 2_000

export function createShutdown(deps: ShutdownDeps): Shutdown {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const timer = deps.timer ?? {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  }
  let running: Promise<{ ok: string[]; failed: string[] }> | null = null

  const withBound = async (step: ShutdownStep): Promise<void> => {
    let handle: unknown = null
    let expired = false
    const timeout = new Promise<void>((resolve) => {
      handle = timer.set(() => {
        expired = true
        resolve()
      }, timeoutMs)
    })
    try {
      await Promise.race([Promise.resolve().then(() => step.run()), timeout])
      if (expired) deps.log(`关闭步骤「${step.name}」超过 ${String(timeoutMs)}ms 没回来，已跳过（不阻塞退出）。`)
    } finally {
      timer.clear(handle)
    }
  }

  return {
    done: () => running !== null,
    run: () => {
      if (running !== null) return running
      running = (async () => {
        const ok: string[] = []
        const failed: string[] = []
        for (const step of deps.steps) {
          try {
            await withBound(step)
            ok.push(step.name)
          } catch (e) {
            failed.push(step.name)
            deps.log(`关闭步骤「${step.name}」失败：${String(e instanceof Error ? e.message : e)}（继续关闭后面的步骤）`)
          }
        }
        return { ok, failed }
      })()
      return running
    },
  }
}
