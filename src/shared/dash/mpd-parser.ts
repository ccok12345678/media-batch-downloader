/**
 * MPEG-DASH (ISO/IEC 23009-1) MPD manifest parser.
 *
 * Pure, dependency-free (no DOMParser) so it works in the side panel, service
 * worker and unit tests alike. Produces a normalized period / adaptation set /
 * representation tree plus helpers to expand a representation's segment
 * addressing (SegmentTemplate, SegmentList, SegmentBase) into concrete
 * segment URLs and byte ranges.
 */

import type { HlsByteRange, HlsMapInfo } from '../hls/m3u8-parser';

// ---------------------------------------------------------------------------
// Minimal XML tree parser
// ---------------------------------------------------------------------------

export interface XmlNode {
  /** Local element name with any namespace prefix stripped (e.g. `cenc:pssh` -> `pssh`) */
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, ent: string) => {
    const lower = ent.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    const code = lower.startsWith('#x') ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : match;
  });
}

function localName(qname: string): string {
  const idx = qname.indexOf(':');
  return idx >= 0 ? qname.slice(idx + 1) : qname;
}

const ATTR_REGEX = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let i = 0;
  const len = xml.length;

  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      stack[stack.length - 1].text += decodeXmlEntities(xml.slice(i));
      break;
    }
    if (lt > i) {
      stack[stack.length - 1].text += decodeXmlEntities(xml.slice(i, lt));
    }

    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const content = xml.slice(lt + 9, end === -1 ? len : end);
      stack[stack.length - 1].text += content;
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      // DOCTYPE or other declaration (no internal subset support needed for MPD)
      const end = xml.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Find tag end while respecting quoted attribute values
    let j = lt + 1;
    let quote: string | null = null;
    while (j < len) {
      const ch = xml[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    const tagBody = xml.slice(lt + 1, j);
    i = j + 1;

    if (tagBody.startsWith('/')) {
      const closeName = localName(tagBody.slice(1).trim());
      // Pop until matching element (tolerates minor malformation)
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === closeName) {
          stack.length = k;
          break;
        }
      }
      continue;
    }

    const selfClosing = tagBody.endsWith('/');
    const inner = selfClosing ? tagBody.slice(0, -1) : tagBody;
    const nameMatch = /^\s*([^\s/>]+)/.exec(inner);
    if (!nameMatch) continue;

    const node: XmlNode = {
      name: localName(nameMatch[1]),
      attrs: {},
      children: [],
      text: '',
    };
    const attrSrc = inner.slice(nameMatch[0].length);
    ATTR_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ATTR_REGEX.exec(attrSrc)) !== null) {
      const key = m[1];
      if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
      node.attrs[localName(key)] = decodeXmlEntities(m[2] ?? m[3] ?? '');
    }

    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }

  return root;
}

function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
  return node?.children.find((c) => c.name === name);
}

function childrenOf(node: XmlNode | undefined, name: string): XmlNode[] {
  return node ? node.children.filter((c) => c.name === name) : [];
}

// ---------------------------------------------------------------------------
// Value helpers
// ---------------------------------------------------------------------------

const ISO_DURATION_REGEX =
  /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i;

/** Parses an ISO 8601 duration (e.g. `PT1H2M3.5S`) into seconds. */
export function parseIsoDuration(raw?: string): number | undefined {
  if (!raw) return undefined;
  const m = ISO_DURATION_REGEX.exec(raw.trim());
  if (!m) return undefined;
  const n = (idx: number) => (m[idx] ? parseFloat(m[idx]) : 0);
  return (
    n(1) * 365 * 86400 +
    n(2) * 30 * 86400 +
    n(3) * 7 * 86400 +
    n(4) * 86400 +
    n(5) * 3600 +
    n(6) * 60 +
    n(7)
  );
}

function parseIntAttr(raw?: string): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const v = Number(raw);
  return Number.isFinite(v) ? v : undefined;
}

/** Parses a DASH byte range `start-end` (inclusive) into an HLS-style {offset, length}. */
export function parseByteRange(raw?: string): HlsByteRange | undefined {
  if (!raw) return undefined;
  const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(raw);
  if (!m) return undefined;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return { offset: start, length: end - start + 1 };
}

