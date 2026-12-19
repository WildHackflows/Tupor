/**
 * 全局快捷键（P2 Task 12）。
 *
 * 本机实测（spec §2 M8）：Electron 的 `globalShortcut.register` 在组合键被别的程序占用时
 * **返回 false 而不是抛错**。静默失败的症状是"设置页说设好了，按下去没反应"，所以这里必须把
 * 失败变成一句能显示给用户的中文，并且回落到缺省键。
 */
export const DEFAULT_SHORTCUT = 'CommandOrControl+Alt+N'

export interface ShortcutRegistry {
  register: (accelerator: string, callback: () => void) => boolean
  unregister: (accelerator: string) => void
}

export interface ShortcutDeps {
  registry: ShortcutRegistry
  log: (message: string) => void
}

export interface ShortcutResult {
  ok: boolean
  /** 真正注册上的那一枚（失败时是空串 —— 别把"想注册的"说成"注册上的"）。 */
  active: string
  /** 失败原因（成功时 null）。 */
  reason: string | null
}

/** 装快捷键：首选失败就回落到缺省键（两者相同就不重复试）。 */
export function installShortcut(accelerator: string, callback: () => void, deps: ShortcutDeps): ShortcutResult {
  const wanted = accelerator.trim() === '' ? DEFAULT_SHORTCUT : accelerator.trim()
  const tryOne = (accel: string): boolean => {
    try {
      return deps.registry.register(accel, callback)
    } catch (e) {
      // 某些平台对非法 accelerator 直接抛（不是返回 false）；与 false 同一条处置。
      deps.log(`注册快捷键「${accel}」时抛错：${String(e instanceof Error ? e.message : e)}`)
      return false
    }
  }
  if (tryOne(wanted)) return { ok: true, active: wanted, reason: null }
  deps.log(`快捷键「${wanted}」被别的程序占用了，回落到 ${DEFAULT_SHORTCUT}。`)
  if (wanted !== DEFAULT_SHORTCUT && tryOne(DEFAULT_SHORTCUT)) {
    return { ok: true, active: DEFAULT_SHORTCUT, reason: `「${wanted}」被占用，已回落到 ${DEFAULT_SHORTCUT}` }
  }
  return { ok: false, active: '', reason: `快捷键「${wanted}」被占用，界面上按不出快速添加；可以在设置里换一个。` }
}

/** 关掉链里卸载：只卸载真正注册上的那一枚（卸错等于把用户的键留在系统里）。 */
export function uninstallShortcut(active: string, registry: ShortcutRegistry): void {
  if (active === '') return
  try {
    registry.unregister(active)
  } catch {
    // 卸载失败不阻断关闭：进程都要退了，系统表里那一枚会被 Windows 收掉。
  }
}
