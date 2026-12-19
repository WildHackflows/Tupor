import { contextBridge, ipcRenderer } from 'electron'

/**
 * 快速添加小窗的 preload（**与主窗口那一份是两个文件**，P2 Task 12 / R-P2-6）。
 *
 * 小窗只需要两件事：交一行文字、收一句中文提示。它不拿主窗口的 `scheduleReminders` /
 * `onReminderFired` 等能力 —— 那等于让"一行文本"拥有整壳的权限。
 *
 * 通道名同样经 argv 递进来（沙箱 preload 读得到 argv，见 P2 spec §2 M15），
 * 不在本文件写字面量；主进程那一侧由 `metrics`/`main.ts` 从 `ipc.ts` 的 `IPC` 表里取。
 */
const readFlag = (prefix: string): string => {
  const hit = process.argv.find((a) => a.startsWith(prefix))
  return hit === undefined ? '' : hit.slice(prefix.length)
}

const channel = readFlag('--tupor-quickadd-channel=')
const noticeChannel = readFlag('--tupor-quickadd-notice=')

contextBridge.exposeInMainWorld('__tuporQuickAdd', {
  submit: (text: string): void => {
    if (channel === '') return
    ipcRenderer.send(channel, { text })
  },
  close: (): void => {
    window.close()
  },
  onNotice: (callback: (message: string) => void): void => {
    if (typeof callback !== 'function' || noticeChannel === '') return
    ipcRenderer.on(noticeChannel, (_event, message: unknown) => callback(String(message)))
  },
})