function parseFrameRate(raw?: string): number | undefined {
  if (!raw) return undefined;
  const [num, den] = raw.split('/');
  const n = Number(num);
  const d = den !== undefined ? Number(den) : 1;
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return undefined;
  return Math.round((n / d) * 1000) / 1000;
}

function resolveUrl(ref: string, base: string): string {
  try {
    return new URL(ref.trim(), base).href;
  } catch {
    return ref.trim();
  }
}

function resolveBaseUrl(node: XmlNode | undefined, parentBase: string): string {
  const baseNode = child(node, 'BaseURL');
  const text = baseNode?.text.trim();
  return text ? resolveUrl(text, parentBase) : parentBase;
}

/**
 * Substitutes DASH SegmentTemplate identifiers ($RepresentationID$, $Number$,
 * $Time$, $Bandwidth$, $SubNumber$ with optional printf width such as %05d,
 * and the `$$` escape).
 */
export function fillSegmentTemplate(
  template: string,
  values: { representationId: string; number?: number; time?: number; bandwidth?: number }
): string {
  return template.replace(
    /\$\$|\$(RepresentationID|Number|Bandwidth|Time|SubNumber)(?:%0?(\d+)([diuxXo]))?\$/g,
    (match, ident: string | undefined, width: string | undefined, fmt: string | undefined) => {
      if (match === '$$') return '$';
      let value: string;
      switch (ident) {
        case 'RepresentationID':
          return values.representationId;
        case 'Number':
          if (values.number === undefined) return match;
          value = String(values.number);
          break;
        case 'Time':
          if (values.time === undefined) return match;
          value = String(values.time);
          break;
        case 'Bandwidth':
          if (values.bandwidth === undefined) return match;
          value = String(values.bandwidth);
          break;
        default:
          return match;
      }
      const numeric = Number(value);
      if (fmt === 'x') value = numeric.toString(16);
      else if (fmt === 'X') value = numeric.toString(16).toUpperCase();
      else if (fmt === 'o') value = numeric.toString(8);
      if (width) value = value.padStart(Number(width), '0');
      return value;
    }
  );
}

export type DashContainerFormat = 'mp4' | 'webm';

export function formatDashVariantLabel(
  width: number | undefined,
  height: number | undefined,
  bandwidth: number,
  codecs?: string,
  container?: DashContainerFormat
): string {
  const parts: string[] = [];
  if (height && height > 0) parts.push(`${height}p`);
  else if (width && width > 0) parts.push(`${width}w`);
  if (bandwidth > 0) {
    parts.push(
      bandwidth >= 1_000_000
        ? `${(bandwidth / 1_000_000).toFixed(1)} Mbps`
        : `${Math.round(bandwidth / 1000)} kbps`
    );
  }
  const codec = codecs?.split(',')[0]?.split('.')[0]?.trim();
  if (codec) parts.push(codec);
  if (container === 'webm') parts.push('WebM');
  return parts.join(' · ') || '預設畫質';
}

// ---------------------------------------------------------------------------
// MPD model
// ---------------------------------------------------------------------------

export type DashTrackKind = 'video' | 'audio';

export interface DashTimelineEntry {
  t?: number;
  d: number;
  r: number;
}

interface SegmentTemplateInfo {
  media?: string;
  initialization?: string;
  timescale: number;
  duration?: number;
  startNumber: number;
  endNumber?: number;
  presentationTimeOffset: number;
  timeline?: DashTimelineEntry[];
}

interface SegmentListInfo {
  timescale: number;
  duration?: number;
  initialization?: { sourceURL?: string; range?: HlsByteRange };
  segments: Array<{ media?: string; mediaRange?: HlsByteRange }>;
  timeline?: DashTimelineEntry[];
}

interface SegmentBaseInfo {
  timescale: number;
  indexRange?: HlsByteRange;
  initialization?: { sourceURL?: string; range?: HlsByteRange };
}

export type DashSegmentAddressing =
  | { type: 'template'; baseUrl: string; template: SegmentTemplateInfo }
  | { type: 'list'; baseUrl: string; list: SegmentListInfo }
  | { type: 'base'; baseUrl: string; base: SegmentBaseInfo };

export interface DashRepresentation {
  id: string;
  kind: DashTrackKind;
  container: DashContainerFormat;
  bandwidth: number;
  width?: number;
  height?: number;
  frameRate?: number;
  codecs?: string;
  mimeType?: string;
  lang?: string;
  label: string;
  hasDrm: boolean;
  addressing: DashSegmentAddressing;
}

