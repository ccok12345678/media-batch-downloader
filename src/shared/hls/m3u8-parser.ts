export interface HlsByteRange {
  length: number;
  offset: number;
}

export interface HlsKeyInfo {
  method: string;
  uri?: string;
  iv?: string;
  keyFormat?: string;
  isDrm: boolean;
}

export interface HlsMapInfo {
  uri: string;
  byteRange?: HlsByteRange;
}

export interface HlsSegment {
  index: number;
  mediaSequence: number;
  uri: string;
  duration: number;
  byteRange?: HlsByteRange;
  key?: HlsKeyInfo;
  map?: HlsMapInfo;
  discontinuity: boolean;
}

export interface HlsAudioRendition {
  groupId: string;
  name: string;
  language?: string;
  uri?: string;
  isDefault: boolean;
  autoselect: boolean;
  channels?: string;
}

export interface HlsVariant {
  uri: string;
  bandwidth: number;
  averageBandwidth?: number;
  width?: number;
  height?: number;
  frameRate?: number;
  codecs?: string;
  audioGroupId?: string;
  audioUri?: string;
  /** Output container format for this variant (defaults to 'mp4') */
  container?: 'mp4' | 'webm';
  label: string;
}

export interface ParsedMasterPlaylist {
  kind: 'master';
  url: string;
  variants: HlsVariant[];
  audioRenditions: HlsAudioRendition[];
  hasDrm: boolean;
}

export interface ParsedMediaPlaylist {
  kind: 'media';
  url: string;
  segments: HlsSegment[];
  targetDuration: number;
  mediaSequence: number;
  totalDuration: number;
  isLive: boolean;
  hasDrm: boolean;
  drmReason?: string;
  isEncrypted: boolean;
}

export type ParsedM3u8 = ParsedMasterPlaylist | ParsedMediaPlaylist;

export function resolvePlaylistUrl(ref: string, baseUrl: string): string {
  const trimmed = ref.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return trimmed;
  }
}

/**
 * Parses RFC 8216 attribute-list strings such as:
 * BANDWIDTH=2500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",URI="sub/a,b.m3u8"
 */
export function parseAttributeList(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = raw.length;

  while (i < len) {
    while (i < len && (raw[i] === ' ' || raw[i] === ',' || raw[i] === '\t')) i++;
    if (i >= len) break;

    const eqIdx = raw.indexOf('=', i);
    if (eqIdx === -1) break;

    const key = raw.slice(i, eqIdx).trim().toUpperCase();
    i = eqIdx + 1;

    let value = '';
    if (i < len && raw[i] === '"') {
      i++; // skip opening quote
      const start = i;
      while (i < len && raw[i] !== '"') {
        if (raw[i] === '\\' && i + 1 < len) {
          i += 2;
        } else {
          i++;
        }
      }
      value = raw.slice(start, i);
      if (i < len && raw[i] === '"') i++; // skip closing quote
    } else {
      const start = i;
      while (i < len && raw[i] !== ',') i++;
      value = raw.slice(start, i).trim();
    }

    if (key) {
      attrs[key] = value;
    }
  }

  return attrs;
}

function parseByteRange(raw: string, previousEnd: number): HlsByteRange | undefined {
  const cleaned = raw.replace(/^"|"$/g, '').trim();
  const match = /^(\d+)(?:@(\d+))?$/.exec(cleaned);
  if (!match) return undefined;
  const length = Number(match[1]);
  const offset = match[2] !== undefined ? Number(match[2]) : previousEnd;
  if (!Number.isFinite(length) || length <= 0 || !Number.isFinite(offset) || offset < 0) {
    return undefined;
  }
  return { length, offset };
}

function isDrmKey(method: string, keyFormat?: string): boolean {
  const upperMethod = method.toUpperCase();
  if (upperMethod === 'NONE') return false;
  if (upperMethod !== 'AES-128') return true;
  if (keyFormat) {
    const lowerFmt = keyFormat.toLowerCase().trim();
    if (lowerFmt && lowerFmt !== 'identity') return true;
  }
  return false;
}

