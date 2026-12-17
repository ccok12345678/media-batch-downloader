/**
 * Pure TypeScript WebM / Matroska (EBML) demuxer & Cues index parser.
 *
 * Designed for streaming MPEG-DASH WebM representations (VP8 / VP9 / AV1 video,
 * Opus / Vorbis audio) with SegmentTemplate, SegmentList, SegmentBase (+ Cues),
 * and single-file BaseURL layouts.
 */

import type { HlsByteRange } from '../hls/m3u8-parser';
import {
  DEFAULT_TIMESTAMP_SCALE,
  EBML_ID,
  TOP_LEVEL_SEGMENT_CHILDREN,
  WEBM_TRACK_TYPE_AUDIO,
  WEBM_TRACK_TYPE_VIDEO,
  iterateEbmlElements,
  readEbmlFloat,
  readEbmlInt,
  readEbmlString,
  readEbmlUint,
  readElementId,
  readVintValue,
  type EbmlElement,
} from './ebml';

export interface WebmTrackInfo {
  trackNumber: number;
  kind: 'video' | 'audio';
  codecId: string;
  width?: number;
  height?: number;
  sampleRate?: number;
  channels?: number;
  /** Default frame duration in nanoseconds (Matroska DefaultDuration) */
  defaultDurationNs?: number;
  /** Raw serialized child elements of TrackEntry excluding TrackNumber/TrackUID */
  rawChildren: Uint8Array[];
}

export interface WebmInitInfo {
  timestampScale: number;
  durationSec?: number;
  /** File byte offset where Segment payload begins (needed to resolve CueClusterPosition) */
  segmentDataOffset: number;
  /** File byte offset one past the end of Segment payload, if Segment size is finite */
  segmentEndOffset?: number;
  tracks: WebmTrackInfo[];
}

export interface WebmDemuxedBlock {
  /** Normalized absolute presentation timestamp in milliseconds (TimestampScale = 1_000_000) */
  timeMs: number;
  /** Block flags byte from SimpleBlock / Block header (preserves lacing, invisible, discardable) */
  flags: number;
  isKeyframe: boolean;
  /** Raw frame payload bytes (after trackNumber + relTimestamp + flags) */
  payload: Uint8Array;
  /** Optional explicit duration in milliseconds (from BlockGroup.BlockDuration) */
  durationMs?: number;
  /** Optional DiscardPadding in nanoseconds (e.g. Opus end-trimming) */
  discardPaddingNs?: number;
  /** Optional raw BlockAdditions element bytes (including element header) */
  rawBlockAdditions?: Uint8Array;
  /** True when the block originated from a BlockGroup or carries extra metadata */
  needsBlockGroup: boolean;
}

export interface WebmDemuxedTrack {
  info: WebmTrackInfo;
  blocks: WebmDemuxedBlock[];
}

export interface WebmDemuxResult {
  video?: WebmDemuxedTrack;
  audio?: WebmDemuxedTrack;
}

export interface WebmCueSegmentRef {
  byteRange: HlsByteRange;
  duration: number;
}

export function isWebmBuffer(data: Uint8Array): boolean {
  if (data.byteLength < 4) return false;
  const idRes = readElementId(data, 0, Math.min(4, data.byteLength));
  if (!idRes) return false;
  return (
    idRes.value === EBML_ID.EBML ||
    idRes.value === EBML_ID.Segment ||
    idRes.value === EBML_ID.Cluster ||
    idRes.value === EBML_ID.Tracks ||
    idRes.value === EBML_ID.Info ||
    idRes.value === EBML_ID.Cues
  );
}

