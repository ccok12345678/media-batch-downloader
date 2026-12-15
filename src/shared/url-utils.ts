import type { MediaType } from './types';

export const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'avif',
  'svg',
  'bmp',
  'ico',
  'tif',
  'tiff',
  'jfif',
  'heic',
]);

export const VIDEO_EXTENSIONS = new Set([
  'mp4',
  'webm',
  'mov',
  'm4v',
  'ogv',
  'ogg',
  'avi',
  'mkv',
  'flv',
  'wmv',
]);

export const HLS_EXTENSIONS = new Set(['m3u8']);
export const DASH_EXTENSIONS = new Set(['mpd']);
export const STREAM_EXTENSIONS = new Set(['m3u8', 'mpd']);
export const RESTRICTED_STREAM_EXTENSIONS = new Set<string>();

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/tiff': 'tiff',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/ogg': 'ogv',
  'video/x-msvideo': 'avi',
  'video/x-matroska': 'mkv',
  'application/vnd.apple.mpegurl': 'm3u8',
  'application/x-mpegurl': 'm3u8',
  'audio/mpegurl': 'm3u8',
  'audio/x-mpegurl': 'm3u8',
  'application/mpegurl': 'm3u8',
  'application/dash+xml': 'mpd',
};

const UNSCANNABLE_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'edge://',
  'about:',
  'devtools://',
  'view-source:',
  'brave://',
  'opera://',
  'vivaldi://',
];

const UNSCANNABLE_HOSTS = new Set([
  'chrome.google.com',
  'chromewebstore.google.com',
]);

export function checkTabScannable(url?: string): { scannable: boolean; reason?: string } {
  if (!url) {
    return { scannable: false, reason: '無法取得分頁網址' };
  }
  const lowered = url.toLowerCase();
  for (const prefix of UNSCANNABLE_PREFIXES) {
    if (lowered.startsWith(prefix)) {
      return { scannable: false, reason: '瀏覽器系統頁不允許注入掃描腳本' };
    }
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'file:') {
      return { scannable: false, reason: `不支援的通訊協定 (${parsed.protocol})` };
    }
    if (
      UNSCANNABLE_HOSTS.has(parsed.hostname) &&
      (parsed.hostname === 'chromewebstore.google.com' || parsed.pathname.startsWith('/webstore'))
    ) {
      return { scannable: false, reason: 'Chrome Web Store 受瀏覽器保護，無法掃描' };
    }
    return { scannable: true };
  } catch {
    return { scannable: false, reason: '無效的分頁網址' };
  }
}

export function resolveAbsoluteUrl(rawUrl: string, baseUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('javascript:') || trimmed.startsWith('#')) {
    return null;
  }
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return trimmed;
  }
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return null;
  }
}

export function normalizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    if (
      (parsed.protocol === 'http:' && parsed.port === '80') ||
      (parsed.protocol === 'https:' && parsed.port === '443')
    ) {
      parsed.port = '';
    }
    return parsed.href;
  } catch {
    return trimmed;
  }
}

export function extractDomain(url: string): string {
  if (url.startsWith('data:')) return 'data-url';
  if (url.startsWith('blob:')) {
    try {
      const inner = url.slice(5);
      return new URL(inner).hostname || 'blob';
    } catch {
      return 'blob';
    }
  }
  try {
    return new URL(url).hostname || 'unknown';
  } catch {
    return 'unknown';
  }
}

export function extFromMime(mime?: string): string {
  if (!mime) return '';
  const clean = mime.split(';')[0].trim().toLowerCase();
  return MIME_TO_EXT[clean] ?? '';
}

export function parseDataUrlMeta(dataUrl: string): { mimeType: string; ext: string } {
  const match = /^data:([^;,]+)?/i.exec(dataUrl);
  const mimeType = match?.[1]?.toLowerCase() ?? 'application/octet-stream';
  return {
    mimeType,
    ext: extFromMime(mimeType),
  };
}

