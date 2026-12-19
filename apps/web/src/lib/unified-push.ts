import { api } from './api.js'
import { isNativePlatform } from './secure-store.js'

/**
 * UnifiedPush 自动绑定（2026-11-08，FluffyChat 同款）。
 *
 * Android 侧的 `TuporPushService` 继承 UnifiedPush connector 的 `PushService`；`TuporPushPlugin`
 * 负责三件事：列出系统里可用的 distributor（装了 ntfy 就自动选它）、注册、把 endpoint 读给 JS。
 * JS 这一层只做最后一步：把 endpoint 交给 Tupor 服务器（按当前登录用户存，不共享）。
 *
 * 端点可能不会在 `register()` 返回的同一刻就绪（distributor 要走网络注册），所以这里轮询
 * `endpoint()` 最多 10 秒；拿到就 POST，拿不到就返回 null（下次启动/进手机页再试）。
 */
interface TuporPushPlugin {
  register(): Promise<void>
  endpoint(): Promise<{ endpoint: string | null }>
  unregister(): Promise<void>
}

let pluginPromise: Promise<TuporPushPlugin> | null = null
/** 只在真正原生时动态加载 core：静态 import 会在浏览器里挂 `window.Capacitor`，把 web 误判成原生。 */
function plugin(): Promise<TuporPushPlugin> {
  if (pluginPromise === null) {
    pluginPromise = import('@capacitor/core').then((m) => m.registerPlugin<TuporPushPlugin>('TuporPush'))
  }
  return pluginPromise
}

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms) })

function hasTuporPush(): boolean {
  const cap = (globalThis as unknown as { Capacitor?: { Plugins?: Record<string, unknown> } }).Capacitor
  return Boolean(cap?.Plugins?.TuporPush)
}

export async function bindUnifiedPush(): Promise<string | null> {
  if (!isNativePlatform() || !hasTuporPush()) return null
  const p = await plugin()
  await p.register()
  let endpoint: string | null = null
  for (let i = 0; i < 20 && endpoint === null; i += 1) {
    const out = await p.endpoint()
    endpoint = out.endpoint
    if (endpoint === null) await sleep(500)
  }
  if (endpoint === null) return null
  const r = await api('/api/push/unifiedpush', { method: 'POST', body: { endpoint } })
  if (r.status !== 200) throw new Error('推送端点交给服务器时被拒了（可能已达上限）')
  return endpoint
}

export async function unbindUnifiedPush(): Promise<void> {
  if (!isNativePlatform() || !hasTuporPush()) return
  const p = await plugin()
  const out = await p.endpoint()
  if (out.endpoint !== null) {
    await api('/api/push/unifiedpush', { method: 'DELETE', body: { endpoint: out.endpoint } }).catch(() => undefined)
  }
  await p.unregister()
}
