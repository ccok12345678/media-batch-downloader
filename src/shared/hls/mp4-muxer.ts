import type { DemuxedAudioTrack, DemuxedSample, DemuxedVideoTrack } from './hls-types';

const MOVIE_TIMESCALE = 1000;
const CHUNK_TARGET_SAMPLES = 30;

export interface MuxMp4Input {
  video?: DemuxedVideoTrack;
  audio?: DemuxedAudioTrack;
}

export interface MuxMp4Output {
  parts: Uint8Array[];
  totalBytes: number;
  durationSec: number;
  width?: number;
  height?: number;
  toBlob: () => Blob;
}

function concatBytes(arrays: Uint8Array[]): Uint8Array {
  let total = 0;
  for (let i = 0; i < arrays.length; i++) total += arrays[i].byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < arrays.length; i++) {
    out.set(arrays[i], offset);
    offset += arrays[i].byteLength;
  }
  return out;
}

function asciiBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function u16(val: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, val >>> 0, false);
  return b;
}

function u32(val: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, false);
  return b;
}

function i32(val: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, val | 0, false);
  return b;
}

function u64(val: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(Math.max(0, Math.round(val))), false);
  return b;
}

function box(type: string, ...payloads: Uint8Array[]): Uint8Array {
  let payloadLen = 0;
  for (let i = 0; i < payloads.length; i++) payloadLen += payloads[i].byteLength;
  const totalLen = 8 + payloadLen;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, totalLen, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  let offset = 8;
  for (let i = 0; i < payloads.length; i++) {
    out.set(payloads[i], offset);
    offset += payloads[i].byteLength;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, ...payloads: Uint8Array[]): Uint8Array {
  const vf = new Uint8Array(4);
  vf[0] = version & 0xff;
  vf[1] = (flags >>> 16) & 0xff;
  vf[2] = (flags >>> 8) & 0xff;
  vf[3] = flags & 0xff;
  return box(type, vf, ...payloads);
}

interface NormalizedSample {
  data: Uint8Array;
  duration: number;
  cts: number;
  isKeyframe: boolean;
}

interface TrackChunkPlan {
  trackIndex: number;
  sampleIndices: number[];
  byteSize: number;
  relativeMdatOffset: number;
}

interface TrackHeaderFields {
  kind: 'video' | 'audio';
  trackId: number;
  timescale: number;
  durationInTrackUnits: number;
  durationInMovieUnits: number;
  width: number;
  height: number;
}

interface NormalizedTrack extends TrackHeaderFields {
  stsdEntry: Uint8Array;
  samples: NormalizedSample[];
  chunks: TrackChunkPlan[];
}

function normalizeTrackSamples(
  samples: DemuxedSample[],
  timescale: number,
  fallbackStep: number,
  baseShift: number
): { normalized: NormalizedSample[]; totalDuration: number } {
  const count = samples.length;
  if (count === 0) return { normalized: [], totalDuration: 0 };

  const shiftedDts = new Array<number>(count);
  const shiftedPts = new Array<number>(count);

  for (let i = 0; i < count; i++) {
    shiftedDts[i] = Math.round(samples[i].dts - baseShift);
    shiftedPts[i] = Math.round(samples[i].pts - baseShift);
  }

  // Enforce non-decreasing DTS to prevent negative stts durations
  for (let i = 1; i < count; i++) {
    if (shiftedDts[i] <= shiftedDts[i - 1]) {
      const step = samples[i - 1].duration && samples[i - 1].duration! > 0
        ? Math.round(samples[i - 1].duration!)
        : fallbackStep;
      const adjust = shiftedDts[i - 1] + step - shiftedDts[i];
      shiftedDts[i] += adjust;
      shiftedPts[i] += adjust;
    }
  }

  // Compute median positive step for fallback
  const diffs: number[] = [];
  for (let i = 0; i < count - 1; i++) {
    const d = shiftedDts[i + 1] - shiftedDts[i];
    if (d > 0 && d < timescale * 10) diffs.push(d);
  }
  let typicalStep = fallbackStep;
  if (diffs.length > 0) {
    diffs.sort((a, b) => a - b);
    typicalStep = diffs[Math.floor(diffs.length / 2)];
  }

  const normalized: NormalizedSample[] = new Array(count);
  let totalDuration = 0;
  const maxStep = Math.max(typicalStep * 20, timescale * 5);

  for (let i = 0; i < count; i++) {
    let dur: number;
    if (i < count - 1) {
      const delta = shiftedDts[i + 1] - shiftedDts[i];
      if (delta > 0 && delta <= maxStep) {
        dur = delta;
      } else if (samples[i].duration && samples[i].duration! > 0) {
        dur = Math.round(samples[i].duration!);
      } else {
        dur = typicalStep;
      }
    } else {
      dur =
        samples[i].duration && samples[i].duration! > 0
          ? Math.round(samples[i].duration!)
          : typicalStep;
    }

    const cts = Math.round(shiftedPts[i] - shiftedDts[i]);
    normalized[i] = {
      data: samples[i].data,
      duration: Math.max(1, dur),
      cts,
      isKeyframe: samples[i].isKeyframe,
    };
    totalDuration += Math.max(1, dur);
  }

  return { normalized, totalDuration };
}

function parseAvcSpsHighProfileFields(sps: Uint8Array): {
  chromaFormatIdc: number;
  bitDepthLumaMinus8: number;
  bitDepthChromaMinus8: number;
} {
  const defaults = { chromaFormatIdc: 1, bitDepthLumaMinus8: 0, bitDepthChromaMinus8: 0 };
  if (sps.byteLength < 5) return defaults;

  // Strip emulation prevention bytes (00 00 03) from RBSP after 1-byte NALU header
  const rbsp: number[] = [];
  let zeroCount = 0;
  for (let i = 1; i < sps.byteLength; i++) {
    const b = sps[i];
    if (zeroCount === 2 && b === 0x03) {
      zeroCount = 0;
      continue;
    }
    rbsp.push(b);
    zeroCount = b === 0 ? zeroCount + 1 : 0;
  }
  if (rbsp.length < 4) return defaults;

  let bitPos = 24; // skip profile_idc(8), constraint_flags(8), level_idc(8)
  const readBit = (): number => {
    const byteIdx = bitPos >>> 3;
    if (byteIdx >= rbsp.length) return 0;
    const bit = (rbsp[byteIdx] >>> (7 - (bitPos & 7))) & 1;
    bitPos++;
    return bit;
  };
  const readUE = (): number => {
    let zeros = 0;
    while (bitPos < rbsp.length * 8 && readBit() === 0 && zeros < 32) {
      zeros++;
    }
    if (zeros === 0) return 0;
    let suffix = 0;
    for (let i = 0; i < zeros; i++) {
      suffix = (suffix << 1) | readBit();
    }
    return (1 << zeros) - 1 + suffix;
  };

  readUE(); // seq_parameter_set_id
  const chromaFormatIdc = readUE();
  if (chromaFormatIdc === 3) {
    readBit(); // separate_colour_plane_flag
  }
  const bitDepthLumaMinus8 = readUE();
  const bitDepthChromaMinus8 = readUE();

  return {
    chromaFormatIdc: chromaFormatIdc <= 3 ? chromaFormatIdc : 1,
    bitDepthLumaMinus8: bitDepthLumaMinus8 <= 6 ? bitDepthLumaMinus8 : 0,
    bitDepthChromaMinus8: bitDepthChromaMinus8 <= 6 ? bitDepthChromaMinus8 : 0,
  };
}

function buildAvcCBox(spsList: Uint8Array[], ppsList: Uint8Array[]): Uint8Array {
  const sps0 = spsList[0];
  const profileIdc = sps0 && sps0.byteLength > 1 ? sps0[1] : 0x64;
  const profileCompat = sps0 && sps0.byteLength > 2 ? sps0[2] : 0x00;
  const levelIdc = sps0 && sps0.byteLength > 3 ? sps0[3] : 0x1f;

  const parts: Uint8Array[] = [
    new Uint8Array([
      1, // configurationVersion
      profileIdc,
      profileCompat,
      levelIdc,
      0xff, // 6 reserved 1-bits + lengthSizeMinusOne = 3 (4-byte NALU lengths)
      0xe0 | (spsList.length & 0x1f),
    ]),
  ];

  for (const sps of spsList) {
    parts.push(u16(sps.byteLength), sps);
  }
  parts.push(new Uint8Array([ppsList.length & 0xff]));
  for (const pps of ppsList) {
    parts.push(u16(pps.byteLength), pps);
  }

  // ISO/IEC 14496-15 §5.3.3.1.2: High profile records include chroma & bit-depth fields
  if (
    sps0 &&
    (profileIdc === 100 || profileIdc === 110 || profileIdc === 122 || profileIdc === 144)
  ) {
    const { chromaFormatIdc, bitDepthLumaMinus8, bitDepthChromaMinus8 } =
      parseAvcSpsHighProfileFields(sps0);
    parts.push(
      new Uint8Array([
        0xfc | (chromaFormatIdc & 0x03),
        0xf8 | (bitDepthLumaMinus8 & 0x07),
        0xf8 | (bitDepthChromaMinus8 & 0x07),
        0x00, // numOfSequenceParameterSetExt = 0
      ])
    );
  }

  return box('avcC', ...parts);
}

function buildHvcCBox(vpsList: Uint8Array[], spsList: Uint8Array[], ppsList: Uint8Array[]): Uint8Array {
  const arrays: Array<{ nalType: number; nalus: Uint8Array[] }> = [];
  if (vpsList.length > 0) arrays.push({ nalType: 32, nalus: vpsList });
  if (spsList.length > 0) arrays.push({ nalType: 33, nalus: spsList });
  if (ppsList.length > 0) arrays.push({ nalType: 34, nalus: ppsList });

  const header = new Uint8Array(23);
  header[0] = 1; // configurationVersion
  header[1] = 0x01; // general_profile_idc = Main (1)
  header[12] = 93; // general_level_idc (~3.1)
  header[13] = 0xf0; // min_spatial_segmentation_idc
  header[15] = 0xfc; // parallelismType
  header[16] = 0xfd; // chromaFormat = 4:2:0
  header[17] = 0xf8; // bitDepthLumaMinus8 = 0
  header[18] = 0xf8; // bitDepthChromaMinus8 = 0
  header[21] = 0x0f; // constantFrameRate(0), numTemporalLayers(1), temporalIdNested(1), lengthSizeMinusOne(3)
  header[22] = arrays.length & 0xff;

  const parts: Uint8Array[] = [header];
  for (const arr of arrays) {
    parts.push(new Uint8Array([0x80 | (arr.nalType & 0x3f)]));
    parts.push(u16(arr.nalus.length));
    for (const nalu of arr.nalus) {
      parts.push(u16(nalu.byteLength), nalu);
    }
  }

  return box('hvcC', ...parts);
}

function buildVisualSampleEntry(track: DemuxedVideoTrack): Uint8Array {
  if (track.rawStsdEntry && track.rawStsdEntry.byteLength >= 8) {
    return track.rawStsdEntry;
  }

  const fixed = new Uint8Array(78);
  const view = new DataView(fixed.buffer);
  view.setUint16(6, 1, false); // data_reference_index = 1
  view.setUint16(24, track.width & 0xffff, false);
  view.setUint16(26, track.height & 0xffff, false);
  view.setUint32(28, 0x00480000, false); // horizresolution = 72 dpi
  view.setUint32(32, 0x00480000, false); // vertresolution = 72 dpi
  view.setUint16(40, 1, false); // frame_count = 1
  view.setUint16(74, 0x0018, false); // depth = 24
  view.setInt16(76, -1, false); // pre_defined = -1

  if (track.codec === 'hvc1') {
    const hvcc = buildHvcCBox(track.vps ?? [], track.sps ?? [], track.pps ?? []);
    return box('hvc1', fixed, hvcc);
  }

  const avcc = buildAvcCBox(track.sps ?? [], track.pps ?? []);
  return box('avc1', fixed, avcc);
}

function encodeDescriptor(tag: number, payload: Uint8Array): Uint8Array {
  const len = payload.byteLength;
  const out = new Uint8Array(2 + len);
  out[0] = tag;
  out[1] = len & 0x7f;
  out.set(payload, 2);
  return out;
}

function buildEsdsBox(objectTypeIndication: number, audioSpecificConfig?: Uint8Array): Uint8Array {
  const decSpecific =
    audioSpecificConfig && audioSpecificConfig.byteLength > 0
      ? encodeDescriptor(0x05, audioSpecificConfig)
      : new Uint8Array(0);

  const decConfigPayload = new Uint8Array(13 + decSpecific.byteLength);
  const dView = new DataView(decConfigPayload.buffer);
  decConfigPayload[0] = objectTypeIndication & 0xff; // 0x40 = MPEG-4 Audio (AAC), 0x6B = MP3
  decConfigPayload[1] = 0x15; // streamType = AudioStream (5 << 2) | 1
  // bufferSizeDB = 0 (3 bytes)
  dView.setUint32(5, 192_000, false); // maxBitrate
  dView.setUint32(9, 128_000, false); // avgBitrate
  if (decSpecific.byteLength > 0) {
    decConfigPayload.set(decSpecific, 13);
  }

  const decConfig = encodeDescriptor(0x04, decConfigPayload);
  const slConfig = encodeDescriptor(0x06, new Uint8Array([0x02]));

  const esHeader = new Uint8Array([0x00, 0x01, 0x00]); // ES_ID=1, flags=0
  const esDesc = encodeDescriptor(0x03, concatBytes([esHeader, decConfig, slConfig]));

  return fullBox('esds', 0, 0, esDesc);
}

function buildAudioSampleEntry(track: DemuxedAudioTrack): Uint8Array {
  if (track.rawStsdEntry && track.rawStsdEntry.byteLength >= 8) {
    return track.rawStsdEntry;
  }

  const fixed = new Uint8Array(28);
  const view = new DataView(fixed.buffer);
  view.setUint16(6, 1, false); // data_reference_index = 1
  view.setUint16(16, track.channelCount || 2, false);
  view.setUint16(18, 16, false); // sampleSize = 16 bits
  view.setUint32(24, ((track.sampleRate || 48000) & 0xffff) << 16, false);

  const esds = buildEsdsBox(
    track.objectTypeIndication ?? (track.codec === 'mp3' ? 0x6b : 0x40),
    track.audioSpecificConfig
  );

  return box('mp4a', fixed, esds);
}

function buildMvhdBox(durationMs: number, nextTrackId: number): Uint8Array {
  const use64 = durationMs > 0xffffffff;
  const matrix = new Uint8Array([
    0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0x00, 0x00, 0x00,
  ]);
  const preDefined = new Uint8Array(24);
  const rateVolReserved = new Uint8Array([
    0x00, 0x01, 0x00, 0x00, // rate = 1.0
    0x01, 0x00, // volume = 1.0
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, // reserved (10 bytes)
  ]);

  if (use64) {
    return fullBox(
      'mvhd',
      1,
      0,
      u64(0),
      u64(0),
      u32(MOVIE_TIMESCALE),
      u64(durationMs),
      rateVolReserved,
      matrix,
      preDefined,
      u32(nextTrackId)
    );
  }

  return fullBox(
    'mvhd',
    0,
    0,
    u32(0),
    u32(0),
    u32(MOVIE_TIMESCALE),
    u32(durationMs),
    rateVolReserved,
    matrix,
    preDefined,
    u32(nextTrackId)
  );
}

function buildTkhdBox(track: TrackHeaderFields): Uint8Array {
  const use64 = track.durationInMovieUnits > 0xffffffff;
  const matrix = new Uint8Array([
    0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0x00, 0x00, 0x00,
  ]);
  const reserved8 = new Uint8Array(8);
  const layerAltVol = new Uint8Array([
    0, 0, // layer
    0, 0, // alternate_group
    track.kind === 'audio' ? 0x01 : 0x00,
    0x00, // volume
    0, 0, // reserved
  ]);
  const widthFixed = track.kind === 'video' ? u32((track.width & 0xffff) << 16) : u32(0);
  const heightFixed = track.kind === 'video' ? u32((track.height & 0xffff) << 16) : u32(0);

  if (use64) {
    return fullBox(
      'tkhd',
      1,
      0x000003, // track_enabled | track_in_movie
      u64(0),
      u64(0),
      u32(track.trackId),
      u32(0),
      u64(track.durationInMovieUnits),
      reserved8,
      layerAltVol,
      matrix,
      widthFixed,
      heightFixed
    );
  }

  return fullBox(
    'tkhd',
    0,
    0x000003,
    u32(0),
    u32(0),
    u32(track.trackId),
    u32(0),
    u32(track.durationInMovieUnits),
    reserved8,
    layerAltVol,
    matrix,
    widthFixed,
    heightFixed
  );
}

function buildMdhdBox(track: TrackHeaderFields): Uint8Array {
  const use64 = track.durationInTrackUnits > 0xffffffff;
  const langAndPredefined = new Uint8Array([0x55, 0xc4, 0x00, 0x00]); // 'und'

  if (use64) {
    return fullBox(
      'mdhd',
      1,
      0,
      u64(0),
      u64(0),
      u32(track.timescale),
      u64(track.durationInTrackUnits),
      langAndPredefined
    );
  }

  return fullBox(
    'mdhd',
    0,
    0,
    u32(0),
    u32(0),
    u32(track.timescale),
    u32(track.durationInTrackUnits),
    langAndPredefined
  );
}

function buildHdlrBox(kind: 'video' | 'audio'): Uint8Array {
  const handlerType = kind === 'video' ? 'vide' : 'soun';
  const name = kind === 'video' ? 'VideoHandler\0' : 'SoundHandler\0';
  return fullBox(
    'hdlr',
    0,
    0,
    u32(0),
    asciiBytes(handlerType),
    new Uint8Array(12),
    asciiBytes(name)
  );
}

function buildSttsBox(samples: NormalizedSample[]): Uint8Array {
  const runs: Array<{ count: number; delta: number }> = [];
  for (let i = 0; i < samples.length; i++) {
    const delta = samples[i].duration;
    const last = runs[runs.length - 1];
    if (last && last.delta === delta) {
      last.count++;
    } else {
      runs.push({ count: 1, delta });
    }
  }

  const body = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(body.buffer);
  view.setUint32(0, runs.length, false);
  for (let i = 0; i < runs.length; i++) {
    view.setUint32(4 + i * 8, runs[i].count, false);
    view.setUint32(8 + i * 8, runs[i].delta, false);
  }
  return fullBox('stts', 0, 0, body);
}

function buildCttsBox(samples: NormalizedSample[]): Uint8Array | null {
  let hasNonZero = false;
  let hasNegative = false;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].cts !== 0) hasNonZero = true;
    if (samples[i].cts < 0) hasNegative = true;
  }
  if (!hasNonZero) return null;

  const runs: Array<{ count: number; offset: number }> = [];
  for (let i = 0; i < samples.length; i++) {
    const offset = samples[i].cts;
    const last = runs[runs.length - 1];
    if (last && last.offset === offset) {
      last.count++;
    } else {
      runs.push({ count: 1, offset });
    }
  }

  const version = hasNegative ? 1 : 0;
  const body = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(body.buffer);
  view.setUint32(0, runs.length, false);
  for (let i = 0; i < runs.length; i++) {
    view.setUint32(4 + i * 8, runs[i].count, false);
    if (version === 1) {
      view.setInt32(8 + i * 8, runs[i].offset, false);
    } else {
      view.setUint32(8 + i * 8, runs[i].offset >>> 0, false);
    }
  }
  return fullBox('ctts', version, 0, body);
}

