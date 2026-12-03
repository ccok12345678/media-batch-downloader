import type {
  ExtractedRawMedia,
  MediaItem,
  ScannableTab,
  ScanTabsResult,
} from '../shared/types';
import {
  checkTabScannable,
  extractDomain,
  extractFilenameAndExt,
  hashString,
  normalizeUrl,
} from '../shared/url-utils';
import { getUserSettings, saveLastScanResult } from '../shared/storage';

export interface ScanTabsOptions {
  tabIds?: number[];
  includeBackgroundImages?: boolean;
  includeSvg?: boolean;
}

export async function listScannableTabs(allWindows = false): Promise<ScannableTab[]> {
  const queryInfo: chrome.tabs.QueryInfo = allWindows ? {} : { currentWindow: true };
  const tabs = await chrome.tabs.query(queryInfo);

  const result: ScannableTab[] = [];
  for (const tab of tabs) {
    if (typeof tab.id !== 'number') continue;
    const url = tab.url ?? '';
    const check = checkTabScannable(url);
    result.push({
      id: tab.id,
      windowId: tab.windowId,
      title: tab.title || url || `Tab #${tab.id}`,
      url,
      domain: url ? extractDomain(url) : '',
      favIconUrl: tab.favIconUrl,
      active: Boolean(tab.active),
      scannable: check.scannable,
      unscannableReason: check.reason,
    });
  }
  return result;
}

export function mergeExtractedMedia(
  tabEntries: Array<{ tab: chrome.tabs.Tab; rawItems: ExtractedRawMedia[] }>
): MediaItem[] {
  const merged = new Map<string, MediaItem>();

  for (const { tab, rawItems } of tabEntries) {
    const tabId = tab.id;
    if (typeof tabId !== 'number') continue;
    const tabTitle = tab.title || tab.url || `Tab ${tabId}`;
    const tabUrl = tab.url || '';

    for (const raw of rawItems) {
      const normalized = normalizeUrl(raw.url);
      const existing = merged.get(normalized);
      if (existing) {
        if (!existing.sourceTabIds.includes(tabId)) {
          existing.sourceTabIds.push(tabId);
        }
        if ((raw.width ?? 0) > (existing.width ?? 0)) existing.width = raw.width;
        if ((raw.height ?? 0) > (existing.height ?? 0)) existing.height = raw.height;
        if (!existing.previewUrl && raw.previewUrl) existing.previewUrl = raw.previewUrl;
        if (!existing.mimeType && raw.mimeType) existing.mimeType = raw.mimeType;
        continue;
      }

      const { filename, ext } = extractFilenameAndExt(normalized, raw.mimeType);
      merged.set(normalized, {
        id: hashString(normalized),
        url: normalized,
        type: raw.type,
        ext,
        mimeType: raw.mimeType,
        originalFilename: filename,
        width: raw.width,
        height: raw.height,
        sourceTabIds: [tabId],
        primaryTabTitle: tabTitle,
        primaryTabUrl: tabUrl,
        domain: extractDomain(normalized),
        previewUrl: raw.previewUrl ?? (raw.type === 'image' ? normalized : undefined),
        sourceTag: raw.sourceTag,
        restricted: raw.restricted,
        restrictionReason: raw.restrictionReason,
      });
    }
  }

  return Array.from(merged.values());
}

export async function scanTabs(options: ScanTabsOptions = {}): Promise<ScanTabsResult> {
  const settings = await getUserSettings();
  const extractOpts = {
    includeBackgroundImages:
      options.includeBackgroundImages ?? settings.scanPreferences.includeBackgroundImages,
    includeSvg: options.includeSvg ?? settings.scanPreferences.includeSvg,
  };

  let targetTabs: chrome.tabs.Tab[] = [];

  if (options.tabIds && options.tabIds.length > 0) {
    const uniqueIds = Array.from(new Set(options.tabIds));
    const fetched = await Promise.all(
      uniqueIds.map(async (id) => {
        try {
          return await chrome.tabs.get(id);
        } catch {
          return null;
        }
      })
    );
    targetTabs = fetched.filter((t): t is chrome.tabs.Tab => t !== null);
  } else {
    targetTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  }

  const skippedTabs: Array<{ tabId: number; title: string; reason: string }> = [];
  const validTabs: chrome.tabs.Tab[] = [];

  for (const tab of targetTabs) {
    if (typeof tab.id !== 'number') continue;
    const check = checkTabScannable(tab.url);
    if (!check.scannable) {
      skippedTabs.push({
        tabId: tab.id,
        title: tab.title || tab.url || `Tab #${tab.id}`,
        reason: check.reason || '無法掃描此分頁',
      });
    } else {
      validTabs.push(tab);
    }
  }

  // Parallel scan across all valid tabs (including all frames)
  const scanResults = await Promise.all(
    validTabs.map(async (tab) => {
      const tabId = tab.id as number;
      try {
        await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          func: (opts: { includeBackgroundImages: boolean; includeSvg: boolean }) => {
            (globalThis as { __mediaBatchOptions?: typeof opts }).__mediaBatchOptions = opts;
          },
          args: [extractOpts],
        });

        const injections = await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          files: ['content/media-extractor.js'],
        });

        const rawItems: ExtractedRawMedia[] = [];
        for (const frame of injections) {
          if (Array.isArray(frame.result)) {
            rawItems.push(...(frame.result as ExtractedRawMedia[]));
          }
        }
        return { tab, rawItems, error: null as string | null };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { tab, rawItems: [] as ExtractedRawMedia[], error: message };
      }
    })
  );

  const scannedTabIds: number[] = [];
  const successfulEntries: Array<{ tab: chrome.tabs.Tab; rawItems: ExtractedRawMedia[] }> = [];

  for (const entry of scanResults) {
    const tabId = entry.tab.id as number;
    if (entry.error) {
      skippedTabs.push({
        tabId,
        title: entry.tab.title || entry.tab.url || `Tab #${tabId}`,
        reason: `注入掃描失敗：${entry.error}`,
      });
    } else {
      scannedTabIds.push(tabId);
      successfulEntries.push({ tab: entry.tab, rawItems: entry.rawItems });
    }
  }

  const result: ScanTabsResult = {
    items: mergeExtractedMedia(successfulEntries),
    scannedTabIds,
    skippedTabs,
    scannedAt: Date.now(),
  };

  await saveLastScanResult(result);
  return result;
}
