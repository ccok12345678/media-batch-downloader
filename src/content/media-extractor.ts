import type { ExtractedRawMedia } from '../shared/types';
import {
  detectMediaRestriction,
  extractFilenameAndExt,
  inferMediaTypeFromExt,
  normalizeUrl,
  parseBestSrcsetUrl,
  resolveAbsoluteUrl,
} from '../shared/url-utils';

export interface ExtractionOptions {
  includeBackgroundImages?: boolean;
  includeSvg?: boolean;
}

const BATCH_SIZE = 80;
const LAZY_SRC_ATTRS = ['data-src', 'data-original', 'data-lazy-src', 'data-url', 'data-hi-res-src'];
const LAZY_SRCSET_ATTRS = ['data-srcset', 'data-lazy-srcset'];
const CSS_URL_REGEX = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;

async function yieldToMainThread(win: Window): Promise<void> {
  if (typeof win.requestAnimationFrame === 'function') {
    await new Promise<void>((resolve) => {
      win.requestAnimationFrame(() => resolve());
    });
  }
  const maybeScheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof maybeScheduler?.yield === 'function') {
    await maybeScheduler.yield();
  }
}

function extractCssUrls(bgValue: string): string[] {
  if (!bgValue || bgValue === 'none') return [];
  const urls: string[] = [];
  let match: RegExpExecArray | null = null;
  CSS_URL_REGEX.lastIndex = 0;
  while ((match = CSS_URL_REGEX.exec(bgValue)) !== null) {
    const raw = match[2]?.trim();
    if (raw) urls.push(raw);
  }
  return urls;
}

