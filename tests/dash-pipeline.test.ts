import { describe, expect, it } from 'vitest';
import {
  expandRepresentationSegments,
  fillSegmentTemplate,
  parseByteRange,
  parseIsoDuration,
  parseMpd,
  parseSidx,
} from '@/shared/dash/mpd-parser';
import { downloadAndMuxDashToSink, probeDashManifest } from '@/shared/dash/dash-downloader';
import { MemorySeekableSink } from '@/shared/hls/mp4-muxer';
import { detectStreamNetworkRequest, isDashNetworkRequest } from '@/background/hls-sniffer';
import { buildBatchRenamePlan } from '@/shared/rename-engine';
import { DEFAULT_USER_SETTINGS } from '@/shared/storage';
import { mergeExtractedMedia } from '@/background/tab-scanner';
import { extractMediaFromDocument } from '@/content/media-extractor';
import type { MediaItem } from '@/shared/types';

// ---------------------------------------------------------------------------
// Minimal ISO-BMFF / fMP4 fixture builders
// ---------------------------------------------------------------------------

function makeBox(type: string, ...parts: Uint8Array[]): Uint8Array {
  const len = 8 + parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(len);
  new DataView(out.buffer).setUint32(0, len, false);
  out.set(new TextEncoder().encode(type), 4);
  let offset = 8;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}

function u16(v: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v & 0xffff, false);
  return b;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function buildFmp4VideoInit(width = 1280, height = 720, timescale = 90_000): Uint8Array {
  const ftyp = makeBox('ftyp', new TextEncoder().encode('iso5'), u32(0), new TextEncoder().encode('iso5avc1'));

  const tkhdBody = new Uint8Array(84);
  new DataView(tkhdBody.buffer).setUint32(12, 1, false);
  new DataView(tkhdBody.buffer).setUint32(76, width << 16, false);
  new DataView(tkhdBody.buffer).setUint32(80, height << 16, false);

  const mdhdBody = new Uint8Array(24);
  new DataView(mdhdBody.buffer).setUint32(12, timescale, false);

  const hdlrBody = new Uint8Array(24);
  hdlrBody.set(new TextEncoder().encode('vide'), 8);

  const avc1Body = new Uint8Array(78);
  new DataView(avc1Body.buffer).setUint16(24, width, false);
  new DataView(avc1Body.buffer).setUint16(26, height, false);
  const rawAvc1 = makeBox('avc1', avc1Body);
  const stsd = makeBox('stsd', new Uint8Array(4), u32(1), rawAvc1);
  const moov = makeBox(
    'moov',
    makeBox('trak', makeBox('tkhd', tkhdBody), makeBox('mdia', makeBox('mdhd', mdhdBody), makeBox('hdlr', hdlrBody), makeBox('minf', makeBox('stbl', stsd)))),
    makeBox('mvex', makeBox('trex', new Uint8Array(4), u32(1), u32(1), u32(3000), u32(0), u32(0)))
  );
  return concatBytes(ftyp, moov);
}

function buildFmp4AudioInit(sampleRate = 48000, channels = 2): Uint8Array {
  const ftyp = makeBox('ftyp', new TextEncoder().encode('iso5'), u32(0), new TextEncoder().encode('iso5mp41'));

  const tkhdBody = new Uint8Array(84);
  new DataView(tkhdBody.buffer).setUint32(12, 1, false);

  const mdhdBody = new Uint8Array(24);
  new DataView(mdhdBody.buffer).setUint32(12, sampleRate, false);

  const hdlrBody = new Uint8Array(24);
  hdlrBody.set(new TextEncoder().encode('soun'), 8);

  const mp4aBody = new Uint8Array(28);
  new DataView(mp4aBody.buffer).setUint16(16, channels, false);
  new DataView(mp4aBody.buffer).setUint32(24, sampleRate << 16, false);
  const rawMp4a = makeBox('mp4a', mp4aBody);
  const stsd = makeBox('stsd', new Uint8Array(4), u32(1), rawMp4a);
  const moov = makeBox(
    'moov',
    makeBox('trak', makeBox('tkhd', tkhdBody), makeBox('mdia', makeBox('mdhd', mdhdBody), makeBox('hdlr', hdlrBody), makeBox('minf', makeBox('stbl', stsd)))),
    makeBox('mvex', makeBox('trex', new Uint8Array(4), u32(1), u32(1), u32(1024), u32(0), u32(0)))
  );
  return concatBytes(ftyp, moov);
}

