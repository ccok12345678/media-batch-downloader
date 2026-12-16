<script setup lang="ts">
import { ref } from 'vue';
import { useMediaStore } from '../stores/mediaStore';

const emit = defineEmits<{
  (e: 'batch-started'): void;
}>();

const mediaStore = useMediaStore();
const showConfigDrawer = ref(false);
const previewDialogRef = ref<HTMLDialogElement | null>(null);

const PATH_TOKENS = ['{date}', '{domain}', '{tabTitle}', '{type}'];
const NAME_TOKENS = ['{name}', '{index:03d}', '{tabTitle}', '{domain}', '{date}', '{width}x{height}'];

function appendPathToken(token: string): void {
  const cur = mediaStore.locationConfig.subdir.trim();
  if (!cur) {
    mediaStore.locationConfig.subdir = token;
  } else if (cur.endsWith('/')) {
    mediaStore.locationConfig.subdir = `${cur}${token}`;
  } else {
    mediaStore.locationConfig.subdir = `${cur}/${token}`;
  }
}

function appendNameToken(token: string): void {
  mediaStore.renameConfig.enabled = true;
  const cur = mediaStore.renameConfig.template;
  mediaStore.renameConfig.template = cur ? `${cur}_${token}` : token;
}

function selectRecentSubdir(event: Event): void {
  const val = (event.target as HTMLSelectElement).value;
  if (val !== '__placeholder__') {
    mediaStore.locationConfig.subdir = val;
  }
}

function openPreviewModal(): void {
  previewDialogRef.value?.showModal();
}

function closePreviewModal(): void {
  previewDialogRef.value?.close();
}

async function handleStartBatch(): Promise<void> {
  const started = await mediaStore.startBatchDownload();
  if (started) {
    showConfigDrawer.value = false;
    emit('batch-started');
  }
}
</script>

