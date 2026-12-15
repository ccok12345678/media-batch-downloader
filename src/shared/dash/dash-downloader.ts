/**
 * MPEG-DASH downloader: resolves an MPD into concrete video/audio segment lists,
 * maps them onto the HLS media-playlist segment model and streams them through
 * the shared fMP4 demux → progressive MP4 mux pipeline.
 */

import {
  defaultFetcher,
  fetchBinary,
  fetchTextPlaylistWithUrl,
  muxResolvedPlaylistsToSink,
  type HlsFetchFn,
  type HlsProbeResult,
  type HlsStreamDownloadOptions,
  type HlsStreamDownloadResult,
  type ResolvedHlsPlaylists,
} from '../hls/hls-downloader';
import type { HlsMapInfo, HlsSegment, HlsVariant, ParsedMediaPlaylist } from '../hls/m3u8-parser';
import {
  expandRepresentationSegments,
  parseMpd,
  parseSidx,
  type DashPeriod,
  type DashRepresentation,
  type DashSegmentRef,
  type DashTrackKind,
  type ParsedMpd,
} from './mpd-parser';

export interface DashStreamDownloadOptions
  extends Omit<HlsStreamDownloadOptions, 'playlistUrl' | 'variantUri' | 'audioUri'> {
  manifestUrl: string;
  /** Representation@id of the video track chosen by the user (defaults to highest quality) */
  videoRepresentationId?: string;
  /** Representation@id of the audio track (defaults to main / highest bandwidth) */
  audioRepresentationId?: string;
}

const DEFAULT_MAX_RETRIES = 3;

export function dashRepresentationToVariant(rep: DashRepresentation): HlsVariant {
  return {
    uri: rep.id,
    bandwidth: rep.bandwidth,
    width: rep.width,
    height: rep.height,
    frameRate: rep.frameRate,
    codecs: rep.codecs,
    label: rep.label,
  };
}

/**
 * Probes an MPD and returns the same shape used by the HLS quality picker.
 * Video representations are exposed as `variants` (variant `uri` = Representation@id).
 */
export async function probeDashManifest(
  manifestUrl: string,
  options?: { signal?: AbortSignal; fetcher?: HlsFetchFn }
): Promise<HlsProbeResult> {
  const fetcher = options?.fetcher ?? defaultFetcher;
  const { text, finalUrl } = await fetchTextPlaylistWithUrl(
    manifestUrl,
    fetcher,
    options?.signal,
    2,
    'DASH 清單'
  );
  const mpd = parseMpd(text, finalUrl);
  const playable = mpd.videoRepresentations.filter((r) => !r.hasDrm);

  let unsupportedReason = mpd.unsupportedReason;
  if (!unsupportedReason && mpd.isLive) {
    unsupportedReason = '目前為 DASH 即時直播串流，無法作為完整影片下載';
  }

  return {
    url: finalUrl,
    isMaster: mpd.videoRepresentations.length > 0,
    variants: (playable.length > 0 ? playable : mpd.videoRepresentations).map(dashRepresentationToVariant),
    segmentCount: undefined,
    totalDuration: mpd.durationSec,
    isLive: mpd.isLive,
    isEncrypted: false,
    hasDrm: mpd.hasDrm,
    drmReason: mpd.drmReason,
    unsupportedReason,
  };
}

function pickRepresentation(
  candidates: DashRepresentation[],
  kind: DashTrackKind,
  preferredId: string | undefined,
  reference?: DashRepresentation
): DashRepresentation | undefined {
  const usable = candidates.filter((r) => !r.hasDrm);
  if (usable.length === 0) return undefined;

  if (preferredId) {
    const exact = usable.find((r) => r.id === preferredId);
    if (exact) return exact;
  }
  if (reference) {
    const sameId = usable.find((r) => r.id === reference.id);
    if (sameId) return sameId;
    // Closest match to the reference quality (height for video, bandwidth for audio)
    const score = (r: DashRepresentation): number =>
      kind === 'video'
        ? Math.abs((r.height ?? 0) - (reference.height ?? 0)) * 1e7 + Math.abs(r.bandwidth - reference.bandwidth)
        : Math.abs(r.bandwidth - reference.bandwidth);
    return [...usable].sort((a, b) => score(a) - score(b))[0];
  }
  return usable[0];
}

