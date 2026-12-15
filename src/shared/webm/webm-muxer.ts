/**
 * Streaming progressive WebM muxer targeting SeekableByteSink (OPFS / File System Access / Memory).
 *
 * Writes a standards-compliant, seekable WebM file incrementally:
 *   [EBML Header]
 *   [Segment (8-byte VINT size patched on finalize)]
 *     [SeekHead (reserved 96-byte slot patched on finalize -> Info, Tracks, Cues)]
 *     [Info (TimestampScale = 1ms, float64 Duration patched on finalize)]
 *     [Tracks (preserves CodecPrivate, CodecDelay, SeekPreRoll, Colour/HDR, etc.)]
 *     [Cluster 0 ... Cluster N (chronologically interleaved A/V, exact sizes)]
 *     [Cues (cluster seek index)]
 */

import type { SeekableByteSink, StreamingMp4FinalizeResult } from '../hls/mp4-muxer';
import {
  DEFAULT_TIMESTAMP_SCALE,
  EBML_ID,
  concatBytes,
  ebmlElement,
  ebmlFloat64,
  ebmlInt,
  ebmlString,
  ebmlUint,
  ebmlVoid,
  encodeElementId,
  encodeFloat64Bytes,
  encodeVintValue,
} from './ebml';
import type { WebmDemuxedBlock, WebmDemuxedTrack, WebmTrackInfo } from './webm-demuxer';

const SEEK_HEAD_RESERVATION_BYTES = 96;
const TARGET_VIDEO_CLUSTER_INTERVAL_MS = 1000;
const TARGET_AUDIO_ONLY_CLUSTER_INTERVAL_MS = 5000;
const MAX_CLUSTER_SPAN_MS = 30_000;
const MAX_CLUSTER_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_PENDING_QUEUE_BYTES = 32 * 1024 * 1024; // 32 MiB safety cap for imbalanced streams

interface CueRecord {
  timeMs: number;
  clusterRelOffset: number;
  trackNumber: number;
}

export interface StreamingWebmMuxerOptions {
  /** Whether separate video track segments are expected */
  expectVideo?: boolean;
  /** Whether separate audio track segments are expected */
  expectAudio?: boolean;
}

function buildTrackEntryElement(info: WebmTrackInfo, trackNumber: number, trackUid: number): Uint8Array {
  return ebmlElement(
    EBML_ID.TrackEntry,
    ebmlUint(EBML_ID.TrackNumber, trackNumber),
    ebmlUint(EBML_ID.TrackUID, trackUid),
    ...info.rawChildren
  );
}

function buildSeekEntry(elementId: number, relativeOffset: number): Uint8Array {
  return ebmlElement(
    EBML_ID.Seek,
    ebmlElement(EBML_ID.SeekID, encodeElementId(elementId)),
    ebmlUint(EBML_ID.SeekPosition, relativeOffset)
  );
}

function serializeBlockPayloadHeader(
  trackNumber: number,
  relTimeMs: number,
  flags: number,
  payload: Uint8Array
): Uint8Array {
  const trackVint = encodeVintValue(trackNumber);
  const out = new Uint8Array(trackVint.byteLength + 3 + payload.byteLength);
  out.set(trackVint, 0);
  const view = new DataView(out.buffer);
  view.setInt16(trackVint.byteLength, relTimeMs, false);
  out[trackVint.byteLength + 2] = flags & 0xff;
  out.set(payload, trackVint.byteLength + 3);
  return out;
}

