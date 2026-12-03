import { describe, expect, it } from 'vitest';
import { parseSettingsBundle, serializeSettingsBundle } from '@/shared/settings-io';
import { DEFAULT_USER_SETTINGS } from '@/shared/storage';
import { createDefaultFilterConfig } from '@/shared/filter-engine';

describe('settings-io import/export', () => {
  it('round-trips settings, filter presets, and recent subdirs cleanly', () => {
    const filter = createDefaultFilterConfig();
    filter.mediaTypes = ['image'];
    filter.extensions = ['jpg', 'webp'];
    filter.minWidth = 800;

    const json = serializeSettingsBundle({
      settings: {
        ...DEFAULT_USER_SETTINGS,
        concurrency: 6,
        defaultLocation: { subdir: 'Photos/{date}', conflictAction: 'overwrite' },
      },
      filterPresets: [
        {
          id: 'p1',
          name: 'HD Photos',
          filter,
          createdAt: 1700000000000,
        },
      ],
      recentSubdirs: ['Photos/{date}', 'Archive'],
    });

    const parsed = parseSettingsBundle(json);
    expect(parsed.settings.concurrency).toBe(6);
    expect(parsed.settings.defaultLocation.subdir).toBe('Photos/{date}');
    expect(parsed.settings.defaultLocation.conflictAction).toBe('overwrite');
    expect(parsed.filterPresets).toHaveLength(1);
    expect(parsed.filterPresets[0].name).toBe('HD Photos');
    expect(parsed.filterPresets[0].filter.minWidth).toBe(800);
    expect(parsed.recentSubdirs).toEqual(['Photos/{date}', 'Archive']);
  });

  it('rejects malformed JSON or unsupported schema versions', () => {
    expect(() => parseSettingsBundle('{not valid')).toThrow();
    expect(() => parseSettingsBundle(JSON.stringify({ schemaVersion: 99 }))).toThrow();
  });

  it('clamps out-of-range concurrency values safely on import', () => {
    const json = JSON.stringify({
      schemaVersion: 1,
      settings: { concurrency: 999 },
      filterPresets: [],
      recentSubdirs: [],
    });
    const parsed = parseSettingsBundle(json);
    expect(parsed.settings.concurrency).toBe(10);
  });
});
