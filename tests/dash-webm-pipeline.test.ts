import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TIMESTAMP_SCALE,
  EBML_ID,
  TOP_LEVEL_SEGMENT_CHILDREN,
  WEBM_TRACK_TYPE_AUDIO,
  WEBM_TRACK_TYPE_VIDEO,
  concatBytes,
  ebmlElement,
  ebmlFloat64,
  ebmlInt,
  ebmlString,
  ebmlUint,
  ebmlVoid,
  encodeElementId,
  encodeIntBytes,
  encodeVintValue,
  iterateEbmlElements,
  readEbmlFloat,
  readEbmlInt,
  readEbmlString,
  readEbmlUint,
  readElementId,
  readVintValue,
} from '@/shared/webm/ebml';
import { parseWebmCues, parseWebmInit, WebmDemuxer } from '@/shared/webm/webm-demuxer';
import { StreamingWebmMuxer } from '@/shared/webm/webm-muxer';
import { downloadAndMuxDashToSink, probeDashManifest } from '@/shared/dash/dash-downloader';
import { MemorySeekableSink } from '@/shared/hls/mp4-muxer';

// ---------------------------------------------------------------------------
// Minimal WebM / EBML fixture builders
// ---------------------------------------------------------------------------

function buildEbmlHeader(): Uint8Array {
  return ebmlElement(
    EBML_ID.EBML,
    ebmlUint(EBML_ID.EBMLVersion, 1),
    ebmlUint(EBML_ID.EBMLReadVersion, 1),
    ebmlUint(EBML_ID.EBMLMaxIDLength, 4),
    ebmlUint(EBML_ID.EBMLMaxSizeLength, 8),
    ebmlString(EBML_ID.DocType, 'webm'),
    ebmlUint(EBML_ID.DocTypeVersion, 4),
    ebmlUint(EBML_ID.DocTypeReadVersion, 2)
  );
}

function buildWebmVideoInit(options?: {
  width?: number;
  height?: number;
  codecId?: string;
  codecPrivate?: Uint8Array;
  timestampScale?: number;
  durationTicks?: number;
  unknownSegmentSize?: boolean;
  extraPayloadSize?: number;
}): Uint8Array {
  const width = options?.width ?? 1920;
  const height = options?.height ?? 1080;
  const codecId = options?.codecId ?? 'V_VP9';
  const tsScale = options?.timestampScale ?? DEFAULT_TIMESTAMP_SCALE;

  const infoChildren: Uint8Array[] = [ebmlUint(EBML_ID.TimestampScale, tsScale)];
  if (options?.durationTicks !== undefined) {
    infoChildren.push(ebmlFloat64(EBML_ID.Duration, options.durationTicks));
  }
  const info = ebmlElement(EBML_ID.Info, ...infoChildren);

  const trackChildren: Uint8Array[] = [
    ebmlUint(EBML_ID.TrackNumber, 1),
    ebmlUint(EBML_ID.TrackUID, 101),
    ebmlUint(EBML_ID.TrackType, WEBM_TRACK_TYPE_VIDEO),
    ebmlString(EBML_ID.CodecID, codecId),
    ebmlUint(EBML_ID.DefaultDuration, 33_333_333),
    ebmlElement(
      EBML_ID.Video,
      ebmlUint(EBML_ID.PixelWidth, width),
      ebmlUint(EBML_ID.PixelHeight, height)
    ),
  ];
  if (options?.codecPrivate) {
    trackChildren.push(ebmlElement(EBML_ID.CodecPrivate, options.codecPrivate));
  }
  const tracks = ebmlElement(EBML_ID.Tracks, ebmlElement(EBML_ID.TrackEntry, ...trackChildren));
  const segBody = concatBytes([info, tracks]);

  const segId = encodeElementId(EBML_ID.Segment);
  const segSize = options?.unknownSegmentSize
    ? encodeVintValue(-1, 8)
    : encodeVintValue(segBody.byteLength + (options?.extraPayloadSize ?? 0), 8);

  return concatBytes([buildEbmlHeader(), segId, segSize, segBody]);
}

