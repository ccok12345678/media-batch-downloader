<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { useMediaStore } from './stores/mediaStore';
import { useDownloadStore } from './stores/downloadStore';
import TabSelector from './components/TabSelector.vue';
import FilterBar from './components/FilterBar.vue';
import MediaGrid from './components/MediaGrid.vue';
import BatchConfigBar from './components/BatchConfigBar.vue';
import ProgressPanel from './components/ProgressPanel.vue';

const mediaStore = useMediaStore();
const downloadStore = useDownloadStore();
const activeView = ref<'scan' | 'downloads'>('scan');

function openOptions(): void {
  void chrome.runtime.openOptionsPage();
}

onMounted(async () => {
  await Promise.all([mediaStore.initPreferences(), downloadStore.init()]);
  mediaStore.bindLiveHlsWatcher();
  await mediaStore.loadCachedScan();
  await mediaStore.refreshTabs(false);
  if (mediaStore.items.length === 0) {
    await mediaStore.scanCurrentTab();
  }
});

onUnmounted(() => {
  mediaStore.unbindLiveHlsWatcher();
  downloadStore.dispose();
});
</script>

<template>
  <div class="h-screen flex flex-col bg-canvas text-ink-primary select-none">
    <!-- Top Brand & Navigation Header -->
    <header class="shrink-0 border-b border-line-subtle bg-surface-1 px-3 py-2.5">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <div class="brand-mark" aria-hidden="true">
            <span class="i-lucide-arrow-down-to-line" />
          </div>
          <h1 class="text-[14px] font-bold tracking-tight truncate">MEDIA BATCH</h1>
        </div>

        <div class="flex items-center gap-1.5">
          <nav class="seg-track" aria-label="主要檢視">
            <button
              type="button"
              class="seg-btn"
              :class="activeView === 'scan' ? 'seg-btn-active' : 'seg-btn-inactive'"
              :aria-pressed="activeView === 'scan'"
              @click="activeView = 'scan'"
            >
              <span class="i-lucide-compass" />探索
            </button>
            <button
              type="button"
              class="seg-btn"
              :class="activeView === 'downloads' ? 'seg-btn-active' : 'seg-btn-inactive'"
              :aria-pressed="activeView === 'downloads'"
              @click="activeView = 'downloads'"
            >
              <span class="i-lucide-list-checks" /><span>進度</span>
              <span
                v-if="downloadStore.counts.active > 0"
                class="font-mono text-[10px] font-semibold px-1.5 py-0.2 rounded-full bg-accent-solid text-canvas leading-tight"
              >
                {{ downloadStore.counts.active }}
              </span>
            </button>
          </nav>

          <button
            type="button"
            class="btn-ghost p-1.5 text-ink-secondary hover:text-ink-primary"
            title="開啟設定頁"
            aria-label="開啟設定頁"
            @click="openOptions"
          >
            <span class="i-lucide-settings text-base" />
          </button>
        </div>
      </div>
    </header>

    <!-- Main Content: Scan & Filter View -->
    <template v-if="activeView === 'scan'">
      <main class="flex-1 min-h-0 flex flex-col">
        <div class="scan-controls">
          <TabSelector />
          <FilterBar />
        </div>

        <!-- Warnings for skipped tabs or scan errors -->
        <div
          v-if="mediaStore.scanError"
          role="alert"
          class="max-h-[16vh] overflow-auto mx-3 mt-2 rounded-md bg-danger/14 border border-danger/45 px-2.5 py-2 text-xs text-danger flex items-start gap-2 shrink-0"
        >
          <span class="i-lucide-alert-circle shrink-0 mt-0.5" />
          <span>{{ mediaStore.scanError }}</span>
        </div>

        <div
          v-else-if="mediaStore.skippedTabs.length > 0"
          class="max-h-[16vh] overflow-auto mx-3 mt-2 rounded-md bg-warn/12 border border-warn/40 px-2.5 py-1.5 text-xs text-warn shrink-0"
        >
          <div
            v-if="mediaStore.retryableSkippedTabs.length > 0"
            class="flex items-center justify-between gap-2 pb-1 mb-1 border-b border-warn/25"
          >
            <span class="font-medium">
              {{ mediaStore.skippedTabs.length }} 個分頁掃描略過或失敗
            </span>
            <button
              type="button"
              class="px-2 py-0.5 rounded bg-warn/20 hover:bg-warn/30 text-warn font-medium text-[11px] flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-50"
              :disabled="mediaStore.isScanning"
              @click="mediaStore.retrySkippedTabs()"
            >
              <span class="i-lucide-rotate-cw text-[10px]" />
              <span>重試失敗分頁 ({{ mediaStore.retryableSkippedTabs.length }})</span>
            </button>
          </div>
          <div class="max-h-20 overflow-y-auto space-y-0.5">
            <div
              v-for="skip in mediaStore.skippedTabs"
              :key="skip.tabId"
              class="flex items-start gap-1.5"
            >
              <span class="i-lucide-shield-alert shrink-0 mt-0.5" />
              <span class="break-all">{{ skip.title }}：{{ skip.reason }}</span>
            </div>
          </div>
        </div>

        <MediaGrid />
      </main>
      <BatchConfigBar @batch-started="activeView = 'downloads'" />
    </template>

    <!-- Downloads Progress Panel -->
    <ProgressPanel v-else />

    <!-- Floating Toast -->
    <div
      v-if="mediaStore.statusToast"
      role="status"
      aria-live="polite"
      class="fixed pointer-events-none bottom-16 left-3 right-3 rounded-md px-3 py-2 text-xs font-medium shadow-lg border flex items-center gap-2 z-50"
      :class="
        mediaStore.statusToast.type === 'ok'
          ? 'bg-surface-2 border-ok/50 text-ok'
          : 'bg-surface-2 border-danger/55 text-danger'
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