function parseTrackEntry(data: Uint8Array, entry: EbmlElement): WebmTrackInfo | null {
  const children = iterateEbmlElements(data, entry.dataStart, entry.end);
  let trackNumber = 0;
  let trackType = 0;
  let codecId = '';
  let width: number | undefined;
  let height: number | undefined;
  let sampleRate: number | undefined;
  let channels: number | undefined;
  let defaultDurationNs: number | undefined;
  const rawChildren: Uint8Array[] = [];

  for (const child of children) {
    switch (child.id) {
      case EBML_ID.TrackNumber:
        trackNumber = readEbmlUint(data, child.dataStart, child.end);
        continue; // Rewritten by muxer
      case EBML_ID.TrackUID:
        continue; // Rewritten by muxer
      case EBML_ID.TrackType:
        trackType = readEbmlUint(data, child.dataStart, child.end);
        break;
      case EBML_ID.CodecID:
        codecId = readEbmlString(data, child.dataStart, child.end);
        break;
      case EBML_ID.DefaultDuration:
        defaultDurationNs = readEbmlUint(data, child.dataStart, child.end);
        break;
      case EBML_ID.Video: {
        const vChildren = iterateEbmlElements(data, child.dataStart, child.end);
        for (const vc of vChildren) {
          if (vc.id === EBML_ID.PixelWidth) width = readEbmlUint(data, vc.dataStart, vc.end);
          else if (vc.id === EBML_ID.PixelHeight) height = readEbmlUint(data, vc.dataStart, vc.end);
        }
        break;
      }
      case EBML_ID.Audio: {
        const aChildren = iterateEbmlElements(data, child.dataStart, child.end);
        for (const ac of aChildren) {
          if (ac.id === EBML_ID.SamplingFrequency) {
            sampleRate = readEbmlFloat(data, ac.dataStart, ac.end);
          } else if (ac.id === EBML_ID.Channels) {
            channels = readEbmlUint(data, ac.dataStart, ac.end);
          }
        }
        break;
      }
    }

    // Copy child element verbatim so CodecPrivate, Colour/HDR, CodecDelay, SeekPreRoll, etc. are preserved
    rawChildren.push(data.slice(child.start, child.end));
  }

  if (trackNumber <= 0) return null;
  if (trackType !== WEBM_TRACK_TYPE_VIDEO && trackType !== WEBM_TRACK_TYPE_AUDIO) return null;

  return {
    trackNumber,
    kind: trackType === WEBM_TRACK_TYPE_VIDEO ? 'video' : 'audio',
    codecId,
    width,
    height,
    sampleRate,
    channels,
    defaultDurationNs,
    rawChildren,
  };
}

/**
 * Parses a WebM initialization segment (EBML + Segment + Info + Tracks).
 */
function parseInfoElement(
  data: Uint8Array,
  infoEl: EbmlElement
): { timestampScale?: number; durationTicks?: number } {
  let timestampScale: number | undefined;
  let durationTicks: number | undefined;
  for (const ic of iterateEbmlElements(data, infoEl.dataStart, infoEl.end)) {
    if (ic.id === EBML_ID.TimestampScale) {
      const scale = readEbmlUint(data, ic.dataStart, ic.end);
      if (scale > 0) timestampScale = scale;
    } else if (ic.id === EBML_ID.Duration) {
      const dur = readEbmlFloat(data, ic.dataStart, ic.end);
      if (Number.isFinite(dur) && dur > 0) durationTicks = dur;
    }
  }
  return { timestampScale, durationTicks };
}

function parseTracksElement(data: Uint8Array, tracksEl: EbmlElement): WebmTrackInfo[] {
  const tracks: WebmTrackInfo[] = [];
  for (const tc of iterateEbmlElements(data, tracksEl.dataStart, tracksEl.end)) {
    if (tc.id === EBML_ID.TrackEntry) {
      const parsed = parseTrackEntry(data, tc);
      if (parsed) tracks.push(parsed);
    }
  }
  return tracks;
}

export function parseWebmInit(data: Uint8Array): WebmInitInfo {
  const topElements = iterateEbmlElements(data, 0, data.byteLength, TOP_LEVEL_SEGMENT_CHILDREN);

  let timestampScale = DEFAULT_TIMESTAMP_SCALE;
  let durationTicks: number | undefined;
  let segmentDataOffset = 0;
  let segmentEndOffset: number | undefined;
  const tracks: WebmTrackInfo[] = [];

  const inspectSegmentChildren = (segChildren: EbmlElement[]): void => {
    for (const el of segChildren) {
      if (el.id === EBML_ID.Info) {
        const info = parseInfoElement(data, el);
        if (info.timestampScale !== undefined) timestampScale = info.timestampScale;
        if (info.durationTicks !== undefined) durationTicks = info.durationTicks;
      } else if (el.id === EBML_ID.Tracks) {
        tracks.push(...parseTracksElement(data, el));
      }
    }
  };

  const segmentEl = topElements.find((e) => e.id === EBML_ID.Segment);
  if (segmentEl) {
    segmentDataOffset = segmentEl.dataStart;
    if (!segmentEl.isUnknownSize && segmentEl.size >= 0) {
      segmentEndOffset = segmentEl.dataStart + segmentEl.size;
    }
    const segChildren = iterateEbmlElements(
      data,
      segmentEl.dataStart,
      Math.min(data.byteLength, segmentEl.end),
      TOP_LEVEL_SEGMENT_CHILDREN
    );
    inspectSegmentChildren(segChildren);
  } else {
    inspectSegmentChildren(topElements);
  }

  const durationSec =
    durationTicks !== undefined ? (durationTicks * timestampScale) / 1_000_000_000 : undefined;

  return {
    timestampScale,
    durationSec,
    segmentDataOffset,
    segmentEndOffset,
    tracks,
  };
}

