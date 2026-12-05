import type { DemuxedAudioTrack, DemuxedSample, DemuxedVideoTrack, DemuxResult } from './hls-types';

interface IsoBox {
  type: string;
  start: number;
  headerSize: number;
  size: number;
  end: number;
}

function readFourCC(data: Uint8Array, offset: number): string {
  return String.fromCharCode(
    data[offset],
    data[offset + 1],
    data[offset + 2],
    data[offset + 3]
  );
}

function iterateBoxes(data: Uint8Array, start: number, end: number): IsoBox[] {
  const boxes: IsoBox[] = [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let pos = start;

  while (pos + 8 <= end) {
    let size = view.getUint32(pos, false);
    const type = readFourCC(data, pos + 4);
    let headerSize = 8;

    if (size === 1) {
      if (pos + 16 > end) break;
      size = Number(view.getBigUint64(pos + 8, false));
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }

    if (size < headerSize || pos + size > end) break;

    boxes.push({
      type,
      start: pos,
      headerSize,
      size,
      end: pos + size,
    });
    pos += size;
  }

  return boxes;
}

function findBox(boxes: IsoBox[], type: string): IsoBox | undefined {
  return boxes.find((b) => b.type === type);
}

interface TrackInitMetadata {
  trackId: number;
  handlerType: 'vide' | 'soun';
  timescale: number;
  width: number;
  height: number;
  sampleRate: number;
  channelCount: number;
  rawStsdEntry: Uint8Array;
  defaultSampleDuration: number;
  defaultSampleSize: number;
  defaultSampleFlags: number;
}

export function isFmp4Buffer(data: Uint8Array): boolean {
  if (data.byteLength < 8) return false;
  const type = readFourCC(data, 4);
  return type === 'ftyp' || type === 'styp' || type === 'moof' || type === 'moov' || type === 'sidx';
}

export interface Fmp4DemuxerOptions {
  /**
   * When true, sample data uses zero-copy subarray() views into the segment buffer.
   * Only enable when samples are drained and copied/written immediately after each segment.
   */
  zeroCopySubarray?: boolean;
}

export class Fmp4Demuxer {
  private tracks = new Map<number, TrackInitMetadata>();
  private samplesByTrack = new Map<number, DemuxedSample[]>();
  private lastSampleMetaByTrack = new Map<number, { dts: number; duration?: number }>();
  private discontinuityOffsetByTrack = new Map<number, number>();
  private pendingDiscontinuity = false;

  constructor(private readonly options?: Fmp4DemuxerOptions) {}

  markDiscontinuity(): void {
    this.pendingDiscontinuity = true;
  }

  /**
   * Parses an #EXT-X-MAP initialization segment (ftyp + moov).
   */
  appendInitSegment(data: Uint8Array): void {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const topBoxes = iterateBoxes(data, 0, data.byteLength);
    const moov = findBox(topBoxes, 'moov');
    if (!moov) return;

    const moovChildren = iterateBoxes(data, moov.start + moov.headerSize, moov.end);

    // Parse mvex -> trex defaults
    const trexMap = new Map<number, { duration: number; size: number; flags: number }>();
    const mvex = findBox(moovChildren, 'mvex');
    if (mvex) {
      const mvexChildren = iterateBoxes(data, mvex.start + mvex.headerSize, mvex.end);
      for (const box of mvexChildren) {
        if (box.type !== 'trex') continue;
        const p = box.start + box.headerSize;
        if (p + 24 > box.end) continue;
        const trackId = view.getUint32(p + 4, false);
        const defaultSampleDuration = view.getUint32(p + 12, false);
        const defaultSampleSize = view.getUint32(p + 16, false);
        const defaultSampleFlags = view.getUint32(p + 20, false);
        trexMap.set(trackId, {
          duration: defaultSampleDuration,
          size: defaultSampleSize,
          flags: defaultSampleFlags,
        });
      }
    }

    for (const box of moovChildren) {
      if (box.type !== 'trak') continue;
      const trakChildren = iterateBoxes(data, box.start + box.headerSize, box.end);
      const tkhd = findBox(trakChildren, 'tkhd');
      const mdia = findBox(trakChildren, 'mdia');
      if (!tkhd || !mdia) continue;

      const tkhdStart = tkhd.start + tkhd.headerSize;
      const tkhdVersion = data[tkhdStart];
      const trackId = view.getUint32(tkhdStart + (tkhdVersion === 1 ? 20 : 12), false);
      const widthOffset = tkhdStart + (tkhdVersion === 1 ? 88 : 76);
      const width = widthOffset + 8 <= tkhd.end ? view.getUint32(widthOffset, false) >>> 16 : 0;
      const height = widthOffset + 8 <= tkhd.end ? view.getUint32(widthOffset + 4, false) >>> 16 : 0;

      const mdiaChildren = iterateBoxes(data, mdia.start + mdia.headerSize, mdia.end);
      const mdhd = findBox(mdiaChildren, 'mdhd');
      const hdlr = findBox(mdiaChildren, 'hdlr');
      const minf = findBox(mdiaChildren, 'minf');
      if (!mdhd || !hdlr || !minf) continue;

      const mdhdStart = mdhd.start + mdhd.headerSize;
      const mdhdVersion = data[mdhdStart];
      const timescale = view.getUint32(mdhdStart + (mdhdVersion === 1 ? 20 : 12), false);

      const hdlrStart = hdlr.start + hdlr.headerSize;
      const handlerType = readFourCC(data, hdlrStart + 8);
      if (handlerType !== 'vide' && handlerType !== 'soun') continue;

      const minfChildren = iterateBoxes(data, minf.start + minf.headerSize, minf.end);
      const stbl = findBox(minfChildren, 'stbl');
      if (!stbl) continue;
      const stblChildren = iterateBoxes(data, stbl.start + stbl.headerSize, stbl.end);
      const stsd = findBox(stblChildren, 'stsd');
      if (!stsd) continue;

      const stsdPayloadStart = stsd.start + stsd.headerSize + 8; // version/flags(4) + entry_count(4)
      const entries = iterateBoxes(data, stsdPayloadStart, stsd.end);
      if (entries.length === 0) continue;

      const firstEntry = entries[0];
      const rawStsdEntry = data.slice(firstEntry.start, firstEntry.end);

      let entryWidth = width;
      let entryHeight = height;
      let sampleRate = timescale;
      let channelCount = 2;

      if (handlerType === 'vide' && rawStsdEntry.byteLength >= 36) {
        const entryView = new DataView(rawStsdEntry.buffer, rawStsdEntry.byteOffset, rawStsdEntry.byteLength);
        const w = entryView.getUint16(32, false);
        const h = entryView.getUint16(34, false);
        if (w > 0) entryWidth = w;
        if (h > 0) entryHeight = h;
      } else if (handlerType === 'soun' && rawStsdEntry.byteLength >= 36) {
        const entryView = new DataView(rawStsdEntry.buffer, rawStsdEntry.byteOffset, rawStsdEntry.byteLength);
        const ch = entryView.getUint16(24, false);
        const sr = entryView.getUint32(32, false) >>> 16;
        if (ch > 0) channelCount = ch;
        if (sr > 0) sampleRate = sr;
      }

      const trex = trexMap.get(trackId);
      this.tracks.set(trackId, {
        trackId,
        handlerType,
        timescale: timescale || 90_000,
        width: entryWidth || 1280,
        height: entryHeight || 720,
        sampleRate: sampleRate || 48000,
        channelCount,
        rawStsdEntry,
        defaultSampleDuration: trex?.duration ?? 0,
        defaultSampleSize: trex?.size ?? 0,
        defaultSampleFlags: trex?.flags ?? 0,
      });

      if (!this.samplesByTrack.has(trackId)) {
        this.samplesByTrack.set(trackId, []);
      }
    }
  }

  /**
   * Parses an fMP4 media segment containing one or more (moof + mdat) fragment pairs.
   * Also tolerates segments that inline a leading moov box.
   */
  appendMediaSegment(data: Uint8Array): void {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const topBoxes = iterateBoxes(data, 0, data.byteLength);

    if (findBox(topBoxes, 'moov')) {
      this.appendInitSegment(data);
    }

    if (this.pendingDiscontinuity) {
      for (const [trackId, last] of this.lastSampleMetaByTrack.entries()) {
        const step = last.duration ?? 1;
        this.discontinuityOffsetByTrack.set(trackId, last.dts + step);
      }
      this.pendingDiscontinuity = false;
    }

    for (let i = 0; i < topBoxes.length; i++) {
      const box = topBoxes[i];
      if (box.type !== 'moof') continue;

      const moofStart = box.start;
      const moofChildren = iterateBoxes(data, box.start + box.headerSize, box.end);

      // Locate associated mdat immediately following this moof
      let mdatBox: IsoBox | undefined;
      for (let j = i + 1; j < topBoxes.length; j++) {
        if (topBoxes[j].type === 'mdat') {
          mdatBox = topBoxes[j];
          break;
        }
        if (topBoxes[j].type === 'moof') break;
      }

      for (const child of moofChildren) {
        if (child.type !== 'traf') continue;
        this.parseTraf(data, view, child, moofStart, mdatBox);
      }
    }
  }

  private parseTraf(
    data: Uint8Array,
    view: DataView,
    traf: IsoBox,
    moofStart: number,
    mdatBox: IsoBox | undefined
  ): void {
    const trafChildren = iterateBoxes(data, traf.start + traf.headerSize, traf.end);
    const tfhd = findBox(trafChildren, 'tfhd');
    if (!tfhd) return;

    const tfhdStart = tfhd.start + tfhd.headerSize;
    const tfhdFlags = view.getUint32(tfhdStart, false) & 0x00ffffff;
    const trackId = view.getUint32(tfhdStart + 4, false);
    const meta = this.tracks.get(trackId);
    if (!meta) return;

    let pos = tfhdStart + 8;
    let baseDataOffset = moofStart;
    const hasBaseDataOffset = (tfhdFlags & 0x000001) !== 0;
    const hasSampleDescIdx = (tfhdFlags & 0x000002) !== 0;
    const hasDefaultDur = (tfhdFlags & 0x000008) !== 0;
    const hasDefaultSize = (tfhdFlags & 0x000010) !== 0;
    const hasDefaultFlags = (tfhdFlags & 0x000020) !== 0;

    if (hasBaseDataOffset) {
      baseDataOffset = Number(view.getBigUint64(pos, false));
      pos += 8;
    }
    if (hasSampleDescIdx) {
      pos += 4;
    }
    const defaultDuration = hasDefaultDur ? view.getUint32(pos, false) : meta.defaultSampleDuration;
    if (hasDefaultDur) pos += 4;
    const defaultSize = hasDefaultSize ? view.getUint32(pos, false) : meta.defaultSampleSize;
    if (hasDefaultSize) pos += 4;
    const defaultFlags = hasDefaultFlags ? view.getUint32(pos, false) : meta.defaultSampleFlags;

    // tfdt: baseMediaDecodeTime
    const discOffset = this.discontinuityOffsetByTrack.get(trackId) ?? 0;
    let currentDts = discOffset;
    const tfdt = findBox(trafChildren, 'tfdt');
    if (tfdt) {
      const tfdtStart = tfdt.start + tfdt.headerSize;
      const tfdtVersion = data[tfdtStart];
      const baseDecodeTime =
        tfdtVersion === 1
          ? Number(view.getBigUint64(tfdtStart + 4, false))
          : view.getUint32(tfdtStart + 4, false);
      currentDts = baseDecodeTime + discOffset;
    } else {
      const last = this.lastSampleMetaByTrack.get(trackId);
      if (last) {
        currentDts = last.dts + (last.duration ?? defaultDuration);
      }
    }

    const trackSamples = this.samplesByTrack.get(trackId) ?? [];
    this.samplesByTrack.set(trackId, trackSamples);

    let runningDataOffset = mdatBox ? mdatBox.start + mdatBox.headerSize : baseDataOffset;

    for (const trun of trafChildren) {
      if (trun.type !== 'trun') continue;

      const trunStart = trun.start + trun.headerSize;
      const version = data[trunStart];
      const flags = view.getUint32(trunStart, false) & 0x00ffffff;
      const sampleCount = view.getUint32(trunStart + 4, false);

      let p = trunStart + 8;
      const hasDataOffset = (flags & 0x000001) !== 0;
      const hasFirstFlags = (flags & 0x000004) !== 0;
      const hasSampleDur = (flags & 0x000100) !== 0;
      const hasSampleSize = (flags & 0x000200) !== 0;
      const hasSampleFlags = (flags & 0x000400) !== 0;
      const hasSampleCto = (flags & 0x000800) !== 0;

      let sampleDataPos = runningDataOffset;
      if (hasDataOffset) {
        const dataOffset = view.getInt32(p, false);
        p += 4;
        sampleDataPos = baseDataOffset + dataOffset;
      }

      let firstSampleFlags = defaultFlags;
      if (hasFirstFlags) {
        firstSampleFlags = view.getUint32(p, false);
        p += 4;
      }

      for (let s = 0; s < sampleCount; s++) {
        const duration = hasSampleDur ? view.getUint32(p, false) : defaultDuration;
        if (hasSampleDur) p += 4;

        const size = hasSampleSize ? view.getUint32(p, false) : defaultSize;
        if (hasSampleSize) p += 4;

        let sampleFlags = s === 0 && hasFirstFlags ? firstSampleFlags : defaultFlags;
        if (hasSampleFlags) {
          sampleFlags = view.getUint32(p, false);
          p += 4;
        }

        let cto = 0;
        if (hasSampleCto) {
          cto = version === 1 ? view.getInt32(p, false) : view.getUint32(p, false);
          p += 4;
        }

        if (sampleDataPos >= 0 && sampleDataPos + size <= data.byteLength && size > 0) {
          const sampleBytes = this.options?.zeroCopySubarray
            ? data.subarray(sampleDataPos, sampleDataPos + size)
            : data.slice(sampleDataPos, sampleDataPos + size);
          const isNonSync = ((sampleFlags >>> 16) & 0x01) !== 0;
          const isKeyframe = meta.handlerType === 'soun' ? true : !isNonSync;

          trackSamples.push({
            data: sampleBytes,
            dts: currentDts,
            pts: currentDts + cto,
            duration,
            isKeyframe,
          });
          this.lastSampleMetaByTrack.set(trackId, { dts: currentDts, duration });
        }

        sampleDataPos += size;
        currentDts += duration;
      }

      runningDataOffset = sampleDataPos;
    }
  }

  /**
   * Drains all samples accumulated since the previous drain() call, allowing
   * streaming muxers to flush segment payloads to disk and immediately release RAM.
   */
  drain(): DemuxResult {
    const result = this.buildDemuxResult();
    for (const trackId of this.samplesByTrack.keys()) {
      this.samplesByTrack.set(trackId, []);
    }
    return result;
  }

  finish(): DemuxResult {
    return this.buildDemuxResult();
  }

  private buildDemuxResult(): DemuxResult {
    const result: DemuxResult = {};

    for (const meta of this.tracks.values()) {
      const samples = this.samplesByTrack.get(meta.trackId) ?? [];
      if (samples.length === 0) continue;

      if (meta.handlerType === 'vide' && !result.video) {
        const video: DemuxedVideoTrack = {
          codec: 'raw',
          timescale: meta.timescale,
          width: meta.width,
          height: meta.height,
          rawStsdEntry: meta.rawStsdEntry,
          samples,
        };
        result.video = video;
      } else if (meta.handlerType === 'soun' && !result.audio) {
        const audio: DemuxedAudioTrack = {
          codec: 'raw',
          timescale: meta.timescale,
          sampleRate: meta.sampleRate,
          channelCount: meta.channelCount,
          rawStsdEntry: meta.rawStsdEntry,
          samples,
        };
        result.audio = audio;
      }
    }

    return result;
  }
}