export interface DashAdaptationSet {
  kind: DashTrackKind;
  mimeType?: string;
  lang?: string;
  isMain: boolean;
  representations: DashRepresentation[];
}

export interface DashPeriod {
  index: number;
  id?: string;
  start: number;
  duration?: number;
  adaptationSets: DashAdaptationSet[];
}

export interface ParsedMpd {
  url: string;
  isLive: boolean;
  durationSec?: number;
  periods: DashPeriod[];
  /** Video representations of the primary period, highest quality first */
  videoRepresentations: DashRepresentation[];
  /** Audio representations of the primary period, highest bandwidth first */
  audioRepresentations: DashRepresentation[];
  hasDrm: boolean;
  drmReason?: string;
  /** Set when the manifest only contains formats this downloader cannot remux */
  unsupportedReason?: string;
}

const VIDEO_CODEC_PREFIXES = [
  'avc1',
  'avc3',
  'hvc1',
  'hev1',
  'av01',
  'vp09',
  'vp08',
  'vp9',
  'vp8',
  'dvh1',
  'dvhe',
];
const AUDIO_CODEC_PREFIXES = [
  'mp4a',
  'ac-3',
  'ec-3',
  'opus',
  'vorbis',
  'flac',
  'ac-4',
  'dtsc',
  'dtse',
];

function classifyKind(
  contentType?: string,
  mimeType?: string,
  codecs?: string
): DashTrackKind | 'other' {
  const ct = contentType?.toLowerCase();
  if (ct === 'video' || ct === 'audio') return ct;
  if (ct === 'text' || ct === 'image' || ct === 'application') return 'other';

  const mt = mimeType?.toLowerCase() ?? '';
  if (mt.startsWith('video/')) return 'video';
  if (mt.startsWith('audio/')) return 'audio';
  if (mt.startsWith('text/') || mt.startsWith('image/') || mt.startsWith('application/')) return 'other';

  const cs = (codecs ?? '').toLowerCase().split(',').map((c) => c.trim());
  if (cs.some((c) => VIDEO_CODEC_PREFIXES.some((p) => c.startsWith(p)))) return 'video';
  if (cs.some((c) => AUDIO_CODEC_PREFIXES.some((p) => c.startsWith(p)))) return 'audio';
  return 'other';
}

function detectContainerFormat(
  mimeType?: string,
  codecs?: string
): DashContainerFormat | 'unsupported' {
  if (mimeType) {
    if (/mp4/i.test(mimeType)) return 'mp4';
    if (/webm|matroska/i.test(mimeType)) return 'webm';
    return 'unsupported';
  }
  if (codecs && /\b(vp8|vorbis)\b/i.test(codecs)) {
    return 'webm';
  }
  return 'mp4'; // assume ISO-BMFF when unspecified
}

function parseTimeline(node: XmlNode | undefined): DashTimelineEntry[] | undefined {
  const tl = child(node, 'SegmentTimeline');
  if (!tl) return undefined;
  const entries: DashTimelineEntry[] = [];
  for (const s of childrenOf(tl, 'S')) {
    const d = parseIntAttr(s.attrs.d);
    if (!d || d <= 0) continue;
    entries.push({ t: parseIntAttr(s.attrs.t), d, r: parseIntAttr(s.attrs.r) ?? 0 });
  }
  return entries;
}

/** Merges SegmentTemplate attributes from outer (Period/AdaptationSet) to inner (Representation). */
function mergeTemplate(nodes: Array<XmlNode | undefined>): SegmentTemplateInfo | undefined {
  const present = nodes.filter((n): n is XmlNode => Boolean(n));
  if (present.length === 0) return undefined;
  const attrs: Record<string, string> = {};
  let timeline: DashTimelineEntry[] | undefined;
  let initChildSource: string | undefined;
  for (const n of present) {
    Object.assign(attrs, n.attrs);
    const tl = parseTimeline(n);
    if (tl) timeline = tl;
    const initEl = child(n, 'Initialization');
    if (initEl?.attrs.sourceURL) initChildSource = initEl.attrs.sourceURL;
  }
  return {
    media: attrs.media,
    initialization: attrs.initialization ?? initChildSource,
    timescale: parseIntAttr(attrs.timescale) || 1,
    duration: parseIntAttr(attrs.duration),
    startNumber: parseIntAttr(attrs.startNumber) ?? 1,
    endNumber: parseIntAttr(attrs.endNumber),
    presentationTimeOffset: parseIntAttr(attrs.presentationTimeOffset) ?? 0,
    timeline,
  };
}

