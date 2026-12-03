import type {
  DownloadQueueState,
  FilterPreset,
  ScanTabsResult,
  UserSettings,
} from './types';

export const DEFAULT_USER_SETTINGS: UserSettings = {
  defaultLocation: {
    subdir: '',
    conflictAction: 'uniquify',
  },
  defaultRename: {
    enabled: false,
    template: '{name}',
    startIndex: 1,
    step: 1,
    padLength: 3,
    prefix: '',
    suffix: '',
    findText: '',
    replaceText: '',
    useRegex: false,
    caseTransform: 'none',
  },
  concurrency: 3,
  scanPreferences: {
    includeBackgroundImages: true,
    includeSvg: false,
    includeIframes: false,
    defaultMinSize: 0,
  },
  notificationsEnabled: true,
};

export const STORAGE_KEYS = {
  USER_SETTINGS: 'userSettings',
  FILTER_PRESETS: 'filterPresets',
  RECENT_SUBDIRS: 'recentSubdirs',
  DOWNLOAD_QUEUE: 'downloadQueue',
  LAST_SCAN_RESULT: 'lastScanResult',
  ACTIVE_SCAN_OPTIONS: 'activeScanOptions',
  TAB_SCAN_CACHE: 'tabScanCache',
  INJECTED_TABS: 'injectedTabs',
  HLS_STREAM_CACHE: 'hlsStreamCache',
} as const;

export async function getUserSettings(): Promise<UserSettings> {
  try {
    const result = await chrome.storage.sync.get(STORAGE_KEYS.USER_SETTINGS);
    const stored = result[STORAGE_KEYS.USER_SETTINGS] as Partial<UserSettings> | undefined;
    if (!stored) return structuredClone(DEFAULT_USER_SETTINGS);
    return {
      defaultLocation: {
        ...DEFAULT_USER_SETTINGS.defaultLocation,
        ...(stored.defaultLocation ?? {}),
      },
      defaultRename: {
        ...DEFAULT_USER_SETTINGS.defaultRename,
        ...(stored.defaultRename ?? {}),
      },
      concurrency:
        typeof stored.concurrency === 'number'
          ? Math.max(1, Math.min(10, Math.round(stored.concurrency)))
          : DEFAULT_USER_SETTINGS.concurrency,
      scanPreferences: {
        ...DEFAULT_USER_SETTINGS.scanPreferences,
        ...(stored.scanPreferences ?? {}),
      },
      notificationsEnabled:
        typeof stored.notificationsEnabled === 'boolean'
          ? stored.notificationsEnabled
          : DEFAULT_USER_SETTINGS.notificationsEnabled,
    };
  } catch (err) {
    console.warn('[storage] Failed to read user settings, using defaults:', err);
    return structuredClone(DEFAULT_USER_SETTINGS);
  }
}

export async function saveUserSettings(settings: UserSettings): Promise<void> {
  await chrome.storage.sync.set({
    [STORAGE_KEYS.USER_SETTINGS]: settings,
  });
}

export async function getRecentSubdirs(): Promise<string[]> {
  try {
    const result = await chrome.storage.local.get(STORAGE_KEYS.RECENT_SUBDIRS);
    const list = result[STORAGE_KEYS.RECENT_SUBDIRS];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function recordRecentSubdir(subdir: string): Promise<string[]> {
  const cleaned = subdir.trim();
  if (!cleaned) return getRecentSubdirs();
  const current = await getRecentSubdirs();
  const updated = [cleaned, ...current.filter((item) => item !== cleaned)].slice(0, 10);
  await chrome.storage.local.set({
    [STORAGE_KEYS.RECENT_SUBDIRS]: updated,
  });
  return updated;
}

export async function getFilterPresets(): Promise<FilterPreset[]> {
  try {
    const result = await chrome.storage.local.get(STORAGE_KEYS.FILTER_PRESETS);
    const list = result[STORAGE_KEYS.FILTER_PRESETS];
    return Array.isArray(list) ? (list as FilterPreset[]) : [];
  } catch {
    return [];
  }
}

export async function saveFilterPresets(presets: FilterPreset[]): Promise<void> {
  await chrome.storage.local.set({
    [STORAGE_KEYS.FILTER_PRESETS]: presets,
  });
}

export async function getDownloadQueueState(): Promise<DownloadQueueState> {
  try {
    const result = await chrome.storage.session.get(STORAGE_KEYS.DOWNLOAD_QUEUE);
    const stored = result[STORAGE_KEYS.DOWNLOAD_QUEUE] as DownloadQueueState | undefined;
    if (stored && Array.isArray(stored.tasks)) {
      return stored;
    }
  } catch {
    // ignore
  }
  return {
    tasks: [],
    downloadIdMap: {},
    concurrency: DEFAULT_USER_SETTINGS.concurrency,
    updatedAt: Date.now(),
  };
}

export async function saveDownloadQueueState(state: DownloadQueueState): Promise<void> {
  await chrome.storage.session.set({
    [STORAGE_KEYS.DOWNLOAD_QUEUE]: {
      ...state,
      updatedAt: Date.now(),
    },
  });
}

export async function getLastScanResult(): Promise<ScanTabsResult | null> {
  try {
    const result = await chrome.storage.session.get(STORAGE_KEYS.LAST_SCAN_RESULT);
    return (result[STORAGE_KEYS.LAST_SCAN_RESULT] as ScanTabsResult | undefined) ?? null;
  } catch {
    return null;
  }
}

export async function saveLastScanResult(scan: ScanTabsResult): Promise<void> {
  try {
    await chrome.storage.session.set({
      [STORAGE_KEYS.LAST_SCAN_RESULT]: scan,
    });
  } catch (err) {
    console.warn('[storage] Failed to cache scan result:', err);
  }
}
