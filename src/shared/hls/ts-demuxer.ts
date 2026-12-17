import type { DemuxedAudioTrack, DemuxedSample, DemuxedVideoTrack, DemuxResult } from './hls-types';

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const TS_TIMESCALE = 90_000;
const PTS_WRAP = 8_589_934_592; // 2^33
const PTS_HALF_WRAP = 4_294_967_296; // 2^32

const STREAM_TYPE_MP3_1 = 0x03;
const STREAM_TYPE_MP3_2 = 0x04;
const STREAM_TYPE_AAC_ADTS = 0x0f;
const STREAM_TYPE_H264 = 0x1b;
const STREAM_TYPE_H265 = 0x24;

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += chunks[i].byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out;
}

/**
 * Exp-Golomb bitstream reader for H.264 SPS dimension parsing.
 */
class BitReader {
  private byteOffset = 0;
  private bitOffset = 0;

  constructor(private readonly data: Uint8Array) {}

  readBits(n: number): number {
    let val = 0;
    for (let i = 0; i < n; i++) {
      if (this.byteOffset >= this.data.byteLength) return val;
      const bit = (this.data[this.byteOffset] >>> (7 - this.bitOffset)) & 1;
      val = (val << 1) | bit;
      this.bitOffset++;
      if (this.bitOffset === 8) {
        this.bitOffset = 0;
        this.byteOffset++;
      }
    }
    return val;
  }

  readBit(): number {
    return this.readBits(1);
  }

  readUE(): number {
    let zeros = 0;
    while (this.byteOffset < this.data.byteLength && this.readBit() === 0 && zeros < 32) {
      zeros++;
    }
    if (zeros === 0) return 0;
    const suffix = this.readBits(zeros);
    return (1 << zeros) - 1 + suffix;
  }

  readSE(): number {
    const ue = this.readUE();
    return ue % 2 === 1 ? (ue + 1) / 2 : -(ue / 2);
  }
}

function removeEmulationPrevention(nalu: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeroCount = 0;
  for (let i = 0; i < nalu.byteLength; i++) {
    const b = nalu[i];
    if (zeroCount === 2 && b === 0x03) {
      zeroCount = 0;
      continue;
    }
    out.push(b);
    zeroCount = b === 0 ? zeroCount + 1 : 0;
  }
  return new Uint8Array(out);
}

/**
 * Parses High Profile extension fields (chroma_format_idc, bit_depth_luma/chroma_minus8)
 * from an H.264 SPS NAL unit (without start code) for ISO 14496-15 avcC boxes.
 */
export function parseH264SpsHighProfileFields(spsNalu: Uint8Array): {
  chromaFormatIdc: number;
  bitDepthLumaMinus8: number;
  bitDepthChromaMinus8: number;
} {
  const defaults = { chromaFormatIdc: 1, bitDepthLumaMinus8: 0, bitDepthChromaMinus8: 0 };
  if (spsNalu.byteLength < 5) return defaults;
  const rbsp = removeEmulationPrevention(spsNalu.subarray(1));
  if (rbsp.byteLength < 4) return defaults;

  const reader = new BitReader(rbsp);
  reader.readBits(24); // profile_idc(8), constraint_flags(8), level_idc(8)
  reader.readUE(); // seq_parameter_set_id
  const chromaFormatIdc = reader.readUE();
  if (chromaFormatIdc === 3) {
    reader.readBit(); // separate_colour_plane_flag
  }
  const bitDepthLumaMinus8 = reader.readUE();
  const bitDepthChromaMinus8 = reader.readUE();

  return {
    chromaFormatIdc: chromaFormatIdc <= 3 ? chromaFormatIdc : 1,
    bitDepthLumaMinus8: bitDepthLumaMinus8 <= 6 ? bitDepthLumaMinus8 : 0,
    bitDepthChromaMinus8: bitDepthChromaMinus8 <= 6 ? bitDepthChromaMinus8 : 0,
  };
}

/**
 * Parses H.264 SPS NAL unit (without start code) to extract coded width and height.
 */