function periodRepresentations(period: DashPeriod, kind: DashTrackKind): DashRepresentation[] {
  const sets = period.adaptationSets.filter((a) => a.kind === kind);
  if (kind === 'audio') {
    // Prefer the adaptation set flagged Role=main, then document order
    sets.sort((a, b) => Number(b.isMain) - Number(a.isMain));
    const main = sets[0];
    const others = sets.slice(1).flatMap((s) => s.representations);
    return [...(main?.representations ?? []).sort((a, b) => b.bandwidth - a.bandwidth), ...others];
  }
  return sets
    .flatMap((a) => a.representations)
    .sort((a, b) => {
      const areaA = (a.width ?? 0) * (a.height ?? 0);
      const areaB = (b.width ?? 0) * (b.height ?? 0);
      if (areaB !== areaA) return areaB - areaA;
      return b.bandwidth - a.bandwidth;
    });
}

async function resolveRepresentationSegments(
  rep: DashRepresentation,
  period: DashPeriod,
  ctx: { fetcher: HlsFetchFn; maxRetries: number; signal?: AbortSignal }
): Promise<{ init?: HlsMapInfo; segments: DashSegmentRef[] }> {
  const expanded = expandRepresentationSegments(rep, period.duration);
  if (!expanded.sidx) return expanded;

  const { url, indexRange } = expanded.sidx;
  const indexBytes = await fetchBinary(url, {
    fetcher: ctx.fetcher,
    byteRange: indexRange,
    signal: ctx.signal,
    maxRetries: ctx.maxRetries,
    context: 'DASH 索引',
  });
  const refs = parseSidx(indexBytes, indexRange.offset);
  if (refs.length === 0) {
    throw new Error('DASH 索引（sidx）中沒有任何分片');
  }
  // When Initialization@range is absent the init segment conventionally precedes the index
  const init: HlsMapInfo | undefined =
    expanded.init ??
    (indexRange.offset > 0 ? { uri: url, byteRange: { offset: 0, length: indexRange.offset } } : undefined);

  return {
    init,
    segments: refs.map((r) => ({ uri: url, byteRange: r.byteRange, duration: r.duration })),
  };
}

function buildMediaPlaylist(url: string, segments: HlsSegment[]): ParsedMediaPlaylist {
  let total = 0;
  let target = 0;
  for (const s of segments) {
    total += s.duration;
    if (s.duration > target) target = s.duration;
  }
  return {
    kind: 'media',
    url,
    segments,
    targetDuration: Math.ceil(target),
    mediaSequence: 0,
    totalDuration: total,
    isLive: false,
    hasDrm: false,
    isEncrypted: false,
  };
}

async function buildTrackPlaylist(
  mpd: ParsedMpd,
  kind: DashTrackKind,
  primary: DashRepresentation,
  ctx: { fetcher: HlsFetchFn; maxRetries: number; signal?: AbortSignal }
): Promise<ParsedMediaPlaylist | undefined> {
  const segments: HlsSegment[] = [];
  let reference = primary;

  for (const period of mpd.periods) {
    const candidates = periodRepresentations(period, kind);
    if (candidates.length === 0) continue;
    const rep = candidates.includes(primary)
      ? primary
      : pickRepresentation(candidates, kind, undefined, reference);
    if (!rep) {
      throw new Error('DASH 串流部分時段受 DRM 保護，無法下載');
    }
    reference = rep;

    const resolved = await resolveRepresentationSegments(rep, period, ctx);
    resolved.segments.forEach((s, idx) => {
      const index = segments.length;
      segments.push({
        index,
        mediaSequence: index,
        uri: s.uri,
        duration: s.duration,
        byteRange: s.byteRange,
        map: resolved.init,
        discontinuity: idx === 0 && index > 0,
      });
    });
  }

  return segments.length > 0 ? buildMediaPlaylist(mpd.url, segments) : undefined;
}