export function formatVariantLabel(
  width: number | undefined,
  height: number | undefined,
  bandwidth: number,
  codecs?: string,
  container?: 'mp4' | 'webm'
): string {
  const parts: string[] = [];
  if (height && height > 0) {
    parts.push(`${height}p`);
  } else if (width && width > 0) {
    parts.push(`${width}w`);
  }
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

function pickAudioUriForGroup(
  groupId: string | undefined,
  renditions: HlsAudioRendition[]
): string | undefined {
  if (!groupId) return undefined;
  const matching = renditions.filter((r) => r.groupId === groupId && Boolean(r.uri));
  if (matching.length === 0) return undefined;
  const def = matching.find((r) => r.isDefault);
  if (def?.uri) return def.uri;
  const auto = matching.find((r) => r.autoselect);
  if (auto?.uri) return auto.uri;
  return matching[0].uri;
}

export function parseM3u8(content: string, playlistUrl: string): ParsedM3u8 {
  const rawLines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  const lines = rawLines.map((l) => l.trim()).filter((l) => l.length > 0);

  const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'));

  if (isMaster) {
    const audioRenditions: HlsAudioRendition[] = [];
    const variants: HlsVariant[] = [];
    let hasDrm = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('#EXT-X-SESSION-KEY:')) {
        const attrs = parseAttributeList(line.slice('#EXT-X-SESSION-KEY:'.length));
        if (isDrmKey(attrs.METHOD || 'NONE', attrs.KEYFORMAT)) {
          hasDrm = true;
        }
      } else if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseAttributeList(line.slice('#EXT-X-MEDIA:'.length));
        if ((attrs.TYPE || '').toUpperCase() === 'AUDIO') {
          audioRenditions.push({
            groupId: attrs['GROUP-ID'] || '',
            name: attrs.NAME || attrs.LANGUAGE || 'Audio',
            language: attrs.LANGUAGE || undefined,
            uri: attrs.URI ? resolvePlaylistUrl(attrs.URI, playlistUrl) : undefined,
            isDefault: (attrs.DEFAULT || '').toUpperCase() === 'YES',
            autoselect: (attrs.AUTOSELECT || '').toUpperCase() === 'YES',
            channels: attrs.CHANNELS || undefined,
          });
        }
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

      const attrs = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));

      // Find next non-comment URI line
      let uriLine = '';
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].startsWith('#')) {
          uriLine = lines[j];
          i = j;
          break;
        }
      }
      if (!uriLine) continue;

      const resolvedUri = resolvePlaylistUrl(uriLine, playlistUrl);
      const bandwidth = Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || 0) || 0;
      const averageBandwidth = attrs['AVERAGE-BANDWIDTH']
        ? Number(attrs['AVERAGE-BANDWIDTH']) || undefined
        : undefined;

      let width: number | undefined;
      let height: number | undefined;
      if (attrs.RESOLUTION) {
        const resMatch = /^(\d+)x(\d+)$/i.exec(attrs.RESOLUTION);
        if (resMatch) {
          width = Number(resMatch[1]);
          height = Number(resMatch[2]);
        }
      }

      const frameRate = attrs['FRAME-RATE'] ? Number(attrs['FRAME-RATE']) || undefined : undefined;
      const audioGroupId = attrs.AUDIO || undefined;
      const audioUri = pickAudioUriForGroup(audioGroupId, audioRenditions);

      variants.push({
        uri: resolvedUri,
        bandwidth,
        averageBandwidth,
        width,
        height,
        frameRate,
        codecs: attrs.CODECS || undefined,
        audioGroupId,
        audioUri,
        label: formatVariantLabel(width, height, bandwidth),
      });
    }

    // Sort highest quality first (resolution area, then bandwidth)
    variants.sort((a, b) => {
      const areaA = (a.width ?? 0) * (a.height ?? 0);
      const areaB = (b.width ?? 0) * (b.height ?? 0);
      if (areaB !== areaA) return areaB - areaA;
      return b.bandwidth - a.bandwidth;
    });

    return {
      kind: 'master',
      url: playlistUrl,
      variants,
      audioRenditions,
      hasDrm,
    };
  }

  // Media playlist
  let mediaSequence = 0;
  let targetDuration = 0;
  let hasEndlist = false;
  let playlistType = '';
  let hasDrm = false;
  let drmReason: string | undefined;
  let isEncrypted = false;

  let currentKey: HlsKeyInfo | undefined;
  let currentMap: HlsMapInfo | undefined;
  let pendingDuration: number | null = null;
  let pendingByteRange: HlsByteRange | undefined;
  let pendingDiscontinuity = false;
  let lastByteRangeEnd = 0;

  const segments: HlsSegment[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const val = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim(), 10);
      if (Number.isFinite(val) && val >= 0) mediaSequence = val;
      continue;
    }

    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const val = parseFloat(line.slice('#EXT-X-TARGETDURATION:'.length).trim());
      if (Number.isFinite(val) && val > 0) targetDuration = val;
      continue;
    }

    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice('#EXT-X-PLAYLIST-TYPE:'.length).trim().toUpperCase();
      continue;
    }

    if (line === '#EXT-X-ENDLIST') {
      hasEndlist = true;
      continue;
    }

    if (line === '#EXT-X-DISCONTINUITY') {
      pendingDiscontinuity = true;
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      const keyFormat = attrs.KEYFORMAT;
      const drm = isDrmKey(method, keyFormat);

      if (drm) {
        hasDrm = true;
        drmReason = `偵測到受 DRM 保護的加密串流 (${method}${keyFormat ? ` / ${keyFormat}` : ''})，無法下載`;
      }

      if (method === 'NONE') {
        currentKey = undefined;
      } else {
        isEncrypted = true;
        currentKey = {
          method,
          uri: attrs.URI ? resolvePlaylistUrl(attrs.URI, playlistUrl) : undefined,
          iv: attrs.IV || undefined,
          keyFormat,
          isDrm: drm,
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        currentMap = {
          uri: resolvePlaylistUrl(attrs.URI, playlistUrl),
          byteRange: attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, 0) : undefined,
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const parsed = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), lastByteRangeEnd);
      if (parsed) {
        pendingByteRange = parsed;
        lastByteRangeEnd = parsed.offset + parsed.length;
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const rest = line.slice('#EXTINF:'.length);
      const commaIdx = rest.indexOf(',');
      const durStr = commaIdx >= 0 ? rest.slice(0, commaIdx) : rest;
      const dur = parseFloat(durStr.trim());
      pendingDuration = Number.isFinite(dur) && dur >= 0 ? dur : 0;
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    // Segment URI line
    const resolvedUri = resolvePlaylistUrl(line, playlistUrl);
    if (!resolvedUri) continue;

    const segIndex = segments.length;
    segments.push({
      index: segIndex,
      mediaSequence: mediaSequence + segIndex,
      uri: resolvedUri,
      duration: pendingDuration ?? targetDuration ?? 0,
      byteRange: pendingByteRange,
      key: currentKey ? { ...currentKey } : undefined,
      map: currentMap ? { ...currentMap } : undefined,
      discontinuity: pendingDiscontinuity,
    });

    pendingDuration = null;
    pendingByteRange = undefined;
    pendingDiscontinuity = false;
  }

  const totalDuration = segments.reduce((acc, s) => acc + s.duration, 0);
  const isLive = !hasEndlist && playlistType !== 'VOD';

  return {
    kind: 'media',
    url: playlistUrl,
    segments,
    targetDuration,
    mediaSequence,
    totalDuration,
    isLive,
    hasDrm,
    drmReason,
    isEncrypted,
  };
}
