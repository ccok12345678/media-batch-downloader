import { describe, expect, it } from 'vitest';
import { mergeExtractedMedia } from '@/background/tab-scanner';

describe('tab-scanner cross-tab deduplication', () => {
  it('merges identical normalized URLs across tabs while preserving all sourceTabIds and best dimensions', () => {
    const tabA = { id: 101, title: 'Gallery A', url: 'https://a.example.com' } as chrome.tabs.Tab;
    const tabB = { id: 102, title: 'Gallery B', url: 'https://b.example.com' } as chrome.tabs.Tab;

    const merged = mergeExtractedMedia([
      {
        tab: tabA,
        rawItems: [
          {
            url: 'https://cdn.example.com/shared.jpg#v1',
            type: 'image',
            width: 640,
            height: 480,
          },
          {
            url: 'https://cdn.example.com/only-a.png',
            type: 'image',
            width: 1024,
            height: 768,
          },
        ],
      },
      {
        tab: tabB,
        rawItems: [
          {
            url: 'https://cdn.example.com/shared.jpg',
            type: 'image',
            width: 1920,
            height: 1080,
          },
          {
            url: 'https://cdn.example.com/only-b.mp4',
            type: 'video',
          },
        ],
      },
    ]);

    expect(merged).toHaveLength(3);
    const shared = merged.find((i) => i.url === 'https://cdn.example.com/shared.jpg');
    expect(shared?.sourceTabIds).toEqual([101, 102]);
    expect(shared?.width).toBe(1920);
    expect(shared?.height).toBe(1080);
  });
});
