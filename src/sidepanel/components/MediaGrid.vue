<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useVirtualizer } from '@tanstack/vue-virtual';
import { useMediaStore } from '../stores/mediaStore';
import type { MediaItem } from '@/shared/types';

const mediaStore = useMediaStore();
const scrollContainerRef = ref<HTMLElement | null>(null);

const GRID_COLUMNS = 2;

const gridRows = computed<MediaItem[][]>(() => {
  const list = mediaStore.filteredItems;
  const rows: MediaItem[][] = [];
  for (let i = 0; i < list.length; i += GRID_COLUMNS) {
    rows.push(list.slice(i, i + GRID_COLUMNS));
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
    estimateSize: () => (mediaStore.viewMode === 'grid' ? 204 : 64),
    overscan: 6,
  }))
);

watch(
  () => [mediaStore.viewMode, mediaStore.filteredItems.length],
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
</script>

<template>
  <div class="flex-1 min-h-0 flex flex-col">
    <!-- Selection & View Mode Sub-Toolbar -->
    <div
      v-if="mediaStore.items.length > 0"
      class="shrink-0 px-3 py-1.5 border-b border-line-subtle bg-canvas flex items-center justify-between gap-2 text-xs"
    >
      <div class="flex items-center gap-1">
        <button
          type="button"
          class="btn-ghost px-2 py-1 text-xs"
          @click="mediaStore.selectAllFiltered()"
        >
          全選
        </button>
        <button
          type="button"
          class="btn-ghost px-2 py-1 text-xs"
          @click="mediaStore.invertFilteredSelection()"
        >
          反選
        </button>
        <button
          type="button"
          class="btn-ghost px-2 py-1 text-xs text-ink-muted hover:text-ink-primary"
          @click="mediaStore.clearSelection()"
        >
          取消
        </button>
        <span class="font-mono text-[11px] text-ink-muted pl-1 tabular-nums">
          · 已選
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
        class="h-full flex flex-col items-center justify-center text-center text-ink-muted px-6 gap-2"
      >
        <span class="i-lucide-image-off text-3xl opacity-50" />
        <p class="text-xs text-ink-secondary font-medium">尚未偵測到可下載媒體</p>
        <p class="text-[11px] leading-relaxed">
          切換至包含圖片或影片的分頁，或使用上方「多分頁」選擇多個分頁進行掃描。
        </p>
      </div>

      <!-- Empty: Filtered Out -->
      <div
        v-else-if="mediaStore.filteredItems.length === 0"
        class="h-full flex flex-col items-center justify-center text-center text-ink-muted px-6 gap-2"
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
            class="absolute top-0 left-0 w-full grid grid-cols-2 gap-2.5 pb-2.5"
            :style="{ transform: `translateY(${vRow.start}px)` }"
          >
            <article
              v-for="item in gridRows[vRow.index]"
              :key="item.id"
              class="panel-card overflow-hidden flex flex-col group transition-colors cursor-pointer"
              :class="
                mediaStore.selectedMediaIds.has(item.id)
                  ? 'border-accent ring-1 ring-accent/40'
                  : 'hover:border-line-strong'
              "
              @click="handleCardClick(item, $event)"
            >
              <!-- Thumbnail -->
              <div class="relative aspect-4/3 media-checkerboard overflow-hidden flex items-center justify-center">
                <img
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
                <div
                  class="absolute top-1.5 left-1.5 w-4.5 h-4.5 rounded flex items-center justify-center border shadow-sm transition-colors"
                  :class="
                    item.restricted
                      ? 'bg-canvas/75 border-line-subtle opacity-45'
                      : mediaStore.selectedMediaIds.has(item.id)
                        ? 'bg-accent-solid border-accent text-white'
                        : 'bg-canvas/85 border-ink-secondary/80 text-transparent group-hover:border-ink-primary'
                  "
                >
                  <span class="i-lucide-check text-[11px]" />
                </div>

                <!-- Format Badge -->
                <span
                  class="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold uppercase bg-canvas/90 text-ink-primary border border-line-strong/80 shadow-sm"
                >
                  {{ item.ext || item.type }}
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
                      title="立即下載此檔案"
                      aria-label="立即下載此檔案"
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
                :disabled="mediaStore.filteredItems[vRow.index].restricted"
                :checked="mediaStore.selectedMediaIds.has(mediaStore.filteredItems[vRow.index].id)"
                @click.stop
                @change="mediaStore.toggleMediaSelection(mediaStore.filteredItems[vRow.index].id, false)"
              />

              <div class="w-10 h-10 rounded media-checkerboard overflow-hidden shrink-0 flex items-center justify-center">
                <img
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
                    class="text-[10px] font-mono font-semibold uppercase px-1.5 py-0.2 rounded bg-surface-2 text-ink-secondary border border-line-subtle shrink-0"
                  >
                    {{ mediaStore.filteredItems[vRow.index].ext || mediaStore.filteredItems[vRow.index].type }}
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

              <button
                type="button"
                class="btn-secondary p-1.5 shrink-0"
                :disabled="
                  mediaStore.filteredItems[vRow.index].restricted ||
                  mediaStore.downloadingIds.has(mediaStore.filteredItems[vRow.index].id)
                "
                title="單檔下載"
                @click.stop="mediaStore.downloadSingleItem(mediaStore.filteredItems[vRow.index])"
              >
                <span class="i-lucide-arrow-down-to-line text-xs" />
              </button>
            </article>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>