function parseInitializationElement(
  node: XmlNode | undefined
): { sourceURL?: string; range?: HlsByteRange } | undefined {
  const init = child(node, 'Initialization');
  if (!init) return undefined;
  return { sourceURL: init.attrs.sourceURL, range: parseByteRange(init.attrs.range) };
}

function mergeList(nodes: Array<XmlNode | undefined>): SegmentListInfo | undefined {
  const present = nodes.filter((n): n is XmlNode => Boolean(n));
  if (present.length === 0) return undefined;
  const attrs: Record<string, string> = {};
  let initialization: SegmentListInfo['initialization'];
  let segments: SegmentListInfo['segments'] = [];
  let timeline: DashTimelineEntry[] | undefined;
  for (const n of present) {
    Object.assign(attrs, n.attrs);
    const init = parseInitializationElement(n);
    if (init) initialization = init;
    const urls = childrenOf(n, 'SegmentURL');
    if (urls.length > 0) {
      segments = urls.map((u) => ({ media: u.attrs.media, mediaRange: parseByteRange(u.attrs.mediaRange) }));
    }
    const tl = parseTimeline(n);
    if (tl) timeline = tl;
  }
  return {
    timescale: parseIntAttr(attrs.timescale) || 1,
    duration: parseIntAttr(attrs.duration),
    initialization,
    segments,
    timeline,
  };
}

function mergeBase(nodes: Array<XmlNode | undefined>): SegmentBaseInfo | undefined {
  const present = nodes.filter((n): n is XmlNode => Boolean(n));
  if (present.length === 0) return undefined;
  const attrs: Record<string, string> = {};
  let initialization: SegmentBaseInfo['initialization'];
  for (const n of present) {
    Object.assign(attrs, n.attrs);
    const init = parseInitializationElement(n);
    if (init) initialization = init;
  }
  return {
    timescale: parseIntAttr(attrs.timescale) || 1,
    indexRange: parseByteRange(attrs.indexRange),
    initialization,
  };
}

function hasContentProtection(...nodes: Array<XmlNode | undefined>): boolean {
  return nodes.some((n) => childrenOf(n, 'ContentProtection').length > 0);
}

function sortVideoReps(reps: DashRepresentation[]): DashRepresentation[] {
  return [...reps].sort((a, b) => {
    const areaA = (a.width ?? 0) * (a.height ?? 0);
    const areaB = (b.width ?? 0) * (b.height ?? 0);
    if (areaB !== areaA) return areaB - areaA;
    if (b.bandwidth !== a.bandwidth) return b.bandwidth - a.bandwidth;
    // Prefer MP4 over WebM only when resolution and bandwidth are identical
    return Number(a.container === 'webm') - Number(b.container === 'webm');
  });
}

