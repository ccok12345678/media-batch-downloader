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

interface NormalizedTrack {
  kind: 'video' | 'audio';
  trackId: number;
  timescale: number;
  durationInTrackUnits: number;
  durationInMovieUnits: number;
  width: number;
  height: number;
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

function buildTkhdBox(track: NormalizedTrack): Uint8Array {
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

function buildMdhdBox(track: NormalizedTrack): Uint8Array {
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

  // Estimate if chunk offsets can exceed 32-bit unsigned max
  const useCo64 = mdatPayloadSize + 16 * 1024 * 1024 > 0xffffffff;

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
