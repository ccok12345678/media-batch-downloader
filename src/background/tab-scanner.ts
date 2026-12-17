import { streamPreview } from '../shared/video-preview';
import type {
  ExtractedRawMedia,
  MediaItem,
  ScannableTab,
  ScanTabsResult,
  SkippedTabInfo,
} from '../shared/types';
import {
  checkTabScannable,
  detectStreamType,
  extractDomain,
  extractFilenameAndExt,
  hashString,
  normalizeUrl,
  resolveStreamReferer,
} from '../shared/url-utils';
import { getUserSettings, saveLastScanResult, STORAGE_KEYS } from '../shared/storage';
import { EXTRACTOR_VERSION } from '../content/media-extractor';
import { getCapturedHlsStreamsForTab } from './hls-sniffer';

export const DEFAULT_SCAN_CONCURRENCY = 6;
export const DEFAULT_PER_DOMAIN_CONCURRENCY = 3;
export const DEFAULT_WAKE_DISCARDED_CONCURRENCY = 2;
export const DEFAULT_TAB_TIMEOUT_MS = 15_000;
export const DEFAULT_WAKE_TIMEOUT_MS = 20_000;
export const TAB_CACHE_TTL_MS = 60_000;
const LOADING_EMPTY_RETRY_DELAY_MS = 700;
const DEFAULT_WAKE_SETTLE_DELAY_MS = 300;
const MAX_CACHED_TABS = 30;
const MAX_CACHED_ITEMS_PER_TAB = 500;
const MAX_CACHED_URL_LENGTH = 8192;
const REINJECT_SENTINEL = '__REINJECT_REQUIRED__';

interface TabScanCacheEntry {
  url: string;
  optionsKey: string;
  scannedAt: number;
  rawItems: ExtractedRawMedia[];
}

type TabScanCacheMap = Record<string, TabScanCacheEntry>;
type InjectedTabMap = Record<string, string>;

export interface ScanTabsOptions {
  tabIds?: number[];
  includeBackgroundImages?: boolean;
  includeSvg?: boolean;
  includeIframes?: boolean;
  wakeDiscardedTabs?: boolean;
  forceRefresh?: boolean;
  concurrency?: number;
  perDomainConcurrency?: number;
  wakeDiscardedConcurrency?: number;
  timeoutMs?: number;
  wakeTimeoutMs?: number;
  wakeSettleDelayMs?: number;
  retryOnTimeout?: boolean;
  signal?: AbortSignal;
  onStart?: (info: { totalTabs: number; skippedTabs: SkippedTabInfo[] }) => void;
  onTabResult?: (info: {
    completedTabs: number;
    totalTabs: number;
    tab: chrome.tabs.Tab;
    tabItems: MediaItem[];
    fromCache: boolean;
  }) => void;
  onTabSkipped?: (info: {
    completedTabs: number;
    totalTabs: number;
    skipped: SkippedTabInfo;
  }) => void;
}

export interface ScanTabsDetailedResult extends ScanTabsResult {
  cachedHits: number;
}

class ScanTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScanTimeoutError';
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, errorMessage: string): Promise<T> {
  if (ms <= 0) return promise;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => reject(new ScanTimeoutError(errorMessage)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId !== undefined) clearTimeout(timerId);
  });
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readSessionMap<T>(key: string): Promise<Record<string, T>> {
  try {
    if (!chrome.storage?.session) return {};
    const result = await chrome.storage.session.get(key);
    const val = result[key];
    return val && typeof val === 'object' ? (val as Record<string, T>) : {};
  } catch {
    return {};
  }
}

async function writeSessionMap<T>(key: string, data: Record<string, T>): Promise<void> {
  try {
    if (!chrome.storage?.session) return;
    await chrome.storage.session.set({ [key]: data });
  } catch (err) {
    console.warn(`[tab-scanner] Failed to persist session map ${key}:`, err);
  }
}

