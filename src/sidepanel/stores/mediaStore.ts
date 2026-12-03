import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import {
  SCAN_PORT_NAME,
  type BatchDownloadItemInput,
  type DownloadLocationConfig,
  type ExtensionMessage,
  type FilterConfig,
  type FilterPreset,
  type MediaItem,
  type MediaType,
  type MessageResponse,
  type RenameConfig,
  type ScannableTab,
  type ScanStreamEvent,
  type ScanStreamRequest,
  type ScanTabsResult,
  type SkippedTabInfo,
} from '@/shared/types';
import {
  computeDomainCounts,
  computeExtensionCounts,
  createDefaultFilterConfig,
  filterMediaItems,
} from '@/shared/filter-engine';
import { buildBatchRenamePlan } from '@/shared/rename-engine';
import {
  DEFAULT_USER_SETTINGS,
  getFilterPresets,
  getLastScanResult,
  getRecentSubdirs,
  getUserSettings,
  recordRecentSubdir,
  saveFilterPresets,
} from '@/shared/storage';
import {
  clearDirectoryHandle,
  ensureDirectoryPermission,
  isFileSystemAccessSupported,
  loadDirectoryHandle,
  pickLocalDirectory,
  streamUrlToLocalDirectory,
} from '@/shared/fs-access';

