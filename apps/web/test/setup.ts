import 'fake-indexeddb/auto'

/**
 * 把 jsdom 的 `Storage` / `localStorage` / `sessionStorage` 钉回全局（2026-12-17）。
 *
 * **为什么需要这一段**：Node 22 之后全局多出了 `localStorage` / `sessionStorage`
 * （`--localstorage-file` 那一套）。在 Node 26 上，`localStorage` 是一个**存在但返回 `undefined`**
 * 的 getter —— 于是 `'localStorage' in globalThis` 为真，而 vitest 的 `getWindowKeys` 里那条
 * `if (k in global) return keysArray.includes(k)` 会把不在 `KEYS` 清单里的键**跳过不复制**，
 * jsdom 那一份就永远灌不进来。又因为 vitest 把 `window` 指回 `globalThis`，
 * `window.localStorage` 跟着一起是 `undefined`。
 *
 * 症状不是"某一格红"，而是**整片红**：`focus.test.ts` 26 格、`session.test.ts` 6 格、
 * `settings.test.ts` 2 格全挂在 `Cannot read properties of undefined (reading 'clear')` 上，
 * 而那三份用例本身一行都没错。`.nvmrc` 钉的是 22，所以这个坑只在更新的 Node 上出现。
 *
 * **为什么连 `Storage` 一起换**：`secure-store.test.ts` 与 `session.test.ts` 用
 * `vi.spyOn(Storage.prototype, 'setItem')` 断言"一个字节都没写进 localStorage"。
 * 只补 `localStorage` 而让 `Storage` 留着 Node 那一枚，spy 就挂在**另一个类**的原型上，
 * 那几条断言会变成永远为真的空转 —— 比红更坏。
 *
 * 判据（改完必须成立）：`window.localStorage` 是对象、`window.localStorage instanceof window.Storage`
 * 为真、`Storage.prototype.setItem` 上的 spy 能被 `localStorage.setItem` 命中。
 * 探针见 `apps/web/test/storage-global.test.ts`。
 */
type JsdomWindow = {
  Storage: typeof Storage
  localStorage: Storage
  sessionStorage: Storage
}

const host = globalThis as unknown as { jsdom?: { window?: JsdomWindow } }
const win = host.jsdom?.window

if (win !== undefined) {
  /**
   * 用 `defineProperty` 而不是直接赋值：vitest 已经把这三个键装成了
   * `get/set + configurable: true` 的访问器（`populateGlobal`），直接赋值只会写进它那个
   * `overrideObject`，下一格再读还是回到 `win[key]` 那条路 —— 而 `win` 就是 `globalThis` 自己。
   */
  const pin = (key: 'Storage' | 'localStorage' | 'sessionStorage', value: unknown): void => {
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }
  pin('Storage', win.Storage)
  pin('localStorage', win.localStorage)
  pin('sessionStorage', win.sessionStorage)
}