export function parseH264SpsDimensions(spsNalu: Uint8Array): { width: number; height: number } | null {
  try {
    if (spsNalu.byteLength < 4) return null;
    const rbsp = removeEmulationPrevention(spsNalu.subarray(1));
    const reader = new BitReader(rbsp);

    const profileIdc = reader.readBits(8);
    reader.readBits(8); // constraint flags + reserved
    reader.readBits(8); // level_idc
    reader.readUE(); // seq_parameter_set_id

    let chromaFormatIdc = 1;
    let separateColourPlaneFlag = 0;

    if (
      profileIdc === 100 ||
      profileIdc === 110 ||
      profileIdc === 122 ||
      profileIdc === 244 ||
      profileIdc === 44 ||
      profileIdc === 83 ||
      profileIdc === 86 ||
      profileIdc === 118 ||
      profileIdc === 128 ||
      profileIdc === 138 ||
      profileIdc === 139 ||
      profileIdc === 134 ||
      profileIdc === 135
    ) {
      chromaFormatIdc = reader.readUE();
      if (chromaFormatIdc === 3) {
        separateColourPlaneFlag = reader.readBit();
      }
      reader.readUE(); // bit_depth_luma_minus8
      reader.readUE(); // bit_depth_chroma_minus8
      reader.readBit(); // qpprime_y_zero_transform_bypass_flag
      const seqScalingMatrixPresent = reader.readBit();
      if (seqScalingMatrixPresent) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          const present = reader.readBit();
          if (present) {
            const size = i < 6 ? 16 : 64;
            let lastScale = 8;
            let nextScale = 8;
            for (let j = 0; j < size; j++) {
              if (nextScale !== 0) {
                const delta = reader.readSE();
                nextScale = (lastScale + delta + 256) % 256;
              }
              lastScale = nextScale === 0 ? lastScale : nextScale;
            }
          }
        }
      }
    }

    reader.readUE(); // log2_max_frame_num_minus4
    const picOrderCntType = reader.readUE();
    if (picOrderCntType === 0) {
      reader.readUE(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (picOrderCntType === 1) {
      reader.readBit();
      reader.readSE();
      reader.readSE();
      const numRefFrames = reader.readUE();
      for (let i = 0; i < numRefFrames; i++) reader.readSE();
    }

    reader.readUE(); // max_num_ref_frames
    reader.readBit(); // gaps_in_frame_num_value_allowed_flag

    const picWidthInMbsMinus1 = reader.readUE();
    const picHeightInMapUnitsMinus1 = reader.readUE();
    const frameMbsOnlyFlag = reader.readBit();
    if (!frameMbsOnlyFlag) {
      reader.readBit(); // mb_adaptive_frame_field_flag
    }
    reader.readBit(); // direct_8x8_inference_flag

    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    const frameCroppingFlag = reader.readBit();
    if (frameCroppingFlag) {
      cropLeft = reader.readUE();
      cropRight = reader.readUE();
      cropTop = reader.readUE();
      cropBottom = reader.readUE();
    }

    let cropUnitX = 1;
    let cropUnitY = 2 - frameMbsOnlyFlag;
    if (separateColourPlaneFlag === 0 && chromaFormatIdc !== 0) {
      const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
      const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
      cropUnitX = subWidthC;
      cropUnitY = subHeightC * (2 - frameMbsOnlyFlag);
    }

    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
    const height =
      (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 -
      (cropTop + cropBottom) * cropUnitY;

    if (width > 0 && height > 0 && width <= 16384 && height <= 16384) {
      return { width, height };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Strips Annex-B trailing zero padding bytes (`trailing_zero_8bits`) without
 * corrupting a valid H.264/H.265 emulation prevention sequence (`00 00 03 00`).
 */
function trimTrailingAnnexBZeros(data: Uint8Array, start: number, end: number): number {
  let naluEnd = end;
  while (naluEnd > start && data[naluEnd - 1] === 0) {
    if (
      naluEnd - start >= 4 &&
      data[naluEnd - 4] === 0 &&
      data[naluEnd - 3] === 0 &&
      data[naluEnd - 2] === 3
    ) {
      break;
    }
    naluEnd--;
  }
  return naluEnd;
}

function findAnnexBStartCode(
  data: Uint8Array,
  from: number
): { index: number; length: number } | null {
  const len = data.byteLength;
  for (let p = from; p < len - 2; p++) {
    if (data[p] === 0 && data[p + 1] === 0) {
      if (data[p + 2] === 1) {
        return { index: p, length: 3 };
      }
      if (p + 3 < len && data[p + 2] === 0 && data[p + 3] === 1) {
        return { index: p, length: 4 };
      }
    }
  }
  return null;
}

function packLengthPrefixedNalus(nalus: Uint8Array[]): Uint8Array {
  let total = 0;
  for (let i = 0; i < nalus.length; i++) {
    total += 4 + nalus[i].byteLength;
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (let i = 0; i < nalus.length; i++) {
    const nalu = nalus[i];
    view.setUint32(offset, nalu.byteLength, false);
    offset += 4;
    out.set(nalu, offset);
    offset += nalu.byteLength;
  }
  return out;
}

function readPesTimestamp(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] & 0x0e) * 536_870_912 +
    buf[offset + 1] * 4_194_304 +
    (buf[offset + 2] & 0xfe) * 16_384 +
    buf[offset + 3] * 128 +
    ((buf[offset + 4] & 0xfe) >>> 1)
  );
}

/**
 * Checks whether a buffer looks like an MPEG-TS stream (188-byte packets starting with 0x47).
 */
export function isMpegTsBuffer(data: Uint8Array): boolean {
  const maxProbe = Math.min(data.byteLength, 2048);
  for (let i = 0; i < maxProbe; i++) {
    if (data[i] !== TS_SYNC_BYTE) continue;
    if (i + TS_PACKET_SIZE < data.byteLength) {
      if (data[i + TS_PACKET_SIZE] === TS_SYNC_BYTE) {
        if (i + TS_PACKET_SIZE * 2 >= data.byteLength || data[i + TS_PACKET_SIZE * 2] === TS_SYNC_BYTE) {
          return true;
        }
      }
    } else if (data.byteLength - i === TS_PACKET_SIZE) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a buffer looks like a raw ADTS AAC stream (optionally preceded by an ID3v2 tag).
 */
export function isAdtsBuffer(data: Uint8Array): boolean {
  const start = skipId3v2Header(data).offset;
  if (start + 7 > data.byteLength) return false;
  return data[start] === 0xff && (data[start + 1] & 0xf6) === 0xf0;
}

function skipId3v2Header(data: Uint8Array): { offset: number; privTimestamp?: number } {
  let offset = 0;
  let privTimestamp: number | undefined;

  while (
    offset + 10 <= data.byteLength &&
    data[offset] === 0x49 && // 'I'
    data[offset + 1] === 0x44 && // 'D'
    data[offset + 2] === 0x33 // '3'
  ) {
    const size =
      ((data[offset + 6] & 0x7f) << 21) |
      ((data[offset + 7] & 0x7f) << 14) |
      ((data[offset + 8] & 0x7f) << 7) |
      (data[offset + 9] & 0x7f);
    const tagEnd = offset + 10 + size;
    if (tagEnd > data.byteLength) break;

    // Look for Apple HLS PRIV timestamp frame: com.apple.streaming.transportStreamTimestamp
    const frameArea = data.subarray(offset + 10, tagEnd);
    const marker = 'com.apple.streaming.transportStreamTimestamp';
    let pos = 0;
    while (pos + 10 < frameArea.byteLength) {
      const fid = String.fromCharCode(
        frameArea[pos],
        frameArea[pos + 1],
        frameArea[pos + 2],
        frameArea[pos + 3]
      );
      const fsize =
        (frameArea[pos + 4] << 24) |
        (frameArea[pos + 5] << 16) |
        (frameArea[pos + 6] << 8) |
        frameArea[pos + 7];
      if (fsize <= 0 || pos + 10 + fsize > frameArea.byteLength) break;
      if (fid === 'PRIV' && fsize >= marker.length + 1 + 8) {
        let matched = true;
        for (let k = 0; k < marker.length; k++) {
          if (frameArea[pos + 10 + k] !== marker.charCodeAt(k)) {
            matched = false;
            break;
          }
        }
        if (matched) {
          const tsOff = pos + 10 + marker.length + 1;
          const view = new DataView(frameArea.buffer, frameArea.byteOffset + tsOff, 8);
          privTimestamp = Number(view.getBigUint64(0, false));
        }
      }
      pos += 10 + fsize;
    }

    offset = tagEnd;
  }

  return { offset, privTimestamp };
}

interface PesAccumulator {
  chunks: Uint8Array[];
}

interface RawPesTimestamp {
  rawPts: number | null;
  rawDts: number | null;
}

interface VideoAccessUnitBuilder {
  nalus: Uint8Array[];
  hasVcl: boolean;
  isKeyframe: boolean;
  ts: RawPesTimestamp | null;
}

function peelTrailingBytes(chunks: Uint8Array[], maxBytes: number): Uint8Array {
  let available = 0;
  for (let i = chunks.length - 1; i >= 0 && available < maxBytes; i--) {
    available += chunks[i].byteLength;
  }
  const take = Math.min(maxBytes, available);
  if (take === 0) return new Uint8Array(0);

  const out = new Uint8Array(take);
  let remaining = take;
  while (remaining > 0 && chunks.length > 0) {
    const last = chunks[chunks.length - 1];
    if (last.byteLength <= remaining) {
      remaining -= last.byteLength;
      out.set(last, remaining);
      chunks.pop();
    } else {
      const cut = last.byteLength - remaining;
      out.set(last.subarray(cut), 0);
      chunks[chunks.length - 1] = last.subarray(0, cut);
      remaining = 0;
    }
  }
  return out;
}

function isValidAdtsSyncAt(buf: Uint8Array, offset: number): boolean {
  return (
    offset + 1 < buf.byteLength &&
    buf[offset] === 0xff &&
    (buf[offset + 1] & 0xf6) === 0xf0
  );
}

export class TsDemuxer {
  private pmtPid = -1;
  private videoPid = -1;
  private videoCodec: 'avc1' | 'hvc1' = 'avc1';
  private audioPid = -1;
  private audioCodec: 'mp4a' | 'mp3' = 'mp4a';

  private pesBuffers = new Map<number, PesAccumulator>();

  private spsList: Uint8Array[] = [];
  private ppsList: Uint8Array[] = [];
  private vpsList: Uint8Array[] = [];
  private videoWidth = 0;
  private videoHeight = 0;
  private videoSamples: DemuxedSample[] = [];

  private audioSampleRate = 0;
  private audioChannels = 0;
  private audioSpecificConfig?: Uint8Array;
  private audioSamples: DemuxedSample[] = [];

  private lastRawVideoDts: number | null = null;
  private videoWrapOffset = 0;
  private lastRawAudioPts: number | null = null;
  private audioWrapOffset = 0;

  private lastVideoSampleDts: number | null = null;
  private lastVideoSampleStep = 3000;
  private lastAudioSampleDts: number | null = null;
  private lastAudioSamplePts: number | null = null;
  private lastAudioSampleStep = 1920;

  private discontinuityVideoOffset = 0;
  private discontinuityAudioOffset = 0;
  private pendingDiscontinuity = false;

  // Streaming Annex-B state across PES boundaries (handles ISO 13818-1 unaligned PES)
  private hasOpenVideoNalu = false;
  private openVideoNaluChunks: Uint8Array[] = [];
  private openVideoNaluTs: RawPesTimestamp | null = null;
  private currentVideoAu: VideoAccessUnitBuilder | null = null;

  // Streaming ADTS remainder across PES boundaries
  private audioAdtsRemainder: Uint8Array = new Uint8Array(0);
  private audioRemainderPts: number | null = null;

  /**
   * Marks an #EXT-X-DISCONTINUITY boundary before the next segment is appended.
   */
  markDiscontinuity(): void {
    this.flushPes();
    this.flushVideoStream();
    this.resetAudioRemainder();
    this.pendingDiscontinuity = true;
  }

  /**
   * Appends a single MPEG-TS or raw ADTS AAC segment into the demuxer.
   */
  appendSegment(segmentData: Uint8Array): void {
    if (segmentData.byteLength === 0) return;

    if (this.pendingDiscontinuity) {
      this.applyDiscontinuityOffset();
      this.pendingDiscontinuity = false;
    }

    if (isMpegTsBuffer(segmentData)) {
      this.parseTsBuffer(segmentData);
      this.flushPes();
      this.flushVideoStream();
      return;
    }

    if (isAdtsBuffer(segmentData)) {
      this.parseStandaloneAdts(segmentData);
      return;
    }
  }

  private pushVideoSample(sample: DemuxedSample): void {
    if (this.lastVideoSampleDts !== null) {
      const diff = sample.dts - this.lastVideoSampleDts;
      if (diff > 0 && diff < TS_TIMESCALE * 5) {
        this.lastVideoSampleStep = diff;
      }
    }
    this.lastVideoSampleDts = sample.dts;
    this.videoSamples.push(sample);
  }

  private pushAudioSample(sample: DemuxedSample): void {
    if (this.lastAudioSampleDts !== null) {
      const diff = sample.dts - this.lastAudioSampleDts;
      if (diff > 0 && diff < TS_TIMESCALE * 5) {
        this.lastAudioSampleStep = diff;
      }
    }
    this.lastAudioSampleDts = sample.dts;
    this.lastAudioSamplePts = sample.pts;
    this.audioSamples.push(sample);
  }

  private applyDiscontinuityOffset(): void {
    if (this.lastVideoSampleDts !== null) {
      this.discontinuityVideoOffset = this.lastVideoSampleDts + this.lastVideoSampleStep;
    }
    if (this.lastAudioSampleDts !== null) {
      this.discontinuityAudioOffset = this.lastAudioSampleDts + this.lastAudioSampleStep;
    }
    this.lastRawVideoDts = null;
    this.videoWrapOffset = 0;
    this.lastRawAudioPts = null;
    this.audioWrapOffset = 0;
  }

  private unwrapVideoTs(rawTs: number): number {
    if (this.lastRawVideoDts !== null) {
      const diff = rawTs - this.lastRawVideoDts;
      if (diff < -PTS_HALF_WRAP) {
        this.videoWrapOffset += PTS_WRAP;
      }
    }
    this.lastRawVideoDts = rawTs;
    return rawTs + this.videoWrapOffset + this.discontinuityVideoOffset;
  }

  private unwrapVideoPtsWithDts(rawPts: number, rawDts: number, unwrappedDts: number): number {
    let delta = rawPts - rawDts;
    if (delta < -PTS_HALF_WRAP) delta += PTS_WRAP;
    else if (delta > PTS_HALF_WRAP) delta -= PTS_WRAP;
    return unwrappedDts + delta;
  }

  private unwrapAudioTs(rawTs: number): number {
    if (this.lastRawAudioPts !== null) {
      const diff = rawTs - this.lastRawAudioPts;
      if (diff < -PTS_HALF_WRAP) {
        this.audioWrapOffset += PTS_WRAP;
      }
    }
    this.lastRawAudioPts = rawTs;
    return rawTs + this.audioWrapOffset + this.discontinuityAudioOffset;
  }

  private parseTsBuffer(data: Uint8Array): void {
    const len = data.byteLength;
    let offset = 0;

    // Locate initial sync byte
    while (offset < len) {
      if (
        data[offset] === TS_SYNC_BYTE &&
        (offset + TS_PACKET_SIZE >= len || data[offset + TS_PACKET_SIZE] === TS_SYNC_BYTE)
      ) {
        break;
      }
      offset++;
    }

    while (offset + TS_PACKET_SIZE <= len) {
      if (data[offset] !== TS_SYNC_BYTE) {
        offset++;
        continue;
      }

      const b1 = data[offset + 1];
      const b2 = data[offset + 2];
      const b3 = data[offset + 3];

      // Skip packets flagged with transport_error_indicator
      if ((b1 & 0x80) !== 0) {
        offset += TS_PACKET_SIZE;
        continue;
      }

      const pusi = (b1 & 0x40) !== 0;
      const pid = ((b1 & 0x1f) << 8) | b2;
      const adaptationFieldControl = (b3 & 0x30) >>> 4;

      let payloadStart = offset + 4;
      if (adaptationFieldControl === 2 || adaptationFieldControl === 0) {
        // Adaptation only, no payload
        offset += TS_PACKET_SIZE;
        continue;
      }
      if (adaptationFieldControl === 3) {
        const adaptationLen = data[payloadStart];
        payloadStart += 1 + adaptationLen;
      }

      const packetEnd = offset + TS_PACKET_SIZE;
      if (payloadStart < packetEnd) {
        const payload = data.subarray(payloadStart, packetEnd);

        if (pid === 0) {
          this.parsePat(payload, pusi);
        } else if (pid === this.pmtPid) {
          this.parsePmt(payload, pusi);
        } else if (pid === this.videoPid || pid === this.audioPid) {
          this.appendPesPayload(pid, payload, pusi);
        }
      }

      offset += TS_PACKET_SIZE;
    }
  }

  private parsePat(payload: Uint8Array, pusi: boolean): void {
    let pos = 0;
    if (pusi) {
      pos += 1 + payload[0]; // pointer_field
    }
    if (pos + 8 >= payload.byteLength) return;
    const tableId = payload[pos];
    if (tableId !== 0x00) return;
    const sectionLength = ((payload[pos + 1] & 0x0f) << 8) | payload[pos + 2];
    const sectionEnd = Math.min(payload.byteLength, pos + 3 + sectionLength - 4); // exclude CRC32

    pos += 8;
    while (pos + 4 <= sectionEnd) {
      const programNumber = (payload[pos] << 8) | payload[pos + 1];
      const pid = ((payload[pos + 2] & 0x1f) << 8) | payload[pos + 3];
      if (programNumber !== 0 && pid !== 0) {
        this.pmtPid = pid;
        return;
      }
      pos += 4;
    }
  }

  private parsePmt(payload: Uint8Array, pusi: boolean): void {
    let pos = 0;
    if (pusi) {
      pos += 1 + payload[0];
    }
    if (pos + 12 >= payload.byteLength) return;
    const tableId = payload[pos];
    if (tableId !== 0x02) return;
    const sectionLength = ((payload[pos + 1] & 0x0f) << 8) | payload[pos + 2];
    const sectionEnd = Math.min(payload.byteLength, pos + 3 + sectionLength - 4);
    const programInfoLength = ((payload[pos + 10] & 0x0f) << 8) | payload[pos + 11];

    pos += 12 + programInfoLength;
    while (pos + 5 <= sectionEnd) {
      const streamType = payload[pos];
      const esPid = ((payload[pos + 1] & 0x1f) << 8) | payload[pos + 2];
      const esInfoLength = ((payload[pos + 3] & 0x0f) << 8) | payload[pos + 4];

      if (streamType === STREAM_TYPE_H264 && this.videoPid === -1) {
        this.videoPid = esPid;
        this.videoCodec = 'avc1';
      } else if (streamType === STREAM_TYPE_H265 && this.videoPid === -1) {
        this.videoPid = esPid;
        this.videoCodec = 'hvc1';
      } else if (streamType === STREAM_TYPE_AAC_ADTS && this.audioPid === -1) {
        this.audioPid = esPid;
        this.audioCodec = 'mp4a';
      } else if (
        (streamType === STREAM_TYPE_MP3_1 || streamType === STREAM_TYPE_MP3_2) &&
        this.audioPid === -1
      ) {
        this.audioPid = esPid;
        this.audioCodec = 'mp3';
      }

      pos += 5 + esInfoLength;
    }
  }

  private appendPesPayload(pid: number, payload: Uint8Array, pusi: boolean): void {
    if (pusi) {
      this.flushPesPid(pid);
      this.pesBuffers.set(pid, { chunks: [payload] });
    } else {
      const existing = this.pesBuffers.get(pid);
      if (existing) {
        existing.chunks.push(payload);
      }
    }
  }

  private flushPes(): void {
    for (const pid of this.pesBuffers.keys()) {
      this.flushPesPid(pid);
    }
    this.pesBuffers.clear();
  }

  private flushPesPid(pid: number): void {
    const acc = this.pesBuffers.get(pid);
    if (!acc || acc.chunks.length === 0) return;
    this.pesBuffers.delete(pid);

    const pes = concatUint8Arrays(acc.chunks);
    if (pes.byteLength < 9) return;
    if (pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) return;

    const streamId = pes[3];
    const pesPacketLength = (pes[4] << 8) | pes[5];
    const ptsDtsFlags = (pes[7] & 0xc0) >>> 6;
    const pesHeaderDataLen = pes[8];
    const dataOffset = 9 + pesHeaderDataLen;
    if (dataOffset >= pes.byteLength) return;

    // Respect bounded PES_packet_length for audio streams to avoid trailing padding bytes
    let pesEnd = pes.byteLength;
    if (
      pesPacketLength > 0 &&
      streamId >= 0xc0 &&
      streamId <= 0xdf &&
      6 + pesPacketLength <= pes.byteLength
    ) {
      pesEnd = 6 + pesPacketLength;
    }
    if (dataOffset >= pesEnd) return;

    let rawPts: number | null = null;
    let rawDts: number | null = null;

    if (ptsDtsFlags === 2 && pes.byteLength >= 14) {
      rawPts = readPesTimestamp(pes, 9);
      rawDts = rawPts;
    } else if (ptsDtsFlags === 3 && pes.byteLength >= 19) {
      rawPts = readPesTimestamp(pes, 9);
      rawDts = readPesTimestamp(pes, 14);
    }

    const esData = pes.subarray(dataOffset, pesEnd);

    if (pid === this.videoPid) {
      this.handleVideoPes(esData, rawPts, rawDts);
    } else if (pid === this.audioPid) {
      this.handleAudioPes(esData, rawPts);
    }
  }

  private isNewVideoAccessUnitNalu(nalu: Uint8Array, naluTs: RawPesTimestamp | null): boolean {
    if (this.videoCodec === 'avc1') {
      const nalType = nalu[0] & 0x1f;
      // Non-VCL prefix NALUs that always precede a new Access Unit once VCL has been seen
      if (
        nalType === 9 || // AUD
        nalType === 7 || // SPS
        nalType === 8 || // PPS
        nalType === 6 || // SEI
        (nalType >= 14 && nalType <= 18)
      ) {
        return true;
      }
      // VCL slice NALU: new picture if first_mb_in_slice == 0 (Exp-Golomb leading 1-bit)
      // or if this slice is the first NALU of a new timestamped PES packet
      if (nalType >= 1 && nalType <= 5) {
        const isFirstMb = nalu.byteLength > 1 && (nalu[1] & 0x80) !== 0;
        return isFirstMb || naluTs !== null;
      }
      return false;
    }

    // H.265 / HEVC
    const nalType = (nalu[0] >>> 1) & 0x3f;
    if (
      nalType === 35 || // AUD
      nalType === 32 || // VPS
      nalType === 33 || // SPS
      nalType === 34 || // PPS
      nalType === 39 // PREFIX_SEI
    ) {
      return true;
    }
    if (nalType <= 31) {
      const isFirstSlice = nalu.byteLength > 2 && (nalu[2] & 0x80) !== 0;
      return isFirstSlice || naluTs !== null;
    }
    return false;
  }

  private emitCurrentVideoAu(): void {
    const au = this.currentVideoAu;
    this.currentVideoAu = null;
    if (!au || au.nalus.length === 0) return;

    const rawPts = au.ts?.rawPts ?? null;
    const rawDts = au.ts?.rawDts ?? null;

    let dts: number;
    let pts: number;
    if (rawDts !== null || rawPts !== null) {
      const effectiveRawDts = rawDts ?? rawPts!;
      const effectiveRawPts = rawPts ?? effectiveRawDts;
      dts = this.unwrapVideoTs(effectiveRawDts);
      pts = this.unwrapVideoPtsWithDts(effectiveRawPts, effectiveRawDts, dts);
    } else if (this.lastVideoSampleDts !== null) {
      dts = this.lastVideoSampleDts + this.lastVideoSampleStep;
      pts = dts;
    } else {
      dts = this.discontinuityVideoOffset;
      pts = dts;
    }

    this.pushVideoSample({
      data: packLengthPrefixedNalus(au.nalus),
      dts,
      pts,
      isKeyframe: au.isKeyframe,
    });
  }

  private processCompletedVideoNalu(nalu: Uint8Array, naluTs: RawPesTimestamp | null): boolean {
    if (nalu.byteLength === 0) return false;

    if (this.currentVideoAu?.hasVcl && this.isNewVideoAccessUnitNalu(nalu, naluTs)) {
      this.emitCurrentVideoAu();
    }

    let consumedTs = false;
    if (!this.currentVideoAu) {
      this.currentVideoAu = {
        nalus: [],
        hasVcl: false,
        isKeyframe: false,
        ts: naluTs,
      };
      consumedTs = naluTs !== null;
    } else if (this.currentVideoAu.ts === null && naluTs !== null) {
      this.currentVideoAu.ts = naluTs;
      consumedTs = true;
    }

    if (this.videoCodec === 'avc1') {
      const nalType = nalu[0] & 0x1f;
      if (nalType === 7) {
        if (!this.spsList.some((s) => bytesEqual(s, nalu))) {
          this.spsList.push(nalu.slice());
          const dims = parseH264SpsDimensions(nalu);
          if (dims) {
            this.videoWidth = dims.width;
            this.videoHeight = dims.height;
          }
        }
      } else if (nalType === 8) {
        if (!this.ppsList.some((p) => bytesEqual(p, nalu))) {
          this.ppsList.push(nalu.slice());
        }
      } else if (nalType === 9 || nalType === 12) {
        // AUD / Filler: omit in AVCC MP4 samples (already used for AU delimitation above)
        return consumedTs;
      } else {
        if (nalType >= 1 && nalType <= 5) {
          this.currentVideoAu.hasVcl = true;
          if (nalType === 5) this.currentVideoAu.isKeyframe = true;
        }
        this.currentVideoAu.nalus.push(nalu);
      }
      return consumedTs;
    }

    // H.265 / HEVC
    const nalType = (nalu[0] >>> 1) & 0x3f;
    if (nalType === 32) {
      if (!this.vpsList.some((v) => bytesEqual(v, nalu))) {
        this.vpsList.push(nalu.slice());
      }
    } else if (nalType === 33) {
      if (!this.spsList.some((s) => bytesEqual(s, nalu))) {
        this.spsList.push(nalu.slice());
      }
    } else if (nalType === 34) {
      if (!this.ppsList.some((p) => bytesEqual(p, nalu))) {
        this.ppsList.push(nalu.slice());
      }
    } else if (nalType === 35 || nalType === 38) {
      // AUD / Filler
      return consumedTs;
    } else {
      if (nalType <= 31) {
        this.currentVideoAu.hasVcl = true;
        if (nalType >= 16 && nalType <= 21) this.currentVideoAu.isKeyframe = true;
      }
      this.currentVideoAu.nalus.push(nalu);
    }
    return consumedTs;
  }

  private finalizeOpenVideoNalu(): void {
    if (!this.hasOpenVideoNalu) return;
    const chunks = this.openVideoNaluChunks;
    const ts = this.openVideoNaluTs;
    this.hasOpenVideoNalu = false;
    this.openVideoNaluChunks = [];
    this.openVideoNaluTs = null;

    if (chunks.length === 0) return;
    const raw = concatUint8Arrays(chunks);
    const trimmedEnd = trimTrailingAnnexBZeros(raw, 0, raw.byteLength);
    if (trimmedEnd > 0) {
      this.processCompletedVideoNalu(
        trimmedEnd === raw.byteLength ? raw : raw.subarray(0, trimmedEnd),
        ts
      );
    }
  }

  private flushVideoStream(): void {
    this.finalizeOpenVideoNalu();
    this.emitCurrentVideoAu();
  }

  private resetAudioRemainder(): void {
    this.audioAdtsRemainder = new Uint8Array(0);
    this.audioRemainderPts = null;
  }

  private handleVideoPes(esData: Uint8Array, rawPts: number | null, rawDts: number | null): void {
    if (esData.byteLength === 0) return;

    let pesTs: RawPesTimestamp | null =
      rawPts !== null || rawDts !== null ? { rawPts, rawDts } : null;

    // Combine up to 3 trailing bytes from the currently open NALU so start codes
    // split across a PES boundary (e.g. `00 00` | `01`) are detected cleanly.
    let workBuf = esData;
    if (this.hasOpenVideoNalu && this.openVideoNaluChunks.length > 0) {
      const tail = peelTrailingBytes(this.openVideoNaluChunks, 3);
      if (tail.byteLength > 0) {
        const merged = new Uint8Array(tail.byteLength + esData.byteLength);
        merged.set(tail, 0);
        merged.set(esData, tail.byteLength);
        workBuf = merged;
      }
    }

    let current = findAnnexBStartCode(workBuf, 0);

    if (!current) {
      // Entire PES payload is a continuation of the currently open NALU
      if (this.hasOpenVideoNalu) {
        this.openVideoNaluChunks.push(workBuf.slice());
      }
      return;
    }

    // Bytes preceding the first start code belong to the previously open NALU
    if (this.hasOpenVideoNalu) {
      if (current.index > 0) {
        this.openVideoNaluChunks.push(workBuf.subarray(0, current.index));
      }
      this.finalizeOpenVideoNalu();
    }

    // Process every NALU that begins in this PES; leave the last NALU open so
    // any trailing bytes spilling into the next PES packet are seamlessly appended.
    while (current) {
      const naluStart = current.index + current.length;
      const next = findAnnexBStartCode(workBuf, naluStart);

      if (next) {
        const naluEnd = trimTrailingAnnexBZeros(workBuf, naluStart, next.index);
        if (naluEnd > naluStart) {
          const consumed = this.processCompletedVideoNalu(workBuf.slice(naluStart, naluEnd), pesTs);
          if (consumed) {
            pesTs = null; // PES timestamp applies only to the first AU commencing in this PES
          }
        }
        current = next;
      } else {
        this.hasOpenVideoNalu = true;
        this.openVideoNaluChunks =
          naluStart < workBuf.byteLength ? [workBuf.slice(naluStart)] : [];
        this.openVideoNaluTs = pesTs;
        pesTs = null;
        break;
      }
    }
  }

  private handleAudioPes(esData: Uint8Array, rawPts: number | null): void {
    const basePts =
      rawPts !== null
        ? this.unwrapAudioTs(rawPts)
        : this.lastAudioSamplePts !== null
          ? this.lastAudioSamplePts + this.lastAudioSampleStep
          : this.discontinuityAudioOffset;

    if (this.audioCodec === 'mp4a') {
      this.extractAdtsFrames(esData, basePts, true);
    } else if (esData.byteLength > 0) {
      // Raw MP3 PES fallback
      if (!this.audioSampleRate) this.audioSampleRate = 44100;
      if (!this.audioChannels) this.audioChannels = 2;
      this.pushAudioSample({
        data: esData.slice(),
        dts: basePts,
        pts: basePts,
        isKeyframe: true,
      });
    }
  }

  private parseStandaloneAdts(data: Uint8Array): void {
    this.audioCodec = 'mp4a';
    const { offset, privTimestamp } = skipId3v2Header(data);
    let basePts: number;
    if (typeof privTimestamp === 'number' && Number.isFinite(privTimestamp)) {
      basePts = this.unwrapAudioTs(privTimestamp);
    } else if (this.lastAudioSamplePts !== null) {
      const step = this.audioSampleRate > 0 ? Math.round((1024 * TS_TIMESCALE) / this.audioSampleRate) : 1920;
      basePts = this.lastAudioSamplePts + step;
    } else {
      basePts = this.discontinuityAudioOffset;
    }

    this.extractAdtsFrames(data.subarray(offset), basePts, false);
  }

  private extractAdtsFrames(incoming: Uint8Array, pesBasePts: number, carryRemainder: boolean): void {
    const remLen = carryRemainder ? this.audioAdtsRemainder.byteLength : 0;
    const remPtsStart = carryRemainder ? this.audioRemainderPts : null;
    const buf = remLen > 0 ? concatUint8Arrays([this.audioAdtsRemainder, incoming]) : incoming;
    if (carryRemainder) {
      this.audioAdtsRemainder = new Uint8Array(0);
      this.audioRemainderPts = null;
    }

    const len = buf.byteLength;
    let pos = 0;
    let pesFrameIndex = 0;
    let remFramePts =
      remPtsStart ??
      (this.lastAudioSamplePts !== null
        ? this.lastAudioSamplePts + this.lastAudioSampleStep
        : pesBasePts);

    while (pos + 7 <= len) {
      // Strict ADTS syncword: 12-bit 0xFFF + 2-bit layer == 00
      if (!isValidAdtsSyncAt(buf, pos)) {
        pos++;
        continue;
      }

      const protectionAbsent = buf[pos + 1] & 0x01;
      const headerLen = protectionAbsent ? 7 : 9;
      const profile = ((buf[pos + 2] & 0xc0) >>> 6) + 1; // 1=Main, 2=LC, 3=SSR
      const samplingFreqIdx = (buf[pos + 2] & 0x3c) >>> 2;
      const channelConfig = ((buf[pos + 2] & 0x01) << 2) | ((buf[pos + 3] & 0xc0) >>> 6);
      const frameLength =
        ((buf[pos + 3] & 0x03) << 11) |
        (buf[pos + 4] << 3) |
        ((buf[pos + 5] & 0xe0) >>> 5);

      if (samplingFreqIdx >= ADTS_SAMPLE_RATES.length || frameLength <= headerLen || frameLength > 8191) {
        pos++;
        continue;
      }

      const sampleRate = ADTS_SAMPLE_RATES[samplingFreqIdx];
      const frameDuration90k = (1024 * TS_TIMESCALE) / sampleRate;

      // Frame extends past current PES buffer -> preserve bytes for the next PES packet
      if (pos + frameLength > len) {
        if (carryRemainder) {
          // Guard against false syncword at a non-aligned offset inside corrupted data:
          // only carry if sampleRate matches locked stream (or stream isn't locked yet).
          if (this.audioSampleRate > 0 && sampleRate !== this.audioSampleRate) {
            pos++;
            continue;
          }
          const trailing = buf.slice(pos);
          if (trailing.byteLength <= 8191) {
            this.audioAdtsRemainder = trailing;
            this.audioRemainderPts =
              pos < remLen ? remFramePts : Math.round(pesBasePts + pesFrameIndex * frameDuration90k);
          }
        }
        break;
      }

      // Verify next ADTS syncword when followed by at least 2 bytes to prevent false sync matches
      if (pos + frameLength + 2 <= len && !isValidAdtsSyncAt(buf, pos + frameLength)) {
        pos++;
        continue;
      }

      const channels = channelConfig > 0 ? channelConfig : 2;

      if (!this.audioSpecificConfig) {
        this.audioSampleRate = sampleRate;
        this.audioChannels = channels;
        const asc = new Uint8Array(2);
        asc[0] = ((profile & 0x1f) << 3) | ((samplingFreqIdx & 0x0f) >>> 1);
        asc[1] = ((samplingFreqIdx & 0x01) << 7) | ((channels & 0x0f) << 3);
        this.audioSpecificConfig = asc;
      }

      let framePts: number;
      if (pos < remLen) {
        framePts = Math.round(remFramePts);
        remFramePts += frameDuration90k;
      } else {
        framePts = Math.round(pesBasePts + pesFrameIndex * frameDuration90k);
        pesFrameIndex++;
      }

      const payload = buf.slice(pos + headerLen, pos + frameLength);

      this.pushAudioSample({
        data: payload,
        dts: framePts,
        pts: framePts,
        duration: Math.round(frameDuration90k),
        isKeyframe: true,
      });

      pos += frameLength;
    }

    // Preserve a split ADTS header (< 7 trailing bytes) across PES boundaries
    if (carryRemainder && pos < len && pos + 7 > len && this.audioAdtsRemainder.byteLength === 0) {
      const trailing = buf.slice(pos);
      const step = this.audioSampleRate > 0 ? (1024 * TS_TIMESCALE) / this.audioSampleRate : this.lastAudioSampleStep;
      this.audioAdtsRemainder = trailing;
      this.audioRemainderPts =
        pos < remLen ? Math.round(remFramePts) : Math.round(pesBasePts + pesFrameIndex * step);
    }
  }

  /**
   * Drains all samples accumulated since the previous drain() call, allowing
   * streaming muxers to write segment payloads to disk and immediately release RAM.
   */
  drain(): DemuxResult {
    this.flushPes();
    this.flushVideoStream();
    const result = this.buildDemuxResult();
    this.videoSamples = [];
    this.audioSamples = [];
    return result;
  }

  private buildDemuxResult(): DemuxResult {
    const result: DemuxResult = {};

    if (this.videoSamples.length > 0) {
      const video: DemuxedVideoTrack = {
        codec: this.videoCodec,
        timescale: TS_TIMESCALE,
        width: this.videoWidth || 1280,
        height: this.videoHeight || 720,
        sps: this.spsList,
        pps: this.ppsList,
        vps: this.vpsList.length > 0 ? this.vpsList : undefined,
        samples: this.videoSamples,
      };
      result.video = video;
    }

    if (this.audioSamples.length > 0) {
      const audio: DemuxedAudioTrack = {
        codec: this.audioCodec,
        timescale: TS_TIMESCALE,
        sampleRate: this.audioSampleRate || 48000,
        channelCount: this.audioChannels || 2,
        audioSpecificConfig: this.audioSpecificConfig,
        objectTypeIndication: this.audioCodec === 'mp3' ? 0x6b : 0x40,
        samples: this.audioSamples,
      };
      result.audio = audio;
    }

    return result;
  }
}
