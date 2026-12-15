import { describe, expect, it } from 'vitest';
import { parseM3u8 } from '@/shared/hls/m3u8-parser';
import { buildAes128Iv, decryptAes128Cbc } from '@/shared/hls/hls-crypto';
import { parseH264SpsDimensions, splitAnnexBNalus, TsDemuxer } from '@/shared/hls/ts-demuxer';
import { Fmp4Demuxer } from '@/shared/hls/fmp4-demuxer';
import { MemorySeekableSink, muxToMp4, StreamingMp4Muxer } from '@/shared/hls/mp4-muxer';
import { downloadAndMuxHls, downloadAndMuxHlsToSink } from '@/shared/hls/hls-downloader';
import { BufferedFileWritableSink } from '@/shared/fs-access';
import { isHlsNetworkRequest } from '@/background/hls-sniffer';
import { buildBatchRenamePlan } from '@/shared/rename-engine';
import { DEFAULT_USER_SETTINGS } from '@/shared/storage';
import type { MediaItem } from '@/shared/types';

// --- Synthetic MPEG-TS / ADTS / H.264 / fMP4 Test Fixture Builders ---

function encodePesTimestamp(prefixBits: number, ts90k: number): Uint8Array {
  const b = new Uint8Array(5);
  const v = BigInt(ts90k);
  b[0] = ((prefixBits & 0x0f) << 4) | (Number((v >> 30n) & 0x07n) << 1) | 0x01;
  b[1] = Number((v >> 22n) & 0xffn);
  b[2] = (Number((v >> 15n) & 0x7fn) << 1) | 0x01;
  b[3] = Number((v >> 7n) & 0xffn);
  b[4] = (Number(v & 0x7fn) << 1) | 0x01;
  return b;
}

function makeTsPacket(pid: number, pusi: boolean, payload: Uint8Array, cc = 0): Uint8Array {
  const pkt = new Uint8Array(188);
  pkt.fill(0xff);
  pkt[0] = 0x47;
  pkt[1] = (pusi ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
  pkt[2] = pid & 0xff;

  const maxPayload = 184;
  if (payload.byteLength >= maxPayload) {
    pkt[3] = 0x10 | (cc & 0x0f);
    pkt.set(payload.subarray(0, maxPayload), 4);
  } else {
    // Use adaptation field stuffing so PES payload doesn't get trailing 0xff garbage
    const stuffBytes = maxPayload - payload.byteLength;
    pkt[3] = 0x30 | (cc & 0x0f);
    pkt[4] = stuffBytes - 1;
    if (stuffBytes >= 2) {
      pkt[5] = 0x00; // adaptation flags
    }
    pkt.set(payload, 4 + stuffBytes);
  }
  return pkt;
}

function makePatPacket(pmtPid: number): Uint8Array {
  // pointer_field(0) + PAT section (table_id=0, len=13, tsId=1, ver=0, sec=0, last=0, prog=1 -> pmtPid, crc=0)
  const payload = new Uint8Array([
    0x00, // pointer_field
    0x00, // table_id
    0xb0,
    0x0d, // section_length = 13
    0x00,
    0x01, // transport_stream_id
    0xc1, // version + current_next
    0x00,
    0x00, // section / last_section
    0x00,
    0x01, // program_number = 1
    0xe0 | ((pmtPid >> 8) & 0x1f),
    pmtPid & 0xff,
    0x00,
    0x00,
    0x00,
    0x00, // CRC32 placeholder
  ]);
  return makeTsPacket(0x0000, true, payload, 0);
}

function makePmtPacket(pmtPid: number, videoPid: number, audioPid?: number): Uint8Array {
  const entries: number[] = [
    0x1b, // H.264
    0xe0 | ((videoPid >> 8) & 0x1f),
    videoPid & 0xff,
    0xf0,
    0x00,
  ];
  if (typeof audioPid === 'number') {
    entries.push(
      0x0f, // AAC ADTS
      0xe0 | ((audioPid >> 8) & 0x1f),
      audioPid & 0xff,
      0xf0,
      0x00
    );
  }
  const sectionLen = 9 + entries.length + 4;
  const payload = new Uint8Array([
    0x00, // pointer_field
    0x02, // table_id = PMT
    0xb0 | ((sectionLen >> 8) & 0x0f),
    sectionLen & 0xff,
    0x00,
    0x01, // program_number
    0xc1,
    0x00,
    0x00,
    0xe0 | ((videoPid >> 8) & 0x1f),
    videoPid & 0xff, // PCR PID
    0xf0,
    0x00, // program_info_length = 0
    ...entries,
    0x00,
    0x00,
    0x00,
    0x00, // CRC32
  ]);
  return makeTsPacket(pmtPid, true, payload, 0);
}

function makePesPacket(
  streamId: number,
  pts90k: number,
  dts90k: number | null,
  esData: Uint8Array
): Uint8Array {
  const hasDts = dts90k !== null && dts90k !== pts90k;
  const headerDataLen = hasDts ? 10 : 5;
  const header = new Uint8Array(9 + headerDataLen);
  header[0] = 0x00;
  header[1] = 0x00;
  header[2] = 0x01;
  header[3] = streamId;
  header[4] = 0x00;
  header[5] = 0x00; // unbounded video PES
  header[6] = 0x80;
  header[7] = hasDts ? 0xc0 : 0x80;
  header[8] = headerDataLen;
  header.set(encodePesTimestamp(hasDts ? 0x03 : 0x02, pts90k), 9);
  if (hasDts) {
    header.set(encodePesTimestamp(0x01, dts90k!), 14);
  }
  const out = new Uint8Array(header.byteLength + esData.byteLength);
  out.set(header, 0);
  out.set(esData, header.byteLength);
  return out;
}

function makeAdtsFrame(rawPayload: Uint8Array, sampleRateIdx = 3 /* 48kHz */, channels = 2): Uint8Array {
  const frameLen = 7 + rawPayload.byteLength;
  const out = new Uint8Array(frameLen);
  const profileMinus1 = 1; // AAC-LC (profile=2 -> 1 in ADTS)
  out[0] = 0xff;
  out[1] = 0xf1; // MPEG-4, Layer 0, no CRC
  out[2] = ((profileMinus1 & 0x03) << 6) | ((sampleRateIdx & 0x0f) << 2) | ((channels & 0x04) >> 2);
  out[3] = ((channels & 0x03) << 6) | ((frameLen >> 11) & 0x03);
  out[4] = (frameLen >> 3) & 0xff;
  out[5] = ((frameLen & 0x07) << 5) | 0x1f;
  out[6] = 0xfc;
  out.set(rawPayload, 7);
  return out;
}

// Valid minimal H.264 Baseline SPS for 320x240
const SAMPLE_H264_SPS = new Uint8Array([
  0x67, 0x42, 0xc0, 0x1e, 0xd9, 0x01, 0x41, 0xfb, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10,
]);
const SAMPLE_H264_PPS = new Uint8Array([0x68, 0xce, 0x3c, 0x80]);

function buildSyntheticTsSegment(startPts: number, includeAudio = true): Uint8Array {
  const pmtPid = 0x100;
  const videoPid = 0x101;
  const audioPid = 0x102;

  const packets: Uint8Array[] = [
    makePatPacket(pmtPid),
    makePmtPacket(pmtPid, videoPid, includeAudio ? audioPid : undefined),
  ];

  // Keyframe access unit: SPS + PPS + IDR slice
  const idrEs = new Uint8Array([
    0x00, 0x00, 0x00, 0x01, ...SAMPLE_H264_SPS,
    0x00, 0x00, 0x00, 0x01, ...SAMPLE_H264_PPS,
    0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, 0xa0,
  ]);
  packets.push(makeTsPacket(videoPid, true, makePesPacket(0xe0, startPts + 3000, startPts, idrEs), 0));

  // Non-keyframe P-slice
  const pSliceEs = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x22, 0x11, 0x05]);
  packets.push(
    makeTsPacket(videoPid, true, makePesPacket(0xe0, startPts + 6000, startPts + 3000, pSliceEs), 1)
  );

  if (includeAudio) {
    const adts1 = makeAdtsFrame(new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]));
    const adts2 = makeAdtsFrame(new Uint8Array([0x21, 0x10, 0x05, 0x61, 0x8c, 0x1d]));
    const audioEs = new Uint8Array(adts1.byteLength + adts2.byteLength);
    audioEs.set(adts1, 0);
    audioEs.set(adts2, adts1.byteLength);
    packets.push(makeTsPacket(audioPid, true, makePesPacket(0xc0, startPts, null, audioEs), 0));
  }

  const total = packets.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of packets) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function readTopLevelBoxTypes(mp4Bytes: Uint8Array): string[] {
  const types: string[] = [];
  const view = new DataView(mp4Bytes.buffer, mp4Bytes.byteOffset, mp4Bytes.byteLength);
  let pos = 0;
  while (pos + 8 <= mp4Bytes.byteLength) {
    const size = view.getUint32(pos, false);
    const type = String.fromCharCode(
      mp4Bytes[pos + 4],
      mp4Bytes[pos + 5],
      mp4Bytes[pos + 6],
      mp4Bytes[pos + 7]
    );
    if (size < 8 || pos + size > mp4Bytes.byteLength) break;
    types.push(type);
    pos += size;
  }
  return types;
}

