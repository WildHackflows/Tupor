<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { LIMITS } from '@tupor/core'
import { INBOX_PENDING_NOTE, addTask, ensureInboxList, inboxListId, state } from '../stores/data.js'
import { isShareDuplicated, noteSourceOf, settled, titleSourceOf, unbounded, type Shared } from '../lib/share-dedup.js'
import { pendingShares, settleShareOutboxEntry } from '../lib/share-outbox.js'
import type { ShareOutboxEntry } from '@tupor/core'
import ListSelect from '../components/ListSelect.vue'
import EmptyState from '../components/EmptyState.vue'

/**
 * `/share-target`：系统分享落地的这一屏（Task 21 / manifest 里那份 `share_target` 的收件处）。
 *
 * 五条口径，每条都有点名的现场：
 * ① **标题按 `LIMITS.title` 截**（`packages/core/src/validation.ts:7`，真名是 `title`，**没有** `taskTitle`）。
 *   写成 `LIMITS.taskTitle` 得到 `undefined`，`slice(0, undefined)` 不截断 —— 而库里那一行仍然会被
 *   `validateTask` 里那道 `clean` 补刀成 500 字，于是**预告说的与最后建成的不是同一件东西**。
 *   这一屏的预告必须与库里那一行逐字一致，所以截断发生在这里，而不是留给装配层去补。
 * ② **先预告、后落库，落在同一屏**：显示将要建的标题（可改）与目标清单（可换），确认那一下才写。
 *   不搬 P4 那套导入规划器（`core/importplan.ts` + `applyImport` 是为批量与冲突预览存在的），
 *   系统分享永远只有一条任务；写路径只有 `addTask` 这一条（`stores/data.ts:397`），不新发明第二条。
 * ③ **去重按 `(title, 内容哈希)`**：同一篇文章分享两次不该长出两条一样的任务。判据只看这台设备上
 *   **活着的**行 —— 回收站里那一行不算重复，否则用户删完再分享就永远建不回来。
 * ④ 三件 query 里**只给了正文**时标题退到正文第一行、再退到链接：core 那句「标题不能为空」
 *   会把这一发分享变成"界面上什么都不发生"，而分享纯文本本来就是最常见的用法。
 * ⑤ 落点清单还没建好那一瞬确认是**死的**（与 `InboxView`/`TodayView` 同一道门，R45-1 那句话同源）。
 *   那时点下去拿到的是 core 的「必须归属某个清单」，用户读不出那是装配层的竞态而不是自己的错。
 */


const route = useRoute()

/** query 读数：字符串才认；`?title=a&title=b` 那种数组形状取第一条，认法唯一。 */
const queryValue = (name: keyof Shared): string => {
  const raw: unknown = route.query[name]
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) return raw.find((x): x is string => typeof x === 'string') ?? ''
  return ''
}

/**
 * 每次求值都从地址栏现取：组件在同一路由记录里换 query 时**不会**重建，读快照会留着上一发的内容。
 * 下面那个 `watch` 靠它辨认"这是一发新的分享"。
 */
/**
 * 两条入口在**同一个组件**里合流（Task 27 / facts §3 形状①）：
 * query 带着内容时优先（PWA `share_target` 的原路，一字没改）；query 空时摆 outbox 的头一条 ——
 * 判据、预告、截断、写路径全部走下面同一条链，**没有第二个确认屏**。
 * 浏览器里 `pendingShares` 永远是空（drain 的门在 share-outbox 那一层），这一格对既有屏零影响。
 */
const fromQuery = computed<Shared>(() => ({
  title: queryValue('title'),
  text: queryValue('text'),
  url: queryValue('url'),
}))
const hasQuery = computed((): boolean =>
  fromQuery.value.title !== "" || fromQuery.value.text !== "" || fromQuery.value.url !== "")
const activeOutbox = computed((): ShareOutboxEntry | null => (hasQuery.value ? null : pendingShares.value[0] ?? null))
const shared = computed<Shared>(() => (activeOutbox.value === null
  ? fromQuery.value
  : { title: activeOutbox.value.title, text: activeOutbox.value.text, url: activeOutbox.value.url }))