function serializeBlockElement(
  trackNumber: number,
  relTimeMs: number,
  block: WebmDemuxedBlock
): Uint8Array {
  if (!block.needsBlockGroup) {
    // SimpleBlock: bit 7 is keyframe flag, bits 0..6 preserve lacing / invisible / discardable
    const simpleFlags = (block.flags & 0x7f) | (block.isKeyframe ? 0x80 : 0x00);
    const body = serializeBlockPayloadHeader(trackNumber, relTimeMs, simpleFlags, block.payload);
    return ebmlElement(EBML_ID.SimpleBlock, body);
  }

  // BlockGroup: Block header clears bit 7; non-keyframe indicated by ReferenceBlock
  const blockFlags = block.flags & 0x7f;
  const blockBody = serializeBlockPayloadHeader(trackNumber, relTimeMs, blockFlags, block.payload);
  const children: Uint8Array[] = [ebmlElement(EBML_ID.Block, blockBody)];

  if (block.durationMs !== undefined && block.durationMs >= 0) {
    children.push(ebmlUint(EBML_ID.BlockDuration, block.durationMs));
  }
  if (!block.isKeyframe) {
    children.push(ebmlInt(EBML_ID.ReferenceBlock, -1));
  }
  if (block.discardPaddingNs !== undefined) {
    children.push(ebmlInt(EBML_ID.DiscardPadding, block.discardPaddingNs));
  }
  if (block.rawBlockAdditions) {
    children.push(block.rawBlockAdditions);
  }

  return ebmlElement(EBML_ID.BlockGroup, ...children);
}

export class StreamingWebmMuxer {
  private readonly expectVideo: boolean;
  private readonly expectAudio: boolean;

  private videoInfo: WebmTrackInfo | null = null;
  private audioInfo: WebmTrackInfo | null = null;
  private fallbackWidth?: number;
  private fallbackHeight?: number;

  private headerWritten = false;
  private videoTrackNumber = 1;
  private audioTrackNumber = 2;

  private currentFileOffset = 0;
  private segmentSizeOffset = 0;
  private segmentDataOffset = 0;
  private seekHeadOffset = 0;
  private infoRelOffset = 0;
  private tracksRelOffset = 0;
  private durationValueOffset = 0;

  private baseTimeMs: number | null = null;
  private maxEndTimeMs = 0;

  // Chronological interleaving queues
  private pendingVideo: WebmDemuxedBlock[] = [];
  private pendingAudio: WebmDemuxedBlock[] = [];
  private pendingVideoBytes = 0;
  private pendingAudioBytes = 0;

  // Currently open Cluster buffer (flushed every ~1–5s with exact size)
  private openClusterTimeMs: number | null = null;
  private openClusterElements: Uint8Array[] = [];
  private openClusterBytes = 0;
  private openClusterHasCue = false;

  private cues: CueRecord[] = [];
  private totalBlocksWritten = 0;

  constructor(
    private readonly sink: SeekableByteSink,
    options?: StreamingWebmMuxerOptions
  ) {
    this.expectVideo = options?.expectVideo ?? true;
    this.expectAudio = options?.expectAudio ?? false;
  }

  setFallbackVideoDimensions(width?: number, height?: number): void {
    if (width && width > 0) this.fallbackWidth = width;
    if (height && height > 0) this.fallbackHeight = height;
  }

  registerVideoTrack(info: WebmTrackInfo): void {
    if (!this.videoInfo) {
      this.videoInfo = info;
    }
  }

  registerAudioTrack(info: WebmTrackInfo): void {
    if (!this.audioInfo) {
      this.audioInfo = info;
    }
  }

  async appendVideoTrack(track: WebmDemuxedTrack): Promise<void> {
    if (!this.videoInfo) {
      this.videoInfo = track.info;
    }
    for (let i = 0; i < track.blocks.length; i++) {
      const b = track.blocks[i];
      this.pendingVideo.push(b);
      this.pendingVideoBytes += b.payload.byteLength;
    }
    await this.drainReadyBlocks(false);
  }

  async appendAudioTrack(track: WebmDemuxedTrack): Promise<void> {
    if (!this.audioInfo) {
      this.audioInfo = track.info;
    }
    for (let i = 0; i < track.blocks.length; i++) {
      const b = track.blocks[i];
      this.pendingAudio.push(b);
      this.pendingAudioBytes += b.payload.byteLength;
    }
    await this.drainReadyBlocks(false);
  }

  private async writeBytes(data: Uint8Array): Promise<void> {
    if (data.byteLength === 0) return;
    await this.sink.write(data);
    this.currentFileOffset += data.byteLength;
  }

  private canWriteHeader(force: boolean): boolean {
    if (this.headerWritten) return true;
    if (!this.videoInfo && !this.audioInfo) return false;
    if (force) return true;
    if (this.expectVideo && !this.videoInfo) return false;
    if (this.expectAudio && !this.audioInfo) return false;
    return true;
  }