function buildStssBox(samples: NormalizedSample[]): Uint8Array | null {
  const syncSamples: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].isKeyframe) {
      syncSamples.push(i + 1); // 1-based
    }
  }
  if (syncSamples.length === 0 || syncSamples.length === samples.length) {
    return null;
  }
  const body = new Uint8Array(4 + syncSamples.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, syncSamples.length, false);
  for (let i = 0; i < syncSamples.length; i++) {
    view.setUint32(4 + i * 4, syncSamples[i], false);
  }
  return fullBox('stss', 0, 0, body);
}

function buildStscBox(chunks: TrackChunkPlan[]): Uint8Array {
  const entries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
  for (let i = 0; i < chunks.length; i++) {
    const count = chunks[i].sampleIndices.length;
    const prev = entries[entries.length - 1];
    if (!prev || prev.samplesPerChunk !== count) {
      entries.push({ firstChunk: i + 1, samplesPerChunk: count });
    }
  }

  const body = new Uint8Array(4 + entries.length * 12);
  const view = new DataView(body.buffer);
  view.setUint32(0, entries.length, false);
  for (let i = 0; i < entries.length; i++) {
    view.setUint32(4 + i * 12, entries[i].firstChunk, false);
    view.setUint32(8 + i * 12, entries[i].samplesPerChunk, false);
    view.setUint32(12 + i * 12, 1, false); // sample_description_index = 1
  }
  return fullBox('stsc', 0, 0, body);
}

