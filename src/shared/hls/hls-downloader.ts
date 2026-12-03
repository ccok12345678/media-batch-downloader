import { buildAes128Iv, decryptAes128Cbc } from './hls-crypto';
import { Fmp4Demuxer, isFmp4Buffer } from './fmp4-demuxer';
import {
  parseM3u8,
  type HlsByteRange,
  type HlsSegment,
  type HlsVariant,
  type ParsedMediaPlaylist,
} from './m3u8-parser';
import { muxToMp4, type MuxMp4Output } from './mp4-muxer';
import { isAdtsBuffer, isMpegTsBuffer, TsDemuxer } from './ts-demuxer';
import type { DemuxResult } from './hls-types';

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
  isEncrypted: boolean;
  hasSeparateAudio: boolean;
}

const DEFAULT_SEGMENT_CONCURRENCY = 6;
const DEFAULT_MAX_RETRIES = 3;

function defaultFetcher(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, {
    credentials: 'include',
    ...init,
  });
}

function buildRangeHeader(byteRange?: HlsByteRange): HeadersInit | undefined {
  if (!byteRange) return undefined;
  const end = byteRange.offset + byteRange.length - 1;
  return { Range: `bytes=${byteRange.offset}-${end}` };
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

async function fetchWithRetry(
  url: string,
  opts: {
    fetcher: HlsFetchFn;
    headers?: HeadersInit;
    signal?: AbortSignal;
    maxRetries: number;
  }
): Promise<Response> {
  let lastError: unknown;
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
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 429 && resp.status !== 408) {
          throw new Error(`HTTP ${resp.status} ${resp.statusText || ''}`.trim());
        }
        throw new Error(`HTTP ${resp.status}`);
      }
      return resp;
    } catch (err) {
      if (opts.signal?.aborted || (err as { name?: string })?.name === 'AbortError') {
        throw new DOMException('已取消下載', 'AbortError');
      }
      lastError = err;
      if (attempt < opts.maxRetries) {
        await sleep(350 * Math.pow(2, attempt), opts.signal);
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function fetchTextPlaylist(
  url: string,
  fetcher: HlsFetchFn,
  signal?: AbortSignal,
  maxRetries = DEFAULT_MAX_RETRIES
): Promise<string> {
  const resp = await fetchWithRetry(url, { fetcher, signal, maxRetries });
  return resp.text();
}

async function fetchBinary(
  url: string,
  opts: {
    fetcher: HlsFetchFn;
    byteRange?: HlsByteRange;
    signal?: AbortSignal;
    maxRetries: number;
  }
): Promise<Uint8Array> {
  const resp = await fetchWithRetry(url, {
    fetcher: opts.fetcher,
    headers: buildRangeHeader(opts.byteRange),
    signal: opts.signal,
    maxRetries: opts.maxRetries,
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
  const text = await fetchTextPlaylist(playlistUrl, fetcher, options?.signal, 2);
  const parsed = parseM3u8(text, playlistUrl);

  if (parsed.kind === 'master') {
    return {
      url: playlistUrl,
      isMaster: true,
      variants: parsed.variants,
      hasDrm: parsed.hasDrm,
      drmReason: parsed.hasDrm ? '此串流宣告使用 DRM 加密，無法下載' : undefined,
    };
  }

  return {
    url: playlistUrl,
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

async function downloadAndDemuxMediaPlaylist(params: {
  playlist: ParsedMediaPlaylist;
  fetcher: HlsFetchFn;
  concurrency: number;
  maxRetries: number;
  signal?: AbortSignal;
  waitIfPaused?: () => Promise<void>;
  keyCache: Map<string, Uint8Array>;
  onSegmentProgress: (bytesDelta: number) => void;
}): Promise<DemuxResult> {
  const {
    playlist,
    fetcher,
    concurrency,
    maxRetries,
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

  const getKeyBytes = async (uri: string): Promise<Uint8Array> => {
    const cached = keyCache.get(uri);
    if (cached) return cached;
    const raw = await fetchBinary(uri, { fetcher, signal, maxRetries });
    keyCache.set(uri, raw);
    return raw;
  };

  // Pre-fetch any unique #EXT-X-MAP init segments
  const initMapCache = new Map<string, Uint8Array>();
  const uniqueMaps = new Map<string, NonNullable<HlsSegment['map']>>();
  for (const seg of playlist.segments) {
    if (seg.map) {
      const mapKey = `${seg.map.uri}|${seg.map.byteRange?.offset ?? ''}:${seg.map.byteRange?.length ?? ''}`;
      if (!uniqueMaps.has(mapKey)) {
        uniqueMaps.set(mapKey, seg.map);
      }
    }
  }

  for (const [mapKey, mapInfo] of uniqueMaps.entries()) {
    if (waitIfPaused) await waitIfPaused();
    const bytes = await fetchBinary(mapInfo.uri, {
      fetcher,
      byteRange: mapInfo.byteRange,
      signal,
      maxRetries,
    });
    initMapCache.set(mapKey, bytes);
  }

  // Download all segments concurrently, preserving exact segment order
  const segmentBuffers = new Array<Uint8Array>(playlist.segments.length);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < playlist.segments.length) {
      if (signal?.aborted) {
        throw new DOMException('已取消下載', 'AbortError');
      }
      if (waitIfPaused) {
        await waitIfPaused();
      }
      const idx = cursor++;
      const seg = playlist.segments[idx];

      let raw = await fetchBinary(seg.uri, {
        fetcher,
        byteRange: seg.byteRange,
        signal,
        maxRetries,
      });

      if (seg.key && seg.key.method === 'AES-128') {
        if (!seg.key.uri) {
          throw new Error('AES-128 加密串流缺少金鑰 URI');
        }
        const keyBytes = await getKeyBytes(seg.key.uri);
        const iv = buildAes128Iv(seg.mediaSequence, seg.key.iv);
        raw = await decryptAes128Cbc(raw, keyBytes, iv);
      }

      segmentBuffers[idx] = raw;
      onSegmentProgress(raw.byteLength);
    }
  };

  const workerCount = Math.max(1, Math.min(concurrency, playlist.segments.length));
  await Promise.all(Array.from({ length: workerCount }, worker));

  if (signal?.aborted) {
    throw new DOMException('已取消下載', 'AbortError');
  }

  // Auto-detect container format (fMP4 vs MPEG-TS / ADTS)
  const firstNonEmpty = segmentBuffers.find((b) => b && b.byteLength > 0);
  if (!firstNonEmpty) {
    throw new Error('下載的所有分片皆為空資料');
  }

  const useFmp4 = uniqueMaps.size > 0 || isFmp4Buffer(firstNonEmpty);

  if (useFmp4) {
    const fmp4Demuxer = new Fmp4Demuxer();
    let activeMapKey = '';

    for (let i = 0; i < playlist.segments.length; i++) {
      const seg = playlist.segments[i];
      if (seg.discontinuity && i > 0) {
        fmp4Demuxer.markDiscontinuity();
      }
      if (seg.map) {
        const mapKey = `${seg.map.uri}|${seg.map.byteRange?.offset ?? ''}:${seg.map.byteRange?.length ?? ''}`;
        if (mapKey !== activeMapKey) {
          const initBytes = initMapCache.get(mapKey);
          if (initBytes) {
            fmp4Demuxer.appendInitSegment(initBytes);
          }
          activeMapKey = mapKey;
        }
      }
      fmp4Demuxer.appendMediaSegment(segmentBuffers[i]);
    }
    return fmp4Demuxer.finish();
  }

  if (isMpegTsBuffer(firstNonEmpty) || isAdtsBuffer(firstNonEmpty)) {
    const tsDemuxer = new TsDemuxer();
    for (let i = 0; i < playlist.segments.length; i++) {
      const seg = playlist.segments[i];
      if (seg.discontinuity && i > 0) {
        tsDemuxer.markDiscontinuity();
      }
      tsDemuxer.appendSegment(segmentBuffers[i], seg.duration);
    }
    return tsDemuxer.finish();
  }

  throw new Error('不支援的 HLS 分片封裝格式（預期 MPEG-TS、fMP4 或 ADTS AAC）');
}

/**
 * Full end-to-end frontend HLS downloader & progressive MP4 muxer.
 */
export async function downloadAndMuxHls(options: HlsDownloadOptions): Promise<HlsDownloadResult> {
  const fetcher = options.fetcher ?? defaultFetcher;
  const concurrency = Math.max(1, Math.min(12, options.concurrency ?? DEFAULT_SEGMENT_CONCURRENCY));
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;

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

  // Step 1: Resolve master vs media playlist
  let mediaUrl = options.variantUri || options.playlistUrl;
  let audioUrl = options.audioUri;
  let selectedVariant: HlsVariant | undefined;

  const rootText = await fetchTextPlaylist(options.playlistUrl, fetcher, options.signal, maxRetries);
  const rootParsed = parseM3u8(rootText, options.playlistUrl);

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

    const mediaText = await fetchTextPlaylist(mediaUrl, fetcher, options.signal, maxRetries);
    const mediaParsed = parseM3u8(mediaText, mediaUrl);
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

  let audioPlaylist: ParsedMediaPlaylist | undefined;
  if (audioUrl && audioUrl !== mediaUrl) {
    try {
      const audioText = await fetchTextPlaylist(audioUrl, fetcher, options.signal, maxRetries);
      const audioParsed = parseM3u8(audioText, audioUrl);
      if (audioParsed.kind === 'media' && !audioParsed.hasDrm && audioParsed.segments.length > 0) {
        audioPlaylist = audioParsed;
      }
    } catch (err) {
      console.warn('[hls-downloader] Separate audio playlist fetch failed, continuing with primary:', err);
    }
  }

  const totalSegments = videoPlaylist.segments.length + (audioPlaylist?.segments.length ?? 0);
  let completedSegments = 0;
  let bytesReceived = 0;
  let lastSampleTime = Date.now();
  let lastSampleBytes = 0;
  let smoothedSpeed = 0;

  const reportSegmentDone = (bytesDelta: number): void => {
    completedSegments++;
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
    emitProgress({
      phase: 'downloading',
      completedSegments,
      totalSegments,
      bytesReceived,
      speedBps: smoothedSpeed,
      percent: Math.min(92, downloadPercent),
      detail: `下載分片 ${completedSegments}/${totalSegments}`,
    });
  };

  emitProgress({
    phase: 'downloading',
    completedSegments: 0,
    totalSegments,
    bytesReceived: 0,
    speedBps: 0,
    percent: 2,
    detail: `準備下載 ${totalSegments} 個分片…`,
  });

  const keyCache = new Map<string, Uint8Array>();

  // Step 2: Download & demux primary (video or muxed) playlist
  const primaryDemux = await downloadAndDemuxMediaPlaylist({
    playlist: videoPlaylist,
    fetcher,
    concurrency,
    maxRetries,
    signal: options.signal,
    waitIfPaused: options.waitIfPaused,
    keyCache,
    onSegmentProgress: reportSegmentDone,
  });

  // Step 3: Download & demux optional separate audio playlist
  let separateAudioTrack = primaryDemux.audio;
  let hasSeparateAudio = false;
  if (audioPlaylist) {
    const audioDemux = await downloadAndDemuxMediaPlaylist({
      playlist: audioPlaylist,
      fetcher,
      concurrency,
      maxRetries,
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

  // Fill variant dimensions if demuxer didn't extract them
  if (primaryDemux.video && selectedVariant) {
    if (!primaryDemux.video.width && selectedVariant.width) {
      primaryDemux.video.width = selectedVariant.width;
    }
    if (!primaryDemux.video.height && selectedVariant.height) {
      primaryDemux.video.height = selectedVariant.height;
    }
  }

  // Step 4: Mux into progressive MP4
  emitProgress({
    phase: 'muxing',
    completedSegments: totalSegments,
    totalSegments,
    bytesReceived,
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