function asciiContains(bytes: Uint8Array, needle: string): boolean {
  const str = new TextDecoder('latin1').decode(bytes);
  return str.includes(needle);
}

describe('HLS pipeline', () => {
  it('parses Master M3U8 playlists, sorts variants by resolution/bandwidth, and resolves separate audio renditions', () => {
    const master = `
#EXTM3U
#EXT-X-VERSION:4
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aac"
480p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.64002a,mp4a.40.2",AUDIO="aac"
1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aac"
720p/index.m3u8
    `.trim();

    const parsed = parseM3u8(master, 'https://cdn.example.com/hls/master.m3u8');
    expect(parsed.kind).toBe('master');
    if (parsed.kind !== 'master') return;

    expect(parsed.hasDrm).toBe(false);
    expect(parsed.variants).toHaveLength(3);
    expect(parsed.variants[0].height).toBe(1080);
    expect(parsed.variants[0].uri).toBe('https://cdn.example.com/hls/1080p/index.m3u8');
    expect(parsed.variants[0].audioUri).toBe('https://cdn.example.com/hls/audio/en.m3u8');
    expect(parsed.variants[1].height).toBe(720);
    expect(parsed.variants[2].height).toBe(480);
  });

  it('parses Media M3U8 playlists with AES-128 keys, byte ranges, map init segments, discontinuities, and DRM detection', () => {
    const media = `
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="/keys/enc.key",IV=0x0000000000000000000000000000000a
#EXTINF:6.0,
#EXT-X-BYTERANGE:1000@0
seg.m4s
#EXT-X-DISCONTINUITY
#EXTINF:5.5,
#EXT-X-BYTERANGE:1200
seg.m4s
#EXT-X-ENDLIST
    `.trim();

    const parsed = parseM3u8(media, 'https://cdn.example.com/vod/list.m3u8');
    expect(parsed.kind).toBe('media');
    if (parsed.kind !== 'media') return;

    expect(parsed.isLive).toBe(false);
    expect(parsed.hasDrm).toBe(false);
    expect(parsed.isEncrypted).toBe(true);
    expect(parsed.segments).toHaveLength(2);
    expect(parsed.segments[0].mediaSequence).toBe(10);
    expect(parsed.segments[0].map?.uri).toBe('https://cdn.example.com/vod/init.mp4');
    expect(parsed.segments[0].byteRange).toEqual({ length: 1000, offset: 0 });
    expect(parsed.segments[1].byteRange).toEqual({ length: 1200, offset: 1000 });
    expect(parsed.segments[1].discontinuity).toBe(true);
    expect(parsed.totalDuration).toBeCloseTo(11.5, 2);

    const drmPlaylist = `
#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:4.0,
seg0.ts
#EXT-X-ENDLIST
    `.trim();
    const drmParsed = parseM3u8(drmPlaylist, 'https://drm.example.com/list.m3u8');
    expect(drmParsed.kind).toBe('media');
    if (drmParsed.kind === 'media') {
      expect(drmParsed.hasDrm).toBe(true);
    }
  });

  it('encrypts and decrypts AES-128-CBC segments accurately using Web Crypto', async () => {
    const keyBytes = new Uint8Array(16);
    for (let i = 0; i < 16; i++) keyBytes[i] = i + 1;

    const seqIv = buildAes128Iv(42);
    expect(seqIv[15]).toBe(42);
    expect(seqIv[0]).toBe(0);

    const explicitIv = buildAes128Iv(0, '0x0102030405060708090a0b0c0d0e0f10');
    expect(explicitIv[0]).toBe(1);
    expect(explicitIv[15]).toBe(16);

    const plaintext = new TextEncoder().encode('Hello HLS AES-128 encrypted segment payload!');
    const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, [
      'encrypt',
    ]);
    const encrypted = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-CBC', iv: seqIv }, cryptoKey, plaintext)
    );

    const decrypted = await decryptAes128Cbc(encrypted, keyBytes, seqIv);
    expect(new TextDecoder().decode(decrypted)).toBe(
      'Hello HLS AES-128 encrypted segment payload!'
    );
  });

  it('demuxes synthetic MPEG-TS (H.264 + AAC ADTS) and muxes a valid fast-start progressive MP4', async () => {
    const dims = parseH264SpsDimensions(SAMPLE_H264_SPS);
    expect(dims).toEqual({ width: 320, height: 240 });

    const demuxer = new TsDemuxer();
    demuxer.appendSegment(buildSyntheticTsSegment(90_000, true));
    demuxer.appendSegment(buildSyntheticTsSegment(96_000, true));
    const demuxed = demuxer.finish();

    expect(demuxed.video).toBeDefined();
    expect(demuxed.video?.samples).toHaveLength(4);
    expect(demuxed.video?.samples[0].isKeyframe).toBe(true);
    expect(demuxed.video?.samples[1].isKeyframe).toBe(false);
    expect(demuxed.video?.width).toBe(320);
    expect(demuxed.video?.height).toBe(240);

    expect(demuxed.audio).toBeDefined();
    expect(demuxed.audio?.samples).toHaveLength(4);
    expect(demuxed.audio?.sampleRate).toBe(48000);
    expect(demuxed.audio?.channelCount).toBe(2);

    const mp4 = muxToMp4(demuxed);
    const blob = mp4.toBlob();
    expect(blob.type).toBe('video/mp4');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(bytes.byteLength).toBe(mp4.totalBytes);

    // Fast-start progressive MP4 top-level layout: ftyp -> moov -> mdat
    expect(readTopLevelBoxTypes(bytes)).toEqual(['ftyp', 'moov', 'mdat']);
    expect(asciiContains(bytes, 'avc1')).toBe(true);
    expect(asciiContains(bytes, 'avcC')).toBe(true);
    expect(asciiContains(bytes, 'mp4a')).toBe(true);
    expect(asciiContains(bytes, 'esds')).toBe(true);
    expect(asciiContains(bytes, 'ctts')).toBe(true);
    expect(asciiContains(bytes, 'stss')).toBe(true);
  });

  it('demuxes fMP4 init + moof/mdat media segments and remuxes to progressive MP4', async () => {
    // Build a valid minimal fMP4 init segment + moof/mdat segment
    const box = (type: string, ...parts: Uint8Array[]): Uint8Array => {
      const len = 8 + parts.reduce((s, p) => s + p.byteLength, 0);
      const out = new Uint8Array(len);
      new DataView(out.buffer).setUint32(0, len, false);
      out.set(new TextEncoder().encode(type), 4);
      let o = 8;
      for (const p of parts) {
        out.set(p, o);
        o += p.byteLength;
      }
      return out;
    };
    const u32 = (v: number) => {
      const b = new Uint8Array(4);
      new DataView(b.buffer).setUint32(0, v >>> 0, false);
      return b;
    };

    const tkhdBody = new Uint8Array(84);
    new DataView(tkhdBody.buffer).setUint32(12, 1, false); // trackId = 1
    new DataView(tkhdBody.buffer).setUint32(76, 640 << 16, false);
    new DataView(tkhdBody.buffer).setUint32(80, 360 << 16, false);

    const mdhdBody = new Uint8Array(24);
    new DataView(mdhdBody.buffer).setUint32(12, 90000, false); // timescale

    const hdlrBody = new Uint8Array(24);
    hdlrBody.set(new TextEncoder().encode('vide'), 8);

    const rawAvc1 = box('avc1', new Uint8Array(78));
    const stsd = box('stsd', new Uint8Array(4), u32(1), rawAvc1);
    const stbl = box('stbl', stsd);
    const minf = box('minf', stbl);
    const mdia = box('mdia', box('mdhd', mdhdBody), box('hdlr', hdlrBody), minf);
    const trak = box('trak', box('tkhd', tkhdBody), mdia);
    const trex = box('trex', new Uint8Array(4), u32(1), u32(1), u32(3000), u32(0), u32(0));
    const initSeg = box('moov', trak, box('mvex', trex));

    const samplePayload = new Uint8Array([0x00, 0x00, 0x00, 0x05, 0x65, 0xaa, 0xbb, 0xcc, 0xdd]);
    // Build moof with tfhd + tfdt + trun (data_offset + sample_size)
    const tfhd = box('tfhd', new Uint8Array([0, 0x02, 0x00, 0x00]), u32(1)); // default-base-is-moof
    const tfdt = box('tfdt', new Uint8Array([0, 0, 0, 0]), u32(0));
    // First compute moof size so trun data_offset points to mdat payload (moof.byteLength + 8)
    const trunPlaceholder = box(
      'trun',
      new Uint8Array([0, 0x00, 0x02, 0x01]), // data_offset_present | sample_size_present
      u32(1),
      u32(0),
      u32(samplePayload.byteLength)
    );
    const moofSize = box('moof', box('traf', tfhd, tfdt, trunPlaceholder)).byteLength;
    const trun = box(
      'trun',
      new Uint8Array([0, 0x00, 0x02, 0x01]),
      u32(1),
      u32(moofSize + 8),
      u32(samplePayload.byteLength)
    );
    const moof = box('moof', box('traf', tfhd, tfdt, trun));
    const mdat = box('mdat', samplePayload);

    const mediaSeg = new Uint8Array(moof.byteLength + mdat.byteLength);
    mediaSeg.set(moof, 0);
    mediaSeg.set(mdat, moof.byteLength);

    const demuxer = new Fmp4Demuxer();
    demuxer.appendInitSegment(initSeg);
    demuxer.appendMediaSegment(mediaSeg);
    const demuxed = demuxer.finish();

    expect(demuxed.video?.samples).toHaveLength(1);
    expect(demuxed.video?.samples[0].data).toEqual(samplePayload);

    const mp4 = muxToMp4(demuxed);
    const bytes = new Uint8Array(await mp4.toBlob().arrayBuffer());
    expect(readTopLevelBoxTypes(bytes)).toEqual(['ftyp', 'moov', 'mdat']);
  });

  it('runs full end-to-end downloadAndMuxHls with Master Playlist, AES-128 decryption, and separate ADTS audio', async () => {
    const keyBytes = new Uint8Array(16).fill(0x5a);
    const seg0Plain = buildSyntheticTsSegment(0, false); // video-only TS
    const iv0 = buildAes128Iv(0);
    const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, [
      'encrypt',
    ]);
    const seg0Encrypted = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-CBC', iv: iv0 },
        cryptoKey,
        seg0Plain as BufferSource
      )
    );
    const audioAdtsSeg = makeAdtsFrame(new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]));

    const masterM3u8 = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",DEFAULT=YES,URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,AUDIO="aud"',
      'video.m3u8',
    ].join('\n');

    const videoM3u8 = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:4',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXTINF:4.0,',
      'seg0.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const audioM3u8 = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:4.0,',
      'aud0.aac',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const mockResponses: Record<string, string | Uint8Array> = {
      'https://stream.test/master.m3u8': masterM3u8,
      'https://stream.test/video.m3u8': videoM3u8,
      'https://stream.test/audio.m3u8': audioM3u8,
      'https://stream.test/key.bin': keyBytes,
      'https://stream.test/seg0.ts': seg0Encrypted,
      'https://stream.test/aud0.aac': audioAdtsSeg,
    };

    const fetcher = async (url: string): Promise<Response> => {
      const payload = mockResponses[url];
      if (!payload) return new Response('Not Found', { status: 404 });
      if (typeof payload === 'string') {
        return new Response(payload, { status: 200 });
      }
      return new Response(payload.buffer as ArrayBuffer, { status: 200 });
    };

    const phases: string[] = [];
    const result = await downloadAndMuxHls({
      playlistUrl: 'https://stream.test/master.m3u8',
      fetcher,
      onProgress: (p) => phases.push(p.phase),
    });

    expect(result.isEncrypted).toBe(true);
    expect(result.hasSeparateAudio).toBe(true);
    expect(result.segmentCount).toBe(2);
    expect(phases).toContain('probing');
    expect(phases).toContain('downloading');
    expect(phases).toContain('muxing');

    const mp4Bytes = new Uint8Array(await result.mp4.toBlob().arrayBuffer());
    expect(readTopLevelBoxTypes(mp4Bytes)).toEqual(['ftyp', 'moov', 'mdat']);
    expect(asciiContains(mp4Bytes, 'avc1')).toBe(true);
    expect(asciiContains(mp4Bytes, 'mp4a')).toBe(true);
  });

  it('detects HLS network requests by URL and Content-Type and maps HLS rename output extension to .mp4', () => {
    expect(isHlsNetworkRequest('https://cdn.site.com/hls/master.m3u8?exp=123')).toBe(true);
    expect(
      isHlsNetworkRequest('https://cdn.site.com/stream/12345', 'application/vnd.apple.mpegurl')
    ).toBe(true);
    expect(isHlsNetworkRequest('https://cdn.site.com/video.mp4', 'video/mp4')).toBe(false);
    expect(isHlsNetworkRequest('blob:https://site.com/uuid')).toBe(false);

    const hlsItem: MediaItem = {
      id: 'hls_1',
      url: 'https://cdn.site.com/hls/episode_01.m3u8',
      type: 'video',
      ext: 'm3u8',
      originalFilename: 'episode_01',
      sourceTabIds: [1],
      primaryTabTitle: 'Episode 01',
      primaryTabUrl: 'https://site.com/watch/1',
      domain: 'cdn.site.com',
      streamType: 'hls',
    };

    const plan = buildBatchRenamePlan(
      [hlsItem],
      DEFAULT_USER_SETTINGS.defaultRename,
      DEFAULT_USER_SETTINGS.defaultLocation
    );
    expect(plan.entries[0].targetFilename).toBe('episode_01.mp4');
    expect(plan.entries[0].ext).toBe('mp4');
  });

  it('streams demuxed MPEG-TS segments via TsDemuxer.drain() and StreamingMp4Muxer with valid mdat/moov offsets across discontinuities', async () => {
    const seg0 = buildSyntheticTsSegment(90_000, true);
    const seg1 = buildSyntheticTsSegment(0, true); // discontinuity resets raw PTS to 0

    // Reference non-streaming demux for expected sample payloads
    const refDemuxer = new TsDemuxer();
    refDemuxer.appendSegment(seg0);
    refDemuxer.markDiscontinuity();
    refDemuxer.appendSegment(seg1);
    const refDemuxed = refDemuxer.finish();

    // Streaming demux + StreamingMp4Muxer
    const sink = new MemorySeekableSink(1024);
    const muxer = new StreamingMp4Muxer(sink);
    const streamDemuxer = new TsDemuxer();

    streamDemuxer.appendSegment(seg0);
    const d0 = streamDemuxer.drain();
    if (d0.video) await muxer.appendVideoTrack(d0.video);
    if (d0.audio) await muxer.appendAudioTrack(d0.audio);

    streamDemuxer.markDiscontinuity();
    streamDemuxer.appendSegment(seg1);
    const d1 = streamDemuxer.drain();
    if (d1.video) await muxer.appendVideoTrack(d1.video);
    if (d1.audio) await muxer.appendAudioTrack(d1.audio);

    const finalized = await muxer.finalize();
    const mp4Bytes = sink.toUint8Array();

    expect(finalized.totalBytes).toBe(mp4Bytes.byteLength);
    expect(finalized.width).toBe(320);
    expect(finalized.height).toBe(240);
    expect(readTopLevelBoxTypes(mp4Bytes)).toEqual(['ftyp', 'free', 'mdat', 'moov']);
    expect(asciiContains(mp4Bytes, 'avc1')).toBe(true);
    expect(asciiContains(mp4Bytes, 'avcC')).toBe(true);
    expect(asciiContains(mp4Bytes, 'mp4a')).toBe(true);
    expect(asciiContains(mp4Bytes, 'esds')).toBe(true);
    expect(asciiContains(mp4Bytes, 'ctts')).toBe(true);
    expect(asciiContains(mp4Bytes, 'stss')).toBe(true);

    // Verify stco + stsz pointers in moov actually recover the exact video sample bytes from mdat
    const view = new DataView(mp4Bytes.buffer, mp4Bytes.byteOffset, mp4Bytes.byteLength);
    const findChildBox = (start: number, end: number, targetType: string) => {
      let pos = start;
      while (pos + 8 <= end) {
        const size = view.getUint32(pos, false);
        const type = String.fromCharCode(
          mp4Bytes[pos + 4],
          mp4Bytes[pos + 5],
          mp4Bytes[pos + 6],
          mp4Bytes[pos + 7]
        );
        if (size < 8 || pos + size > end) break;
        if (type === targetType) return { start: pos, end: pos + size, size };
        pos += size;
      }
      return null;
    };

    const moov = findChildBox(0, mp4Bytes.byteLength, 'moov')!;
    expect(moov).not.toBeNull();
    const videoTrak = findChildBox(moov.start + 8, moov.end, 'trak')!;
    const mdia = findChildBox(videoTrak.start + 8, videoTrak.end, 'mdia')!;
    const minf = findChildBox(mdia.start + 8, mdia.end, 'minf')!;
    const stbl = findChildBox(minf.start + 8, minf.end, 'stbl')!;
    const stsz = findChildBox(stbl.start + 8, stbl.end, 'stsz')!;
    const stco = findChildBox(stbl.start + 8, stbl.end, 'stco')!;

    const sampleCount = view.getUint32(stsz.start + 16, false);
    expect(sampleCount).toBe(refDemuxed.video!.samples.length);

    const chunkCount = view.getUint32(stco.start + 12, false);
    expect(chunkCount).toBe(2);

    // Chunk 0 has 2 video samples from seg0, Chunk 1 has 2 video samples from seg1
    const chunk0Offset = view.getUint32(stco.start + 16, false);
    const chunk1Offset = view.getUint32(stco.start + 20, false);
    const s0Size = view.getUint32(stsz.start + 20, false);
    const s1Size = view.getUint32(stsz.start + 24, false);
    const s2Size = view.getUint32(stsz.start + 28, false);
    const s3Size = view.getUint32(stsz.start + 32, false);

    expect(mp4Bytes.subarray(chunk0Offset, chunk0Offset + s0Size)).toEqual(refDemuxed.video!.samples[0].data);
    expect(mp4Bytes.subarray(chunk0Offset + s0Size, chunk0Offset + s0Size + s1Size)).toEqual(
      refDemuxed.video!.samples[1].data
    );
    expect(mp4Bytes.subarray(chunk1Offset, chunk1Offset + s2Size)).toEqual(refDemuxed.video!.samples[2].data);
    expect(mp4Bytes.subarray(chunk1Offset + s2Size, chunk1Offset + s2Size + s3Size)).toEqual(
      refDemuxed.video!.samples[3].data
    );
  });

  it('streams downloadAndMuxHlsToSink with out-of-order segment completion, AES-128 key dedup, and interleaved separate audio', async () => {
    const keyBytes = new Uint8Array(16).fill(0x5a);
    const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, [
      'encrypt',
    ]);

    const encryptSeg = async (plain: Uint8Array, seq: number): Promise<Uint8Array> => {
      const iv = buildAes128Iv(seq);
      return new Uint8Array(
        await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, cryptoKey, plain as BufferSource)
      );
    };

    const seg0Enc = await encryptSeg(buildSyntheticTsSegment(0, false), 0);
    const seg1Enc = await encryptSeg(buildSyntheticTsSegment(6000, false), 1);
    const seg2Enc = await encryptSeg(buildSyntheticTsSegment(12000, false), 2);
    const aud0 = makeAdtsFrame(new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]));
    const aud1 = makeAdtsFrame(new Uint8Array([0x21, 0x10, 0x05, 0x61, 0x8c, 0x1d]));

    const masterM3u8 = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",DEFAULT=YES,URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,AUDIO="aud"',
      'video.m3u8',
    ].join('\n');

    const videoM3u8 = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:4',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXTINF:4.0,',
      'seg0.ts',
      '#EXTINF:4.0,',
      'seg1.ts',
      '#EXTINF:4.0,',
      'seg2.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const audioM3u8 = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:4.0,',
      'aud0.aac',
      '#EXTINF:4.0,',
      'aud1.aac',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const mockResponses: Record<string, string | Uint8Array> = {
      'https://stream.test/master.m3u8': masterM3u8,
      'https://stream.test/video.m3u8': videoM3u8,
      'https://stream.test/audio.m3u8': audioM3u8,
      'https://stream.test/key.bin': keyBytes,
      'https://stream.test/seg0.ts': seg0Enc,
      'https://stream.test/seg1.ts': seg1Enc,
      'https://stream.test/seg2.ts': seg2Enc,
      'https://stream.test/aud0.aac': aud0,
      'https://stream.test/aud1.aac': aud1,
    };

    let keyFetchCount = 0;
    const fetcher = async (url: string): Promise<Response> => {
      if (url === 'https://stream.test/key.bin') {
        keyFetchCount++;
      }
      // Deliberately delay seg0 so seg1/seg2/aud0 finish out-of-order first
      if (url === 'https://stream.test/seg0.ts') {
        await new Promise((r) => setTimeout(r, 35));
      } else if (url === 'https://stream.test/seg1.ts') {
        await new Promise((r) => setTimeout(r, 5));
      }
      const payload = mockResponses[url];
      if (!payload) return new Response('Not Found', { status: 404 });
      if (typeof payload === 'string') {
        return new Response(payload, { status: 200 });
      }
      return new Response(payload.slice().buffer, { status: 200 });
    };

    const sink = new MemorySeekableSink(4096);
    const phases: string[] = [];
    const result = await downloadAndMuxHlsToSink({
      playlistUrl: 'https://stream.test/master.m3u8',
      concurrency: 4,
      fetcher,
      sink,
      onProgress: (p) => phases.push(p.phase),
    });

    expect(keyFetchCount).toBe(1);
    expect(result.isEncrypted).toBe(true);
    expect(result.hasSeparateAudio).toBe(true);
    expect(result.segmentCount).toBe(5);
    expect(result.totalBytes).toBe(sink.byteLength);
    expect(phases).toContain('probing');
    expect(phases).toContain('downloading');
    expect(phases).toContain('muxing');

    const mp4Bytes = sink.toUint8Array();
    expect(readTopLevelBoxTypes(mp4Bytes)).toEqual(['ftyp', 'free', 'mdat', 'moov']);
    expect(asciiContains(mp4Bytes, 'avc1')).toBe(true);
    expect(asciiContains(mp4Bytes, 'mp4a')).toBe(true);
  });

  it('coalesces writes and supports writeAt patching + EOF seek in BufferedFileWritableSink', async () => {
    // Mock FileSystemWritableFileStream backed by a growable byte array
    let backing = new Uint8Array(0);
    let cursor = 0;
    let writeCalls = 0;
    let seekCalls = 0;
    let closed = false;

    const ensureSize = (size: number) => {
      if (size <= backing.byteLength) return;
      const next = new Uint8Array(size);
      next.set(backing);
      backing = next;
    };

    const mockWritable = {
      async seek(pos: number) {
        seekCalls++;
        cursor = pos;
      },
      async write(data: BufferSource | { type: 'write'; position?: number; data: BufferSource }) {
        writeCalls++;
        if (typeof data === 'object' && 'type' in data && data.type === 'write') {
          const pos = data.position ?? cursor;
          const bytes =
            data.data instanceof Uint8Array
              ? data.data
              : new Uint8Array(data.data as ArrayBuffer);
          ensureSize(pos + bytes.byteLength);
          backing.set(bytes, pos);
          cursor = pos + bytes.byteLength;
        } else {
          const bytes =
            data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
          ensureSize(cursor + bytes.byteLength);
          backing.set(bytes, cursor);
          cursor += bytes.byteLength;
        }
      },
      async close() {
        closed = true;
      },
      async abort() {
        closed = true;
      },
    } as unknown as FileSystemWritableFileStream;

    // Stream the exact same segments into both MemorySeekableSink and BufferedFileWritableSink
    const seg0 = buildSyntheticTsSegment(0, true);
    const seg1 = buildSyntheticTsSegment(6000, true);

    const memSink = new MemorySeekableSink(4096);
    const fileSink = new BufferedFileWritableSink(mockWritable, 64 * 1024);

    const runWithSink = async (targetSink: MemorySeekableSink | BufferedFileWritableSink) => {
      const demuxer = new TsDemuxer();
      const muxer = new StreamingMp4Muxer(targetSink);
      for (const seg of [seg0, seg1]) {
        demuxer.appendSegment(seg);
        const drained = demuxer.drain();
        if (drained.video) await muxer.appendVideoTrack(drained.video);
        if (drained.audio) await muxer.appendAudioTrack(drained.audio);
      }
      return muxer.finalize();
    };

    const [memRes, fileRes] = await Promise.all([runWithSink(memSink), runWithSink(fileSink)]);

    expect(closed).toBe(true);
    expect(fileRes.totalBytes).toBe(memRes.totalBytes);
    expect(backing).toEqual(memSink.toUint8Array());
    // Sequential writes + 1 mdat header patch + 1 moov append should coalesce to <= 3 write calls
    expect(writeCalls).toBeLessThanOrEqual(3);
    expect(seekCalls).toBe(1);
  });

  it('aborts downloadAndMuxHlsToSink cleanly without hanging when AbortSignal fires', async () => {
    const controller = new AbortController();
    const mediaM3u8 = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:4.0,',
      'seg0.ts',
      '#EXTINF:4.0,',
      'seg1.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith('.m3u8')) {
        return new Response(mediaM3u8, { status: 200 });
      }
      if (url.endsWith('seg0.ts')) {
        controller.abort();
      }
      if (init?.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return new Response(buildSyntheticTsSegment(0, true).slice().buffer, { status: 200 });
    };

    const sink = new MemorySeekableSink(4096);
    await expect(
      downloadAndMuxHlsToSink({
        playlistUrl: 'https://stream.test/list.m3u8',
        signal: controller.signal,
        fetcher,
        sink,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('reassembles unaligned video PES packets, split start codes, and preserves trailing 00 00 03 00 emulation prevention', () => {
    const pmtPid = 0x100;
    const videoPid = 0x101;

    // Frame 0 (IDR) ends with emulation prevention `00 00 03 00` and spills across PES #0 -> PES #1
    const idrNalu = new Uint8Array([
      0x65, 0x88, 0x84, 0x00, 0x37, 0xff, 0xaa, 0xbb, 0xcc, 0xdd, 0x00, 0x00, 0x03, 0x00,
    ]);
    // Frame 1 (P-slice) has its start code split (`00 00` | `01`) between PES #1 and PES #2
    const pNalu = new Uint8Array([0x41, 0x9a, 0x24, 0x6c, 0x43, 0x7f, 0xfe, 0xa7, 0x84]);
    // Frame 2 (B-slice)
    const bNalu = new Uint8Array([0x41, 0x9e, 0x42, 0x78, 0x85, 0x7f, 0x11, 0x22]);

    // Verify splitAnnexBNalus itself preserves `00 00 03 00` followed by extra trailing 00 padding
    const annexBCheck = new Uint8Array([
      0x00, 0x00, 0x00, 0x01, ...idrNalu, 0x00, // extra Annex-B trailing_zero_8bits
      0x00, 0x00, 0x00, 0x01, ...pNalu,
    ]);
    const split = splitAnnexBNalus(annexBCheck);
    expect(split).toHaveLength(2);
    expect(split[0]).toEqual(idrNalu);
    expect(split[1]).toEqual(pNalu);

    // Build unaligned PES payloads mimicking ISO 13818-1 data_alignment_indicator = 0
    // PES #0: AUD + SPS + PPS + first 8 bytes of IDR
    const pes0Es = new Uint8Array([
      0x00, 0x00, 0x00, 0x01, 0x09, 0xf0,
      0x00, 0x00, 0x00, 0x01, ...SAMPLE_H264_SPS,
      0x00, 0x00, 0x00, 0x01, ...SAMPLE_H264_PPS,
      0x00, 0x00, 0x00, 0x01, ...idrNalu.subarray(0, 8),
    ]);
    // PES #1: remaining 6 bytes of IDR (ending with 00 00 03 00) + AUD + first 2 bytes of split start code (`00 00`)
    const pes1Es = new Uint8Array([
      ...idrNalu.subarray(8),
      0x00, 0x00, 0x00, 0x01, 0x09, 0xf0,
      0x00, 0x00,
    ]);
    // PES #2 (continuation PES without new AU before pNalu finishes): `01` + pNalu + AUD + bNalu
    const pes2Es = new Uint8Array([
      0x01, ...pNalu,
      0x00, 0x00, 0x00, 0x01, 0x09, 0xf0,
      0x00, 0x00, 0x00, 0x01, ...bNalu,
    ]);

    const packMultiPacketPes = (pid: number, pes: Uint8Array, startCc: number): Uint8Array[] => {
      const pkts: Uint8Array[] = [];
      let off = 0;
      let cc = startCc;
      while (off < pes.byteLength) {
        const chunk = pes.subarray(off, Math.min(pes.byteLength, off + 184));
        pkts.push(makeTsPacket(pid, off === 0, chunk, cc++));
        off += chunk.byteLength;
      }
      return pkts;
    };

    const tsPackets: Uint8Array[] = [
      makePatPacket(pmtPid),
      makePmtPacket(pmtPid, videoPid),
      ...packMultiPacketPes(videoPid, makePesPacket(0xe0, 96_000, 90_000, pes0Es), 0),
      ...packMultiPacketPes(videoPid, makePesPacket(0xe0, 102_000, 93_000, pes1Es), 4),
      ...packMultiPacketPes(videoPid, makePesPacket(0xe0, 99_000, 96_000, pes2Es), 8),
    ];

    const total = tsPackets.reduce((sum, p) => sum + p.byteLength, 0);
    const seg = new Uint8Array(total);
    let offset = 0;
    for (const pkt of tsPackets) {
      seg.set(pkt, offset);
      offset += pkt.byteLength;
    }

    const demuxer = new TsDemuxer();
    demuxer.appendSegment(seg);
    const demuxed = demuxer.finish();

    expect(demuxed.video).toBeDefined();
    expect(demuxed.video?.samples).toHaveLength(3);

    const extractSingleNalu = (avccSample: Uint8Array): Uint8Array => {
      const len = new DataView(avccSample.buffer, avccSample.byteOffset, 4).getUint32(0, false);
      expect(len).toBe(avccSample.byteLength - 4);
      return avccSample.subarray(4);
    };

    expect(demuxed.video!.samples[0].isKeyframe).toBe(true);
    expect(demuxed.video!.samples[0].dts).toBe(90_000);
    expect(demuxed.video!.samples[0].pts).toBe(96_000);
    expect(extractSingleNalu(demuxed.video!.samples[0].data)).toEqual(idrNalu);

    expect(demuxed.video!.samples[1].isKeyframe).toBe(false);
    expect(demuxed.video!.samples[1].dts).toBe(93_000);
    expect(demuxed.video!.samples[1].pts).toBe(102_000);
    expect(extractSingleNalu(demuxed.video!.samples[1].data)).toEqual(pNalu);

    expect(demuxed.video!.samples[2].isKeyframe).toBe(false);
    expect(demuxed.video!.samples[2].dts).toBe(96_000);
    expect(demuxed.video!.samples[2].pts).toBe(99_000);
    expect(extractSingleNalu(demuxed.video!.samples[2].data)).toEqual(bNalu);
  });

  it('reassembles ADTS AAC frames split across audio PES packets without false syncword corruption', () => {
    const pmtPid = 0x100;
    const videoPid = 0x101;
    const audioPid = 0x102;

    // Frame 2 deliberately embeds a false 0xFF 0xF1 syncword pattern inside its AAC payload
    const payloads = [
      new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c, 0x01, 0x02]),
      new Uint8Array([0x21, 0x10, 0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc, 0xaa, 0xbb, 0xcc]),
      new Uint8Array([0x21, 0x10, 0x05, 0x61, 0x8c, 0x1d, 0x03, 0x04]),
    ];
    const adtsFrames = payloads.map((p) => makeAdtsFrame(p, 4 /* 44.1kHz */, 2));
    const fullAudioStream = new Uint8Array(adtsFrames.reduce((s, f) => s + f.byteLength, 0));
    let pos = 0;
    for (const f of adtsFrames) {
      fullAudioStream.set(f, pos);
      pos += f.byteLength;
    }

    // Split right through the middle of ADTS frame #2 (before the embedded 0xFF 0xF1!)
    const splitPoint = adtsFrames[0].byteLength + 8;
    const audioPes0 = fullAudioStream.subarray(0, splitPoint);
    const audioPes1 = fullAudioStream.subarray(splitPoint);

    const frameDur90k = Math.round((1024 * 90_000) / 44_100); // 2090
    const tsPackets: Uint8Array[] = [
      makePatPacket(pmtPid),
      makePmtPacket(pmtPid, videoPid, audioPid),
      makeTsPacket(audioPid, true, makePesPacket(0xc0, 90_000, null, audioPes0), 0),
      makeTsPacket(audioPid, true, makePesPacket(0xc0, 90_000 + frameDur90k * 2, null, audioPes1), 1),
    ];

    const seg = new Uint8Array(tsPackets.reduce((s, p) => s + p.byteLength, 0));
    let off = 0;
    for (const p of tsPackets) {
      seg.set(p, off);
      off += p.byteLength;
    }

    const demuxer = new TsDemuxer();
    demuxer.appendSegment(seg);
    const demuxed = demuxer.finish();

    expect(demuxed.audio).toBeDefined();
    expect(demuxed.audio?.sampleRate).toBe(44100);
    expect(demuxed.audio?.samples).toHaveLength(3);
    expect(demuxed.audio!.samples[0].data).toEqual(payloads[0]);
    expect(demuxed.audio!.samples[1].data).toEqual(payloads[1]);
    expect(demuxed.audio!.samples[2].data).toEqual(payloads[2]);
    // Contiguous timeline without dropped-frame gap
    expect(demuxed.audio!.samples[1].pts - demuxed.audio!.samples[0].pts).toBeCloseTo(frameDur90k, -1);
    expect(demuxed.audio!.samples[2].pts - demuxed.audio!.samples[1].pts).toBeCloseTo(frameDur90k, -1);
  });

  it('writes ISO 14496-15 High Profile extension bytes in avcC for profile_idc 100', async () => {
    // High Profile (0x64) 1920x1080 4:2:0 8-bit SPS
    const highSps = new Uint8Array([
      0x67, 0x64, 0x00, 0x28, 0xac, 0xd9, 0x40, 0x78, 0x02, 0x27, 0xe5, 0xc0, 0x5a, 0x80, 0x80,
      0x80, 0xa0, 0x00, 0x00, 0x7d, 0x20, 0x00, 0x1d, 0x4c, 0x01, 0xe3, 0x06, 0x32, 0xc0,
    ]);
    const highPps = new Uint8Array([0x68, 0xea, 0xe3, 0xf2, 0xc0]);
    const idrSample = new Uint8Array([0x00, 0x00, 0x00, 0x05, 0x65, 0x88, 0x84, 0x21, 0xa0]);

    const sink = new MemorySeekableSink(4096);
    const muxer = new StreamingMp4Muxer(sink);
    await muxer.appendVideoTrack({
      codec: 'avc1',
      timescale: 90_000,
      width: 1920,
      height: 1080,
      sps: [highSps],
      pps: [highPps],
      samples: [{ data: idrSample, dts: 0, pts: 0, isKeyframe: true }],
    });
    await muxer.finalize();

    const bytes = sink.toUint8Array();
    const avccIdx = new TextDecoder('latin1').decode(bytes).indexOf('avcC');
    expect(avccIdx).toBeGreaterThan(0);

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const avccSize = view.getUint32(avccIdx - 4, false);
    const avccPayload = bytes.subarray(avccIdx + 4, avccIdx - 4 + avccSize);

    // 6 header + 2 + 29 SPS + 1 + 2 + 5 PPS + 4 High Profile ext (fd f8 f8 00) = 49 bytes
    expect(avccPayload.byteLength).toBe(49);
    expect(Array.from(avccPayload.subarray(avccPayload.byteLength - 4))).toEqual([
      0xfd, 0xf8, 0xf8, 0x00,
    ]);
  });

  it('resolves relative variant and segment URIs against redirected response URLs and registers variant hosts early', async () => {
    const masterM3u8 = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
      '720p/video.m3u8',
    ].join('\n');

    const mediaM3u8 = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:4.0,',
      'seg0.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const seg0 = buildSyntheticTsSegment(0, true);
    const registeredHosts: string[] = [];

    const makeRedirectedResponse = (body: BodyInit, finalUrl: string): Response => {
      const resp = new Response(body, { status: 200 });
      Object.defineProperty(resp, 'url', { value: finalUrl });
      return resp;
    };

    const fetcher = async (url: string): Promise<Response> => {
      if (url === 'https://entry.test/play/123.m3u8') {
        return makeRedirectedResponse(masterM3u8, 'https://cdn-edge.test/videos/123/master.m3u8');
      }
      if (url === 'https://cdn-edge.test/videos/123/720p/video.m3u8') {
        expect(registeredHosts).toContain('cdn-edge.test');
        return makeRedirectedResponse(mediaM3u8, 'https://media-node.test/hls/123/720p/index.m3u8');
      }
      if (url === 'https://media-node.test/hls/123/720p/seg0.ts') {
        expect(registeredHosts).toContain('media-node.test');
        return new Response(seg0.slice().buffer, { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    };

    const sink = new MemorySeekableSink(4096);
    const result = await downloadAndMuxHlsToSink({
      playlistUrl: 'https://entry.test/play/123.m3u8',
      fetcher,
      sink,
      onSegmentHosts: (hosts) => {
        registeredHosts.push(...hosts);
      },
    });

    expect(result.segmentCount).toBe(1);
    expect(result.totalBytes).toBeGreaterThan(0);
  });

  it('fails fast without retrying on HTTP 404 and includes phase and failed URL in error message', async () => {
    let attempts = 0;
    const fetcher = async (url: string): Promise<Response> => {
      attempts++;
      const resp = new Response('Not Found', { status: 404, statusText: 'Not Found' });
      Object.defineProperty(resp, 'url', { value: url });
      return resp;
    };

    const sink = new MemorySeekableSink(4096);
    await expect(
      downloadAndMuxHlsToSink({
        playlistUrl: 'https://cdn.test/missing/playlist.m3u8',
        maxRetries: 3,
        fetcher,
        sink,
      })
    ).rejects.toThrow(/主播放清單：HTTP 404.*cdn\.test\/missing\/playlist\.m3u8/);

    expect(attempts).toBe(1);
  });

  it('skips isolated HTTP 404 segments with discontinuity and completes MP4 remux', async () => {
    const mediaM3u8 = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:4',
      '#EXTINF:4.0,',
      'seg0.ts',
      '#EXTINF:4.0,',
      'seg1.ts',
      '#EXTINF:4.0,',
      'seg2-missing.ts',
      '#EXTINF:4.0,',
      'seg3.ts',
      '#EXTINF:4.0,',
      'seg4.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const segMap: Record<string, Uint8Array> = {
      'https://cdn.test/seg0.ts': buildSyntheticTsSegment(0, true),
      'https://cdn.test/seg1.ts': buildSyntheticTsSegment(6000, true),
      'https://cdn.test/seg3.ts': buildSyntheticTsSegment(18000, true),
      'https://cdn.test/seg4.ts': buildSyntheticTsSegment(24000, true),
    };

    const fetcher = async (url: string): Promise<Response> => {
      if (url === 'https://cdn.test/list.m3u8') {
        return new Response(mediaM3u8, { status: 200 });
      }
      const data = segMap[url];
      if (data) return new Response(data.slice().buffer, { status: 200 });
      return new Response('Not Found', { status: 404 });
    };

    const sink = new MemorySeekableSink(4096);
    const result = await downloadAndMuxHlsToSink({
      playlistUrl: 'https://cdn.test/list.m3u8',
      concurrency: 2,
      fetcher,
      sink,
    });

    expect(result.segmentCount).toBe(5);
    expect(result.skippedSegments).toBe(1);
    expect(result.totalBytes).toBeGreaterThan(0);
    expect(readTopLevelBoxTypes(sink.toUint8Array())).toEqual(['ftyp', 'free', 'mdat', 'moov']);
  });

  it('refreshes media playlist on HTTP 404/403 when server issues updated signed segment URLs', async () => {
    let playlistFetchCount = 0;
    const seg0 = buildSyntheticTsSegment(0, true);
    const seg1 = buildSyntheticTsSegment(6000, true);

    const fetcher = async (url: string): Promise<Response> => {
      if (url === 'https://cdn.test/signed.m3u8') {
        playlistFetchCount++;
        const token = playlistFetchCount === 1 ? 'expired' : 'fresh';
        const body = [
          '#EXTM3U',
          '#EXT-X-TARGETDURATION:4',
          '#EXTINF:4.0,',
          `seg0.ts?sig=${token}`,
          '#EXTINF:4.0,',
          `seg1.ts?sig=${token}`,
          '#EXT-X-ENDLIST',
        ].join('\n');
        return new Response(body, { status: 200 });
      }
      if (url === 'https://cdn.test/seg0.ts?sig=expired') {
        return new Response(seg0.slice().buffer, { status: 200 });
      }
      if (url === 'https://cdn.test/seg1.ts?sig=expired') {
        return new Response('Not Found', { status: 404 });
      }
      if (url === 'https://cdn.test/seg1.ts?sig=fresh') {
        return new Response(seg1.slice().buffer, { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    };

    const sink = new MemorySeekableSink(4096);
    const result = await downloadAndMuxHlsToSink({
      playlistUrl: 'https://cdn.test/signed.m3u8',
      concurrency: 1,
      fetcher,
      sink,
    });

    expect(playlistFetchCount).toBe(2);
    expect(result.segmentCount).toBe(2);
    expect(result.skippedSegments).toBeUndefined();
    expect(result.totalBytes).toBeGreaterThan(0);
  });
});
