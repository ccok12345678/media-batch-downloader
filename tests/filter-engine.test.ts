import { describe, expect, it } from 'vitest';
import {
  computeDomainCounts,
  computeExtensionCounts,
  createDefaultFilterConfig,
  filterMediaItems,
} from '@/shared/filter-engine';
import type { MediaItem } from '@/shared/types';

const SAMPLE_ITEMS: MediaItem[] = [
  {
    id: '1',
    url: 'https://cdn.alpha.com/gallery/IMG_001.jpg',
    type: 'image',
    ext: 'jpg',
    originalFilename: 'IMG_001',
    width: 1920,
    height: 1080,
    fileSize: 520_000,
    sourceTabIds: [10],
    primaryTabTitle: 'Alpha Gallery',
    primaryTabUrl: 'https://alpha.com',
    domain: 'cdn.alpha.com',
  },
  {
    id: '2',
    url: 'https://cdn.alpha.com/icons/tiny-logo.png',
    type: 'image',
    ext: 'png',
    originalFilename: 'tiny-logo',
    width: 32,
    height: 32,
    fileSize: 2_400,
    sourceTabIds: [10, 20],
    primaryTabTitle: 'Alpha Gallery',
    primaryTabUrl: 'https://alpha.com',
    domain: 'cdn.alpha.com',
  },
  {
    id: '3',
    url: 'https://media.beta.org/videos/Demo_Clip.mp4',
    type: 'video',
    ext: 'mp4',
    originalFilename: 'Demo_Clip',
    width: 1280,
    height: 720,
    fileSize: 8_400_000,
    sourceTabIds: [20],
    primaryTabTitle: 'Beta Videos',
    primaryTabUrl: 'https://beta.org',
    domain: 'media.beta.org',
  },
  {
    id: '4',
    url: 'https://media.beta.org/dynamic/image?id=42',
    type: 'image',
    ext: '',
    originalFilename: 'image',
    sourceTabIds: [20],
    primaryTabTitle: 'Beta Videos',
    primaryTabUrl: 'https://beta.org',
    domain: 'media.beta.org',
  },
  {
    id: '5',
    url: 'blob:https://media.beta.org/stream-999',
    type: 'video',
    ext: '',
    originalFilename: 'stream-999',
    sourceTabIds: [20],
    primaryTabTitle: 'Beta Videos',
    primaryTabUrl: 'https://beta.org',
    domain: 'media.beta.org',
    restricted: true,
    restrictionReason: '串流／Blob 媒體，暫不支援直接下載',
  },
];

describe('filter-engine', () => {
  it('applies OR within extensions and AND across dimensions', () => {
    const config = createDefaultFilterConfig();
    config.mediaTypes = ['image'];
    config.extensions = ['jpg', 'png'];
    config.minWidth = 100;

    const { items, errors } = filterMediaItems(SAMPLE_ITEMS, config);
    expect(errors).toEqual({});
    expect(items.map((i) => i.id)).toEqual(['1']);
  });

  it('supports unknown extension filtering', () => {
    const config = createDefaultFilterConfig();
    config.extensions = ['unknown'];
    const { items } = filterMediaItems(SAMPLE_ITEMS, config);
    expect(items.map((i) => i.id)).toEqual(['4', '5']);
  });

  it('filters by source tabIds with multi-tab overlap', () => {
    const config = createDefaultFilterConfig();
    config.tabIds = [10];
    const { items } = filterMediaItems(SAMPLE_ITEMS, config);
    expect(items.map((i) => i.id)).toEqual(['1', '2']);
  });

  it('supports URL and filename include/exclude and regex with case sensitivity', () => {
    const config = createDefaultFilterConfig();
    config.filenameInclude = '^IMG_\\d+\\.jpg$';
    config.filenameUseRegex = true;
    config.filenameCaseSensitive = true;
    expect(filterMediaItems(SAMPLE_ITEMS, config).items.map((i) => i.id)).toEqual(['1']);

    config.filenameInclude = '^img_\\d+\\.jpg$';
    expect(filterMediaItems(SAMPLE_ITEMS, config).items).toHaveLength(0);

    config.filenameCaseSensitive = false;
    expect(filterMediaItems(SAMPLE_ITEMS, config).items.map((i) => i.id)).toEqual(['1']);
  });

  it('gracefully handles invalid Regex without throwing and returns error metadata', () => {
    const config = createDefaultFilterConfig();
    config.urlInclude = '[unclosed-group';
    config.urlUseRegex = true;

    const { items, errors } = filterMediaItems(SAMPLE_ITEMS, config);
    expect(errors.urlInclude).toBeTruthy();
    expect(items).toHaveLength(SAMPLE_ITEMS.length);
  });

  it('supports URL exclude and restricted hiding', () => {
    const config = createDefaultFilterConfig();
    config.urlExclude = 'tiny-logo';
    config.hideRestricted = true;

    const { items } = filterMediaItems(SAMPLE_ITEMS, config);
    expect(items.map((i) => i.id)).toEqual(['1', '3', '4']);
  });

  it('computes extension and domain counts sorted by frequency', () => {
    const extCounts = computeExtensionCounts(SAMPLE_ITEMS);
    expect(extCounts[0]).toEqual({ ext: 'unknown', count: 2 });
    expect(extCounts).toContainEqual({ ext: 'jpg', count: 1 });
    expect(extCounts).toContainEqual({ ext: 'mp4', count: 1 });

    const domainCounts = computeDomainCounts(SAMPLE_ITEMS);
    expect(domainCounts[0]).toEqual({ domain: 'media.beta.org', count: 3 });
    expect(domainCounts[1]).toEqual({ domain: 'cdn.alpha.com', count: 2 });
  });
});