function buildFmp4MediaSegment(baseDecodeTime: number, samplePayload: Uint8Array, duration = 3000): Uint8Array {
  const tfhd = makeBox('tfhd', new Uint8Array([0, 0x02, 0x00, 0x00]), u32(1));
  const tfdt = makeBox('tfdt', new Uint8Array([0, 0, 0, 0]), u32(baseDecodeTime));
  const trunPlaceholder = makeBox(
    'trun',
    new Uint8Array([0, 0x00, 0x03, 0x01]), // data_offset | sample_duration | sample_size
    u32(1),
    u32(0),
    u32(duration),
    u32(samplePayload.byteLength)
  );
  const moofSize = makeBox('moof', makeBox('traf', tfhd, tfdt, trunPlaceholder)).byteLength;
  const trun = makeBox(
    'trun',
    new Uint8Array([0, 0x00, 0x03, 0x01]),
    u32(1),
    u32(moofSize + 8),
    u32(duration),
    u32(samplePayload.byteLength)
  );
  const moof = makeBox('moof', makeBox('traf', tfhd, tfdt, trun));
  const mdat = makeBox('mdat', samplePayload);
  return concatBytes(moof, mdat);
}

function buildSidxBox(
  timescale: number,
  references: Array<{ size: number; duration: number }>,
  firstOffset = 0,
  version: 0 | 1 = 0
): Uint8Array {
  const header =
    version === 0
      ? concatBytes(
          new Uint8Array([0, 0, 0, 0]), // version=0, flags=0
          u32(1), // reference_ID
          u32(timescale),
          u32(0), // earliest_presentation_time
          u32(firstOffset),
          u16(0),
          u16(references.length)
        )
      : concatBytes(
          new Uint8Array([1, 0, 0, 0]), // version=1, flags=0
          u32(1),
          u32(timescale),
          u32(0),
          u32(0),
          u32(0),
          u32(firstOffset),
          u16(0),
          u16(references.length)
        );
  const entries = references.map((r) => concatBytes(u32(r.size & 0x7fffffff), u32(r.duration), u32(0)));
  return makeBox('sidx', header, ...entries);
}

function readTopLevelBoxTypes(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const types: string[] = [];
  let offset = 0;
  while (offset + 8 <= bytes.byteLength) {
    let size = view.getUint32(offset, false);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (size === 1 && offset + 16 <= bytes.byteLength) {
      size = Number(view.getBigUint64(offset + 8, false));
    } else if (size === 0) {
      size = bytes.byteLength - offset;
    }
    types.push(type);
    if (size < 8) break;
    offset += size;
  }
  return types;
}