export function parseMpd(text: string, manifestUrl: string): ParsedMpd {
  const doc = parseXml(text);
  const mpd = child(doc, 'MPD');
  if (!mpd) {
    throw new Error('無效的 DASH MPD 清單（找不到 <MPD> 根節點）');
  }

  const isLive = (mpd.attrs.type ?? 'static').toLowerCase() === 'dynamic';
  const mpdDuration = parseIsoDuration(mpd.attrs.mediaPresentationDuration);
  const mpdBase = resolveBaseUrl(mpd, manifestUrl);

  const periodNodes = childrenOf(mpd, 'Period');
  const periods: DashPeriod[] = [];
  let unsupportedFormats = 0;
  let supportedFormats = 0;

  let runningStart = 0;
  periodNodes.forEach((pNode, pIdx) => {
    const start = parseIsoDuration(pNode.attrs.start) ?? runningStart;
    let duration = parseIsoDuration(pNode.attrs.duration);
    if (duration === undefined) {
      const nextStart = parseIsoDuration(periodNodes[pIdx + 1]?.attrs.start);
      if (nextStart !== undefined) duration = nextStart - start;
      else if (pIdx === periodNodes.length - 1 && mpdDuration !== undefined) duration = mpdDuration - start;
    }
    runningStart = start + (duration ?? 0);

    const periodBase = resolveBaseUrl(pNode, mpdBase);
    const period: DashPeriod = { index: pIdx, id: pNode.attrs.id, start, duration, adaptationSets: [] };

    for (const asNode of childrenOf(pNode, 'AdaptationSet')) {
      const asBase = resolveBaseUrl(asNode, periodBase);
      const asMime = asNode.attrs.mimeType;
      const asCodecs = asNode.attrs.codecs;
      const roles = childrenOf(asNode, 'Role').map((r) => (r.attrs.value ?? '').toLowerCase());
      const asDrm = hasContentProtection(asNode);
      const reps: DashRepresentation[] = [];
      let asKind: DashTrackKind | undefined;

      for (const rNode of childrenOf(asNode, 'Representation')) {
        const mimeType = rNode.attrs.mimeType ?? asMime;
        const codecs = rNode.attrs.codecs ?? asCodecs;
        const kind = classifyKind(rNode.attrs.contentType ?? asNode.attrs.contentType, mimeType, codecs);
        if (kind === 'other') continue;
        const container = detectContainerFormat(mimeType, codecs);
        if (container === 'unsupported') {
          unsupportedFormats++;
          continue;
        }
        supportedFormats++;
        asKind = asKind ?? kind;

        const repBase = resolveBaseUrl(rNode, asBase);
        const id = rNode.attrs.id ?? `${pIdx}-${reps.length}`;
        const bandwidth = parseIntAttr(rNode.attrs.bandwidth) ?? 0;
        const width = parseIntAttr(rNode.attrs.width ?? asNode.attrs.width);
        const height = parseIntAttr(rNode.attrs.height ?? asNode.attrs.height);

        let addressing: DashSegmentAddressing;
        const template = mergeTemplate([
          child(pNode, 'SegmentTemplate'),
          child(asNode, 'SegmentTemplate'),
          child(rNode, 'SegmentTemplate'),
        ]);
        const list = mergeList([
          child(pNode, 'SegmentList'),
          child(asNode, 'SegmentList'),
          child(rNode, 'SegmentList'),
        ]);
        if (template && template.media) {
          addressing = { type: 'template', baseUrl: repBase, template };
        } else if (list && list.segments.length > 0) {
          addressing = { type: 'list', baseUrl: repBase, list };
        } else {
          const base = mergeBase([
            child(pNode, 'SegmentBase'),
            child(asNode, 'SegmentBase'),
            child(rNode, 'SegmentBase'),
          ]) ?? { timescale: 1 };
          addressing = { type: 'base', baseUrl: repBase, base };
        }

        reps.push({
          id,
          kind,
          container,
          bandwidth,
          width,
          height,
          frameRate: parseFrameRate(rNode.attrs.frameRate ?? asNode.attrs.frameRate),
          codecs,
          mimeType,
          lang: asNode.attrs.lang,
          label:
            kind === 'video'
              ? formatDashVariantLabel(width, height, bandwidth, codecs, container)
              : formatDashVariantLabel(undefined, undefined, bandwidth, codecs, container),
          hasDrm: asDrm || hasContentProtection(rNode),
          addressing,
        });
      }

      if (reps.length > 0 && asKind) {
        period.adaptationSets.push({
          kind: asKind,
          mimeType: asMime,
          lang: asNode.attrs.lang,
          isMain: roles.includes('main'),
          representations: reps,
        });
      }
    }

    periods.push(period);
  });

  const primary = periods.find((p) => p.adaptationSets.some((a) => a.kind === 'video')) ?? periods[0];
  const videoReps = sortVideoReps(
    (primary?.adaptationSets ?? []).filter((a) => a.kind === 'video').flatMap((a) => a.representations)
  );
  const audioReps = (primary?.adaptationSets ?? [])
    .filter((a) => a.kind === 'audio')
    .flatMap((a) => a.representations)
    .sort((a, b) => b.bandwidth - a.bandwidth);

  const candidates = videoReps.length > 0 ? videoReps : audioReps;
  const hasDrm = candidates.length > 0 && candidates.every((r) => r.hasDrm);

  let unsupportedReason: string | undefined;
  if (supportedFormats === 0) {
    unsupportedReason =
      unsupportedFormats > 0
        ? '此 DASH 串流僅提供目前不支援的封裝格式，暫不支援合併下載'
        : 'DASH 清單中沒有可下載的影音軌';
  }

  return {
    url: manifestUrl,
    isLive,
    durationSec: mpdDuration ?? (periods.length > 0 ? runningStart || undefined : undefined),
    periods,
    videoRepresentations: videoReps,
    audioRepresentations: audioReps,
    hasDrm,
    drmReason: hasDrm ? '此 DASH 串流宣告使用 DRM（ContentProtection）加密，無法下載' : undefined,
    unsupportedReason,
  };
}

