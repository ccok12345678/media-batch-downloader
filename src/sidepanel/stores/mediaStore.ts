import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type {
  ExtensionMessage,
  MediaItem,
  MessageResponse,
  ScannableTab,
  ScanTabsResult,
} from '@/shared/types';
import { getLastScanResult } from '@/shared/storage';

async function sendRuntimeMessage<T>(message: ExtensionMessage): Promise<T> {
  const response = (await chrome.runtime.sendMessage(message)) as MessageResponse<T> | undefined;
  if (!response) {
    throw new Error('擴充功能背景服務未回應，請稍後重試');
  }
  if (!response.ok) {
    throw new Error(response.error || '操作失敗');
  }
  return response.data as T;
}

export const useMediaStore = defineStore('media', () => {
  const items = ref<MediaItem[]>([]);
  const tabs = ref<ScannableTab[]>([]);
  const scannedTabIds = ref<number[]>([]);
  const skippedTabs = ref<Array<{ tabId: number; title: string; reason: string }>>([]);
  const isScanning = ref(false);
  const scanError = ref<string | null>(null);
  const lastScannedAt = ref<number | null>(null);
  const downloadingIds = ref<Set<string>>(new Set());
  const statusToast = ref<{ type: 'ok' | 'error'; message: string } | null>(null);

  const imageCount = computed(() => items.value.filter((i) => i.type === 'image').length);
  const videoCount = computed(() => items.value.filter((i) => i.type === 'video').length);
  const activeTab = computed(() => tabs.value.find((t) => t.active) ?? null);

  function showToast(type: 'ok' | 'error', message: string): void {
    statusToast.value = { type, message };
    window.setTimeout(() => {
      if (statusToast.value?.message === message) {
        statusToast.value = null;
      }
    }, 3200);
  }

  async function loadCachedScan(): Promise<void> {
    const cached = await getLastScanResult();
    if (cached && cached.items.length > 0 && items.value.length === 0) {
      items.value = cached.items;
      scannedTabIds.value = cached.scannedTabIds;
      skippedTabs.value = cached.skippedTabs;
      lastScannedAt.value = cached.scannedAt;
    }
  }

  async function refreshTabs(allWindows = false): Promise<void> {
    try {
      tabs.value = await sendRuntimeMessage<ScannableTab[]>({
        type: 'LIST_SCANNABLE_TABS',
        payload: { allWindows },
      });
    } catch (err) {
      console.error('[mediaStore] Failed to list tabs:', err);
    }
  }

  async function scanCurrentTab(): Promise<void> {
    isScanning.value = true;
    scanError.value = null;
    try {
      await refreshTabs(false);
      const result = await sendRuntimeMessage<ScanTabsResult>({
        type: 'SCAN_TABS',
        payload: {},
      });
      items.value = result.items;
      scannedTabIds.value = result.scannedTabIds;
      skippedTabs.value = result.skippedTabs;
      lastScannedAt.value = result.scannedAt;
    } catch (err) {
      scanError.value = err instanceof Error ? err.message : String(err);
    } finally {
      isScanning.value = false;
    }
  }

  async function downloadSingleItem(item: MediaItem, saveAs = false): Promise<void> {
    if (item.restricted) {
      showToast('error', item.restrictionReason || '此媒體暫不支援直接下載');
      return;
    }
    const next = new Set(downloadingIds.value);
    next.add(item.id);
    downloadingIds.value = next;

    try {
      const filename = item.ext ? `${item.originalFilename}.${item.ext}` : undefined;
      await sendRuntimeMessage<{ downloadId: number }>({
        type: 'DOWNLOAD_SINGLE',
        payload: {
          url: item.url,
          filename,
          saveAs,
          sourceTabId: item.sourceTabIds[0],
        },
      });
      showToast('ok', `已開始下載 ${item.originalFilename}${item.ext ? '.' + item.ext : ''}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast('error', `下載失敗：${msg}`);
    } finally {
      const done = new Set(downloadingIds.value);
      done.delete(item.id);
      downloadingIds.value = done;
    }
  }

  return {
    items,
    tabs,
    scannedTabIds,
    skippedTabs,
    isScanning,
    scanError,
    lastScannedAt,
    downloadingIds,
    statusToast,
    imageCount,
    videoCount,
    activeTab,
    showToast,
    loadCachedScan,
    refreshTabs,
    scanCurrentTab,
    downloadSingleItem,
  };
});