function asciiContains(bytes: Uint8Array, needle: string): boolean {
  const text = new TextDecoder('latin1').decode(bytes);
  return text.includes(needle);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DASH MPD parser & sidx reader', () => {
  it('parses ISO 8601 durations, byte ranges, and SegmentTemplate tokens', () => {
    expect(parseIsoDuration('PT1H2M3.5S')).toBeCloseTo(3723.5);
    expect(parseIsoDuration('PT12S')).toBe(12);
    expect(parseIsoDuration('P1DT30S')).toBe(86430);
    expect(parseIsoDuration('invalid')).toBeUndefined();

    expect(parseByteRange('0-799')).toEqual({ offset: 0, length: 800 });
    expect(parseByteRange('800-1023')).toEqual({ offset: 800, length: 224 });
    expect(parseByteRange('bad')).toBeUndefined();

    expect(
      fillSegmentTemplate('seg_$RepresentationID$_$Number%05d$_$Time$_$$.m4s', {
        representationId: 'v1080',
        number: 7,
        time: 42000,
      })
    ).toBe('seg_v1080_00007_42000_$.m4s');
  });

  it('parses SegmentTemplate (duration + Number) and sorts representations highest quality first', () => {
    const mpdXml = `<?xml version="1.0" encoding="UTF-8"?>
<MPD type="static" mediaPresentationDuration="PT10S">
  <BaseURL>https://cdn.example.com/vod/</BaseURL>
  <Period id="p0">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="4000" startNumber="1"
        initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg_$Number%03d$.m4s"/>
      <Representation id="720p" bandwidth="2500000" width="1280" height="720" codecs="avc1.4d401f"/>
      <Representation id="1080p" bandwidth="5000000" width="1920" height="1080" codecs="avc1.640028"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>
      <SegmentTemplate timescale="1000" duration="4000" startNumber="1"
        initialization="audio/init.mp4" media="audio/seg_$Number$.m4s"/>
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const parsed = parseMpd(mpdXml, 'https://origin.example.com/manifest.mpd');
    expect(parsed.isLive).toBe(false);
    expect(parsed.durationSec).toBe(10);
    expect(parsed.hasDrm).toBe(false);
    expect(parsed.videoRepresentations.map((r) => r.id)).toEqual(['1080p', '720p']);
    expect(parsed.audioRepresentations.map((r) => r.id)).toEqual(['a128']);

    const expanded = expandRepresentationSegments(parsed.videoRepresentations[0], parsed.periods[0].duration);
    expect(expanded.init?.uri).toBe('https://cdn.example.com/vod/1080p/init.mp4');
    expect(expanded.segments).toHaveLength(3); // 4s + 4s + 2s = 10s
    expect(expanded.segments[0]).toEqual({
      uri: 'https://cdn.example.com/vod/1080p/seg_001.m4s',
      duration: 4,
    });
    expect(expanded.segments[2]).toEqual({
      uri: 'https://cdn.example.com/vod/1080p/seg_003.m4s',
      duration: 2,
    });
  });

  it('expands SegmentTimeline including r repeat and r=-1 until period end', () => {
    const mpdXml = `<MPD type="static" mediaPresentationDuration="PT12S">
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <SegmentTemplate timescale="1000" initialization="init.mp4" media="chunk_$Time$.m4s">
            <SegmentTimeline>
              <S t="0" d="3000" r="1"/>
              <S d="3000" r="-1"/>
            </SegmentTimeline>
          </SegmentTemplate>
          <Representation id="v1" bandwidth="1000000" width="640" height="360"/>
        </AdaptationSet>
      </Period>
    </MPD>`;

    const parsed = parseMpd(mpdXml, 'https://example.com/a/manifest.mpd');
    const expanded = expandRepresentationSegments(parsed.videoRepresentations[0], parsed.periods[0].duration);
    expect(expanded.segments.map((s) => s.uri)).toEqual([
      'https://example.com/a/chunk_0.m4s',
      'https://example.com/a/chunk_3000.m4s',
      'https://example.com/a/chunk_6000.m4s',
      'https://example.com/a/chunk_9000.m4s',
    ]);
  });

  it('expands SegmentList with Initialization and SegmentURL byte ranges', () => {
    const mpdXml = `<MPD type="static" mediaPresentationDuration="PT6S">
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <Representation id="v1" bandwidth="1500000" width="1280" height="720">
            <BaseURL>video.mp4</BaseURL>
            <SegmentList timescale="1000" duration="3000">
              <Initialization range="0-499"/>
              <SegmentURL mediaRange="500-1499"/>
              <SegmentURL mediaRange="1500-2499"/>
            </SegmentList>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;

    const parsed = parseMpd(mpdXml, 'https://example.com/vod/stream.mpd');
    const expanded = expandRepresentationSegments(parsed.videoRepresentations[0], 6);
    expect(expanded.init).toEqual({
      uri: 'https://example.com/vod/video.mp4',
      byteRange: { offset: 0, length: 500 },
    });
    expect(expanded.segments).toEqual([
      { uri: 'https://example.com/vod/video.mp4', byteRange: { offset: 500, length: 1000 }, duration: 3 },
      { uri: 'https://example.com/vod/video.mp4', byteRange: { offset: 1500, length: 1000 }, duration: 3 },
    ]);
  });

  it('detects DRM (ContentProtection), dynamic live streams, WebM containers, and unsupported containers', () => {
    const drmMpd = `<MPD type="static" mediaPresentationDuration="PT10S">
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
          <Representation id="v1" bandwidth="2000000" width="1280" height="720">
            <BaseURL>v.mp4</BaseURL>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
    const parsedDrm = parseMpd(drmMpd, 'https://example.com/drm.mpd');
    expect(parsedDrm.hasDrm).toBe(true);
    expect(parsedDrm.drmReason).toContain('DRM');

    const liveMpd = `<MPD type="dynamic">
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <Representation id="v1" bandwidth="2000000"><BaseURL>live.mp4</BaseURL></Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
    expect(parseMpd(liveMpd, 'https://example.com/live.mpd').isLive).toBe(true);

    const webmMpd = `<MPD type="static" mediaPresentationDuration="PT10S">
      <Period>
        <AdaptationSet mimeType="video/webm">
          <Representation id="vp9" bandwidth="2000000" width="1920" height="1080" codecs="vp09.00.41.08"><BaseURL>v.webm</BaseURL></Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
    const parsedWebm = parseMpd(webmMpd, 'https://example.com/webm.mpd');
    expect(parsedWebm.unsupportedReason).toBeUndefined();
    expect(parsedWebm.videoRepresentations).toHaveLength(1);
    expect(parsedWebm.videoRepresentations[0].container).toBe('webm');
    expect(parsedWebm.videoRepresentations[0].label).toContain('WebM');

    const unsupportedMpd = `<MPD type="static" mediaPresentationDuration="PT10S">
      <Period>
        <AdaptationSet mimeType="video/ogg">
          <Representation id="theora" bandwidth="1500000"><BaseURL>v.ogv</BaseURL></Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
    const parsedUnsupported = parseMpd(unsupportedMpd, 'https://example.com/ogg.mpd');
    expect(parsedUnsupported.unsupportedReason).toContain('不支援');
  });

  it('parses version 0 and version 1 sidx boxes (including leading styp box)', () => {
    const styp = makeBox('styp', new TextEncoder().encode('msdh'), u32(0));
    const sidxV0 = buildSidxBox(1000, [
      { size: 1200, duration: 2000 },
      { size: 1500, duration: 2500 },
    ], 16, 0);
    const combined = concatBytes(styp, sidxV0);
    const boxFileOffset = 600;
    const refs = parseSidx(combined, boxFileOffset);
    const expectedFirst = boxFileOffset + combined.byteLength + 16;
    expect(refs).toEqual([
      { byteRange: { offset: expectedFirst, length: 1200 }, duration: 2 },
      { byteRange: { offset: expectedFirst + 1200, length: 1500 }, duration: 2.5 },
    ]);

    const sidxV1 = buildSidxBox(90_000, [{ size: 5000, duration: 90_000 }], 0, 1);
    const refsV1 = parseSidx(sidxV1, 500);
    expect(refsV1).toEqual([
      { byteRange: { offset: 500 + sidxV1.byteLength, length: 5000 }, duration: 1 },
    ]);
  });
});