/**
 * Parses a Matroska/WebM `Cues` element (used by DASH WebM SegmentBase@indexRange)
 * and resolves each CuePoint's `CueClusterPosition` into absolute byte ranges.
 */
export function parseWebmCues(
  cuesData: Uint8Array,
  options: {
    segmentDataOffset: number;
    segmentEndOffset?: number;
    indexRangeOffset: number;
    timestampScale?: number;
    totalDurationSec?: number;
  }
): WebmCueSegmentRef[] {
  const timestampScale = options.timestampScale || DEFAULT_TIMESTAMP_SCALE;
  const top = iterateEbmlElements(cuesData, 0, cuesData.byteLength, TOP_LEVEL_SEGMENT_CHILDREN);
  const cuesEl = top.find((e) => e.id === EBML_ID.Cues);
  const cueChildren = cuesEl
    ? iterateEbmlElements(cuesData, cuesEl.dataStart, cuesEl.end)
    : top;

  const byOffset = new Map<number, number>(); // absOffset -> earliest cueTimeTicks

  for (const cp of cueChildren) {
    if (cp.id !== EBML_ID.CuePoint) continue;
    let cueTime = 0;
    const positions: number[] = [];

    for (const child of iterateEbmlElements(cuesData, cp.dataStart, cp.end)) {
      if (child.id === EBML_ID.CueTime) {
        cueTime = readEbmlUint(cuesData, child.dataStart, child.end);
      } else if (child.id === EBML_ID.CueTrackPositions) {
        for (const tp of iterateEbmlElements(cuesData, child.dataStart, child.end)) {
          if (tp.id === EBML_ID.CueClusterPosition) {
            positions.push(readEbmlUint(cuesData, tp.dataStart, tp.end));
          }
        }
      }
    }

    for (const relPos of positions) {
      const absOffset = options.segmentDataOffset + relPos;
      const existing = byOffset.get(absOffset);
      if (existing === undefined || cueTime < existing) {
        byOffset.set(absOffset, cueTime);
      }
    }
  }

  if (byOffset.size === 0) {
    throw new Error('DASH WebM 索引（Cues）中沒有任何分片位置');
  }

  const sorted = Array.from(byOffset.entries()).sort((a, b) => a[0] - b[0]);
  const refs: WebmCueSegmentRef[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const [offset, timeTicks] = sorted[i];
    const timeSec = (timeTicks * timestampScale) / 1_000_000_000;

    let length: number;
    let duration: number;

    if (i + 1 < sorted.length) {
      const [nextOffset, nextTimeTicks] = sorted[i + 1];
      length = nextOffset - offset;
      duration = Math.max(0, ((nextTimeTicks - timeTicks) * timestampScale) / 1_000_000_000);
    } else {
      // Last cluster: determine end boundary from Cues-at-EOF, finite Segment end, or open-ended range
      if (options.indexRangeOffset > offset) {
        length = options.indexRangeOffset - offset;
      } else if (options.segmentEndOffset !== undefined && options.segmentEndOffset > offset) {
        length = options.segmentEndOffset - offset;
      } else {
        length = Number.POSITIVE_INFINITY;
      }

      if (options.totalDurationSec !== undefined && options.totalDurationSec > timeSec) {
        duration = options.totalDurationSec - timeSec;
      } else if (refs.length > 0) {
        duration = refs[refs.length - 1].duration;
      } else {
        duration = 0;
      }
    }

    if (length > 0) {
      refs.push({
        byteRange: { offset, length },
        duration,
      });
    }
  }

  return refs;
}