export async function invalidateTabScanState(tabId: number): Promise<void> {
  const idKey = String(tabId);
  const [cache, injected] = await Promise.all([
    readSessionMap<TabScanCacheEntry>(STORAGE_KEYS.TAB_SCAN_CACHE),
    readSessionMap<string>(STORAGE_KEYS.INJECTED_TABS),
  ]);

  const writes: Promise<void>[] = [];
  if (idKey in cache) {
    delete cache[idKey];
    writes.push(writeSessionMap(STORAGE_KEYS.TAB_SCAN_CACHE, cache));
  }
  if (idKey in injected) {
    delete injected[idKey];
    writes.push(writeSessionMap(STORAGE_KEYS.INJECTED_TABS, injected));
  }
  if (writes.length > 0) {
    await Promise.all(writes);
  }
}

function pruneTabScanCache(cache: TabScanCacheMap, now: number): TabScanCacheMap {
  const entries = Object.entries(cache)
    .filter(([, entry]) => entry && now - entry.scannedAt < TAB_CACHE_TTL_MS)
    .sort((a, b) => b[1].scannedAt - a[1].scannedAt)
    .slice(0, MAX_CACHED_TABS);

  const pruned: TabScanCacheMap = {};
  for (const [k, v] of entries) {
    pruned[k] = v;
  }
  return pruned;
}

function isCacheableRawList(rawItems: ExtractedRawMedia[]): boolean {
  if (rawItems.length > MAX_CACHED_ITEMS_PER_TAB) return false;
  for (let i = 0; i < rawItems.length; i++) {
    if (rawItems[i].url.length > MAX_CACHED_URL_LENGTH) return false;
  }
  return true;
}

function isTabFrozen(tab: chrome.tabs.Tab): boolean {
  return Boolean((tab as chrome.tabs.Tab & { frozen?: boolean }).frozen);
}

/**
 * Interleave tabs round-robin by hostname so different origins run concurrently
 * rather than queueing dozens of same-origin tabs back-to-back on one renderer.
 */
function interleaveTabsByDomain(tabs: chrome.tabs.Tab[]): chrome.tabs.Tab[] {
  const buckets = new Map<string, chrome.tabs.Tab[]>();
  for (const tab of tabs) {
    const key = tab.url ? extractDomain(tab.url) : '__none__';
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(tab);
  }

  const ordered: chrome.tabs.Tab[] = [];
  const queues = Array.from(buckets.values());
  let remaining = tabs.length;
  while (remaining > 0) {
    for (const q of queues) {
      const next = q.shift();
      if (next) {
        ordered.push(next);
        remaining--;
      }
    }
  }
  return ordered;
}

export async function listScannableTabs(
  allWindows = false,
  wakeDiscardedTabs = false
): Promise<ScannableTab[]> {
  const queryInfo: chrome.tabs.QueryInfo = allWindows ? {} : { currentWindow: true };
  const tabs = await chrome.tabs.query(queryInfo);

  const result: ScannableTab[] = [];
  for (const tab of tabs) {
    if (typeof tab.id !== 'number') continue;
    const url = tab.url || tab.pendingUrl || '';
    const discarded = Boolean(tab.discarded);
    const frozen = isTabFrozen(tab);
    const urlCheck = checkTabScannable(url);
    const check =
      discarded && !wakeDiscardedTabs
        ? urlCheck.scannable
          ? {
              scannable: false,
              reason: '分頁已休眠（記憶體節省模式），請先點擊喚醒或開啟「喚醒休眠」',
            }
          : urlCheck
        : urlCheck;
    result.push({
      id: tab.id,
      windowId: tab.windowId,
      title: tab.title || url || `Tab #${tab.id}`,
      url,
      domain: url ? extractDomain(url) : '',
      favIconUrl: tab.favIconUrl,
      active: Boolean(tab.active),
      discarded,
      frozen,
      scannable: check.scannable,
      unscannableReason: check.reason,
    });
  }
  return result;
}