/** 一发新分享进来就把用户改过的那两格放回去（否则第二发顶着第一发改过的标题落库）。 */
const editedTitle = ref<string | null>(null)
const chosenList = ref('')
watch(shared, (): void => {
  editedTitle.value = null
  chosenList.value = ''
})



/** 口径④：标题的三级退路 —— 分享的 title → 正文第一行 → 链接。 */
const titleSource = computed((): string => titleSourceOf(shared.value))


/** 这一屏给用户的标题初值（已经按 `LIMITS.title` 截过，且与库里那一行逐字一致）。 */
const previewTitle = computed((): string => settled(titleSource.value, LIMITS.title))
const titleTruncated = computed((): boolean => unbounded(titleSource.value).length > LIMITS.title)

/** 正文 + 链接进 note（`<`/`>` 与首尾空白由 `clean` 去掉，与库里那一行同一个形状）。 */
const noteSource = computed((): string => noteSourceOf(shared.value))

/**
 * 界面上那格可编辑的标题：用户没动过时就是预告那一份，动过之后取动过的。
 * 落库前一律再过一遍 `settled(…, LIMITS.title)` —— 预告与实际建成的必须是同一件（口径①）。
 */
const titleDraft = computed<string>({
  get: (): string => (editedTitle.value === null ? previewTitle.value : editedTitle.value),
  set: (v: string): void => { editedTitle.value = v },
})
const finalTitle = computed((): string => settled(titleDraft.value, LIMITS.title))
const finalNote = computed((): string => settled(noteSource.value, LIMITS.note))

/** 三格全空时这一屏不摆任何写入入口。 */
const hasContent = computed((): boolean => finalTitle.value !== '' || finalNote.value !== '')


/** 口径③那一把钥匙与"只看活行"的判据都搬进了 lib（两条入口同源，Task 27 的提取格）；这里只把结果摆成界面要的形状。 */
const duplicated = computed((): boolean =>
  hasContent.value && isShareDuplicated(finalTitle.value, finalNote.value, state.tasks))

/**
 * 当前摆的是 outbox 条而它已被判成重复（上一次建成没来得及划、或同一篇分享了两次）：**补划**并换下一条。
 * 不这么做的受害者：确认屏永远排着一条点不动的旧账，用户读不出"这条其实早建好了"。
 * 双源 + immediate：确认成功换上的下一条**仍然重复**（同一篇被分享两次）时，
 单看 duplicated 的翻转不会重触发（它没变过），级联补划就断在第一跳 —— 这里盯的是"条目换了人"。
 * query 来源不划任何东西（那条没有盘上账），行为与 Task 21 逐字一致。
 */
watch([duplicated, activeOutbox], (): void => {
  if (!duplicated.value) return
  const claimed = activeOutbox.value
  if (claimed === null) return
  void settleShareOutboxEntry(claimed.id).catch((e: unknown) => {
    console.error('这一条其实已经建过了，盘上那条没划掉（下一轮 drain 会补划，不会重复建）：', e)
  })
}, { immediate: true })

/** 落点：用户在 `ListSelect` 里换过就用换过的，否则是收集箱那条载体清单（`ensureInboxList()` 建的那条）。 */
const targetListId = computed((): string => (chosenList.value !== '' ? chosenList.value : inboxListId()))
const targetListName = computed((): string => state.lists.find((l) => l.id === targetListId.value)?.name ?? '')

const busy = ref(false)
const error = ref<string | null>(null)
const done = ref<string | null>(null)

/** 四道门，缺一都不该按得下去（`v-if` 只管渲不渲染，这里管点不点得动）。 */
const canConfirm = computed((): boolean =>
  hasContent.value && !busy.value && !duplicated.value && targetListId.value !== '' && finalTitle.value !== '')

