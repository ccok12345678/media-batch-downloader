import { describe, expect, it } from 'vitest';
import {
  checkTabScannable,
  detectMediaRestriction,
  detectStreamType,
  extractDomain,
  extractFilenameAndExt,
  hashString,
  isDashUrl,
  isHlsUrl,
  normalizeUrl,
  parseBestSrcsetUrl,
  resolveAbsoluteUrl,
  resolveStreamReferer,
} from '@/shared/url-utils';

describe('url-utils', () => {
  it('resolves relative URLs against base URL and rejects javascript/hash links', () => {
    expect(resolveAbsoluteUrl('/images/cat.png', 'https://example.com/gallery/index.html')).toBe(
      'https://example.com/images/cat.png'
    );
    expect(resolveAbsoluteUrl('photo.jpg', 'https://example.com/a/b/')).toBe(
      'https://example.com/a/b/photo.jpg'
    );
    expect(resolveAbsoluteUrl('javascript:void(0)', 'https://example.com')).toBeNull();
    expect(resolveAbsoluteUrl('#section', 'https://example.com')).toBeNull();
  });

  it('normalizes URLs by stripping fragments and default ports', () => {
    expect(normalizeUrl('https://example.com:443/pic.jpg#top')).toBe(
      'https://example.com/pic.jpg'
    );
    expect(normalizeUrl('http://example.com:80/pic.jpg?w=800#frag')).toBe(
      'http://example.com/pic.jpg?w=800'
    );
  });

  it('extracts filenames and extensions including query strings and format params', () => {
    expect(extractFilenameAndExt('https://cdn.example.com/assets/hero-shot.JPEG?v=2')).toEqual({
      filename: 'hero-shot',
      ext: 'jpg',
    });
    expect(extractFilenameAndExt('https://api.example.com/media/12345?format=webp')).toEqual({
      filename: '12345',
      ext: 'webp',
    });
    expect(extractFilenameAndExt('https://api.example.com/image?id=9', 'image/png')).toEqual({
      filename: 'image',
      ext: 'png',
    });
    expect(extractFilenameAndExt('data:image/png;base64,iVBORw0KGgo=')).toEqual({
      filename: 'embedded_media',
      ext: 'png',
    });
  });

  it('picks the highest-resolution candidate from srcset', () => {
    const srcset = '/img-400.jpg 400w, /img-1600.jpg 1600w, /img-800.jpg 800w';
    expect(parseBestSrcsetUrl(srcset, 'https://example.com/page')).toBe(
      'https://example.com/img-1600.jpg'
    );

    const dprSrcset = 'https://cdn.test/a.webp 1x, https://cdn.test/a@3x.webp 3x, https://cdn.test/a@2x.webp 2x';
    expect(parseBestSrcsetUrl(dprSrcset, 'https://example.com')).toBe(
      'https://cdn.test/a@3x.webp'
    );
  });

  it('identifies unscannable system and web store URLs', () => {
    expect(checkTabScannable('chrome://extensions').scannable).toBe(false);
    expect(checkTabScannable('chrome-extension://abcdef/sidepanel.html').scannable).toBe(false);
    expect(checkTabScannable('about:blank').scannable).toBe(false);
    expect(checkTabScannable('https://chromewebstore.google.com/detail/xyz').scannable).toBe(false);
    expect(checkTabScannable('https://unsplash.com/photos/123').scannable).toBe(true);
  });

  it('flags blob URLs as restricted while allowing HLS m3u8 and DASH mpd streams', () => {
    expect(detectMediaRestriction('blob:https://example.com/abc-123').restricted).toBe(true);
    expect(detectMediaRestriction('https://cdn.example.com/live/stream.m3u8').restricted).toBe(false);
    expect(isHlsUrl('https://cdn.example.com/live/stream.m3u8?token=abc')).toBe(true);
    expect(isHlsUrl('https://cdn.example.com/playlist', 'application/vnd.apple.mpegurl')).toBe(true);
    expect(detectMediaRestriction('https://cdn.example.com/vod/manifest.mpd').restricted).toBe(false);
    expect(isDashUrl('https://cdn.example.com/vod/manifest.mpd?token=xyz')).toBe(true);
    expect(isDashUrl('https://cdn.example.com/manifest', 'application/dash+xml')).toBe(true);
    expect(detectStreamType('https://cdn.example.com/vod/manifest.mpd')).toBe('dash');
    expect(detectStreamType('https://cdn.example.com/live/stream.m3u8')).toBe('hls');
    expect(detectStreamType('https://cdn.example.com/clip.mp4')).toBeUndefined();
    expect(detectMediaRestriction('https://cdn.example.com/clip.mp4').restricted).toBe(false);
  });

  it('extracts domains and creates deterministic hashes', () => {
    expect(extractDomain('https://sub.example.com/a.png')).toBe('sub.example.com');
    expect(extractDomain('data:image/gif;base64,R0lGODlh')).toBe('data-url');
    expect(hashString('https://example.com/a.jpg')).toBe(hashString('https://example.com/a.jpg'));
    expect(hashString('https://example.com/a.jpg')).not.toBe(
      hashString('https://example.com/b.jpg')
    );
  });

  it('resolves stream Referer preserving same-origin tab path and preferring cross-origin iframe initiator', () => {
    expect(
      resolveStreamReferer('https://site.example/watch/123', 'https://site.example')
    ).toBe('https://site.example/watch/123');
    expect(
      resolveStreamReferer('https://site.example/watch/123', 'https://embed.player.test')
    ).toBe('https://embed.player.test/');
    expect(resolveStreamReferer('https://site.example/watch/123', undefined)).toBe(
      'https://site.example/watch/123'
    );
    expect(resolveStreamReferer(undefined, 'https://embed.player.test')).toBe(
      'https://embed.player.test/'
    );
  });
});