export function mergeTabItemsIntoMap(
  merged: Map<string, MediaItem>,
  tab: chrome.tabs.Tab,
  rawItems: ExtractedRawMedia[]
): MediaItem[] {
  const tabId = tab.id;
  if (typeof tabId !== 'number') return [];
  const tabTitle = tab.title || tab.url || `Tab ${tabId}`;
  const tabUrl = tab.url || '';
  const tabOutput: MediaItem[] = [];
  const seenInTab = new Map<string, MediaItem>();

  for (const raw of rawItems) {
    const normalized = raw.normalized ? raw.url : normalizeUrl(raw.url);

    let tabEntry = seenInTab.get(normalized);
    const existing = merged.get(normalized);

    if (existing) {
      if (!existing.sourceTabIds.includes(tabId)) {
        existing.sourceTabIds.push(tabId);
      }
      if ((raw.width ?? 0) > (existing.width ?? 0)) existing.width = raw.width;
      if ((raw.height ?? 0) > (existing.height ?? 0)) existing.height = raw.height;
      if (!existing.previewUrl && raw.previewUrl) existing.previewUrl = raw.previewUrl;
      if (!existing.mimeType && raw.mimeType) existing.mimeType = raw.mimeType;
      if (raw.streamType) existing.streamType = raw.streamType;
      if (raw.sourceTag === 'webrequest-hls') existing.sourceTag = raw.sourceTag;
      if (!existing.hlsReferer && raw.hlsReferer) existing.hlsReferer = raw.hlsReferer;

      if (!tabEntry) {
        tabEntry = { ...existing, sourceTabIds: [...existing.sourceTabIds] };
        seenInTab.set(normalized, tabEntry);
        tabOutput.push(tabEntry);
      }
      continue;
    }

    const { filename, ext: rawExt } = extractFilenameAndExt(normalized, raw.mimeType);
    const streamType = raw.streamType ?? detectStreamType(normalized, raw.mimeType);
    const isStream = Boolean(streamType);
    const defaultExt = streamType === 'dash' ? 'mpd' : streamType === 'hls' ? 'm3u8' : '';
    const defaultMime =
      streamType === 'dash'
        ? 'application/dash+xml'
        : streamType === 'hls'
          ? 'application/vnd.apple.mpegurl'
          : undefined;
    const ext = rawExt || defaultExt;
    const item: MediaItem = {
      id: hashString(normalized),
      url: normalized,
      type: isStream ? 'video' : raw.type,
      ext,
      mimeType: raw.mimeType ?? defaultMime,
      originalFilename: filename,
      width: raw.width,
      height: raw.height,
      sourceTabIds: [tabId],
      primaryTabTitle: tabTitle,
      primaryTabUrl: tabUrl,
      domain: extractDomain(normalized),
      previewUrl: raw.previewUrl ?? (raw.type === 'image' ? normalized : undefined),
      sourceTag: raw.sourceTag,
      streamType,
      hlsReferer: isStream ? raw.hlsReferer || tabUrl : undefined,
      restricted: isStream ? false : raw.restricted,
      restrictionReason: isStream ? undefined : raw.restrictionReason,
    };
    merged.set(normalized, item);
    seenInTab.set(normalized, item);
    tabOutput.push(item);
  }

  return tabOutput;
}

export function mergeExtractedMedia(
  tabEntries: Array<{ tab: chrome.tabs.Tab; rawItems: ExtractedRawMedia[] }>
): MediaItem[] {
  const merged = new Map<string, MediaItem>();
  for (const { tab, rawItems } of tabEntries) {
    mergeTabItemsIntoMap(merged, tab, rawItems);
  }
  return Array.from(merged.values());
}

/**
 * Invoked synchronously inside a tab when content/media-extractor.js has already
 * been injected previously, avoiding re-loading & re-parsing the bundle.
 */
function invokeCachedExtractor(
  opts: { includeBackgroundImages: boolean; includeSvg: boolean },
  expectedVersion: number,
  sentinel: string
): ExtractedRawMedia[] | string {
  const ext = (
    globalThis as {
      __mediaBatchExtractor?: {
        EXTRACTOR_VERSION?: number;
        runMediaExtraction?: (o: typeof opts) => ExtractedRawMedia[];
      };
    }
  ).__mediaBatchExtractor;

  if (
    ext &&
    ext.EXTRACTOR_VERSION === expectedVersion &&
    typeof ext.runMediaExtraction === 'function'
  ) {
    return ext.runMediaExtraction(opts);
  }
  return sentinel;
}

function setOneShotExtractOptions(opts: {
  includeBackgroundImages: boolean;
  includeSvg: boolean;
}): void {
  (globalThis as { __mediaBatchOptions?: typeof opts }).__mediaBatchOptions = opts;
}

