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
          <div
            class="w-7 h-7 rounded-md bg-accent/18 border border-accent/45 flex items-center justify-center shrink-0"
          >
            <span class="i-lucide-download text-accent text-sm" />
          </div>
          <div class="min-w-0">
            <h1 class="text-[13px] font-semibold tracking-wide text-ink-primary truncate leading-tight">
              MEDIA BATCH
            </h1>
            <p class="text-[10px] font-mono text-ink-muted leading-none mt-0.5 tracking-wider">
              CONTACT SHEET · MV3
            </p>
          </div>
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
              探索
            </button>
            <button
              type="button"
              class="seg-btn"
              :class="activeView === 'downloads' ? 'seg-btn-active' : 'seg-btn-inactive'"
              :aria-pressed="activeView === 'downloads'"
              @click="activeView = 'downloads'"
            >
              <span>進度</span>
              <span
                v-if="downloadStore.counts.active > 0"
                class="font-mono text-[10px] font-semibold px-1.5 py-0.2 rounded-full bg-accent-solid text-white leading-tight"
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
            <span class="i-lucide-settings text-sm" />
          </button>
        </div>
      </div>
    </header>

    <!-- Main Content: Scan & Filter View -->
    <main v-if="activeView === 'scan'" class="flex-1 min-h-0 flex flex-col">
      <TabSelector />
      <FilterBar />

      <!-- Warnings for skipped tabs or scan errors -->
      <div
        v-if="mediaStore.scanError"
        role="alert"
        class="mx-3 mt-2 rounded-md bg-danger/14 border border-danger/45 px-2.5 py-2 text-xs text-danger flex items-start gap-2 shrink-0"
      >
        <span class="i-lucide-alert-circle shrink-0 mt-0.5" />
        <span>{{ mediaStore.scanError }}</span>
      </div>

      <div
        v-else-if="mediaStore.skippedTabs.length > 0"
        class="mx-3 mt-2 rounded-md bg-warn/12 border border-warn/40 px-2.5 py-1.5 text-xs text-warn shrink-0"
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
      <BatchConfigBar @batch-started="activeView = 'downloads'" />
    </main>

    <!-- Downloads Progress Panel -->
    <ProgressPanel v-else />

    <!-- Floating Toast -->
    <div
      v-if="mediaStore.statusToast"
      role="status"
      aria-live="polite"
      class="fixed bottom-3 left-3 right-3 rounded-md px-3 py-2 text-xs font-medium shadow-lg border flex items-center gap-2 z-50"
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