function buildStszBox(samples: NormalizedSample[]): Uint8Array {
  const body = new Uint8Array(8 + samples.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, 0, false); // sample_size = 0 (variable)
  view.setUint32(4, samples.length, false);
  for (let i = 0; i < samples.length; i++) {
    view.setUint32(8 + i * 4, samples[i].data.byteLength, false);
  }
  return fullBox('stsz', 0, 0, body);
}

function buildChunkOffsetBox(
  chunks: TrackChunkPlan[],
  mdatDataStart: number,
  useCo64: boolean
): Uint8Array {
  if (useCo64) {
    const body = new Uint8Array(4 + chunks.length * 8);
    const view = new DataView(body.buffer);
    view.setUint32(0, chunks.length, false);
    for (let i = 0; i < chunks.length; i++) {
      view.setBigUint64(4 + i * 8, BigInt(mdatDataStart + chunks[i].relativeMdatOffset), false);
    }
    return fullBox('co64', 0, 0, body);
  }

  const body = new Uint8Array(4 + chunks.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, chunks.length, false);
  for (let i = 0; i < chunks.length; i++) {
    view.setUint32(4 + i * 4, (mdatDataStart + chunks[i].relativeMdatOffset) >>> 0, false);
  }
  return fullBox('stco', 0, 0, body);
}

