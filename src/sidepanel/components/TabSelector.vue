<script setup lang="ts">
import { computed, ref } from 'vue';
import { useMediaStore } from '../stores/mediaStore';

const mediaStore = useMediaStore();
const showMultiDrawer = ref(false);
const tabQuery = ref('');

const visibleTabs = computed(() => {
  const q = tabQuery.value.trim().toLowerCase();
  if (!q) return mediaStore.tabs;
  return mediaStore.tabs.filter(
    (t) =>
      t.title.toLowerCase().includes(q) ||
      t.domain.toLowerCase().includes(q) ||
      t.url.toLowerCase().includes(q)
  );
});

const visibleScannableIds = computed(() =>
  visibleTabs.value.filter((t) => t.scannable).map((t) => t.id)
);

async function switchMode(mode: 'current' | 'multi'): Promise<void> {
  mediaStore.scanMode = mode;
  if (mode === 'multi') {
    showMultiDrawer.value = true;
    await mediaStore.refreshTabs(mediaStore.allWindows);
  } else {
    showMultiDrawer.value = false;
  }
}

async function toggleAllWindows(): Promise<void> {
  await mediaStore.refreshTabs(!mediaStore.allWindows);
}

const scanPercent = computed(() => {
  const { completed, total } = mediaStore.scanProgress;
  if (total <= 0) return 0;
  return Math.min(100, Math.round((completed / total) * 100));
});

async function handleScan(forceRefresh = false): Promise<void> {
  if (mediaStore.scanMode === 'multi') {
    showMultiDrawer.value = false;
  }
  await mediaStore.scanTargetTabs(undefined, { forceRefresh });
}
</script>

