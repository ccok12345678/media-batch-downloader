import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  controlDownloadQueue,
  enqueueBatchDownload,
  formatBadgeText,
  handleDownloadDelta,
  reconcileQueueState,
} from '@/background/download-manager';
import type { BatchDownloadItemInput } from '@/shared/types';

function createMemoryStorageArea() {
  const store: Record<string, unknown> = {};
  return {
    store,
    get: vi.fn(async (keys?: string | string[] | Record<string, unknown>) => {
      if (!keys) return { ...store };
      if (typeof keys === 'string') {
        return keys in store ? { [keys]: store[keys] } : {};
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (k in store) out[k] = store[k];
        }
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const [k, def] of Object.entries(keys)) {
        out[k] = k in store ? store[k] : def;
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(store, items);
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) delete store[k];
    }),
  };
}

describe('download-manager (concurrency, delta transitions, SW persistence)', () => {
  let nextDownloadId = 100;
  let downloadsDb: Map<number, Partial<chrome.downloads.DownloadItem>>;
  let sessionArea: ReturnType<typeof createMemoryStorageArea>;
  let syncArea: ReturnType<typeof createMemoryStorageArea>;
  let localArea: ReturnType<typeof createMemoryStorageArea>;
  let badgeTextMock: ReturnType<typeof vi.fn>;
  let notifyMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    nextDownloadId = 100;
    downloadsDb = new Map();
    sessionArea = createMemoryStorageArea();
    syncArea = createMemoryStorageArea();
    localArea = createMemoryStorageArea();
    badgeTextMock = vi.fn(async () => {});
    notifyMock = vi.fn(async () => 'notif-id');

    // Configure concurrency = 2 in sync storage
    syncArea.store.userSettings = {
      concurrency: 2,
      notificationsEnabled: true,
    };

    const chromeMock = {
      storage: {
        session: sessionArea,
        sync: syncArea,
        local: localArea,
      },
      tabs: {
        get: vi.fn(async (tabId: number) => ({
          id: tabId,
          url: 'https://cdn.example.com/gallery',
          title: 'Gallery',
        })),
      },
      scripting: {
        executeScript: vi.fn(async () => [
          {
            result: {
              dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
              mime: 'image/jpeg',
              size: 128,
            },
          },
        ]),
      },
      downloads: {
        download: vi.fn(async (opts: chrome.downloads.DownloadOptions) => {
          const id = ++nextDownloadId;
          downloadsDb.set(id, {
            id,
            url: opts.url,
            filename: opts.filename,
            state: 'in_progress',
            paused: false,
            bytesReceived: 0,
            totalBytes: 1000,
          });
          return id;
        }),
        search: vi.fn(async (query: chrome.downloads.DownloadQuery) => {
          if (typeof query.id === 'number') {
            const found = downloadsDb.get(query.id);
            return found ? [found as chrome.downloads.DownloadItem] : [];
          }
          return Array.from(downloadsDb.values()) as chrome.downloads.DownloadItem[];
        }),
        pause: vi.fn(async (id: number) => {
          const found = downloadsDb.get(id);
          if (found) found.paused = true;
        }),
        resume: vi.fn(async (id: number) => {
          const found = downloadsDb.get(id);
          if (found) found.paused = false;
        }),
        cancel: vi.fn(async (id: number) => {
          const found = downloadsDb.get(id);
          if (found) {
            found.state = 'interrupted';
            found.error = 'USER_CANCELED';
          }
        }),
        show: vi.fn(),
      },
      action: {
        setBadgeText: badgeTextMock,
        setBadgeBackgroundColor: vi.fn(async () => {}),
      },
      notifications: {
        create: notifyMock,
      },
      runtime: {
        getURL: vi.fn((path: string) => `chrome-extension://test-id/${path}`),
      },
    };

    vi.stubGlobal('chrome', chromeMock);
  });

  function makeBatchItems(count: number): BatchDownloadItemInput[] {
    return Array.from({ length: count }, (_, idx) => ({
      mediaId: `m_${idx}`,
      url: `https://cdn.example.com/file_${idx}.jpg`,
      targetRelativePath: `Batch/file_${idx}.jpg`,
      conflictAction: 'uniquify',
    }));
  }

  it('enforces concurrency limit and pumps queued items as downloads finish, then notifies', async () => {
    const { state } = await enqueueBatchDownload(makeBatchItems(4), 'Batch');

    expect(state.concurrency).toBe(2);
    expect(state.tasks.filter((t) => t.status === 'downloading')).toHaveLength(2);
    expect(state.tasks.filter((t) => t.status === 'queued')).toHaveLength(2);
    expect(badgeTextMock).toHaveBeenLastCalledWith({ text: '4' });

    // Complete downloads one by one
    const firstId = state.tasks[0].chromeDownloadId as number;
    downloadsDb.set(firstId, {
      ...downloadsDb.get(firstId),
      state: 'complete',
      bytesReceived: 1000,
      totalBytes: 1000,
    });
    await handleDownloadDelta({
      id: firstId,
      state: { previous: 'in_progress', current: 'complete' },
    });

    const afterOne = await reconcileQueueState();
    expect(afterOne.tasks.filter((t) => t.status === 'completed')).toHaveLength(1);
    expect(afterOne.tasks.filter((t) => t.status === 'downloading')).toHaveLength(2);
    expect(afterOne.tasks.filter((t) => t.status === 'queued')).toHaveLength(1);
    expect(notifyMock).not.toHaveBeenCalled();

    // Complete remaining 3 downloads
    for (let step = 0; step < 3; step++) {
      const current = await reconcileQueueState();
      const active = current.tasks.find((t) => t.status === 'downloading');
      expect(active?.chromeDownloadId).toBeDefined();
      const dlId = active!.chromeDownloadId!;
      downloadsDb.set(dlId, {
        ...downloadsDb.get(dlId),
        state: 'complete',
        bytesReceived: 1000,
        totalBytes: 1000,
      });
      await handleDownloadDelta({
        id: dlId,
        state: { previous: 'in_progress', current: 'complete' },
      });
    }

    const finalState = await reconcileQueueState();
    expect(finalState.tasks.every((t) => t.status === 'completed')).toBe(true);
    expect(badgeTextMock).toHaveBeenLastCalledWith({ text: '' });
    expect(notifyMock).toHaveBeenCalledTimes(1);
    expect(notifyMock.mock.calls[0][1].iconUrl).toContain('icons/icon-128.png');
  });

  it('supports pause all, resume all, failed retry, and clear completed', async () => {
    const { state } = await enqueueBatchDownload(makeBatchItems(3));

    const paused = await controlDownloadQueue({ action: 'pause', all: true });
    expect(paused.tasks.every((t) => t.status === 'paused')).toBe(true);

    const resumed = await controlDownloadQueue({ action: 'resume', all: true });
    expect(resumed.tasks.filter((t) => t.status === 'downloading')).toHaveLength(2);

    // Simulate network failure on first task
    const failedDlId = state.tasks[0].chromeDownloadId as number;
    downloadsDb.set(failedDlId, {
      ...downloadsDb.get(failedDlId),
      state: 'interrupted',
      error: 'NETWORK_FAILED',
    });
    await handleDownloadDelta({
      id: failedDlId,
      state: { previous: 'in_progress', current: 'interrupted' },
      error: { current: 'NETWORK_FAILED' },
    });

    const afterFail = await reconcileQueueState();
    expect(afterFail.tasks.find((t) => t.taskId === state.tasks[0].taskId)?.status).toBe('failed');

    // Retry failed task
    const afterRetry = await controlDownloadQueue({
      action: 'retry',
      taskId: state.tasks[0].taskId,
    });
    const retried = afterRetry.tasks.find((t) => t.taskId === state.tasks[0].taskId);
    expect(retried?.status === 'queued' || retried?.status === 'downloading').toBe(true);
    expect(retried?.error).toBeUndefined();

    // Cancel all then clear completed/cancelled
    await controlDownloadQueue({ action: 'cancel', all: true });
    const cleared = await controlDownloadQueue({ action: 'clear_completed' });
    expect(cleared.tasks).toHaveLength(0);
  });

  it('supports retry_via_tab anti-hotlink fallback via page fetch', async () => {
    const items: BatchDownloadItemInput[] = [
      {
        mediaId: 'm_protected',
        url: 'https://cdn.example.com/protected/pic',
        sourceTabId: 42,
        targetRelativePath: 'Protected/pic',
        conflictAction: 'uniquify',
      },
    ];
    const { state } = await enqueueBatchDownload(items);
    const taskId = state.tasks[0].taskId;
    const dlId = state.tasks[0].chromeDownloadId as number;

    // Simulate HTTP 403 SERVER_FORBIDDEN
    downloadsDb.set(dlId, {
      ...downloadsDb.get(dlId),
      state: 'interrupted',
      error: 'SERVER_FORBIDDEN',
    });
    await handleDownloadDelta({
      id: dlId,
      state: { previous: 'in_progress', current: 'interrupted' },
      error: { current: 'SERVER_FORBIDDEN' },
    });

    const retried = await controlDownloadQueue({
      action: 'retry_via_tab',
      taskId,
    });
    const updatedTask = retried.tasks.find((t) => t.taskId === taskId);
    expect(updatedTask?.status).toBe('downloading');
    expect(updatedTask?.totalBytes).toBe(128);
    expect(updatedTask?.chromeDownloadId).not.toBe(dlId);
  });

  it('formats badge count accurately including 99+ cap', () => {
    expect(formatBadgeText([])).toBe('');
    const many = Array.from({ length: 120 }, (_, i) => ({
      taskId: String(i),
      batchId: 'b',
      mediaId: 'm',
      url: 'https://a.com/x.jpg',
      targetRelativePath: 'x.jpg',
      conflictAction: 'uniquify' as const,
      status: 'queued' as const,
      bytesReceived: 0,
      totalBytes: 0,
      createdAt: i,
    }));
    expect(formatBadgeText(many)).toBe('99+');
  });
});
