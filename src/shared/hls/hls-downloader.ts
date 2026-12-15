import { buildAes128Iv, decryptAes128Cbc, importAes128Key } from './hls-crypto';
import { Fmp4Demuxer, isFmp4Buffer } from './fmp4-demuxer';
import {
  parseM3u8,
  type HlsByteRange,
  type HlsMapInfo,
  type HlsSegment,
  type HlsVariant,
  type ParsedMediaPlaylist,
} from './m3u8-parser';
import {
  muxToMp4,
  StreamingMp4Muxer,
  type MuxMp4Output,
  type SeekableByteSink,
} from './mp4-muxer';
import { isAdtsBuffer, isMpegTsBuffer, TsDemuxer } from './ts-demuxer';
import type { DemuxResult } from './hls-types';
import { isWebmBuffer, parseWebmInit, WebmDemuxer } from '../webm/webm-demuxer';
import { StreamingWebmMuxer } from '../webm/webm-muxer';

export type HlsFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type HlsDownloadPhase = 'probing' | 'downloading' | 'muxing' | 'saving';

export interface HlsProgressEvent {
  phase: HlsDownloadPhase;
  completedSegments: number;
  totalSegments: number;
  bytesReceived: number;
  speedBps: number;
  percent: number;
  detail: string;
}

export interface HlsProbeResult {
  url: string;
  isMaster: boolean;
  variants: HlsVariant[];
  segmentCount?: number;
  totalDuration?: number;
  isLive?: boolean;
  isEncrypted?: boolean;
  hasDrm: boolean;
  drmReason?: string;
  /** Non-DRM reason this stream cannot be downloaded (live DASH, unsupported container, …) */
  unsupportedReason?: string;
  /** Default output container format ('mp4' or 'webm') */
  outputContainer?: 'mp4' | 'webm';
}

export interface HlsDownloadOptions {
  playlistUrl: string;
  /** Optional specific variant URI chosen by user from Master Playlist */
  variantUri?: string;
  /** Optional explicit separate audio playlist URI */
  audioUri?: string;
  /** Concurrent segment fetch count (default: 6) */
  concurrency?: number;
  /** Max retries per segment (default: 3) */
  maxRetries?: number;
  /** Soft cap on out-of-order segment bytes held in memory while waiting for head segment (default: 64 MiB) */
  maxReorderBufferBytes?: number;
  /**
   * Maximum number of permanently missing (HTTP 404/410) segments to tolerate and skip
   * with a discontinuity marker before failing the download. Defaults to up to 5% (5–50)
   * for streams with >= 4 segments, and 0 for tiny streams.
   */
  maxSkippedSegments?: number;
  signal?: AbortSignal;
  /** Optional pause gate checked before starting each segment */
  waitIfPaused?: () => Promise<void>;
  /** Custom fetch implementation (defaults to global fetch with credentials: include) */
  fetcher?: HlsFetchFn;
  onProgress?: (progress: HlsProgressEvent) => void;
}

export interface HlsDownloadResult {
  mp4: MuxMp4Output;
  selectedVariant?: HlsVariant;
  segmentCount: number;
  skippedSegments?: number;
  isEncrypted: boolean;
  hasSeparateAudio: boolean;
}

export interface HlsStreamDownloadOptions extends HlsDownloadOptions {
  /** Seekable disk/OPFS/memory sink that receives streamed MP4/WebM bytes incrementally */
  sink: SeekableByteSink;
  /**
   * Called once playlists are resolved, before any init/media segment is fetched,
   * with every hostname segments will be requested from (e.g. to extend Referer rules
   * to CDN hosts that differ from the manifest host).
   */
  onSegmentHosts?: (hosts: string[]) => Promise<void> | void;
}

export interface HlsStreamDownloadResult {
  totalBytes: number;
  durationSec: number;
  width?: number;
  height?: number;
  selectedVariant?: HlsVariant;
  segmentCount: number;
  skippedSegments?: number;
  isEncrypted: boolean;
  hasSeparateAudio: boolean;
  outputContainer?: 'mp4' | 'webm';
}

const DEFAULT_SEGMENT_CONCURRENCY = 6;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_MAX_REORDER_BUFFER_BYTES = 64 * 1024 * 1024; // 64 MiB

export function defaultFetcher(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, {
    credentials: 'include',
    ...init,
  });
}

function buildRangeHeader(byteRange?: HlsByteRange): HeadersInit | undefined {
  if (!byteRange) return undefined;
  if (!Number.isFinite(byteRange.length)) {
    return { Range: `bytes=${byteRange.offset}-` };
  }
  const end = byteRange.offset + byteRange.length - 1;
  return { Range: `bytes=${byteRange.offset}-${end}` };
}

function buildMapKey(map: HlsMapInfo): string {
  return `${map.uri}|${map.byteRange?.offset ?? ''}:${map.byteRange?.length ?? ''}`;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new DOMException('已取消下載', 'AbortError');
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('已取消下載', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

class NonRetryableHttpError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(message: string, status: number, url: string) {
    super(message);
    this.name = 'NonRetryableHttpError';
    this.status = status;
    this.url = url;
  }
}

function formatErrorUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const full = `${u.origin}${u.pathname}`;
    if (full.length <= 96) return full;
    const tail = u.pathname.slice(-40);
    return `${u.origin}/…${tail}`;
  } catch {
    return rawUrl.length > 96 ? `${rawUrl.slice(0, 48)}…${rawUrl.slice(-40)}` : rawUrl;
  }
}

