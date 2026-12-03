import type { ExtractedRawMedia } from '../shared/types';
import {
  detectMediaRestriction,
  normalizeUrl,
  resolveAbsoluteUrl,
} from '../shared/url-utils';

export interface ExtractionOptions {
  includeBackgroundImages?: boolean;
  includeSvg?: boolean;
}

const BATCH_SIZE = 80;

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

export async function extractMediaFromDocument(
  doc: Document,
  win: Window,
  _options: ExtractionOptions = {}
): Promise<ExtractedRawMedia[]> {
  const baseUrl = doc.baseURI || win.location.href;
  const dedupMap = new Map<string, ExtractedRawMedia>();

  const registerItem = (item: ExtractedRawMedia): void => {
    const resolved = resolveAbsoluteUrl(item.url, baseUrl);
    if (!resolved) return;
    const normalized = normalizeUrl(resolved);
    const restriction = detectMediaRestriction(normalized);

    const existing = dedupMap.get(normalized);
    if (existing) {
      // Keep higher resolution / richer metadata if found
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

  // 1. Scan <img> elements in batches
  const images = Array.from(doc.querySelectorAll('img'));
  for (let i = 0; i < images.length; i += BATCH_SIZE) {
    const slice = images.slice(i, i + BATCH_SIZE);
    for (const img of slice) {
      const candidateUrl = img.currentSrc || img.getAttribute('src') || '';
      if (!candidateUrl) continue;

      const width = img.naturalWidth || img.width || undefined;
      const height = img.naturalHeight || img.height || undefined;

      registerItem({
        url: candidateUrl,
        type: 'image',
        width,
        height,
        previewUrl: candidateUrl,
        sourceTag: 'img',
      });
    }
    if (i + BATCH_SIZE < images.length) {
      await yieldToMainThread(win);
    }
  }

  // 2. Scan <video> elements and nested <source> elements
  const videos = Array.from(doc.querySelectorAll('video'));
  for (let i = 0; i < videos.length; i += BATCH_SIZE) {
    const slice = videos.slice(i, i + BATCH_SIZE);
    for (const video of slice) {
      const posterAttr = video.getAttribute('poster');
      const resolvedPoster = posterAttr ? resolveAbsoluteUrl(posterAttr, baseUrl) ?? undefined : undefined;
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

  return Array.from(dedupMap.values());
}

export async function runMediaExtraction(): Promise<ExtractedRawMedia[]> {
  return extractMediaFromDocument(document, window);
}