export interface WebmDemuxerOptions {
  /**
   * When true, block payloads use zero-copy subarray() views into the segment buffer.
   * Only enable when blocks are drained and written immediately after each segment.
   */
  zeroCopySubarray?: boolean;
}

export class WebmDemuxer {
  private timestampScale = DEFAULT_TIMESTAMP_SCALE;
  private tracks = new Map<number, WebmTrackInfo>();
  private blocksByTrack = new Map<number, WebmDemuxedBlock[]>();
  private lastBlockMetaByTrack = new Map<number, { timeMs: number; durationMs?: number }>();
  private discontinuityOffsetByTrack = new Map<number, number>();
  private pendingDiscontinuity = false;

  constructor(private readonly options?: WebmDemuxerOptions) {}

  markDiscontinuity(): void {
    this.pendingDiscontinuity = true;
  }

  /**
   * Parses a WebM initialization segment (EBML + Segment + Info + Tracks).
   */
  parseInitSegment(data: Uint8Array): void {
    const init = parseWebmInit(data);
    this.timestampScale = init.timestampScale;
    for (const track of init.tracks) {
      this.tracks.set(track.trackNumber, track);
      if (!this.blocksByTrack.has(track.trackNumber)) {
        this.blocksByTrack.set(track.trackNumber, []);
      }
    }
  }

  /**
   * Demuxes a WebM media segment (one or more Clusters, optionally wrapped in EBML/Segment).
   */
  pushSegment(data: Uint8Array): void {
    if (data.byteLength < 4) return;

    const segmentDiscontinuity = this.pendingDiscontinuity;
    this.pendingDiscontinuity = false;
    const adjustedTracksInSegment = new Set<number>();

    const topElements = iterateEbmlElements(data, 0, data.byteLength, TOP_LEVEL_SEGMENT_CHILDREN);

    const processElements = (elements: EbmlElement[]): void => {
      for (const el of elements) {
        if (el.id === EBML_ID.Segment) {
          const segChildren = iterateEbmlElements(
            data,
            el.dataStart,
            Math.min(data.byteLength, el.end),
            TOP_LEVEL_SEGMENT_CHILDREN
          );
          processElements(segChildren);
        } else if (el.id === EBML_ID.Info) {
          const info = parseInfoElement(data, el);
          if (info.timestampScale !== undefined) this.timestampScale = info.timestampScale;
        } else if (el.id === EBML_ID.Tracks) {
          for (const parsed of parseTracksElement(data, el)) {
            this.tracks.set(parsed.trackNumber, parsed);
            if (!this.blocksByTrack.has(parsed.trackNumber)) {
              this.blocksByTrack.set(parsed.trackNumber, []);
            }
          }
        } else if (el.id === EBML_ID.Cluster) {
          this.parseCluster(data, el, segmentDiscontinuity, adjustedTracksInSegment);
        }
      }
    };

    processElements(topElements);
  }

  private parseCluster(
    data: Uint8Array,
    cluster: EbmlElement,
    segmentDiscontinuity: boolean,
    adjustedTracksInSegment: Set<number>
  ): void {
    const children = iterateEbmlElements(data, cluster.dataStart, cluster.end);
    let clusterTimeTicks = 0;

    for (const child of children) {
      if (child.id === EBML_ID.Timestamp) {
        clusterTimeTicks = readEbmlUint(data, child.dataStart, child.end);
      } else if (child.id === EBML_ID.SimpleBlock) {
        this.parseBlockBytes(
          data,
          child.dataStart,
          child.end,
          clusterTimeTicks,
          true,
          undefined,
          undefined,
          undefined,
          segmentDiscontinuity,
          adjustedTracksInSegment
        );
      } else if (child.id === EBML_ID.BlockGroup) {
        let blockEl: EbmlElement | undefined;
        let blockDurationTicks: number | undefined;
        let hasReferenceBlock = false;
        let discardPaddingNs: number | undefined;
        let rawBlockAdditions: Uint8Array | undefined;

        for (const bgChild of iterateEbmlElements(data, child.dataStart, child.end)) {
          if (bgChild.id === EBML_ID.Block) {
            blockEl = bgChild;
          } else if (bgChild.id === EBML_ID.BlockDuration) {
            blockDurationTicks = readEbmlUint(data, bgChild.dataStart, bgChild.end);
          } else if (bgChild.id === EBML_ID.ReferenceBlock) {
            hasReferenceBlock = true;
          } else if (bgChild.id === EBML_ID.DiscardPadding) {
            discardPaddingNs = readEbmlInt(data, bgChild.dataStart, bgChild.end);
          } else if (bgChild.id === EBML_ID.BlockAdditions) {
            rawBlockAdditions = this.options?.zeroCopySubarray
              ? data.subarray(bgChild.start, bgChild.end)
              : data.slice(bgChild.start, bgChild.end);
          }
        }

        if (blockEl) {
          const durationMs =
            blockDurationTicks !== undefined
              ? Math.round((blockDurationTicks * this.timestampScale) / 1_000_000)
              : undefined;
          this.parseBlockBytes(
            data,
            blockEl.dataStart,
            blockEl.end,
            clusterTimeTicks,
            false,
            !hasReferenceBlock,
            durationMs,
            { discardPaddingNs, rawBlockAdditions },
            segmentDiscontinuity,
            adjustedTracksInSegment
          );
        }
      }
    }
  }

