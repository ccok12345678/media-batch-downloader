import type { FilterConfig, FilterPreset, UserSettings } from './types';
import { DEFAULT_USER_SETTINGS } from './storage';
import { DEFAULT_FILTER_CONFIG } from './filter-engine';

export interface ExportedSettingsBundle {
  schemaVersion: 1;
  exportedAt: string;
  settings: UserSettings;
  filterPresets: FilterPreset[];
  recentSubdirs: string[];
}

export function serializeSettingsBundle(params: {
  settings: UserSettings;
  filterPresets: FilterPreset[];
  recentSubdirs: string[];
}): string {
  const bundle: ExportedSettingsBundle = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    settings: params.settings,
    filterPresets: params.filterPresets,
    recentSubdirs: params.recentSubdirs,
  };
  return JSON.stringify(bundle, null, 2);
}

function sanitizeFilterConfig(raw: unknown): FilterConfig {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Partial<FilterConfig>;
  return {
    ...structuredClone(DEFAULT_FILTER_CONFIG),
    mediaTypes:
      Array.isArray(obj.mediaTypes) && obj.mediaTypes.length > 0
        ? obj.mediaTypes.filter((t): t is 'image' | 'video' => t === 'image' || t === 'video')
        : ['image', 'video'],
    extensions: Array.isArray(obj.extensions)
      ? obj.extensions.filter((e): e is string => typeof e === 'string')
      : [],
    tabIds: [],
    urlInclude: typeof obj.urlInclude === 'string' ? obj.urlInclude : '',
    urlExclude: typeof obj.urlExclude === 'string' ? obj.urlExclude : '',
    urlUseRegex: Boolean(obj.urlUseRegex),
    filenameInclude: typeof obj.filenameInclude === 'string' ? obj.filenameInclude : '',
    filenameExclude: typeof obj.filenameExclude === 'string' ? obj.filenameExclude : '',
    filenameUseRegex: Boolean(obj.filenameUseRegex),
    filenameCaseSensitive: Boolean(obj.filenameCaseSensitive),
    minWidth: typeof obj.minWidth === 'number' && obj.minWidth > 0 ? obj.minWidth : undefined,
    minHeight: typeof obj.minHeight === 'number' && obj.minHeight > 0 ? obj.minHeight : undefined,
    hideRestricted: Boolean(obj.hideRestricted),
  };
}

export function parseSettingsBundle(jsonText: string): {
  settings: UserSettings;
  filterPresets: FilterPreset[];
  recentSubdirs: string[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('設定檔不是有效的 JSON 格式');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('設定檔格式無效');
  }

  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== 1 || !record.settings || typeof record.settings !== 'object') {
    throw new Error('不支援的設定檔版本或缺少 settings 欄位');
  }

  const rawSettings = record.settings as Partial<UserSettings>;
  const settings: UserSettings = {
    defaultLocation: {
      subdir:
        typeof rawSettings.defaultLocation?.subdir === 'string'
          ? rawSettings.defaultLocation.subdir
          : DEFAULT_USER_SETTINGS.defaultLocation.subdir,
      conflictAction:
        rawSettings.defaultLocation?.conflictAction === 'overwrite' ||
        rawSettings.defaultLocation?.conflictAction === 'prompt'
          ? rawSettings.defaultLocation.conflictAction
          : 'uniquify',
    },
    defaultRename: {
      ...structuredClone(DEFAULT_USER_SETTINGS.defaultRename),
      ...(rawSettings.defaultRename ?? {}),
    },
    concurrency:
      typeof rawSettings.concurrency === 'number'
        ? Math.max(1, Math.min(10, Math.round(rawSettings.concurrency)))
        : DEFAULT_USER_SETTINGS.concurrency,
    scanPreferences: {
      includeBackgroundImages:
        typeof rawSettings.scanPreferences?.includeBackgroundImages === 'boolean'
          ? rawSettings.scanPreferences.includeBackgroundImages
          : DEFAULT_USER_SETTINGS.scanPreferences.includeBackgroundImages,
      includeSvg:
        typeof rawSettings.scanPreferences?.includeSvg === 'boolean'
          ? rawSettings.scanPreferences.includeSvg
          : DEFAULT_USER_SETTINGS.scanPreferences.includeSvg,
      includeIframes:
        typeof rawSettings.scanPreferences?.includeIframes === 'boolean'
          ? rawSettings.scanPreferences.includeIframes
          : DEFAULT_USER_SETTINGS.scanPreferences.includeIframes,
      wakeDiscardedTabs:
        typeof rawSettings.scanPreferences?.wakeDiscardedTabs === 'boolean'
          ? rawSettings.scanPreferences.wakeDiscardedTabs
          : DEFAULT_USER_SETTINGS.scanPreferences.wakeDiscardedTabs,
      defaultMinSize:
        typeof rawSettings.scanPreferences?.defaultMinSize === 'number' &&
        rawSettings.scanPreferences.defaultMinSize >= 0
          ? Math.round(rawSettings.scanPreferences.defaultMinSize)
          : DEFAULT_USER_SETTINGS.scanPreferences.defaultMinSize,
    },
    notificationsEnabled:
      typeof rawSettings.notificationsEnabled === 'boolean'
        ? rawSettings.notificationsEnabled
        : DEFAULT_USER_SETTINGS.notificationsEnabled,
  };

  const rawPresets = Array.isArray(record.filterPresets) ? record.filterPresets : [];
  const filterPresets: FilterPreset[] = rawPresets
    .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
    .map((p, idx) => ({
      id: typeof p.id === 'string' && p.id ? p.id : `preset_${Date.now()}_${idx}`,
      name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : `預設集 ${idx + 1}`,
      filter: sanitizeFilterConfig(p.filter),
      createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
    }));

  const recentSubdirs = Array.isArray(record.recentSubdirs)
    ? record.recentSubdirs.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 10)
    : [];

  return { settings, filterPresets, recentSubdirs };
}
