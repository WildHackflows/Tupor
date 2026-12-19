<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { sidebarCounts } from '@tupor/core'
import { input, state } from '../stores/data.js'
import { requireUser } from '../stores/session.js'
import AppIcon from './AppIcon.vue'

/**
 * 主导航：固定入口 + 清单分组 + 回收站。计数一律来自 core 的 `sidebarCounts`（三端同口径），
 * 本组件不自己数行 —— 自己数就会出现"列表 1 行、徽章 2"那种分叉。
 *
 * 0 就不渲染徽章（`v-if`）：满屏的「0」是噪声，用户要的是"哪里有事"。
 *
 * 2026-11-07 视觉重做：只动外观与分组标题，**按钮的文案、顺序、数量一个都没动**
 * （`calendar-stats.test.ts` 对 `nav button` 的逐枚相等就是这条的护栏）。
 */
const router = useRouter()
const route = useRoute()
const counts = computed(() => sidebarCounts(input()))
const visibleLists = computed(() => state.lists.filter((l) => l.archived_at === null))
const username = computed(() => {
  // 侧栏也可能在公开壳的测试里被单独挂载；读身份一律走 `requireUser()`（R35-15），
  // 取不到就留空，不把一句「本地数据库尚未就绪」抛进导航。
  try { return requireUser().username } catch { return '' }
})
const initial = computed(() => username.value.slice(0, 1).toUpperCase() || 'T')
const go = (path: string): void => { void router.push(path) }
const active = (path: string): boolean => route.path === path
const activeList = (id: string): boolean => route.path === `/list/${id}`

/**
 * 关于 `counts.tags`（R35-9）：它按**标签 id 分桶**存的是"每个标签下面有几条活任务"，
 * 而侧栏「标签」那一格要的是标签总数 —— 两者口径不同，拿桶里的数字相加会显示成一个没人能核对的数。
 * 所以这一格故意不带徽章；逐标签的计数交给 Task 29 的标签视图在标签行上自己用 `counts.tags`。
 *
 * 「回收站」那一格同理不带徽章，理由更硬（R40-9）：`counts.trash` 数的是**本地墓碑行数**，
 * 而 R33-5 之后本地墓碑在「清空回收站」之后仍留在库里（只是退出待推队列）——
 * 它已经不是"回收站里有多少东西"的正确答案，而列表的数据源是 `GET /api/trash`。
 * 两个数打架时宁可哪个都不显示：侧栏不为这一个徽章去发异步请求。
 */
</script>

<template>
  <nav class="sidebar" aria-label="主导航">
    <div class="brand">
      <span class="mark" aria-hidden="true">T</span>
      <div>
        <strong>Tupor</strong>
      </div>
    </div>

    <div class="side-scroll">
      <button class="primary" :class="{ active: active('/today') }" type="button" @click="go('/today')">
        <span class="ico"><AppIcon name="today" /></span><span class="txt">今日</span>
        <span v-if="counts.today" class="count">{{ counts.today }}</span>
      </button>
      <button :class="{ active: active('/inbox') }" type="button" @click="go('/inbox')">
        <span class="ico"><AppIcon name="inbox" /></span><span class="txt">收集箱</span>
        <span v-if="counts.inbox" class="count">{{ counts.inbox }}</span>
      </button>

      <p class="label muted">我的清单</p>
      <button
        v-for="l in visibleLists" :key="l.id" :class="{ active: activeList(l.id) }" type="button"
        @click="go(`/list/${l.id}`)"
      >
        <i class="dot" :style="{ background: l.color }" aria-hidden="true" />
        <span class="txt">{{ l.name }}</span>
        <span v-if="counts.lists[l.id]" class="count">{{ counts.lists[l.id] }}</span>
      </button>

      <p class="label muted">更多</p>
      <button :class="{ active: active('/tags') }" type="button" @click="go('/tags')">
        <span class="ico"><AppIcon name="tag" /></span><span class="txt">标签</span>
      </button>
      <button :class="{ active: active('/calendar') }" type="button" @click="go('/calendar')">
        <span class="ico"><AppIcon name="calendar" /></span><span class="txt">日历</span>
      </button>
      <button :class="{ active: active('/stats') }" type="button" @click="go('/stats')">
        <span class="ico"><AppIcon name="stats" /></span><span class="txt">统计</span>
      </button>
      <button :class="{ active: active('/focus') }" type="button" @click="go('/focus')">
        <span class="ico"><AppIcon name="focus" /></span><span class="txt">专注</span>
      </button>
      <button :class="{ active: active('/search') }" type="button" @click="go('/search')">
        <span class="ico"><AppIcon name="search" /></span><span class="txt">搜索</span>
      </button>
      <button :class="{ active: active('/trash') }" type="button" @click="go('/trash')">
        <span class="ico"><AppIcon name="trash" /></span><span class="txt">回收站</span>
      </button>
      <!-- Task 25a：装到手机上之后的那三格权限。浏览器里这一屏也在（它自己会说"这一屏是给装机版用的"），
           这里不按平台藏起来：藏起来的代价是装机版用户找不到入口，而那一格比"桌面侧栏少一行"贵。 -->
      <button :class="{ active: active('/phone-setup') }" type="button" @click="go('/phone-setup')">
        <span class="ico"><AppIcon name="bell" /></span><span class="txt">手机通知</span>
      </button>
    </div>

    <div class="me">
      <span class="avatar" aria-hidden="true">{{ initial }}</span>
      <div>
        <strong>{{ username }}</strong>
        <span>WildAccount</span>
      </div>
    </div>
  </nav>
</template>

<style scoped>
/* 皮肤在 `styles/theme.css`；这里只保留结构与触摸目标。 */
.sidebar { display: flex; flex-direction: column; gap: 2px; }
.sidebar button { display: flex; align-items: center; width: 100%; text-align: left; border: 0; background: transparent; cursor: pointer; }
.sidebar .txt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sidebar .ico { display: inline-flex; flex: none; }
.sidebar .dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; flex: none; margin: 0 5px; }
@media (pointer: coarse) { .sidebar button { min-height: var(--touch-min); min-width: var(--touch-min); } }
</style>
