import { streamPreview } from '@/shared/video-preview';
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import {
  SCAN_PORT_NAME,
  type BatchDownloadItemInput,
  type CapturedHlsStream,
  type DownloadLocationConfig,
  type FilterConfig,
  type FilterPreset,
  type MediaItem,
  type MediaType,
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
  STORAGE_KEYS,
} from '@/shared/storage';
import {
  clearDirectoryHandle,
  ensureDirectoryPermission,
  isFileSystemAccessSupported,
  loadDirectoryHandle,
  pickLocalDirectory,
  streamUrlToLocalDirectory,
} from '@/shared/fs-access';
import { probeHlsPlaylist, type HlsProbeResult } from '@/shared/hls/hls-downloader';
import { probeDashManifest } from '@/shared/dash/dash-downloader';
import {
  detectStreamType,
  extractDomain,
  extractFilenameAndExt,
  hashString,
  normalizeUrl,
  resolveStreamReferer,
} from '@/shared/url-utils';
import {
  allocateRefererRuleId,
  clearHlsRefererRule,
  expandRuleDomains,
  sendRuntimeMessage,
  setHlsRefererRule,
} from '../utils/runtime';
import { useDownloadStore } from './downloadStore';

interface HlsProbeState {
  loading: boolean;
  error?: string;
  result?: HlsProbeResult;
}

