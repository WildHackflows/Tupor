<script setup lang="ts">
defineProps<{ text: string }>()
</script>

<template><p v-if="text" class="empty">{{ text }}</p></template>
