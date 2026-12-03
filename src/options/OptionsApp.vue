<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { DEFAULT_USER_SETTINGS, getUserSettings, saveUserSettings } from '@/shared/storage';
import type { UserSettings } from '@/shared/types';

const settings = ref<UserSettings>(structuredClone(DEFAULT_USER_SETTINGS));
const savedNotice = ref(false);

onMounted(async () => {
  settings.value = await getUserSettings();
});

async function handleSave(): Promise<void> {
  await saveUserSettings(settings.value);
  savedNotice.value = true;
  window.setTimeout(() => {
    savedNotice.value = false;
  }, 2000);
}
</script>

<template>
  <div class="min-h-screen bg-canvas text-ink-primary p-6">
    <div class="max-w-2xl mx-auto space-y-5">
      <header class="border-b border-line-subtle pb-4 flex items-center justify-between">
        <div>
          <h1 class="text-lg font-semibold tracking-tight">Media Batch Downloader 設定</h1>
          <p class="text-xs text-ink-muted mt-1">管理預設下載路徑、批次命名與並發下載行為</p>
        </div>
        <button type="button" class="btn-primary" @click="handleSave">
          <span class="i-lucide-save text-xs" />
          <span>儲存設定</span>
        </button>
      </header>

      <div
        v-if="savedNotice"
        class="rounded-md bg-ok/12 border border-ok/40 px-3 py-2 text-xs text-ok"
      >
        設定已儲存並同步。
      </div>

      <section class="panel-card p-4 space-y-3">
        <h2 class="text-sm font-semibold">預設下載位置</h2>
        <label class="block space-y-1">
          <span class="text-xs text-ink-secondary">相對於 Chrome 下載資料夾的子路徑</span>
          <input
            v-model="settings.defaultLocation.subdir"
            type="text"
            class="input-field font-mono"
            placeholder="例如：MediaBatch/{date}（留空則存入預設下載資料夾）"
          />
        </label>
      </section>
    </div>
  </div>
</template>