describe('DASH end-to-end download & MP4 remuxing', () => {
  it('downloads SegmentTemplate video + separate audio tracks, invokes onSegmentHosts, and muxes to MP4', async () => {
    const vInit = buildFmp4VideoInit(1280, 720, 90_000);
    const vSeg1 = buildFmp4MediaSegment(0, new Uint8Array([0, 0, 0, 5, 0x65, 1, 2, 3, 4]), 90_000);
    const vSeg2 = buildFmp4MediaSegment(90_000, new Uint8Array([0, 0, 0, 5, 0x41, 5, 6, 7, 8]), 90_000);

    const aInit = buildFmp4AudioInit(48_000, 2);
    const aSeg1 = buildFmp4MediaSegment(0, new Uint8Array([0x21, 0x10, 0x04, 0x60]), 48_000);
    const aSeg2 = buildFmp4MediaSegment(48_000, new Uint8Array([0x21, 0x10, 0x04, 0x61]), 48_000);

    const mpdXml = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT2S">
  <BaseURL>https://media-cdn.example.net/stream/</BaseURL>
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1" duration="1" startNumber="1"
        initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg_$Number$.m4s"/>
      <Representation id="hd" bandwidth="3000000" width="1280" height="720" codecs="avc1.64001f"/>
      <Representation id="sd" bandwidth="800000" width="640" height="360" codecs="avc1.4d401e"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4">
      <SegmentTemplate timescale="1" duration="1" startNumber="1"
        initialization="aud/init.mp4" media="aud/seg_$Number$.m4s"/>
      <Representation id="aac" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const files = new Map<string, Uint8Array>([
      ['https://media-cdn.example.net/stream/hd/init.mp4', vInit],
      ['https://media-cdn.example.net/stream/hd/seg_1.m4s', vSeg1],
      ['https://media-cdn.example.net/stream/hd/seg_2.m4s', vSeg2],
      ['https://media-cdn.example.net/stream/aud/init.mp4', aInit],
      ['https://media-cdn.example.net/stream/aud/seg_1.m4s', aSeg1],
      ['https://media-cdn.example.net/stream/aud/seg_2.m4s', aSeg2],
    ]);

    const fetcher = async (url: string): Promise<Response> => {
      if (url === 'https://origin.example.com/movie.mpd') {
        return new Response(mpdXml, { status: 200, headers: { 'Content-Type': 'application/dash+xml' } });
      }
      const data = files.get(url);
      if (!data) return new Response('Not Found', { status: 404 });
      return new Response(data as BodyInit, { status: 200 });
    };

    const probed = await probeDashManifest('https://origin.example.com/movie.mpd', { fetcher });
    expect(probed.isMaster).toBe(true);
    expect(probed.variants.map((v) => v.uri)).toEqual(['hd', 'sd']);
    expect(probed.totalDuration).toBe(2);

    const reportedHosts = new Set<string>();
    const sink = new MemorySeekableSink();
    const result = await downloadAndMuxDashToSink({
      manifestUrl: 'https://origin.example.com/movie.mpd',
      videoRepresentationId: 'hd',
      fetcher,
      sink,
      onSegmentHosts: (hosts) => hosts.forEach((h) => reportedHosts.add(h)),
    });

    expect(reportedHosts.has('media-cdn.example.net')).toBe(true);
    expect(result.hasSeparateAudio).toBe(true);
    expect(result.segmentCount).toBe(4);
    expect(result.width).toBe(1280);
    expect(result.height).toBe(720);

    const mp4Bytes = new Uint8Array(await sink.toBlob().arrayBuffer());
    expect(mp4Bytes.byteLength).toBe(result.totalBytes);
    expect(readTopLevelBoxTypes(mp4Bytes)).toEqual(['ftyp', 'free', 'mdat', 'moov']);
    expect(asciiContains(mp4Bytes, 'avc1')).toBe(true);
    expect(asciiContains(mp4Bytes, 'mp4a')).toBe(true);
  });

  it('downloads SegmentBase + sidx single-file representation via HTTP Range requests', async () => {
    const vInit = buildFmp4VideoInit(640, 360, 90_000);
    const vSeg1 = buildFmp4MediaSegment(0, new Uint8Array([0, 0, 0, 4, 0x65, 9, 8, 7]), 45_000);
    const vSeg2 = buildFmp4MediaSegment(45_000, new Uint8Array([0, 0, 0, 4, 0x41, 6, 5, 4]), 45_000);
    const sidx = buildSidxBox(90_000, [
      { size: vSeg1.byteLength, duration: 45_000 },
      { size: vSeg2.byteLength, duration: 45_000 },
    ]);

    const fullFile = concatBytes(vInit, sidx, vSeg1, vSeg2);
    const initEnd = vInit.byteLength - 1;
    const sidxStart = vInit.byteLength;
    const sidxEnd = sidxStart + sidx.byteLength - 1;

    const mpdXml = `<MPD type="static" mediaPresentationDuration="PT1S">
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <Representation id="v360" bandwidth="600000" width="640" height="360">
            <BaseURL>single.mp4</BaseURL>
            <SegmentBase indexRange="${sidxStart}-${sidxEnd}">
              <Initialization range="0-${initEnd}"/>
            </SegmentBase>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;

    const seenRanges: string[] = [];
    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === 'https://cdn.example.com/single.mpd') {
        return new Response(mpdXml, { status: 200 });
      }
      if (url === 'https://cdn.example.com/single.mp4') {
        const headers = new Headers(init?.headers);
        const range = headers.get('Range');
        if (range) {
          seenRanges.push(range);
          const m = /^bytes=(\d+)-(\d+)$/.exec(range);
          if (m) {
            const start = Number(m[1]);
            const end = Number(m[2]);
            return new Response(fullFile.slice(start, end + 1) as BodyInit, { status: 206 });
          }
        }
        return new Response(fullFile as BodyInit, { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    };

    const sink = new MemorySeekableSink();
    const result = await downloadAndMuxDashToSink({
      manifestUrl: 'https://cdn.example.com/single.mpd',
      fetcher,
      sink,
    });

    expect(seenRanges).toHaveLength(4); // sidx + init + 2 subsegments
    expect(result.segmentCount).toBe(2);
    expect(result.width).toBe(640);
    expect(result.height).toBe(360);
    const mp4Bytes = new Uint8Array(await sink.toBlob().arrayBuffer());
    expect(readTopLevelBoxTypes(mp4Bytes)).toEqual(['ftyp', 'free', 'mdat', 'moov']);
  });

  it('handles multi-period MPD by stitching periods with discontinuity across period boundaries', async () => {
    const init = buildFmp4VideoInit(1280, 720, 90_000);
    const p1Seg = buildFmp4MediaSegment(0, new Uint8Array([0, 0, 0, 4, 0x65, 1, 2, 3]), 90_000);
    const p2Seg = buildFmp4MediaSegment(0, new Uint8Array([0, 0, 0, 4, 0x65, 4, 5, 6]), 90_000);

    const mpdXml = `<MPD type="static" mediaPresentationDuration="PT2S">
      <Period id="p1" start="PT0S" duration="PT1S">
        <AdaptationSet mimeType="video/mp4">
          <SegmentTemplate timescale="1" duration="1" startNumber="1" initialization="p1/init.mp4" media="p1/seg_$Number$.m4s"/>
          <Representation id="hd" bandwidth="2000000" width="1280" height="720"/>
        </AdaptationSet>
      </Period>
      <Period id="p2" start="PT1S" duration="PT1S">
        <AdaptationSet mimeType="video/mp4">
          <SegmentTemplate timescale="1" duration="1" startNumber="1" initialization="p2/init.mp4" media="p2/seg_$Number$.m4s"/>
          <Representation id="hd" bandwidth="2000000" width="1280" height="720"/>
        </AdaptationSet>
      </Period>
    </MPD>`;

    const files = new Map<string, Uint8Array>([
      ['https://cdn.example.com/p1/init.mp4', init],
      ['https://cdn.example.com/p1/seg_1.m4s', p1Seg],
      ['https://cdn.example.com/p2/init.mp4', init],
      ['https://cdn.example.com/p2/seg_1.m4s', p2Seg],
    ]);

    const fetcher = async (url: string): Promise<Response> => {
      if (url === 'https://cdn.example.com/multi.mpd') return new Response(mpdXml, { status: 200 });
      const data = files.get(url);
      return data ? new Response(data as BodyInit, { status: 200 }) : new Response('404', { status: 404 });
    };

    const sink = new MemorySeekableSink();
    const result = await downloadAndMuxDashToSink({
      manifestUrl: 'https://cdn.example.com/multi.mpd',
      fetcher,
      sink,
    });

    expect(result.segmentCount).toBe(2);
    expect(result.durationSec).toBeCloseTo(2, 1);
  });
});

describe('DASH detection, sniffing, scanning & renaming integration', () => {
  it('recognizes DASH network requests by URL or Content-Type', () => {
    expect(isDashNetworkRequest('https://cdn.example.com/vod/manifest.mpd?token=1')).toBe(true);
    expect(isDashNetworkRequest('https://cdn.example.com/api/stream?format=mpd')).toBe(true);
    expect(isDashNetworkRequest('https://cdn.example.com/api/manifest', 'application/dash+xml; charset=utf-8')).toBe(true);
    expect(isDashNetworkRequest('https://cdn.example.com/video.mp4', 'video/mp4')).toBe(false);

    expect(detectStreamNetworkRequest('https://cdn.example.com/a.mpd')).toBe('dash');
    expect(detectStreamNetworkRequest('https://cdn.example.com/a.m3u8')).toBe('hls');
    expect(detectStreamNetworkRequest('https://cdn.example.com/a.mp4')).toBeUndefined();
  });

  it('extracts DASH manifests from DOM and PerformanceResourceTiming and maps .mpd -> .mp4 in rename engine', async () => {
    document.body.innerHTML = `
      <video poster="https://example.com/poster.jpg">
        <source src="https://cdn.example.com/vod/movie.mpd" type="application/dash+xml" />
      </video>
      <a href="https://cdn.example.com/vod/backup.mpd">DASH link</a>
    `;

    const origPerf = window.performance.getEntriesByType;
    window.performance.getEntriesByType = ((type: string) =>
      type === 'resource'
        ? [{ name: 'https://cdn.example.com/vod/perf-detected.mpd' } as PerformanceEntry]
        : []) as typeof window.performance.getEntriesByType;

    try {
      const extracted = await extractMediaFromDocument(document, window, {
        includeBackgroundImages: false,
      });
      const mpdItems = extracted.filter((e) => e.streamType === 'dash');
      expect(mpdItems.map((m) => m.url)).toContain('https://cdn.example.com/vod/movie.mpd');
      expect(mpdItems.map((m) => m.url)).toContain('https://cdn.example.com/vod/backup.mpd');
      expect(mpdItems.map((m) => m.url)).toContain('https://cdn.example.com/vod/perf-detected.mpd');
      expect(mpdItems.every((m) => m.restricted === false)).toBe(true);

      const merged = mergeExtractedMedia([
        {
          tab: { id: 7, title: 'DASH Demo', url: 'https://example.com/watch' } as chrome.tabs.Tab,
          rawItems: mpdItems,
        },
      ]);
      const item = merged.find((i) => i.url === 'https://cdn.example.com/vod/movie.mpd') as MediaItem;
      expect(item).toBeDefined();
      expect(item.streamType).toBe('dash');
      expect(item.restricted).toBe(false);
      expect(item.ext).toBe('mpd');

      const plan = buildBatchRenamePlan(
        [item],
        DEFAULT_USER_SETTINGS.defaultRename,
        DEFAULT_USER_SETTINGS.defaultLocation,
        {}
      );
      expect(plan.entries[0].targetFilename).toBe('movie.mp4');
    } finally {
      window.performance.getEntriesByType = origPerf;
    }
  });
});