export function extractFilenameAndExt(
  url: string,
  mimeType?: string
): { filename: string; ext: string } {
  if (url.startsWith('data:')) {
    const meta = parseDataUrlMeta(url);
    return {
      filename: 'embedded_media',
      ext: meta.ext || extFromMime(mimeType),
    };
  }

  let pathname = '';
  try {
    const parsed = new URL(url.startsWith('blob:') ? url.slice(5) : url);
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    pathname = url.split(/[?#]/)[0];
  }

  const segments = pathname.split('/').filter(Boolean);
  const lastSegment = segments[segments.length - 1] ?? '';

  let filename = lastSegment;
  let ext = '';

  const dotIdx = lastSegment.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < lastSegment.length - 1) {
    const candidateExt = lastSegment.slice(dotIdx + 1).toLowerCase();
    if (/^[a-z0-9]{1,8}$/.test(candidateExt)) {
      ext = candidateExt === 'jpeg' ? 'jpg' : candidateExt;
      filename = lastSegment.slice(0, dotIdx);
    }
  }

  if (!ext) {
    // Check query parameters like ?format=webp or ?fm=jpg
    try {
      const parsed = new URL(url);
      const fm =
        parsed.searchParams.get('format') ??
        parsed.searchParams.get('fm') ??
        parsed.searchParams.get('ext');
      if (fm) {
        const cleanFm = fm.toLowerCase().replace(/^\./, '');
        if (IMAGE_EXTENSIONS.has(cleanFm) || VIDEO_EXTENSIONS.has(cleanFm)) {
          ext = cleanFm === 'jpeg' ? 'jpg' : cleanFm;
        }
      }
    } catch {
      // ignore
    }
  }

  if (!ext && mimeType) {
    ext = extFromMime(mimeType);
  }

  return {
    filename: filename.trim() || 'media',
    ext,
  };
}

export function isHlsUrl(url: string, mimeType?: string): boolean {
  if (!url) return false;
  if (mimeType && /(mpegurl)/i.test(mimeType)) return true;
  if (url.startsWith('blob:') || url.startsWith('data:')) return false;
  const { ext } = extractFilenameAndExt(url, mimeType);
  if (HLS_EXTENSIONS.has(ext.toLowerCase())) return true;
  return /\.m3u8(?:[?#]|$)/i.test(url);
}

export function isDashUrl(url: string, mimeType?: string): boolean {
  if (!url) return false;
  if (mimeType && /dash\+xml/i.test(mimeType)) return true;
  if (url.startsWith('blob:') || url.startsWith('data:')) return false;
  const { ext } = extractFilenameAndExt(url, mimeType);
  if (DASH_EXTENSIONS.has(ext.toLowerCase())) return true;
  return /\.mpd(?:[?#]|$)/i.test(url);
}

export type StreamManifestType = 'hls' | 'dash';

/** Returns the adaptive streaming manifest type (HLS / DASH) of a URL, if any. */
export function detectStreamType(url: string, mimeType?: string): StreamManifestType | undefined {
  if (isHlsUrl(url, mimeType)) return 'hls';
  if (isDashUrl(url, mimeType)) return 'dash';
  return undefined;
}

export function detectMediaRestriction(url: string, ext?: string): {
  restricted: boolean;
  reason?: string;
} {
  if (url.startsWith('blob:')) {
    return {
      restricted: true,
      reason: 'Blob 媒體，無法直接下載（若為 HLS / DASH 串流請播放影片以偵測 .m3u8 / .mpd）',
    };
  }
  const normalizedExt = (ext || extractFilenameAndExt(url).ext).toLowerCase();
  if (RESTRICTED_STREAM_EXTENSIONS.has(normalizedExt)) {
    return {
      restricted: true,
      reason: `串流清單 (.${normalizedExt})，暫不支援直接下載`,
    };
  }
  return { restricted: false };
}

export function inferMediaTypeFromExt(ext: string): MediaType | null {
  const lower = ext.toLowerCase();
  if (IMAGE_EXTENSIONS.has(lower)) return 'image';
  if (VIDEO_EXTENSIONS.has(lower) || STREAM_EXTENSIONS.has(lower)) return 'video';
  return null;
}

export function parseBestSrcsetUrl(srcset: string, baseUrl: string): string | null {
  if (!srcset || !srcset.trim()) return null;

  // Split candidates safely (URLs may contain commas inside query/transform params like w_800,q_auto)
  // A candidate ends with optional descriptor (e.g., 2x or 1200w) followed by comma + whitespace or end
  const candidates: Array<{ url: string; score: number }> = [];
  const parts = srcset.trim().split(/,\s+(?=\S)/);

  for (const part of parts) {
    const tokens = part.trim().split(/\s+/);
    if (tokens.length === 0 || !tokens[0]) continue;
    const rawUrl = tokens[0];
    const descriptor = tokens[1] ?? '';
    const resolved = resolveAbsoluteUrl(rawUrl, baseUrl);
    if (!resolved) continue;

    let score = 1;
    if (/^\d+w$/i.test(descriptor)) {
      score = parseInt(descriptor.slice(0, -1), 10);
    } else if (/^\d+(\.\d+)?x$/i.test(descriptor)) {
      score = Math.round(parseFloat(descriptor.slice(0, -1)) * 1000);
    }
    candidates.push({ url: resolved, score });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].url;
}

export function hashString(input: string): string {
  // FNV-1a 32-bit hash in base36 for compact deterministic media IDs
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `m_${(hash >>> 0).toString(36)}_${input.length.toString(36)}`;
}

/**
 * Picks the best Referer URL for a sniffed HLS/DASH stream:
 * - Same-origin requests use the full tab URL (preserving path).
 * - Cross-origin iframe requests use the iframe's initiator origin (`https://player.example/`),
 *   matching the Referer/Origin headers the browser actually sent.
 */
export function resolveStreamReferer(tabUrl?: string, initiator?: string): string | undefined {
  let initUrl: URL | null = null;
  if (initiator && /^https?:\/\//i.test(initiator)) {
    try {
      initUrl = new URL(initiator);
    } catch {
      initUrl = null;
    }
  }

  let pageUrl: URL | null = null;
  if (tabUrl && /^https?:\/\//i.test(tabUrl)) {
    try {
      pageUrl = new URL(tabUrl);
    } catch {
      pageUrl = null;
    }
  }

  if (initUrl) {
    if (pageUrl && pageUrl.origin === initUrl.origin) {
      return tabUrl;
    }
    return `${initUrl.origin}/`;
  }

  return tabUrl || undefined;
}
