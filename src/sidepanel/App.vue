<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useMediaStore } from './stores/mediaStore';
import TabSelector from './components/TabSelector.vue';
import FilterBar from './components/FilterBar.vue';
import MediaGrid from './components/MediaGrid.vue';
import BatchConfigBar from './components/BatchConfigBar.vue';

const mediaStore = useMediaStore();
const activeView = ref<'scan' | 'downloads'>('scan');

function openOptions(): void {
  void chrome.runtime.openOptionsPage();
}

onMounted(async () => {
  await mediaStore.initPreferences();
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
            <h1 class="text-xs font-semibold tracking-wide text-ink-primary truncate m-0">
              MEDIA BATCH
            </h1>
            <p class="text-[10px] font-mono text-ink-muted leading-none mt-0.5 m-0">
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

    <!-- Main Content: Scan & Filter View -->
    <main v-if="activeView === 'scan'" class="flex-1 min-h-0 flex flex-col">
      <TabSelector />
      <FilterBar />

      <!-- Warnings for skipped tabs or scan errors -->
      <div
        v-if="mediaStore.scanError"
        class="mx-3 mt-2 rounded-md bg-danger/12 border border-danger/40 px-2.5 py-1.5 text-xs text-danger flex items-start gap-2 shrink-0"
      >
        <span class="i-lucide-alert-circle shrink-0 mt-0.5" />
        <span>{{ mediaStore.scanError }}</span>
      </div>

      <div
        v-else-if="mediaStore.skippedTabs.length > 0"
        class="mx-3 mt-2 rounded-md bg-warn/10 border border-warn/35 px-2.5 py-1.5 text-[11px] text-warn shrink-0 max-h-20 overflow-y-auto"
      >
        <div v-for="skip in mediaStore.skippedTabs" :key="skip.tabId" class="flex items-start gap-1.5">
          <span class="i-lucide-shield-alert shrink-0 mt-0.5" />
          <span class="break-all">{{ skip.title }}：{{ skip.reason }}</span>
        </div>
      </div>

      <MediaGrid />
      <BatchConfigBar @batch-started="activeView = 'downloads'" />
    </main>

    <!-- Downloads Tab Placeholder (Expanded in Phase 4) -->
    <main v-else class="flex-1 flex flex-col items-center justify-center text-center p-6 text-ink-muted gap-2">
      <span class="i-lucide-activity text-3xl opacity-50" />
      <p class="text-xs text-ink-secondary font-medium">下載佇列與進度面板</p>
      <p class="text-[11px] max-w-60 leading-relaxed">
        批次下載佇列、並發控制與即時進度監控將於 Phase 4 完整啟用。
      </p>
    </main>

    <!-- Floating Toast -->
    <div
      v-if="mediaStore.statusToast"
      role="status"
      class="fixed bottom-3 left-3 right-3 rounded-md px-3 py-2 text-xs shadow-lg border flex items-center gap-2 z-50"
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