  private async writeHeader(): Promise<void> {
    if (this.headerWritten) return;
    if (!this.videoInfo && !this.audioInfo) {
      throw new Error('沒有可封裝的 WebM 影音資料');
    }

    this.headerWritten = true;
    this.videoTrackNumber = 1;
    this.audioTrackNumber = this.videoInfo ? 2 : 1;

    // 1. EBML Header
    const ebmlHeader = ebmlElement(
      EBML_ID.EBML,
      ebmlUint(EBML_ID.EBMLVersion, 1),
      ebmlUint(EBML_ID.EBMLReadVersion, 1),
      ebmlUint(EBML_ID.EBMLMaxIDLength, 4),
      ebmlUint(EBML_ID.EBMLMaxSizeLength, 8),
      ebmlString(EBML_ID.DocType, 'webm'),
      ebmlUint(EBML_ID.DocTypeVersion, 4),
      ebmlUint(EBML_ID.DocTypeReadVersion, 2)
    );
    await this.writeBytes(ebmlHeader);

    // 2. Segment Header (4-byte ID + 8-byte VINT size placeholder patched in finalize)
    const segIdBytes = encodeElementId(EBML_ID.Segment);
    const segUnknownSize = encodeVintValue(-1, 8);
    await this.writeBytes(segIdBytes);
    this.segmentSizeOffset = this.currentFileOffset;
    await this.writeBytes(segUnknownSize);
    this.segmentDataOffset = this.currentFileOffset;

    // 3. Reserved SeekHead slot (initially Void; patched with SeekHead + Void in finalize)
    this.seekHeadOffset = this.currentFileOffset;
    await this.writeBytes(ebmlVoid(SEEK_HEAD_RESERVATION_BYTES));

    // 4. Info element (Duration float64 value offset recorded for finalize patch)
    this.infoRelOffset = this.currentFileOffset - this.segmentDataOffset;
    const tsScaleEl = ebmlUint(EBML_ID.TimestampScale, DEFAULT_TIMESTAMP_SCALE);
    const durationEl = ebmlFloat64(EBML_ID.Duration, 0);
    const muxingAppEl = ebmlString(EBML_ID.MuxingApp, 'MediaBatchDownloader');
    const writingAppEl = ebmlString(EBML_ID.WritingApp, 'MediaBatchDownloader');

    const infoPayload = concatBytes([tsScaleEl, durationEl, muxingAppEl, writingAppEl]);
    const infoIdBytes = encodeElementId(EBML_ID.Info);
    const infoSizeBytes = encodeVintValue(infoPayload.byteLength);
    // Duration element layout: [0x44, 0x89] (2B) + [0x88] (1B size=8) + [8B float64]
    this.durationValueOffset =
      this.currentFileOffset +
      infoIdBytes.byteLength +
      infoSizeBytes.byteLength +
      tsScaleEl.byteLength +
      3;
    await this.writeBytes(concatBytes([infoIdBytes, infoSizeBytes, infoPayload]));

    // 5. Tracks element
    this.tracksRelOffset = this.currentFileOffset - this.segmentDataOffset;
    const trackEntries: Uint8Array[] = [];
    if (this.videoInfo) {
      trackEntries.push(buildTrackEntryElement(this.videoInfo, this.videoTrackNumber, 1));
    }
    if (this.audioInfo) {
      trackEntries.push(
        buildTrackEntryElement(this.audioInfo, this.audioTrackNumber, this.videoInfo ? 2 : 1)
      );
    }
    await this.writeBytes(ebmlElement(EBML_ID.Tracks, ...trackEntries));
  }

