import { streamPreview, type PreviewSource } from '../shared/video-preview';
import type { ExtractedRawMedia } from '../shared/types';
import {
  detectMediaRestriction,
  detectStreamType,
  extractFilenameAndExt,
  inferMediaTypeFromExt,
  normalizeUrl,
  parseBestSrcsetUrl,
  resolveAbsoluteUrl,
} from '../shared/url-utils';

export const EXTRACTOR_VERSION = 6;

export interface ExtractionOptions {
  includeBackgroundImages?: boolean;
  includeSvg?: boolean;
}

const LAZY_SRC_ATTRS = ['data-src', 'data-original', 'data-lazy-src', 'data-url', 'data-hi-res-src'];
const LAZY_SRCSET_ATTRS = ['data-srcset', 'data-lazy-srcset'];
const CSS_URL_REGEX = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;

// Fast pre-filter for <a href> to avoid constructing URL objects on normal page links
const MEDIA_HREF_HINT_REGEX =
  /\.(?:jpe?g|png|gif|webp|avif|svg|bmp|ico|tiff?|jfif|heic|mp4|webm|mov|m4v|ogv|ogg|avi|mkv|flv|wmv|m3u8|mpd)(?:[?#]|$)|[?&](?:format|fm|ext)=/i;

// Tags that virtually never carry meaningful CSS background-image assets
const SKIP_BG_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'META',
  'LINK',
  'BR',
  'HR',
  'WBR',
  'SVG',
  'PATH',
  'CIRCLE',
  'RECT',
  'LINE',
  'POLYGON',
  'POLYLINE',
  'ELLIPSE',
  'G',
  'DEFS',
  'USE',
  'SYMBOL',
  'OPTION',
  'OPTGROUP',
  'TRACK',
  'SOURCE',
  'PARAM',
  'COL',
  'COLGROUP',
  'AREA',
  'BASE',
  'TITLE',
  'HEAD',
  'IMG',
  'VIDEO',
  'AUDIO',
  'CANVAS',
  'IFRAME',
  'INPUT',
  'TEXTAREA',
  'SELECT',
]);

// Hard synchronous time & element budgets so extraction never hangs throttled/frozen tabs
const FALLBACK_BG_ELEMENT_CAP = 1000;
const FALLBACK_BG_TIME_BUDGET_MS = 80;
const RULE_MATCH_CAP = 200;
const SVG_ELEMENT_CAP = 300;
const SVG_TIME_BUDGET_MS = 120;

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function extractCssUrls(bgValue: string): string[] {
  if (!bgValue || bgValue === 'none' || !bgValue.includes('url(')) return [];
  const urls: string[] = [];
  let match: RegExpExecArray | null = null;
  CSS_URL_REGEX.lastIndex = 0;
  while ((match = CSS_URL_REGEX.exec(bgValue)) !== null) {
    const raw = match[2]?.trim();
    if (raw) urls.push(raw);
  }
  return urls;
}

interface BgRuleCandidate {
  selector: string;
  pseudo: '::before' | '::after' | null;
}

function splitCssSelectorList(selectorText: string): string[] {
  const selectors: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selectorText.length; i++) {
    const ch = selectorText[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      const part = selectorText.slice(start, i).trim();
      if (part) selectors.push(part);
      start = i + 1;
    }
  }
  const tail = selectorText.slice(start).trim();
  if (tail) selectors.push(tail);
  return selectors;
}

