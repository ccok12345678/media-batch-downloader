import { describe, expect, it } from 'vitest';
import { resolveFinalRelativePath } from '@/background/filename-resolver';

describe('filename-resolver', () => {
  it('completes missing extension using MIME type from response', () => {
    expect(resolveFinalRelativePath('Batch/image_001', 'image/webp')).toBe('Batch/image_001.webp');
    expect(resolveFinalRelativePath('clip_01', 'video/mp4; codecs="avc1"')).toBe('clip_01.mp4');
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
});