// ---------------------------------------------------------------------------
// Segment expansion
// ---------------------------------------------------------------------------

export interface DashSegmentRef {
  uri: string;
  byteRange?: HlsByteRange;
  /** Seconds */
  duration: number;
}

export interface ExpandedDashSegments {
  init?: HlsMapInfo;
  segments: DashSegmentRef[];
  /** Present when segment offsets must be read from a `sidx` box (SegmentBase addressing) */
  sidx?: { url: string; indexRange: HlsByteRange };
}

const MAX_SEGMENTS_PER_TRACK = 200_000;

function expandTimeline(
  timeline: DashTimelineEntry[],
  timescale: number,
  periodDurationSec: number | undefined,
  presentationTimeOffset: number
): Array<{ time: number; duration: number }> {
  const out: Array<{ time: number; duration: number }> = [];
  let time = 0;
  const periodEnd =
    periodDurationSec !== undefined ? presentationTimeOffset + periodDurationSec * timescale : undefined;

  for (let i = 0; i < timeline.length; i++) {
    const s = timeline[i];
    if (s.t !== undefined) time = s.t;
    let repeat = s.r;
    if (repeat < 0) {
      const nextT = timeline[i + 1]?.t;
      const end = nextT ?? periodEnd;
      repeat = end !== undefined ? Math.max(0, Math.ceil((end - time) / s.d) - 1) : 0;
    }
    for (let k = 0; k <= repeat; k++) {
      out.push({ time, duration: s.d });
      time += s.d;
      if (out.length > MAX_SEGMENTS_PER_TRACK) {
        throw new Error('DASH 分片數量異常（超過上限），無法下載');
      }
    }
  }
  return out;
}

/**
 * Expands a representation's addressing scheme into concrete segment URLs/ranges.
 * SegmentBase representations return a `sidx` descriptor that the caller must
 * fetch and resolve with {@link parseSidx}.
 */