async function executeTabExtractionOnce(params: {
  tabId: number;
  allFrames: boolean;
  extractOpts: { includeBackgroundImages: boolean; includeSvg: boolean };
  preferReuse: boolean;
  timeoutMs: number;
}): Promise<ExtractedRawMedia[]> {
  const { tabId, allFrames, extractOpts, preferReuse, timeoutMs } = params;
  const target: chrome.scripting.InjectionTarget = { tabId, allFrames };
  const timeoutLabel = `掃描逾時（超過 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒未回應）`;

  // Fast path: reuse already-injected synchronous extractor in 1 lightweight IPC call
  if (preferReuse) {
    const reuseResults = await withTimeout(
      chrome.scripting.executeScript({
        target,
        injectImmediately: true,
        func: invokeCachedExtractor,
        args: [extractOpts, EXTRACTOR_VERSION, REINJECT_SENTINEL],
      }),
      timeoutMs,
      timeoutLabel
    );

    const needsReinject =
      reuseResults.length === 0 ||
      reuseResults.some((frame) => frame.result === REINJECT_SENTINEL);

    if (!needsReinject) {
      const items: ExtractedRawMedia[] = [];
      for (const frame of reuseResults) {
        if (Array.isArray(frame.result)) {
          items.push(...(frame.result as ExtractedRawMedia[]));
        }
      }
      return items;
    }
  }

  // Only pass one-shot options when non-default; default (bg=true, svg=false) needs just 1 IPC call
  const isDefaultOpts =
    extractOpts.includeBackgroundImages === true && extractOpts.includeSvg === false;
  if (!isDefaultOpts) {
    await withTimeout(
      chrome.scripting.executeScript({
        target,
        injectImmediately: true,
        func: setOneShotExtractOptions,
        args: [extractOpts],
      }),
      timeoutMs,
      timeoutLabel
    );
  }

  // First-time synchronous file injection (injectImmediately avoids waiting for document_idle)
  const injections = await withTimeout(
    chrome.scripting.executeScript({
      target,
      injectImmediately: true,
      files: ['content/media-extractor.js'],
    }),
    timeoutMs,
    timeoutLabel
  );

  const rawItems: ExtractedRawMedia[] = [];
  for (const frame of injections) {
    if (Array.isArray(frame.result)) {
      rawItems.push(...(frame.result as ExtractedRawMedia[]));
    }
  }
  return rawItems;
}

