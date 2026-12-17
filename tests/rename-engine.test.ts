import { describe, expect, it } from 'vitest';
import {
  buildBatchRenamePlan,
  sanitizeFilenameWithExt,
  sanitizeRelativeSubdir,
  sanitizeSegment,
} from '@/shared/rename-engine';
import { DEFAULT_USER_SETTINGS } from '@/shared/storage';
import type { MediaItem } from '@/shared/types';

const FIXED_DATE = new Date(2026, 11, 3, 14, 5, 9); // 2026-12-03 14:05:09

const SAMPLE_ITEMS: MediaItem[] = [
  {
    id: 'm1',
    url: 'https://cdn.example.com/p/photo_one.jpg',
    type: 'image',
    ext: 'jpg',
    originalFilename: 'photo_one',
    width: 1920,
    height: 1080,
    sourceTabIds: [1],
    primaryTabTitle: 'Gallery: Best/Shots? 2026*',
    primaryTabUrl: 'https://example.com',
    domain: 'cdn.example.com',
  },
  {
    id: 'm2',
    url: 'https://cdn.example.com/p/photo_two.png',
    type: 'image',
    ext: 'png',
    originalFilename: 'photo_two',
    width: 800,
    height: 600,
    sourceTabIds: [1],
    primaryTabTitle: 'Gallery: Best/Shots? 2026*',
    primaryTabUrl: 'https://example.com',
    domain: 'cdn.example.com',
  },
  {
    id: 'm3',
    url: 'https://api.example.com/image?id=77',
    type: 'image',
    ext: '',
    originalFilename: 'image',
    sourceTabIds: [1],
    primaryTabTitle: 'Dynamic API',
    primaryTabUrl: 'https://api.example.com',
    domain: 'api.example.com',
  },
];

describe('rename-engine', () => {
  it('sanitizes illegal characters, leading/trailing dots, Windows reserved names, and long names', () => {
    expect(sanitizeSegment('a/b\\c:d*e?f"g<h>i|j...')).toBe('a_b_c_d_e_f_g_h_i_j');
    expect(sanitizeSegment('...NET 9 Tutorial')).toBe('NET 9 Tutorial');
    expect(sanitizeSegment('...')).toBe('media');
    expect(sanitizeSegment('CON')).toBe('CON_');
    expect(sanitizeSegment('nul')).toBe('nul_');
    expect(sanitizeSegment('COM1')).toBe('COM1_');
    expect(sanitizeSegment('   ')).toBe('media');

    const longName = 'x'.repeat(200);
    expect(sanitizeSegment(longName, 120).length).toBeLessThanOrEqual(120);
    expect(sanitizeFilenameWithExt('hello', '.JPG')).toBe('hello.jpg');
  });

  it('sanitizes relative subdirs and blocks absolute paths and path traversal', () => {
    expect(sanitizeRelativeSubdir('C:\\Users\\..\\Media/2026-12-03/')).toBe('Users/Media/2026-12-03');
    expect(sanitizeRelativeSubdir('/../../etc/passwd')).toBe('etc/passwd');
    expect(sanitizeRelativeSubdir('   ')).toBe('');
  });

  it('expands template tokens, padded sequence numbers, subdir variables, and transforms', () => {
    const rename = {
      ...DEFAULT_USER_SETTINGS.defaultRename,
      enabled: true,
      template: '{tabTitle}_{index:04d}_{width}x{height}',
      startIndex: 10,
      step: 5,
      prefix: 'pre_',
      suffix: '_end',
      findText: '_',
      replaceText: '-',
      useRegex: false,
      caseTransform: 'lower' as const,
    };
    const location = {
      subdir: 'Batch/{date}/{type}',
      conflictAction: 'uniquify' as const,
    };

    const { entries, regexError } = buildBatchRenamePlan(
      SAMPLE_ITEMS.slice(0, 2),
      rename,
      location,
      {},
      FIXED_DATE
    );

    expect(regexError).toBeUndefined();
    expect(entries[0].targetSubdir).toBe('Batch/2026-12-03/image');
    expect(entries[0].targetFilename).toBe('pre_gallery- best-shots- 2026--0010-1920x1080_end.jpg');
    expect(entries[1].targetFilename).toBe('pre_gallery- best-shots- 2026--0015-800x600_end.png');
  });

  it('handles regex find-replace and safely reports invalid regex without throwing', () => {
    const validRename = {
      ...DEFAULT_USER_SETTINGS.defaultRename,
      enabled: true,
      template: '{name}',
      findText: 'photo_(\\w+)',
      replaceText: 'img-$1',
      useRegex: true,
    };
    const res1 = buildBatchRenamePlan(
      SAMPLE_ITEMS.slice(0, 1),
      validRename,
      { subdir: '', conflictAction: 'uniquify' },
      {},
      FIXED_DATE
    );
    expect(res1.entries[0].targetFilename).toBe('img-one.jpg');

    const invalidRename = {
      ...validRename,
      findText: '[broken',
    };
    const res2 = buildBatchRenamePlan(
      SAMPLE_ITEMS.slice(0, 1),
      invalidRename,
      { subdir: '', conflictAction: 'uniquify' },
      {},
      FIXED_DATE
    );
    expect(res2.regexError).toBeTruthy();
    expect(res2.entries[0].targetFilename).toBe('photo_one.jpg');
  });

  it('deduplicates colliding output paths within the same batch and supports manual overrides', () => {
    const rename = {
      ...DEFAULT_USER_SETTINGS.defaultRename,
      enabled: true,
      template: 'same_name',
    };
    const duplicateItems: MediaItem[] = [
      { ...SAMPLE_ITEMS[0], id: 'a' },
      { ...SAMPLE_ITEMS[0], id: 'b' },
      { ...SAMPLE_ITEMS[0], id: 'c' },
    ];

    const { entries } = buildBatchRenamePlan(
      duplicateItems,
      rename,
      { subdir: 'out', conflictAction: 'uniquify' },
      { c: 'custom_final.jpg' },
      FIXED_DATE
    );

    expect(entries[0].targetRelativePath).toBe('out/same_name.jpg');
    expect(entries[0].collisionResolved).toBe(false);
    expect(entries[1].targetRelativePath).toBe('out/same_name_1.jpg');
    expect(entries[1].collisionResolved).toBe(true);
    expect(entries[2].targetRelativePath).toBe('out/custom_final.jpg');
    expect(entries[2].isManualOverride).toBe(true);
  });

  it('preserves extensionless stem when item has no known extension', () => {
    const { entries } = buildBatchRenamePlan(
      [SAMPLE_ITEMS[2]],
      { ...DEFAULT_USER_SETTINGS.defaultRename, enabled: false },
      { subdir: 'api', conflictAction: 'uniquify' },
      {},
      FIXED_DATE
    );
    expect(entries[0].ext).toBe('');
    expect(entries[0].targetRelativePath).toBe('api/image');
  });
});