export const useMediaStore = defineStore('media', () => {
  const rawItems = ref<MediaItem[]>([]);
  const tabs = ref<ScannableTab[]>([]);
  const scanMode = ref<'current' | 'multi'>('current');
  const allWindows = ref(false);
  const selectedTabIds = ref<number[]>([]);

  const scannedTabIds = ref<number[]>([]);
  const skippedTabs = ref<SkippedTabInfo[]>([]);
  const isScanning = ref(false);
  const scanError = ref<string | null>(null);
  const scanProgress = ref<{
    completed: number;
    total: number;
  }>({ completed: 0, total: 0 });
  const includeBackgroundImages = ref(DEFAULT_USER_SETTINGS.scanPreferences.includeBackgroundImages);
  const includeIframes = ref(DEFAULT_USER_SETTINGS.scanPreferences.includeIframes);
  const wakeDiscardedTabs = ref(DEFAULT_USER_SETTINGS.scanPreferences.wakeDiscardedTabs);
  let activeScanPort: chrome.runtime.Port | null = null;

  const filter = ref<FilterConfig>(createDefaultFilterConfig());
  const viewMode = ref<'grid' | 'list'>('grid');
  const selectedMediaIds = ref<Set<string>>(new Set());
  const lastInteractedId = ref<string | null>(null);

  // Batch location & rename config (per-session override, never mutates global defaults)
  const globalDefaultLocation = ref<DownloadLocationConfig>(
    structuredClone(DEFAULT_USER_SETTINGS.defaultLocation)
  );
  const globalDefaultRename = ref<RenameConfig>(
    structuredClone(DEFAULT_USER_SETTINGS.defaultRename)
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

  // HLS quality probe cache & per-item selected variant URI
  const hlsProbeMap = ref<Record<string, HlsProbeState>>({});
  const selectedHlsVariant = ref<Record<string, string>>({});
  let hlsStorageListener:
    | ((changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void)
    | null = null;
  let tabUpdatedListener:
    | ((tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void)
    | null = null;

  // Keep raw captures for incremental scans and deduplication, even when a
  // playlist is already represented by the quality menu of another item.
  const hlsItems = computed(() => rawItems.value.filter(
    item => item.type === 'video' && getStreamType(item) === 'hls' && !item.restricted
  ));
  const parents = computed(() => {
    const byUrl = new Map(hlsItems.value.map(item => [item.url, item]));
    const grouped = new Map<string, MediaItem>();
    for (const master of hlsItems.value) {
      const result = hlsProbeMap.value[master.id]?.result;
      if (!result?.isMaster || result.hasDrm) continue;
      for (const variant of result.variants) {
        for (const url of [variant.uri, variant.audioUri]) {
          const child = url && byUrl.get(normalizeUrl(url));
          if (!child || child === master || grouped.has(child.id)) continue;
          if (hlsProbeMap.value[child.id]?.result?.isMaster) continue;
          if (child.sourceTabIds.every(id => master.sourceTabIds.includes(id))) {
            grouped.set(child.id, master);
          }
        }
      }
    }
    return grouped;
  });
  const items = computed(() => parents.value.size
    ? rawItems.value.filter(item => !parents.value.has(item.id))
    : rawItems.value
  );

  watch(parents, grouped => {
    for (const [childId, master] of grouped) {
      if (!selectedMediaIds.value.delete(childId)) continue;
      if (!selectedMediaIds.value.has(master.id)) {
        const child = hlsItems.value.find(item => item.id === childId);
        const variant = hlsProbeMap.value[master.id]?.result?.variants.find(v => normalizeUrl(v.uri) === child?.url);
        if (variant) setSelectedHlsVariant(master.id, variant.uri);
        selectedMediaIds.value.add(master.id);
      }
      if (lastInteractedId.value === childId) lastInteractedId.value = master.id;
    }
  });

  // Only automatically request playlists already observed during playback.
  // Try likely masters first so their variants need no further requests.
  let pendingProbes: MediaItem[] = [];
  const probing = ref(false);
  watch([rawItems, isScanning], () => {
    pendingProbes = [];
    if (isScanning.value || hlsItems.value.length < 2) return;
    const counts = new Map<number, number>();
    for (const item of hlsItems.value) {
      for (const id of item.sourceTabIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    pendingProbes = hlsItems.value.filter(item =>
      (item.sourceTag === 'webrequest-hls' || item.sourceTag === 'perf-hls') &&
      /^https?:\/\//i.test(item.url) &&
      item.sourceTabIds.some(id => (counts.get(id) ?? 0) > 1) &&
      !hlsProbeMap.value[item.id]
    ).sort((a, b) => Number(/master/i.test(b.originalFilename)) - Number(/master/i.test(a.originalFilename)));
    void probeCapturedPlaylists();
  });

  async function probeCapturedPlaylists(): Promise<void> {
    if (probing.value) return;
    probing.value = true;
    try {
      while (pendingProbes.length) {
        const item = pendingProbes.shift()!;
        if (parents.value.has(item.id) || hlsProbeMap.value[item.id]) continue;
        await inspectHlsVariants(item, true);
      }
    } finally {
      probing.value = false;
    }
  }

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

  const groupingSelection = computed(() =>
    (isScanning.value || probing.value) &&
    selectedItems.value.filter(item => getStreamType(item) === 'hls').length > 1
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
    globalDefaultRename.value = structuredClone(settings.defaultRename);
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
    wakeDiscardedTabs.value = settings.scanPreferences.wakeDiscardedTabs;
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
    if (cached && cached.items.length > 0 && rawItems.value.length === 0) {
      rawItems.value = cached.items;
      scannedTabIds.value = cached.scannedTabIds;
      skippedTabs.value = cached.skippedTabs;
    }
  }

  async function refreshTabs(includeAllWindows = allWindows.value): Promise<void> {
    allWindows.value = includeAllWindows;
    try {
      const list = await sendRuntimeMessage<ScannableTab[]>({
        type: 'LIST_SCANNABLE_TABS',
        payload: {
          allWindows: includeAllWindows,
          wakeDiscardedTabs: wakeDiscardedTabs.value,
        },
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

  async function setWakeDiscardedTabs(enabled: boolean): Promise<void> {
    wakeDiscardedTabs.value = enabled;
    await refreshTabs(allWindows.value);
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
        if (incoming.sourceTag === 'webrequest-hls' || incoming.sourceTag === 'perf-hls') {
          existing.sourceTag = incoming.sourceTag;
        }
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
    rawItems.value = result.items;
    scannedTabIds.value = result.scannedTabIds;
    skippedTabs.value = result.skippedTabs;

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
        mergeIntoMediaMap(streamMap, rawItems.value);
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
              rawItems.value = [];
              scannedTabIds.value = [];
            }
            skippedTabs.value = [...preservedSkipped, ...event.skippedTabs];
            scanProgress.value = {
              completed: 0,
              total: event.totalTabs,
            };
            break;
          }

          case 'SCAN_TAB_RESULT': {
            mergeIntoMediaMap(streamMap, event.tabItems);
            streamedTabIds.add(event.tabId);
            rawItems.value = Array.from(streamMap.values());
            scannedTabIds.value = Array.from(streamedTabIds);
            scanProgress.value = {
              completed: event.completedTabs,
              total: event.totalTabs,
            };
            break;
          }

          case 'SCAN_TAB_SKIPPED': {
            skippedTabs.value = [...skippedTabs.value, event.skipped];
            scanProgress.value = {
              completed: event.completedTabs,
              total: event.totalTabs,
            };
            break;
          }

          case 'SCAN_COMPLETE': {
            settled = true;
            scanProgress.value = {
              completed: scanProgress.value.total,
              total: scanProgress.value.total,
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
    scanProgress.value = { completed: 0, total: 0 };
    const mergeWithExisting = Boolean(opts?.mergeWithExisting);
    if (opts?.forceRefresh) {
      for (const item of hlsItems.value) {
        if (!hlsProbeMap.value[item.id]?.loading) delete hlsProbeMap.value[item.id];
      }
    }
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
        wakeDiscardedTabs: wakeDiscardedTabs.value,
        forceRefresh: Boolean(opts?.forceRefresh),
      };

      const result = await runStreamingScan(payload, mergeWithExisting);

      finalizeScanResult(result);
    } catch (err) {
      scanError.value = err instanceof Error ? err.message : String(err);
    } finally {
      isScanning.value = false;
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

  function getStreamType(item: MediaItem): 'hls' | 'dash' | undefined {
    return item.streamType ?? detectStreamType(item.url, item.mimeType);
  }

  function isHlsMediaItem(item: MediaItem): boolean {
    return Boolean(getStreamType(item));
  }

  function getStreamOutputContainer(item: MediaItem): 'mp4' | 'webm' {
    if (getStreamType(item) !== 'dash') return 'mp4';
    const probed = hlsProbeMap.value[item.id]?.result;
    if (!probed) return 'mp4';
    const chosenUri = selectedHlsVariant.value[item.id];
    if (chosenUri) {
      const matched = probed.variants.find((v) => v.uri === chosenUri);
      if (matched?.container) return matched.container;
    }
    return probed.outputContainer ?? 'mp4';
  }

  function setSelectedHlsVariant(itemId: string, variantUri: string): void {
    selectedHlsVariant.value = {
      ...selectedHlsVariant.value,
      [itemId]: variantUri,
    };
  }

  async function inspectHlsVariants(item: MediaItem, automatic = false): Promise<HlsProbeResult | null> {
    const existing = hlsProbeMap.value[item.id];
    if (existing?.loading) return null;

    const streamType = getStreamType(item) ?? 'hls';

    hlsProbeMap.value = {
      ...hlsProbeMap.value,
      [item.id]: { loading: true },
    };

    const ruleId = allocateRefererRuleId(95_000, 3_000);
    let ruleInstalled = false;
    try {
      const referer = item.hlsReferer || item.primaryTabUrl;
      const domains = referer ? expandRuleDomains([item.url], !automatic) : [];
      if (referer && domains.length > 0) {
        await setHlsRefererRule(ruleId, domains, referer);
        ruleInstalled = true;
      }

      const result =
        streamType === 'dash'
          ? await probeDashManifest(item.url)
          : await probeHlsPlaylist(item.url, automatic ? { signal: AbortSignal.timeout(5000) } : undefined);
      hlsProbeMap.value = {
        ...hlsProbeMap.value,
        [item.id]: { loading: false, result },
      };
      if (result.isMaster && result.variants.length > 0 &&
          !result.variants.some(v => v.uri === selectedHlsVariant.value[item.id])) {
        selectedHlsVariant.value = {
          ...selectedHlsVariant.value,
          [item.id]: result.variants[0].uri,
        };
      }
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      hlsProbeMap.value = {
        ...hlsProbeMap.value,
        [item.id]: { loading: false, error: msg },
      };
      if (!automatic) showToast('error', `解析 ${streamType === 'dash' ? 'DASH' : 'HLS'} 清單失敗：${msg}`);
      return null;
    } finally {
      if (ruleInstalled) {
        await clearHlsRefererRule(ruleId);
      }
    }
  }

  function bindLiveHlsWatcher(): void {
    if (!tabUpdatedListener && chrome.tabs?.onUpdated) {
      tabUpdatedListener = (tabId, changeInfo, tab) => {
        if (typeof changeInfo.title !== 'string' && typeof changeInfo.url !== 'string') return;
        const nextTitle = tab.title || changeInfo.title || '';
        const nextUrl = tab.url || changeInfo.url || '';

        const existingTab = tabs.value.find((t) => t.id === tabId);
        if (existingTab) {
          if (nextTitle) existingTab.title = nextTitle;
          if (nextUrl) {
            existingTab.url = nextUrl;
            existingTab.domain = extractDomain(nextUrl);
          }
        }

        if (nextTitle) {
          let changedAny = false;
          const updatedItems = rawItems.value.map((item) => {
            if (
              item.sourceTabIds[0] === tabId &&
              (!nextUrl || !item.primaryTabUrl || item.primaryTabUrl === nextUrl) &&
              item.primaryTabTitle !== nextTitle
            ) {
              changedAny = true;
              return { ...item, primaryTabTitle: nextTitle };
            }
            return item;
          });
          if (changedAny) {
            rawItems.value = updatedItems;
          }
        }
      };
      chrome.tabs.onUpdated.addListener(tabUpdatedListener);
    }

    if (hlsStorageListener || !chrome.storage?.onChanged) return;
    hlsStorageListener = (changes, areaName) => {
      if (areaName === 'sync' && changes[STORAGE_KEYS.USER_SETTINGS]?.newValue) {
        void (async () => {
          const nextSettings = await getUserSettings();
          const locationMatchesPrevDefault =
            JSON.stringify(locationConfig.value) === JSON.stringify(globalDefaultLocation.value);
          const renameMatchesPrevDefault =
            JSON.stringify(renameConfig.value) === JSON.stringify(globalDefaultRename.value);

          globalDefaultLocation.value = structuredClone(nextSettings.defaultLocation);
          globalDefaultRename.value = structuredClone(nextSettings.defaultRename);

          if (locationMatchesPrevDefault) {
            locationConfig.value = structuredClone(nextSettings.defaultLocation);
          }
          if (renameMatchesPrevDefault) {
            renameConfig.value = structuredClone(nextSettings.defaultRename);
          }
        })();
        return;
      }

      if (areaName !== 'session') return;
      const changed = changes[STORAGE_KEYS.HLS_STREAM_CACHE]?.newValue as
        | Record<string, CapturedHlsStream[]>
        | undefined;
      if (!changed || typeof changed !== 'object') return;

      const relevantTabIds = new Set<number>(scannedTabIds.value);
      if (relevantTabIds.size === 0 && activeTab.value) {
        relevantTabIds.add(activeTab.value.id);
      }
      if (relevantTabIds.size === 0) return;

      void (async () => {
        const liveTabMap = new Map<number, chrome.tabs.Tab>();
        if (typeof chrome.tabs?.get === 'function') {
          await Promise.all(
            Array.from(relevantTabIds).map(async (tabId) => {
              const capturedList = changed[String(tabId)];
              if (!Array.isArray(capturedList) || capturedList.length === 0) return;
              try {
                const liveTab = await chrome.tabs.get(tabId);
                if (liveTab) {
                  liveTabMap.set(tabId, liveTab);
                  const existingTab = tabs.value.find((t) => t.id === tabId);
                  if (existingTab) {
                    if (liveTab.title) existingTab.title = liveTab.title;
                    if (liveTab.url) {
                      existingTab.url = liveTab.url;
                      existingTab.domain = extractDomain(liveTab.url);
                    }
                  }
                }
              } catch {
                // tab may have been closed
              }
            })
          );
        }

        const byUrl = new Map(rawItems.value.map((item) => [item.url, item]));
        let updated = false;
        const newItems: MediaItem[] = [];

        for (const tabId of relevantTabIds) {
          const capturedList = changed[String(tabId)];
          if (!Array.isArray(capturedList) || capturedList.length === 0) continue;

          const liveTab = liveTabMap.get(tabId);
          const tabMeta = scannedTabLookup.value.get(tabId);
          const tabRecord = tabs.value.find((t) => t.id === tabId);
          const resolvedTabTitle =
            liveTab?.title || tabRecord?.title || tabMeta?.title || `Tab ${tabId}`;
          const resolvedTabUrl = liveTab?.url || tabRecord?.url || '';
          const preview = streamPreview(
            rawItems.value.filter((item) => item.sourceTabIds.includes(tabId))
          );

          for (const stream of capturedList) {
            if (!stream?.url) continue;
            const existing = byUrl.get(stream.url);
            if (existing) {
              if (!existing.sourceTabIds.includes(tabId)) {
                existing.sourceTabIds.push(tabId);
                updated = true;
              }
              if (getStreamType(existing) === 'hls' && existing.sourceTag !== 'webrequest-hls') {
                existing.sourceTag = 'webrequest-hls';
                updated = true;
              }
              if (
                liveTab?.title &&
                existing.sourceTabIds[0] === tabId &&
                (!resolvedTabUrl || !existing.primaryTabUrl || existing.primaryTabUrl === resolvedTabUrl) &&
                existing.primaryTabTitle !== liveTab.title
              ) {
                existing.primaryTabTitle = liveTab.title;
                updated = true;
              }
              continue;
            }
            const streamType =
              stream.streamType ?? detectStreamType(stream.url, stream.mimeType) ?? 'hls';
            const defaultExt = streamType === 'dash' ? 'mpd' : 'm3u8';
            const defaultMime =
              streamType === 'dash' ? 'application/dash+xml' : 'application/vnd.apple.mpegurl';
            const { filename, ext } = extractFilenameAndExt(stream.url, stream.mimeType);
            const captured: MediaItem = {
              id: hashString(stream.url),
              url: stream.url,
              type: 'video',
              ext: ext || defaultExt,
              mimeType: stream.mimeType || defaultMime,
              originalFilename: filename,
              ...preview,
              sourceTabIds: [tabId],
              primaryTabTitle: resolvedTabTitle,
              primaryTabUrl: resolvedTabUrl || stream.initiator || '',
              domain: extractDomain(stream.url),
              sourceTag: streamType === 'dash' ? 'webrequest-dash' : 'webrequest-hls',
              streamType,
              hlsReferer: resolveStreamReferer(resolvedTabUrl || undefined, stream.initiator),
              restricted: false,
            };
            newItems.push(captured);
            byUrl.set(stream.url, captured);
          }
        }

        if (updated || newItems.length) rawItems.value = [...newItems, ...rawItems.value];
        if (newItems.length > 0) {
          const visible = newItems.filter((item) => !parents.value.has(item.id));
          if (!visible.length) return;
          const hasHls = visible.some((i) => i.streamType === 'hls');
          const hasDash = visible.some((i) => i.streamType === 'dash');
          const label = hasHls && hasDash ? 'HLS / DASH' : hasDash ? 'DASH' : 'HLS';
          showToast('ok', `偵測到 ${visible.length} 個新的 ${label} 串流（可直接合併下載）`);
        }
      })();
    };
    chrome.storage.onChanged.addListener(hlsStorageListener);
  }

  function unbindLiveHlsWatcher(): void {
    if (hlsStorageListener && chrome.storage?.onChanged) {
      chrome.storage.onChanged.removeListener(hlsStorageListener);
      hlsStorageListener = null;
    }
    if (tabUpdatedListener && chrome.tabs?.onUpdated) {
      chrome.tabs.onUpdated.removeListener(tabUpdatedListener);
      tabUpdatedListener = null;
    }
  }

  function buildHlsEnqueueInput(
    item: MediaItem,
    targetRelativePath: string,
    opts?: { saveAs?: boolean; localDirHandle?: FileSystemDirectoryHandle | null }
  ) {
    return {
      mediaId: item.id,
      url: item.url,
      targetRelativePath,
      conflictAction: locationConfig.value.conflictAction,
      sourceTabId: item.sourceTabIds[0],
      streamType: getStreamType(item) ?? ('hls' as const),
      outputContainer: getStreamOutputContainer(item),
      hlsReferer: item.hlsReferer || item.primaryTabUrl,
      variantUri: selectedHlsVariant.value[item.id],
      saveAs: opts?.saveAs,
      localDirHandle: opts?.localDirHandle,
    };
  }

  async function downloadSingleItem(item: MediaItem, saveAs = false): Promise<void> {
    if (item.restricted) {
      showToast('error', item.restrictionReason || '此媒體暫不支援直接下載');
      return;
    }

    const singlePlan = buildBatchRenamePlan(
      [item],
      renameConfig.value,
      locationConfig.value,
      manualOverrides.value
    );
    const targetPath = singlePlan.entries[0]?.targetRelativePath || `${item.originalFilename}.mp4`;

    // Frontend HLS / DASH download + MP4/WebM remux path
    const streamType = getStreamType(item);
    if (streamType) {
      const downloadStore = useDownloadStore();
      const task = downloadStore.enqueueHlsDownload(
        buildHlsEnqueueInput(item, targetPath, {
          saveAs,
          localDirHandle: downloadMode.value === 'local_fs' ? localDirHandle.value : null,
        })
      );
      if (locationConfig.value.subdir.trim()) {
        recentSubdirs.value = await recordRecentSubdir(locationConfig.value.subdir);
      }
      const label = streamType === 'dash' ? 'DASH' : 'HLS';
      showToast('ok', `已排入 ${label} 合併下載：${task.targetRelativePath}（可在「進度」檢視）`);
      return;
    }

    const next = new Set(downloadingIds.value);
    next.add(item.id);
    downloadingIds.value = next;

    try {
      await sendRuntimeMessage<{ downloadId: number }>({
        type: 'DOWNLOAD_SINGLE',
        payload: {
          url: item.url,
          filename: targetPath,
          conflictAction: locationConfig.value.conflictAction,
          saveAs,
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
    if (groupingSelection.value) return false;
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

    const regularItems: BatchDownloadItemInput[] = [];
    const hlsTargets: Array<{ item: MediaItem; targetRelativePath: string }> = [];

    targets.forEach((item, idx) => {
      const targetRelativePath = plan.entries[idx].targetRelativePath;
      if (isHlsMediaItem(item)) {
        hlsTargets.push({ item, targetRelativePath });
      } else {
        regularItems.push({
          mediaId: item.id,
          url: item.url,
          sourceTabId: item.sourceTabIds[0],
          targetRelativePath,
          conflictAction: locationConfig.value.conflictAction,
        });
      }
    });

    isStartingBatch.value = true;
    try {
      const downloadStore = useDownloadStore();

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

        if (hlsTargets.length > 0) {
          downloadStore.enqueueHlsBatch(
            hlsTargets.map(({ item, targetRelativePath }) =>
              buildHlsEnqueueInput(item, targetRelativePath, { localDirHandle: dirHandle })
            )
          );
        }

        if (regularItems.length > 0) {
          const settings = await getUserSettings();
          const limit = Math.max(1, Math.min(10, settings.concurrency || 3));
          localFsProgress.value = {
            active: true,
            completed: 0,
            failed: 0,
            total: regularItems.length,
            currentFile: '',
          };

          let cursor = 0;
          const worker = async (): Promise<void> => {
            while (cursor < regularItems.length) {
              const current = regularItems[cursor++];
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

          await Promise.all(Array.from({ length: Math.min(limit, regularItems.length) }, worker));
          const { completed, failed } = localFsProgress.value;
          localFsProgress.value.active = false;
          showToast(
            failed > 0 ? 'error' : 'ok',
            failed > 0
              ? `本機資料夾寫入完成：成功 ${completed}、失敗 ${failed}`
              : `已將 ${completed} 個檔案寫入「${dirHandle.name}」${hlsTargets.length > 0 ? `，並排入 ${hlsTargets.length} 個串流合併任務` : ''}`
          );
        } else if (hlsTargets.length > 0) {
          showToast('ok', `已排入 ${hlsTargets.length} 個串流合併寫入至「${dirHandle.name}」`);
        }

        return hlsTargets.length > 0;
      }

      if (hlsTargets.length > 0) {
        downloadStore.enqueueHlsBatch(
          hlsTargets.map(({ item, targetRelativePath }) =>
            buildHlsEnqueueInput(item, targetRelativePath)
          )
        );
      }

      if (regularItems.length > 0) {
        await sendRuntimeMessage({
          type: 'START_BATCH_DOWNLOAD',
          payload: {
            items: regularItems,
            subdir: locationConfig.value.subdir,
          },
        });
      }

      if (locationConfig.value.subdir.trim()) {
        recentSubdirs.value = await recordRecentSubdir(locationConfig.value.subdir);
      }
      const hasHlsTarget = hlsTargets.some(({ item }) => getStreamType(item) === 'hls');
      const hasDashTarget = hlsTargets.some(({ item }) => getStreamType(item) === 'dash');
      const streamLabel = hasHlsTarget && hasDashTarget ? '串流' : hasDashTarget ? 'DASH' : 'HLS';
      showToast(
        'ok',
        hlsTargets.length > 0 && regularItems.length > 0
          ? `已排入 ${regularItems.length} 個檔案與 ${hlsTargets.length} 個 ${streamLabel} 合併任務`
          : hlsTargets.length > 0
            ? `已排入 ${hlsTargets.length} 個 ${streamLabel} 合併下載任務`
            : `已排入 ${regularItems.length} 個下載項目`
      );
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
    rawItems,
    items,
    tabs,
    scanMode,
    allWindows,
    selectedTabIds,
    scannedTabIds,
    skippedTabs,
    isScanning,
    scanError,
    scanProgress,
    includeBackgroundImages,
    includeIframes,
    wakeDiscardedTabs,
    filter,
    viewMode,
    selectedMediaIds,
    locationConfig,
    renameConfig,
    manualOverrides,
    recentSubdirs,
    filterPresets,
    downloadMode,
    localFsSupported,
    localDirName,
    localFsProgress,
    isStartingBatch,
    groupingSelection,
    downloadingIds,
    statusToast,
    hlsProbeMap,
    selectedHlsVariant,
    filteredItems,
    filterErrors,
    extensionCounts,
    domainCounts,
    imageCount,
    videoCount,
    activeTab,
    retryableSkippedTabs,
    scannedTabLookup,
    selectedItems,
    batchTargetItems,
    renamePlan,
    isSubdirOverridden,
    hasActiveFilter,
    initPreferences,
    saveCurrentAsPreset,
    chooseLocalDirectory,
    clearLocalDirectory,
    resetLocationToGlobalDefault,
    setManualOverride,
    clearManualOverrides,
    loadCachedScan,
    refreshTabs,
    setWakeDiscardedTabs,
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
    inspectHlsVariants,
    setSelectedHlsVariant,
    getStreamType,
    getStreamOutputContainer,
    bindLiveHlsWatcher,
    unbindLiveHlsWatcher,
    downloadSingleItem,
    startBatchDownload,
  };
});
