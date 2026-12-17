<script setup lang="ts">
import { onMounted, ref } from 'vue';
import {
  DEFAULT_USER_SETTINGS,
  getFilterPresets,
  getRecentSubdirs,
  getUserSettings,
  saveFilterPresets,
  saveUserSettings,
  STORAGE_KEYS,
} from '@/shared/storage';
import { parseSettingsBundle, serializeSettingsBundle } from '@/shared/settings-io';
import {
  appendSubdirTokenValue,
  appendTemplateTokenValue,
  NAME_TOKENS,
  PATH_TOKENS,
} from '@/shared/rename-engine';
import type { FilterPreset, UserSettings } from '@/shared/types';

const settings = ref<UserSettings>(structuredClone(DEFAULT_USER_SETTINGS));
const recentSubdirs = ref<string[]>([]);
const filterPresets = ref<FilterPreset[]>([]);
const importFileInputRef = ref<HTMLInputElement | null>(null);
const notice = ref<{ type: 'ok' | 'error'; message: string } | null>(null);

function showNotice(type: 'ok' | 'error', message: string): void {
  notice.value = { type, message };
  window.setTimeout(() => {
    if (notice.value?.message === message) notice.value = null;
  }, 3000);
}

onMounted(async () => {
  const [loadedSettings, loadedRecents, loadedPresets] = await Promise.all([
    getUserSettings(),
    getRecentSubdirs(),
    getFilterPresets(),
  ]);
  settings.value = loadedSettings;
  recentSubdirs.value = loadedRecents;
  filterPresets.value = loadedPresets;
});

function appendSubdirToken(token: string): void {
  settings.value.defaultLocation.subdir = appendSubdirTokenValue(
    settings.value.defaultLocation.subdir,
    token
  );
}

function appendTemplateToken(token: string): void {
  settings.value.defaultRename.enabled = true;
  settings.value.defaultRename.template = appendTemplateTokenValue(
    settings.value.defaultRename.template,
    token
  );
}

