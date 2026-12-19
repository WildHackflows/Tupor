<script setup lang="ts">
/**
 * 内联图标（不引图标库）：一条 path 数组、`currentColor` 描边。
 *
 * 为什么自己画：离线 PWA 与桌面壳都不该为一排 20px 图标多背一个依赖；图标只是导航的辅助，
 * 文案与 `aria-label` 才是判据（`aria-hidden` 在这里是刻意的，读屏不念第二遍）。
 */
type IconName =
  | 'today' | 'inbox' | 'list' | 'tag' | 'calendar' | 'stats' | 'focus'
  | 'search' | 'trash' | 'bell' | 'settings' | 'help' | 'logout' | 'menu'
  | 'plus' | 'check' | 'user'

withDefaults(defineProps<{ name: IconName; size?: number }>(), { size: 20 })

const paths: Record<IconName, string[]> = {
  today: ['M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z', 'M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4'],
  inbox: ['M4 13h4l2 3h4l2-3h4', 'M5 5h14l1 8v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-4l1-8Z'],
  list: ['M8 6h12M8 12h12M8 18h12', 'M4 6h.01M4 12h.01M4 18h.01'],
  tag: ['M20 13l-7 7-8-8V4h8l7 7a1 1 0 0 1 0 2Z', 'M8 8h.01'],
  calendar: ['M4 6h16v14H4z', 'M8 3v4M16 3v4M4 10h16'],
  stats: ['M4 20V10M10 20V4M16 20v-7M22 20H2'],
  focus: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z', 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z', 'M12 2v2M12 20v2'],
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z', 'm20 20-4-4'],
  trash: ['M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6'],
  bell: ['M18 8a6 6 0 1 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9', 'M10 21h4'],
  settings: ['M4 6h16M4 12h16M4 18h16', 'M8 4v4M16 10v4M8 16v4'],
  help: ['M3 6h18v12H3z', 'M7 10h.01M11 10h.01M15 10h.01M7 14h10'],
  logout: ['M10 4H5v16h5M14 8l4 4-4 4M18 12H9'],
  menu: ['M4 7h16M4 12h16M4 17h16'],
  plus: ['M12 5v14M5 12h14'],
  check: ['m5 13 4 4L19 7'],
  user: ['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M4 21a8 8 0 0 1 16 0'],
}
</script>

<template>
  <svg
    :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"
  >
    <path v-for="(d, i) in paths[name]" :key="i" :d="d" />
  </svg>
</template>
