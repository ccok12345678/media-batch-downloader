<script setup lang="ts">
import { onMounted, ref } from 'vue';
import {
  DEFAULT_USER_SETTINGS,
  getRecentSubdirs,
  getUserSettings,
  saveUserSettings,
  STORAGE_KEYS,
} from '@/shared/storage';
import type { UserSettings } from '@/shared/types';

const settings = ref<UserSettings>(structuredClone(DEFAULT_USER_SETTINGS));
const recentSubdirs = ref<string[]>([]);
const notice = ref<{ type: 'ok' | 'error'; message: string } | null>(null);

const PATH_TOKENS = ['{date}', '{domain}', '{tabTitle}', '{type}'];
const NAME_TOKENS = ['{name}', '{index:03d}', '{tabTitle}', '{domain}', '{date}', '{width}x{height}'];

function showNotice(type: 'ok' | 'error', message: string): void {
  notice.value = { type, message };
  window.setTimeout(() => {
    if (notice.value?.message === message) notice.value = null;
  }, 2600);
}

onMounted(async () => {
  settings.value = await getUserSettings();
  recentSubdirs.value = await getRecentSubdirs();
});

function appendSubdirToken(token: string): void {
  const cur = settings.value.defaultLocation.subdir.trim();
  settings.value.defaultLocation.subdir = cur
    ? cur.endsWith('/')
      ? `${cur}${token}`
      : `${cur}/${token}`
    : token;
}

function appendTemplateToken(token: string): void {
  const cur = settings.value.defaultRename.template;
  settings.value.defaultRename.template = cur ? `${cur}_${token}` : token;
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
</script>

<template>
  <div class="min-h-screen bg-canvas text-ink-primary p-6">
    <div class="max-w-2xl mx-auto space-y-5">
      <header class="border-b border-line-subtle pb-4 flex items-center justify-between gap-3">
        <div>
          <h1 class="text-lg font-semibold tracking-tight m-0">Media Batch Downloader 設定</h1>
          <p class="text-xs text-ink-muted mt-1 m-0">
            設定全域預設下載子資料夾、批次命名規則、並發上限與掃描偏好（側邊欄單次覆寫不會影響此處全域預設）
          </p>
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
        class="rounded-md px-3 py-2 text-xs border"
        :class="
          notice.type === 'ok'
            ? 'bg-ok/12 border-ok/40 text-ok'
            : 'bg-danger/12 border-danger/40 text-danger'
        "
      >
        {{ notice.message }}
      </div>

      <!-- Global Default Download Location -->
      <section class="panel-card p-4 space-y-3">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-semibold m-0">全域預設下載位置</h2>
          <span class="text-[11px] font-mono text-ink-muted">相對於 Chrome 預設下載目錄</span>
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
            class="px-2 py-0.5 rounded bg-canvas border border-line-subtle text-[11px] font-mono text-ink-secondary hover:border-accent/60 cursor-pointer"
            @click="appendSubdirToken(tk)"
          >
            +{{ tk }}
          </button>
        </div>

        <div class="grid grid-cols-2 gap-3 pt-1">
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
      <section class="panel-card p-4 space-y-3">
        <div class="flex items-center justify-between">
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
            class="px-2 py-0.5 rounded bg-canvas border border-line-subtle text-[11px] font-mono text-ink-secondary hover:border-accent/60 cursor-pointer"
            @click="appendTemplateToken(tk)"
          >
            +{{ tk }}
          </button>
        </div>

        <div class="grid grid-cols-3 gap-3">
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
      <section class="panel-card p-4 space-y-3">
        <h2 class="text-sm font-semibold m-0">下載並發與掃描偏好</h2>

        <label class="block space-y-1.5">
          <div class="flex items-center justify-between text-xs">
            <span class="text-ink-secondary">同時下載並發上限（Concurrency）</span>
            <span class="font-mono font-semibold text-accent">{{ settings.concurrency }} 個同時連線</span>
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
    </div>
  </div>
</template>
