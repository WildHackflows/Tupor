<script setup lang="ts">
import { ref } from 'vue'
import { api } from '../lib/api.js'

/**
 * 用户自定义 SMTP（2026-11-08）。设置页里的一张卡：填自己的发件服务器，
 * 保存后「邮件提醒」就用这个账号的 SMTP 发，不再依赖服务器全局配置。
 *
 * 密码只进不出：GET 只回 `hasPassword`；输入框留空 = 保留旧密码。
 */
interface SmtpView {
  configured: boolean
  host?: string
  port?: number
  secure?: boolean
  username?: string | null
  from?: string
  hasPassword?: boolean
}

const host = ref('')
const port = ref('587')
const secure = ref(false)
const username = ref('')
const password = ref('')
const from = ref('')
const open = ref(false)
const loaded = ref(false)
const configured = ref(false)
const hasPassword = ref(false)
const busy = ref(false)
const status = ref<string | null>(null)
const error = ref<string | null>(null)

const messageOf = (e: unknown): string => (e instanceof Error && e.message !== '' ? e.message : '操作失败，稍后再试')

function apply(v: SmtpView): void {
  configured.value = v.configured
  host.value = v.host ?? ''
  port.value = String(v.port ?? 587)
  secure.value = v.secure === true
  username.value = v.username ?? ''
  from.value = v.from ?? ''
  hasPassword.value = v.hasPassword === true
}

async function load(): Promise<void> {
  try {
    const r = await api('/api/me/smtp')
    if (r.status === 200) apply(r.body as SmtpView)
  } catch { /* 读不到就保持空表单；不把旁路错误顶到整页 */ }
}

async function save(): Promise<void> {
  busy.value = true
  error.value = null
  status.value = null
  try {
    const r = await api('/api/me/smtp', {
      method: 'PUT',
      body: {
        host: host.value, port: port.value, secure: secure.value,
        username: username.value, password: password.value, from: from.value,
      },
    })
    if (r.status !== 200) {
      const body = r.body as { error?: { message?: string } }
      throw new Error(body.error?.message ?? '保存失败')
    }
    apply(r.body as SmtpView)
    password.value = ''
    status.value = '已保存。邮件提醒会用这套 SMTP 发。'
  } catch (e: unknown) {
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}

async function test(): Promise<void> {
  busy.value = true
  error.value = null
  status.value = null
  try {
    const r = await api('/api/me/smtp/test', { method: 'POST' })
    const body = r.body as { to?: string; error?: { message?: string } }
    if (r.status !== 200) throw new Error(body.error?.message ?? '测试信没发出去')
    status.value = `测试信已发到 ${body.to ?? '你的邮箱'}`
  } catch (e: unknown) {
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}

async function remove(): Promise<void> {
  busy.value = true
  error.value = null
  status.value = null
  try {
    const r = await api('/api/me/smtp', { method: 'DELETE' })
    if (r.status !== 200) throw new Error('删除失败')
    host.value = ''; port.value = '587'; secure.value = false; username.value = ''; password.value = ''; from.value = ''
    configured.value = false; hasPassword.value = false
    status.value = '已删除，自定义 SMTP 不再使用。'
  } catch (e: unknown) {
    error.value = messageOf(e)
  } finally {
    busy.value = false
  }
}

async function toggle(): Promise<void> {
  open.value = !open.value
  if (open.value && !loaded.value) {
    loaded.value = true
    await load()
  }
}
</script>

<template>
  <div class="card stack smtp" data-test="smtp-card">
    <div class="row head">
      <h2>邮件提醒 · 自定义 SMTP</h2>
      <button type="button" data-test="smtp-toggle" @click="toggle">{{ open ? '收起' : '配置' }}</button>
    </div>
    <p v-if="!open" class="muted note">
      填自己的发件服务器；保存后「邮件提醒」用这套配置发。密码只存加密后的密文，不会回显。
      <span v-if="configured" class="ok">当前已配置{{ hasPassword ? '（有密码）' : '（匿名中继）' }}。</span>
    </p>
    <template v-else>
    <div class="grid">
      <label class="field"><span>SMTP 主机</span><input v-model="host" type="text" placeholder="smtp.example.com" data-test="smtp-host" autocomplete="off" /></label>
      <label class="field"><span>端口</span><input v-model="port" type="text" inputmode="numeric" placeholder="587" data-test="smtp-port" /></label>
      <label class="field"><span>用户名</span><input v-model="username" type="text" placeholder="可空（匿名中继）" data-test="smtp-user" autocomplete="username" /></label>
      <label class="field"><span>密码</span><input v-model="password" type="password" :placeholder="hasPassword ? '已保存，留空不改' : '可空'" data-test="smtp-pass" autocomplete="new-password" /></label>
      <label class="field wide"><span>发件人</span><input v-model="from" type="email" placeholder="Tupor <no-reply@example.com>" data-test="smtp-from" autocomplete="off" /></label>
    </div>
    <label class="check"><input v-model="secure" type="checkbox" data-test="smtp-secure" /> 465 隐式 TLS（587 走 STARTTLS，不勾）</label>
    <p v-if="error" class="danger note" role="alert" data-test="smtp-error">{{ error }}</p>
    <p v-else-if="status" class="ok note" role="status" data-test="smtp-status">{{ status }}</p>
    <div class="row">
      <button type="button" class="primary" :disabled="busy" data-test="smtp-save" @click="save">{{ busy ? '处理中…' : '保存' }}</button>
      <button type="button" :disabled="busy || !configured" data-test="smtp-test" @click="test">发测试信</button>
      <button v-if="configured" type="button" :disabled="busy" data-test="smtp-delete" @click="remove">删除配置</button>
    </div>
    </template>
  </div>
</template>

<style scoped>
.smtp { gap: 10px; }
h2 { margin: 0; font-size: 15px; }
.head { justify-content: space-between; }
.note { margin: 0; font-size: 13px; }
.grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.field { display: grid; gap: 3px; min-width: 0; }
.field span { font-size: 11px; color: var(--muted); }
.field input { height: 38px; padding: 0 10px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); color: var(--fg); font: inherit; }
.wide { grid-column: 1 / -1; }
.check { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--muted); }
.check input { width: 16px; height: 16px; accent-color: var(--accent); }
.row { display: flex; flex-wrap: wrap; gap: 8px; }
button { min-height: 36px; padding: 0 14px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); color: var(--fg); cursor: pointer; }
.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
button:disabled { opacity: .55; cursor: not-allowed; }
.ok { color: var(--ok); }
@media (max-width: 560px) { .grid { grid-template-columns: 1fr; } }
/* 2026-11-09 手机端审计：`.check`（「465 隐式 TLS」那枚标签）实测 22px 高 —— 勾选框在标签里，
   有效点击面是整条标签，所以 44px 要加在 `.check` 上而不是那枚 16px 的框上。 */
@media (pointer: coarse) {
  button, .field input { min-height: var(--touch-min); }
  .check { min-height: var(--touch-min); }
}
</style>