  private async drainReadyBlocks(flushAll: boolean): Promise<void> {
    if (!this.canWriteHeader(flushAll)) return;
    if (this.pendingVideo.length === 0 && this.pendingAudio.length === 0) return;

    const dualMode = this.expectVideo && this.expectAudio && !flushAll;
    let watermarkMs = Number.POSITIVE_INFINITY;

    if (dualMode) {
      const bothPresent = this.pendingVideo.length > 0 && this.pendingAudio.length > 0;
      const queueOverloaded =
        this.pendingVideoBytes > MAX_PENDING_QUEUE_BYTES ||
        this.pendingAudioBytes > MAX_PENDING_QUEUE_BYTES;

      if (!bothPresent && !queueOverloaded) {
        return;
      }

      if (bothPresent) {
        const lastVideoMs = this.pendingVideo[this.pendingVideo.length - 1].timeMs;
        const lastAudioMs = this.pendingAudio[this.pendingAudio.length - 1].timeMs;
        watermarkMs = Math.min(lastVideoMs, lastAudioMs);
      } else {
        // Safety valve: one track is unusually behind/empty; emit half the queued track
        watermarkMs = Number.POSITIVE_INFINITY;
      }
    }

    if (!this.headerWritten) {
      await this.writeHeader();
    }

    // Initialize zero-based timeline origin from earliest queued block
    if (this.baseTimeMs === null) {
      let minTime = Number.POSITIVE_INFINITY;
      if (this.pendingVideo.length > 0) minTime = Math.min(minTime, this.pendingVideo[0].timeMs);
      if (this.pendingAudio.length > 0) minTime = Math.min(minTime, this.pendingAudio[0].timeMs);
      this.baseTimeMs = Number.isFinite(minTime) ? minTime : 0;
    }

    let vi = 0;
    let ai = 0;

    while (vi < this.pendingVideo.length || ai < this.pendingAudio.length) {
      const vBlock = vi < this.pendingVideo.length ? this.pendingVideo[vi] : null;
      const aBlock = ai < this.pendingAudio.length ? this.pendingAudio[ai] : null;

      const vEligible = vBlock !== null && vBlock.timeMs <= watermarkMs;
      const aEligible = aBlock !== null && aBlock.timeMs <= watermarkMs;

      if (!vEligible && !aEligible) break;

      if (vEligible && (!aEligible || vBlock.timeMs <= aBlock!.timeMs)) {
        await this.emitBlock('video', vBlock);
        this.pendingVideoBytes -= vBlock.payload.byteLength;
        vi++;
      } else if (aEligible) {
        await this.emitBlock('audio', aBlock);
        this.pendingAudioBytes -= aBlock.payload.byteLength;
        ai++;
      }
    }

    if (vi > 0) this.pendingVideo.splice(0, vi);
    if (ai > 0) this.pendingAudio.splice(0, ai);
  }

  private async emitBlock(kind: 'video' | 'audio', block: WebmDemuxedBlock): Promise<void> {
    const isVideo = kind === 'video';
    const trackNumber = isVideo ? this.videoTrackNumber : this.audioTrackNumber;
    const trackInfo = isVideo ? this.videoInfo : this.audioInfo;
    const normTimeMs = Math.max(0, block.timeMs - (this.baseTimeMs ?? 0));

    const fallbackDurMs =
      block.durationMs ??
      (trackInfo?.defaultDurationNs
        ? Math.max(1, Math.round(trackInfo.defaultDurationNs / 1_000_000))
        : 20);
    if (normTimeMs + fallbackDurMs > this.maxEndTimeMs) {
      this.maxEndTimeMs = normTimeMs + fallbackDurMs;
    }

    const shouldStartNewCluster = (): boolean => {
      if (this.openClusterTimeMs === null) return true;
      const rel = normTimeMs - this.openClusterTimeMs;
      if (rel > MAX_CLUSTER_SPAN_MS || rel < -32768) return true;
      if (this.openClusterBytes >= MAX_CLUSTER_BYTES) return true;
      if (this.videoInfo) {
        if (isVideo && block.isKeyframe && rel >= TARGET_VIDEO_CLUSTER_INTERVAL_MS) {
          return true;
        }
      } else if (rel >= TARGET_AUDIO_ONLY_CLUSTER_INTERVAL_MS) {
        return true;
      }
      return false;
    };

    if (shouldStartNewCluster()) {
      await this.flushOpenCluster();
      this.openClusterTimeMs = normTimeMs;
      this.openClusterElements = [];
      this.openClusterBytes = 0;
      this.openClusterHasCue = this.videoInfo ? isVideo && block.isKeyframe : true;
    }

    const clusterTime = this.openClusterTimeMs!;
    const relTimeMs = Math.max(-32768, Math.min(32767, normTimeMs - clusterTime));
    if (isVideo && block.isKeyframe && relTimeMs === 0) {
      this.openClusterHasCue = true;
    }

    const blockEl = serializeBlockElement(trackNumber, relTimeMs, block);
    this.openClusterElements.push(blockEl);
    this.openClusterBytes += blockEl.byteLength;
    this.totalBlocksWritten++;
  }