function buildTrakBox(
  track: NormalizedTrack,
  mdatDataStart: number,
  useCo64: boolean
): Uint8Array {
  const mediaHeader =
    track.kind === 'video'
      ? fullBox('vmhd', 0, 1, new Uint8Array(8))
      : fullBox('smhd', 0, 0, new Uint8Array(4));

  const urlBox = fullBox('url ', 0, 1);
  const dref = fullBox('dref', 0, 0, u32(1), urlBox);
  const dinf = box('dinf', dref);

  const stsd = fullBox('stsd', 0, 0, u32(1), track.stsdEntry);
  const stts = buildSttsBox(track.samples);
  const ctts = track.kind === 'video' ? buildCttsBox(track.samples) : null;
  const stss = track.kind === 'video' ? buildStssBox(track.samples) : null;
  const stsc = buildStscBox(track.chunks);
  const stsz = buildStszBox(track.samples);
  const chunkOffsets = buildChunkOffsetBox(track.chunks, mdatDataStart, useCo64);

  const stblParts: Uint8Array[] = [stsd, stts];
  if (ctts) stblParts.push(ctts);
  if (stss) stblParts.push(stss);
  stblParts.push(stsc, stsz, chunkOffsets);

  const stbl = box('stbl', ...stblParts);
  const minf = box('minf', mediaHeader, dinf, stbl);
  const mdia = box('mdia', buildMdhdBox(track), buildHdlrBox(track.kind), minf);

  return box('trak', buildTkhdBox(track), mdia);
}

/**
 * Muxes demuxed video and/or audio tracks into a fast-start progressive ISO BMFF (.mp4) file.
 * Uses zero-copy chunk parts so large recordings don't duplicate sample data in RAM.
 */
export function muxToMp4(input: MuxMp4Input): MuxMp4Output {
  const hasVideo = Boolean(input.video && input.video.samples.length > 0);
  const hasAudio = Boolean(input.audio && input.audio.samples.length > 0);

  if (!hasVideo && !hasAudio) {
    throw new Error('串流中找不到有效的影像或音訊資料，無法封裝為 MP4');
  }

  // Compute aligned timeline shift (preserve A/V sync when timelines are close)
  let videoShift = 0;
  let audioShift = 0;

  if (hasVideo && hasAudio) {
    const vTrack = input.video!;
    const aTrack = input.audio!;
    const firstVideoSec = vTrack.samples[0].dts / vTrack.timescale;
    const firstAudioSec = aTrack.samples[0].dts / aTrack.timescale;

    if (Math.abs(firstVideoSec - firstAudioSec) < 10) {
      const commonSec = Math.min(firstVideoSec, firstAudioSec);
      videoShift = commonSec * vTrack.timescale;
      audioShift = commonSec * aTrack.timescale;
    } else {
      videoShift = vTrack.samples[0].dts;
      audioShift = aTrack.samples[0].dts;
    }
  } else if (hasVideo) {
    videoShift = input.video!.samples[0].dts;
  } else if (hasAudio) {
    audioShift = input.audio!.samples[0].dts;
  }

  const tracks: NormalizedTrack[] = [];
  let nextTrackId = 1;

  if (hasVideo) {
    const v = input.video!;
    const fallbackStep = Math.max(1, Math.round(v.timescale / 30));
    const { normalized, totalDuration } = normalizeTrackSamples(
      v.samples,
      v.timescale,
      fallbackStep,
      videoShift
    );
    const durationInMovieUnits = Math.max(
      1,
      Math.round((totalDuration / v.timescale) * MOVIE_TIMESCALE)
    );
    tracks.push({
      kind: 'video',
      trackId: nextTrackId++,
      timescale: v.timescale,
      durationInTrackUnits: totalDuration,
      durationInMovieUnits,
      width: v.width || 1280,
      height: v.height || 720,
      stsdEntry: buildVisualSampleEntry(v),
      samples: normalized,
      chunks: [],
    });
  }

  if (hasAudio) {
    const a = input.audio!;
    const fallbackStep = Math.max(1, Math.round((1024 * a.timescale) / (a.sampleRate || 48000)));
    const { normalized, totalDuration } = normalizeTrackSamples(
      a.samples,
      a.timescale,
      fallbackStep,
      audioShift
    );
    const durationInMovieUnits = Math.max(
      1,
      Math.round((totalDuration / a.timescale) * MOVIE_TIMESCALE)
    );
    tracks.push({
      kind: 'audio',
      trackId: nextTrackId++,
      timescale: a.timescale,
      durationInTrackUnits: totalDuration,
      durationInMovieUnits,
      width: 0,
      height: 0,
      stsdEntry: buildAudioSampleEntry(a),
      samples: normalized,
      chunks: [],
    });
  }

  // Interleave track chunks round-robin in small sample groups for fast seeking & playback
  const allChunks: TrackChunkPlan[] = [];
  const cursors = tracks.map(() => 0);

  while (true) {
    let progressed = false;
    for (let tIdx = 0; tIdx < tracks.length; tIdx++) {
      const track = tracks[tIdx];
      const start = cursors[tIdx];
      if (start >= track.samples.length) continue;

      const end = Math.min(track.samples.length, start + CHUNK_TARGET_SAMPLES);
      const sampleIndices: number[] = [];
      let byteSize = 0;
      for (let s = start; s < end; s++) {
        sampleIndices.push(s);
        byteSize += track.samples[s].data.byteLength;
      }

      const plan: TrackChunkPlan = {
        trackIndex: tIdx,
        sampleIndices,
        byteSize,
        relativeMdatOffset: 0,
      };
      track.chunks.push(plan);
      allChunks.push(plan);
      cursors[tIdx] = end;
      progressed = true;
    }
    if (!progressed) break;
  }

  // Assign relative mdat offsets & collect ordered sample parts
  let mdatPayloadSize = 0;
  const sampleDataParts: Uint8Array[] = [];
  for (let i = 0; i < allChunks.length; i++) {
    const chunk = allChunks[i];
    chunk.relativeMdatOffset = mdatPayloadSize;
    const track = tracks[chunk.trackIndex];
    for (let j = 0; j < chunk.sampleIndices.length; j++) {
      const data = track.samples[chunk.sampleIndices[j]].data;
      sampleDataParts.push(data);
      mdatPayloadSize += data.byteLength;
    }
  }

  // Build ftyp box
  const videoBrand = input.video?.codec === 'hvc1' ? 'hvc1' : 'avc1';
  const ftyp = box(
    'ftyp',
    asciiBytes('isom'),
    u32(0x00000200),
    asciiBytes('isom'),
    asciiBytes('iso2'),
    asciiBytes(videoBrand),
    asciiBytes('mp41')
  );

  const movieDurationMs = tracks.reduce((max, t) => Math.max(max, t.durationInMovieUnits), 0);
  const useLargeMdat = mdatPayloadSize + 8 > 0xffffffff;
  const mdatHeaderSize = useLargeMdat ? 16 : 8;

  // Use 64-bit co64 once chunk offsets can exceed signed 32-bit max (2 GiB) for broadest player compatibility
  const useCo64 = mdatPayloadSize + 16 * 1024 * 1024 > 0x7fffffff;

  // Pass 1: build moov with offset=0 to measure exact moov byteLength
  const buildMoov = (mdatDataStart: number): Uint8Array => {
    const mvhd = buildMvhdBox(movieDurationMs, nextTrackId);
    const trakBoxes = tracks.map((t) => buildTrakBox(t, mdatDataStart, useCo64));
    return box('moov', mvhd, ...trakBoxes);
  };

  const moovPass1 = buildMoov(0);
  const mdatDataStart = ftyp.byteLength + moovPass1.byteLength + mdatHeaderSize;

  // Pass 2: build final moov with exact mdat chunk offsets
  const moov = buildMoov(mdatDataStart);

  // Build mdat box header
  let mdatHeader: Uint8Array;
  if (useLargeMdat) {
    mdatHeader = new Uint8Array(16);
    const view = new DataView(mdatHeader.buffer);
    view.setUint32(0, 1, false);
    mdatHeader.set(asciiBytes('mdat'), 4);
    view.setBigUint64(8, BigInt(mdatPayloadSize + 16), false);
  } else {
    mdatHeader = new Uint8Array(8);
    const view = new DataView(mdatHeader.buffer);
    view.setUint32(0, (mdatPayloadSize + 8) >>> 0, false);
    mdatHeader.set(asciiBytes('mdat'), 4);
  }

  const parts: Uint8Array[] = [ftyp, moov, mdatHeader, ...sampleDataParts];
  const totalBytes = ftyp.byteLength + moov.byteLength + mdatHeader.byteLength + mdatPayloadSize;

  return {
    parts,
    totalBytes,
    durationSec: movieDurationMs / MOVIE_TIMESCALE,
    width: input.video?.width,
    height: input.video?.height,
    toBlob: () => new Blob(parts as BlobPart[], { type: 'video/mp4' }),
  };
}