export function expandRepresentationSegments(
  rep: DashRepresentation,
  periodDurationSec: number | undefined
): ExpandedDashSegments {
  const a = rep.addressing;

  if (a.type === 'template') {
    const t = a.template;
    const fill = (tpl: string, number?: number, time?: number) =>
      resolveUrl(
        fillSegmentTemplate(tpl, { representationId: rep.id, bandwidth: rep.bandwidth, number, time }),
        a.baseUrl
      );

    const init: HlsMapInfo | undefined = t.initialization ? { uri: fill(t.initialization) } : undefined;
    const segments: DashSegmentRef[] = [];

    if (t.timeline && t.timeline.length > 0) {
      const entries = expandTimeline(t.timeline, t.timescale, periodDurationSec, t.presentationTimeOffset);
      entries.forEach((e, idx) => {
        segments.push({
          uri: fill(t.media!, t.startNumber + idx, e.time),
          duration: e.duration / t.timescale,
        });
      });
    } else if (t.duration && t.duration > 0) {
      let count: number;
      if (t.endNumber !== undefined) {
        count = t.endNumber - t.startNumber + 1;
      } else if (periodDurationSec !== undefined && periodDurationSec > 0) {
        count = Math.ceil((periodDurationSec * t.timescale) / t.duration - 1e-9);
      } else {
        throw new Error('DASH 清單缺少影片總長度，無法計算分片數量');
      }
      if (count > MAX_SEGMENTS_PER_TRACK) {
        throw new Error('DASH 分片數量異常（超過上限），無法下載');
      }
      const segDur = t.duration / t.timescale;
      for (let idx = 0; idx < count; idx++) {
        const number = t.startNumber + idx;
        const time = t.presentationTimeOffset + idx * t.duration;
        let duration = segDur;
        if (idx === count - 1 && periodDurationSec !== undefined) {
          const remaining = periodDurationSec - segDur * idx;
          if (remaining > 0 && remaining < segDur) duration = remaining;
        }
        segments.push({ uri: fill(t.media!, number, time), duration });
      }
    } else if (t.media) {
      // Single-segment template (no $Number$/$Time$)
      segments.push({ uri: fill(t.media), duration: periodDurationSec ?? 0 });
    }

    return { init, segments };
  }

  if (a.type === 'list') {
    const l = a.list;
    const init: HlsMapInfo | undefined = l.initialization
      ? {
          uri: l.initialization.sourceURL ? resolveUrl(l.initialization.sourceURL, a.baseUrl) : a.baseUrl,
          byteRange: l.initialization.range,
        }
      : undefined;
    const timelineDurations = l.timeline
      ? expandTimeline(l.timeline, l.timescale, periodDurationSec, 0).map((e) => e.duration / l.timescale)
      : undefined;
    const fallbackDur =
      l.duration && l.duration > 0
        ? l.duration / l.timescale
        : periodDurationSec && l.segments.length > 0
          ? periodDurationSec / l.segments.length
          : 0;
    const segments = l.segments.map((s, idx) => ({
      uri: s.media ? resolveUrl(s.media, a.baseUrl) : a.baseUrl,
      byteRange: s.mediaRange,
      duration: timelineDurations?.[idx] ?? fallbackDur,
    }));
    return { init, segments };
  }

  // SegmentBase / bare BaseURL single-file representation
  const b = a.base;
  const initUri = b.initialization?.sourceURL ? resolveUrl(b.initialization.sourceURL, a.baseUrl) : a.baseUrl;
  const init: HlsMapInfo | undefined = b.initialization?.range
    ? { uri: initUri, byteRange: b.initialization.range }
    : b.initialization?.sourceURL
      ? { uri: initUri }
      : undefined;

  if (b.indexRange) {
    return { init, segments: [], sidx: { url: a.baseUrl, indexRange: b.indexRange } };
  }

  // No index: download the whole file as one segment (moov is parsed inline by the demuxer)
  return { init, segments: [{ uri: a.baseUrl, duration: periodDurationSec ?? 0 }] };
}

// ---------------------------------------------------------------------------
// sidx (Segment Index Box) parsing
// ---------------------------------------------------------------------------

export interface SidxReference {
  byteRange: HlsByteRange;
  duration: number;
}

/**
 * Parses a `sidx` box located at absolute file offset `boxFileOffset` and returns
 * absolute byte ranges for each referenced subsegment.
 */
export function parseSidx(data: Uint8Array, boxFileOffset: number): SidxReference[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let pos = 0;

  // Locate the sidx box (the index range may include leading boxes such as styp)
  while (pos + 8 <= data.byteLength) {
    let size = view.getUint32(pos, false);
    const type = String.fromCharCode(data[pos + 4], data[pos + 5], data[pos + 6], data[pos + 7]);
    let header = 8;
    if (size === 1 && pos + 16 <= data.byteLength) {
      size = Number(view.getBigUint64(pos + 8, false));
      header = 16;
    } else if (size === 0) {
      size = data.byteLength - pos;
    }
    if (size < header) break;

    if (type === 'sidx') {
      const boxEnd = pos + size;
      let p = pos + header;
      const version = data[p];
      p += 4; // version + flags
      p += 4; // reference_ID
      const timescale = view.getUint32(p, false) || 1;
      p += 4;
      let firstOffset: number;
      if (version === 0) {
        p += 4; // earliest_presentation_time
        firstOffset = view.getUint32(p, false);
        p += 4;
      } else {
        p += 8;
        firstOffset = Number(view.getBigUint64(p, false));
        p += 8;
      }
      p += 2; // reserved
      const refCount = view.getUint16(p, false);
      p += 2;

      const refs: SidxReference[] = [];
      let offset = boxFileOffset + boxEnd + firstOffset;
      for (let i = 0; i < refCount && p + 12 <= data.byteLength; i++) {
        const sizeWord = view.getUint32(p, false);
        const referencedSize = sizeWord & 0x7fffffff;
        const subDuration = view.getUint32(p + 4, false);
        p += 12;
        if (referencedSize > 0) {
          refs.push({ byteRange: { offset, length: referencedSize }, duration: subDuration / timescale });
        }
        offset += referencedSize;
      }
      return refs;
    }
    pos += size;
  }

  throw new Error('DASH 索引區段中找不到 sidx 資訊');
}
