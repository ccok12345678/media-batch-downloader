<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useMediaStore } from './stores/mediaStore';
import type { MediaItem } from '@/shared/types';

const mediaStore = useMediaStore();
const activeView = ref<'scan' | 'downloads'>('scan');

function openOptions(): void {
  void chrome.runtime.openOptionsPage();
}

function formatDimensions(item: MediaItem): string {
  if (item.width && item.height) {
    return `${item.width}×${item.height}`;
  }
  return '';
}

onMounted(async () => {
  await mediaStore.loadCachedScan();
  await mediaStore.refreshTabs(false);
  if (mediaStore.items.length === 0) {
    await mediaStore.scanCurrentTab();
  }
});
</script>

<template>
  <div class="h-screen flex flex-col bg-canvas text-ink-primary select-none">
    <!-- Top Brand & Navigation Header -->
    <header class="shrink-0 border-b border-line-subtle bg-surface-1 px-3 py-2.5">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <div
            class="w-6 h-6 rounded-md bg-accent/15 border border-accent/40 flex items-center justify-center shrink-0"
          >
            <span class="i-lucide-download text-accent text-sm" />
          </div>
          <div class="min-w-0">
            <h1 class="text-xs font-semibold tracking-wide text-ink-primary truncate">
              MEDIA BATCH
            </h1>
            <p class="text-[10px] font-mono text-ink-muted leading-none mt-0.5">
              CONTACT SHEET · MV3
            </p>
          </div>
        </div>

        <div class="flex items-center gap-1">
          <nav class="flex rounded-md bg-canvas p-0.5 border border-line-subtle" aria-label="主要檢視">
            <button
              type="button"
              class="px-2.5 py-1 text-[11px] font-medium rounded transition-colors cursor-pointer"
              :class="
                activeView === 'scan'
                  ? 'bg-surface-2 text-ink-primary'
                  : 'text-ink-muted hover:text-ink-secondary'
              "
              @click="activeView = 'scan'"
            >
              探索
            </button>
            <button
              type="button"
              class="px-2.5 py-1 text-[11px] font-medium rounded transition-colors cursor-pointer"
              :class="
                activeView === 'downloads'
                  ? 'bg-surface-2 text-ink-primary'
                  : 'text-ink-muted hover:text-ink-secondary'
              "
              @click="activeView = 'downloads'"
            >
              進度
            </button>
          </nav>

          <button
            type="button"
            class="btn-ghost p-1.5"
            title="開啟設定頁"
            aria-label="開啟設定頁"
            @click="openOptions"
          >
            <span class="i-lucide-settings text-sm" />
          </button>
        </div>
      </div>
    </header>

    <!-- Main Content: Scan View -->
    <main v-if="activeView === 'scan'" class="flex-1 min-h-0 flex flex-col">
      <!-- Active Tab Scan Bar -->
      <section class="shrink-0 px-3 py-2.5 border-b border-line-subtle bg-surface-1/60 flex items-center justify-between gap-2">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5 text-xs text-ink-primary">
            <span class="i-lucide-globe text-ink-muted text-xs shrink-0" />
            <span class="truncate font-medium">
              {{ mediaStore.activeTab?.title || '目前分頁' }}
            </span>
          </div>
          <div class="text-[11px] font-mono text-ink-muted mt-0.5 flex items-center gap-2">
            <span>共 {{ mediaStore.items.length }} 項</span>
            <span>·</span>
            <span>圖片 {{ mediaStore.imageCount }}</span>
            <span>·</span>
            <span>影片 {{ mediaStore.videoCount }}</span>
          </div>
        </div>

        <button
          type="button"
          class="btn-primary shrink-0"
          :disabled="mediaStore.isScanning"
          @click="mediaStore.scanCurrentTab()"
        >
          <span
            class="text-xs"
            :class="mediaStore.isScanning ? 'i-lucide-loader-2 animate-spin' : 'i-lucide-scan-search'"
          />
          <span>{{ mediaStore.isScanning ? '掃描中' : '掃描分頁' }}</span>
        </button>
      </section>

      <!-- Warning for skipped tabs or errors -->
      <div
        v-if="mediaStore.scanError"
        class="mx-3 mt-2.5 rounded-md bg-danger/12 border border-danger/40 px-2.5 py-2 text-xs text-danger flex items-start gap-2"
      >
        <span class="i-lucide-alert-circle shrink-0 mt-0.5" />
        <span>{{ mediaStore.scanError }}</span>
      </div>

      <div
        v-else-if="mediaStore.skippedTabs.length > 0"
        class="mx-3 mt-2.5 rounded-md bg-warn/10 border border-warn/35 px-2.5 py-2 text-[11px] text-warn"
      >
        <div v-for="skip in mediaStore.skippedTabs" :key="skip.tabId" class="flex items-start gap-1.5">
          <span class="i-lucide-shield-alert shrink-0 mt-0.5" />
          <span class="break-all">{{ skip.title }}：{{ skip.reason }}</span>
        </div>
      </div>

      <!-- Media Contact Sheet Grid -->
      <section class="flex-1 min-h-0 overflow-y-auto p-3">
        <div
          v-if="mediaStore.isScanning && mediaStore.items.length === 0"
          class="h-full flex flex-col items-center justify-center text-ink-muted gap-2"
        >
          <span class="i-lucide-loader-2 animate-spin text-2xl text-accent" />
          <p class="text-xs">正在解析頁面媒體資源…</p>
        </div>

        <div
          v-else-if="mediaStore.items.length === 0"
          class="h-full flex flex-col items-center justify-center text-center text-ink-muted px-6 gap-2"
        >
          <span class="i-lucide-image-off text-3xl opacity-50" />
          <p class="text-xs text-ink-secondary font-medium">尚未偵測到可下載媒體</p>
          <p class="text-[11px] leading-relaxed">
            請開啟包含圖片或影片的網頁，並點擊上方「掃描分頁」。
          </p>
        </div>

        <div v-else class="grid grid-cols-2 gap-2.5">
          <article
            v-for="item in mediaStore.items"
            :key="item.id"
            class="panel-card overflow-hidden flex flex-col group hover:border-line-strong transition-colors"
          >
            <!-- Thumbnail Preview -->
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

              <!-- Type & Format Badge -->
              <span
                class="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded text-[10px] font-mono uppercase tracking-wider bg-canvas/85 text-ink-primary border border-line-subtle"
              >
                {{ item.ext || item.type }}
              </span>

              <!-- Dimensions Badge -->
              <span
                v-if="formatDimensions(item)"
                class="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-canvas/85 text-ink-secondary"
              >
                {{ formatDimensions(item) }}
              </span>

              <!-- Restricted Overlay -->
              <span
                v-if="item.restricted"
                class="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded text-[10px] bg-warn/90 text-canvas font-semibold"
                :title="item.restrictionReason"
              >
                受限
              </span>
            </div>

            <!-- Metadata & Single Download Action -->
            <div class="p-2 flex flex-col gap-1.5">
              <p
                class="text-[11px] text-ink-primary font-medium truncate"
                :title="item.originalFilename + (item.ext ? '.' + item.ext : '')"
              >
                {{ item.originalFilename }}
              </p>
              <div class="flex items-center justify-between gap-1">
                <span class="text-[10px] font-mono text-ink-muted truncate" :title="item.domain">
                  {{ item.domain }}
                </span>
                <button
                  type="button"
                  class="btn-secondary px-2 py-0.5 text-[11px] shrink-0"
                  :disabled="item.restricted || mediaStore.downloadingIds.has(item.id)"
                  @click="mediaStore.downloadSingleItem(item)"
                >
                  <span
                    class="text-xs"
                    :class="
                      mediaStore.downloadingIds.has(item.id)
                        ? 'i-lucide-loader-2 animate-spin'
                        : 'i-lucide-arrow-down-to-line'
                    "
                  />
                  <span>下載</span>
                </button>
              </div>
            </div>
          </article>
        </div>
      </section>
    </main>

    <!-- Downloads Tab Placeholder (Expanded in Phase 4) -->
    <main v-else class="flex-1 flex flex-col items-center justify-center text-center p-6 text-ink-muted gap-2">
      <span class="i-lucide-activity text-3xl opacity-50" />
      <p class="text-xs text-ink-secondary font-medium">下載佇列與進度面板</p>
      <p class="text-[11px] max-w-60 leading-relaxed">
        單檔下載已可透過瀏覽器下載列追蹤，並發佇列與即時進度面板將於後續階段啟用。
      </p>
    </main>

    <!-- Floating Toast -->
    <div
      v-if="mediaStore.statusToast"
      role="status"
      class="fixed bottom-3 left-3 right-3 rounded-md px-3 py-2 text-xs shadow-lg border flex items-center gap-2"
      :class="
        mediaStore.statusToast.type === 'ok'
          ? 'bg-surface-2 border-ok/40 text-ok'
          : 'bg-surface-2 border-danger/50 text-danger'
      "
    >
      <span
        :class="
          mediaStore.statusToast.type === 'ok' ? 'i-lucide-check-circle-2' : 'i-lucide-x-circle'
        "
      />
      <span class="truncate">{{ mediaStore.statusToast.message }}</span>
    </div>
  </div>
</template>
