import { Router } from 'express'
import type { AppDeps } from '../app.js'

/**
 * 部署探针与登录前的第一个请求都打这里，所以它必须在**没有会话**时也能 200，
 * 并且绝不能被 SSO 防爆破窗口计量到（R24-1）。
 * 这里只读 `PRAGMA user_version`：不是业务表的数据面 SQL，`ownership.test.ts` 的结构守卫据此放行。
 */
export function createHealthRouter(deps: AppDeps): Router {
  const r = Router()
  r.get('/', (_req, res) => {
    try {
      res.json({ ok: true, db: 'up', user_version: deps.db.pragma('user_version', { simple: true }) })
    } catch {
      res.status(500).json({ ok: false, db: 'down' })
    }
  })
  return r
}