  private parseBlockBytes(
    data: Uint8Array,
    start: number,
    end: number,
    clusterTimeTicks: number,
    isSimpleBlock: boolean,
    blockGroupKeyframe: boolean | undefined,
    durationMs: number | undefined,
    extras: { discardPaddingNs?: number; rawBlockAdditions?: Uint8Array } | undefined,
    segmentDiscontinuity: boolean,
    adjustedTracksInSegment: Set<number>
  ): void {
    const trackRes = readVintValue(data, start, end);
    if (!trackRes || trackRes.isUnknown) return;

    const headerEnd = start + trackRes.length + 3;
    if (headerEnd > end) return;

    const trackNumber = trackRes.value;
    const track = this.tracks.get(trackNumber);
    if (!track) return;

    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const relTimeTicks = view.getInt16(start + trackRes.length, false);
    const flags = data[start + trackRes.length + 2];
    const isKeyframe = isSimpleBlock ? (flags & 0x80) !== 0 : Boolean(blockGroupKeyframe);

    const payload = this.options?.zeroCopySubarray
      ? data.subarray(headerEnd, end)
      : data.slice(headerEnd, end);

    const rawTimeMs = Math.round(((clusterTimeTicks + relTimeTicks) * this.timestampScale) / 1_000_000);

    if (segmentDiscontinuity && !adjustedTracksInSegment.has(trackNumber)) {
      adjustedTracksInSegment.add(trackNumber);
      const prevMeta = this.lastBlockMetaByTrack.get(trackNumber);
      if (prevMeta) {
        const fallbackStep =
          prevMeta.durationMs ??
          (track.defaultDurationNs ? Math.max(1, Math.round(track.defaultDurationNs / 1_000_000)) : 20);
        const expectedNext = prevMeta.timeMs + fallbackStep;
        this.discontinuityOffsetByTrack.set(trackNumber, expectedNext - rawTimeMs);
      }
    }

    const offset = this.discontinuityOffsetByTrack.get(trackNumber) ?? 0;
    const timeMs = Math.max(0, rawTimeMs + offset);

    const needsBlockGroup =
      !isSimpleBlock &&
      (durationMs !== undefined ||
        extras?.discardPaddingNs !== undefined ||
        extras?.rawBlockAdditions !== undefined);

    const block: WebmDemuxedBlock = {
      timeMs,
      flags,
      isKeyframe,
      payload,
      durationMs,
      discardPaddingNs: extras?.discardPaddingNs,
      rawBlockAdditions: extras?.rawBlockAdditions,
      needsBlockGroup,
    };

    const list = this.blocksByTrack.get(trackNumber);
    if (list) {
      list.push(block);
    } else {
      this.blocksByTrack.set(trackNumber, [block]);
    }
    this.lastBlockMetaByTrack.set(trackNumber, { timeMs, durationMs });
  }

  drain(): WebmDemuxResult {
    let video: WebmDemuxedTrack | undefined;
    let audio: WebmDemuxedTrack | undefined;

    for (const [trackNumber, info] of this.tracks.entries()) {
      const blocks = this.blocksByTrack.get(trackNumber) ?? [];
      if (blocks.length === 0) continue;

      if (info.kind === 'video' && !video) {
        video = { info, blocks };
      } else if (info.kind === 'audio' && !audio) {
        audio = { info, blocks };
      }

      this.blocksByTrack.set(trackNumber, []);
    }

    return { video, audio };
  }
}
