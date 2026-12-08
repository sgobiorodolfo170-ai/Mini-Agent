<script setup>
import { computed } from 'vue'

// 供应商品牌标记：有预设时用预设品牌色，自建服务用名称哈希取色，保证同一服务颜色稳定。
const props = defineProps({
  name: { type: String, default: '' },
  baseUrl: { type: String, default: '' },
  tone: { type: String, default: '' },
  initial: { type: String, default: '' },
  size: { type: String, default: 'md' }
})

const TONES = {
  emerald: 'bg-emerald-50 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300',
  blue: 'bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-300',
  violet: 'bg-violet-50 text-violet-600 dark:bg-violet-500/15 dark:text-violet-300',
  cyan: 'bg-cyan-50 text-cyan-600 dark:bg-cyan-500/15 dark:text-cyan-300',
  indigo: 'bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-300',
  orange: 'bg-orange-50 text-orange-600 dark:bg-orange-500/15 dark:text-orange-300',
  rose: 'bg-rose-50 text-rose-600 dark:bg-rose-500/15 dark:text-rose-300',
  slate: 'bg-slate-100 text-slate-600 dark:bg-slate-500/15 dark:text-slate-300'
}
const FALLBACK = ['indigo', 'emerald', 'blue', 'violet', 'cyan', 'orange', 'rose', 'slate']

const hash = computed(() => {
  // 只用名称做兜底配色：编辑服务地址时品牌色保持稳定。
  const text = props.name || props.baseUrl || ''
  let h = 0
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) >>> 0
  return h
})
const toneClass = computed(() => TONES[props.tone] || TONES[FALLBACK[hash.value % FALLBACK.length]])
const letter = computed(() => {
  const raw = (props.initial || props.name || '?').trim()
  return raw ? raw.slice(0, 1).toUpperCase() : '?'
})
const sizeClass = computed(() => {
  if (props.size === 'sm') return 'h-7 w-7 rounded-md text-xs'
  if (props.size === 'lg') return 'h-12 w-12 rounded-xl text-lg'
  return 'h-9 w-9 rounded-lg text-sm'
})
</script>

<template>
  <span
    class="inline-flex shrink-0 select-none items-center justify-center font-semibold"
    :class="[toneClass, sizeClass]"
    aria-hidden="true"
  >
    {{ letter }}
  </span>
</template>