export async function sendRuntimeMessage<T>(message: ExtensionMessage): Promise<T> {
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
  const scanMode = ref<'current' | 'multi'>('current');
  const allWindows = ref(false);
  const selectedTabIds = ref<number[]>([]);

  const scannedTabIds = ref<number[]>([]);
  const skippedTabs = ref<SkippedTabInfo[]>([]);
  const isScanning = ref(false);
  const scanError = ref<string | null>(null);
  const lastScannedAt = ref<number | null>(null);
  const scanProgress = ref<{
    active: boolean;
    completed: number;
    total: number;
    cachedHits: number;
  }>({ active: false, completed: 0, total: 0, cachedHits: 0 });
  const includeBackgroundImages = ref(DEFAULT_USER_SETTINGS.scanPreferences.includeBackgroundImages);
  const includeIframes = ref(DEFAULT_USER_SETTINGS.scanPreferences.includeIframes);
  let activeScanPort: chrome.runtime.Port | null = null;

  const filter = ref<FilterConfig>(createDefaultFilterConfig());
  const viewMode = ref<'grid' | 'list'>('grid');
  const selectedMediaIds = ref<Set<string>>(new Set());
  const lastInteractedId = ref<string | null>(null);

  // Batch location & rename config (per-session override, never mutates global defaults)
  const globalDefaultLocation = ref<DownloadLocationConfig>(
    structuredClone(DEFAULT_USER_SETTINGS.defaultLocation)
  );
  const locationConfig = ref<DownloadLocationConfig>(
    structuredClone(DEFAULT_USER_SETTINGS.defaultLocation)
  );
  const renameConfig = ref<RenameConfig>(structuredClone(DEFAULT_USER_SETTINGS.defaultRename));
  const manualOverrides = ref<Record<string, string>>({});
  const recentSubdirs = ref<string[]>([]);
  const filterPresets = ref<FilterPreset[]>([]);

  // Phase 5: File System Access API local directory download mode
  const downloadMode = ref<'chrome' | 'local_fs'>('chrome');
  const localFsSupported = isFileSystemAccessSupported();
  const localDirHandle = ref<FileSystemDirectoryHandle | null>(null);
  const localDirName = computed(() => localDirHandle.value?.name ?? '');
  const localFsProgress = ref<{
    active: boolean;
    completed: number;
    failed: number;
    total: number;
    currentFile: string;
  }>({ active: false, completed: 0, failed: 0, total: 0, currentFile: '' });

  const isStartingBatch = ref(false);
  const downloadingIds = ref<Set<string>>(new Set());
  const statusToast = ref<{ type: 'ok' | 'error'; message: string } | null>(null);

  const filterResult = computed(() => filterMediaItems(items.value, filter.value));
  const filteredItems = computed(() => filterResult.value.items);
  const filterErrors = computed(() => filterResult.value.errors);

  const extensionCounts = computed(() => computeExtensionCounts(items.value));
  const domainCounts = computed(() => computeDomainCounts(items.value));

  const imageCount = computed(() => items.value.filter((i) => i.type === 'image').length);
  const videoCount = computed(() => items.value.filter((i) => i.type === 'video').length);
  const activeTab = computed(() => tabs.value.find((t) => t.active) ?? null);
  const scannableTabs = computed(() => tabs.value.filter((t) => t.scannable));
  const retryableSkippedTabs = computed(() =>
    skippedTabs.value.filter((s) => s.retryable !== false)
  );

  const scannedTabLookup = computed(() => {
    const map = new Map<number, { id: number; title: string; domain: string }>();
    for (const t of tabs.value) {
      map.set(t.id, { id: t.id, title: t.title, domain: t.domain });
    }
    for (const item of items.value) {
      const primaryId = item.sourceTabIds[0];
      if (typeof primaryId === 'number' && !map.has(primaryId)) {
        map.set(primaryId, {
          id: primaryId,
          title: item.primaryTabTitle,
          domain: item.domain,
        });
      }
    }
    return map;
  });

  const selectedItems = computed(() =>
    filteredItems.value.filter((item) => selectedMediaIds.value.has(item.id) && !item.restricted)
  );

  // Items targeted for batch preview/download: selectedItems if any, otherwise all non-restricted filtered items
  const batchTargetItems = computed(() => {
    if (selectedItems.value.length > 0) return selectedItems.value;
    return filteredItems.value.filter((item) => !item.restricted);
  });

  const renamePlan = computed(() =>
    buildBatchRenamePlan(
      batchTargetItems.value,
      renameConfig.value,
      locationConfig.value,
      manualOverrides.value
    )
  );

  const isSubdirOverridden = computed(
    () => locationConfig.value.subdir.trim() !== globalDefaultLocation.value.subdir.trim()
  );

  const hasActiveFilter = computed(() => {
    const f = filter.value;
    return (
      f.mediaTypes.length !== 2 ||
      f.extensions.length > 0 ||
      f.tabIds.length > 0 ||
      f.urlInclude.trim() !== '' ||
      f.urlExclude.trim() !== '' ||
      f.filenameInclude.trim() !== '' ||
      f.filenameExclude.trim() !== '' ||
      (typeof f.minWidth === 'number' && f.minWidth > 0) ||
      (typeof f.minHeight === 'number' && f.minHeight > 0) ||
      Boolean(f.hideRestricted)
    );
  });

  function showToast(type: 'ok' | 'error', message: string): void {
    statusToast.value = { type, message };
    window.setTimeout(() => {
      if (statusToast.value?.message === message) {
        statusToast.value = null;
      }
    }, 3200);
  }

  async function initPreferences(): Promise<void> {
    const [settings, recents, presets, savedHandle] = await Promise.all([
      getUserSettings(),
      getRecentSubdirs(),
      getFilterPresets(),
      loadDirectoryHandle().catch(() => null),
    ]);
    globalDefaultLocation.value = structuredClone(settings.defaultLocation);
    locationConfig.value = structuredClone(settings.defaultLocation);
    renameConfig.value = structuredClone(settings.defaultRename);
    recentSubdirs.value = recents;
    filterPresets.value = presets;
    localDirHandle.value = savedHandle;

    if (settings.scanPreferences.defaultMinSize > 0) {
      filter.value.minWidth = settings.scanPreferences.defaultMinSize;
      filter.value.minHeight = settings.scanPreferences.defaultMinSize;
    }
    includeBackgroundImages.value = settings.scanPreferences.includeBackgroundImages;
    includeIframes.value = settings.scanPreferences.includeIframes;
  }

  async function saveCurrentAsPreset(name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) return;
    const preset: FilterPreset = {
      id: `preset_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: trimmed,
      filter: {
        ...structuredClone(filter.value),
        tabIds: [],
      },
      createdAt: Date.now(),
    };
    const next = [preset, ...filterPresets.value].slice(0, 20);
    filterPresets.value = next;
    await saveFilterPresets(next);
    showToast('ok', `已儲存篩選預設集「${trimmed}」`);
  }

  async function deleteFilterPreset(presetId: string): Promise<void> {
    const next = filterPresets.value.filter((p) => p.id !== presetId);
    filterPresets.value = next;
    await saveFilterPresets(next);
  }

  async function chooseLocalDirectory(): Promise<void> {
    try {
      const handle = await pickLocalDirectory();
      localDirHandle.value = handle;
      downloadMode.value = 'local_fs';
      showToast('ok', `已選擇本機資料夾：${handle.name}`);
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      showToast('error', `選擇資料夾失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function clearLocalDirectory(): Promise<void> {
    await clearDirectoryHandle();
    localDirHandle.value = null;
    downloadMode.value = 'chrome';
  }

  function resetLocationToGlobalDefault(): void {
    locationConfig.value = structuredClone(globalDefaultLocation.value);
  }

  function setManualOverride(mediaId: string, filename: string): void {
    const trimmed = filename.trim();
    const next = { ...manualOverrides.value };
    if (!trimmed) {
      delete next[mediaId];
    } else {
      next[mediaId] = trimmed;
    }
    manualOverrides.value = next;
  }

  function clearManualOverrides(): void {
    manualOverrides.value = {};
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

  async function refreshTabs(includeAllWindows = allWindows.value): Promise<void> {
    allWindows.value = includeAllWindows;
    try {
      const list = await sendRuntimeMessage<ScannableTab[]>({
        type: 'LIST_SCANNABLE_TABS',
        payload: { allWindows: includeAllWindows },
      });
      tabs.value = list;

      const validIds = new Set(list.filter((t) => t.scannable).map((t) => t.id));
      const preserved = selectedTabIds.value.filter((id) => validIds.has(id));
      if (preserved.length === 0) {
        const current = list.find((t) => t.active && t.scannable);
        selectedTabIds.value = current ? [current.id] : [];
      } else {
        selectedTabIds.value = preserved;
      }
    } catch (err) {
      console.error('[mediaStore] Failed to list tabs:', err);
    }
  }

  function toggleSelectedTab(tabId: number): void {
    if (selectedTabIds.value.includes(tabId)) {
      selectedTabIds.value = selectedTabIds.value.filter((id) => id !== tabId);
    } else {
      selectedTabIds.value = [...selectedTabIds.value, tabId];
    }
  }

  function selectAllScannableTabs(ids?: number[]): void {
    const targetIds = ids ?? scannableTabs.value.map((t) => t.id);
    selectedTabIds.value = Array.from(new Set(targetIds));
  }

  function clearSelectedTabs(): void {
    selectedTabIds.value = [];
  }

  function invertSelectedTabs(ids?: number[]): void {
    const pool = ids ?? scannableTabs.value.map((t) => t.id);
    const current = new Set(selectedTabIds.value);
    selectedTabIds.value = pool.filter((id) => !current.has(id));
  }

  function mergeIntoMediaMap(map: Map<string, MediaItem>, incomingList: MediaItem[]): void {
    for (const incoming of incomingList) {
      const existing = map.get(incoming.url);
      if (existing) {
        for (const tid of incoming.sourceTabIds) {
          if (!existing.sourceTabIds.includes(tid)) {
            existing.sourceTabIds.push(tid);
          }
        }
        if ((incoming.width ?? 0) > (existing.width ?? 0)) existing.width = incoming.width;
        if ((incoming.height ?? 0) > (existing.height ?? 0)) existing.height = incoming.height;
        if (!existing.previewUrl && incoming.previewUrl) existing.previewUrl = incoming.previewUrl;
        if (!existing.mimeType && incoming.mimeType) existing.mimeType = incoming.mimeType;
      } else {
        map.set(incoming.url, {
          ...incoming,
          sourceTabIds: [...incoming.sourceTabIds],
        });
      }
    }
  }

  function finalizeScanResult(result: ScanTabsResult): void {
    items.value = result.items;
    scannedTabIds.value = result.scannedTabIds;
    skippedTabs.value = result.skippedTabs;
    lastScannedAt.value = result.scannedAt;

    filter.value.tabIds = filter.value.tabIds.filter((id) => result.scannedTabIds.includes(id));

    const presentIds = new Set(result.items.map((i) => i.id));
    const keptSelection = new Set<string>();
    for (const id of selectedMediaIds.value) {
      if (presentIds.has(id)) keptSelection.add(id);
    }
    selectedMediaIds.value = keptSelection;
    lastInteractedId.value = null;
  }

  function runStreamingScan(
    payload: ScanStreamRequest['payload'],
    mergeWithExisting = false
  ): Promise<ScanTabsResult> {
    return new Promise<ScanTabsResult>((resolve, reject) => {
      if (activeScanPort) {
        try {
          activeScanPort.disconnect();
        } catch {
          // ignore
        }
        activeScanPort = null;
      }

      const port = chrome.runtime.connect({ name: SCAN_PORT_NAME });
      activeScanPort = port;
      let settled = false;
      const streamMap = new Map<string, MediaItem>();
      const streamedTabIds = new Set<number>();
      const preservedSkipped: SkippedTabInfo[] = mergeWithExisting
        ? skippedTabs.value.filter((s) => s.retryable === false)
        : [];

      if (mergeWithExisting) {
        mergeIntoMediaMap(streamMap, items.value);
        for (const id of scannedTabIds.value) streamedTabIds.add(id);
      }

      const cleanup = (): void => {
        if (activeScanPort === port) {
          activeScanPort = null;
        }
        try {
          port.disconnect();
        } catch {
          // ignore
        }
      };

      port.onMessage.addListener((event: ScanStreamEvent) => {
        if (settled) return;

        switch (event.type) {
          case 'SCAN_STARTED': {
            if (!mergeWithExisting) {
              streamMap.clear();
              streamedTabIds.clear();
              items.value = [];
              scannedTabIds.value = [];
            }
            skippedTabs.value = [...preservedSkipped, ...event.skippedTabs];
            scanProgress.value = {
              active: true,
              completed: 0,
              total: event.totalTabs,
              cachedHits: 0,
            };
            break;
          }

          case 'SCAN_TAB_RESULT': {
            mergeIntoMediaMap(streamMap, event.tabItems);
            streamedTabIds.add(event.tabId);
            items.value = Array.from(streamMap.values());
            scannedTabIds.value = Array.from(streamedTabIds);
            scanProgress.value = {
              active: true,
              completed: event.completedTabs,
              total: event.totalTabs,
              cachedHits: scanProgress.value.cachedHits + (event.fromCache ? 1 : 0),
            };
            break;
          }

          case 'SCAN_TAB_SKIPPED': {
            skippedTabs.value = [...skippedTabs.value, event.skipped];
            scanProgress.value = {
              ...scanProgress.value,
              completed: event.completedTabs,
              total: event.totalTabs,
            };
            break;
          }

          case 'SCAN_COMPLETE': {
            settled = true;
            scanProgress.value = {
              active: false,
              completed: scanProgress.value.total,
              total: scanProgress.value.total,
              cachedHits: event.cachedHits,
            };
            cleanup();
            if (mergeWithExisting) {
              mergeIntoMediaMap(streamMap, event.result.items);
              for (const id of event.result.scannedTabIds) streamedTabIds.add(id);
              resolve({
                items: Array.from(streamMap.values()),
                scannedTabIds: Array.from(streamedTabIds),
                skippedTabs: [...preservedSkipped, ...event.result.skippedTabs],
                scannedAt: event.result.scannedAt,
              });
            } else {
              resolve(event.result);
            }
            break;
          }

          case 'SCAN_ERROR': {
            settled = true;
            cleanup();
            reject(new Error(event.error));
            break;
          }
        }
      });

      port.onDisconnect.addListener(() => {
        if (!settled) {
          settled = true;
          if (activeScanPort === port) activeScanPort = null;
          reject(new Error('掃描連線已中斷，請重試'));
        }
      });

      const request: ScanStreamRequest = {
        type: 'START_SCAN_STREAM',
        payload,
      };
      port.postMessage(request);
    });
  }

  async function scanTargetTabs(
    explicitTabIds?: number[],
    opts?: { forceRefresh?: boolean; mergeWithExisting?: boolean }
  ): Promise<void> {
    isScanning.value = true;
    scanError.value = null;
    scanProgress.value = { active: true, completed: 0, total: 0, cachedHits: 0 };
    const mergeWithExisting = Boolean(opts?.mergeWithExisting);
    try {
      // Avoid blocking scan start with redundant tab-list refresh when tabs are already loaded
      if (tabs.value.length === 0) {
        await refreshTabs(allWindows.value);
      } else {
        void refreshTabs(allWindows.value);
      }

      const tabIdsToScan =
        explicitTabIds ?? (scanMode.value === 'multi' ? selectedTabIds.value : undefined);

      if (
        !explicitTabIds &&
        scanMode.value === 'multi' &&
        (!tabIdsToScan || tabIdsToScan.length === 0)
      ) {
        scanError.value = '請至少勾選一個可掃描分頁';
        return;
      }

      const payload: ScanStreamRequest['payload'] = {
        tabIds: tabIdsToScan,
        includeBackgroundImages: includeBackgroundImages.value,
        includeIframes: includeIframes.value,
        forceRefresh: Boolean(opts?.forceRefresh),
      };

      let result: ScanTabsResult;
      if (typeof chrome.runtime?.connect === 'function') {
        result = await runStreamingScan(payload, mergeWithExisting);
      } else {
        const raw = await sendRuntimeMessage<ScanTabsResult>({
          type: 'SCAN_TABS',
          payload,
        });
        if (mergeWithExisting) {
          const mergedMap = new Map<string, MediaItem>();
          mergeIntoMediaMap(mergedMap, items.value);
          mergeIntoMediaMap(mergedMap, raw.items);
          const mergedIds = Array.from(new Set([...scannedTabIds.value, ...raw.scannedTabIds]));
          const preservedSkipped = skippedTabs.value.filter((s) => s.retryable === false);
          result = {
            items: Array.from(mergedMap.values()),
            scannedTabIds: mergedIds,
            skippedTabs: [...preservedSkipped, ...raw.skippedTabs],
            scannedAt: raw.scannedAt,
          };
        } else {
          result = raw;
        }
      }

      finalizeScanResult(result);
    } catch (err) {
      scanError.value = err instanceof Error ? err.message : String(err);
    } finally {
      isScanning.value = false;
      scanProgress.value = { ...scanProgress.value, active: false };
    }
  }

  async function retrySkippedTabs(): Promise<void> {
    const retryIds = retryableSkippedTabs.value.map((s) => s.tabId);
    if (retryIds.length === 0 || isScanning.value) return;
    await scanTargetTabs(retryIds, { forceRefresh: true, mergeWithExisting: true });
    const remaining = retryableSkippedTabs.value.length;
    const recovered = Math.max(0, retryIds.length - remaining);
    if (recovered > 0) {
      showToast('ok', `已成功補掃 ${recovered} 個失敗分頁`);
    }
  }

  async function scanCurrentTab(forceRefresh = true): Promise<void> {
    scanMode.value = 'current';
    await scanTargetTabs(undefined, { forceRefresh });
  }

  function setMediaTypes(types: MediaType[]): void {
    filter.value.mediaTypes = types;
  }

  function toggleExtensionFilter(ext: string): void {
    const lower = ext.toLowerCase();
    if (filter.value.extensions.includes(lower)) {
      filter.value.extensions = filter.value.extensions.filter((e) => e !== lower);
    } else {
      filter.value.extensions = [...filter.value.extensions, lower];
    }
  }

  function toggleTabFilter(tabId: number): void {
    if (filter.value.tabIds.includes(tabId)) {
      filter.value.tabIds = filter.value.tabIds.filter((id) => id !== tabId);
    } else {
      filter.value.tabIds = [...filter.value.tabIds, tabId];
    }
  }

  function applyFilterConfig(next: FilterConfig): void {
    filter.value = structuredClone(next);
  }

  function resetFilters(): void {
    filter.value = createDefaultFilterConfig();
  }

  function toggleMediaSelection(itemId: string, shiftKey = false): void {
    const list = filteredItems.value;
    const targetItem = list.find((i) => i.id === itemId);
    if (!targetItem || targetItem.restricted) return;

    const next = new Set(selectedMediaIds.value);

    if (shiftKey && lastInteractedId.value) {
      const startIdx = list.findIndex((i) => i.id === lastInteractedId.value);
      const endIdx = list.findIndex((i) => i.id === itemId);
      if (startIdx !== -1 && endIdx !== -1) {
        const [from, to] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
        const shouldSelect = !next.has(itemId);
        for (let i = from; i <= to; i++) {
          const entry = list[i];
          if (entry.restricted) continue;
          if (shouldSelect) next.add(entry.id);
          else next.delete(entry.id);
        }
        selectedMediaIds.value = next;
        lastInteractedId.value = itemId;
        return;
      }
    }

    if (next.has(itemId)) {
      next.delete(itemId);
    } else {
      next.add(itemId);
    }
    selectedMediaIds.value = next;
    lastInteractedId.value = itemId;
  }

  function selectAllFiltered(): void {
    const next = new Set(selectedMediaIds.value);
    for (const item of filteredItems.value) {
      if (!item.restricted) next.add(item.id);
    }
    selectedMediaIds.value = next;
  }

  function clearSelection(): void {
    selectedMediaIds.value = new Set();
    lastInteractedId.value = null;
  }

  function invertFilteredSelection(): void {
    const next = new Set(selectedMediaIds.value);
    for (const item of filteredItems.value) {
      if (item.restricted) continue;
      if (next.has(item.id)) next.delete(item.id);
      else next.add(item.id);
    }
    selectedMediaIds.value = next;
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
      const singlePlan = buildBatchRenamePlan(
        [item],
        renameConfig.value,
        locationConfig.value,
        manualOverrides.value
      );
      const targetPath = singlePlan.entries[0]?.targetRelativePath;

      await sendRuntimeMessage<{ downloadId: number }>({
        type: 'DOWNLOAD_SINGLE',
        payload: {
          url: item.url,
          filename: targetPath,
          conflictAction: locationConfig.value.conflictAction,
          saveAs,
          sourceTabId: item.sourceTabIds[0],
        },
      });
      if (locationConfig.value.subdir.trim()) {
        recentSubdirs.value = await recordRecentSubdir(locationConfig.value.subdir);
      }
      showToast('ok', `已開始下載 ${singlePlan.entries[0]?.targetFilename || item.originalFilename}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast('error', `下載失敗：${msg}`);
    } finally {
      const done = new Set(downloadingIds.value);
      done.delete(item.id);
      downloadingIds.value = done;
    }
  }

  async function startBatchDownload(): Promise<boolean> {
    const targets = selectedItems.value;
    if (targets.length === 0) {
      showToast('error', '請先勾選至少一個要下載的媒體項目');
      return false;
    }

    const plan = buildBatchRenamePlan(
      targets,
      renameConfig.value,
      locationConfig.value,
      manualOverrides.value
    );

    const payloadItems: BatchDownloadItemInput[] = targets.map((item, idx) => ({
      mediaId: item.id,
      url: item.url,
      sourceTabId: item.sourceTabIds[0],
      targetRelativePath: plan.entries[idx].targetRelativePath,
      conflictAction: locationConfig.value.conflictAction,
    }));

    isStartingBatch.value = true;
    try {
      if (downloadMode.value === 'local_fs') {
        let dirHandle = localDirHandle.value;
        if (!dirHandle) {
          dirHandle = await pickLocalDirectory();
          localDirHandle.value = dirHandle;
        }
        const granted = await ensureDirectoryPermission(dirHandle, true);
        if (!granted) {
          showToast('error', '未取得本機資料夾寫入權限');
          return false;
        }

        const settings = await getUserSettings();
        const limit = Math.max(1, Math.min(10, settings.concurrency || 3));
        localFsProgress.value = {
          active: true,
          completed: 0,
          failed: 0,
          total: payloadItems.length,
          currentFile: '',
        };

        let cursor = 0;
        const worker = async (): Promise<void> => {
          while (cursor < payloadItems.length) {
            const current = payloadItems[cursor++];
            localFsProgress.value.currentFile = current.targetRelativePath;
            try {
              await streamUrlToLocalDirectory(dirHandle!, current.targetRelativePath, current.url);
              localFsProgress.value.completed++;
            } catch (err) {
              console.error('[local_fs] Download failed:', current.url, err);
              localFsProgress.value.failed++;
            }
          }
        };

        await Promise.all(Array.from({ length: Math.min(limit, payloadItems.length) }, worker));
        const { completed, failed } = localFsProgress.value;
        localFsProgress.value.active = false;
        showToast(
          failed > 0 ? 'error' : 'ok',
          failed > 0
            ? `本機資料夾寫入完成：成功 ${completed}、失敗 ${failed}`
            : `已將 ${completed} 個檔案寫入「${dirHandle.name}」`
        );
        return false; // Stay on scan panel in local_fs mode (does not use chrome.downloads queue)
      }

      await sendRuntimeMessage({
        type: 'START_BATCH_DOWNLOAD',
        payload: {
          items: payloadItems,
          subdir: locationConfig.value.subdir,
        },
      });
      if (locationConfig.value.subdir.trim()) {
        recentSubdirs.value = await recordRecentSubdir(locationConfig.value.subdir);
      }
      showToast('ok', `已排入 ${payloadItems.length} 個下載項目`);
      return true;
    } catch (err) {
      localFsProgress.value.active = false;
      const msg = err instanceof Error ? err.message : String(err);
      showToast('error', `建立批次下載失敗：${msg}`);
      return false;
    } finally {
      isStartingBatch.value = false;
    }
  }

  return {
    items,
    tabs,
    scanMode,
    allWindows,
    selectedTabIds,
    scannedTabIds,
    skippedTabs,
    isScanning,
    scanError,
    lastScannedAt,
    scanProgress,
    includeBackgroundImages,
    includeIframes,
    filter,
    viewMode,
    selectedMediaIds,
    globalDefaultLocation,
    locationConfig,
    renameConfig,
    manualOverrides,
    recentSubdirs,
    filterPresets,
    downloadMode,
    localFsSupported,
    localDirHandle,
    localDirName,
    localFsProgress,
    isStartingBatch,
    downloadingIds,
    statusToast,
    filteredItems,
    filterErrors,
    extensionCounts,
    domainCounts,
    imageCount,
    videoCount,
    activeTab,
    scannableTabs,
    retryableSkippedTabs,
    scannedTabLookup,
    selectedItems,
    batchTargetItems,
    renamePlan,
    isSubdirOverridden,
    hasActiveFilter,
    showToast,
    initPreferences,
    saveCurrentAsPreset,
    deleteFilterPreset,
    chooseLocalDirectory,
    clearLocalDirectory,
    resetLocationToGlobalDefault,
    setManualOverride,
    clearManualOverrides,
    loadCachedScan,
    refreshTabs,
    toggleSelectedTab,
    selectAllScannableTabs,
    clearSelectedTabs,
    invertSelectedTabs,
    scanTargetTabs,
    retrySkippedTabs,
    scanCurrentTab,
    setMediaTypes,
    toggleExtensionFilter,
    toggleTabFilter,
    applyFilterConfig,
    resetFilters,
    toggleMediaSelection,
    selectAllFiltered,
    clearSelection,
    invertFilteredSelection,
    downloadSingleItem,
    startBatchDownload,
  };
});
