import type { CapturedHlsStream } from '../shared/types';
import { STORAGE_KEYS } from '../shared/storage';
import { normalizeUrl } from '../shared/url-utils';

const MAX_STREAMS_PER_TAB = 30;
const MAX_TRACKED_TABS = 60;

type HlsStreamCacheMap = Record<string, CapturedHlsStream[]>;

const HLS_MIME_REGEX = /(application|audio)\/(vnd\.apple\.mpegurl|x-mpegurl|mpegurl)/i;
const HLS_URL_REGEX = /(?:^|[/?&=#])[^/?#]*\.m3u8(?:$|[?&#])|[?&](?:format|type|ext)=m3u8(?:$|&)/i;
const DASH_MIME_REGEX = /application\/dash\+xml/i;
const DASH_URL_REGEX = /(?:^|[/?&=#])[^/?#]*\.mpd(?:$|[?&#])|[?&](?:format|type|ext)=mpd(?:$|&)/i;

let writeChain: Promise<unknown> = Promise.resolve();

function serializeWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeChain.then(fn, fn);
  writeChain = next.catch(() => {});
  return next;
}

export function isHlsNetworkRequest(url: string, contentType?: string): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    return false;
  }
  if (contentType && HLS_MIME_REGEX.test(contentType)) {
    return true;
  }
  try {
    const parsed = new URL(url);
    if (parsed.pathname.toLowerCase().endsWith('.m3u8')) {
      return true;
    }
  } catch {
    // fallback to regex
  }
  return HLS_URL_REGEX.test(url);
}

export function isDashNetworkRequest(url: string, contentType?: string): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    return false;
  }
  if (contentType && DASH_MIME_REGEX.test(contentType)) {
    return true;
  }
  try {
    const parsed = new URL(url);
    if (parsed.pathname.toLowerCase().endsWith('.mpd')) {
      return true;
    }
  } catch {
    // fallback to regex
  }
  return DASH_URL_REGEX.test(url);
}

/** Classifies a network request as an HLS or DASH manifest, if it is one. */
export function detectStreamNetworkRequest(
  url: string,
  contentType?: string
): 'hls' | 'dash' | undefined {
  if (isHlsNetworkRequest(url, contentType)) return 'hls';
  if (isDashNetworkRequest(url, contentType)) return 'dash';
  return undefined;
}

async function readStreamCache(): Promise<HlsStreamCacheMap> {
  try {
    if (!chrome.storage?.session) return {};
    const res = await chrome.storage.session.get(STORAGE_KEYS.HLS_STREAM_CACHE);
    const val = res[STORAGE_KEYS.HLS_STREAM_CACHE];
    return val && typeof val === 'object' ? (val as HlsStreamCacheMap) : {};
  } catch {
    return {};
  }
}

async function writeStreamCache(cache: HlsStreamCacheMap): Promise<void> {
  try {
    if (!chrome.storage?.session) return;
    await chrome.storage.session.set({
      [STORAGE_KEYS.HLS_STREAM_CACHE]: cache,
    });
  } catch (err) {
    console.warn('[hls-sniffer] Failed to persist captured HLS streams:', err);
  }
}

function pruneCache(cache: HlsStreamCacheMap): HlsStreamCacheMap {
  const entries = Object.entries(cache).filter(([, list]) => Array.isArray(list) && list.length > 0);
  if (entries.length <= MAX_TRACKED_TABS) {
    return Object.fromEntries(entries);
  }
  entries.sort((a, b) => {
    const latestA = a[1][a[1].length - 1]?.capturedAt ?? 0;
    const latestB = b[1][b[1].length - 1]?.capturedAt ?? 0;
    return latestB - latestA;
  });
  return Object.fromEntries(entries.slice(0, MAX_TRACKED_TABS));
}

export function recordCapturedHlsStream(params: {
  tabId: number;
  url: string;
  initiator?: string;
  mimeType?: string;
  streamType?: 'hls' | 'dash';
}): Promise<void> {
  if (params.tabId < 0 || !params.url) return Promise.resolve();

  return serializeWrite(async () => {
    const normalized = normalizeUrl(params.url);
    const cache = await readStreamCache();
    const key = String(params.tabId);
    const list = Array.isArray(cache[key]) ? [...cache[key]] : [];

    const existingIdx = list.findIndex((item) => item.url === normalized);
    const streamType = params.streamType || list[existingIdx]?.streamType || 'hls';
    const entry: CapturedHlsStream = {
      url: normalized,
      tabId: params.tabId,
      streamType,
      initiator: params.initiator || list[existingIdx]?.initiator,
      mimeType:
        params.mimeType ||
        list[existingIdx]?.mimeType ||
        (streamType === 'dash' ? 'application/dash+xml' : 'application/vnd.apple.mpegurl'),
      capturedAt: Date.now(),
    };

    if (existingIdx >= 0) {
      list[existingIdx] = entry;
    } else {
      list.push(entry);
      if (list.length > MAX_STREAMS_PER_TAB) {
        list.splice(0, list.length - MAX_STREAMS_PER_TAB);
      }
    }

    cache[key] = list;
    await writeStreamCache(pruneCache(cache));
  });
}

export async function getCapturedHlsStreamsForTab(tabId: number): Promise<CapturedHlsStream[]> {
  const cache = await readStreamCache();
  const list = cache[String(tabId)];
  return Array.isArray(list) ? list : [];
}

export function clearCapturedHlsStreamsForTab(tabId: number): Promise<void> {
  return serializeWrite(async () => {
    const cache = await readStreamCache();
    const key = String(tabId);
    if (!(key in cache)) return;
    delete cache[key];
    await writeStreamCache(cache);
  });
}

/**
 * Installs a temporary session DNR rule affecting ONLY extension-origin fetches (tabIds: [-1])
 * so HLS / DASH manifest, key and segment requests include the source page's Referer & Origin headers.
 */
export async function setHlsRefererRule(params: {
  ruleId: number;
  domains: string[];
  referer: string;
}): Promise<void> {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return;
  const cleanDomains = Array.from(
    new Set(params.domains.map((d) => d.trim().toLowerCase()).filter(Boolean))
  );
  if (cleanDomains.length === 0 || !params.referer) return;

  let origin = '';
  try {
    origin = new URL(params.referer).origin;
  } catch {
    return;
  }

  const requestHeaders: chrome.declarativeNetRequest.ModifyHeaderInfo[] = [
    {
      header: 'Referer',
      operation: chrome.declarativeNetRequest.HeaderOperation.SET,
      value: params.referer,
    },
  ];
  if (origin && origin !== 'null') {
    requestHeaders.push({
      header: 'Origin',
      operation: chrome.declarativeNetRequest.HeaderOperation.SET,
      value: origin,
    });
  }

  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [params.ruleId],
    addRules: [
      {
        id: params.ruleId,
        priority: 1,
        action: {
          type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
          requestHeaders,
        },
        condition: {
          tabIds: [-1],
          requestDomains: cleanDomains,
          resourceTypes: [
            chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST,
            chrome.declarativeNetRequest.ResourceType.MEDIA,
            chrome.declarativeNetRequest.ResourceType.OTHER,
          ],
        },
      },
    ],
  });
}

export async function clearHlsRefererRule(ruleId: number): Promise<void> {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
    });
  } catch {
    // ignore if rule already cleared
  }
}

export function extractContentTypeHeader(
  headers?: chrome.webRequest.HttpHeader[]
): string | undefined {
  if (!headers) return undefined;
  for (const h of headers) {
    if (h.name.toLowerCase() === 'content-type' && h.value) {
      return h.value;
    }
  }
  return undefined;
}