// Re-export i32 helper usage guard (unused lint safety if needed)
export const __mp4MuxerInternals = { i32 };

// ---------------------------------------------------------------------------
// Streaming MP4 Muxer (ftyp + [free|mdat64] + mdat payload + moov at EOF)
// Streams sample payloads directly to a SeekableByteSink (OPFS / Local FS)
// while keeping only compact typed-array sample metadata (~25 B/sample) in RAM.
// ---------------------------------------------------------------------------

export interface SeekableByteSink {
  write(data: Uint8Array): Promise<void>;
  writeAt(offset: number, data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export interface StreamingMp4FinalizeResult {
  totalBytes: number;
  durationSec: number;
  width?: number;
  height?: number;
}

/**
 * Fixed-block in-memory SeekableByteSink used for unit tests or environments
 * where OPFS / File System Access API is unavailable. Uses 4 MiB blocks to avoid
 * per-sample ArrayBuffer overhead.
 */
export class MemorySeekableSink implements SeekableByteSink {
  private readonly blockSize: number;
  private blocks: Uint8Array[] = [];
  private length = 0;

  constructor(blockSize = 4 * 1024 * 1024) {
    this.blockSize = Math.max(4096, blockSize);
  }

  async write(data: Uint8Array): Promise<void> {
    if (data.byteLength === 0) return;
    await this.writeAt(this.length, data);
  }

  async writeAt(offset: number, data: Uint8Array): Promise<void> {
    if (data.byteLength === 0) return;
    let remaining = data.byteLength;
    let srcOffset = 0;
    let dstOffset = offset;

    while (remaining > 0) {
      const blockIdx = Math.floor(dstOffset / this.blockSize);
      const inBlockOffset = dstOffset % this.blockSize;
      while (this.blocks.length <= blockIdx) {
        this.blocks.push(new Uint8Array(this.blockSize));
      }
      const copyLen = Math.min(remaining, this.blockSize - inBlockOffset);
      this.blocks[blockIdx].set(data.subarray(srcOffset, srcOffset + copyLen), inBlockOffset);
      srcOffset += copyLen;
      dstOffset += copyLen;
      remaining -= copyLen;
    }

    if (dstOffset > this.length) {
      this.length = dstOffset;
    }
  }

  async close(): Promise<void> {
    // no-op for memory sink
  }

  async abort(): Promise<void> {
    this.blocks = [];
    this.length = 0;
  }

  get byteLength(): number {
    return this.length;
  }

  toParts(): Uint8Array[] {
    if (this.length === 0) return [];
    const parts: Uint8Array[] = [];
    let remaining = this.length;
    for (let i = 0; i < this.blocks.length && remaining > 0; i++) {
      const take = Math.min(remaining, this.blockSize);
      parts.push(take === this.blockSize ? this.blocks[i] : this.blocks[i].subarray(0, take));
      remaining -= take;
    }
    return parts;
  }

  toBlob(mimeType = 'video/mp4'): Blob {
    return new Blob(this.toParts() as BlobPart[], { type: mimeType });
  }

  toUint8Array(): Uint8Array {
    return concatBytes(this.toParts());
  }
}

class CompactSampleTable {
  count = 0;
  private capacity = 1024;
  dts = new Float64Array(this.capacity);
  pts = new Float64Array(this.capacity);
  explicitDuration = new Uint32Array(this.capacity); // 0 means unset
  size = new Uint32Array(this.capacity);
  isKeyframe = new Uint8Array(this.capacity);

  push(
    dts: number,
    pts: number,
    duration: number | undefined,
    size: number,
    isKeyframe: boolean
  ): void {
    if (this.count >= this.capacity) {
      const nextCap = this.capacity * 2;
      const nextDts = new Float64Array(nextCap);
      nextDts.set(this.dts);
      this.dts = nextDts;

      const nextPts = new Float64Array(nextCap);
      nextPts.set(this.pts);
      this.pts = nextPts;

      const nextDur = new Uint32Array(nextCap);
      nextDur.set(this.explicitDuration);
      this.explicitDuration = nextDur;

      const nextSize = new Uint32Array(nextCap);
      nextSize.set(this.size);
      this.size = nextSize;

      const nextKf = new Uint8Array(nextCap);
      nextKf.set(this.isKeyframe);
      this.isKeyframe = nextKf;

      this.capacity = nextCap;
    }
    const i = this.count++;
    this.dts[i] = dts;
    this.pts[i] = pts;
    this.explicitDuration[i] = duration && duration > 0 ? Math.round(duration) : 0;
    this.size[i] = size >>> 0;
    this.isKeyframe[i] = isKeyframe ? 1 : 0;
  }

  clear(): void {
    this.count = 0;
    this.capacity = 0;
    this.dts = new Float64Array(0);
    this.pts = new Float64Array(0);
    this.explicitDuration = new Uint32Array(0);
    this.size = new Uint32Array(0);
    this.isKeyframe = new Uint8Array(0);
  }
}

interface StreamChunkRecord {
  fileOffset: number;
  sampleCount: number;
}

interface StreamVideoMeta {
  codec: 'avc1' | 'hvc1' | 'raw';
  timescale: number;
  width: number;
  height: number;
  sps?: Uint8Array[];
  pps?: Uint8Array[];
  vps?: Uint8Array[];
  rawStsdEntry?: Uint8Array;
}

interface StreamAudioMeta {
  codec: 'mp4a' | 'mp3' | 'raw';
  timescale: number;
  sampleRate: number;
  channelCount: number;
  audioSpecificConfig?: Uint8Array;
  objectTypeIndication?: number;
  rawStsdEntry?: Uint8Array;
}

function normalizeCompactSamples(
  table: CompactSampleTable,
  timescale: number,
  fallbackStep: number,
  baseShift: number
): { durations: Uint32Array; cts: Int32Array; totalDuration: number } {
  const count = table.count;
  if (count === 0) {
    return { durations: new Uint32Array(0), cts: new Int32Array(0), totalDuration: 0 };
  }

  const shiftedDts = new Float64Array(count);
  const shiftedPts = new Float64Array(count);

  for (let i = 0; i < count; i++) {
    shiftedDts[i] = Math.round(table.dts[i] - baseShift);
    shiftedPts[i] = Math.round(table.pts[i] - baseShift);
  }

  // Enforce non-decreasing DTS to prevent negative stts durations
  for (let i = 1; i < count; i++) {
    if (shiftedDts[i] <= shiftedDts[i - 1]) {
      const prevDur = table.explicitDuration[i - 1];
      const step = prevDur > 0 ? prevDur : fallbackStep;
      const adjust = shiftedDts[i - 1] + step - shiftedDts[i];
      shiftedDts[i] += adjust;
      shiftedPts[i] += adjust;
    }
  }

  // Compute median positive step for fallback
  const maxDiff = timescale * 10;
  let diffCount = 0;
  for (let i = 0; i < count - 1; i++) {
    const d = shiftedDts[i + 1] - shiftedDts[i];
    if (d > 0 && d < maxDiff) diffCount++;
  }

  let typicalStep = fallbackStep;
  if (diffCount > 0) {
    const diffs = new Float64Array(diffCount);
    let p = 0;
    for (let i = 0; i < count - 1; i++) {
      const d = shiftedDts[i + 1] - shiftedDts[i];
      if (d > 0 && d < maxDiff) diffs[p++] = d;
    }
    diffs.sort();
    typicalStep = diffs[Math.floor(diffCount / 2)];
  }

  const durations = new Uint32Array(count);
  const cts = new Int32Array(count);
  let totalDuration = 0;
  const maxStep = Math.max(typicalStep * 20, timescale * 5);

  for (let i = 0; i < count; i++) {
    let dur: number;
    const explicit = table.explicitDuration[i];
    if (i < count - 1) {
      const delta = shiftedDts[i + 1] - shiftedDts[i];
      if (delta > 0 && delta <= maxStep) {
        dur = delta;
      } else if (explicit > 0) {
        dur = explicit;
      } else {
        dur = typicalStep;
      }
    } else {
      dur = explicit > 0 ? explicit : typicalStep;
    }

    const clampedDur = Math.max(1, Math.round(dur));
    durations[i] = clampedDur >>> 0;
    cts[i] = Math.round(shiftedPts[i] - shiftedDts[i]) | 0;
    totalDuration += clampedDur;
  }

  return { durations, cts, totalDuration };
}

function buildSttsBoxFromDurations(durations: Uint32Array, count: number): Uint8Array {
  const runs: Array<{ count: number; delta: number }> = [];
  for (let i = 0; i < count; i++) {
    const delta = durations[i];
    const last = runs[runs.length - 1];
    if (last && last.delta === delta) {
      last.count++;
    } else {
      runs.push({ count: 1, delta });
    }
  }

  const body = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(body.buffer);
  view.setUint32(0, runs.length, false);
  for (let i = 0; i < runs.length; i++) {
    view.setUint32(4 + i * 8, runs[i].count, false);
    view.setUint32(8 + i * 8, runs[i].delta, false);
  }
  return fullBox('stts', 0, 0, body);
}

function buildCttsBoxFromCts(cts: Int32Array, count: number): Uint8Array | null {
  let hasNonZero = false;
  let hasNegative = false;
  for (let i = 0; i < count; i++) {
    const v = cts[i];
    if (v !== 0) hasNonZero = true;
    if (v < 0) hasNegative = true;
  }
  if (!hasNonZero) return null;

  const runs: Array<{ count: number; offset: number }> = [];
  for (let i = 0; i < count; i++) {
    const offset = cts[i];
    const last = runs[runs.length - 1];
    if (last && last.offset === offset) {
      last.count++;
    } else {
      runs.push({ count: 1, offset });
    }
  }

  const version = hasNegative ? 1 : 0;
  const body = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(body.buffer);
  view.setUint32(0, runs.length, false);
  for (let i = 0; i < runs.length; i++) {
    view.setUint32(4 + i * 8, runs[i].count, false);
    if (version === 1) {
      view.setInt32(8 + i * 8, runs[i].offset, false);
    } else {
      view.setUint32(8 + i * 8, runs[i].offset >>> 0, false);
    }
  }
  return fullBox('ctts', version, 0, body);
}

function buildStssBoxFromKeyframes(isKeyframe: Uint8Array, count: number): Uint8Array | null {
  let syncCount = 0;
  for (let i = 0; i < count; i++) {
    if (isKeyframe[i]) syncCount++;
  }
  if (syncCount === 0 || syncCount === count) {
    return null;
  }
  const body = new Uint8Array(4 + syncCount * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, syncCount, false);
  let pos = 4;
  for (let i = 0; i < count; i++) {
    if (isKeyframe[i]) {
      view.setUint32(pos, i + 1, false); // 1-based sample number
      pos += 4;
    }
  }
  return fullBox('stss', 0, 0, body);
}

function buildStreamStscBox(chunks: StreamChunkRecord[]): Uint8Array {
  const entries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
  for (let i = 0; i < chunks.length; i++) {
    const count = chunks[i].sampleCount;
    const prev = entries[entries.length - 1];
    if (!prev || prev.samplesPerChunk !== count) {
      entries.push({ firstChunk: i + 1, samplesPerChunk: count });
    }
  }

  const body = new Uint8Array(4 + entries.length * 12);
  const view = new DataView(body.buffer);
  view.setUint32(0, entries.length, false);
  for (let i = 0; i < entries.length; i++) {
    view.setUint32(4 + i * 12, entries[i].firstChunk, false);
    view.setUint32(8 + i * 12, entries[i].samplesPerChunk, false);
    view.setUint32(12 + i * 12, 1, false);
  }
  return fullBox('stsc', 0, 0, body);
}

function buildStszBoxFromSizes(sizes: Uint32Array, count: number): Uint8Array {
  const body = new Uint8Array(8 + count * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, 0, false); // sample_size = 0 (variable)
  view.setUint32(4, count, false);
  for (let i = 0; i < count; i++) {
    view.setUint32(8 + i * 4, sizes[i], false);
  }
  return fullBox('stsz', 0, 0, body);
}

function buildStreamChunkOffsetBox(chunks: StreamChunkRecord[], useCo64: boolean): Uint8Array {
  if (useCo64) {
    const body = new Uint8Array(4 + chunks.length * 8);
    const view = new DataView(body.buffer);
    view.setUint32(0, chunks.length, false);
    for (let i = 0; i < chunks.length; i++) {
      view.setBigUint64(4 + i * 8, BigInt(chunks[i].fileOffset), false);
    }
    return fullBox('co64', 0, 0, body);
  }

  const body = new Uint8Array(4 + chunks.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, chunks.length, false);
  for (let i = 0; i < chunks.length; i++) {
    view.setUint32(4 + i * 4, chunks[i].fileOffset >>> 0, false);
  }
  return fullBox('stco', 0, 0, body);
}

function buildFtypBox(videoBrand: 'avc1' | 'hvc1'): Uint8Array {
  return box(
    'ftyp',
    asciiBytes('isom'),
    u32(0x00000200),
    asciiBytes('isom'),
    asciiBytes('iso2'),
    asciiBytes(videoBrand),
    asciiBytes('mp41')
  );
}

function detectVideoBrand(meta?: StreamVideoMeta): 'avc1' | 'hvc1' {
  if (!meta) return 'avc1';
  if (meta.codec === 'hvc1') return 'hvc1';
  if (meta.rawStsdEntry && meta.rawStsdEntry.byteLength >= 8) {
    const fourcc = String.fromCharCode(
      meta.rawStsdEntry[4],
      meta.rawStsdEntry[5],
      meta.rawStsdEntry[6],
      meta.rawStsdEntry[7]
    );
    if (fourcc === 'hvc1' || fourcc === 'hev1') return 'hvc1';
  }
  return 'avc1';
}

const STREAM_FTYP_SIZE = 32;
const STREAM_MDAT_HEADER_RESERVED = 16;
const STREAM_MDAT_DATA_START = STREAM_FTYP_SIZE + STREAM_MDAT_HEADER_RESERVED;

/**
 * Streaming ISO BMFF (.mp4) muxer that writes sample payloads directly into a
 * SeekableByteSink as segments are demuxed, keeping only compact sample metadata
 * in RAM. At finalize(), patches the reserved mdat header and appends moov at EOF.
 */
export class StreamingMp4Muxer {
  private initialized = false;
  private finalized = false;
  private currentFileOffset = 0;
  private mdatPayloadBytes = 0;

  private videoMeta?: StreamVideoMeta;
  private videoTable = new CompactSampleTable();
  private videoChunks: StreamChunkRecord[] = [];
  private fallbackWidth?: number;
  private fallbackHeight?: number;

  private audioMeta?: StreamAudioMeta;
  private audioTable = new CompactSampleTable();
  private audioChunks: StreamChunkRecord[] = [];

  constructor(private readonly sink: SeekableByteSink) {}

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    const initialFtyp = buildFtypBox('avc1');
    const mdatPlaceholder = new Uint8Array(STREAM_MDAT_HEADER_RESERVED);
    const view = new DataView(mdatPlaceholder.buffer);
    view.setUint32(0, 1, false);
    mdatPlaceholder.set(asciiBytes('mdat'), 4);
    view.setBigUint64(8, BigInt(STREAM_MDAT_HEADER_RESERVED), false);

    await this.sink.write(initialFtyp);
    await this.sink.write(mdatPlaceholder);
    this.currentFileOffset = STREAM_MDAT_DATA_START;
  }

  setFallbackVideoDimensions(width?: number, height?: number): void {
    if (width && width > 0) this.fallbackWidth = width;
    if (height && height > 0) this.fallbackHeight = height;
  }

  async appendVideoTrack(track: DemuxedVideoTrack): Promise<void> {
    if (this.finalized) {
      throw new Error('StreamingMp4Muxer 已完成封裝，無法再寫入視訊資料');
    }

    if (!this.videoMeta) {
      this.videoMeta = {
        codec: track.codec,
        timescale: track.timescale,
        width: track.width,
        height: track.height,
        sps: track.sps ? [...track.sps] : undefined,
        pps: track.pps ? [...track.pps] : undefined,
        vps: track.vps ? [...track.vps] : undefined,
        rawStsdEntry: track.rawStsdEntry,
      };
    } else {
      if (track.width > 0) this.videoMeta.width = track.width;
      if (track.height > 0) this.videoMeta.height = track.height;
      if (track.sps && track.sps.length > 0) this.videoMeta.sps = [...track.sps];
      if (track.pps && track.pps.length > 0) this.videoMeta.pps = [...track.pps];
      if (track.vps && track.vps.length > 0) this.videoMeta.vps = [...track.vps];
      if (track.rawStsdEntry && track.rawStsdEntry.byteLength >= 8) {
        this.videoMeta.rawStsdEntry = track.rawStsdEntry;
      }
    }

    const samples = track.samples;
    if (samples.length === 0) return;

    await this.ensureInitialized();

    const chunkStartOffset = this.currentFileOffset;
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i];
      const byteLen = sample.data.byteLength;
      if (byteLen > 0) {
        await this.sink.write(sample.data);
      }
      this.videoTable.push(sample.dts, sample.pts, sample.duration, byteLen, sample.isKeyframe);
      this.currentFileOffset += byteLen;
      this.mdatPayloadBytes += byteLen;
    }

