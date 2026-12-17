import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useMediaStore } from '@/sidepanel/stores/mediaStore';
import { DEFAULT_USER_SETTINGS, STORAGE_KEYS } from '@/shared/storage';
import type { UserSettings } from '@/shared/types';

type StorageListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string
) => void;
type TabUpdatedListener = (
  tabId: number,
  changeInfo: chrome.tabs.OnUpdatedInfo,
  tab: chrome.tabs.Tab
) => void;

describe('mediaStore tabTitle and settings sync', () => {
  let storageListeners: Set<StorageListener>;
  let tabUpdatedListeners: Set<TabUpdatedListener>;
  let syncSettings: UserSettings;
  let liveTab: chrome.tabs.Tab;

  beforeEach(() => {
    setActivePinia(createPinia());
    storageListeners = new Set();
    tabUpdatedListeners = new Set();
    syncSettings = structuredClone(DEFAULT_USER_SETTINGS);
    liveTab = {
      id: 42,
      windowId: 1,
      title: 'Initial List Page',
      url: 'https://video.example.com/list',
      active: true,
    } as chrome.tabs.Tab;

    vi.stubGlobal('chrome', {
      storage: {
        sync: {
          get: vi.fn(async () => ({ [STORAGE_KEYS.USER_SETTINGS]: structuredClone(syncSettings) })),
        },
        local: {
          get: vi.fn(async () => ({})),
        },
        session: {
          get: vi.fn(async () => ({})),
        },
        onChanged: {
          addListener: vi.fn((fn: StorageListener) => storageListeners.add(fn)),
          removeListener: vi.fn((fn: StorageListener) => storageListeners.delete(fn)),
        },
      },
      tabs: {
        get: vi.fn(async () => ({ ...liveTab })),
        onUpdated: {
          addListener: vi.fn((fn: TabUpdatedListener) => tabUpdatedListeners.add(fn)),
          removeListener: vi.fn((fn: TabUpdatedListener) => tabUpdatedListeners.delete(fn)),
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses fresh live tab title when HLS stream is captured after SPA navigation', async () => {
    const store = useMediaStore();
    store.tabs = [
      {
        id: 42,
        windowId: 1,
        title: 'Initial List Page',
        url: 'https://video.example.com/list',
        domain: 'video.example.com',
        active: true,
        scannable: true,
      },
    ];
    store.scannedTabIds = [42];
    store.renameConfig.enabled = true;
    store.renameConfig.template = '{tabTitle}';
    store.bindLiveHlsWatcher();

    // User navigates in the same tab and plays a video without manually re-scanning
    liveTab = {
      ...liveTab,
      title: 'Episode 01 - Amazing Video',
      url: 'https://video.example.com/watch/ep01',
    };

    for (const listener of storageListeners) {
      listener(
        {
          [STORAGE_KEYS.HLS_STREAM_CACHE]: {
            newValue: {
              '42': [
                {
                  url: 'https://cdn.example.com/ep01/master.m3u8',
                  streamType: 'hls',
                  capturedAt: Date.now(),
                },
              ],
            },
          },
        },
        'session'
      );
    }

    await vi.waitFor(() => expect(store.items).toHaveLength(1));
    expect(store.items[0].primaryTabTitle).toBe('Episode 01 - Amazing Video');
    expect(store.renamePlan.entries[0].targetFilename).toBe('Episode 01 - Amazing Video.mp4');

    // Subsequent SPA title update on the same URL also updates primaryTabTitle
    for (const listener of tabUpdatedListeners) {
      listener(
        42,
        { title: 'Episode 01 - Updated Title' },
        { ...liveTab, title: 'Episode 01 - Updated Title' }
      );
    }

    expect(store.items[0].primaryTabTitle).toBe('Episode 01 - Updated Title');
    expect(store.renamePlan.entries[0].targetFilename).toBe('Episode 01 - Updated Title.mp4');

    store.unbindLiveHlsWatcher();
    expect(storageListeners.size).toBe(0);
    expect(tabUpdatedListeners.size).toBe(0);
  });

  it('syncs updated userSettings from options page into an already-open side panel', async () => {
    const store = useMediaStore();
    await store.initPreferences();
    store.bindLiveHlsWatcher();

    expect(store.renameConfig.enabled).toBe(false);
    expect(store.renameConfig.template).toBe('{name}');

    // User saves {tabTitle} template in Options page while side panel is open
    syncSettings = {
      ...syncSettings,
      defaultRename: {
        ...syncSettings.defaultRename,
        enabled: true,
        template: '{tabTitle}',
      },
    };

    for (const listener of storageListeners) {
      listener(
        {
          [STORAGE_KEYS.USER_SETTINGS]: {
            newValue: structuredClone(syncSettings),
          },
        },
        'sync'
      );
    }

    await vi.waitFor(() => expect(store.renameConfig.enabled).toBe(true));
    expect(store.renameConfig.template).toBe('{tabTitle}');

    // Once user locally overrides renameConfig in side panel, later option updates don't clobber it
    store.renameConfig.template = 'custom_local';
    syncSettings = {
      ...syncSettings,
      defaultRename: {
        ...syncSettings.defaultRename,
        enabled: true,
        template: '{domain}_{index:03d}',
      },
    };

    for (const listener of storageListeners) {
      listener(
        {
          [STORAGE_KEYS.USER_SETTINGS]: {
            newValue: structuredClone(syncSettings),
          },
        },
        'sync'
      );
    }

    await new Promise((r) => setTimeout(r, 10));
    expect(store.renameConfig.template).toBe('custom_local');

    store.unbindLiveHlsWatcher();
  });
});
