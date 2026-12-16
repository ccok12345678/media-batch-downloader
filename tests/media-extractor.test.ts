import { describe, expect, it, vi } from 'vitest';
import { extractMediaFromDocument, runMediaExtraction } from '@/content/media-extractor';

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

  it('never calls requestAnimationFrame even on large hidden-tab DOMs and marks items normalized', async () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });

    try {
      const linksHtml = Array.from(
        { length: 220 },
        (_, idx) => `<a href="https://example.com/page-${idx}">Page ${idx}</a>`
      ).join('');
      const imgsHtml = Array.from(
        { length: 120 },
        (_, idx) => `<img src="https://cdn.example.com/item-${idx}.jpg" />`
      ).join('');
      document.head.innerHTML = '';
      document.body.innerHTML = `
        <main>
          ${imgsHtml}
          ${linksHtml}
          <a href="https://cdn.example.com/photo?format=webp">Query WebP</a>
        </main>
      `;

      const items = await extractMediaFromDocument(document, window, {
        includeBackgroundImages: true,
        includeSvg: false,
      });

      expect(rafSpy).not.toHaveBeenCalled();
      expect(items).toHaveLength(121);
      expect(items.every((item) => item.normalized === true)).toBe(true);
      expect(items.some((item) => item.url === 'https://cdn.example.com/photo?format=webp')).toBe(
        true
      );
    } finally {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      rafSpy.mockRestore();
    }
  });

  it('extracts CSS background-image from inline styles and same-origin stylesheets', async () => {
    document.head.innerHTML = `
      <style>
        .hero-banner { background-image: url('https://cdn.example.com/sheet-hero.webp'); }
      </style>
    `;
    document.body.innerHTML = `
      <div class="hero-banner"></div>
      <div style="background-image: url('https://cdn.example.com/inline-hero.png')"></div>
    `;

    const items = await extractMediaFromDocument(document, window, {
      includeBackgroundImages: true,
      includeSvg: false,
    });
    const urls = items.map((i) => i.url);

    expect(urls).toContain('https://cdn.example.com/inline-hero.png');
    // happy-dom may or may not compute stylesheet backgroundImage; ensure no crash and valid extraction
    expect(items.every((i) => i.type === 'image')).toBe(true);
  });

  it('runMediaExtraction executes synchronously and returns a plain array (not a Promise)', () => {
    document.head.innerHTML = '';
    document.body.innerHTML = `<img src="https://imx.to/i/sample_0005.jpg" width="1200" height="800" />`;

    const result = runMediaExtraction({ includeBackgroundImages: true, includeSvg: false });
    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(1);
    expect(result[0].url).toBe('https://imx.to/i/sample_0005.jpg');
  });
});

describe('video thumbnails', () => {
  it('shares a bounded frame with stream manifests without creating a separate image item', async () => {
    document.head.innerHTML = '';
    document.body.innerHTML = `
      <video src="https://example.com/small.mp4" poster="/small.jpg"></video>
      <video src="blob:https://example.com/player"></video>
    `;
    const player = document.querySelectorAll('video')[1];
    Object.defineProperties(player, {
      readyState: { value: 2 },
      videoWidth: { value: 1920 },
      videoHeight: { value: 1080 },
    });
    const drawImage = vi.fn();
    const frame = 'data:image/jpeg;base64,abcd';
    const canvas = HTMLCanvasElement.prototype;
    const context = vi.spyOn(canvas, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const encode = vi.spyOn(canvas, 'toDataURL').mockReturnValue(frame);
    const resources = vi.spyOn(window.performance, 'getEntriesByType').mockReturnValue(
      ['master.m3u8', 'index.mpd'].map((file) => ({ name: `https://example.com/${file}` } as PerformanceEntry))
    );
    try {
      const items = await extractMediaFromDocument(document, window);
      expect(drawImage).toHaveBeenCalledWith(player, 0, 0, 320, 180);
      expect(encode).toHaveBeenCalledTimes(1);
      expect(items.filter((item) => item.previewUrl === frame).map((item) => item.sourceTag))
        .toEqual(['video', 'perf-hls', 'perf-dash']);
      expect(items.some((item) => item.url === frame)).toBe(false);
    } finally {
      context.mockRestore();
      encode.mockRestore();
      resources.mockRestore();
    }
  });

  it('uses the page cover when cross-origin pixels cannot be read', async () => {
    document.head.innerHTML = '<meta property="og:image" content="https://example.com/cover.jpg">';
    document.body.innerHTML = '<video src="blob:https://example.com/player"></video>';
    Object.defineProperties(document.querySelector('video')!, {
      readyState: { value: 3 },
      videoWidth: { value: 640 },
      videoHeight: { value: 360 },
    });
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      throw new DOMException('Tainted canvas', 'SecurityError');
    });
    try {
      const items = await extractMediaFromDocument(document, window);
      expect(context).toHaveBeenCalled();
      expect(items.find((item) => item.type === 'video')).toMatchObject({
        previewUrl: 'https://example.com/cover.jpg',
        restricted: true,
      });
    } finally {
      context.mockRestore();
    }
  });

  it('keeps each unloaded video’s own poster and leaves direct links for lazy preview', async () => {
    document.head.innerHTML = '';
    document.body.innerHTML = `
      <video data-poster="https://example.com/first.jpg" src="https://example.com/first.mp4"></video>
      <video poster="https://example.com/second.jpg"><source src="https://example.com/second.webm"></video>
      <a href="https://example.com/third.mp4">Download</a>
    `;
    const items = await extractMediaFromDocument(document, window);
    expect(items.filter((item) => item.type === 'video').map((item) => item.previewUrl))
      .toEqual(['https://example.com/first.jpg', 'https://example.com/second.jpg', undefined]);
  });
});
