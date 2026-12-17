import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  invalidateTabScanState,
  listScannableTabs,
  mergeExtractedMedia,
  scanTabs,
} from '@/background/tab-scanner';

function createMemoryStorage() {
  const store = new Map<string, unknown>();
  return {
    store,
    get: vi.fn(async (key?: string | string[] | null) => {
      if (typeof key === 'string') {
        return key in Object.fromEntries(store) ? { [key]: store.get(key) } : {};
      }
      return Object.fromEntries(store);
    }),
    set: vi.fn(async (obj: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(obj)) {
        store.set(k, structuredClone(v));
      }
    }),
    remove: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  };
}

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
            normalized: true,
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
            normalized: true,
          },
          {
            url: 'https://cdn.example.com/only-b.mp4',
            type: 'video',
            normalized: true,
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

describe('tab-scanner multi-tab performance optimizations', () => {
  let syncStorage: ReturnType<typeof createMemoryStorage>;
  let localStorageMock: ReturnType<typeof createMemoryStorage>;
  let sessionStorageMock: ReturnType<typeof createMemoryStorage>;
  let queryMock: ReturnType<typeof vi.fn>;
  let executeScriptMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    syncStorage = createMemoryStorage();
    localStorageMock = createMemoryStorage();
    sessionStorageMock = createMemoryStorage();
    queryMock = vi.fn();
    executeScriptMock = vi.fn();

    vi.stubGlobal('chrome', {
      storage: {
        sync: syncStorage,
        local: localStorageMock,
        session: sessionStorageMock,
      },
      tabs: {
        query: queryMock,
      },
      scripting: {
        executeScript: executeScriptMock,
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('skips discarded (sleeping) tabs in listScannableTabs and scanTabs', async () => {
    const mockTabs = [
      { id: 1, windowId: 1, title: 'Active', url: 'https://a.example.com', active: true, discarded: false },
      { id: 2, windowId: 1, title: 'Sleeping', url: 'https://b.example.com', active: false, discarded: true },
    ] as chrome.tabs.Tab[];
    queryMock.mockResolvedValue(mockTabs);
    executeScriptMock.mockResolvedValue([
      {
        result: [{ url: 'https://a.example.com/1.jpg', type: 'image', normalized: true }],
      },
    ]);

    const listed = await listScannableTabs(false);
    expect(listed[0].scannable).toBe(true);
    expect(listed[1].scannable).toBe(false);
    expect(listed[1].discarded).toBe(true);

    const scanResult = await scanTabs({ tabIds: [1, 2] });
    expect(scanResult.scannedTabIds).toEqual([1]);
    expect(scanResult.skippedTabs).toHaveLength(1);
    expect(scanResult.skippedTabs[0].tabId).toBe(2);
    expect(scanResult.skippedTabs[0].reason).toContain('休眠');
    // Only 1 single executeScript call for the non-discarded tab (injectImmediately + allFrames: false)
    expect(executeScriptMock).toHaveBeenCalledTimes(1);
    expect(executeScriptMock.mock.calls[0][0].target).toEqual({ tabId: 1, allFrames: false });
    expect(executeScriptMock.mock.calls[0][0].injectImmediately).toBe(true);
  });

  it('enforces concurrency pool limit and streams per-tab results incrementally', async () => {
    const mockTabs = Array.from({ length: 5 }, (_, i) => ({
      id: i + 1,
      windowId: 1,
      title: `Tab ${i + 1}`,
      url: `https://site${i + 1}.example.com`,
      active: i === 0,
      discarded: false,
    })) as chrome.tabs.Tab[];
    queryMock.mockResolvedValue(mockTabs);

    let inFlight = 0;
    let peakInFlight = 0;
    executeScriptMock.mockImplementation(async (req: { target: { tabId: number } }) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      return [
        {
          result: [
            {
              url: `https://cdn.example.com/tab-${req.target.tabId}.jpg`,
              type: 'image',
              normalized: true,
            },
          ],
        },
      ];
    });

    const streamedCompletions: number[] = [];
    const onStart = vi.fn();

    const result = await scanTabs({
      tabIds: [1, 2, 3, 4, 5],
      concurrency: 2,
      onStart,
      onTabResult: ({ completedTabs }) => {
        streamedCompletions.push(completedTabs);
      },
    });

    expect(onStart).toHaveBeenCalledWith({ totalTabs: 5, skippedTabs: [] });
    expect(peakInFlight).toBeLessThanOrEqual(2);
    expect(streamedCompletions).toEqual([1, 2, 3, 4, 5]);
    expect(result.items).toHaveLength(5);
    expect(result.scannedTabIds).toHaveLength(5);
  });

  it('times out stalled tabs without blocking healthy tabs', async () => {
    const mockTabs = [
      { id: 1, windowId: 1, title: 'Fast', url: 'https://fast.example.com', active: true, discarded: false },
      { id: 2, windowId: 1, title: 'Hung', url: 'https://hung.example.com', active: false, discarded: false },
    ] as chrome.tabs.Tab[];
    queryMock.mockResolvedValue(mockTabs);

    executeScriptMock.mockImplementation((req: { target: { tabId: number } }) => {
      if (req.target.tabId === 2) {
        return new Promise(() => {
          // Never resolves
        });
      }
      return Promise.resolve([
        { result: [{ url: 'https://fast.example.com/ok.png', type: 'image', normalized: true }] },
      ]);
    });

    const skippedEvents: number[] = [];
    const result = await scanTabs({
      tabIds: [1, 2],
      timeoutMs: 30,
      retryOnTimeout: false,
      onTabSkipped: ({ skipped }) => skippedEvents.push(skipped.tabId),
    });

    expect(result.scannedTabIds).toEqual([1]);
    expect(result.items).toHaveLength(1);
    expect(result.skippedTabs).toHaveLength(1);
    expect(result.skippedTabs[0].tabId).toBe(2);
    expect(result.skippedTabs[0].reason).toContain('逾時');
    expect(result.skippedTabs[0].retryable).toBe(true);
    expect(skippedEvents).toEqual([2]);
  });

  it('automatically retries timed-out tab with lightweight scan and caps per-domain concurrency', async () => {
    const mockTabs = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      windowId: 1,
      title: `Photo ${i + 1}`,
      url: `https://imx.to/i/photo_${i + 1}.jpg`,
      active: i === 0,
      discarded: false,
      status: 'complete',
    })) as chrome.tabs.Tab[];
    queryMock.mockResolvedValue(mockTabs);

    let inFlight = 0;
    let peakSameDomainInFlight = 0;
    let tab3Attempts = 0;

    executeScriptMock.mockImplementation(
      async (req: { target: { tabId: number }; files?: string[] }) => {
        if (!req.files) {
          // One-shot options setter during lightweight retry
          return [{ result: undefined }];
        }
        inFlight++;
        peakSameDomainInFlight = Math.max(peakSameDomainInFlight, inFlight);

        if (req.target.tabId === 3) {
          tab3Attempts++;
          if (tab3Attempts === 1) {
            // Simulate first attempt hanging past timeout
            inFlight--;
            return new Promise(() => {});
          }
        }

        await new Promise((r) => setTimeout(r, 12));
        inFlight--;
        return [
          {
            result: [
              {
                url: `https://imx.to/u/i/photo_${req.target.tabId}.jpg`,
                type: 'image',
                normalized: true,
              },
            ],
          },
        ];
      }
    );

    const result = await scanTabs({
      tabIds: [1, 2, 3, 4, 5, 6],
      concurrency: 6,
      perDomainConcurrency: 2,
      timeoutMs: 40,
      retryOnTimeout: true,
    });

    // Per-domain concurrency cap kept <= 2 even though overall concurrency is 6
    expect(peakSameDomainInFlight).toBeLessThanOrEqual(2);
    // Tab 3 recovered automatically on lightweight retry!
    expect(tab3Attempts).toBe(2);
    expect(result.skippedTabs).toHaveLength(0);
    expect(result.scannedTabIds).toHaveLength(6);
    expect(result.items).toHaveLength(6);
  });

  it('caches untouched background tabs, reuses injected extractor on forceRefresh, and invalidates on update', async () => {
    const mockTabs = [
      { id: 1, windowId: 1, title: 'Active', url: 'https://a.example.com', active: true, discarded: false },
      { id: 2, windowId: 1, title: 'Background', url: 'https://b.example.com', active: false, discarded: false },
    ] as chrome.tabs.Tab[];
    queryMock.mockResolvedValue(mockTabs);

    executeScriptMock.mockImplementation(async (req: { target: { tabId: number }; files?: string[]; func?: unknown }) => {
      return [
        {
          result: [
            {
              url: `https://cdn.example.com/t${req.target.tabId}.jpg`,
              type: 'image',
              normalized: true,
            },
          ],
        },
      ];
    });

    // First scan: both tabs injected via 1 file call each
    const first = await scanTabs({ tabIds: [1, 2] });
    expect(first.cachedHits).toBe(0);
    expect(executeScriptMock).toHaveBeenCalledTimes(2);
    expect(executeScriptMock.mock.calls[0][0].files).toEqual(['content/media-extractor.js']);

    // Wait one microtask for async session cache persistence
    await Promise.resolve();
    await Promise.resolve();

    // Second scan (normal): background tab (2) hits cache, active tab (1) scans fresh via reused func
    executeScriptMock.mockClear();
    const second = await scanTabs({ tabIds: [1, 2] });
    expect(second.cachedHits).toBe(1);
    expect(executeScriptMock).toHaveBeenCalledTimes(1);
    expect(executeScriptMock.mock.calls[0][0].target.tabId).toBe(1);
    expect(typeof executeScriptMock.mock.calls[0][0].func).toBe('function');

    // Third scan with forceRefresh: both tabs scan fresh using reused func (no file re-injection)
    executeScriptMock.mockClear();
    const third = await scanTabs({ tabIds: [1, 2], forceRefresh: true });
    expect(third.cachedHits).toBe(0);
    expect(executeScriptMock).toHaveBeenCalledTimes(2);
    expect(executeScriptMock.mock.calls.every((c) => typeof c[0].func === 'function')).toBe(true);

    // Invalidate tab 2 -> next scan re-injects file for tab 2
    await invalidateTabScanState(2);
    executeScriptMock.mockClear();
    await scanTabs({ tabIds: [2] });
    expect(executeScriptMock).toHaveBeenCalledTimes(1);
    expect(executeScriptMock.mock.calls[0][0].files).toEqual(['content/media-extractor.js']);
  });

  it('wakes discarded tabs in background, caps wake concurrency, and auto re-discards after scanning', async () => {
    const updatedListeners = new Set<
      (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void
    >();
    const removedListeners = new Set<(tabId: number) => void>();

    const tabStates = new Map<number, chrome.tabs.Tab>([
      [
        1,
        {
          id: 1,
          windowId: 1,
          title: 'Active',
          url: 'https://a.example.com',
          active: true,
          discarded: false,
          status: 'complete',
        } as chrome.tabs.Tab,
      ],
      [
        2,
        {
          id: 2,
          windowId: 1,
          title: 'Sleeping 1',
          url: 'https://b.example.com',
          active: false,
          discarded: true,
          status: 'unloaded',
        } as chrome.tabs.Tab,
      ],
      [
        3,
        {
          id: 3,
          windowId: 1,
          title: 'Sleeping 2',
          url: 'https://c.example.com',
          active: false,
          discarded: true,
          status: 'unloaded',
        } as chrome.tabs.Tab,
      ],
      [
        4,
        {
          id: 4,
          windowId: 1,
          title: 'Sleeping System',
          url: 'chrome://settings',
          active: false,
          discarded: true,
          status: 'unloaded',
        } as chrome.tabs.Tab,
      ],
    ]);

    let awakeDiscardedInFlight = 0;
    let peakAwakeDiscarded = 0;

    const reloadMock = vi.fn(async (tabId: number) => {
      const current = tabStates.get(tabId);
      if (!current) return;
      awakeDiscardedInFlight++;
      peakAwakeDiscarded = Math.max(peakAwakeDiscarded, awakeDiscardedInFlight);
      const loadingTab = { ...current, discarded: false, status: 'loading' } as chrome.tabs.Tab;
      tabStates.set(tabId, loadingTab);
      setTimeout(() => {
        const doneTab = { ...loadingTab, status: 'complete' } as chrome.tabs.Tab;
        tabStates.set(tabId, doneTab);
        for (const fn of updatedListeners) {
          fn(tabId, { status: 'complete' }, doneTab);
        }
      }, 15);
    });

    const discardMock = vi.fn(async (tabId: number) => {
      const current = tabStates.get(tabId);
      if (current) {
        tabStates.set(tabId, { ...current, discarded: true } as chrome.tabs.Tab);
      }
      awakeDiscardedInFlight = Math.max(0, awakeDiscardedInFlight - 1);
    });

    const getMock = vi.fn(async (tabId: number) => {
      const found = tabStates.get(tabId);
      if (!found) throw new Error('No tab');
      return found;
    });

    const updateMock = vi.fn();

    queryMock.mockImplementation(async () => Array.from(tabStates.values()));

    vi.stubGlobal('chrome', {
      storage: {
        sync: syncStorage,
        local: localStorageMock,
        session: sessionStorageMock,
      },
      tabs: {
        query: queryMock,
        get: getMock,
        reload: reloadMock,
        update: updateMock,
        discard: discardMock,
        onUpdated: {
          addListener: vi.fn((fn) => updatedListeners.add(fn)),
          removeListener: vi.fn((fn) => updatedListeners.delete(fn)),
        },
        onRemoved: {
          addListener: vi.fn((fn) => removedListeners.add(fn)),
          removeListener: vi.fn((fn) => removedListeners.delete(fn)),
        },
      },
      scripting: {
        executeScript: executeScriptMock,
      },
    });

    executeScriptMock.mockImplementation(async (req: { target: { tabId: number } }) => [
      {
        result: [
          {
            url: `https://cdn.example.com/woken-${req.target.tabId}.jpg`,
            type: 'image',
            normalized: true,
          },
        ],
      },
    ]);

    // When wakeDiscardedTabs is enabled, valid discarded tabs become scannable, system tabs stay unscannable
    const listed = await listScannableTabs(false, true);
    expect(listed.find((t) => t.id === 2)?.scannable).toBe(true);
    expect(listed.find((t) => t.id === 3)?.scannable).toBe(true);
    expect(listed.find((t) => t.id === 4)?.scannable).toBe(false);

    const result = await scanTabs({
      tabIds: [1, 2, 3, 4],
      wakeDiscardedTabs: true,
      concurrency: 6,
      wakeDiscardedConcurrency: 1,
      wakeSettleDelayMs: 0,
    });

    expect(result.scannedTabIds.sort()).toEqual([1, 2, 3]);
    expect(result.skippedTabs).toHaveLength(1);
    expect(result.skippedTabs[0].tabId).toBe(4);
    expect(result.items).toHaveLength(3);

    // Only discarded tabs (2 & 3) were reloaded and re-discarded, never activated via update({ active: true })
    expect(reloadMock).toHaveBeenCalledTimes(2);
    expect(updateMock).not.toHaveBeenCalled();
    expect(discardMock).toHaveBeenCalledTimes(2);
    expect(discardMock).toHaveBeenCalledWith(2);
    expect(discardMock).toHaveBeenCalledWith(3);
    expect(peakAwakeDiscarded).toBe(1);
    expect(tabStates.get(2)?.discarded).toBe(true);
    expect(tabStates.get(3)?.discarded).toBe(true);
    expect(updatedListeners.size).toBe(0);
    expect(removedListeners.size).toBe(0);
  });

  it('skips re-discard if user activates a woken tab mid-scan and still re-discards on extraction error', async () => {
    const updatedListeners = new Set<
      (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void
    >();

    const tabStates = new Map<number, chrome.tabs.Tab>([
      [
        10,
        {
          id: 10,
          windowId: 1,
          title: 'Activated Mid-Scan',
          url: 'https://user-clicked.example.com',
          active: false,
          discarded: true,
          status: 'unloaded',
        } as chrome.tabs.Tab,
      ],
      [
        11,
        {
          id: 11,
          windowId: 1,
          title: 'Fails Extract',
          url: 'https://broken.example.com',
          active: false,
          discarded: true,
          status: 'unloaded',
        } as chrome.tabs.Tab,
      ],
    ]);

    // Simulate reload failing for tab 11 so tabs.update({ url }) fallback is exercised
    const reloadMock = vi.fn(async (tabId: number) => {
      if (tabId === 11) {
        throw new Error('Cannot reload discarded tab');
      }
      const next = { ...tabStates.get(tabId)!, discarded: false, status: 'complete' } as chrome.tabs.Tab;
      tabStates.set(tabId, next);
    });

    const updateMock = vi.fn(async (tabId: number, props: chrome.tabs.UpdateProperties) => {
      const next = {
        ...tabStates.get(tabId)!,
        url: props.url ?? tabStates.get(tabId)!.url,
        discarded: false,
        status: 'complete',
      } as chrome.tabs.Tab;
      tabStates.set(tabId, next);
      return next;
    });

    const discardMock = vi.fn(async (tabId: number) => {
      const current = tabStates.get(tabId);
      if (current) {
        tabStates.set(tabId, { ...current, discarded: true } as chrome.tabs.Tab);
      }
    });

    const getMock = vi.fn(async (tabId: number) => tabStates.get(tabId)!);
    queryMock.mockImplementation(async () => Array.from(tabStates.values()));

    vi.stubGlobal('chrome', {
      storage: {
        sync: syncStorage,
        local: localStorageMock,
        session: sessionStorageMock,
      },
      tabs: {
        query: queryMock,
        get: getMock,
        reload: reloadMock,
        update: updateMock,
        discard: discardMock,
        onUpdated: {
          addListener: vi.fn((fn) => updatedListeners.add(fn)),
          removeListener: vi.fn((fn) => updatedListeners.delete(fn)),
        },
        onRemoved: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      scripting: {
        executeScript: executeScriptMock,
      },
    });

    executeScriptMock.mockImplementation(async (req: { target: { tabId: number } }) => {
      if (req.target.tabId === 10) {
        // User switches to tab 10 while extraction is running
        tabStates.set(10, { ...tabStates.get(10)!, active: true } as chrome.tabs.Tab);
        return [{ result: [{ url: 'https://user-clicked.example.com/a.jpg', type: 'image', normalized: true }] }];
      }
      throw new Error('Inject blocked');
    });

    const result = await scanTabs({
      tabIds: [10, 11],
      wakeDiscardedTabs: true,
      wakeSettleDelayMs: 0,
    });

    expect(result.scannedTabIds).toEqual([10]);
    expect(result.skippedTabs).toHaveLength(1);
    expect(result.skippedTabs[0].tabId).toBe(11);
    // Fallback URL update was used for tab 11
    expect(updateMock).toHaveBeenCalledWith(11, { url: 'https://broken.example.com' });
    // Tab 10 became active -> NOT re-discarded; Tab 11 failed extraction -> still re-discarded
    expect(discardMock).toHaveBeenCalledTimes(1);
    expect(discardMock).toHaveBeenCalledWith(11);
    expect(tabStates.get(10)?.discarded).toBe(false);
    expect(tabStates.get(11)?.discarded).toBe(true);
  });
});