<template>
  <section class="shrink-0 border-b border-line-subtle bg-surface-1/80">
    <!-- Top Compact Scan Bar -->
    <div class="scan-row px-3 pt-3 pb-2 flex flex-wrap items-center justify-between gap-2">
      <div class="seg-track">
        <button
          type="button"
          class="seg-btn"
          :class="mediaStore.scanMode === 'current' ? 'seg-btn-active' : 'seg-btn-inactive'"
          :aria-pressed="mediaStore.scanMode === 'current'"
          @click="switchMode('current')"
        >
          <span class="i-lucide-panel-top" />當前分頁
        </button>
        <button
          type="button"
          class="seg-btn"
          :class="mediaStore.scanMode === 'multi' ? 'seg-btn-active' : 'seg-btn-inactive'"
          :aria-pressed="mediaStore.scanMode === 'multi'"
          @click="switchMode('multi')"
        >
          <span class="i-lucide-panels-top-left" /><span>多分頁</span>
          <span
            v-if="mediaStore.scanMode === 'multi'"
            class="font-mono text-[10px] font-semibold px-1.5 rounded bg-accent/20 text-accent"
          >
            {{ mediaStore.selectedTabIds.length }}
          </span>
        </button>
      </div>

      <div class="flex items-center gap-1.5">
        <button
          v-if="mediaStore.scanMode === 'multi'"
          type="button"
          class="btn-secondary px-2.5 py-1.5 text-xs"
          :aria-expanded="showMultiDrawer"
          :title="showMultiDrawer ? '收合分頁清單' : '展開分頁清單'"
          @click="showMultiDrawer = !showMultiDrawer"
        >
          <span class="i-lucide-layers text-xs" />
          <span>選擇</span>
          <span
            class="text-xs transition-transform"
            :class="showMultiDrawer ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
          />
        </button>

        <button
          type="button"
          class="btn-primary py-1.5 px-4"
          :disabled="mediaStore.isScanning"
          @click="handleScan(false)"
        >
          <span
            class="text-xs"
            :class="
              mediaStore.isScanning ? 'i-lucide-loader-2 animate-spin' : 'i-lucide-scan-search'
            "
          />
          <span>
            {{
              mediaStore.isScanning
                ? mediaStore.scanProgress.total > 1
                  ? `掃描中 ${mediaStore.scanProgress.completed}/${mediaStore.scanProgress.total}`
                  : '掃描中'
                : mediaStore.scanMode === 'multi'
                  ? `掃描 (${mediaStore.selectedTabIds.length})`
                  : '掃描'
            }}
          </span>
        </button>
      </div>
    </div>

    <!-- Current Target Summary Line -->
    <div class="px-3 pb-2.5 flex items-center justify-between gap-2 text-xs text-ink-muted">
      <div class="flex items-center gap-1.5 min-w-0">
        <span class="i-lucide-globe text-xs text-ink-muted shrink-0" />
        <span
          v-if="mediaStore.scanMode === 'current'"
          class="truncate text-ink-secondary"
          :title="mediaStore.activeTab?.title"
        >
          {{ mediaStore.activeTab?.title || '目前作用中分頁' }}
        </span>
        <span v-else class="truncate text-ink-secondary">
          已掃描 {{ mediaStore.scannedTabIds.length }} 個分頁（待掃描 {{ mediaStore.selectedTabIds.length }} 個）
        </span>
      </div>
      <span
        class="tabular-nums shrink-0 text-ink-muted"
      >
        {{ mediaStore.filteredItems.length }} / {{ mediaStore.items.length }} 項
      </span>
    </div>

    <!-- Streaming Multi-Tab Progress Bar -->
    <div
      v-if="mediaStore.isScanning && mediaStore.scanProgress.total > 1"
      class="h-0.5 w-full bg-surface-2 overflow-hidden"
    >
      <div
        class="h-full bg-accent transition-[width] duration-150"
        :style="{ width: `${scanPercent}%` }"
      />
    </div>

    <!-- Collapsible Multi-Tab Selection Drawer -->
    <div
      v-if="mediaStore.scanMode === 'multi' && showMultiDrawer"
      class="border-t border-line-subtle bg-canvas/95 px-3 py-2.5 space-y-2"
    >
      <div class="flex items-center gap-1.5">
        <div class="relative flex-1">
          <span
            class="i-lucide-search text-xs text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
          />
          <input
            v-model="tabQuery"
            type="text"
            class="input-field pl-7 py-1.5"
            placeholder="篩選分頁標題或網域..."
            aria-label="篩選分頁標題或網域"
          />
        </div>
        <button
          type="button"
          class="btn-secondary py-1.5 px-2.5 text-xs shrink-0"
          :class="mediaStore.allWindows ? '!border-accent text-accent' : ''"
          :aria-pressed="mediaStore.allWindows"
          @click="toggleAllWindows"
        >
          {{ mediaStore.allWindows ? '所有視窗' : '目前視窗' }}
        </button>
        <button
          type="button"
          class="btn-ghost p-1.5"
          title="重新整理分頁清單"
          aria-label="重新整理分頁清單"
          @click="mediaStore.refreshTabs(mediaStore.allWindows)"
        >
          <span class="i-lucide-refresh-cw text-xs" />
        </button>
      </div>

      <div class="flex items-center justify-between text-xs">
        <div class="flex items-center gap-2.5">
          <button
            type="button"
            class="text-xs font-medium text-ink-secondary hover:text-ink-primary underline-offset-2 hover:underline cursor-pointer"
            @click="mediaStore.selectAllScannableTabs(visibleScannableIds)"
          >
            全選可掃描
          </button>
          <button
            type="button"
            class="text-xs font-medium text-ink-secondary hover:text-ink-primary underline-offset-2 hover:underline cursor-pointer"
            @click="mediaStore.invertSelectedTabs(visibleScannableIds)"
          >
            反選
          </button>
          <button
            type="button"
            class="text-xs text-ink-muted hover:text-ink-primary underline-offset-2 hover:underline cursor-pointer"
            @click="mediaStore.clearSelectedTabs()"
          >
            清除
          </button>
        </div>
        <span class="font-mono text-[11px] text-ink-muted">
          可掃描 {{ visibleScannableIds.length }}/{{ visibleTabs.length }}
        </span>
      </div>

      <!-- Quick Scan Speed Options -->
      <div
        class="flex flex-wrap items-center justify-between gap-2 pt-1 pb-0.5 border-t border-line-subtle/60 text-[11px] text-ink-secondary"
      >
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <label class="flex items-center gap-1 cursor-pointer">
            <input
              v-model="mediaStore.includeBackgroundImages"
              type="checkbox"
              class="w-3 h-3 accent-accent cursor-pointer"
            />
            <span>含背景圖</span>
          </label>
          <label class="flex items-center gap-1 cursor-pointer">
            <input
              v-model="mediaStore.includeIframes"
              type="checkbox"
              class="w-3 h-3 accent-accent cursor-pointer"
            />
            <span>含 iframe</span>
          </label>
          <label
            class="flex items-center gap-1 cursor-pointer"
            title="允許勾選節能休眠分頁；掃描時於背景自動喚醒，完成後自動回復休眠"
          >
            <input
              type="checkbox"
              class="w-3 h-3 accent-accent cursor-pointer"
              :checked="mediaStore.wakeDiscardedTabs"
              @change="
                mediaStore.setWakeDiscardedTabs(($event.target as HTMLInputElement).checked)
              "
            />
            <span>喚醒休眠</span>
          </label>
        </div>
        <button
          type="button"
          class="text-[11px] text-ink-muted hover:text-accent cursor-pointer flex items-center gap-1"
          :disabled="mediaStore.isScanning"
          title="忽略背景分頁快取，強制重新掃描所有已勾選分頁"
          @click="handleScan(true)"
        >
          <span class="i-lucide-rotate-cw text-[10px]" />
          <span>強制重掃</span>
        </button>
      </div>

      <ul class="max-h-48 overflow-y-auto space-y-1.5">
        <li
          v-for="tab in visibleTabs"
          :key="tab.id"
          class="rounded-md border px-2.5 py-2 flex items-start gap-2 transition-colors"
          :class="
            !tab.scannable
              ? 'border-line-subtle bg-surface-1/40 opacity-65'
              : mediaStore.selectedTabIds.includes(tab.id)
                ? 'border-accent/65 bg-accent/10'
                : 'border-line-subtle bg-surface-1 hover:border-line-strong'
          "
        >
          <input
            type="checkbox"
            class="mt-0.5 w-3.5 h-3.5 accent-accent cursor-pointer shrink-0"
            :aria-label="tab.title"
            :disabled="!tab.scannable"
            :checked="mediaStore.selectedTabIds.includes(tab.id)"
            @change="mediaStore.toggleSelectedTab(tab.id)"
          />
          <img
            v-if="tab.favIconUrl"
            :src="tab.favIconUrl"
            alt=""
            class="w-4 h-4 rounded-xs mt-0.5 shrink-0 object-contain"
          />
          <span v-else class="i-lucide-file text-xs text-ink-muted mt-0.5 shrink-0" />

          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5">
              <span class="text-xs text-ink-primary truncate font-medium">{{ tab.title }}</span>
              <span
                v-if="tab.active"
                class="text-[10px] font-mono font-semibold px-1.5 rounded bg-info/18 text-info border border-info/35 shrink-0"
              >
                使用中
              </span>
              <span
                v-else-if="tab.discarded"
                class="text-[10px] font-mono font-semibold px-1.5 rounded bg-warn/18 text-warn border border-warn/35 shrink-0"
              >
                休眠
              </span>
              <span
                v-else-if="tab.frozen"
                class="text-[10px] font-mono font-semibold px-1.5 rounded bg-warn/14 text-warn border border-warn/30 shrink-0"
              >
                凍結
              </span>
            </div>
            <p v-if="tab.scannable" class="text-[11px] font-mono text-ink-muted truncate mt-0.5">
              {{ tab.domain }}
              <span v-if="tab.discarded" class="font-sans text-warn/90">
                · 背景喚醒後回復休眠
              </span>
            </p>
            <p v-else class="text-[11px] text-warn truncate mt-0.5">
              {{ tab.unscannableReason }}
            </p>
          </div>
        </li>
      </ul>
    </div>
  </section>
</template>