    this.videoChunks.push({
      fileOffset: chunkStartOffset,
      sampleCount: samples.length,
    });
  }

  async appendAudioTrack(track: DemuxedAudioTrack): Promise<void> {
    if (this.finalized) {
      throw new Error('StreamingMp4Muxer 已完成封裝，無法再寫入音訊資料');
    }

    if (!this.audioMeta) {
      this.audioMeta = {
        codec: track.codec,
        timescale: track.timescale,
        sampleRate: track.sampleRate,
        channelCount: track.channelCount,
        audioSpecificConfig: track.audioSpecificConfig,
        objectTypeIndication: track.objectTypeIndication,
        rawStsdEntry: track.rawStsdEntry,
      };
    } else {
      if (track.sampleRate > 0) this.audioMeta.sampleRate = track.sampleRate;
      if (track.channelCount > 0) this.audioMeta.channelCount = track.channelCount;
      if (track.audioSpecificConfig && track.audioSpecificConfig.byteLength > 0) {
        this.audioMeta.audioSpecificConfig = track.audioSpecificConfig;
      }
      if (track.rawStsdEntry && track.rawStsdEntry.byteLength >= 8) {
        this.audioMeta.rawStsdEntry = track.rawStsdEntry;
      }
    }

    const samples = track.samples;
    if (samples.length === 0) return;

    await this.ensureInitialized();

    const chunkStartOffset = this.currentFileOffset;
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i];
      const byteLen = sample.data.byteLength;
      if (byteLen > 0) {
        await this.sink.write(sample.data);
      }
      this.audioTable.push(sample.dts, sample.pts, sample.duration, byteLen, sample.isKeyframe);
      this.currentFileOffset += byteLen;
      this.mdatPayloadBytes += byteLen;
    }

    this.audioChunks.push({
      fileOffset: chunkStartOffset,
      sampleCount: samples.length,
    });
  }

  async finalize(): Promise<StreamingMp4FinalizeResult> {
    if (this.finalized) {
      throw new Error('StreamingMp4Muxer 已完成封裝');
    }
    this.finalized = true;

    const hasVideo = Boolean(this.videoMeta && this.videoTable.count > 0);
    const hasAudio = Boolean(this.audioMeta && this.audioTable.count > 0);

    if (!hasVideo && !hasAudio) {
      throw new Error('串流中找不到有效的影像或音訊資料，無法封裝為 MP4');
    }

    await this.ensureInitialized();

    // Apply fallback variant dimensions if demuxer did not extract real dimensions
    if (this.videoMeta) {
      if ((!this.videoMeta.width || this.videoMeta.width === 0) && this.fallbackWidth) {
        this.videoMeta.width = this.fallbackWidth;
      }
      if ((!this.videoMeta.height || this.videoMeta.height === 0) && this.fallbackHeight) {
        this.videoMeta.height = this.fallbackHeight;
      }
    }

    // Patch ftyp at offset 0 if codec requires hvc1 brand
    const videoBrand = detectVideoBrand(this.videoMeta);
    if (videoBrand !== 'avc1') {
      await this.sink.writeAt(0, buildFtypBox(videoBrand));
    }

    // Patch reserved 16-byte mdat header at offset 32:
    // - For <= 4 GiB payloads: 8-byte 'free' box + 8-byte 32-bit 'mdat' header (broadest parser compatibility)
    // - For > 4 GiB payloads: 16-byte 64-bit largesize 'mdat' header
    const mdatHeaderSlot = new Uint8Array(STREAM_MDAT_HEADER_RESERVED);
    const headerView = new DataView(mdatHeaderSlot.buffer);
    if (this.mdatPayloadBytes + 8 > 0xffffffff) {
      headerView.setUint32(0, 1, false);
      mdatHeaderSlot.set(asciiBytes('mdat'), 4);
      headerView.setBigUint64(8, BigInt(this.mdatPayloadBytes + STREAM_MDAT_HEADER_RESERVED), false);
    } else {
      headerView.setUint32(0, 8, false);
      mdatHeaderSlot.set(asciiBytes('free'), 4);
      headerView.setUint32(8, (this.mdatPayloadBytes + 8) >>> 0, false);
      mdatHeaderSlot.set(asciiBytes('mdat'), 12);
    }
    await this.sink.writeAt(STREAM_FTYP_SIZE, mdatHeaderSlot);

    // Compute aligned A/V timeline shift
    let videoShift = 0;
    let audioShift = 0;
    if (hasVideo && hasAudio) {
      const firstVideoSec = this.videoTable.dts[0] / this.videoMeta!.timescale;
      const firstAudioSec = this.audioTable.dts[0] / this.audioMeta!.timescale;
      if (Math.abs(firstVideoSec - firstAudioSec) < 10) {
        const commonSec = Math.min(firstVideoSec, firstAudioSec);
        videoShift = commonSec * this.videoMeta!.timescale;
        audioShift = commonSec * this.audioMeta!.timescale;
      } else {
        videoShift = this.videoTable.dts[0];
        audioShift = this.audioTable.dts[0];
      }
    } else if (hasVideo) {
      videoShift = this.videoTable.dts[0];
    } else if (hasAudio) {
      audioShift = this.audioTable.dts[0];
    }

    // Exact 64-bit chunk offset check
    let maxChunkOffset = 0;
    for (let i = 0; i < this.videoChunks.length; i++) {
      if (this.videoChunks[i].fileOffset > maxChunkOffset) {
        maxChunkOffset = this.videoChunks[i].fileOffset;
      }
    }
    for (let i = 0; i < this.audioChunks.length; i++) {
      if (this.audioChunks[i].fileOffset > maxChunkOffset) {
        maxChunkOffset = this.audioChunks[i].fileOffset;
      }
    }
    const useCo64 = maxChunkOffset > 0x7fffffff;

    const trakBoxes: Uint8Array[] = [];
    let nextTrackId = 1;
    let movieDurationMs = 0;

    if (hasVideo) {
      const v = this.videoMeta!;
      const fallbackStep = Math.max(1, Math.round(v.timescale / 30));
      const { durations, cts, totalDuration } = normalizeCompactSamples(
        this.videoTable,
        v.timescale,
        fallbackStep,
        videoShift
      );
      const durationInMovieUnits = Math.max(
        1,
        Math.round((totalDuration / v.timescale) * MOVIE_TIMESCALE)
      );
      movieDurationMs = Math.max(movieDurationMs, durationInMovieUnits);

      const header: TrackHeaderFields = {
        kind: 'video',
        trackId: nextTrackId++,
        timescale: v.timescale,
        durationInTrackUnits: totalDuration,
        durationInMovieUnits,
        width: v.width || this.fallbackWidth || 1280,
        height: v.height || this.fallbackHeight || 720,
      };

      const stsdEntry = buildVisualSampleEntry({
        ...v,
        width: header.width,
        height: header.height,
        samples: [],
      });

      const stsd = fullBox('stsd', 0, 0, u32(1), stsdEntry);
      const stts = buildSttsBoxFromDurations(durations, this.videoTable.count);
      const ctts = buildCttsBoxFromCts(cts, this.videoTable.count);
      const stss = buildStssBoxFromKeyframes(this.videoTable.isKeyframe, this.videoTable.count);
      const stsc = buildStreamStscBox(this.videoChunks);
      const stsz = buildStszBoxFromSizes(this.videoTable.size, this.videoTable.count);
      const chunkOffsets = buildStreamChunkOffsetBox(this.videoChunks, useCo64);

      const stblParts: Uint8Array[] = [stsd, stts];
      if (ctts) stblParts.push(ctts);
      if (stss) stblParts.push(stss);
      stblParts.push(stsc, stsz, chunkOffsets);

      const urlBox = fullBox('url ', 0, 1);
      const dref = fullBox('dref', 0, 0, u32(1), urlBox);
      const dinf = box('dinf', dref);
      const stbl = box('stbl', ...stblParts);
      const minf = box('minf', fullBox('vmhd', 0, 1, new Uint8Array(8)), dinf, stbl);
      const mdia = box('mdia', buildMdhdBox(header), buildHdlrBox('video'), minf);
      trakBoxes.push(box('trak', buildTkhdBox(header), mdia));
    }

    if (hasAudio) {
      const a = this.audioMeta!;
      const fallbackStep = Math.max(1, Math.round((1024 * a.timescale) / (a.sampleRate || 48000)));
      const { durations, totalDuration } = normalizeCompactSamples(
        this.audioTable,
        a.timescale,
        fallbackStep,
        audioShift
      );
      const durationInMovieUnits = Math.max(
        1,
        Math.round((totalDuration / a.timescale) * MOVIE_TIMESCALE)
      );
      movieDurationMs = Math.max(movieDurationMs, durationInMovieUnits);

      const header: TrackHeaderFields = {
        kind: 'audio',
        trackId: nextTrackId++,
        timescale: a.timescale,
        durationInTrackUnits: totalDuration,
        durationInMovieUnits,
        width: 0,
        height: 0,
      };

      const stsdEntry = buildAudioSampleEntry({
        ...a,
        samples: [],
      });

      const stsd = fullBox('stsd', 0, 0, u32(1), stsdEntry);
      const stts = buildSttsBoxFromDurations(durations, this.audioTable.count);
      const stsc = buildStreamStscBox(this.audioChunks);
      const stsz = buildStszBoxFromSizes(this.audioTable.size, this.audioTable.count);
      const chunkOffsets = buildStreamChunkOffsetBox(this.audioChunks, useCo64);

      const urlBox = fullBox('url ', 0, 1);
      const dref = fullBox('dref', 0, 0, u32(1), urlBox);
      const dinf = box('dinf', dref);
      const stbl = box('stbl', stsd, stts, stsc, stsz, chunkOffsets);
      const minf = box('minf', fullBox('smhd', 0, 0, new Uint8Array(4)), dinf, stbl);
      const mdia = box('mdia', buildMdhdBox(header), buildHdlrBox('audio'), minf);
      trakBoxes.push(box('trak', buildTkhdBox(header), mdia));
    }

    const mvhd = buildMvhdBox(movieDurationMs, nextTrackId);
    const moov = box('moov', mvhd, ...trakBoxes);

    await this.sink.write(moov);
    const totalBytes = this.currentFileOffset + moov.byteLength;
    await this.sink.close();

    const width = this.videoMeta?.width || this.fallbackWidth;
    const height = this.videoMeta?.height || this.fallbackHeight;

    // Release sample metadata tables promptly
    this.videoTable.clear();
    this.audioTable.clear();
    this.videoChunks = [];
    this.audioChunks = [];

    return {
      totalBytes,
      durationSec: movieDurationMs / MOVIE_TIMESCALE,
      width,
      height,
    };
  }
}