export async function extractMediaFromDocument(
  doc: Document,
  win: Window,
  options: ExtractionOptions = {}
): Promise<ExtractedRawMedia[]> {
  const includeBackgroundImages = options.includeBackgroundImages ?? true;
  const includeSvg = options.includeSvg ?? false;
  const baseUrl = doc.baseURI || win.location.href;
  const dedupMap = new Map<string, ExtractedRawMedia>();

  const registerItem = (item: ExtractedRawMedia): void => {
    const resolved = resolveAbsoluteUrl(item.url, baseUrl);
    if (!resolved) return;
    const normalized = normalizeUrl(resolved);
    const restriction = detectMediaRestriction(normalized);

    const existing = dedupMap.get(normalized);
    if (existing) {
      if ((item.width ?? 0) > (existing.width ?? 0)) existing.width = item.width;
      if ((item.height ?? 0) > (existing.height ?? 0)) existing.height = item.height;
      if (!existing.previewUrl && item.previewUrl) existing.previewUrl = item.previewUrl;
      if (!existing.mimeType && item.mimeType) existing.mimeType = item.mimeType;
      return;
    }

    dedupMap.set(normalized, {
      ...item,
      url: normalized,
      restricted: item.restricted ?? restriction.restricted,
      restrictionReason: item.restrictionReason ?? restriction.reason,
    });
  };

  // 1. Scan <img> elements (prioritize highest-res srcset, lazy-load attrs, currentSrc, src)
  const images = Array.from(doc.querySelectorAll('img'));
  for (let i = 0; i < images.length; i += BATCH_SIZE) {
    const slice = images.slice(i, i + BATCH_SIZE);
    for (const img of slice) {
      const width = img.naturalWidth || img.width || undefined;
      const height = img.naturalHeight || img.height || undefined;

      // Highest resolution from srcset or data-srcset
      const srcsetVal =
        img.getAttribute('srcset') ||
        LAZY_SRCSET_ATTRS.map((a) => img.getAttribute(a)).find(Boolean) ||
        '';
      const bestFromSrcset = srcsetVal ? parseBestSrcsetUrl(srcsetVal, baseUrl) : null;

      // Lazy-load single URL attributes
      const lazySrc = LAZY_SRC_ATTRS.map((a) => img.getAttribute(a)).find(
        (v) => Boolean(v && v.trim())
      );

      const primaryCandidate =
        bestFromSrcset || lazySrc || img.currentSrc || img.getAttribute('src') || '';

      if (primaryCandidate) {
        registerItem({
          url: primaryCandidate,
          type: 'image',
          width,
          height,
          previewUrl: primaryCandidate,
          sourceTag: bestFromSrcset ? 'img-srcset' : lazySrc ? 'img-lazy' : 'img',
        });
      }
    }
    if (i + BATCH_SIZE < images.length) {
      await yieldToMainThread(win);
    }
  }

  // 2. Scan <picture><source srcset>
  const pictureSources = Array.from(doc.querySelectorAll('picture source'));
  for (const source of pictureSources) {
    const srcset = source.getAttribute('srcset') || source.getAttribute('data-srcset') || '';
    const best = parseBestSrcsetUrl(srcset, baseUrl);
    if (best) {
      registerItem({
        url: best,
        type: 'image',
        mimeType: source.getAttribute('type') || undefined,
        previewUrl: best,
        sourceTag: 'picture-source',
      });
    }
  }

  // 3. Scan <video> elements and nested <source>
  const videos = Array.from(doc.querySelectorAll('video'));
  for (let i = 0; i < videos.length; i += BATCH_SIZE) {
    const slice = videos.slice(i, i + BATCH_SIZE);
    for (const video of slice) {
      const posterAttr = video.getAttribute('poster');
      const resolvedPoster = posterAttr
        ? (resolveAbsoluteUrl(posterAttr, baseUrl) ?? undefined)
        : undefined;
      if (resolvedPoster) {
        registerItem({
          url: resolvedPoster,
          type: 'image',
          previewUrl: resolvedPoster,
          sourceTag: 'video-poster',
        });
      }

      const width = video.videoWidth || video.clientWidth || undefined;
      const height = video.videoHeight || video.clientHeight || undefined;

      const primarySrc = video.currentSrc || video.getAttribute('src');
      if (primarySrc) {
        registerItem({
          url: primarySrc,
          type: 'video',
          width,
          height,
          previewUrl: resolvedPoster,
          sourceTag: 'video',
        });
      }

      const sources = Array.from(video.querySelectorAll('source'));
      for (const source of sources) {
        const src = source.getAttribute('src');
        if (!src) continue;
        registerItem({
          url: src,
          type: 'video',
          width,
          height,
          mimeType: source.getAttribute('type') || undefined,
          previewUrl: resolvedPoster,
          sourceTag: 'video-source',
        });
      }
    }
    if (i + BATCH_SIZE < videos.length) {
      await yieldToMainThread(win);
    }
  }

  // 4. Scan <a href> pointing directly to image or video files
  const links = Array.from(doc.querySelectorAll('a[href]'));
  for (let i = 0; i < links.length; i += BATCH_SIZE) {
    const slice = links.slice(i, i + BATCH_SIZE);
    for (const anchor of slice) {
      const href = anchor.getAttribute('href');
      if (!href) continue;
      const resolved = resolveAbsoluteUrl(href, baseUrl);
      if (!resolved) continue;
      const { ext } = extractFilenameAndExt(resolved);
      const inferredType = inferMediaTypeFromExt(ext);
      if (!inferredType) continue;
      registerItem({
        url: resolved,
        type: inferredType,
        previewUrl: inferredType === 'image' ? resolved : undefined,
        sourceTag: 'anchor',
      });
    }
    if (i + BATCH_SIZE < links.length) {
      await yieldToMainThread(win);
    }
  }

  // 5. Scan OpenGraph & Twitter Card meta tags
  const metaSelectors = [
    'meta[property="og:image"]',
    'meta[property="og:image:secure_url"]',
    'meta[name="twitter:image"]',
    'meta[property="og:video"]',
    'meta[property="og:video:secure_url"]',
  ];
  const metas = Array.from(doc.querySelectorAll(metaSelectors.join(',')));
  for (const meta of metas) {
    const content = meta.getAttribute('content');
    if (!content) continue;
    const prop = (meta.getAttribute('property') || meta.getAttribute('name') || '').toLowerCase();
    const isVideo = prop.includes('video');
    registerItem({
      url: content,
      type: isVideo ? 'video' : 'image',
      previewUrl: isVideo ? undefined : content,
      sourceTag: 'meta',
    });
  }

  // 6. Scan CSS background-image on visible elements (batched for main-thread responsiveness)
  if (includeBackgroundImages) {
    const allElements = Array.from(doc.querySelectorAll('body *'));
    // Cap scan at 2500 elements to protect massive DOMs
    const capped = allElements.slice(0, 2500);
    for (let i = 0; i < capped.length; i += BATCH_SIZE) {
      const slice = capped.slice(i, i + BATCH_SIZE);
      for (const el of slice) {
        const inlineBg = (el as HTMLElement).style?.backgroundImage;
        let bgValue = inlineBg && inlineBg !== 'none' ? inlineBg : '';
        if (!bgValue && typeof win.getComputedStyle === 'function') {
          const computed = win.getComputedStyle(el);
          if (computed.display === 'none' || computed.visibility === 'hidden') {
            continue;
          }
          bgValue = computed.backgroundImage;
        }
        if (!bgValue || bgValue === 'none' || !bgValue.includes('url(')) continue;

        const urls = extractCssUrls(bgValue);
        if (urls.length === 0) continue;
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        const width = rect && rect.width > 0 ? Math.round(rect.width) : undefined;
        const height = rect && rect.height > 0 ? Math.round(rect.height) : undefined;

        for (const u of urls) {
          registerItem({
            url: u,
            type: 'image',
            width,
            height,
            previewUrl: u,
            sourceTag: 'css-bg',
          });
        }
      }
      if (i + BATCH_SIZE < capped.length) {
        await yieldToMainThread(win);
      }
    }
  }

  // 7. Optional inline <svg> export
  if (includeSvg) {
    const svgs = Array.from(doc.querySelectorAll('svg'));
    for (const svg of svgs) {
      const rect = typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
      const width = rect && rect.width > 0 ? Math.round(rect.width) : undefined;
      const height = rect && rect.height > 0 ? Math.round(rect.height) : undefined;
      if ((width && width < 16) || (height && height < 16)) continue;

      const clone = svg.cloneNode(true) as SVGElement;
      if (!clone.getAttribute('xmlns')) {
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      }
      const serialized = new XMLSerializer().serializeToString(clone);
      const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`;
      registerItem({
        url: dataUrl,
        type: 'image',
        mimeType: 'image/svg+xml',
        width,
        height,
        previewUrl: dataUrl,
        sourceTag: 'inline-svg',
      });
    }
  }

  return Array.from(dedupMap.values());
}

export async function runMediaExtraction(): Promise<ExtractedRawMedia[]> {
  const options =
    (globalThis as { __mediaBatchOptions?: ExtractionOptions }).__mediaBatchOptions ?? {};
  return extractMediaFromDocument(document, window, options);
}
