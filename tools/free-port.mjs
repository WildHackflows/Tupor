#!/usr/bin/env node
// 向系统要一个空闲端口 —— 两件冒烟工具共用的那一份（`smoke-entry.mjs` 原来自己写了一个，
// `smoke-docker.mjs` 则写死 `4399`，而本机台账里明记着"写死端口会让工具自己变成不稳定源"）。
//
// 为什么值得单开一个文件而不是两处各抄一遍：这两个工具都必须在**别人也在用这台机器**的前提下跑，
// 端口口径一旦分叉，一个工具绿、另一个偶发红，红的还不是被测的那件事。
import net from 'node:net'

/**
 * 拿到一个当下空闲的端口号后立即关掉探测连接。
 *
 * 这里有一个已知且有意接受的窗口：从"探测到空闲"到"服务真的 bind"之间，别的进程可能抢走那个端口。
 * 抢走的后果是工具**大声失败**（EADDRINUSE 那句中文退出 / docker run 报错），而不是悄悄换个端口继续跑，
 * 所以这个竞态不需要额外保护，只需要被写下来。
 */
export const freePort = async () => await new Promise((resolve, reject) => {
  const probe = net.createServer()
  probe.on('error', reject)
  probe.listen(0, '127.0.0.1', () => {
    const info = probe.address()
    probe.close(() => resolve(Number(info.port)))
  })
})