<template>
  <footer class="shrink-0 border-t border-line-strong bg-surface-1">
    <!-- Collapsible Batch Path & Rename Config Drawer -->
    <div
      v-if="showConfigDrawer"
      class="px-3 py-3 border-b border-line-subtle bg-canvas/90 space-y-3 max-h-[36vh] overflow-y-auto"
    >
      <!-- Download Target Mode Switcher (Standard Chrome Downloads vs Local FS Access) -->
      <div v-if="mediaStore.localFsSupported" class="space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-xs font-medium text-ink-primary">下載寫入模式</span>
          <div class="seg-track">
            <button
              type="button"
              class="seg-btn px-2 py-0.5 text-[11px]"
              :class="mediaStore.downloadMode === 'chrome' ? 'seg-btn-active' : 'seg-btn-inactive'"
              :aria-pressed="mediaStore.downloadMode === 'chrome'"
              @click="mediaStore.downloadMode = 'chrome'"
            >
              Chrome 下載目錄
            </button>
            <button
              type="button"
              class="seg-btn px-2 py-0.5 text-[11px]"
              :class="
                mediaStore.downloadMode === 'local_fs'
                  ? 'bg-accent/20 text-ink-primary border-accent font-semibold'
                  : 'seg-btn-inactive'
              "
              :aria-pressed="mediaStore.downloadMode === 'local_fs'"
              @click="mediaStore.downloadMode = 'local_fs'"
            >
              任意本機資料夾
            </button>
          </div>
        </div>

        <div
          v-if="mediaStore.downloadMode === 'local_fs'"
          class="rounded-md bg-surface-1 border border-accent/45 px-2.5 py-2 flex items-center justify-between gap-2"
        >
          <div class="min-w-0 flex-1">
            <p class="text-xs font-mono text-ink-primary truncate">
              {{ mediaStore.localDirName ? `📁 ${mediaStore.localDirName}` : '尚未選擇本機資料夾' }}
            </p>
            <p class="text-[11px] text-ink-muted mt-0.5">
              進階模式：直接串流寫入指定本機目錄（不會顯示於 Chrome 下載管理員）
            </p>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <button
              type="button"
              class="btn-secondary px-2 py-1 text-[11px]"
              @click="mediaStore.chooseLocalDirectory()"
            >
              選擇目錄
            </button>
            <button
              v-if="mediaStore.localDirName"
              type="button"
              class="btn-ghost p-1"
              title="清除本機目錄"
              aria-label="清除本機目錄"
              @click="mediaStore.clearLocalDirectory()"
            >
              <span class="i-lucide-x text-xs" />
            </button>
          </div>
        </div>
      </div>

      <!-- One-time Download Subdir Override -->
      <div class="space-y-1.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <label for="batch-subdir-input" class="text-xs font-medium text-ink-primary flex items-center gap-1.5">
            <span class="i-lucide-folder text-xs text-accent" />
            <span>本次下載子資料夾</span>
            <span
              v-if="mediaStore.isSubdirOverridden"
              class="text-[10px] px-1.5 py-0.2 rounded bg-accent/18 border border-accent/40 text-accent font-mono"
            >
              單次覆寫
            </span>
          </label>
          <button
            v-if="mediaStore.isSubdirOverridden"
            type="button"
            class="btn-ghost px-1.5 py-0.5 text-[11px]"
            @click="mediaStore.resetLocationToGlobalDefault()"
          >
            還原全域預設
          </button>
        </div>

        <div class="flex items-center gap-1.5">
          <input
            id="batch-subdir-input"
            v-model="mediaStore.locationConfig.subdir"
            type="text"
            class="input-field font-mono flex-1"
            placeholder="留空存入預設下載目錄，或輸入如 Media/{date}"
          />
          <select
            v-if="mediaStore.recentSubdirs.length > 0"
            class="bg-surface-1 border border-line-strong rounded-md px-2 py-1.5 text-[11px] font-mono text-ink-primary max-w-30"
            value="__placeholder__"
            aria-label="最近使用路徑"
            @change="selectRecentSubdir"
          >
            <option value="__placeholder__" disabled>最近路徑</option>
            <option value="">(預設根目錄)</option>
            <option v-for="dir in mediaStore.recentSubdirs" :key="dir" :value="dir">
              {{ dir }}
            </option>
          </select>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-1.5">
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="tk in PATH_TOKENS"
              :key="tk"
              type="button"
              class="chip-btn chip-inactive py-0.5 px-2 font-mono"
              @click="appendPathToken(tk)"
            >
              +{{ tk }}
            </button>
          </div>

          <select
            v-model="mediaStore.locationConfig.conflictAction"
            class="bg-surface-1 border border-line-strong rounded-md px-2 py-1 text-[11px] text-ink-primary"
            aria-label="檔案衝突策略"
          >
            <option value="uniquify">撞名：自動編號</option>
            <option value="overwrite">撞名：覆蓋</option>
            <option value="prompt">撞名：詢問</option>
          </select>
        </div>
      </div>

      <!-- Batch Rename Section -->
      <div class="pt-2.5 border-t border-line-subtle space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <label class="flex items-center gap-1.5 text-xs font-medium text-ink-primary cursor-pointer">
            <input
              v-model="mediaStore.renameConfig.enabled"
              type="checkbox"
              class="w-3.5 h-3.5 accent-accent cursor-pointer"
            />
            <span>啟用批次命名規則</span>
          </label>

          <button
            type="button"
            class="btn-secondary px-2 py-1 text-[11px]"
            :disabled="mediaStore.batchTargetItems.length === 0"
            @click="openPreviewModal"
          >
            <span class="i-lucide-eye text-xs" />
            <span>預覽檔名 ({{ mediaStore.batchTargetItems.length }})</span>
          </button>
        </div>

        <div v-if="mediaStore.renameConfig.enabled" class="space-y-2">
          <input
            v-model="mediaStore.renameConfig.template"
            type="text"
            class="input-field font-mono"
            placeholder="命名模板，例如 {tabTitle}_{index:03d}"
            aria-label="命名模板"
          />

          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="tk in NAME_TOKENS"
              :key="tk"
              type="button"
              class="chip-btn chip-inactive py-0.5 px-2 font-mono"
              @click="appendNameToken(tk)"
            >
              +{{ tk }}
            </button>
          </div>

          <!-- Numbering & Case Row -->
          <div class="grid grid-cols-3 gap-2">
            <label class="space-y-1">
              <span class="text-[11px] text-ink-secondary block">起始編號</span>
              <input
                v-model.number="mediaStore.renameConfig.startIndex"
                type="number"
                class="input-field py-1 font-mono"
              />
            </label>
            <label class="space-y-1">
              <span class="text-[11px] text-ink-secondary block">補零位數</span>
              <input
                v-model.number="mediaStore.renameConfig.padLength"
                type="number"
                min="1"
                max="8"
                class="input-field py-1 font-mono"
              />
            </label>
            <label class="space-y-1">
              <span class="text-[11px] text-ink-secondary block">大小寫</span>
              <select
                v-model="mediaStore.renameConfig.caseTransform"
                class="input-field py-1"
              >
                <option value="none">不變</option>
                <option value="lower">全小寫</option>
                <option value="upper">全大寫</option>
              </select>
            </label>
          </div>

          <!-- Prefix / Suffix -->
          <div class="grid grid-cols-2 gap-2">
            <input
              v-model="mediaStore.renameConfig.prefix"
              type="text"
              class="input-field py-1"
              placeholder="前綴（選填）"
              aria-label="檔名前綴"
            />
            <input
              v-model="mediaStore.renameConfig.suffix"
              type="text"
              class="input-field py-1"
              placeholder="後綴（選填）"
              aria-label="檔名後綴"
            />
          </div>

          <!-- Find & Replace -->
          <div class="flex items-center gap-1.5">
            <input
              v-model="mediaStore.renameConfig.findText"
              type="text"
              class="input-field py-1 flex-1"
              :class="mediaStore.renameConfig.useRegex ? 'font-mono' : 'font-sans'"
              placeholder="尋找文字..."
              aria-label="尋找文字"
            />
            <input
              v-model="mediaStore.renameConfig.replaceText"
              type="text"
              class="input-field py-1 flex-1"
              :class="mediaStore.renameConfig.useRegex ? 'font-mono' : 'font-sans'"
              placeholder="取代為..."
              aria-label="取代為"
            />
            <button
              type="button"
              class="chip-btn py-1 px-2 font-mono shrink-0"
              :class="mediaStore.renameConfig.useRegex ? 'chip-active' : 'chip-inactive'"
              :aria-pressed="mediaStore.renameConfig.useRegex"
              title="尋找取代使用正規表達式"
              @click="mediaStore.renameConfig.useRegex = !mediaStore.renameConfig.useRegex"
            >
              .*
            </button>
          </div>

          <p v-if="mediaStore.renamePlan.regexError" class="text-[11px] text-danger">
            取代 Regex 錯誤：{{ mediaStore.renamePlan.regexError }}
          </p>
        </div>
      </div>
    </div>

    <!-- Local FS Streaming Progress Strip -->
    <div
      v-if="mediaStore.localFsProgress.active"
      class="px-3 py-1.5 border-b border-line-subtle bg-accent/12 text-[11px] font-mono flex items-center justify-between gap-2"
    >
      <span class="text-accent truncate">
        寫入本機：{{ mediaStore.localFsProgress.currentFile }}
      </span>
      <span class="shrink-0 text-ink-primary font-semibold">
        {{ mediaStore.localFsProgress.completed }}/{{ mediaStore.localFsProgress.total }}
      </span>
    </div>

    <!-- Primary Fixed Bottom Bar -->
    <div class="batch-actions px-3 py-3 flex flex-wrap items-center justify-between gap-1">
      <div class="flex items-center gap-1 min-w-0">
        <button
          type="button"
          class="btn-secondary px-2.5 py-1.5 text-xs"
          :class="
            showConfigDrawer || mediaStore.isSubdirOverridden || mediaStore.renameConfig.enabled
              ? '!border-accent text-ink-primary'
              : ''
          "
          :aria-expanded="showConfigDrawer"
          @click="showConfigDrawer = !showConfigDrawer"
        >
          <span class="i-lucide-folder-pen text-xs text-accent" />
          <span>路徑與命名</span>
          <span
            class="text-xs"
            :class="showConfigDrawer ? 'i-lucide-chevron-down' : 'i-lucide-chevron-up'"
          />
        </button>

        <button
          v-if="!showConfigDrawer && mediaStore.selectedItems.length > 0"
          type="button"
          class="btn-ghost p-1.5"
          title="預覽批次輸出檔名"
          aria-label="預覽批次輸出檔名"
          @click="openPreviewModal"
        >
          <span class="i-lucide-eye text-sm" />
        </button>
      </div>

      <button
        type="button"
        class="btn-primary flex-1 min-h-9 text-[13px] shrink-0"
        :disabled="mediaStore.selectedItems.length === 0 || mediaStore.isStartingBatch || mediaStore.groupingSelection"
        @click="handleStartBatch"
      >
        <span
          class="text-xs"
          :class="
            mediaStore.isStartingBatch ? 'i-lucide-loader-2 animate-spin' : 'i-lucide-download'
          "
        />
        <span v-if="mediaStore.groupingSelection">整合畫質中…</span>
        <span v-else>開始下載 ({{ mediaStore.selectedItems.length }})</span>
      </button>
    </div>

    <!-- Native Accessible Rename Preview & Per-Item Override Dialog -->
    <dialog
      ref="previewDialogRef"
      aria-labelledby="preview-title"
      class="w-[94vw] max-w-lg max-h-[82vh] rounded-xl bg-surface-1 text-ink-primary border border-line-strong p-0 shadow-2xl"
    >
      <div class="flex flex-col max-h-[82vh]">
        <header class="px-4 py-3 border-b border-line-subtle flex items-center justify-between gap-2">
          <div>
            <h2 id="preview-title" class="text-sm font-semibold text-ink-primary">批次輸出路徑與檔名預覽</h2>
            <p class="text-[11px] text-ink-muted mt-0.5">
              共 {{ mediaStore.renamePlan.entries.length }} 筆，可直接點擊下方欄位手動微調單筆檔名
            </p>
          </div>
          <div class="flex items-center gap-1.5">
            <button
              v-if="Object.keys(mediaStore.manualOverrides).length > 0"
              type="button"
              class="btn-ghost text-[11px] text-warn"
              @click="mediaStore.clearManualOverrides()"
            >
              清除微調
            </button>
            <button
              type="button"
              class="btn-ghost p-1.5"
              aria-label="關閉預覽"
              @click="closePreviewModal"
            >
              <span class="i-lucide-x text-sm" />
            </button>
          </div>
        </header>

        <div class="flex-1 overflow-y-auto p-3 space-y-2">
          <div
            v-for="entry in mediaStore.renamePlan.entries"
            :key="entry.mediaId"
            class="rounded-md border border-line-subtle bg-canvas p-2.5 space-y-1.5"
          >
            <div class="flex items-center justify-between gap-2 text-[11px]">
              <span class="font-mono text-ink-muted truncate" :title="entry.originalDisplay">
                原：{{ entry.originalDisplay }}
              </span>
              <div class="flex items-center gap-1.5 shrink-0">
                <span
                  v-if="entry.collisionResolved"
                  class="px-1.5 py-0.5 rounded bg-warn/18 text-warn border border-warn/35 font-mono text-[10px]"
                >
                  自動防撞名
                </span>
                <span
                  v-if="!entry.ext"
                  class="px-1.5 py-0.5 rounded bg-info/18 text-info border border-info/35 font-mono text-[10px]"
                >
                  下載時補副檔名
                </span>
                <button
                  v-if="entry.isManualOverride"
                  type="button"
                  class="text-accent hover:underline text-[11px] font-medium cursor-pointer"
                  @click="mediaStore.setManualOverride(entry.mediaId, '')"
                >
                  還原
                </button>
              </div>
            </div>

            <div class="flex items-center gap-1.5">
              <span
                v-if="entry.targetSubdir"
                class="text-[11px] font-mono text-ink-secondary shrink-0 max-w-36 truncate"
                :title="entry.targetSubdir"
              >
                {{ entry.targetSubdir }}/
              </span>
              <input
                type="text"
                class="input-field py-1 font-mono text-xs"
                :value="mediaStore.manualOverrides[entry.mediaId] ?? entry.targetFilename"
                @input="
                  mediaStore.setManualOverride(
                    entry.mediaId,
                    ($event.target as HTMLInputElement).value
                  )
                "
              />
            </div>
          </div>
        </div>

        <footer class="px-4 py-2.5 border-t border-line-subtle flex items-center justify-end gap-2">
          <button type="button" class="btn-secondary" @click="closePreviewModal">關閉</button>
        </footer>
      </div>
    </dialog>
  </footer>
</template>