async function handleSave(): Promise<void> {
  try {
    settings.value.concurrency = Math.max(
      1,
      Math.min(10, Math.round(settings.value.concurrency || 3))
    );
    await saveUserSettings(settings.value);
    showNotice('ok', '設定已儲存並同步至瀏覽器。');
  } catch (err) {
    showNotice('error', `儲存失敗：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function handleReset(): Promise<void> {
  settings.value = structuredClone(DEFAULT_USER_SETTINGS);
  await saveUserSettings(settings.value);
  showNotice('ok', '已重設為預設值。');
}

async function handleClearRecents(): Promise<void> {
  await chrome.storage.local.remove(STORAGE_KEYS.RECENT_SUBDIRS);
  recentSubdirs.value = [];
  showNotice('ok', '已清除最近使用路徑紀錄。');
}

async function handleDeletePreset(presetId: string): Promise<void> {
  const next = filterPresets.value.filter((p) => p.id !== presetId);
  filterPresets.value = next;
  await saveFilterPresets(next);
  showNotice('ok', '已刪除篩選預設集。');
}

function handleExportJson(): void {
  const json = serializeSettingsBundle({
    settings: settings.value,
    filterPresets: filterPresets.value,
    recentSubdirs: recentSubdirs.value,
  });
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `media-batch-downloader-settings-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showNotice('ok', '已匯出 JSON 設定檔。');
}

function triggerImport(): void {
  importFileInputRef.value?.click();
}

async function handleImportFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;

  try {
    const text = await file.text();
    const bundle = parseSettingsBundle(text);
    settings.value = bundle.settings;
    filterPresets.value = bundle.filterPresets;
    recentSubdirs.value = bundle.recentSubdirs;

    await Promise.all([
      saveUserSettings(bundle.settings),
      saveFilterPresets(bundle.filterPresets),
      chrome.storage.local.set({ [STORAGE_KEYS.RECENT_SUBDIRS]: bundle.recentSubdirs }),
    ]);
    showNotice('ok', `已成功匯入設定與 ${bundle.filterPresets.length} 組篩選預設集。`);
  } catch (err) {
    showNotice('error', `匯入失敗：${err instanceof Error ? err.message : String(err)}`);
  }
}
</script>

<template>
  <div class="min-h-screen bg-canvas text-ink-primary">
    <div class="max-w-[1000px] mx-auto px-4 pb-8">
      <header class="sticky top-0 z-10 border-b border-line-subtle bg-canvas py-5 flex flex-wrap items-center justify-between gap-3">
        <div class="flex gap-3 items-center">
          <div class="brand-mark" aria-hidden="true"><span class="i-lucide-arrow-down-to-line" /></div>
          <div>
            <h1 class="text-lg font-semibold tracking-tight m-0">Media Batch Downloader 設定</h1>
            <p class="text-xs text-ink-muted mt-1 m-0">
              側邊欄的單次變更不會影響這裡的預設值。
            </p>
          </div>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <button type="button" class="btn-secondary" @click="handleReset">還原預設</button>
          <button type="button" class="btn-primary" @click="handleSave">
            <span class="i-lucide-save text-xs" />
            <span>儲存設定</span>
          </button>
        </div>
      </header>

      <div
        v-if="notice"
        role="status"
        class="pointer-events-none fixed bottom-4 left-1/2 -translate-x-1/2 z-20 bg-surface-1 rounded-lg px-4 py-3 text-sm border shadow-xl"
        :class="
          notice.type === 'ok'
            ? 'border-ok/40 text-ok'
            : 'border-danger/40 text-danger'
        "
      >
        {{ notice.message }}
      </div>

      <div class="settings-layout">
        <nav aria-label="設定分類">
          <a href="#location"><span class="i-lucide-folder-down" />下載位置</a>
          <a href="#rename"><span class="i-lucide-text-cursor-input" />批次命名</a>
          <a href="#scan"><span class="i-lucide-scan-line" />下載與掃描</a>
          <a href="#filters"><span class="i-lucide-sliders-horizontal" />篩選預設集</a>
          <a href="#backup"><span class="i-lucide-arrow-left-right" />匯出與匯入</a>
        </nav>
        <div class="min-w-0 space-y-4">
          <!-- Global Default Download Location -->
          <section id="location" class="panel-card p-5 space-y-4">
            <div class="flex flex-wrap gap-2 items-center justify-between">
              <h2 class="text-sm font-semibold m-0">全域預設下載位置</h2>
              <span class="text-xs text-ink-muted">相對於 Chrome 預設下載目錄</span>
            </div>

            <label class="block space-y-1.5">
              <span class="text-xs text-ink-secondary">預設子資料夾路徑（支援動態變數）</span>
              <input
                v-model="settings.defaultLocation.subdir"
                type="text"
                class="input-field font-mono"
                placeholder="例如：MediaBatch/{date}/{domain}（留空則存入下載根目錄）"
              />
            </label>

            <div class="flex flex-wrap gap-1.5">
              <button
                v-for="tk in PATH_TOKENS"
                :key="tk"
                type="button"
                class="chip-btn chip-inactive py-0.5 px-2 font-mono"
                @click="appendSubdirToken(tk)"
              >
                +{{ tk }}
              </button>
            </div>

            <div class="grid sm:grid-cols-2 gap-3 pt-1">
              <label class="space-y-1">
                <span class="text-xs text-ink-secondary block">檔案名稱衝突處理</span>
                <select v-model="settings.defaultLocation.conflictAction" class="input-field">
                  <option value="uniquify">自動編號（推薦）</option>
                  <option value="overwrite">覆蓋現有檔案</option>
                  <option value="prompt">每次彈窗詢問</option>
                </select>
              </label>

              <div class="space-y-1">
                <span class="text-xs text-ink-secondary block">最近使用子資料夾 ({{ recentSubdirs.length }})</span>
                <button
                  type="button"
                  class="btn-secondary w-full"
                  :disabled="recentSubdirs.length === 0"
                  @click="handleClearRecents"
                >
                  清除最近路徑紀錄
                </button>
              </div>
            </div>
          </section>

          <!-- Default Batch Rename Config -->
          <section id="rename" class="panel-card p-5 space-y-4">
            <div class="flex flex-wrap gap-2 items-center justify-between">
              <h2 class="text-sm font-semibold m-0">預設批次命名模板</h2>
              <label class="flex items-center gap-1.5 text-xs text-ink-secondary cursor-pointer">
                <input
                  v-model="settings.defaultRename.enabled"
                  type="checkbox"
                  class="accent-accent"
                />
                <span>開啟側邊欄時預設啟用</span>
              </label>
            </div>

            <label class="block space-y-1.5">
              <span class="text-xs text-ink-secondary">命名模板</span>
              <input
                v-model="settings.defaultRename.template"
                type="text"
                class="input-field font-mono"
                placeholder="例如：{tabTitle}_{index:03d}"
              />
            </label>

            <div class="flex flex-wrap gap-1.5">
              <button
                v-for="tk in NAME_TOKENS"
                :key="tk"
                type="button"
                class="chip-btn chip-inactive py-0.5 px-2 font-mono"
                @click="appendTemplateToken(tk)"
              >
                +{{ tk }}
              </button>
            </div>

            <div class="grid sm:grid-cols-3 gap-3">
              <label class="space-y-1">
                <span class="text-xs text-ink-secondary block">起始流水號</span>
                <input
                  v-model.number="settings.defaultRename.startIndex"
                  type="number"
                  class="input-field font-mono"
                />
              </label>
              <label class="space-y-1">
                <span class="text-xs text-ink-secondary block">補零位數</span>
                <input
                  v-model.number="settings.defaultRename.padLength"
                  type="number"
                  min="1"
                  max="8"
                  class="input-field font-mono"
                />
              </label>
              <label class="space-y-1">
                <span class="text-xs text-ink-secondary block">大小寫轉換</span>
                <select v-model="settings.defaultRename.caseTransform" class="input-field">
                  <option value="none">保持不變</option>
                  <option value="lower">全部小寫</option>
                  <option value="upper">全部大寫</option>
                </select>
              </label>
            </div>
          </section>

          <!-- Concurrency & Scan Preferences -->
          <section id="scan" class="panel-card p-5 space-y-4">
            <h2 class="text-sm font-semibold m-0">下載與掃描偏好</h2>

            <label class="block space-y-1.5">
              <div class="flex items-center justify-between text-xs">
                <span class="text-ink-secondary">同時下載上限</span>
                <span class="font-mono font-semibold text-accent">{{ settings.concurrency }} 個檔案</span>
              </div>
              <input
                v-model.number="settings.concurrency"
                type="range"
                min="1"
                max="10"
                class="w-full accent-accent"
              />
            </label>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
              <label class="flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
                <input
                  v-model="settings.scanPreferences.includeBackgroundImages"
                  type="checkbox"
                  class="accent-accent"
                />
                <span>掃描 CSS background-image 背景圖</span>
              </label>

              <label class="flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
                <input
                  v-model="settings.scanPreferences.includeSvg"
                  type="checkbox"
                  class="accent-accent"
                />
                <span>匯出內嵌 &lt;svg&gt; 向量圖</span>
              </label>

              <label class="flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
                <input
                  v-model="settings.scanPreferences.includeIframes"
                  type="checkbox"
                  class="accent-accent"
                />
                <span>掃描內嵌 &lt;iframe&gt; 框架（較耗時）</span>
              </label>

              <label class="flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
                <input
                  v-model="settings.scanPreferences.wakeDiscardedTabs"
                  type="checkbox"
                  class="accent-accent"
                />
                <span>多分頁掃描時自動背景喚醒休眠分頁（掃描後回復休眠）</span>
              </label>

              <label class="flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
                <input
                  v-model="settings.notificationsEnabled"
                  type="checkbox"
                  class="accent-accent"
                />
                <span>批次下載完成時顯示桌面通知</span>
              </label>

              <label class="flex items-center gap-2 text-xs text-ink-secondary">
                <span>預設最小尺寸過濾 (px)</span>
                <input
                  v-model.number="settings.scanPreferences.defaultMinSize"
                  type="number"
                  min="0"
                  class="input-field w-20 py-1 font-mono"
                />
              </label>
            </div>
          </section>

          <!-- Saved Filter Presets -->
          <section id="filters" class="panel-card p-5 space-y-4">
            <div class="flex flex-wrap gap-2 items-center justify-between">
              <h2 class="text-sm font-semibold m-0">已儲存的篩選預設集 ({{ filterPresets.length }})</h2>
              <span class="text-[11px] text-ink-muted">可在側邊欄篩選列新增或一鍵套用</span>
            </div>

            <p v-if="filterPresets.length === 0" class="text-xs text-ink-muted m-0">
              目前尚未儲存任何自訂篩選預設集。
            </p>

            <ul v-else class="space-y-1.5 m-0 p-0 list-none">
              <li
                v-for="preset in filterPresets"
                :key="preset.id"
                class="rounded-md bg-canvas border border-line-subtle px-3 py-2 flex items-center justify-between gap-2"
              >
                <div class="min-w-0">
                  <p class="text-xs font-medium text-ink-primary truncate">{{ preset.name }}</p>
                  <p class="text-xs text-ink-muted mt-0.5 truncate">
                    類型: {{ preset.filter.mediaTypes.join(',') }}
                    <template v-if="preset.filter.extensions.length > 0">
                      · 格式: {{ preset.filter.extensions.join(',') }}
                    </template>
                    <template v-if="preset.filter.minWidth">
                      · W≥{{ preset.filter.minWidth }}
                    </template>
                  </p>
                </div>
                <button
                  type="button"
                  class="btn-ghost text-danger text-xs px-2 py-1"
                  @click="handleDeletePreset(preset.id)"
                >
                  刪除
                </button>
              </li>
            </ul>
          </section>

          <!-- Settings Import / Export -->
          <section id="backup" class="panel-card p-5 space-y-4">
            <div>
              <h2 class="text-sm font-semibold m-0">設定匯出與匯入（JSON）</h2>
              <p class="text-xs text-ink-muted mt-1 m-0">
                備份或還原所有全域設定、篩選預設集與最近下載路徑紀錄。
              </p>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <button type="button" class="btn-secondary" @click="handleExportJson">
                <span class="i-lucide-download text-xs" />
                <span>匯出 JSON 設定檔</span>
              </button>
              <button type="button" class="btn-secondary" @click="triggerImport">
                <span class="i-lucide-upload text-xs" />
                <span>匯入 JSON 設定檔</span>
              </button>
              <input
                ref="importFileInputRef"
                type="file"
                accept="application/json,.json"
                class="hidden"
                @change="handleImportFile"
              />
            </div>
          </section>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings-layout {
  display: grid;
  grid-template-columns: 184px minmax(0, 1fr);
  gap: 32px;
  margin-top: 24px;
}

nav {
  position: sticky;
  top: 120px;
  align-self: start;
  display: grid;
  gap: 5px;
}

nav a {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 11px 14px;
  color: #d0d3db;
  font-size: 14px;
  text-decoration: none;
  border-radius: 9px;
}

nav a span {
  color: #ff9061;
  font-size: 16px;
}

nav a:is(:hover, :focus-visible) {
  background: #24272e;
  color: white;
}

section {
  scroll-margin-top: 118px;
}

section:target {
  border-color: #ff906180;
}

h2 {
  font-size: 16px;
}

section .text-xs, .input-field, .btn-secondary, .btn-primary {
  font-size: 13px;
}

.chip-btn {
  font-size: 12px;
  min-height: 28px;
}

input[type=checkbox] {
  width: 16px;
  height: 16px;
}

@media (max-width: 890px) {
  .settings-layout {
    display: block;
    margin-top: 16px;
  }

  nav {
    display: none;
  }
}

@media (max-width: 620px) {
  header {
    position: static;
  }

  .panel-card {
    padding: 16px;
  }
}
</style>