async function wakeDiscardedTabInBackground(
  tab: chrome.tabs.Tab,
  timeoutMs: number,
  settleDelayMs: number,
  signal?: AbortSignal
): Promise<chrome.tabs.Tab> {
  const tabId = tab.id as number;
  const tabUrl = tab.url || tab.pendingUrl || '';

  if (signal?.aborted) {
    return tab;
  }

  const wokenTab = await new Promise<chrome.tabs.Tab>((resolve, reject) => {
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timerId !== undefined) {
        clearTimeout(timerId);
        timerId = undefined;
      }
      chrome.tabs.onUpdated?.removeListener(handleUpdated);
      chrome.tabs.onRemoved?.removeListener(handleRemoved);
      signal?.removeEventListener('abort', handleAbort);
    };

    const finishResolve = (resolvedTab: chrome.tabs.Tab): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(resolvedTab);
    };

    const finishReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const handleUpdated = (
      updatedTabId: number,
      changeInfo: chrome.tabs.OnUpdatedInfo,
      updatedTab: chrome.tabs.Tab
    ): void => {
      if (updatedTabId !== tabId) return;
      if (changeInfo.status === 'complete' && !updatedTab.discarded) {
        finishResolve(updatedTab);
      } else if (changeInfo.discarded === false && updatedTab.status === 'complete') {
        finishResolve(updatedTab);
      }
    };

    const handleRemoved = (removedTabId: number): void => {
      if (removedTabId !== tabId) return;
      finishReject(new Error('分頁在喚醒過程中已關閉'));
    };

    const handleAbort = (): void => {
      finishReject(new Error('掃描已取消'));
    };

    chrome.tabs.onUpdated?.addListener(handleUpdated);
    chrome.tabs.onRemoved?.addListener(handleRemoved);
    signal?.addEventListener('abort', handleAbort, { once: true });

    if (timeoutMs > 0) {
      const secs = Math.max(1, Math.round(timeoutMs / 1000));
      timerId = setTimeout(() => {
        finishReject(new ScanTimeoutError(`背景喚醒休眠分頁逾時（超過 ${secs} 秒）`));
      }, timeoutMs);
    }

    void (async () => {
      try {
        let needsUrlFallback = false;
        if (typeof chrome.tabs.reload === 'function') {
          try {
            await chrome.tabs.reload(tabId);
          } catch {
            needsUrlFallback = true;
          }
        } else {
          needsUrlFallback = true;
        }

        if (settled) return;

        if (typeof chrome.tabs.get === 'function') {
          try {
            const current = await chrome.tabs.get(tabId);
            if (settled) return;
            if (!current.discarded && current.status === 'complete') {
              finishResolve(current);
              return;
            }
            if (current.discarded && current.status !== 'loading') {
              needsUrlFallback = true;
            }
          } catch {
            finishReject(new Error('分頁在喚醒過程中已關閉'));
            return;
          }
        }

        if (needsUrlFallback) {
          if (tabUrl && typeof chrome.tabs.update === 'function') {
            const updated = await chrome.tabs.update(tabId, { url: tabUrl });
            if (settled) return;
            if (updated && !updated.discarded && updated.status === 'complete') {
              finishResolve(updated);
              return;
            }
          } else {
            finishReject(new Error('無法在背景喚醒此休眠分頁'));
            return;
          }
        }

        if (!chrome.tabs.onUpdated && typeof chrome.tabs.get === 'function') {
          const latest = await chrome.tabs.get(tabId);
          finishResolve(latest);
        }
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });

  if (settleDelayMs > 0 && !signal?.aborted) {
    await delay(settleDelayMs, signal);
  }

  return wokenTab;
}

async function reDiscardTabSafely(tabId: number): Promise<void> {
  if (typeof chrome.tabs.discard !== 'function') return;
  try {
    if (typeof chrome.tabs.get === 'function') {
      const current = await chrome.tabs.get(tabId);
      if (current.active || current.discarded) {
        return;
      }
    }
    await chrome.tabs.discard(tabId);
  } catch (err) {
    console.warn(`[tab-scanner] Failed to re-discard tab ${tabId}:`, err);
  }
}

async function executeTabExtractionWithResilience(params: {
  tab: chrome.tabs.Tab;
  allFrames: boolean;
  extractOpts: { includeBackgroundImages: boolean; includeSvg: boolean };
  preferReuse: boolean;
  timeoutMs: number;
  retryOnTimeout: boolean;
  retryOnEmptyAfterWake?: boolean;
  signal?: AbortSignal;
}): Promise<ExtractedRawMedia[]> {
  const {
    tab,
    allFrames,
    extractOpts,
    preferReuse,
    timeoutMs,
    retryOnTimeout,
    retryOnEmptyAfterWake,
    signal,
  } = params;
  const tabId = tab.id as number;

  try {
    let rawItems = await executeTabExtractionOnce({
      tabId,
      allFrames,
      extractOpts,
      preferReuse,
      timeoutMs,
    });

    // If tab was still loading or just woken from sleep and returned 0 items, wait briefly and re-check once
    if (
      rawItems.length === 0 &&
      (tab.status === 'loading' || retryOnEmptyAfterWake) &&
      !signal?.aborted
    ) {
      await delay(LOADING_EMPTY_RETRY_DELAY_MS, signal);
      if (!signal?.aborted) {
        rawItems = await executeTabExtractionOnce({
          tabId,
          allFrames,
          extractOpts,
          preferReuse: true,
          timeoutMs,
        });
      }
    }

    return rawItems;
  } catch (err) {
    if (!retryOnTimeout || !(err instanceof ScanTimeoutError) || signal?.aborted) {
      throw err;
    }

    // Automatic lightweight fallback retry: skip CSS background & iframes to rescue primary media
    return executeTabExtractionOnce({
      tabId,
      allFrames: false,
      extractOpts: { includeBackgroundImages: false, includeSvg: false },
      preferReuse: false,
      timeoutMs,
    });
  }
}

