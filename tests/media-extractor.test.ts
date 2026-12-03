import { describe, expect, it } from 'vitest';
import { extractMediaFromDocument } from '@/content/media-extractor';

describe('media-extractor', () => {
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

    expect(urls.filter((u) => u === 'https://example.com/photos/one.jpg')).toHaveLength(1);

    const blobItem = items.find((i) => i.url.startsWith('blob:'));
    expect(blobItem?.restricted).toBe(true);
    expect(blobItem?.type).toBe('video');

    const posterItem = items.find((i) => i.url.endsWith('intro.png'));
    expect(posterItem?.type).toBe('image');
  });

  it('prioritizes srcset highest resolution, lazy-load attributes, picture, CSS background, anchors, and meta tags', async () => {
    document.head.innerHTML = `
      <meta property="og:image" content="https://cdn.example.com/og-cover.jpg" />
    `;
    document.body.innerHTML = `
      <section>
        <img
          src="https://cdn.example.com/small.jpg"
          srcset="https://cdn.example.com/med.jpg 600w, https://cdn.example.com/ultra.jpg 2400w"
        />
        <img data-original="https://cdn.example.com/lazy-photo.webp" src="data:image/gif;base64,R0lGODlh" />
        <picture>
          <source srcset="https://cdn.example.com/pic-1x.avif 1x, https://cdn.example.com/pic-2x.avif 2x" type="image/avif" />
        </picture>
        <div style="background-image: url('https://cdn.example.com/hero-bg.png')"></div>
        <a href="https://cdn.example.com/full-movie.mp4">Download Video</a>
        <a href="https://cdn.example.com/about.html">About Page</a>
      </section>
    `;

    const items = await extractMediaFromDocument(document, window, {
      includeBackgroundImages: true,
      includeSvg: false,
    });
    const urls = items.map((i) => i.url);

    expect(urls).toContain('https://cdn.example.com/ultra.jpg');
    expect(urls).toContain('https://cdn.example.com/lazy-photo.webp');
    expect(urls).toContain('https://cdn.example.com/pic-2x.avif');
    expect(urls).toContain('https://cdn.example.com/hero-bg.png');
    expect(urls).toContain('https://cdn.example.com/full-movie.mp4');
    expect(urls).toContain('https://cdn.example.com/og-cover.jpg');
    expect(urls).not.toContain('https://cdn.example.com/about.html');
  });

  it('exports inline SVGs when includeSvg is enabled', async () => {
    document.head.innerHTML = '';
    document.body.innerHTML = `
      <svg width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="32" r="24" /></svg>
    `;

    const withoutSvg = await extractMediaFromDocument(document, window, { includeSvg: false });
    expect(withoutSvg).toHaveLength(0);

    const withSvg = await extractMediaFromDocument(document, window, { includeSvg: true });
    expect(withSvg).toHaveLength(1);
    expect(withSvg[0].url.startsWith('data:image/svg+xml')).toBe(true);
  });
});
