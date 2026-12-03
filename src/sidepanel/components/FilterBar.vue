<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useMediaStore } from '../stores/mediaStore';
import type { MediaType } from '@/shared/types';

const mediaStore = useMediaStore();
const expanded = ref(false);
const showExclude = ref(false);
const showSavePreset = ref(false);
const presetNameInput = ref('');

async function handleSavePreset(): Promise<void> {
  if (!presetNameInput.value.trim()) return;
  await mediaStore.saveCurrentAsPreset(presetNameInput.value);
  presetNameInput.value = '';
  showSavePreset.value = false;
}

function handleApplyPreset(event: Event): void {
  const val = (event.target as HTMLSelectElement).value;
  if (!val) return;
  if (val === '__builtin_hd_images__') {
    mediaStore.resetFilters();
    mediaStore.filter.mediaTypes = ['image'];
    mediaStore.filter.minWidth = 400;
    mediaStore.filter.minHeight = 400;
    return;
  }
  if (val === '__builtin_videos__') {
    mediaStore.resetFilters();
    mediaStore.filter.mediaTypes = ['video'];
    mediaStore.filter.hideRestricted = true;
    return;
  }
  const found = mediaStore.filterPresets.find((p) => p.id === val);
  if (found) {
    mediaStore.applyFilterConfig(found.filter);
  }
}

// Local debounced text refs (150ms)
const filenameIncludeInput = ref(mediaStore.filter.filenameInclude);
const filenameExcludeInput = ref(mediaStore.filter.filenameExclude);
const urlIncludeInput = ref(mediaStore.filter.urlInclude);
const urlExcludeInput = ref(mediaStore.filter.urlExclude);

let debounceTimer: number | undefined;
function syncTextFiltersDebounced(): void {
  if (debounceTimer !== undefined) window.clearTimeout(debounceTimer);
  debounceTimer = window.setTimeout(() => {
    mediaStore.filter.filenameInclude = filenameIncludeInput.value;
    mediaStore.filter.filenameExclude = filenameExcludeInput.value;
    mediaStore.filter.urlInclude = urlIncludeInput.value;
    mediaStore.filter.urlExclude = urlExcludeInput.value;
  }, 150);
}

watch(
  [filenameIncludeInput, filenameExcludeInput, urlIncludeInput, urlExcludeInput],
  syncTextFiltersDebounced
);

// Keep local inputs in sync when resetFilters / preset applied
watch(
  () => mediaStore.filter,
  (f) => {
    if (f.filenameInclude !== filenameIncludeInput.value) filenameIncludeInput.value = f.filenameInclude;
    if (f.filenameExclude !== filenameExcludeInput.value) filenameExcludeInput.value = f.filenameExclude;
    if (f.urlInclude !== urlIncludeInput.value) urlIncludeInput.value = f.urlInclude;
    if (f.urlExclude !== urlExcludeInput.value) urlExcludeInput.value = f.urlExclude;
  },
  { deep: true }
);

const mediaTypeMode = computed<'all' | 'image' | 'video'>(() => {
  const types = mediaStore.filter.mediaTypes;
  if (types.length === 1 && types[0] === 'image') return 'image';
  if (types.length === 1 && types[0] === 'video') return 'video';
  return 'all';
});

function selectMediaType(mode: 'all' | 'image' | 'video'): void {
  const map: Record<'all' | 'image' | 'video', MediaType[]> = {
    all: ['image', 'video'],
    image: ['image'],
    video: ['video'],
  };
  mediaStore.setMediaTypes(map[mode]);
}

const isSmallHidden = computed(
  () => (mediaStore.filter.minWidth ?? 0) >= 100 && (mediaStore.filter.minHeight ?? 0) >= 100
);

function toggleHideSmallIcons(): void {
  if (isSmallHidden.value) {
    mediaStore.filter.minWidth = undefined;
    mediaStore.filter.minHeight = undefined;
  } else {
    mediaStore.filter.minWidth = 100;
    mediaStore.filter.minHeight = 100;
  }
}

