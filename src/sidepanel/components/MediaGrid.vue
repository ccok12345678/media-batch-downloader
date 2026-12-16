<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch, type ComponentPublicInstance } from 'vue';
import { useVirtualizer } from '@tanstack/vue-virtual';
import { useMediaStore } from '../stores/mediaStore';
import MediaPreview from './MediaPreview.vue';
import type { MediaItem } from '@/shared/types';

const mediaStore = useMediaStore();
const scrollContainerRef = ref<HTMLElement | null>(null);
const qualityDialogRef = ref<HTMLDialogElement | null>(null);
const qualityDialogItem = ref<MediaItem | null>(null);
const containerInnerWidth = ref(336);

const GRID_MIN_CARD_WIDTH_PX = 168;
const GRID_GAP_PX = 10; // gap-2.5
const CONTAINER_HORIZONTAL_PADDING_PX = 24; // px-3 * 2
const CARD_FOOTER_AND_GAP_PX = 76; // footer + borders + pb-2.5

let resizeObserver: ResizeObserver | null = null;

const gridColumns = computed(() => {
  const available = containerInnerWidth.value + GRID_GAP_PX;
  return Math.max(2, Math.floor(available / (GRID_MIN_CARD_WIDTH_PX + GRID_GAP_PX)));
});

const estimatedGridRowHeight = computed(() => {
  const innerWidth = Math.max(200, containerInnerWidth.value);
  const colWidth = (innerWidth - GRID_GAP_PX * (gridColumns.value - 1)) / gridColumns.value;
  const thumbHeight = colWidth * 0.75; // aspect-4/3
  return Math.ceil(thumbHeight + CARD_FOOTER_AND_GAP_PX);
});

const gridRows = computed<MediaItem[][]>(() => {
  const list = mediaStore.filteredItems;
  const rows: MediaItem[][] = [];
  for (let i = 0; i < list.length; i += gridColumns.value) {
    rows.push(list.slice(i, i + gridColumns.value));
  }
  return rows;
});

const virtualCount = computed(() =>
  mediaStore.viewMode === 'grid' ? gridRows.value.length : mediaStore.filteredItems.length
);

const virtualizer = useVirtualizer(
  computed(() => ({
    count: virtualCount.value,
    getScrollElement: () => scrollContainerRef.value,
    estimateSize: () => (mediaStore.viewMode === 'grid' ? estimatedGridRowHeight.value : 66),
    overscan: 6,
  }))
);

function measureRowElement(el: Element | ComponentPublicInstance | null): void {
  if (el instanceof Element) {
    virtualizer.value.measureElement(el);
  }
}

onMounted(() => {
  const el = scrollContainerRef.value;
  if (!el) return;
  if (el.clientWidth > 0) {
    containerInnerWidth.value = Math.max(200, el.clientWidth - CONTAINER_HORIZONTAL_PADDING_PX);
  }
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width;
      if (width && width > 0 && Math.abs(width - containerInnerWidth.value) > 1) {
        containerInnerWidth.value = width;
        virtualizer.value.measure();
      }
    });
    resizeObserver.observe(el);
  }
});

onUnmounted(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});

watch(
  () => [mediaStore.viewMode, mediaStore.filteredItems.length, estimatedGridRowHeight.value],
  () => {
    virtualizer.value.measure();
  }
);

function formatDimensions(item: MediaItem): string {
  if (item.width && item.height) return `${item.width}×${item.height}`;
  return '';
}

function handleCardClick(item: MediaItem, event: MouseEvent): void {
  mediaStore.toggleMediaSelection(item.id, event.shiftKey);
}

function getStreamKind(item: MediaItem): 'hls' | 'dash' | null {
  if (item.streamType === 'dash' || item.ext.toLowerCase() === 'mpd') return 'dash';
  if (item.streamType === 'hls' || item.ext.toLowerCase() === 'm3u8') return 'hls';
  return null;
}

function isStreamItem(item: MediaItem): boolean {
  return getStreamKind(item) !== null;
}

function resolvedStreamExt(item: MediaItem): 'mp4' | 'webm' {
  if (getStreamKind(item) !== 'dash') return 'mp4';
  const probed = mediaStore.hlsProbeMap[item.id]?.result;
  if (!probed) return 'mp4';
  const chosen = mediaStore.selectedHlsVariant[item.id];
  if (chosen) {
    const matched = probed.variants.find((v) => v.uri === chosen);
    if (matched?.container) return matched.container;
  }
  return probed.outputContainer ?? 'mp4';
}

