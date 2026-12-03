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

function formatTabChipLabel(title: string | undefined, tid: number): string {
  const raw = (title || `Tab #${tid}`).trim();
  const maxLen = 26;
  if (raw.length <= maxLen) return raw;
  // Remove common trailing site suffix (" - Site", " | Site", " – Site") so unique filename/item stays visible
  const stripped = raw.replace(/\s+[-–—|]\s+[^-–—|]{1,32}$/, '').trim() || raw;
  if (stripped.length <= maxLen) return stripped;
  const headLen = 9;
  const tailLen = maxLen - headLen - 1;
  return `${stripped.slice(0, headLen)}…${stripped.slice(-tailLen)}`;
}
</script>

<template>
  <section class="shrink-0 border-b border-line-subtle bg-surface-1/50">
    <!-- Always-visible primary filter row -->
    <div class="px-3 py-2 space-y-2">
      <div class="flex items-center justify-between gap-2">
        <!-- Media Type Segmented Switch -->
        <div class="seg-track">
          <button
            type="button"
            class="seg-btn px-2 py-1 text-xs"
            :class="mediaTypeMode === 'all' ? 'seg-btn-active' : 'seg-btn-inactive'"
            :aria-pressed="mediaTypeMode === 'all'"
            @click="selectMediaType('all')"
          >
            全部 ({{ mediaStore.items.length }})
          </button>
          <button
            type="button"
            class="seg-btn px-2 py-1 text-xs"
            :class="mediaTypeMode === 'image' ? 'seg-btn-active' : 'seg-btn-inactive'"
            :aria-pressed="mediaTypeMode === 'image'"
            @click="selectMediaType('image')"
          >
            圖片 ({{ mediaStore.imageCount }})
          </button>
          <button
            type="button"
            class="seg-btn px-2 py-1 text-xs"
            :class="mediaTypeMode === 'video' ? 'seg-btn-active' : 'seg-btn-inactive'"
            :aria-pressed="mediaTypeMode === 'video'"
            @click="selectMediaType('video')"
          >
            影片 ({{ mediaStore.videoCount }})
          </button>
        </div>

        <div class="flex items-center gap-1.5">
          <button
            v-if="mediaStore.hasActiveFilter"
            type="button"
            class="btn-ghost px-2 py-1 text-xs text-accent hover:text-accent-hover"
            @click="mediaStore.resetFilters()"
          >
            重置
          </button>
          <button
            type="button"
            class="btn-secondary px-2.5 py-1 text-xs"
            :class="expanded || mediaStore.hasActiveFilter ? '!border-accent text-ink-primary' : ''"
            :aria-expanded="expanded"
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
      <div v-if="mediaStore.extensionCounts.length > 0" class="flex flex-wrap gap-1.5">
        <button
          v-for="entry in mediaStore.extensionCounts"
          :key="entry.ext"
          type="button"
          class="chip-btn py-0.5 px-2 font-mono uppercase"
          :class="
            mediaStore.filter.extensions.includes(entry.ext) ? 'chip-active' : 'chip-inactive'
          "
          :aria-pressed="mediaStore.filter.extensions.includes(entry.ext)"
          @click="mediaStore.toggleExtensionFilter(entry.ext)"
        >
          <span>{{ entry.ext }}</span>
          <span class="text-ink-muted tabular-nums">{{ entry.count }}</span>
        </button>
      </div>
    </div>

    <!-- Collapsible Advanced Filter Controls -->
    <div v-if="expanded" class="px-3 pb-3 pt-2.5 border-t border-line-subtle bg-canvas/75 space-y-3">
      <!-- Filename Filter -->
      <div class="space-y-1.5">
        <div class="flex items-center justify-between gap-2">
          <label for="filter-filename-include" class="text-xs text-ink-primary font-medium">
            檔案名稱
          </label>
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              class="chip-btn py-0.5 px-2 font-mono"
              :class="mediaStore.filter.filenameCaseSensitive ? 'chip-active' : 'chip-inactive'"
              :aria-pressed="mediaStore.filter.filenameCaseSensitive"
              title="區分大小寫"
              @click="mediaStore.filter.filenameCaseSensitive = !mediaStore.filter.filenameCaseSensitive"
            >
              Aa
            </button>
            <button
              type="button"
              class="chip-btn py-0.5 px-2 font-mono"
              :class="mediaStore.filter.filenameUseRegex ? 'chip-active' : 'chip-inactive'"
              :aria-pressed="mediaStore.filter.filenameUseRegex"
              title="切換正規表達式模式"
              @click="mediaStore.filter.filenameUseRegex = !mediaStore.filter.filenameUseRegex"
            >
              .*
            </button>
            <button
              type="button"
              class="chip-btn py-0.5 px-2"
              :class="showExclude ? 'chip-active' : 'chip-inactive'"
              :aria-pressed="showExclude"
              @click="showExclude = !showExclude"
            >
              排除條件
            </button>
          </div>
        </div>
        <input
          id="filter-filename-include"
          v-model="filenameIncludeInput"
          type="text"
          class="input-field"
          :class="mediaStore.filter.filenameUseRegex ? 'font-mono' : 'font-sans'"
          :placeholder="mediaStore.filter.filenameUseRegex ? '包含 Regex，例如 ^IMG_\\d+' : '包含檔名關鍵字...'"
        />
        <p v-if="mediaStore.filterErrors.filenameInclude" class="text-[11px] text-danger">
          Regex 錯誤：{{ mediaStore.filterErrors.filenameInclude }}
        </p>

        <template v-if="showExclude">
          <input
            v-model="filenameExcludeInput"
            type="text"
            class="input-field"
            :class="mediaStore.filter.filenameUseRegex ? 'font-mono' : 'font-sans'"
            placeholder="排除檔名關鍵字或 Regex..."
            aria-label="排除檔名關鍵字"
          />
          <p v-if="mediaStore.filterErrors.filenameExclude" class="text-[11px] text-danger">
            Regex 錯誤：{{ mediaStore.filterErrors.filenameExclude }}
          </p>
        </template>
      </div>

      <!-- URL & Domain Filter -->
      <div class="space-y-1.5">
        <div class="flex items-center justify-between gap-2">
          <label for="filter-url-include" class="text-xs text-ink-primary font-medium">
            來源網址 / 網域
          </label>
          <div class="flex items-center gap-1.5">
            <select
              v-if="mediaStore.domainCounts.length > 0"
              class="bg-surface-1 border border-line-strong rounded-md px-2 py-1 text-[11px] text-ink-primary max-w-40 hover:border-ink-muted focus:border-accent focus:outline-none transition-colors"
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
              class="chip-btn py-0.5 px-2 font-mono"
              :class="mediaStore.filter.urlUseRegex ? 'chip-active' : 'chip-inactive'"
              :aria-pressed="mediaStore.filter.urlUseRegex"
              title="URL 切換正規表達式"
              @click="mediaStore.filter.urlUseRegex = !mediaStore.filter.urlUseRegex"
            >
              .*
            </button>
          </div>
        </div>
        <input
          id="filter-url-include"
          v-model="urlIncludeInput"
          type="text"
          class="input-field"
          :class="mediaStore.filter.urlUseRegex ? 'font-mono' : 'font-sans'"
          :placeholder="mediaStore.filter.urlUseRegex ? '包含 URL Regex...' : '包含網址或網域關鍵字...'"
        />
        <p v-if="mediaStore.filterErrors.urlInclude" class="text-[11px] text-danger">
          Regex 錯誤：{{ mediaStore.filterErrors.urlInclude }}
        </p>

        <template v-if="showExclude">
          <input
            v-model="urlExcludeInput"
            type="text"
            class="input-field"
            :class="mediaStore.filter.urlUseRegex ? 'font-mono' : 'font-sans'"
            placeholder="排除網址關鍵字或 Regex..."
            aria-label="排除網址關鍵字"
          />
          <p v-if="mediaStore.filterErrors.urlExclude" class="text-[11px] text-danger">
            Regex 錯誤：{{ mediaStore.filterErrors.urlExclude }}
          </p>
        </template>
      </div>

      <!-- Source Tabs Filter (shown when multiple tabs were scanned) -->
      <div v-if="mediaStore.scannedTabIds.length > 1" class="space-y-1.5">
        <span class="text-xs text-ink-primary font-medium block">來源分頁</span>
        <div class="grid grid-cols-2 gap-1.5">
          <button
            v-for="tid in mediaStore.scannedTabIds"
            :key="tid"
            type="button"
            class="chip-btn justify-start w-full min-w-0 px-2 py-1 text-[11px]"
            :class="
              mediaStore.filter.tabIds.includes(tid)
                ? 'bg-info/18 border-info text-ink-primary font-semibold'
                : 'chip-inactive'
            "
            :aria-pressed="mediaStore.filter.tabIds.includes(tid)"
            :title="mediaStore.scannedTabLookup.get(tid)?.title"
            @click="mediaStore.toggleTabFilter(tid)"
          >
            <span class="truncate">
              {{ formatTabChipLabel(mediaStore.scannedTabLookup.get(tid)?.title, tid) }}
            </span>
          </button>
        </div>
      </div>

      <!-- Dimension & Restricted Quick Controls -->
      <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-line-subtle">
        <div class="flex items-center gap-2.5">
          <button
            type="button"
            class="chip-btn py-1 px-2.5"
            :class="isSmallHidden ? 'chip-active' : 'chip-inactive'"
            :aria-pressed="isSmallHidden"
            @click="toggleHideSmallIcons"
          >
            隱藏小圖 &lt; 100px
          </button>

          <label class="flex items-center gap-1.5 text-xs text-ink-secondary hover:text-ink-primary cursor-pointer">
            <input
              v-model="mediaStore.filter.hideRestricted"
              type="checkbox"
              class="w-3.5 h-3.5 accent-accent cursor-pointer"
            />
            <span>隱藏受限串流</span>
          </label>
        </div>

        <div class="flex items-center gap-1.5 text-[11px] font-mono text-ink-secondary">
          <label for="filter-min-width" class="text-ink-secondary">W≥</label>
          <input
            id="filter-min-width"
            v-model.number="mediaStore.filter.minWidth"
            type="number"
            min="0"
            placeholder="0"
            class="w-15 rounded-md bg-surface-1 border border-line-strong px-2 py-1 text-xs font-mono text-ink-primary placeholder:text-ink-muted focus:border-accent focus:outline-none"
          />
          <label for="filter-min-height" class="text-ink-secondary">H≥</label>
          <input
            id="filter-min-height"
            v-model.number="mediaStore.filter.minHeight"
            type="number"
            min="0"
            placeholder="0"
            class="w-15 rounded-md bg-surface-1 border border-line-strong px-2 py-1 text-xs font-mono text-ink-primary placeholder:text-ink-muted focus:border-accent focus:outline-none"
          />
        </div>
      </div>

      <!-- Filter Presets Row -->
      <div class="pt-2 border-t border-line-subtle space-y-2">
        <div class="flex items-center gap-2">
          <select
            class="input-field py-1.5 text-xs flex-1"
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
            class="btn-secondary px-2.5 py-1.5 text-xs shrink-0"
            :aria-expanded="showSavePreset"
            @click="showSavePreset = !showSavePreset"
          >
            <span class="i-lucide-bookmark-plus text-xs" />
            <span>儲存預設</span>
          </button>
        </div>

        <div v-if="showSavePreset" class="flex items-center gap-2">
          <input
            v-model="presetNameInput"
            type="text"
            class="input-field py-1.5 flex-1"
            placeholder="輸入預設集名稱，例如：高畫質 JPG"
            aria-label="預設集名稱"
            @keydown.enter="handleSavePreset"
          />
          <button type="button" class="btn-primary py-1.5 px-3 text-xs" @click="handleSavePreset">
            儲存
          </button>
        </div>
      </div>
    </div>
  </section>
</template>
