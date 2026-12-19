; Tupor 的 NSIS 自定义安装段（electron-builder 的 `nsis.include` 约定：
; 放在 `buildResources/installer.nsh` 就会被自动收进来，无需在 yml 里再写一行）。
;
; 为什么需要这一份：`electron-builder.yml` 的 `protocols:` **只被 macOS / Linux / AppX 目标读取**
; （`app-builder-lib/out/electron/electronMac.js`、`targets/LinuxTargetHelper.js`、`targets/AppxTarget.js`），
; **NSIS 目标完全不读它**。Windows 上此前只有运行期 `app.setAsDefaultProtocolClient('tupor')` 一条路，
; 而它要求应用至少先被启动过一次；装完就从浏览器点 `tupor://` 的现场会找不到处理程序。
; 这一份在安装时就写好 HKCU 的协议键，卸载时删掉。
;
; 登录本身**不依赖**它（应用内登录窗口不经过系统协议分发）；它只负责"从外部唤起应用"
; （邮件/网页里的 `tupor://task/<id>` 这类）。写成 `SHELL_CONTEXT` 而不是写死 HKCU：
; 当前安装器是 `perMachine:false`（HKCU），但同一个宏在 per-machine 档下也该落在 HKLM。

!macro customInstall
  WriteRegStr SHELL_CONTEXT "Software\Classes\tupor" "" "URL:Tupor"
  WriteRegStr SHELL_CONTEXT "Software\Classes\tupor" "URL Protocol" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\tupor\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\tupor\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro customUnInstall
  DeleteRegKey SHELL_CONTEXT "Software\Classes\tupor"
!macroend
