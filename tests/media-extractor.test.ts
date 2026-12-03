import { describe, expect, it } from 'vitest';
import { extractMediaFromDocument } from '@/content/media-extractor';

describe('media-extractor (Phase 1 MVP)', () => {
  it('extracts img, video, source, and poster elements with deduplication', async () => {
    document.body.innerHTML = `
      <main>
        <img src="https://example.com/photos/one.jpg" width="800" height="600" />
        <img src="https://example.com/photos/one.jpg#duplicate" width="800" height="600" />
        <video poster="https://example.com/posters/intro.png" src="https://example.com/clips/intro.mp4">
          <source src="https://example.com/clips/intro.webm" type="video/webm" />
        </video>
        <video src="blob:https://example.com/stream-id"></video>
      </main>
    `;

    const items = await extractMediaFromDocument(document, window);

    const urls = items.map((i) => i.url);
    expect(urls).toContain('https://example.com/photos/one.jpg');
    expect(urls).toContain('https://example.com/posters/intro.png');
    expect(urls).toContain('https://example.com/clips/intro.mp4');
    expect(urls).toContain('https://example.com/clips/intro.webm');
    expect(urls).toContain('blob:https://example.com/stream-id');

    // Duplicate hash URL should be deduplicated
    expect(urls.filter((u) => u === 'https://example.com/photos/one.jpg')).toHaveLength(1);

    // Blob video should be marked restricted
    const blobItem = items.find((i) => i.url.startsWith('blob:'));
    expect(blobItem?.restricted).toBe(true);
    expect(blobItem?.type).toBe('video');

    // Poster should be classified as image
    const posterItem = items.find((i) => i.url.endsWith('intro.png'));
    expect(posterItem?.type).toBe('image');
  });
});
