import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleDeterminingFilename,
  resolveFinalRelativePath,
  startTrackedDownload,
} from '@/background/filename-resolver';

function createSessionStorageMock() {
  const store: Record<string, unknown> = {};
  return {
    store,
    get: vi.fn(async (key: string) => (key in store ? { [key]: structuredClone(store[key]) } : {})),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) {
        store[k] = structuredClone(v);
      }
    }),
  };
}

describe('filename-resolver', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('completes missing extension using MIME type from response', () => {
    expect(resolveFinalRelativePath('Batch/image_001', 'image/webp')).toBe('Batch/image_001.webp');
    expect(resolveFinalRelativePath('clip_01', 'video/mp4; codecs="avc1"')).toBe('clip_01.mp4');
  });

  it('appends video extension even when tab title contains a domain-like dot suffix', () => {
    expect(resolveFinalRelativePath('Episode 1 - Site.com', 'video/mp4')).toBe(
      'Episode 1 - Site.com.mp4'
    );
    expect(resolveFinalRelativePath('Release v1.0', 'video/webm')).toBe('Release v1.0.webm');
  });

  it('falls back to browser suggested filename extension when MIME is generic', () => {
    expect(
      resolveFinalRelativePath('Batch/avatar', 'application/octet-stream', 'download.png')
    ).toBe('Batch/avatar.png');
  });

  it('keeps existing valid extension and sanitizes subdir', () => {
    expect(resolveFinalRelativePath('../Secret/photo_01.jpg', 'image/png')).toBe(
      'Secret/photo_01.jpg'
    );
  });

  it('suggests the tracked filename for blob downloads even when onDeterminingFilename fires before download() resolves', async () => {
    const session = createSessionStorageMock();
    const suggestions: Array<chrome.downloads.FilenameSuggestion | undefined> = [];

    vi.stubGlobal('chrome', {
      storage: { session },
      downloads: {
        download: vi.fn(async (opts: chrome.downloads.DownloadOptions) => {
          // Simulate Chromium firing onDeterminingFilename immediately for blob: URLs
          await handleDeterminingFilename(
            {
              id: 77,
              url: opts.url,
              finalUrl: opts.url,
              filename: 'c32b52ba-f239-4c55-bf7b-50b6c93df453.mp4',
              mime: 'video/mp4',
            } as chrome.downloads.DownloadItem,
            (s) => suggestions.push(s)
          );
          return 77;
        }),
      },
    });

    const dlId = await startTrackedDownload({
      url: 'blob:chrome-extension://ext/c32b52ba-f239-4c55-bf7b-50b6c93df453',
      targetRelativePath: 'Videos/分頁標題影片.mp4',
      conflictAction: 'uniquify',
    });

    expect(dlId).toBe(77);
    expect(suggestions).toEqual([
      { filename: 'Videos/分頁標題影片.mp4', conflictAction: 'uniquify' },
    ]);
  });

  it('serializes concurrent pending intent registrations without dropping filenames', async () => {
    const session = createSessionStorageMock();
    let nextId = 1;

    vi.stubGlobal('chrome', {
      storage: { session },
      downloads: {
        download: vi.fn(async () => {
          await new Promise((r) => setTimeout(r, 5));
          return nextId++;
        }),
      },
    });

    const ids = await Promise.all([
      startTrackedDownload({
        url: 'https://cdn.example.com/v1.mp4',
        targetRelativePath: 'Tab A.mp4',
      }),
      startTrackedDownload({
        url: 'https://cdn.example.com/v2.mp4',
        targetRelativePath: 'Tab B.mp4',
      }),
      startTrackedDownload({
        url: 'https://cdn.example.com/v3.mp4',
        targetRelativePath: 'Tab C.mp4',
      }),
    ]);

    const resolved: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      await handleDeterminingFilename(
        {
          id: ids[i],
          url: `https://cdn.example.com/v${i + 1}.mp4`,
          finalUrl: `https://cdn.example.com/v${i + 1}.mp4`,
          filename: `v${i + 1}.mp4`,
          mime: 'video/mp4',
        } as chrome.downloads.DownloadItem,
        (s) => {
          if (s?.filename) resolved.push(s.filename);
        }
      );
    }

    expect(resolved).toEqual(['Tab A.mp4', 'Tab B.mp4', 'Tab C.mp4']);
  });
});
