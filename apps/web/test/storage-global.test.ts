import { describe, expect, it, vi } from 'vitest'

/**
 * 测试基座自己的钉子（2026-12-17）。
 *
 * 这一份断的不是业务，而是 `apps/web/test/setup.ts` 那段补丁**真的接上了**：
 * 没有它，`focus.test.ts` / `session.test.ts` / `settings.test.ts` 会因为
 * `window.localStorage` 是 `undefined` 整片红，而 `secure-store.test.ts` 里那两条
 * "一个字节都没写进 localStorage" 的断言会变成空转的永远为真。
 *
 * 三条判据都刻意写成**后果**而不是"属性存在"：
 * ① 写进去的东西读得回来（不是"有个对象"）；
 * ② `localStorage instanceof Storage` 为真（spy 挂的是同一个类）；
 * ③ 挂在 `Storage.prototype` 上的 spy 能被 `localStorage.setItem` 命中 ——
 *    这一条才是 `secure-store.test.ts` 那两格的前提。
 */
describe('测试基座：localStorage / Storage 接的是 jsdom 那一份', () => {
  it('写得进、读得回', () => {
    localStorage.setItem('tupor:probe', 'x')
    expect(localStorage.getItem('tupor:probe')).toBe('x')
    localStorage.removeItem('tupor:probe')
    expect(localStorage.getItem('tupor:probe')).toBeNull()
  })

  it('window.localStorage 与 Storage 是同一族：spy 挂得到', () => {
    expect(window.localStorage).toBeInstanceOf(Storage)
    const spy = vi.spyOn(Storage.prototype, 'setItem')
    window.localStorage.setItem('tupor:probe', 'y')
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
    window.localStorage.removeItem('tupor:probe')
  })

  it('sessionStorage 同样在', () => {
    expect(window.sessionStorage).toBeInstanceOf(Storage)
    expect(window.sessionStorage.length).toBe(0)
  })
})