function buildWebmAudioInit(options?: {
  sampleRate?: number;
  channels?: number;
  codecId?: string;
  codecPrivate?: Uint8Array;
  codecDelayNs?: number;
  seekPreRollNs?: number;
}): Uint8Array {
  const info = ebmlElement(EBML_ID.Info, ebmlUint(EBML_ID.TimestampScale, DEFAULT_TIMESTAMP_SCALE));
  const opusHead =
    options?.codecPrivate ??
    new Uint8Array([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 0x01, 0x02, 0x38, 0x01, 0x80, 0xbb, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const trackChildren: Uint8Array[] = [
    ebmlUint(EBML_ID.TrackNumber, 1),
    ebmlUint(EBML_ID.TrackUID, 202),
    ebmlUint(EBML_ID.TrackType, WEBM_TRACK_TYPE_AUDIO),
    ebmlString(EBML_ID.CodecID, options?.codecId ?? 'A_OPUS'),
    ebmlElement(EBML_ID.CodecPrivate, opusHead),
    ebmlUint(EBML_ID.CodecDelay, options?.codecDelayNs ?? 6_500_000),
    ebmlUint(EBML_ID.SeekPreRoll, options?.seekPreRollNs ?? 80_000_000),
    ebmlElement(
      EBML_ID.Audio,
      ebmlFloat64(EBML_ID.SamplingFrequency, options?.sampleRate ?? 48_000),
      ebmlUint(EBML_ID.Channels, options?.channels ?? 2)
    ),
  ];
  const tracks = ebmlElement(EBML_ID.Tracks, ebmlElement(EBML_ID.TrackEntry, ...trackChildren));
  const segBody = concatBytes([info, tracks]);
  return concatBytes([
    buildEbmlHeader(),
    encodeElementId(EBML_ID.Segment),
    encodeVintValue(-1, 8),
    segBody,
  ]);
}

function buildSimpleBlock(
  trackNumber: number,
  relTime: number,
  isKeyframe: boolean,
  payload: Uint8Array
): Uint8Array {
  const trackVint = encodeVintValue(trackNumber);
  const body = new Uint8Array(trackVint.byteLength + 3 + payload.byteLength);
  body.set(trackVint, 0);
  new DataView(body.buffer).setInt16(trackVint.byteLength, relTime, false);
  body[trackVint.byteLength + 2] = isKeyframe ? 0x80 : 0x00;
  body.set(payload, trackVint.byteLength + 3);
  return ebmlElement(EBML_ID.SimpleBlock, body);
}

function buildBlockGroup(options: {
  trackNumber: number;
  relTime: number;
  payload: Uint8Array;
  duration?: number;
  isKeyframe?: boolean;
  discardPaddingNs?: number;
}): Uint8Array {
  const trackVint = encodeVintValue(options.trackNumber);
  const blockBody = new Uint8Array(trackVint.byteLength + 3 + options.payload.byteLength);
  blockBody.set(trackVint, 0);
  new DataView(blockBody.buffer).setInt16(trackVint.byteLength, options.relTime, false);
  blockBody[trackVint.byteLength + 2] = 0x00;
  blockBody.set(options.payload, trackVint.byteLength + 3);

  const children: Uint8Array[] = [ebmlElement(EBML_ID.Block, blockBody)];
  if (options.duration !== undefined) {
    children.push(ebmlUint(EBML_ID.BlockDuration, options.duration));
  }
  if (options.isKeyframe === false) {
    children.push(ebmlInt(EBML_ID.ReferenceBlock, -1));
  }
  if (options.discardPaddingNs !== undefined) {
    children.push(ebmlInt(EBML_ID.DiscardPadding, options.discardPaddingNs));
  }
  return ebmlElement(EBML_ID.BlockGroup, ...children);
}

function buildCluster(clusterTime: number, ...blocks: Uint8Array[]): Uint8Array {
  return ebmlElement(EBML_ID.Cluster, ebmlUint(EBML_ID.Timestamp, clusterTime), ...blocks);
}

function buildCues(entries: Array<{ time: number; track: number; relPos: number }>): Uint8Array {
  return ebmlElement(
    EBML_ID.Cues,
    ...entries.map((e) =>
      ebmlElement(
        EBML_ID.CuePoint,
        ebmlUint(EBML_ID.CueTime, e.time),
        ebmlElement(
          EBML_ID.CueTrackPositions,
          ebmlUint(EBML_ID.CueTrack, e.track),
          ebmlUint(EBML_ID.CueClusterPosition, e.relPos)
        )
      )
    )
  );
}

function buildMinimalFmp4VideoInit(width = 1280, height = 720): Uint8Array {
  const mkBox = (type: string, ...parts: Uint8Array[]) => {
    const len = 8 + parts.reduce((s, p) => s + p.byteLength, 0);
    const out = new Uint8Array(len);
    new DataView(out.buffer).setUint32(0, len, false);
    out.set(new TextEncoder().encode(type), 4);
    let off = 8;
    for (const p of parts) {
      out.set(p, off);
      off += p.byteLength;
    }
    return out;
  };
  const u32 = (v: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, false);
    return b;
  };
  const tkhd = new Uint8Array(84);
  new DataView(tkhd.buffer).setUint32(12, 1, false);
  new DataView(tkhd.buffer).setUint32(76, width << 16, false);
  new DataView(tkhd.buffer).setUint32(80, height << 16, false);
  const mdhd = new Uint8Array(24);
  new DataView(mdhd.buffer).setUint32(12, 90_000, false);
  const hdlr = new Uint8Array(24);
  hdlr.set(new TextEncoder().encode('vide'), 8);
  const avc1 = new Uint8Array(78);
  new DataView(avc1.buffer).setUint16(24, width, false);
  new DataView(avc1.buffer).setUint16(26, height, false);
  const stsd = mkBox('stsd', new Uint8Array(4), u32(1), mkBox('avc1', avc1));
  const ftyp = mkBox('ftyp', new TextEncoder().encode('iso5'), u32(0), new TextEncoder().encode('iso5avc1'));
  const moov = mkBox(
    'moov',
    mkBox('trak', mkBox('tkhd', tkhd), mkBox('mdia', mkBox('mdhd', mdhd), mkBox('hdlr', hdlr), mkBox('minf', mkBox('stbl', stsd)))),
    mkBox('mvex', mkBox('trex', new Uint8Array(4), u32(1), u32(1), u32(3000), u32(0), u32(0)))
  );
  return concatBytes([ftyp, moov]);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('EBML primitives & WebM demuxer/Cues parser', () => {
  it('encodes and decodes EBML element IDs, VINT sizes, signed ints, and exact-length Void elements', () => {
    for (const id of [EBML_ID.SimpleBlock, EBML_ID.DocType, EBML_ID.TimestampScale, EBML_ID.EBML, EBML_ID.Segment]) {
      const enc = encodeElementId(id);
      const dec = readElementId(enc, 0);
      expect(dec?.value).toBe(id);
      expect(dec?.length).toBe(enc.byteLength);
    }

    for (const size of [0, 1, 126, 127, 16382, 16383, 1_048_576, 5_000_000_000]) {
      const enc = encodeVintValue(size);
      const dec = readVintValue(enc, 0);
      expect(dec?.isUnknown).toBe(false);
      expect(dec?.value).toBe(size);
    }

    const unknown8 = encodeVintValue(-1, 8);
    expect(Array.from(unknown8)).toEqual([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    expect(readVintValue(unknown8, 0)).toEqual({ value: -1, length: 8, isUnknown: true });

    for (const n of [-1, -128, -129, -32768, -1_500_000, 0, 42, 80_000_000]) {
      const enc = encodeIntBytes(n);
      expect(readEbmlInt(enc, 0, enc.byteLength)).toBe(n);
    }

    for (const voidLen of [2, 10, 96, 300]) {
      const v = ebmlVoid(voidLen);
      expect(v.byteLength).toBe(voidLen);
      const els = iterateEbmlElements(v, 0, v.byteLength);
      expect(els).toHaveLength(1);
      expect(els[0].id).toBe(EBML_ID.Void);
      expect(els[0].end).toBe(voidLen);
    }
  });

  it('parses WebM init, SimpleBlock, BlockGroup (with DiscardPadding), and discontinuities', () => {
    const codecPrivate = new Uint8Array([0x81, 0x04, 0x0c, 0x00]);
    const vInit = buildWebmVideoInit({
      width: 1920,
      height: 1080,
      codecId: 'V_AV1',
      codecPrivate,
      unknownSegmentSize: true,
    });
    const initInfo = parseWebmInit(vInit);
    expect(initInfo.timestampScale).toBe(1_000_000);
    expect(initInfo.tracks).toHaveLength(1);
    expect(initInfo.tracks[0].codecId).toBe('V_AV1');
    expect(initInfo.tracks[0].width).toBe(1920);
    expect(initInfo.tracks[0].height).toBe(1080);

    const demuxer = new WebmDemuxer();
    demuxer.parseInitSegment(vInit);

    const c1 = buildCluster(
      0,
      buildSimpleBlock(1, 0, true, new Uint8Array([1, 2, 3])),
      buildBlockGroup({
        trackNumber: 1,
        relTime: 40,
        payload: new Uint8Array([4, 5, 6]),
        duration: 40,
        isKeyframe: false,
        discardPaddingNs: 12_000_000,
      })
    );
    demuxer.pushSegment(c1);

    // Multi-period reset back to 0 with discontinuity
    demuxer.markDiscontinuity();
    const c2 = buildCluster(0, buildSimpleBlock(1, 0, true, new Uint8Array([7, 8, 9])));
    demuxer.pushSegment(c2);

    const result = demuxer.finish();
    expect(result.video?.blocks).toHaveLength(3);
    expect(result.video?.blocks[0]).toMatchObject({ timeMs: 0, isKeyframe: true });
    expect(result.video?.blocks[1]).toMatchObject({
      timeMs: 40,
      isKeyframe: false,
      durationMs: 40,
      discardPaddingNs: 12_000_000,
      needsBlockGroup: true,
    });
    expect(result.video?.blocks[2]).toMatchObject({ timeMs: 80, isKeyframe: true });
  });

  it('parses WebM Cues for both finite and unknown-size SegmentBase layouts', () => {
    const cues = buildCues([
      { time: 0, track: 1, relPos: 500 },
      { time: 2000, track: 1, relPos: 1500 },
      { time: 2000, track: 2, relPos: 1500 }, // duplicate cluster offset should be deduplicated
    ]);

    const finiteRefs = parseWebmCues(cues, {
      segmentDataOffset: 100,
      segmentEndOffset: 3100,
      indexRangeOffset: 300,
      timestampScale: 1_000_000,
      totalDurationSec: 4,
    });
    expect(finiteRefs).toEqual([
      { byteRange: { offset: 600, length: 1000 }, duration: 2 },
      { byteRange: { offset: 1600, length: 1500 }, duration: 2 },
    ]);

    const openEndedRefs = parseWebmCues(cues, {
      segmentDataOffset: 100,
      segmentEndOffset: undefined,
      indexRangeOffset: 300,
      timestampScale: 1_000_000,
    });
    expect(openEndedRefs[1].byteRange).toEqual({ offset: 1600, length: Number.POSITIVE_INFINITY });
  });
});

describe('StreamingWebmMuxer & DASH WebM end-to-end pipeline', () => {
  it('muxes interleaved VP9 video + Opus audio into a valid seekable WebM with SeekHead, Duration, and Cues', async () => {
    const vInit = buildWebmVideoInit({ width: 1280, height: 720, codecId: 'V_VP9', unknownSegmentSize: true });
    const aInit = buildWebmAudioInit({ sampleRate: 48_000, channels: 2, codecId: 'A_OPUS' });

    const vSeg1 = buildCluster(
      0,
      buildSimpleBlock(1, 0, true, new Uint8Array([0x82, 0x49, 0x83, 0x42, 0x01])),
      buildSimpleBlock(1, 500, false, new Uint8Array([0x86, 0x10, 0x20]))
    );
    const vSeg2 = buildCluster(
      1000,
      buildSimpleBlock(1, 0, true, new Uint8Array([0x82, 0x49, 0x83, 0x42, 0x02])),
      buildSimpleBlock(1, 500, false, new Uint8Array([0x86, 0x30, 0x40]))
    );

    const aSeg1 = buildCluster(
      0,
      buildSimpleBlock(1, 0, true, new Uint8Array([0xf8, 0x01, 0x02])),
      buildSimpleBlock(1, 500, true, new Uint8Array([0xf8, 0x03, 0x04]))
    );
    const aSeg2 = buildCluster(
      1000,
      buildSimpleBlock(1, 0, true, new Uint8Array([0xf8, 0x05, 0x06])),
      buildBlockGroup({
        trackNumber: 1,
        relTime: 500,
        payload: new Uint8Array([0xf8, 0x07, 0x08]),
        duration: 500,
        isKeyframe: true,
        discardPaddingNs: 5_000_000,
      })
    );

    const mpdXml = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT2S">
  <BaseURL>https://webm-cdn.example.net/vod/</BaseURL>
  <Period>
    <AdaptationSet contentType="video" mimeType="video/webm">
      <SegmentTemplate timescale="1" duration="1" startNumber="1"
        initialization="$RepresentationID$/init.webm" media="$RepresentationID$/seg_$Number$.webm"/>
      <Representation id="vp9_720" bandwidth="1800000" width="1280" height="720" codecs="vp09.00.31.08"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/webm" lang="en">
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>
      <SegmentTemplate timescale="1" duration="1" startNumber="1"
        initialization="opus/init.webm" media="opus/seg_$Number$.webm"/>
      <Representation id="opus_128" bandwidth="128000" codecs="opus"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const files = new Map<string, Uint8Array>([
      ['https://webm-cdn.example.net/vod/vp9_720/init.webm', vInit],
      ['https://webm-cdn.example.net/vod/vp9_720/seg_1.webm', vSeg1],
      ['https://webm-cdn.example.net/vod/vp9_720/seg_2.webm', vSeg2],
      ['https://webm-cdn.example.net/vod/opus/init.webm', aInit],
      ['https://webm-cdn.example.net/vod/opus/seg_1.webm', aSeg1],
      ['https://webm-cdn.example.net/vod/opus/seg_2.webm', aSeg2],
    ]);

    const fetcher = async (url: string): Promise<Response> => {
      if (url === 'https://origin.example.com/webm.mpd') {
        return new Response(mpdXml, { status: 200, headers: { 'Content-Type': 'application/dash+xml' } });
      }
      const data = files.get(url);
      return data ? new Response(data as BodyInit, { status: 200 }) : new Response('404', { status: 404 });
    };

    const probed = await probeDashManifest('https://origin.example.com/webm.mpd', { fetcher });
    expect(probed.unsupportedReason).toBeUndefined();
    expect(probed.outputContainer).toBe('webm');
    expect(probed.variants).toHaveLength(1);
    expect(probed.variants[0].container).toBe('webm');

    let resolvedContainer: string | undefined;
    const sink = new MemorySeekableSink();
    const result = await downloadAndMuxDashToSink({
      manifestUrl: 'https://origin.example.com/webm.mpd',
      fetcher,
      createSink: async (container) => {
        resolvedContainer = container;
        return sink;
      },
    });

    expect(resolvedContainer).toBe('webm');
    expect(result.outputContainer).toBe('webm');
    expect(result.hasSeparateAudio).toBe(true);
    expect(result.segmentCount).toBe(4);
    expect(result.width).toBe(1280);
    expect(result.height).toBe(720);

    const outBytes = sink.toUint8Array();
    expect(outBytes.byteLength).toBe(result.totalBytes);

    // Verify top-level EBML + exact finite Segment structure
    const topEls = iterateEbmlElements(outBytes, 0, outBytes.byteLength, TOP_LEVEL_SEGMENT_CHILDREN);
    expect(topEls.map((e) => e.id)).toEqual([EBML_ID.EBML, EBML_ID.Segment]);

    const ebmlChildren = iterateEbmlElements(outBytes, topEls[0].dataStart, topEls[0].end);
    const docTypeEl = ebmlChildren.find((e) => e.id === EBML_ID.DocType)!;
    expect(readEbmlString(outBytes, docTypeEl.dataStart, docTypeEl.end)).toBe('webm');

    const segmentEl = topEls[1];
    expect(segmentEl.isUnknownSize).toBe(false);
    expect(segmentEl.dataStart + segmentEl.size).toBe(outBytes.byteLength);

    // Verify SeekHead points to exact Info, Tracks, and Cues offsets
    const segChildren = iterateEbmlElements(outBytes, segmentEl.dataStart, segmentEl.end, TOP_LEVEL_SEGMENT_CHILDREN);
    const seekHeadEl = segChildren.find((e) => e.id === EBML_ID.SeekHead)!;
    const infoEl = segChildren.find((e) => e.id === EBML_ID.Info)!;
    const tracksEl = segChildren.find((e) => e.id === EBML_ID.Tracks)!;
    const cuesEl = segChildren.find((e) => e.id === EBML_ID.Cues)!;
    expect(seekHeadEl).toBeDefined();
    expect(infoEl).toBeDefined();
    expect(tracksEl).toBeDefined();
    expect(cuesEl).toBeDefined();

    const seekPositions = new Map<number, number>();
    for (const sk of iterateEbmlElements(outBytes, seekHeadEl.dataStart, seekHeadEl.end)) {
      if (sk.id !== EBML_ID.Seek) continue;
      let targetId = 0;
      let relPos = -1;
      for (const field of iterateEbmlElements(outBytes, sk.dataStart, sk.end)) {
        if (field.id === EBML_ID.SeekID) targetId = readElementId(outBytes, field.dataStart, field.end)?.value ?? 0;
        if (field.id === EBML_ID.SeekPosition) relPos = readEbmlUint(outBytes, field.dataStart, field.end);
      }
      seekPositions.set(targetId, relPos);
    }
    expect(seekPositions.get(EBML_ID.Info)).toBe(infoEl.start - segmentEl.dataStart);
    expect(seekPositions.get(EBML_ID.Tracks)).toBe(tracksEl.start - segmentEl.dataStart);
    expect(seekPositions.get(EBML_ID.Cues)).toBe(cuesEl.start - segmentEl.dataStart);

    // Verify patched Duration in Info
    const infoChildren = iterateEbmlElements(outBytes, infoEl.dataStart, infoEl.end);
    const durEl = infoChildren.find((e) => e.id === EBML_ID.Duration)!;
    expect(readEbmlFloat(outBytes, durEl.dataStart, durEl.end)).toBeCloseTo(2000, 1);

    // Re-demux entire output file to verify tracks, CodecPrivate, blocks, and DiscardPadding survived intact
    const verifyDemuxer = new WebmDemuxer();
    verifyDemuxer.pushSegment(outBytes);
    const demuxed = verifyDemuxer.finish();
    expect(demuxed.video?.info.codecId).toBe('V_VP9');
    expect(demuxed.video?.info.trackNumber).toBe(1);
    expect(demuxed.video?.blocks.map((b) => b.timeMs)).toEqual([0, 500, 1000, 1500]);
    expect(demuxed.audio?.info.codecId).toBe('A_OPUS');
    expect(demuxed.audio?.info.trackNumber).toBe(2);
    expect(demuxed.audio?.blocks.map((b) => b.timeMs)).toEqual([0, 500, 1000, 1500]);
    expect(demuxed.audio?.blocks[3].discardPaddingNs).toBe(5_000_000);
  });

  it('downloads DASH WebM SegmentBase + Cues single-file representation via HTTP Range requests', async () => {
    const c1 = buildCluster(0, buildSimpleBlock(1, 0, true, new Uint8Array([0x90, 0x01, 0x02])));
    const c2 = buildCluster(2000, buildSimpleBlock(1, 0, true, new Uint8Array([0x90, 0x03, 0x04])));

    // First build init with placeholder extraPayloadSize to measure its layout
    const probeInit = buildWebmVideoInit({ width: 854, height: 480, codecId: 'V_VP8', durationTicks: 4000 });
    const parsedProbeInit = parseWebmInit(probeInit);
    const initPayloadLen = probeInit.byteLength - parsedProbeInit.segmentDataOffset;

    // Cues sits right after init; compute exact Cues size iteratively
    let cuesBytes = buildCues([
      { time: 0, track: 1, relPos: initPayloadLen + 40 },
      { time: 2000, track: 1, relPos: initPayloadLen + 40 + c1.byteLength },
    ]);
    cuesBytes = buildCues([
      { time: 0, track: 1, relPos: initPayloadLen + cuesBytes.byteLength },
      { time: 2000, track: 1, relPos: initPayloadLen + cuesBytes.byteLength + c1.byteLength },
    ]);

    const finalInit = buildWebmVideoInit({
      width: 854,
      height: 480,
      codecId: 'V_VP8',
      durationTicks: 4000,
      extraPayloadSize: cuesBytes.byteLength + c1.byteLength + c2.byteLength,
    });
    const fullWebm = concatBytes([finalInit, cuesBytes, c1, c2]);

    const initEnd = finalInit.byteLength - 1;
    const cuesStart = finalInit.byteLength;
    const cuesEnd = cuesStart + cuesBytes.byteLength - 1;

    const mpdXml = `<MPD type="static" mediaPresentationDuration="PT4S">
      <Period>
        <AdaptationSet mimeType="video/webm">
          <Representation id="vp8_480" bandwidth="900000" width="854" height="480" codecs="vp8">
            <BaseURL>ondemand.webm</BaseURL>
            <SegmentBase indexRange="${cuesStart}-${cuesEnd}">
              <Initialization range="0-${initEnd}"/>
            </SegmentBase>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;

    const requestedRanges: string[] = [];
    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === 'https://cdn.example.com/ondemand.mpd') {
        return new Response(mpdXml, { status: 200 });
      }
      if (url === 'https://cdn.example.com/ondemand.webm') {
        const range = new Headers(init?.headers).get('Range');
        if (range) {
          requestedRanges.push(range);
          const m = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (m) {
            const start = Number(m[1]);
            const end = m[2] ? Number(m[2]) : fullWebm.byteLength - 1;
            return new Response(fullWebm.slice(start, end + 1) as BodyInit, { status: 206 });
          }
        }
        return new Response(fullWebm as BodyInit, { status: 200 });
      }
      return new Response('404', { status: 404 });
    };

    const sink = new MemorySeekableSink();
    const result = await downloadAndMuxDashToSink({
      manifestUrl: 'https://cdn.example.com/ondemand.mpd',
      fetcher,
      sink,
    });

    expect(result.outputContainer).toBe('webm');
    expect(result.segmentCount).toBe(2);
    expect(result.width).toBe(854);
    expect(result.height).toBe(480);
    expect(requestedRanges.length).toBeGreaterThanOrEqual(4); // init + cues + init prefetch + 2 clusters

    const verify = new WebmDemuxer();
    verify.pushSegment(sink.toUint8Array());
    const demuxed = verify.finish();
    expect(demuxed.video?.info.codecId).toBe('V_VP8');
    expect(demuxed.video?.blocks.map((b) => b.timeMs)).toEqual([0, 2000]);
  });

  it('pairs matching container audio when MPD contains both MP4 and WebM AdaptationSets', async () => {
    const vWebmInit = buildWebmVideoInit({ width: 1920, height: 1080, codecId: 'V_VP9', unknownSegmentSize: true });
    const aWebmInit = buildWebmAudioInit({ codecId: 'A_OPUS' });
    const vWebmSeg = buildCluster(0, buildSimpleBlock(1, 0, true, new Uint8Array([0xaa, 0xbb])));
    const aWebmSeg = buildCluster(0, buildSimpleBlock(1, 0, true, new Uint8Array([0xcc, 0xdd])));
    const vMp4Init = buildMinimalFmp4VideoInit(1280, 720);

    const mpdXml = `<MPD type="static" mediaPresentationDuration="PT1S">
      <Period>
        <AdaptationSet contentType="video" mimeType="video/mp4">
          <SegmentTemplate timescale="1" duration="1" startNumber="1" initialization="mp4v/init.mp4" media="mp4v/seg_$Number$.m4s"/>
          <Representation id="mp4_720" bandwidth="2000000" width="1280" height="720" codecs="avc1.64001f"/>
        </AdaptationSet>
        <AdaptationSet contentType="video" mimeType="video/webm">
          <SegmentTemplate timescale="1" duration="1" startNumber="1" initialization="webmv/init.webm" media="webmv/seg_$Number$.webm"/>
          <Representation id="webm_1080" bandwidth="3000000" width="1920" height="1080" codecs="vp09.00.41.08"/>
        </AdaptationSet>
        <AdaptationSet contentType="audio" mimeType="audio/mp4">
          <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>
          <SegmentTemplate timescale="1" duration="1" startNumber="1" initialization="mp4a/init.mp4" media="mp4a/seg_$Number$.m4s"/>
          <Representation id="aac_256" bandwidth="256000" codecs="mp4a.40.2"/>
        </AdaptationSet>
        <AdaptationSet contentType="audio" mimeType="audio/webm">
          <SegmentTemplate timescale="1" duration="1" startNumber="1" initialization="webma/init.webm" media="webma/seg_$Number$.webm"/>
          <Representation id="opus_128" bandwidth="128000" codecs="opus"/>
        </AdaptationSet>
      </Period>
    </MPD>`;

    const files = new Map<string, Uint8Array>([
      ['https://dual.example.com/mp4v/init.mp4', vMp4Init],
      ['https://dual.example.com/webmv/init.webm', vWebmInit],
      ['https://dual.example.com/webmv/seg_1.webm', vWebmSeg],
      ['https://dual.example.com/webma/init.webm', aWebmInit],
      ['https://dual.example.com/webma/seg_1.webm', aWebmSeg],
    ]);

    const fetchedUrls: string[] = [];
    const fetcher = async (url: string): Promise<Response> => {
      fetchedUrls.push(url);
      if (url === 'https://dual.example.com/manifest.mpd') return new Response(mpdXml, { status: 200 });
      const data = files.get(url);
      return data ? new Response(data as BodyInit, { status: 200 }) : new Response('404', { status: 404 });
    };

    const probed = await probeDashManifest('https://dual.example.com/manifest.mpd', { fetcher });
    // 1080p WebM has higher resolution than 720p MP4 so it sorts first
    expect(probed.variants.map((v) => ({ id: v.uri, container: v.container }))).toEqual([
      { id: 'webm_1080', container: 'webm' },
      { id: 'mp4_720', container: 'mp4' },
    ]);

    const sink = new MemorySeekableSink();
    const result = await downloadAndMuxDashToSink({
      manifestUrl: 'https://dual.example.com/manifest.mpd',
      videoRepresentationId: 'webm_1080',
      fetcher,
      sink,
    });

    expect(result.outputContainer).toBe('webm');
    expect(result.hasSeparateAudio).toBe(true);
    // Must pick WebM Opus audio, NOT MP4 AAC audio even though MP4 audio had Role=main & higher bandwidth
    expect(fetchedUrls.some((u) => u.includes('/webma/'))).toBe(true);
    expect(fetchedUrls.some((u) => u.includes('/mp4a/'))).toBe(false);
  });

  it('supports audio-only WebM DASH streams and direct StreamingWebmMuxer usage', async () => {
    const aInit = buildWebmAudioInit({ codecId: 'A_VORBIS', sampleRate: 44_100, channels: 2 });
    const aSeg = buildCluster(
      0,
      buildSimpleBlock(1, 0, true, new Uint8Array([1, 2, 3, 4])),
      buildSimpleBlock(1, 250, true, new Uint8Array([5, 6, 7, 8]))
    );

    const sink = new MemorySeekableSink();
    const demuxer = new WebmDemuxer();
    demuxer.parseInitSegment(aInit);
    demuxer.pushSegment(aSeg);
    const demuxed = demuxer.finish();

    const muxer = new StreamingWebmMuxer(sink, { expectVideo: false, expectAudio: true });
    await muxer.appendAudioTrack(demuxed.audio!);
    const finalized = await muxer.finalize();

    expect(finalized.totalBytes).toBeGreaterThan(0);
    const out = sink.toUint8Array();
    const verify = new WebmDemuxer();
    verify.pushSegment(out);
    const check = verify.finish();
    expect(check.video).toBeUndefined();
    expect(check.audio?.info.trackNumber).toBe(1);
    expect(check.audio?.info.codecId).toBe('A_VORBIS');
    expect(check.audio?.blocks).toHaveLength(2);
  });
});