  private async flushOpenCluster(): Promise<void> {
    if (this.openClusterTimeMs === null || this.openClusterElements.length === 0) return;

    if (this.openClusterHasCue || this.cues.length === 0) {
      this.cues.push({
        timeMs: this.openClusterTimeMs,
        clusterRelOffset: this.currentFileOffset - this.segmentDataOffset,
        trackNumber: this.videoInfo ? this.videoTrackNumber : this.audioTrackNumber,
      });
    }

    const clusterEl = ebmlElement(
      EBML_ID.Cluster,
      ebmlUint(EBML_ID.Timestamp, this.openClusterTimeMs),
      ...this.openClusterElements
    );
    await this.writeBytes(clusterEl);

    this.openClusterTimeMs = null;
    this.openClusterElements = [];
    this.openClusterBytes = 0;
    this.openClusterHasCue = false;
  }

  async finalize(): Promise<StreamingMp4FinalizeResult> {
    await this.drainReadyBlocks(true);
    await this.flushOpenCluster();

    if (!this.headerWritten || this.totalBlocksWritten === 0) {
      throw new Error('沒有可封裝的 WebM 影音資料');
    }

    // Write Cues at the end of the Segment
    let cuesRelOffset: number | undefined;
    if (this.cues.length > 0) {
      cuesRelOffset = this.currentFileOffset - this.segmentDataOffset;
      const cuePoints = this.cues.map((c) =>
        ebmlElement(
          EBML_ID.CuePoint,
          ebmlUint(EBML_ID.CueTime, c.timeMs),
          ebmlElement(
            EBML_ID.CueTrackPositions,
            ebmlUint(EBML_ID.CueTrack, c.trackNumber),
            ebmlUint(EBML_ID.CueClusterPosition, c.clusterRelOffset)
          )
        )
      );
      await this.writeBytes(ebmlElement(EBML_ID.Cues, ...cuePoints));
    }

    // Patch Info.Duration (float64 in TimestampScale = 1ms ticks)
    const durationMs = Math.max(1, this.maxEndTimeMs);
    await this.sink.writeAt(this.durationValueOffset, encodeFloat64Bytes(durationMs));

    // Patch SeekHead inside reserved 96-byte slot
    const seekEntries: Uint8Array[] = [
      buildSeekEntry(EBML_ID.Info, this.infoRelOffset),
      buildSeekEntry(EBML_ID.Tracks, this.tracksRelOffset),
    ];
    if (cuesRelOffset !== undefined) {
      seekEntries.push(buildSeekEntry(EBML_ID.Cues, cuesRelOffset));
    }
    const seekHeadEl = ebmlElement(EBML_ID.SeekHead, ...seekEntries);
    const padBytes = SEEK_HEAD_RESERVATION_BYTES - seekHeadEl.byteLength;
    if (padBytes === 0) {
      await this.sink.writeAt(this.seekHeadOffset, seekHeadEl);
    } else if (padBytes >= 2) {
      await this.sink.writeAt(this.seekHeadOffset, concatBytes([seekHeadEl, ebmlVoid(padBytes)]));
    }

    // Patch Segment 8-byte VINT size
    const segmentPayloadSize = this.currentFileOffset - this.segmentDataOffset;
    await this.sink.writeAt(this.segmentSizeOffset, encodeVintValue(segmentPayloadSize, 8));

    const totalBytes = this.currentFileOffset;
    await this.sink.close();

    const width = this.videoInfo?.width || this.fallbackWidth;
    const height = this.videoInfo?.height || this.fallbackHeight;

    // Release metadata promptly
    this.cues = [];
    this.pendingVideo = [];
    this.pendingAudio = [];

    return {
      totalBytes,
      durationSec: durationMs / 1000,
      width,
      height,
    };
  }
}