async function resolveTargetTabs(tabIds?: number[]): Promise<chrome.tabs.Tab[]> {
  if (!tabIds || tabIds.length === 0) {
    return chrome.tabs.query({ active: true, currentWindow: true });
  }

  const uniqueIds = Array.from(new Set(tabIds));
  const allTabs = await chrome.tabs.query({});
  const tabById = new Map<number, chrome.tabs.Tab>();
  for (const tab of allTabs) {
    if (typeof tab.id === 'number') {
      tabById.set(tab.id, tab);
    }
  }

  const resolved: chrome.tabs.Tab[] = [];
  for (const id of uniqueIds) {
    const found = tabById.get(id);
    if (found) resolved.push(found);
  }
  return resolved;
}

export async function scanTabs(options: ScanTabsOptions = {}): Promise<ScanTabsDetailedResult> {
  const [settings, targetTabs, sessionCache, injectedTabs] = await Promise.all([
    getUserSettings(),
    resolveTargetTabs(options.tabIds),
    readSessionMap<TabScanCacheEntry>(STORAGE_KEYS.TAB_SCAN_CACHE),
    readSessionMap<string>(STORAGE_KEYS.INJECTED_TABS),
  ]);

  const extractOpts = {
    includeBackgroundImages:
      options.includeBackgroundImages ?? settings.scanPreferences.includeBackgroundImages,
    includeSvg: options.includeSvg ?? settings.scanPreferences.includeSvg,
  };
  const includeIframes = options.includeIframes ?? settings.scanPreferences.includeIframes;
  const wakeDiscardedTabs =
    options.wakeDiscardedTabs ?? settings.scanPreferences.wakeDiscardedTabs;
  const forceRefresh = Boolean(options.forceRefresh);
  const concurrency = Math.max(1, Math.min(12, options.concurrency ?? DEFAULT_SCAN_CONCURRENCY));
  const perDomainConcurrency = Math.max(
    1,
    Math.min(concurrency, options.perDomainConcurrency ?? DEFAULT_PER_DOMAIN_CONCURRENCY)
  );
  const wakeDiscardedConcurrency = Math.max(
    1,
    Math.min(
      concurrency,
      options.wakeDiscardedConcurrency ?? DEFAULT_WAKE_DISCARDED_CONCURRENCY
    )
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_TAB_TIMEOUT_MS;
  const wakeTimeoutMs = options.wakeTimeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS;
  const wakeSettleDelayMs = options.wakeSettleDelayMs ?? DEFAULT_WAKE_SETTLE_DELAY_MS;
  const retryOnTimeout = options.retryOnTimeout ?? true;
  const optionsKey = `${EXTRACTOR_VERSION}:${extractOpts.includeBackgroundImages ? 1 : 0}:${extractOpts.includeSvg ? 1 : 0}:${includeIframes ? 1 : 0}`;

  const skippedTabs: SkippedTabInfo[] = [];
  const validTabs: chrome.tabs.Tab[] = [];

  for (const tab of targetTabs) {
    if (typeof tab.id !== 'number') continue;
    const tabUrl = tab.url || tab.pendingUrl || '';
    const check = checkTabScannable(tabUrl);
    if (!check.scannable) {
      skippedTabs.push({
        tabId: tab.id,
        title: tab.title || tabUrl || `Tab #${tab.id}`,
        reason: check.reason || '無法掃描此分頁',
        retryable: false,
      });
      continue;
    }
    if (tab.discarded && !wakeDiscardedTabs) {
      skippedTabs.push({
        tabId: tab.id,
        title: tab.title || tabUrl || `Tab #${tab.id}`,
        reason: '分頁已休眠（記憶體節省模式），請先點擊喚醒或開啟「喚醒休眠」',
        retryable: true,
      });
      continue;
    }
    validTabs.push(tab);
  }

  const totalTabs = validTabs.length;
  options.onStart?.({ totalTabs, skippedTabs: [...skippedTabs] });

  const now = Date.now();
  const nextCache: TabScanCacheMap = { ...sessionCache };
  const nextInjected: InjectedTabMap = { ...injectedTabs };
  let cacheDirty = false;
  let injectedDirty = false;

  const mergedMap = new Map<string, MediaItem>();
  const scannedTabIds: number[] = [];
  let completedTabs = 0;
  let cachedHits = 0;

  const appendCapturedHlsForTab = async (
    tabId: number,
    tabUrl: string,
    baseItems: ExtractedRawMedia[]
  ): Promise<ExtractedRawMedia[]> => {
    const captured = await getCapturedHlsStreamsForTab(tabId);
    if (captured.length === 0) return baseItems;

    const preview = streamPreview(baseItems);
    const streamRawItems: ExtractedRawMedia[] = captured.map((stream) => {
      const streamType = stream.streamType ?? detectStreamType(stream.url, stream.mimeType) ?? 'hls';
      const defaultMime =
        streamType === 'dash' ? 'application/dash+xml' : 'application/vnd.apple.mpegurl';
      return {
        url: stream.url,
        type: 'video',
        mimeType: stream.mimeType || defaultMime,
        ...preview,
        sourceTag: streamType === 'dash' ? 'webrequest-dash' : 'webrequest-hls',
        streamType,
        hlsReferer: resolveStreamReferer(tabUrl, stream.initiator),
        restricted: false,
        normalized: true,
      };
    });

    return [...baseItems, ...streamRawItems];
  };

  const processTab = async (tab: chrome.tabs.Tab): Promise<void> => {
    if (options.signal?.aborted) return;
    const tabId = tab.id as number;
    const idKey = String(tabId);
    const tabUrl = tab.url || tab.pendingUrl || '';
    const injectSignature = `${tabUrl}|${includeIframes ? '1' : '0'}`;

    // Reuse background tab cache when unchanged and within TTL (avoids waking discarded tabs redundantly)
    const cached = !forceRefresh && !tab.active ? sessionCache[idKey] : undefined;
    if (
      cached &&
      cached.url === tabUrl &&
      cached.optionsKey === optionsKey &&
      now - cached.scannedAt < TAB_CACHE_TTL_MS
    ) {
      completedTabs++;
      cachedHits++;
      scannedTabIds.push(tabId);
      const combined = await appendCapturedHlsForTab(tabId, tabUrl, cached.rawItems);
      const tabItems = mergeTabItemsIntoMap(mergedMap, tab, combined);
      options.onTabResult?.({
        completedTabs,
        totalTabs,
        tab,
        tabItems,
        fromCache: true,
      });
      return;
    }

    let wokeTab = false;
    let workingTab = tab;

    try {
      if (tab.discarded) {
        wokeTab = true;
        workingTab = await wakeDiscardedTabInBackground(
          tab,
          wakeTimeoutMs,
          wakeSettleDelayMs,
          options.signal
        );
        if (options.signal?.aborted) return;
      }

      const preferReuse = !wokeTab && injectedTabs[idKey] === injectSignature;
      const rawItems = await executeTabExtractionWithResilience({
        tab: workingTab,
        allFrames: includeIframes,
        extractOpts,
        preferReuse,
        timeoutMs,
        retryOnTimeout,
        retryOnEmptyAfterWake: wokeTab,
        signal: options.signal,
      });

      if (options.signal?.aborted) return;

      // Refresh tab metadata after extraction (covers loading tabs & SPA title hydration)
      if (typeof chrome.tabs.get === 'function') {
        try {
          const latestTab = await chrome.tabs.get(tabId);
          if (latestTab) workingTab = latestTab;
        } catch {
          // keep previously fetched tab metadata
        }
      }

      const resolvedUrl = workingTab.url || tabUrl;
      if (!wokeTab) {
        nextInjected[idKey] = injectSignature;
        injectedDirty = true;
      }

      if (isCacheableRawList(rawItems) && workingTab.status !== 'loading') {
        nextCache[idKey] = {
          url: tabUrl,
          optionsKey,
          scannedAt: Date.now(),
          rawItems,
        };
        cacheDirty = true;
      }

      const combined = await appendCapturedHlsForTab(tabId, resolvedUrl, rawItems);
      completedTabs++;
      scannedTabIds.push(tabId);
      const tabItems = mergeTabItemsIntoMap(mergedMap, workingTab, combined);
      options.onTabResult?.({
        completedTabs,
        totalTabs,
        tab: workingTab,
        tabItems,
        fromCache: false,
      });
    } catch (err) {
      if (options.signal?.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      const frozenHint =
        err instanceof ScanTimeoutError && isTabFrozen(workingTab)
          ? '分頁已被瀏覽器凍結（節能模式），請點擊該分頁喚醒後重試'
          : wokeTab
            ? `喚醒休眠分頁掃描失敗：${message}`
            : `注入掃描失敗：${message}`;
      const skipped: SkippedTabInfo = {
        tabId,
        title: workingTab.title || tabUrl || `Tab #${tabId}`,
        reason: frozenHint,
        retryable: true,
      };
      skippedTabs.push(skipped);
      completedTabs++;
      options.onTabSkipped?.({
        completedTabs,
        totalTabs,
        skipped,
      });
    } finally {
      if (wokeTab) {
        if (idKey in nextInjected) {
          delete nextInjected[idKey];
          injectedDirty = true;
        }
        await reDiscardTabSafely(tabId);
      }
    }
  };

  // Domain-aware concurrency pool: awake tabs run first while discarded tabs wake in small batches
  const awakeTabs = validTabs.filter((t) => !t.discarded);
  const discardedTabs = validTabs.filter((t) => Boolean(t.discarded));
  const pending = [
    ...interleaveTabsByDomain(awakeTabs),
    ...interleaveTabsByDomain(discardedTabs),
  ];
  const domainInFlight = new Map<string, number>();
  let discardedInFlight = 0;

  const pickNextTab = (): chrome.tabs.Tab | null => {
    for (let i = 0; i < pending.length; i++) {
      const candidate = pending[i];
      if (candidate.discarded && discardedInFlight >= wakeDiscardedConcurrency) {
        continue;
      }
      const domain = candidate.url ? extractDomain(candidate.url) : '__none__';
      const inFlightForDomain = domainInFlight.get(domain) ?? 0;
      if (inFlightForDomain < perDomainConcurrency) {
        pending.splice(i, 1);
        domainInFlight.set(domain, inFlightForDomain + 1);
        if (candidate.discarded) {
          discardedInFlight++;
        }
        return candidate;
      }
    }
    return null;
  };

  await new Promise<void>((resolveAll) => {
    let activeWorkers = 0;
    const pump = (): void => {
      if (options.signal?.aborted) {
        if (activeWorkers === 0) resolveAll();
        return;
      }
      while (activeWorkers < concurrency) {
        const next = pickNextTab();
        if (!next) break;
        activeWorkers++;
        const domain = next.url ? extractDomain(next.url) : '__none__';
        const wasDiscarded = Boolean(next.discarded);
        void processTab(next).finally(() => {
          domainInFlight.set(domain, Math.max(0, (domainInFlight.get(domain) ?? 1) - 1));
          if (wasDiscarded) {
            discardedInFlight = Math.max(0, discardedInFlight - 1);
          }
          activeWorkers--;
          if ((pending.length === 0 || options.signal?.aborted) && activeWorkers === 0) {
            resolveAll();
          } else {
            pump();
          }
        });
      }
      if ((pending.length === 0 || options.signal?.aborted) && activeWorkers === 0) {
        resolveAll();
      }
    };
    pump();
  });

  const result: ScanTabsDetailedResult = {
    items: Array.from(mergedMap.values()),
    scannedTabIds,
    skippedTabs,
    scannedAt: Date.now(),
    cachedHits,
  };

  // Persist scan cache & last result asynchronously without blocking caller
  void saveLastScanResult({
    items: result.items,
    scannedTabIds: result.scannedTabIds,
    skippedTabs: result.skippedTabs,
    scannedAt: result.scannedAt,
  });

  if (cacheDirty) {
    void writeSessionMap(STORAGE_KEYS.TAB_SCAN_CACHE, pruneTabScanCache(nextCache, Date.now()));
  }
  if (injectedDirty) {
    void writeSessionMap(STORAGE_KEYS.INJECTED_TABS, nextInjected);
  }

  return result;
}