function collectBackgroundRulesFromStyleSheets(doc: Document): {
  candidates: BgRuleCandidate[];
  hasCrossOriginStylesheet: boolean;
} {
  const candidates: BgRuleCandidate[] = [];
  const seenKeys = new Set<string>();
  let hasCrossOriginStylesheet = false;

  const sheets = doc.styleSheets;
  if (!sheets || sheets.length === 0) {
    return { candidates, hasCrossOriginStylesheet };
  }

  const walkRules = (rules: CSSRuleList): void => {
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if (!rule) continue;

      if ('cssRules' in rule && (rule as CSSGroupingRule).cssRules) {
        try {
          walkRules((rule as CSSGroupingRule).cssRules);
        } catch {
          // ignore inaccessible nested rules
        }
        continue;
      }

      const styleRule = rule as CSSStyleRule;
      if (!styleRule.selectorText || !styleRule.style) continue;

      const bgVal = styleRule.style.backgroundImage || styleRule.style.background || '';
      if (!bgVal || !bgVal.includes('url(')) continue;

      for (const rawSel of splitCssSelectorList(styleRule.selectorText)) {
        const pseudoMatch = /::?(before|after)$/i.exec(rawSel);
        const pseudo = pseudoMatch
          ? (`::${pseudoMatch[1].toLowerCase()}` as '::before' | '::after')
          : null;
        const baseSelector = pseudo ? rawSel.slice(0, pseudoMatch!.index).trim() : rawSel;
        if (!baseSelector) continue;

        const key = `${baseSelector}|${pseudo ?? ''}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        candidates.push({ selector: baseSelector, pseudo });
      }
    }
  };

  for (let i = 0; i < sheets.length; i++) {
    const sheet = sheets[i];
    if (!sheet || sheet.disabled) continue;
    try {
      const rules = sheet.cssRules;
      if (rules) walkRules(rules);
    } catch {
      // Cross-origin stylesheet blocks cssRules access
      hasCrossOriginStylesheet = true;
    }
  }

  return { candidates, hasCrossOriginStylesheet };
}

// Read only an already decoded frame. Never seek, play or wait on the source tab.
function captureFrame(video: HTMLVideoElement): string | undefined {
  const { videoWidth: width, videoHeight: height } = video;
  if (video.readyState < 2 || !width || !height || video.mediaKeys || video.srcObject) return;
  try {
    const canvas = video.ownerDocument.createElement('canvas');
    const scale = Math.min(1, 320 / width, 240 / height);
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) return;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.72);
  } catch {
    // Cross-origin frames can be displayed but cannot be read back.
    return undefined;
  }
}

/**
 * Fully synchronous DOM media extractor.
 * Avoiding async continuations (rAF, timers, MessageChannel, chrome.storage IPC)
 * prevents Chrome's background-tab throttling and tab freezing from stalling
 * executeScript promises on multi-tab scans.
 */
export function extractMediaFromDocumentSync(
  doc: Document,
  win: Window,
  options: ExtractionOptions = {}
): ExtractedRawMedia[] {
  const includeBackgroundImages = options.includeBackgroundImages ?? true;
  const includeSvg = options.includeSvg ?? false;
  const baseUrl = doc.baseURI || win.location.href;
  const dedupMap = new Map<string, ExtractedRawMedia>();

  const registerItem = (item: ExtractedRawMedia): void => {
    const resolved = resolveAbsoluteUrl(item.url, baseUrl);
    if (!resolved) return;
    const normalized = normalizeUrl(resolved);
    const restriction = detectMediaRestriction(normalized);
    const streamType = item.streamType ?? detectStreamType(normalized, item.mimeType);

    const existing = dedupMap.get(normalized);
    if (existing) {
      if ((item.width ?? 0) > (existing.width ?? 0)) existing.width = item.width;
      if ((item.height ?? 0) > (existing.height ?? 0)) existing.height = item.height;
      if (!existing.previewUrl && item.previewUrl) existing.previewUrl = item.previewUrl;
      if (!existing.mimeType && item.mimeType) existing.mimeType = item.mimeType;
      if (streamType) existing.streamType = streamType;
      if (item.sourceTag === 'perf-hls') existing.sourceTag = item.sourceTag;
      if (!existing.hlsReferer && item.hlsReferer) existing.hlsReferer = item.hlsReferer;
      return;
    }

    dedupMap.set(normalized, {
      ...item,
      url: normalized,
      normalized: true,
      streamType,
      hlsReferer: streamType ? item.hlsReferer || baseUrl : item.hlsReferer,
      restricted: streamType ? false : (item.restricted ?? restriction.restricted),
      restrictionReason: streamType ? undefined : (item.restrictionReason ?? restriction.reason),
    });
  };

  // 1. Scan <img> elements (prioritize highest-res srcset, lazy-load attrs, currentSrc, src)
  const images = doc.querySelectorAll('img');
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    const width = img.naturalWidth || img.width || undefined;
    const height = img.naturalHeight || img.height || undefined;

    let srcsetVal = img.getAttribute('srcset') || '';
    if (!srcsetVal) {
      for (const attr of LAZY_SRCSET_ATTRS) {
        const val = img.getAttribute(attr);
        if (val) {
          srcsetVal = val;
          break;
        }
      }
    }
    const bestFromSrcset = srcsetVal ? parseBestSrcsetUrl(srcsetVal, baseUrl) : null;

    let lazySrc: string | null = null;
    if (!bestFromSrcset) {
      for (const attr of LAZY_SRC_ATTRS) {
        const val = img.getAttribute(attr);
        if (val && val.trim()) {
          lazySrc = val;
          break;
        }
      }
    }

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

  // 2. Scan <picture><source srcset>
  const pictureSources = doc.querySelectorAll('picture source');
  for (let i = 0; i < pictureSources.length; i++) {
    const source = pictureSources[i];
    const srcset = source.getAttribute('srcset') || source.getAttribute('data-srcset') || '';
    if (!srcset) continue;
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
  const videos = doc.querySelectorAll('video');
  const cover = doc.querySelector('meta[property="og:image"], meta[property="og:image:secure_url"], meta[name="twitter:image"]');
  const pageCover = resolveAbsoluteUrl(cover?.getAttribute('content') || '', baseUrl) ?? undefined;
  const players: PreviewSource[] = [];
  let frameBudget = 6; // Bound synchronous canvas work on video feeds.
  for (let i = 0; i < videos.length; i++) {
    const video = videos[i];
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
    const lazyPoster = video.getAttribute('data-poster') || video.getAttribute('data-thumbnail');
    let previewUrl = resolveAbsoluteUrl(lazyPoster || '', baseUrl) || resolvedPoster;
    const needsFrame = !previewUrl || /^(data|blob):/.test(previewUrl) || primarySrc?.startsWith('blob:');
    if (needsFrame && video.readyState >= 2 && frameBudget > 0) {
      frameBudget--;
      previewUrl = captureFrame(video) || previewUrl;
    }
    if (videos.length === 1 && (primarySrc?.startsWith('blob:') || detectStreamType(primarySrc || ''))) {
      previewUrl ??= pageCover;
    }
    players.push({ type: 'video', sourceTag: 'video', previewUrl, width, height });

    if (primarySrc) {
      registerItem({
        url: primarySrc,
        type: 'video',
        width,
        height,
        previewUrl,
        sourceTag: 'video',
      });
    }

    const sources = video.querySelectorAll('source');
    for (let j = 0; j < sources.length; j++) {
      const source = sources[j];
      const src = source.getAttribute('src');
      if (!src) continue;
      registerItem({
        url: src,
        type: 'video',
        width,
        height,
        mimeType: source.getAttribute('type') || undefined,
        previewUrl,
        sourceTag: 'video-source',
      });
    }
  }

  // 3b. Scan PerformanceResourceTiming for already-loaded HLS (.m3u8) / DASH (.mpd) manifests
  try {
    const preview = streamPreview(players, pageCover);
    const perfEntries = win.performance?.getEntriesByType?.('resource');
    if (Array.isArray(perfEntries)) {
      for (let i = 0; i < perfEntries.length; i++) {
        const entryName = perfEntries[i]?.name;
        const detected = typeof entryName === 'string' ? detectStreamType(entryName) : undefined;
        if (detected) {
          registerItem({
            url: entryName,
            type: 'video',
            mimeType:
              detected === 'dash' ? 'application/dash+xml' : 'application/vnd.apple.mpegurl',
            ...preview,
            sourceTag: detected === 'dash' ? 'perf-dash' : 'perf-hls',
            streamType: detected,
            hlsReferer: baseUrl,
          });
        }
      }
    }
  } catch {
    // ignore performance timing access issues
  }

  // 4. Scan <a href> pointing directly to image or video files (with fast regex pre-filter)
  const links = doc.querySelectorAll('a[href]');
  for (let i = 0; i < links.length; i++) {
    const href = links[i].getAttribute('href');
    if (!href || !MEDIA_HREF_HINT_REGEX.test(href)) continue;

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

  // 5. Scan OpenGraph & Twitter Card meta tags
  const metaSelectors = [
    'meta[property="og:image"]',
    'meta[property="og:image:secure_url"]',
    'meta[name="twitter:image"]',
    'meta[property="og:video"]',
    'meta[property="og:video:secure_url"]',
  ];
  const metas = doc.querySelectorAll(metaSelectors.join(','));
  for (let i = 0; i < metas.length; i++) {
    const meta = metas[i];
    const content = meta.getAttribute('content');
    if (!content) continue;
    const prop = (meta.getAttribute('property') || meta.getAttribute('name') || '').toLowerCase();
    const isVideo = prop.includes('video');
    registerItem({
      url: content,
      type: isVideo ? 'video' : 'image',
      previewUrl: isVideo ? pageCover : resolveAbsoluteUrl(content, baseUrl) ?? undefined,
      sourceTag: 'meta',
    });
  }

  // 6. Fast CSS background-image scan with hard time budget
  if (includeBackgroundImages) {
    const checkedElements = new WeakSet<Element>();
    const hasGetComputedStyle = typeof win.getComputedStyle === 'function';

    const inspectElementBg = (
      el: Element,
      pseudo: '::before' | '::after' | null = null,
      preferInline = true
    ): void => {
      let bgValue = '';
      if (!pseudo && preferInline) {
        const inlineBg = (el as HTMLElement).style?.backgroundImage;
        if (inlineBg && inlineBg !== 'none' && inlineBg.includes('url(')) {
          bgValue = inlineBg;
        }
      }
      if (!bgValue && hasGetComputedStyle) {
        const computed = pseudo ? win.getComputedStyle(el, pseudo) : win.getComputedStyle(el);
        if (computed.display === 'none' || computed.visibility === 'hidden') {
          return;
        }
        bgValue = computed.backgroundImage;
      }

      const urls = extractCssUrls(bgValue);
      if (urls.length === 0) return;

      const rect =
        typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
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
    };

    // 6a. Inline background styles + <body>
    if (doc.body) {
      checkedElements.add(doc.body);
      inspectElementBg(doc.body);
    }
    const inlineStyled = doc.querySelectorAll('[style*="url("]');
    for (let i = 0; i < inlineStyled.length; i++) {
      const el = inlineStyled[i];
      checkedElements.add(el);
      inspectElementBg(el, null, true);
    }

    // 6b. Same-origin stylesheet selectors with background url(...)
    const { candidates, hasCrossOriginStylesheet } = collectBackgroundRulesFromStyleSheets(doc);
    for (let c = 0; c < candidates.length; c++) {
      const { selector, pseudo } = candidates[c];
      let matched: NodeListOf<Element>;
      try {
        matched = doc.querySelectorAll(selector);
      } catch {
        continue;
      }
      const limit = Math.min(matched.length, RULE_MATCH_CAP);
      for (let m = 0; m < limit; m++) {
        const el = matched[m];
        if (!pseudo) {
          if (checkedElements.has(el)) continue;
          checkedElements.add(el);
        }
        inspectElementBg(el, pseudo, false);
      }
    }

    // 6c. Bounded TreeWalker fallback only if cross-origin stylesheets prevented rule inspection
    if (hasCrossOriginStylesheet && doc.body && hasGetComputedStyle) {
      const bgStart = nowMs();
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_ELEMENT);
      let scanned = 0;
      let node = walker.nextNode();
      while (node && scanned < FALLBACK_BG_ELEMENT_CAP) {
        const el = node as Element;
        if (!SKIP_BG_TAGS.has(el.tagName) && !checkedElements.has(el)) {
          checkedElements.add(el);
          inspectElementBg(el, null, false);
          scanned++;
          if ((scanned & 31) === 31 && nowMs() - bgStart >= FALLBACK_BG_TIME_BUDGET_MS) {
            break;
          }
        }
        node = walker.nextNode();
      }
    }
  }

  // 7. Optional inline <svg> export with time & count cap
  if (includeSvg) {
    const svgStart = nowMs();
    const svgs = doc.querySelectorAll('svg');
    const limit = Math.min(svgs.length, SVG_ELEMENT_CAP);
    for (let i = 0; i < limit; i++) {
      if ((i & 15) === 15 && nowMs() - svgStart >= SVG_TIME_BUDGET_MS) {
        break;
      }
      const svg = svgs[i];
      const rect =
        typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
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

/** Async wrapper preserved for caller/test compatibility */
export async function extractMediaFromDocument(
  doc: Document,
  win: Window,
  options: ExtractionOptions = {}
): Promise<ExtractedRawMedia[]> {
  return extractMediaFromDocumentSync(doc, win, options);
}

/**
 * Synchronous entry point invoked by chrome.scripting.executeScript.
 * Returns a plain array (not a Promise) so background/throttled tabs return
 * immediately without waiting for async task queues.
 */
export function runMediaExtraction(overrideOptions?: ExtractionOptions): ExtractedRawMedia[] {
  const globalHolder = globalThis as { __mediaBatchOptions?: ExtractionOptions };
  const options = overrideOptions ?? globalHolder.__mediaBatchOptions ?? {};
  // Clear one-shot global options after consumption so subsequent scans don't see stale flags
  if (!overrideOptions && globalHolder.__mediaBatchOptions) {
    delete globalHolder.__mediaBatchOptions;
  }
  return extractMediaFromDocumentSync(document, window, options);
}