function quickSelectDomain(event: Event): void {
  const val = (event.target as HTMLSelectElement).value;
  urlIncludeInput.value = val;
  mediaStore.filter.urlInclude = val;
}
</script>

<template>
  <section class="shrink-0 border-b border-line-subtle bg-surface-1/40">
    <!-- Always-visible primary filter row -->
    <div class="px-3 py-2 space-y-2">
      <div class="flex items-center justify-between gap-2">
        <!-- Media Type Segmented Switch -->
        <div class="flex rounded-md bg-canvas p-0.5 border border-line-subtle">
          <button
            type="button"
            class="px-2 py-0.5 text-[11px] rounded cursor-pointer transition-colors"
            :class="
              mediaTypeMode === 'all'
                ? 'bg-surface-2 text-ink-primary font-medium'
                : 'text-ink-muted hover:text-ink-secondary'
            "
            @click="selectMediaType('all')"
          >
            全部 ({{ mediaStore.items.length }})
          </button>
          <button
            type="button"
            class="px-2 py-0.5 text-[11px] rounded cursor-pointer transition-colors"
            :class="
              mediaTypeMode === 'image'
                ? 'bg-surface-2 text-ink-primary font-medium'
                : 'text-ink-muted hover:text-ink-secondary'
            "
            @click="selectMediaType('image')"
          >
            圖片 ({{ mediaStore.imageCount }})
          </button>
          <button
            type="button"
            class="px-2 py-0.5 text-[11px] rounded cursor-pointer transition-colors"
            :class="
              mediaTypeMode === 'video'
                ? 'bg-surface-2 text-ink-primary font-medium'
                : 'text-ink-muted hover:text-ink-secondary'
            "
            @click="selectMediaType('video')"
          >
            影片 ({{ mediaStore.videoCount }})
          </button>
        </div>

        <div class="flex items-center gap-1">
          <button
            v-if="mediaStore.hasActiveFilter"
            type="button"
            class="btn-ghost px-1.5 py-0.5 text-[11px] text-accent"
            @click="mediaStore.resetFilters()"
          >
            重置
          </button>
          <button
            type="button"
            class="btn-secondary px-2 py-0.5 text-[11px]"
            :class="expanded || mediaStore.hasActiveFilter ? 'border-accent/60 text-ink-primary' : ''"
            @click="expanded = !expanded"
          >
            <span class="i-lucide-sliders-horizontal text-xs" />
            <span>篩選</span>
            <span
              class="text-xs"
              :class="expanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
            />
          </button>
        </div>
      </div>

      <!-- Dynamic Extension Chips -->
      <div v-if="mediaStore.extensionCounts.length > 0" class="flex flex-wrap gap-1">
        <button
          v-for="entry in mediaStore.extensionCounts"
          :key="entry.ext"
          type="button"
          class="px-1.5 py-0.5 rounded text-[10px] font-mono uppercase border transition-colors cursor-pointer"
          :class="
            mediaStore.filter.extensions.includes(entry.ext)
              ? 'bg-accent/18 border-accent text-accent font-semibold'
              : 'bg-canvas border-line-subtle text-ink-secondary hover:border-line-strong'
          "
          @click="mediaStore.toggleExtensionFilter(entry.ext)"
        >
          {{ entry.ext }} <span class="opacity-70">{{ entry.count }}</span>
        </button>
      </div>
    </div>

    <!-- Collapsible Advanced Filter Controls -->
    <div v-if="expanded" class="px-3 pb-3 pt-2 border-t border-line-subtle/70 bg-canvas/50 space-y-2.5">
      <!-- Filename Filter -->
      <div class="space-y-1">
        <div class="flex items-center justify-between">
          <label class="text-[11px] text-ink-secondary font-medium">檔案名稱</label>
          <div class="flex items-center gap-1">
            <button
              type="button"
              class="px-1.5 py-0.5 rounded text-[10px] font-mono border cursor-pointer"
              :class="
                mediaStore.filter.filenameCaseSensitive
                  ? 'bg-accent/18 border-accent text-accent'
                  : 'bg-surface-1 border-line-subtle text-ink-muted'
              "
              title="區分大小寫"
              @click="mediaStore.filter.filenameCaseSensitive = !mediaStore.filter.filenameCaseSensitive"
            >
              Aa
            </button>
            <button
              type="button"
              class="px-1.5 py-0.5 rounded text-[10px] font-mono border cursor-pointer"
              :class="
                mediaStore.filter.filenameUseRegex
                  ? 'bg-accent/18 border-accent text-accent'
                  : 'bg-surface-1 border-line-subtle text-ink-muted'
              "
              title="切換正規表達式模式"
              @click="mediaStore.filter.filenameUseRegex = !mediaStore.filter.filenameUseRegex"
            >
              .*
            </button>
            <button
              type="button"
              class="px-1.5 py-0.5 rounded text-[10px] border cursor-pointer"
              :class="
                showExclude
                  ? 'bg-surface-2 border-line-strong text-ink-primary'
                  : 'bg-surface-1 border-line-subtle text-ink-muted'
              "
              @click="showExclude = !showExclude"
            >
              排除條件
            </button>
          </div>
        </div>
        <input
          v-model="filenameIncludeInput"
          type="text"
          class="input-field font-mono"
          :placeholder="mediaStore.filter.filenameUseRegex ? '包含 Regex，例如 ^IMG_\\d+' : '包含檔名關鍵字...'"
        />
        <p v-if="mediaStore.filterErrors.filenameInclude" class="text-[10px] text-danger m-0">
          Regex 錯誤：{{ mediaStore.filterErrors.filenameInclude }}
        </p>

        <template v-if="showExclude">
          <input
            v-model="filenameExcludeInput"
            type="text"
            class="input-field font-mono"
            placeholder="排除檔名關鍵字或 Regex..."
          />
          <p v-if="mediaStore.filterErrors.filenameExclude" class="text-[10px] text-danger m-0">
            Regex 錯誤：{{ mediaStore.filterErrors.filenameExclude }}
          </p>
        </template>
      </div>

      <!-- URL & Domain Filter -->
      <div class="space-y-1">
        <div class="flex items-center justify-between gap-2">
          <label class="text-[11px] text-ink-secondary font-medium">來源網址 / 網域</label>
          <div class="flex items-center gap-1">
            <select
              v-if="mediaStore.domainCounts.length > 0"
              class="bg-surface-1 border border-line-subtle rounded px-1.5 py-0.5 text-[10px] font-mono text-ink-secondary max-w-36"
              :value="mediaStore.domainCounts.some((d) => d.domain === urlIncludeInput) ? urlIncludeInput : ''"
              aria-label="網域快速篩選"
              @change="quickSelectDomain"
            >
              <option value="">所有網域</option>
              <option v-for="d in mediaStore.domainCounts" :key="d.domain" :value="d.domain">
                {{ d.domain }} ({{ d.count }})
              </option>
            </select>
            <button
              type="button"
              class="px-1.5 py-0.5 rounded text-[10px] font-mono border cursor-pointer"
              :class="
                mediaStore.filter.urlUseRegex
                  ? 'bg-accent/18 border-accent text-accent'
                  : 'bg-surface-1 border-line-subtle text-ink-muted'
              "
              title="URL 切換正規表達式"
              @click="mediaStore.filter.urlUseRegex = !mediaStore.filter.urlUseRegex"
            >
              .*
            </button>
          </div>
        </div>
        <input
          v-model="urlIncludeInput"
          type="text"
          class="input-field font-mono"
          :placeholder="mediaStore.filter.urlUseRegex ? '包含 URL Regex...' : '包含網址或網域關鍵字...'"
        />
        <p v-if="mediaStore.filterErrors.urlInclude" class="text-[10px] text-danger m-0">
          Regex 錯誤：{{ mediaStore.filterErrors.urlInclude }}
        </p>

        <template v-if="showExclude">
          <input
            v-model="urlExcludeInput"
            type="text"
            class="input-field font-mono"
            placeholder="排除網址關鍵字或 Regex..."
          />
          <p v-if="mediaStore.filterErrors.urlExclude" class="text-[10px] text-danger m-0">
            Regex 錯誤：{{ mediaStore.filterErrors.urlExclude }}
          </p>
        </template>
      </div>

      <!-- Source Tabs Filter (shown when multiple tabs were scanned) -->
      <div v-if="mediaStore.scannedTabIds.length > 1" class="space-y-1">
        <span class="text-[11px] text-ink-secondary font-medium">來源分頁</span>
        <div class="flex flex-wrap gap-1">
          <button
            v-for="tid in mediaStore.scannedTabIds"
            :key="tid"
            type="button"
            class="px-2 py-0.5 rounded text-[10px] border max-w-44 truncate cursor-pointer"
            :class="
              mediaStore.filter.tabIds.includes(tid)
                ? 'bg-info/18 border-info text-info'
                : 'bg-surface-1 border-line-subtle text-ink-secondary'
            "
            :title="mediaStore.scannedTabLookup.get(tid)?.title"
            @click="mediaStore.toggleTabFilter(tid)"
          >
            {{ mediaStore.scannedTabLookup.get(tid)?.title || `Tab #${tid}` }}
          </button>
        </div>
      </div>

      <!-- Dimension & Restricted Quick Controls -->
      <div class="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-line-subtle/60">
        <div class="flex items-center gap-2">
          <button
            type="button"
            class="px-2 py-0.5 rounded text-[10px] border cursor-pointer"
            :class="
              isSmallHidden
                ? 'bg-accent/18 border-accent text-accent'
                : 'bg-surface-1 border-line-subtle text-ink-secondary'
            "
            @click="toggleHideSmallIcons"
          >
            隱藏小圖 &lt; 100px
          </button>

          <label class="flex items-center gap-1 text-[10px] text-ink-secondary cursor-pointer">
            <input
              v-model="mediaStore.filter.hideRestricted"
              type="checkbox"
              class="accent-accent"
            />
            <span>隱藏受限串流</span>
          </label>
        </div>

        <div class="flex items-center gap-1 text-[10px] font-mono text-ink-muted">
          <span>W≥</span>
          <input
            v-model.number="mediaStore.filter.minWidth"
            type="number"
            min="0"
            placeholder="0"
            class="w-13 rounded bg-surface-1 border border-line-subtle px-1.5 py-0.5 text-[10px] text-ink-primary"
          />
          <span>H≥</span>
          <input
            v-model.number="mediaStore.filter.minHeight"
            type="number"
            min="0"
            placeholder="0"
            class="w-13 rounded bg-surface-1 border border-line-subtle px-1.5 py-0.5 text-[10px] text-ink-primary"
          />
        </div>
      </div>

      <!-- Filter Presets Row -->
      <div class="pt-2 border-t border-line-subtle/60 space-y-1.5">
        <div class="flex items-center gap-1.5">
          <select
            class="input-field py-1 text-[11px] flex-1"
            value=""
            aria-label="套用篩選預設集"
            @change="handleApplyPreset"
          >
            <option value="">套用篩選預設集…</option>
            <option value="__builtin_hd_images__">★ 內建：高解析度圖片 (≥400px)</option>
            <option value="__builtin_videos__">★ 內建：可下載影片</option>
            <option v-for="preset in mediaStore.filterPresets" :key="preset.id" :value="preset.id">
              {{ preset.name }}
            </option>
          </select>
          <button
            type="button"
            class="btn-secondary px-2 py-1 text-[10px] shrink-0"
            @click="showSavePreset = !showSavePreset"
          >
            <span class="i-lucide-bookmark-plus text-xs" />
            <span>儲存預設</span>
          </button>
        </div>

        <div v-if="showSavePreset" class="flex items-center gap-1.5">
          <input
            v-model="presetNameInput"
            type="text"
            class="input-field py-1 flex-1"
            placeholder="輸入預設集名稱，例如：高畫質 JPG"
            @keydown.enter="handleSavePreset"
          />
          <button type="button" class="btn-primary py-1 px-2.5 text-[10px]" @click="handleSavePreset">
            儲存
          </button>
        </div>
      </div>
    </div>
  </section>
</template>
