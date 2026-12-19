/**
 * 原生壳构建前的环境闸门（2026-11-08 现场：装上的 APK 提示"没有配置 API 地址"）。
 *
 * `VITE_API_BASE` / `VITE_SSO_BASE` 是**构建期**烤进 dist 的；`npm run apk` 只跑 gradle，
 * 不会替你重新构建 web。少设一次，装到手机上就是"登录发起不了"。
 *
 * 这个脚本只拦 `npm -w @tupor/android run sync`（手动构建入口）；设备冒烟自己用
 * `vite build` + 显式 env，不经过这里。
 */
const api = (process.env.VITE_API_BASE ?? '').trim()
const sso = (process.env.VITE_SSO_BASE ?? '').trim()
const missing = []
if (api === '') missing.push('VITE_API_BASE')
if (sso === '') missing.push('VITE_SSO_BASE')
if (missing.length > 0) {
  console.error(`构不出可登录的 apk：缺 ${missing.join(' / ')}。`)
  console.error('示例：VITE_API_BASE=https://tupor.wildcreator.top VITE_SSO_BASE=https://login.wildcreator.top VITE_SSO_CLIENT_ID=tupor npm run sync')
  process.exit(1)
}
if (!/^https?:\/\//.test(api)) {
  console.error(`VITE_API_BASE 必须是 http(s) 绝对地址，当前是 ${api}`)
  process.exit(1)
}