/**
 * Resolves the chosen DASH representations into HLS-compatible media playlists.
 */
export async function resolveDashTracks(
  mpd: ParsedMpd,
  options: {
    videoRepresentationId?: string;
    audioRepresentationId?: string;
    fetcher?: HlsFetchFn;
    maxRetries?: number;
    signal?: AbortSignal;
  }
): Promise<ResolvedHlsPlaylists> {
  if (mpd.unsupportedReason) throw new Error(mpd.unsupportedReason);
  if (mpd.isLive) throw new Error('目前為 DASH 即時直播串流，無法作為完整影片下載');
  if (mpd.hasDrm) throw new Error(mpd.drmReason || '此 DASH 串流受 DRM 保護，無法下載');

  const ctx = {
    fetcher: options.fetcher ?? defaultFetcher,
    maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
    signal: options.signal,
  };

  const videoRep = pickRepresentation(mpd.videoRepresentations, 'video', options.videoRepresentationId);
  const firstAudioPeriod = mpd.periods.find((p) => p.adaptationSets.some((a) => a.kind === 'audio'));
  const audioRep = firstAudioPeriod
    ? pickRepresentation(periodRepresentations(firstAudioPeriod, 'audio'), 'audio', options.audioRepresentationId)
    : undefined;

  if (!videoRep && !audioRep) {
    throw new Error(
      mpd.videoRepresentations.length > 0 || mpd.audioRepresentations.length > 0
        ? '此 DASH 串流受 DRM 保護，無法下載'
        : 'DASH 清單中沒有可下載的影音軌'
    );
  }

  const videoPlaylist = videoRep ? await buildTrackPlaylist(mpd, 'video', videoRep, ctx) : undefined;
  const audioPlaylist = audioRep ? await buildTrackPlaylist(mpd, 'audio', audioRep, ctx) : undefined;

  const primary = videoPlaylist ?? audioPlaylist;
  if (!primary) {
    throw new Error('DASH 清單中沒有可下載的媒體分片');
  }

  return {
    videoPlaylist: primary,
    audioPlaylist: videoPlaylist ? audioPlaylist : undefined,
    selectedVariant: videoRep ? dashRepresentationToVariant(videoRep) : undefined,
  };
}

/**
 * Streaming end-to-end DASH downloader & MP4 remuxer (fMP4 / ISO-BMFF representations).
 */
export async function downloadAndMuxDashToSink(
  options: DashStreamDownloadOptions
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
    detail: '正在解析 DASH 清單…',
  });

  const { text, finalUrl } = await fetchTextPlaylistWithUrl(
    options.manifestUrl,
    fetcher,
    options.signal,
    maxRetries,
    'DASH 清單'
  );
  const mpd = parseMpd(text, finalUrl);

  if (options.onSegmentHosts) {
    const baseHosts = new Set<string>();
    for (const period of mpd.periods) {
      for (const as of period.adaptationSets) {
        for (const rep of as.representations) {
          try {
            const host = new URL(rep.addressing.baseUrl).hostname;
            if (host) baseHosts.add(host);
          } catch {
            // ignore
          }
        }
      }
    }
    if (baseHosts.size > 0) {
      await options.onSegmentHosts(Array.from(baseHosts));
    }
  }

  const resolved = await resolveDashTracks(mpd, {
    videoRepresentationId: options.videoRepresentationId,
    audioRepresentationId: options.audioRepresentationId,
    fetcher,
    maxRetries,
    signal: options.signal,
  });

  return muxResolvedPlaylistsToSink(resolved, { ...options, fetcher, maxRetries });
}
