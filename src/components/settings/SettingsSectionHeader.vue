<script setup>
// 设置分组统一标题：标题 + 说明 + 右侧操作，避免各分组标题样式漂移。
defineProps({
  title: { type: String, required: true },
  description: { type: String, default: '' }
})
</script>

<template>
  <header class="flex items-start justify-between gap-4">
    <div class="min-w-0">
      <h2 class="text-base font-semibold text-ink-primary">{{ title }}</h2>
      <p v-if="description" class="mt-1 max-w-[660px] text-xs leading-5 text-ink-muted">
        {{ description }}
      </p>
    </div>
    <div v-if="$slots.actions" class="flex shrink-0 items-center gap-2 pt-0.5">
      <slot name="actions" />
    </div>
  </header>
</template>
