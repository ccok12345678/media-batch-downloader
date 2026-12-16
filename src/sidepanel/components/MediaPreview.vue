<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { MediaItem } from '@/shared/types';

const props = defineProps<{ item: MediaItem }>();
const posterFailed = ref(false);
const videoFailed = ref(false);
const video = ref<HTMLVideoElement | null>(null);
const visible = ref(false);
const directVideo = computed(() => {
  const item = props.item;
  return item.type === 'video' && !item.restricted && !item.streamType &&
    !['m3u8', 'mpd'].includes(item.ext.toLowerCase()) && /^https?:/i.test(item.url);
});

watch(() => [props.item.url, props.item.previewUrl], () => {
  posterFailed.value = false;
  videoFailed.value = false;
});

// Virtualized rows include offscreen items. Only request a frame for visible files.
watch(video, (element, _, onCleanup) => {
  visible.value = false;
  if (!element) return;
  const observer = new IntersectionObserver(([entry]) => {
    visible.value = entry.isIntersecting;
  });
  observer.observe(element);
  onCleanup(() => observer.disconnect());
});

function checkPoster(event: Event) {
  const image = event.target as HTMLImageElement;
  if (props.item.type === 'video' && image.naturalWidth <= 1 && image.naturalHeight <= 1) {
    posterFailed.value = true;
  }
}
</script>

<template>
  <img
    v-if="item.previewUrl && !posterFailed"
    :src="item.previewUrl"
    :alt="item.originalFilename"
    loading="lazy"
    @load="checkPoster"
    @error="posterFailed = true"
  />
  <video
    v-else-if="directVideo && !videoFailed"
    ref="video"
    :src="visible ? item.url + '#t=0.1' : undefined"
    :aria-label="item.originalFilename"
    muted
    playsinline
    preload="metadata"
    disablepictureinpicture
    @error="videoFailed = true"
  />
  <span
    v-else
    role="img"
    :aria-label="`${item.originalFilename} 無法預覽`"
    :class="item.type === 'video' ? 'i-lucide-film' : 'i-lucide-image-off'"
    class="preview-unavailable text-ink-muted"
  />
</template>