async function fetchWithRetry(
  url: string,
  opts: {
    fetcher: HlsFetchFn;
    headers?: HeadersInit;
    signal?: AbortSignal;
    maxRetries: number;
    context?: string;
  }
): Promise<Response> {
  let lastError: unknown;
  const prefix = opts.context ? `${opts.context}：` : '';
  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    if (opts.signal?.aborted) {
      throw new DOMException('已取消下載', 'AbortError');
    }
    try {
      const resp = await opts.fetcher(url, {
        headers: opts.headers,
        signal: opts.signal,
      });
      if (!resp.ok) {
        const failedUrl = resp.url && /^https?:\/\//i.test(resp.url) ? resp.url : url;
        const statusLabel = `HTTP ${resp.status}${resp.statusText ? ` ${resp.statusText}` : ''}`;
        const message = `${prefix}${statusLabel} (${formatErrorUrl(failedUrl)})`;
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 429 && resp.status !== 408) {
          throw new NonRetryableHttpError(message, resp.status, failedUrl);
        }
        throw new Error(message);
      }
      return resp;
    } catch (err) {
      if (opts.signal?.aborted || (err as { name?: string })?.name === 'AbortError') {
        throw new DOMException('已取消下載', 'AbortError');
      }
      if (err instanceof NonRetryableHttpError) {
        throw err;
      }
      lastError = err;
      if (attempt < opts.maxRetries) {
        await sleep(350 * Math.pow(2, attempt), opts.signal);
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function fetchTextPlaylistWithUrl(
  url: string,
  fetcher: HlsFetchFn,
  signal?: AbortSignal,
  maxRetries = DEFAULT_MAX_RETRIES,
  context?: string
): Promise<{ text: string; finalUrl: string }> {
  const resp = await fetchWithRetry(url, { fetcher, signal, maxRetries, context });
  const finalUrl = resp.url && /^https?:\/\//i.test(resp.url) ? resp.url : url;
  const text = await resp.text();
  return { text, finalUrl };
}

export async function fetchTextPlaylist(
  url: string,
  fetcher: HlsFetchFn,
  signal?: AbortSignal,
  maxRetries = DEFAULT_MAX_RETRIES,
  context?: string
): Promise<string> {
  const { text } = await fetchTextPlaylistWithUrl(url, fetcher, signal, maxRetries, context);
  return text;
}

export async function fetchBinary(
  url: string,
  opts: {
    fetcher: HlsFetchFn;
    byteRange?: HlsByteRange;
    signal?: AbortSignal;
    maxRetries: number;
    context?: string;
  }
): Promise<Uint8Array> {
  const resp = await fetchWithRetry(url, {
    fetcher: opts.fetcher,
    headers: buildRangeHeader(opts.byteRange),
    signal: opts.signal,
    maxRetries: opts.maxRetries,
    context: opts.context,
  });
  const buf = await resp.arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * Probes an M3U8 URL to inspect available variants (Master) or segment info (Media).
 */
export async function probeHlsPlaylist(
  playlistUrl: string,
  options?: { signal?: AbortSignal; fetcher?: HlsFetchFn }
): Promise<HlsProbeResult> {
  const fetcher = options?.fetcher ?? defaultFetcher;
  const { text, finalUrl } = await fetchTextPlaylistWithUrl(
    playlistUrl,
    fetcher,
    options?.signal,
    2,
    '播放清單'
  );
  const parsed = parseM3u8(text, finalUrl);

  if (parsed.kind === 'master') {
    return {
      url: finalUrl,
      isMaster: true,
      variants: parsed.variants,
      hasDrm: parsed.hasDrm,
      drmReason: parsed.hasDrm ? '此串流宣告使用 DRM 加密，無法下載' : undefined,
    };
  }

  return {
    url: finalUrl,
    isMaster: false,
    variants: [],
    segmentCount: parsed.segments.length,
    totalDuration: parsed.totalDuration,
    isLive: parsed.isLive,
    isEncrypted: parsed.isEncrypted,
    hasDrm: parsed.hasDrm,
    drmReason: parsed.drmReason,
  };
}

class AesKeyCache {
  private readonly cache = new Map<string, Promise<CryptoKey>>();

  async getKey(
    uri: string,
    opts: { fetcher: HlsFetchFn; signal?: AbortSignal; maxRetries: number }
  ): Promise<CryptoKey> {
    const existing = this.cache.get(uri);
    if (existing) return existing;

    const pending = (async () => {
      const raw = await fetchBinary(uri, {
        fetcher: opts.fetcher,
        signal: opts.signal,
        maxRetries: opts.maxRetries,
        context: '解密金鑰',
      });
      return importAes128Key(raw);
    })();

    this.cache.set(uri, pending);
    try {
      return await pending;
    } catch (err) {
      this.cache.delete(uri);
      throw err;
    }
  }
}

async function prefetchInitMaps(params: {
  playlist: ParsedMediaPlaylist;
  fetcher: HlsFetchFn;
  maxRetries: number;
  signal?: AbortSignal;
  waitIfPaused?: () => Promise<void>;
}): Promise<{ initMapCache: Map<string, Uint8Array>; hasExplicitMaps: boolean }> {
  const { playlist, fetcher, maxRetries, signal, waitIfPaused } = params;
  const initMapCache = new Map<string, Uint8Array>();
  const uniqueMaps = new Map<string, HlsMapInfo>();

  for (const seg of playlist.segments) {
    if (seg.map) {
      const key = buildMapKey(seg.map);
      if (!uniqueMaps.has(key)) {
        uniqueMaps.set(key, seg.map);
      }
    }
  }

  for (const [mapKey, mapInfo] of uniqueMaps.entries()) {
    if (signal?.aborted) {
      throw new DOMException('已取消下載', 'AbortError');
    }
    if (waitIfPaused) {
      await waitIfPaused();
      if (signal?.aborted) {
        throw new DOMException('已取消下載', 'AbortError');
      }
    }
    const bytes = await fetchBinary(mapInfo.uri, {
      fetcher,
      byteRange: mapInfo.byteRange,
      signal,
      maxRetries,
      context: '初始化分片',
    });
    initMapCache.set(mapKey, bytes);
  }

  return { initMapCache, hasExplicitMaps: uniqueMaps.size > 0 };
}

class TrackStreamDemuxer {
  private format: 'unknown' | 'fmp4' | 'ts' = 'unknown';
  private fmp4Demuxer?: Fmp4Demuxer;
  private tsDemuxer?: TsDemuxer;
  private activeMapKey = '';
  private hasAnyNonEmptySegment = false;

  constructor(
    private readonly initMapCache: Map<string, Uint8Array>,
    private readonly forceFmp4: boolean,
    private readonly zeroCopyFmp4: boolean
  ) {}

  demuxSegment(
    seg: HlsSegment,
    segIndex: number,
    raw: Uint8Array,
    drain: boolean
  ): DemuxResult | null {
    if (raw.byteLength === 0) return null;
    this.hasAnyNonEmptySegment = true;

    if (this.format === 'unknown') {
      if (this.forceFmp4 || isFmp4Buffer(raw)) {
        this.format = 'fmp4';
        this.fmp4Demuxer = new Fmp4Demuxer({ zeroCopySubarray: this.zeroCopyFmp4 });
      } else if (isMpegTsBuffer(raw) || isAdtsBuffer(raw)) {
        this.format = 'ts';
        this.tsDemuxer = new TsDemuxer();
      } else {
        throw new Error('不支援的 HLS 分片封裝格式（預期 MPEG-TS、fMP4 或 ADTS AAC）');
      }
    }

    if (this.format === 'fmp4' && this.fmp4Demuxer) {
      if (seg.discontinuity && segIndex > 0) {
        this.fmp4Demuxer.markDiscontinuity();
      }
      if (seg.map) {
        const mapKey = buildMapKey(seg.map);
        if (mapKey !== this.activeMapKey) {
          const initBytes = this.initMapCache.get(mapKey);
          if (initBytes) {
            this.fmp4Demuxer.appendInitSegment(initBytes);
          }
          this.activeMapKey = mapKey;
        }
      }
      this.fmp4Demuxer.appendMediaSegment(raw);
      return drain ? this.fmp4Demuxer.drain() : null;
    }

    if (this.format === 'ts' && this.tsDemuxer) {
      if (seg.discontinuity && segIndex > 0) {
        this.tsDemuxer.markDiscontinuity();
      }
      this.tsDemuxer.appendSegment(raw, seg.duration);
      return drain ? this.tsDemuxer.drain() : null;
    }

    return null;
  }

  markDiscontinuity(): void {
    this.fmp4Demuxer?.markDiscontinuity();
    this.tsDemuxer?.markDiscontinuity();
  }

  hasReceivedData(): boolean {
    return this.hasAnyNonEmptySegment;
  }

  finish(): DemuxResult {
    if (!this.hasAnyNonEmptySegment) {
      throw new Error('下載的所有分片皆為空資料');
    }
    if (this.fmp4Demuxer) return this.fmp4Demuxer.finish();
    if (this.tsDemuxer) return this.tsDemuxer.finish();
    throw new Error('不支援的 HLS 分片封裝格式（預期 MPEG-TS、fMP4 或 ADTS AAC）');
  }
}

/**
 * Concurrently fetches segment jobs using a bounded sliding reorder window and
 * commits each segment strictly in order so raw segment buffers are released
 * immediately after demuxing/streaming.
 */
async function streamSegmentsInOrder<T>(params: {
  jobs: T[];
  concurrency: number;
  maxReorderBufferBytes: number;
  signal?: AbortSignal;
  waitIfPaused?: () => Promise<void>;
  fetchJob: (job: T, signal: AbortSignal) => Promise<Uint8Array | null>;
  onJobDownloaded: (bytesDelta: number, skipped?: boolean) => void;
  onJobReadyInOrder: (job: T, data: Uint8Array | null) => Promise<void>;
}): Promise<void> {
  const {
    jobs,
    concurrency,
    maxReorderBufferBytes,
    signal,
    waitIfPaused,
    fetchJob,
    onJobDownloaded,
    onJobReadyInOrder,
  } = params;

  if (jobs.length === 0) return;
  if (signal?.aborted) {
    throw new DOMException('已取消下載', 'AbortError');
  }

  const internalAbort = new AbortController();
  let waiters: Array<() => void> = [];

  const wakeAllWaiters = (): void => {
    if (waiters.length === 0) return;
    const list = waiters;
    waiters = [];
    for (const wake of list) wake();
  };

  const onExternalAbort = (): void => {
    internalAbort.abort();
    wakeAllWaiters();
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const maxWindow = Math.max(concurrency * 2, 12);
  let nextToFetch = 0;
  let nextToCommit = 0;
  let reorderBufferedBytes = 0;
  const readyMap = new Map<number, Uint8Array | null>();

  let fatalError: unknown = null;

  const failWith = (err: unknown): void => {
    if (fatalError === null) {
      fatalError = err;
      internalAbort.abort();
      readyMap.clear();
      reorderBufferedBytes = 0;
      wakeAllWaiters();
    }
  };

  let drainPromise: Promise<void> = Promise.resolve();
  let drainScheduled = false;

  const scheduleDrain = (): Promise<void> => {
    if (drainScheduled) return drainPromise;
    drainScheduled = true;
    drainPromise = drainPromise.then(async () => {
      drainScheduled = false;
      while (!internalAbort.signal.aborted && readyMap.has(nextToCommit)) {
        const commitIdx = nextToCommit;
        const buf = readyMap.get(commitIdx) ?? null;
        readyMap.delete(commitIdx);
        const bufLen = buf?.byteLength ?? 0;
        try {
          await onJobReadyInOrder(jobs[commitIdx], buf);
        } catch (err) {
          reorderBufferedBytes = Math.max(0, reorderBufferedBytes - bufLen);
          failWith(err);
          return;
        }
        reorderBufferedBytes = Math.max(0, reorderBufferedBytes - bufLen);
        nextToCommit++;
        wakeAllWaiters();
      }
    });
    return drainPromise;
  };

  const worker = async (): Promise<void> => {
    while (true) {
      if (internalAbort.signal.aborted) return;
      if (waitIfPaused) {
        await waitIfPaused();
        if (internalAbort.signal.aborted) return;
      }

      const idx = nextToFetch;
      if (idx >= jobs.length) return;

      // Apply backpressure when ahead of the commit cursor; never block nextToCommit itself
      if (
        idx > nextToCommit &&
        (idx - nextToCommit >= maxWindow || reorderBufferedBytes >= maxReorderBufferBytes)
      ) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
        continue;
      }

      nextToFetch++;

      try {
        const raw = await fetchJob(jobs[idx], internalAbort.signal);
        if (internalAbort.signal.aborted) return;
        readyMap.set(idx, raw);
        const bytesLen = raw?.byteLength ?? 0;
        reorderBufferedBytes += bytesLen;
        onJobDownloaded(bytesLen, raw === null);
        if (idx === nextToCommit) {
          void scheduleDrain();
        }
      } catch (err) {
        if (signal?.aborted) {
          failWith(new DOMException('已取消下載', 'AbortError'));
        } else if (!internalAbort.signal.aborted) {
          failWith(err);
        }
        return;
      }
    }
  };

  try {
    const workerCount = Math.max(1, Math.min(concurrency, jobs.length));
    await Promise.all(Array.from({ length: workerCount }, worker));
    if (!internalAbort.signal.aborted) {
      await scheduleDrain();
    }
    await drainPromise;

    if (signal?.aborted) {
      throw new DOMException('已取消下載', 'AbortError');
    }
    if (fatalError !== null) {
      throw fatalError;
    }
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
    readyMap.clear();
    reorderBufferedBytes = 0;
    wakeAllWaiters();
  }
}

interface MissingSegmentBudget {
  maxSkipped: number;
  maxConsecutive: number;
  skippedCount: number;
  consecutiveMissing: number;
}

function createMissingSegmentBudget(totalSegments: number, explicitMax?: number): MissingSegmentBudget {
  const maxSkipped =
    explicitMax !== undefined
      ? Math.max(0, explicitMax)
      : totalSegments <= 3
        ? 0
        : Math.max(5, Math.min(50, Math.ceil(totalSegments * 0.05)));
  const maxConsecutive = Math.min(10, Math.max(3, Math.floor(totalSegments / 2)));
  return {
    maxSkipped,
    maxConsecutive,
    skippedCount: 0,
    consecutiveMissing: 0,
  };
}

function createPlaylistRefresher(
  playlist: ParsedMediaPlaylist,
  fetcher: HlsFetchFn
): (signal: AbortSignal) => Promise<boolean> {
  let refreshAttempts = 0;
  let lastRefreshAt = 0;
  let inFlight: Promise<boolean> | null = null;
  const MAX_REFRESHES = 2;
  const MIN_REFRESH_INTERVAL_MS = 8_000;

  return (signal: AbortSignal): Promise<boolean> => {
    if (inFlight) return inFlight;
    const now = Date.now();
    if (refreshAttempts >= MAX_REFRESHES || now - lastRefreshAt < MIN_REFRESH_INTERVAL_MS) {
      return Promise.resolve(false);
    }
    if (!playlist.url || !/^https?:\/\//i.test(playlist.url)) {
      return Promise.resolve(false);
    }

    refreshAttempts++;
    lastRefreshAt = now;
    inFlight = (async () => {
      try {
        const { text, finalUrl } = await fetchTextPlaylistWithUrl(
          playlist.url,
          fetcher,
          signal,
          1,
          '重新整理播放清單'
        );
        const parsed = parseM3u8(text, finalUrl);
        if (parsed.kind !== 'media' || parsed.segments.length === 0) {
          return false;
        }
        const bySeq = new Map<number, HlsSegment>();
        for (const s of parsed.segments) {
          bySeq.set(s.mediaSequence, s);
        }
        let changed = false;
        for (let i = 0; i < playlist.segments.length; i++) {
          const cur = playlist.segments[i];
          const fresh = bySeq.get(cur.mediaSequence) ?? parsed.segments[i];
          if (!fresh) continue;
          if (fresh.uri && fresh.uri !== cur.uri) {
            cur.uri = fresh.uri;
            changed = true;
          }
          if (fresh.key?.uri && cur.key && fresh.key.uri !== cur.key.uri) {
            cur.key.uri = fresh.key.uri;
            changed = true;
          }
        }
        return changed;
      } catch {
        return false;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };
}

async function fetchAndDecryptSegment(params: {
  seg: HlsSegment;
  fetcher: HlsFetchFn;
  maxRetries: number;
  signal: AbortSignal;
  keyCache: AesKeyCache;
  refreshPlaylist?: (signal: AbortSignal) => Promise<boolean>;
  missingBudget?: MissingSegmentBudget;
}): Promise<Uint8Array | null> {
  const { seg, fetcher, maxRetries, signal, keyCache, refreshPlaylist, missingBudget } = params;

  const downloadRaw = (): Promise<Uint8Array> =>
    fetchBinary(seg.uri, {
      fetcher,
      byteRange: seg.byteRange,
      signal,
      maxRetries,
      context: `分片 #${seg.index + 1}`,
    });

  let raw: Uint8Array;
  try {
    raw = await downloadRaw();
  } catch (err) {
    if (
      err instanceof NonRetryableHttpError &&
      (err.status === 403 || err.status === 404 || err.status === 410)
    ) {
      // Try refreshing the media playlist once in case signed segment URLs expired
      if (refreshPlaylist) {
        const updated = await refreshPlaylist(signal);
        if (updated) {
          try {
            raw = await downloadRaw();
            if (missingBudget) missingBudget.consecutiveMissing = 0;
            return await decryptSegmentIfNeeded(seg, raw, { fetcher, signal, maxRetries, keyCache });
          } catch (retryErr) {
            err = retryErr;
          }
        }
      }

      // Tolerate isolated permanently missing (404/410) CDN segments within budget
      if (
        err instanceof NonRetryableHttpError &&
        (err.status === 404 || err.status === 410) &&
        missingBudget &&
        missingBudget.skippedCount < missingBudget.maxSkipped &&
        missingBudget.consecutiveMissing < missingBudget.maxConsecutive
      ) {
        missingBudget.skippedCount++;
        missingBudget.consecutiveMissing++;
        console.warn(
          `[hls-downloader] Skipping missing segment #${seg.index + 1} (${err.message}); skipped=${missingBudget.skippedCount}/${missingBudget.maxSkipped}`
        );
        return null;
      }
    }
    throw err;
  }

  if (missingBudget) {
    missingBudget.consecutiveMissing = 0;
  }
  return decryptSegmentIfNeeded(seg, raw, { fetcher, signal, maxRetries, keyCache });
}

async function decryptSegmentIfNeeded(
  seg: HlsSegment,
  raw: Uint8Array,
  opts: { fetcher: HlsFetchFn; signal: AbortSignal; maxRetries: number; keyCache: AesKeyCache }
): Promise<Uint8Array> {
  if (seg.key && seg.key.method === 'AES-128') {
    if (!seg.key.uri) {
      throw new Error('AES-128 加密串流缺少金鑰 URI');
    }
    const cryptoKey = await opts.keyCache.getKey(seg.key.uri, {
      fetcher: opts.fetcher,
      signal: opts.signal,
      maxRetries: opts.maxRetries,
    });
    const iv = buildAes128Iv(seg.mediaSequence, seg.key.iv);
    return decryptAes128Cbc(raw, cryptoKey, iv);
  }
  return raw;
}

export interface ResolvedHlsPlaylists {
  videoPlaylist: ParsedMediaPlaylist;
  audioPlaylist?: ParsedMediaPlaylist;
  selectedVariant?: HlsVariant;
  outputContainer?: 'mp4' | 'webm';
}

export function collectSegmentHosts(playlists: Array<ParsedMediaPlaylist | undefined>): string[] {
  const hosts = new Set<string>();
  const add = (uri?: string): void => {
    if (!uri) return;
    try {
      const host = new URL(uri).hostname;
      if (host) hosts.add(host);
    } catch {
      // ignore unparsable URIs
    }
  };
  for (const pl of playlists) {
    if (!pl) continue;
    for (const seg of pl.segments) {
      add(seg.uri);
      add(seg.map?.uri);
      add(seg.key?.uri);
    }
  }
  return Array.from(hosts);
}

function extractHostsFromUrls(urls: Array<string | undefined>): string[] {
  const hosts = new Set<string>();
  for (const uri of urls) {
    if (!uri) continue;
    try {
      const host = new URL(uri).hostname;
      if (host) hosts.add(host);
    } catch {
      // ignore
    }
  }
  return Array.from(hosts);
}

export function collectSegmentHosts(playlists: Array<ParsedMediaPlaylist | undefined>): string[] {
  const hosts = new Set<string>();
  const add = (uri?: string): void => {
    if (!uri) return;
    try {
      const host = new URL(uri).hostname;
      if (host) hosts.add(host);
    } catch {
      // ignore unparsable URIs
    }
  };
  for (const pl of playlists) {
    if (!pl) continue;
    for (const seg of pl.segments) {
      add(seg.uri);
      add(seg.map?.uri);
      add(seg.key?.uri);
    }
  }
  return Array.from(hosts);
}

function extractHostsFromUrls(urls: Array<string | undefined>): string[] {
  const hosts = new Set<string>();
  for (const uri of urls) {
    if (!uri) continue;
    try {
      const host = new URL(uri).hostname;
      if (host) hosts.add(host);
    } catch {
      // ignore
    }
  }
  return Array.from(hosts);
}

async function resolveHlsPlaylists(
  options: HlsDownloadOptions,
  fetcher: HlsFetchFn,
  maxRetries: number,
  onSegmentHosts?: (hosts: string[]) => Promise<void> | void
): Promise<ResolvedHlsPlaylists> {
  let mediaUrl = options.variantUri || options.playlistUrl;
  let audioUrl = options.audioUri;
  let selectedVariant: HlsVariant | undefined;

  const { text: rootText, finalUrl: rootFinalUrl } = await fetchTextPlaylistWithUrl(
    options.playlistUrl,
    fetcher,
    options.signal,
    maxRetries,
    '主播放清單'
  );
  const rootParsed = parseM3u8(rootText, rootFinalUrl);

  let videoPlaylist: ParsedMediaPlaylist;

  if (rootParsed.kind === 'master') {
    if (rootParsed.hasDrm) {
      throw new Error('此串流受 DRM 保護，無法下載');
    }
    if (rootParsed.variants.length === 0) {
      throw new Error('Master M3U8 中沒有可用的影片畫質串流');
    }

    if (options.variantUri) {
      selectedVariant =
        rootParsed.variants.find((v) => v.uri === options.variantUri) ?? rootParsed.variants[0];
    } else {
      selectedVariant = rootParsed.variants[0]; // Highest quality first
    }

    mediaUrl = selectedVariant.uri;
    if (!audioUrl && selectedVariant.audioUri) {
      audioUrl = selectedVariant.audioUri;
    }

    if (onSegmentHosts) {
      const subPlaylistHosts = extractHostsFromUrls([rootFinalUrl, mediaUrl, audioUrl]);
      if (subPlaylistHosts.length > 0) {
        await onSegmentHosts(subPlaylistHosts);
      }
    }

    const { text: mediaText, finalUrl: mediaFinalUrl } = await fetchTextPlaylistWithUrl(
      mediaUrl,
      fetcher,
      options.signal,
      maxRetries,
      '子播放清單'
    );
    const mediaParsed = parseM3u8(mediaText, mediaFinalUrl);
    if (mediaParsed.kind !== 'media') {
      throw new Error('子播放清單格式不正確（非 Media Playlist）');
    }
    videoPlaylist = mediaParsed;
  } else {
    videoPlaylist = rootParsed;
  }

  if (videoPlaylist.hasDrm) {
    throw new Error(videoPlaylist.drmReason || '偵測到 DRM 加密串流，無法下載');
  }
  if (videoPlaylist.isLive && videoPlaylist.segments.length === 0) {
    throw new Error('目前為即時直播串流（無結束標記），無法作為完整影片下載');
  }
  if (videoPlaylist.segments.length === 0) {
    throw new Error('HLS 播放清單中沒有可下載的媒體分片');
  }

  let audioPlaylist: ParsedMediaPlaylist | undefined;
  if (audioUrl && audioUrl !== mediaUrl) {
    try {
      const { text: audioText, finalUrl: audioFinalUrl } = await fetchTextPlaylistWithUrl(
        audioUrl,
        fetcher,
        options.signal,
        maxRetries,
        '音軌播放清單'
      );
      const audioParsed = parseM3u8(audioText, audioFinalUrl);
      if (audioParsed.kind === 'media' && !audioParsed.hasDrm && audioParsed.segments.length > 0) {
        audioPlaylist = audioParsed;
      }
    } catch (err) {
      console.warn('[hls-downloader] Separate audio playlist fetch failed, continuing with primary:', err);
    }
  }

  return { videoPlaylist, audioPlaylist, selectedVariant };
}

interface ScheduledSegmentJob {
  kind: 'video' | 'audio';
  segIndex: number;
  seg: HlsSegment;
}

/**
 * Merges video and optional separate audio segments into a chronological schedule
 * so A/V chunks are interleaved in mdat and share one bounded reorder window.
 */
function buildInterleavedSegmentSchedule(
  videoPlaylist: ParsedMediaPlaylist,
  audioPlaylist?: ParsedMediaPlaylist
): ScheduledSegmentJob[] {
  const vSegs = videoPlaylist.segments;
  if (!audioPlaylist || audioPlaylist.segments.length === 0) {
    return vSegs.map((seg, segIndex) => ({ kind: 'video', segIndex, seg }));
  }

  const aSegs = audioPlaylist.segments;
  const jobs: ScheduledSegmentJob[] = [];
  let vi = 0;
  let ai = 0;
  let vTime = 0;
  let aTime = 0;

  while (vi < vSegs.length || ai < aSegs.length) {
    if (ai >= aSegs.length || (vi < vSegs.length && vTime <= aTime)) {
      const seg = vSegs[vi];
      jobs.push({ kind: 'video', segIndex: vi, seg });
      vTime += seg.duration > 0 ? seg.duration : 1;
      vi++;
    } else {
      const seg = aSegs[ai];
      jobs.push({ kind: 'audio', segIndex: ai, seg });
      aTime += seg.duration > 0 ? seg.duration : 1;
      ai++;
    }
  }

  return jobs;
}

function createProgressReporter(
  totalSegments: number,
  emitProgress: (p: HlsProgressEvent) => void
): { reportSegmentDone: (bytesDelta: number, skipped?: boolean) => void; getBytesReceived: () => number } {
  let completedSegments = 0;
  let skippedSegments = 0;
  let bytesReceived = 0;
  let lastSampleTime = Date.now();
  let lastSampleBytes = 0;
  let smoothedSpeed = 0;

  const reportSegmentDone = (bytesDelta: number, skipped = false): void => {
    completedSegments++;
    if (skipped) skippedSegments++;
    bytesReceived += bytesDelta;

    const now = Date.now();
    const dt = (now - lastSampleTime) / 1000;
    if (dt >= 0.35 || completedSegments === totalSegments) {
      const instant = dt > 0 ? (bytesReceived - lastSampleBytes) / dt : 0;
      smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.65 + instant * 0.35 : instant;
      lastSampleTime = now;
      lastSampleBytes = bytesReceived;
    }

    const downloadPercent = totalSegments > 0 ? Math.round((completedSegments / totalSegments) * 92) : 0;
    const skipNote = skippedSegments > 0 ? `（略過 ${skippedSegments} 個失效分片）` : '';
    emitProgress({
      phase: 'downloading',
      completedSegments,
      totalSegments,
      bytesReceived,
      speedBps: smoothedSpeed,
      percent: Math.min(92, downloadPercent),
      detail: `下載並寫入分片 ${completedSegments}/${totalSegments}${skipNote}`,
    });
  };

  return {
    reportSegmentDone,
    getBytesReceived: () => bytesReceived,
  };
}

/**
 * Streaming end-to-end HLS downloader & MP4 remuxer.
 * Downloads segments with a bounded sliding reorder window, demuxes each segment
 * in order, and immediately streams sample payloads into the provided SeekableByteSink
 * (OPFS / File System Access / MemorySeekableSink) to keep RAM usage O(window + metadata).
 */
export async function downloadAndMuxHlsToSink(
  options: HlsStreamDownloadOptions
): Promise<HlsStreamDownloadResult> {
  const fetcher = options.fetcher ?? defaultFetcher;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;

  options.onProgress?.({
    phase: 'probing',
    completedSegments: 0,
    totalSegments: 0,
    bytesReceived: 0,
    speedBps: 0,
    percent: 0,
    detail: '正在解析 HLS 播放清單…',
  });

  const resolved = await resolveHlsPlaylists(options, fetcher, maxRetries, options.onSegmentHosts);
  return muxResolvedPlaylistsToSink(resolved, options);
}

class WebmTrackStreamDemuxer {
  private readonly demuxer = new WebmDemuxer({ zeroCopySubarray: true });
  private activeMapKey = '';
  private hasAnyNonEmptySegment = false;

  constructor(private readonly initMapCache: Map<string, Uint8Array>) {}

  demuxSegment(seg: HlsSegment, segIndex: number, raw: Uint8Array) {
    if (raw.byteLength === 0) return null;
    this.hasAnyNonEmptySegment = true;

    if (seg.discontinuity && segIndex > 0) {
      this.demuxer.markDiscontinuity();
    }
    if (seg.map) {
      const mapKey = buildMapKey(seg.map);
      if (mapKey !== this.activeMapKey) {
        const initBytes = this.initMapCache.get(mapKey);
        if (initBytes) {
          this.demuxer.parseInitSegment(initBytes);
        }
        this.activeMapKey = mapKey;
      }
    } else if (this.activeMapKey === '' && !isWebmBuffer(raw)) {
      throw new Error('不支援的 WebM 分片封裝格式（預期 EBML / Cluster）');
    }

    this.demuxer.pushSegment(raw);
    return this.demuxer.drain();
  }

  markDiscontinuity(): void {
    this.demuxer.markDiscontinuity();
  }

  hasReceivedData(): boolean {
    return this.hasAnyNonEmptySegment;
  }
}

/**
 * Streams already-resolved media playlists (HLS, or DASH MP4/WebM representations
 * mapped to the same segment model) through the demux → streaming mux pipeline.
 */
export async function muxResolvedPlaylistsToSink(
  resolved: ResolvedHlsPlaylists,
  options: Omit<HlsStreamDownloadOptions, 'playlistUrl'>
): Promise<HlsStreamDownloadResult> {
  const fetcher = options.fetcher ?? defaultFetcher;
  const concurrency = Math.max(1, Math.min(12, options.concurrency ?? DEFAULT_SEGMENT_CONCURRENCY));
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const maxReorderBufferBytes = Math.max(
    4 * 1024 * 1024,
    options.maxReorderBufferBytes ?? DEFAULT_MAX_REORDER_BUFFER_BYTES
  );
  const emitProgress = (p: HlsProgressEvent): void => {
    options.onProgress?.(p);
  };
  const { videoPlaylist, audioPlaylist, selectedVariant } = resolved;
  const outputContainer: 'mp4' | 'webm' = resolved.outputContainer === 'webm' ? 'webm' : 'mp4';

  if (options.onSegmentHosts) {
    await options.onSegmentHosts(collectSegmentHosts([videoPlaylist, audioPlaylist]));
  }

  const totalSegments = videoPlaylist.segments.length + (audioPlaylist?.segments.length ?? 0);
  const { reportSegmentDone, getBytesReceived } = createProgressReporter(totalSegments, emitProgress);

  emitProgress({
    phase: 'downloading',
    completedSegments: 0,
    totalSegments,
    bytesReceived: 0,
    speedBps: 0,
    percent: 2,
    detail: `準備串流下載 ${totalSegments} 個分片…`,
  });

  const videoMaps = await prefetchInitMaps({
    playlist: videoPlaylist,
    fetcher,
    maxRetries,
    signal: options.signal,
    waitIfPaused: options.waitIfPaused,
  });

  const audioMaps = audioPlaylist
    ? await prefetchInitMaps({
        playlist: audioPlaylist,
        fetcher,
        maxRetries,
        signal: options.signal,
        waitIfPaused: options.waitIfPaused,
      })
    : null;

  const keyCache = new AesKeyCache();
  const schedule = buildInterleavedSegmentSchedule(videoPlaylist, audioPlaylist);
  const missingBudget = createMissingSegmentBudget(totalSegments, options.maxSkippedSegments);
  const videoRefresher = createPlaylistRefresher(videoPlaylist, fetcher);
  const audioRefresher = audioPlaylist ? createPlaylistRefresher(audioPlaylist, fetcher) : undefined;
  let hasSeparateAudio = false;

  if (outputContainer === 'webm') {
    const videoDemuxer = new WebmTrackStreamDemuxer(videoMaps.initMapCache);
    const audioDemuxer = audioMaps ? new WebmTrackStreamDemuxer(audioMaps.initMapCache) : null;

    // Pre-register track metadata from init segments so Tracks header includes all tracks up front
    const initVideoTracks = [];
    const initAudioTracks = [];
    for (const initBytes of videoMaps.initMapCache.values()) {
      const parsed = parseWebmInit(initBytes);
      for (const t of parsed.tracks) {
        if (t.kind === 'video') initVideoTracks.push(t);
        else if (t.kind === 'audio' && !audioPlaylist) initAudioTracks.push(t);
      }
    }
    if (audioMaps) {
      for (const initBytes of audioMaps.initMapCache.values()) {
        const parsed = parseWebmInit(initBytes);
        for (const t of parsed.tracks) {
          if (t.kind === 'audio') initAudioTracks.push(t);
        }
      }
    }

    const expectVideo = Boolean(audioPlaylist) || initVideoTracks.length > 0;
    const expectAudio = Boolean(audioPlaylist) || initAudioTracks.length > 0;
    const webmMuxer = new StreamingWebmMuxer(options.sink, { expectVideo, expectAudio });
    if (selectedVariant) {
      webmMuxer.setFallbackVideoDimensions(selectedVariant.width, selectedVariant.height);
    }
    if (initVideoTracks[0]) webmMuxer.registerVideoTrack(initVideoTracks[0]);
    if (initAudioTracks[0]) webmMuxer.registerAudioTrack(initAudioTracks[0]);

    await streamSegmentsInOrder({
      jobs: schedule,
      concurrency,
      maxReorderBufferBytes,
      signal: options.signal,
      waitIfPaused: options.waitIfPaused,
      fetchJob: (job, segSignal) =>
        fetchAndDecryptSegment({
          seg: job.seg,
          fetcher,
          maxRetries,
          signal: segSignal,
          keyCache,
          refreshPlaylist: job.kind === 'video' ? videoRefresher : audioRefresher,
          missingBudget,
        }),
      onJobDownloaded: reportSegmentDone,
      onJobReadyInOrder: async (job, raw) => {
        if (raw === null) {
          if (job.kind === 'video') {
            videoDemuxer.markDiscontinuity();
          } else {
            audioDemuxer?.markDiscontinuity();
          }
          return;
        }
        if (job.kind === 'video') {
          const drained = videoDemuxer.demuxSegment(job.seg, job.segIndex, raw);
          if (!drained) return;
          // Register both track infos before appending blocks so single-file muxed WebM writes both tracks in header
          if (drained.video) webmMuxer.registerVideoTrack(drained.video.info);
          if (!audioPlaylist && drained.audio) webmMuxer.registerAudioTrack(drained.audio.info);
          if (drained.video) {
            await webmMuxer.appendVideoTrack(drained.video);
          }
          if (!audioPlaylist && drained.audio) {
            await webmMuxer.appendAudioTrack(drained.audio);
          }
        } else if (audioDemuxer) {
          const drained = audioDemuxer.demuxSegment(job.seg, job.segIndex, raw);
          if (drained?.audio) {
            hasSeparateAudio = true;
            await webmMuxer.appendAudioTrack(drained.audio);
          }
        }
      },
    });

    if (!videoDemuxer.hasReceivedData() && (!audioDemuxer || !audioDemuxer.hasReceivedData())) {
      throw new Error('下載的所有分片皆為空資料');
    }

    emitProgress({
      phase: 'muxing',
      completedSegments: totalSegments,
      totalSegments,
      bytesReceived: getBytesReceived(),
      speedBps: 0,
      percent: 95,
      detail: '正在寫入 WebM 索引並完成封裝…',
    });

    const finalized = await webmMuxer.finalize();

    return {
      totalBytes: finalized.totalBytes,
      durationSec: finalized.durationSec,
      width: finalized.width,
      height: finalized.height,
      selectedVariant,
      segmentCount: totalSegments,
      skippedSegments: missingBudget.skippedCount > 0 ? missingBudget.skippedCount : undefined,
      isEncrypted: videoPlaylist.isEncrypted || Boolean(audioPlaylist?.isEncrypted),
      hasSeparateAudio,
      outputContainer: 'webm',
    };
  }

  const videoDemuxer = new TrackStreamDemuxer(
    videoMaps.initMapCache,
    videoMaps.hasExplicitMaps,
    true
  );
  const audioDemuxer = audioMaps
    ? new TrackStreamDemuxer(audioMaps.initMapCache, audioMaps.hasExplicitMaps, true)
    : null;

  const muxer = new StreamingMp4Muxer(options.sink);
  if (selectedVariant) {
    muxer.setFallbackVideoDimensions(selectedVariant.width, selectedVariant.height);
  }

  await streamSegmentsInOrder({
    jobs: schedule,
    concurrency,
    maxReorderBufferBytes,
    signal: options.signal,
    waitIfPaused: options.waitIfPaused,
    fetchJob: (job, segSignal) =>
      fetchAndDecryptSegment({
        seg: job.seg,
        fetcher,
        maxRetries,
        signal: segSignal,
        keyCache,
        refreshPlaylist: job.kind === 'video' ? videoRefresher : audioRefresher,
        missingBudget,
      }),
    onJobDownloaded: reportSegmentDone,
    onJobReadyInOrder: async (job, raw) => {
      if (raw === null) {
        if (job.kind === 'video') {
          videoDemuxer.markDiscontinuity();
        } else {
          audioDemuxer?.markDiscontinuity();
        }
        return;
      }
      if (job.kind === 'video') {
        const drained = videoDemuxer.demuxSegment(job.seg, job.segIndex, raw, true);
        if (!drained) return;
        if (drained.video) {
          await muxer.appendVideoTrack(drained.video);
        }
        if (!audioPlaylist && drained.audio) {
          await muxer.appendAudioTrack(drained.audio);
        }
      } else if (audioDemuxer) {
        const drained = audioDemuxer.demuxSegment(job.seg, job.segIndex, raw, true);
        if (drained?.audio) {
          hasSeparateAudio = true;
          await muxer.appendAudioTrack(drained.audio);
        }
      }
    },
  });

  if (!videoDemuxer.hasReceivedData() && (!audioDemuxer || !audioDemuxer.hasReceivedData())) {
    throw new Error('下載的所有分片皆為空資料');
  }

  emitProgress({
    phase: 'muxing',
    completedSegments: totalSegments,
    totalSegments,
    bytesReceived: getBytesReceived(),
    speedBps: 0,
    percent: 95,
    detail: '正在寫入 MP4 索引並完成封裝…',
  });

  const finalized = await muxer.finalize();

  return {
    totalBytes: finalized.totalBytes,
    durationSec: finalized.durationSec,
    width: finalized.width,
    height: finalized.height,
    selectedVariant,
    segmentCount: totalSegments,
    skippedSegments: missingBudget.skippedCount > 0 ? missingBudget.skippedCount : undefined,
    isEncrypted: videoPlaylist.isEncrypted || Boolean(audioPlaylist?.isEncrypted),
    hasSeparateAudio,
    outputContainer: 'mp4',
  };
}

async function downloadAndDemuxMediaPlaylist(params: {
  playlist: ParsedMediaPlaylist;
  fetcher: HlsFetchFn;
  concurrency: number;
  maxRetries: number;
  maxReorderBufferBytes: number;
  signal?: AbortSignal;
  waitIfPaused?: () => Promise<void>;
  keyCache: AesKeyCache;
  onSegmentProgress: (bytesDelta: number) => void;
}): Promise<DemuxResult> {
  const {
    playlist,
    fetcher,
    concurrency,
    maxRetries,
    maxReorderBufferBytes,
    signal,
    waitIfPaused,
    keyCache,
    onSegmentProgress,
  } = params;

  if (playlist.hasDrm) {
    throw new Error(playlist.drmReason || '偵測到受 DRM 保護的加密串流，無法下載');
  }
  if (playlist.segments.length === 0) {
    throw new Error('HLS 播放清單中沒有可下載的媒體分片');
  }

  const { initMapCache, hasExplicitMaps } = await prefetchInitMaps({
    playlist,
    fetcher,
    maxRetries,
    signal,
    waitIfPaused,
  });

  const demuxer = new TrackStreamDemuxer(initMapCache, hasExplicitMaps, false);
  const jobs = playlist.segments.map((seg, segIndex) => ({ seg, segIndex }));

  await streamSegmentsInOrder({
    jobs,
    concurrency,
    maxReorderBufferBytes,
    signal,
    waitIfPaused,
    fetchJob: (job, segSignal) =>
      fetchAndDecryptSegment({
        seg: job.seg,
        fetcher,
        maxRetries,
        signal: segSignal,
        keyCache,
      }),
    onJobDownloaded: onSegmentProgress,
    onJobReadyInOrder: async (job, raw) => {
      if (raw === null) {
        demuxer.markDiscontinuity();
        return;
      }
      demuxer.demuxSegment(job.seg, job.segIndex, raw, false);
    },
  });

  return demuxer.finish();
}

/**
 * In-memory fast-start progressive MP4 downloader & muxer (kept for compatibility
 * and small-stream unit tests; demuxes segments incrementally as they arrive so
 * raw segment buffers are released immediately instead of doubling peak RAM).
 */
export async function downloadAndMuxHls(options: HlsDownloadOptions): Promise<HlsDownloadResult> {
  const fetcher = options.fetcher ?? defaultFetcher;
  const concurrency = Math.max(1, Math.min(12, options.concurrency ?? DEFAULT_SEGMENT_CONCURRENCY));
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const maxReorderBufferBytes = Math.max(
    4 * 1024 * 1024,
    options.maxReorderBufferBytes ?? DEFAULT_MAX_REORDER_BUFFER_BYTES
  );

  const emitProgress = (p: HlsProgressEvent): void => {
    options.onProgress?.(p);
  };

  emitProgress({
    phase: 'probing',
    completedSegments: 0,
    totalSegments: 0,
    bytesReceived: 0,
    speedBps: 0,
    percent: 0,
    detail: '正在解析 HLS 播放清單…',
  });

  const { videoPlaylist, audioPlaylist, selectedVariant } = await resolveHlsPlaylists(
    options,
    fetcher,
    maxRetries
  );

  const totalSegments = videoPlaylist.segments.length + (audioPlaylist?.segments.length ?? 0);
  const { reportSegmentDone, getBytesReceived } = createProgressReporter(totalSegments, emitProgress);

  emitProgress({
    phase: 'downloading',
    completedSegments: 0,
    totalSegments,
    bytesReceived: 0,
    speedBps: 0,
    percent: 2,
    detail: `準備下載 ${totalSegments} 個分片…`,
  });

  const keyCache = new AesKeyCache();

  const primaryDemux = await downloadAndDemuxMediaPlaylist({
    playlist: videoPlaylist,
    fetcher,
    concurrency,
    maxRetries,
    maxReorderBufferBytes,
    signal: options.signal,
    waitIfPaused: options.waitIfPaused,
    keyCache,
    onSegmentProgress: reportSegmentDone,
  });

  let separateAudioTrack = primaryDemux.audio;
  let hasSeparateAudio = false;
  if (audioPlaylist) {
    const audioDemux = await downloadAndDemuxMediaPlaylist({
      playlist: audioPlaylist,
      fetcher,
      concurrency,
      maxRetries,
      maxReorderBufferBytes,
      signal: options.signal,
      waitIfPaused: options.waitIfPaused,
      keyCache,
      onSegmentProgress: reportSegmentDone,
    });
    if (audioDemux.audio) {
      separateAudioTrack = audioDemux.audio;
      hasSeparateAudio = true;
    }
  }

  if (primaryDemux.video && selectedVariant) {
    if (!primaryDemux.video.width && selectedVariant.width) {
      primaryDemux.video.width = selectedVariant.width;
    }
    if (!primaryDemux.video.height && selectedVariant.height) {
      primaryDemux.video.height = selectedVariant.height;
    }
  }

  emitProgress({
    phase: 'muxing',
    completedSegments: totalSegments,
    totalSegments,
    bytesReceived: getBytesReceived(),
    speedBps: 0,
    percent: 95,
    detail: '正在前端合併封裝為 MP4…',
  });

  const mp4 = muxToMp4({
    video: primaryDemux.video,
    audio: separateAudioTrack,
  });

  return {
    mp4,
    selectedVariant,
    segmentCount: totalSegments,
    isEncrypted: videoPlaylist.isEncrypted || Boolean(audioPlaylist?.isEncrypted),
    hasSeparateAudio,
  };
}