function streamBadgeLabel(item: MediaItem): string {
  const kind = getStreamKind(item);
  if (kind === 'dash') {
    const probed = mediaStore.hlsProbeMap[item.id]?.result;
    if (probed) {
      return resolvedStreamExt(item) === 'webm' ? 'DASH→WEBM' : 'DASH→MP4';
    }
    return 'DASH';
  }
  if (kind === 'hls') return 'HLS→MP4';
  return item.ext || item.type;
}

function streamProtocolName(item: MediaItem): string {
  return getStreamKind(item) === 'dash' ? 'DASH' : 'HLS';
}

function formatDuration(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '--';
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

async function openQualityDialog(item: MediaItem): Promise<void> {
  qualityDialogItem.value = item;
  qualityDialogRef.value?.showModal();
  if (!mediaStore.hlsProbeMap[item.id]?.result) {
    await mediaStore.inspectHlsVariants(item);
  }
}

function closeQualityDialog(): void {
  qualityDialogRef.value?.close();
  qualityDialogItem.value = null;
}

function selectVariantAndDownload(item: MediaItem, variantUri?: string): void {
  if (variantUri) {
    mediaStore.setSelectedHlsVariant(item.id, variantUri);
  }
  closeQualityDialog();
  void mediaStore.downloadSingleItem(item, false);
}
</script>

<template>
  <div class="flex-1 min-h-26 flex flex-col">
    <!-- Selection & View Mode Sub-Toolbar -->
    <div
      v-if="mediaStore.items.length > 0"
      class="shrink-0 flex-wrap px-3 py-1.5 border-b border-line-subtle bg-canvas flex items-center justify-between gap-2 text-xs"
    >
      <div class="flex items-center gap-1">
        <button
          type="button"
          class="btn-ghost px-1.5 py-1 text-xs"
          @click="mediaStore.selectAllFiltered()"
        >
          全選
        </button>
        <button
          type="button"
          class="btn-ghost px-1.5 py-1 text-xs"
          @click="mediaStore.invertFilteredSelection()"
        >
          反選
        </button>
        <button
          type="button"
          class="btn-ghost px-1.5 py-1 text-xs text-ink-muted hover:text-ink-primary"
          @click="mediaStore.clearSelection()"
        >
          取消
        </button>
        <span class="font-mono text-[11px] text-ink-muted pl-1 tabular-nums">
          已選
          <strong :class="mediaStore.selectedItems.length > 0 ? 'text-ink-primary font-semibold' : 'font-normal'">
            {{ mediaStore.selectedItems.length }}
          </strong>
        </span>
      </div>

      <div class="seg-track">
        <button
          type="button"
          class="seg-btn p-1.5"
          :class="mediaStore.viewMode === 'grid' ? 'seg-btn-active' : 'seg-btn-inactive'"
          :aria-pressed="mediaStore.viewMode === 'grid'"
          title="格狀檢視"
          aria-label="格狀檢視"
          @click="mediaStore.viewMode = 'grid'"
        >
          <span class="i-lucide-layout-grid text-xs" />
        </button>
        <button
          type="button"
          class="seg-btn p-1.5"
          :class="mediaStore.viewMode === 'list' ? 'seg-btn-active' : 'seg-btn-inactive'"
          :aria-pressed="mediaStore.viewMode === 'list'"
          title="列表檢視"
          aria-label="列表檢視"
          @click="mediaStore.viewMode = 'list'"
        >
          <span class="i-lucide-list text-xs" />
        </button>
      </div>
    </div>

    <!-- Virtual Scroll Area -->
    <div ref="scrollContainerRef" class="flex-1 min-h-0 overflow-y-auto px-3 py-2.5">
      <!-- Scanning Spinner -->
      <div
        v-if="mediaStore.isScanning && mediaStore.items.length === 0"
        class="h-full flex flex-col items-center justify-center text-ink-muted gap-2"
      >
        <span class="i-lucide-loader-2 animate-spin text-2xl text-accent" />
        <p class="text-xs">正在並行掃描分頁媒體資源…</p>
      </div>

      <!-- Empty: No Media Found -->
      <div
        v-else-if="mediaStore.items.length === 0"
        class="empty-state"
      >
        <img src="/media-empty.svg" alt="" width="150" height="106" />
        <p class="text-xs text-ink-secondary font-medium">尚未偵測到可下載媒體</p>
        <p class="text-[11px] leading-relaxed">
          在有圖片或影片的分頁按「掃描」，<br />或選擇「多分頁」一次掃描多個網頁。
        </p>
      </div>

      <!-- Empty: Filtered Out -->
      <div
        v-else-if="mediaStore.filteredItems.length === 0"
        class="empty-state"
      >
        <span class="i-lucide-filter-x text-3xl opacity-50" />
        <p class="text-xs text-ink-secondary font-medium">沒有符合目前篩選條件的媒體</p>
        <button type="button" class="btn-secondary mt-1" @click="mediaStore.resetFilters()">
          清除篩選條件
        </button>
      </div>

      <!-- Virtualized Grid or List -->
      <div
        v-else
        class="relative w-full"
        :style="{ height: `${virtualizer.getTotalSize()}px` }"
      >
        <!-- Grid Rows -->
        <template v-if="mediaStore.viewMode === 'grid'">
          <div
            v-for="vRow in virtualizer.getVirtualItems()"
            :key="String(vRow.key)"
            :data-index="vRow.index"
            :ref="measureRowElement"
            class="absolute top-0 left-0 w-full grid gap-2.5 pb-2.5"
            :style="{ transform: `translateY(${vRow.start}px)`, gridTemplateColumns: `repeat(${gridColumns}, minmax(0, 1fr))` }"
          >
            <article
              v-for="item in gridRows[vRow.index]"
              :key="item.id"
              class="media-card panel-card overflow-hidden flex flex-col group transition-colors cursor-pointer"
              :class="
                mediaStore.selectedMediaIds.has(item.id)
                  ? 'border-accent ring-1 ring-accent/40'
                  : 'hover:border-line-strong'
              "
              @click="handleCardClick(item, $event)"
            >
              <!-- Thumbnail -->
              <div class="relative aspect-4/3 media-checkerboard overflow-hidden flex items-center justify-center">
                <MediaPreview
                  v-if="item.previewUrl"
                  :src="item.previewUrl"
                  :alt="item.originalFilename"
                  loading="lazy"
                  class="w-full h-full object-contain transition-transform duration-200 group-hover:scale-103"
                />
                <div v-else class="flex flex-col items-center gap-1 text-ink-muted">
                  <span class="i-lucide-film text-2xl" />
                  <span class="text-[10px] font-mono uppercase">{{ item.ext || 'VIDEO' }}</span>
                </div>

                <!-- Selection Checkbox Indicator -->
                <button
                  type="button"
                  role="checkbox"
                  :aria-label="`選取 ${item.originalFilename}`"
                  :aria-checked="mediaStore.selectedMediaIds.has(item.id)"
                  :disabled="item.restricted"
                  class="cursor-pointer absolute top-1.5 left-1.5 w-4.5 h-4.5 rounded flex items-center justify-center border shadow-sm transition-colors"
                  :class="
                    item.restricted
                      ? 'bg-canvas/75 border-line-subtle opacity-45'
                      : mediaStore.selectedMediaIds.has(item.id)
                        ? 'bg-accent-solid border-accent text-canvas'
                        : 'bg-canvas/85 border-ink-secondary/80 text-transparent group-hover:border-ink-primary'
                  "
                >
                  <span class="i-lucide-check text-xs" />
                </button>

                <!-- Format Badge -->
                <span
                  class="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold uppercase border shadow-sm"
                  :class="
                    isStreamItem(item)
                      ? 'bg-ok/20 text-ok border-ok/55'
                      : 'bg-canvas/90 text-ink-primary border-line-strong/80'
                  "
                >
                  {{ streamBadgeLabel(item) }}
                </span>

                <!-- Dimensions Badge -->
                <span
                  v-if="formatDimensions(item)"
                  class="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded text-[10px] font-mono font-medium tabular-nums bg-canvas/90 text-ink-primary border border-line-subtle shadow-sm"
                >
                  {{ formatDimensions(item) }}
                </span>

                <!-- Multi-tab Source Count Badge -->
                <span
                  v-if="item.sourceTabIds.length > 1"
                  class="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold bg-canvas/90 text-info border border-info/55"
                  :title="`出現在 ${item.sourceTabIds.length} 個分頁`"
                >
                  {{ item.sourceTabIds.length }}T
                </span>

                <!-- Restricted Tag -->
                <span
                  v-if="item.restricted"
                  class="absolute inset-x-1.5 bottom-1.5 px-1.5 py-0.5 rounded text-[10px] bg-warn text-canvas font-semibold text-center truncate"
                  :title="item.restrictionReason"
                >
                  串流／受限
                </span>
              </div>

              <!-- Footer -->
              <div class="p-2 flex flex-col gap-1">
                <p
                  class="text-xs text-ink-primary font-medium truncate"
                  :title="item.originalFilename + (item.ext ? '.' + item.ext : '')"
                >
                  {{ item.originalFilename }}
                </p>
                <div class="flex items-center justify-between gap-1">
                  <span class="text-[11px] font-mono text-ink-muted truncate" :title="item.domain">
                    {{ item.domain }}
                  </span>
                  <div class="flex items-center gap-1 shrink-0">
                    <button
                      v-if="isStreamItem(item)"
                      type="button"
                      class="btn-ghost p-1 text-ok"
                      :title="`選擇 ${streamProtocolName(item)} 畫質與檢視串流資訊`"
                      :aria-label="`選擇 ${streamProtocolName(item)} 畫質`"
                      @click.stop="openQualityDialog(item)"
                    >
                      <span class="i-lucide-sliders-horizontal text-xs" />
                    </button>
                    <button
                      type="button"
                      class="btn-ghost p-1"
                      :disabled="item.restricted || mediaStore.downloadingIds.has(item.id)"
                      title="另存新檔（詢問儲存位置）"
                      aria-label="另存新檔"
                      @click.stop="mediaStore.downloadSingleItem(item, true)"
                    >
                      <span class="i-lucide-folder-input text-xs" />
                    </button>
                    <button
                      type="button"
                      class="btn-secondary px-1.5 py-1"
                      :disabled="item.restricted || mediaStore.downloadingIds.has(item.id)"
                      :title="isStreamItem(item) ? '下載並合併為 MP4' : '立即下載此檔案'"
                      :aria-label="isStreamItem(item) ? '下載並合併為 MP4' : '立即下載此檔案'"
                      @click.stop="mediaStore.downloadSingleItem(item, false)"
                    >
                      <span
                        class="text-xs"
                        :class="
                          mediaStore.downloadingIds.has(item.id)
                            ? 'i-lucide-loader-2 animate-spin'
                            : 'i-lucide-arrow-down-to-line'
                        "
                      />
                    </button>
                  </div>
                </div>
              </div>
            </article>
          </div>
        </template>

        <!-- List View Rows -->
        <template v-else>
          <div
            v-for="vRow in virtualizer.getVirtualItems()"
            :key="String(vRow.key)"
            :data-index="vRow.index"
            :ref="measureRowElement"
            class="absolute top-0 left-0 w-full pb-1.5"
            :style="{ transform: `translateY(${vRow.start}px)` }"
          >
            <article
              v-if="mediaStore.filteredItems[vRow.index]"
              class="panel-card px-2 py-1.5 flex items-center gap-2 cursor-pointer transition-colors"
              :class="
                mediaStore.selectedMediaIds.has(mediaStore.filteredItems[vRow.index].id)
                  ? 'border-accent bg-accent/6'
                  : 'hover:border-line-strong'
              "
              @click="handleCardClick(mediaStore.filteredItems[vRow.index], $event)"
            >
              <input
                type="checkbox"
                class="accent-accent shrink-0 cursor-pointer"
                :aria-label="`選取 ${mediaStore.filteredItems[vRow.index].originalFilename}`"
                :disabled="mediaStore.filteredItems[vRow.index].restricted"
                :checked="mediaStore.selectedMediaIds.has(mediaStore.filteredItems[vRow.index].id)"
                @click.stop
                @change="mediaStore.toggleMediaSelection(mediaStore.filteredItems[vRow.index].id, false)"
              />

              <div class="w-10 h-10 rounded media-checkerboard overflow-hidden shrink-0 flex items-center justify-center">
                <MediaPreview
                  v-if="mediaStore.filteredItems[vRow.index].previewUrl"
                  :src="mediaStore.filteredItems[vRow.index].previewUrl"
                  :alt="mediaStore.filteredItems[vRow.index].originalFilename"
                  loading="lazy"
                  class="w-full h-full object-contain"
                />
                <span v-else class="i-lucide-film text-ink-muted text-sm" />
              </div>

              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5">
                  <span class="text-xs font-medium text-ink-primary truncate">
                    {{ mediaStore.filteredItems[vRow.index].originalFilename }}
                  </span>
                  <span
                    class="text-[10px] font-mono font-semibold uppercase px-1.5 py-0.2 rounded border shrink-0"
                    :class="
                      isStreamItem(mediaStore.filteredItems[vRow.index])
                        ? 'bg-ok/20 text-ok border-ok/45'
                        : 'bg-surface-2 text-ink-secondary border-line-subtle'
                    "
                  >
                    {{ streamBadgeLabel(mediaStore.filteredItems[vRow.index]) }}
                  </span>
                </div>
                <div class="flex items-center gap-2 text-[11px] font-mono text-ink-muted mt-0.5">
                  <span class="truncate">{{ mediaStore.filteredItems[vRow.index].domain }}</span>
                  <span v-if="formatDimensions(mediaStore.filteredItems[vRow.index])" class="shrink-0 text-ink-secondary">
                    {{ formatDimensions(mediaStore.filteredItems[vRow.index]) }}
                  </span>
                  <span
                    v-if="mediaStore.filteredItems[vRow.index].restricted"
                    class="text-warn font-medium shrink-0"
                  >
                    受限
                  </span>
                </div>
              </div>

              <div class="flex items-center gap-1 shrink-0">
                <button
                  v-if="isStreamItem(mediaStore.filteredItems[vRow.index])"
                  type="button"
                  class="btn-ghost p-1.5 text-ok"
                  :title="`選擇 ${streamProtocolName(mediaStore.filteredItems[vRow.index])} 畫質與檢視串流資訊`"
                  :aria-label="`選擇 ${streamProtocolName(mediaStore.filteredItems[vRow.index])} 畫質`"
                  @click.stop="openQualityDialog(mediaStore.filteredItems[vRow.index])"
                >
                  <span class="i-lucide-sliders-horizontal text-xs" />
                </button>
                <button
                  type="button"
                  class="btn-secondary p-1.5 shrink-0"
                  :disabled="
                    mediaStore.filteredItems[vRow.index].restricted ||
                    mediaStore.downloadingIds.has(mediaStore.filteredItems[vRow.index].id)
                  "
                  :title="isStreamItem(mediaStore.filteredItems[vRow.index]) ? '下載並合併為 MP4' : '單檔下載'"
                  @click.stop="mediaStore.downloadSingleItem(mediaStore.filteredItems[vRow.index])"
                >
                  <span class="i-lucide-arrow-down-to-line text-xs" />
                </button>
              </div>
            </article>
          </div>
        </template>
      </div>
    </div>

    <!-- Native <dialog> for HLS Quality Selection & Stream Inspection -->
    <dialog
      ref="qualityDialogRef"
      aria-label="畫質與串流資訊"
      class="m-auto w-[min(92vw,340px)] rounded-lg bg-surface-1 text-ink-primary border border-line-strong p-0 shadow-2xl backdrop:bg-black/65"
      @cancel.prevent="closeQualityDialog"
    >
      <div v-if="qualityDialogItem" class="p-3 space-y-2.5">
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle pb-2">
          <div class="min-w-0">
            <h3 class="text-xs font-semibold text-ink-primary flex items-center gap-1.5">
              <span class="i-lucide-film text-ok text-sm" />
              <span>{{ streamProtocolName(qualityDialogItem) }} 畫質與串流資訊</span>
            </h3>
            <p class="text-[10px] font-mono text-ink-muted truncate mt-0.5" :title="qualityDialogItem.url">
              {{ qualityDialogItem.originalFilename }}.{{ resolvedStreamExt(qualityDialogItem) }}
            </p>
          </div>
          <button
            type="button"
            class="btn-ghost p-1 text-ink-secondary"
            aria-label="關閉"
            @click="closeQualityDialog"
          >
            <span class="i-lucide-x text-sm" />
          </button>
        </div>

        <!-- Loading -->
        <div
          v-if="mediaStore.hlsProbeMap[qualityDialogItem.id]?.loading"
          class="py-6 flex flex-col items-center justify-center gap-2 text-ink-secondary"
        >
          <span class="i-lucide-loader-2 animate-spin text-xl text-ok" />
          <span class="text-xs">
            {{
              getStreamKind(qualityDialogItem) === 'dash'
                ? '正在解析 MPD 串流清單…'
                : '正在解析 M3U8 播放清單…'
            }}
          </span>
        </div>

        <!-- Error -->
        <div
          v-else-if="mediaStore.hlsProbeMap[qualityDialogItem.id]?.error"
          class="rounded bg-danger/12 border border-danger/40 p-2.5 text-xs text-danger space-y-2"
        >
          <p>{{ mediaStore.hlsProbeMap[qualityDialogItem.id]?.error }}</p>
          <button
            type="button"
            class="btn-secondary px-2 py-1 text-[11px]"
            @click="mediaStore.inspectHlsVariants(qualityDialogItem)"
          >
            重新解析
          </button>
        </div>

        <!-- Probe Result -->
        <template v-else-if="mediaStore.hlsProbeMap[qualityDialogItem.id]?.result">
          <div
            v-if="mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.hasDrm"
            class="rounded bg-danger/12 border border-danger/40 p-2 text-xs text-danger"
          >
            {{ mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.drmReason || '偵測到 DRM 加密，無法下載' }}
          </div>

          <div
            v-else-if="mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.unsupportedReason"
            class="rounded bg-warn/15 border border-warn/45 p-2 text-xs text-warn"
          >
            {{ mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.unsupportedReason }}
          </div>

          <!-- Master Playlist Variants -->
          <div
            v-else-if="mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.isMaster"
            class="space-y-1.5 max-h-56 overflow-y-auto"
          >
            <p class="text-[11px] text-ink-secondary">
              偵測到多畫質清單，選擇欲合併下載的畫質（預設最高）：
            </p>
            <label
              v-for="variant in mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.variants"
              :key="variant.uri"
              class="flex items-center justify-between gap-2 px-2.5 py-2 rounded border cursor-pointer transition-colors"
              :class="
                (mediaStore.selectedHlsVariant[qualityDialogItem.id] ||
                  mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.variants[0]?.uri) ===
                variant.uri
                  ? 'border-ok bg-ok/10 text-ink-primary'
                  : 'border-line-subtle bg-canvas hover:border-line-strong text-ink-secondary'
              "
            >
              <div class="flex items-center gap-2 min-w-0">
                <input
                  type="radio"
                  name="hls-variant"
                  class="accent-ok shrink-0"
                  :checked="
                    (mediaStore.selectedHlsVariant[qualityDialogItem.id] ||
                      mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.variants[0]?.uri) ===
                    variant.uri
                  "
                  @change="mediaStore.setSelectedHlsVariant(qualityDialogItem.id, variant.uri)"
                />
                <div class="min-w-0">
                  <div class="text-xs font-medium truncate">{{ variant.label }}</div>
                  <div class="text-[10px] font-mono text-ink-muted truncate">
                    <template v-if="variant.width && variant.height">
                      {{ variant.width }}×{{ variant.height }}
                    </template>
                    <template v-if="variant.audioUri"> · 獨立音軌自動合併</template>
                  </div>
                </div>
              </div>
              <button
                type="button"
                class="btn-secondary px-2 py-1 text-[10px] shrink-0"
                @click.stop.prevent="selectVariantAndDownload(qualityDialogItem, variant.uri)"
              >
                下載
              </button>
            </label>
          </div>

          <!-- Direct Media Playlist Summary -->
          <div v-else class="rounded bg-canvas border border-line-subtle p-2.5 text-xs space-y-1">
            <div class="flex items-center justify-between">
              <span class="text-ink-secondary">分片數量</span>
              <span class="font-mono text-ink-primary">
                {{ mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.segmentCount ?? 0 }} 段
              </span>
            </div>
            <div class="flex items-center justify-between">
              <span class="text-ink-secondary">預估長度</span>
              <span class="font-mono text-ink-primary">
                {{ formatDuration(mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.totalDuration) }}
              </span>
            </div>
            <div class="flex items-center justify-between">
              <span class="text-ink-secondary">加密狀態</span>
              <span class="font-mono text-ink-primary">
                {{
                  mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.isEncrypted
                    ? 'AES-128（自動解密）'
                    : '無加密'
                }}
              </span>
            </div>
          </div>
        </template>

        <div class="flex items-center justify-end gap-1.5 pt-1 border-t border-line-subtle">
          <button type="button" class="btn-ghost px-2.5 py-1 text-xs" @click="closeQualityDialog">
            取消
          </button>
          <button
            type="button"
            class="btn-primary px-3 py-1 text-xs"
            :disabled="
              Boolean(
                mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.hasDrm ||
                  mediaStore.hlsProbeMap[qualityDialogItem.id]?.result?.unsupportedReason
              )
            "
            @click="
              selectVariantAndDownload(
                qualityDialogItem,
                mediaStore.selectedHlsVariant[qualityDialogItem.id]
              )
            "
          >
            下載並合併為 MP4
          </button>
        </div>
      </div>
    </dialog>
  </div>
</template>
