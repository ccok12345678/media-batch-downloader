<script setup lang="ts">
import { ref, watch } from 'vue';

const props = defineProps<{ src?: string; alt: string }>();
const failed = ref(false);
watch(
  () => props.src,
  () => { failed.value = false; }
);
</script>

<template>
  <span v-if="failed" class="i-lucide-image-off text-ink-muted" role="img" :aria-label="`${alt} 無法預覽`" />
  <img v-else :src="src" :alt="alt" @error="failed = true" />
</template>
