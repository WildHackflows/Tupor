#!/usr/bin/env node
// 两件 docker 冒烟（`smoke-docker`、`smoke-nginx`）共用的那一份：跑 docker 命令 + 探测守护进程。
//
// 为什么要抽出来：「没有引擎就大声非 0，绝不 skip 成绿」这条判据（R43-4①）如果只写在一份里，
// 第二份工具就会退化成"引擎没起时报一个看不懂的英文堆栈"或者更糟 —— 静默通过。
// `free-port.mjs` 是同一个理由的另一个落点（端口口径）。
import { execFileSync } from 'node:child_process'

/** 统一入口：maxBuffer 必须给足，`docker build` 的进度输出轻松超过 execFileSync 的 1 MB 默认上限。 */
export const docker = (args, opts = {}) =>
  execFileSync('docker', args, { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, ...opts })

/** 探测结果：`ok` 之外只带一句"为什么不行"的首行原文，那是给人排查用的。 */
export const probeDaemon = () => {
  try {
    docker(['info'], { stdio: ['ignore', 'pipe', 'pipe'] })
    return { ok: true }
  } catch (e) {
    const first = String(e?.stderr ?? e?.message ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] ?? '(无输出)'
    return { ok: false, first }
  }
}

/**
 * 引擎不可用就直接结束进程（退出码 1），并给出一句可执行的下一步。
 * `tool` 是调用方的文件名，让那句"重跑什么"指向真正该重跑的那条命令。
 */
export const requireDaemon = (tool) => {
  const probe = probeDaemon()
  if (!probe.ok) {
    console.error('docker 守护进程不可用，冒烟一步都没跑。')
    console.error(`  探测结果：${probe.first}`)
    console.error('  下一步：Windows 启动 Docker Desktop（等到鲸鱼图标变绿），Linux 执行 sudo systemctl start docker，')
    console.error(`          然后重跑 \`node tools/${tool}.mjs\`。引擎可用之前，依赖引擎的那些验收格都算未验（README §9.2）。`)
    process.exit(1)
  }
  return probe
}