onMounted(() => {
  // 冷启动第一次分享时这条载体清单可能还没建好（`ensureInboxList()` 原本住在收集箱与今日两屏的挂载里）。
  // 这里不补一发，界面会永远停在「正在准备收集箱…」，而用户已经分享过来了。
  void ensureInboxList().catch((e: unknown) => {
    console.error('收集箱清单没建起来，这一发分享暂时落不了任务：', e)
  })
})

const messageOf = (e: unknown): string => (e instanceof Error && e.message ? e.message : '操作失败，请稍后重试')

/** 唯一的写路径：`addTask`（校验 → 落库 → 就地合并 → 通知引擎）。 */
async function confirmShare(): Promise<void> {
  if (!canConfirm.value) return
  busy.value = true
  error.value = null
  const claimed = activeOutbox.value
  try {
    await addTask({ title: finalTitle.value, list_id: targetListId.value, note: finalNote.value })
    done.value = `已加到「${targetListName.value}」，改动会由同步推给服务器。`
    if (claimed !== null) {
      // 建成功才从 outbox 删（判据 3）：划除失败只留中文 —— 下一轮 drain 靠同源幂等键补划，不会重复建。
      try { await settleShareOutboxEntry(claimed.id) } catch (e: unknown) {
        console.error('这一条已经建成了，盘上那份分享却没划掉（下一轮会补划，不会重复建）：', e)
      }
    }
  } catch (e: unknown) {
    error.value = `这一条没能落库（${messageOf(e)}）`
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="view stack">
    <h1>分享到 Tupor</h1>

    <EmptyState v-if="!hasContent" data-test="share-empty" text="没有收到要分享的内容" />

    <!-- 先预告：确认之前一行都不写（口径②）。 -->
    <div v-else class="stack" data-test="share-preview">
      <p class="muted note">这是别的应用分享过来的一条内容。先看清要建什么，再决定落不落库。</p>

      <label class="stack">标题
        <input v-model="titleDraft" data-field="share-title" type="text" autocomplete="off" />
      </label>
      <p v-if="titleTruncated" class="muted note" data-test="share-truncated">
        标题超过 {{ LIMITS.title }} 字，已经截到 {{ LIMITS.title }} 字（上面那一格就是最后会建出来的那一句）。
      </p>

      <p class="note" data-test="share-note">{{ finalNote }}</p>

      <p class="row"><span class="k">目标清单</span><span data-test="share-target-list">{{ targetListName }}</span></p>
      <ListSelect :model-value="targetListId" @update:model-value="chosenList = $event" />
      <p v-if="targetListId === ''" class="muted note" data-test="share-pending">{{ INBOX_PENDING_NOTE }}</p>

      <p v-if="duplicated" class="muted note" data-test="share-duplicate">
        这一条已经建过了（同样的标题与正文），没有重复建。
      </p>

      <button type="button" data-action="confirm-share" :disabled="!canConfirm" @click="confirmShare">确认添加</button>
    </div>

    <!-- 结果那两句**住在预告屏之外**：从原生 outbox 进来的那一发，点成功的那一刻条目就被划走，
         `hasContent` 随之变假、上面那块 `v-else` 整个卸载 —— 把句子留在里面等于"界面把成功的证据自己卸载了"，
         用户看到的是「没有收到要分享的内容」（2026-10-11 设备冒烟 share-send 那一格的红，jsdom 同形复现）。
         出错那一句同一个道理：失败时条目还在，但同一段排版改动一起搬走，省得两支行为不一致。 -->
    <p v-if="error" class="failed note" role="alert" data-test="share-error">{{ error }}</p>
    <p v-if="done" class="muted note" data-test="share-done">{{ done }}</p>
  </section>
</template>

<style scoped>
.view { max-width: 640px; }
.row { justify-content: space-between; }
.k { color: var(--muted); }
.note { margin: 0; font-size: 13px; white-space: pre-line; }
.failed { color: var(--danger); }
button { padding: 6px var(--sp-3); border: 1px solid var(--line); background: var(--bg); border-radius: var(--radius); cursor: pointer; justify-self: start; }
button:disabled { opacity: .5; cursor: not-allowed; }
input { padding: 6px var(--sp-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
label { font-size: 13px; color: var(--muted); }
</style>
