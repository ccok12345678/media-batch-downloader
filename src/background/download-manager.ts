import type {
  BatchDownloadItemInput,
  DownloadQueueState,
  DownloadTask,
} from '../shared/types';
import {
  getDownloadQueueState,
  getUserSettings,
  recordRecentSubdir,
  saveDownloadQueueState,
} from '../shared/storage';
import {
  bindDownloadIdToIntent,
  registerPendingFilenameIntent,
  removePendingIntent,
  resolveFinalRelativePath,
} from './filename-resolver';
import { checkTabScannable } from '../shared/url-utils';

// In-flight serialization guard for a single SW awake cycle (all durable state lives in chrome.storage.session)
let queueOpChain: Promise<unknown> = Promise.resolve();

function serializeQueueOp<T>(fn: () => Promise<T>): Promise<T> {
  const next = queueOpChain.then(fn, fn);
  queueOpChain = next.catch(() => {});
  return next;
}

export function formatBadgeText(tasks: DownloadTask[]): string {
  const remaining = tasks.filter(
    (t) => t.status === 'queued' || t.status === 'downloading'
  ).length;
  if (remaining <= 0) return '';
  return remaining > 99 ? '99+' : String(remaining);
}

async function updateActionBadge(tasks: DownloadTask[]): Promise<void> {
  try {
    const text = formatBadgeText(tasks);
    await chrome.action.setBadgeText({ text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ color: '#FF5A26' });
    }
  } catch (err) {
    console.warn('[download-manager] Failed to update badge:', err);
  }
}

async function maybeNotifyBatchComplete(
  state: DownloadQueueState,
  batchId: string
): Promise<void> {
  const batchTasks = state.tasks.filter((t) => t.batchId === batchId);
  if (batchTasks.length === 0) return;

  const hasActive = batchTasks.some(
    (t) => t.status === 'queued' || t.status === 'downloading' || t.status === 'paused'
  );
  if (hasActive) return;

  const settings = await getUserSettings();
  if (!settings.notificationsEnabled) return;

  const completed = batchTasks.filter((t) => t.status === 'completed').length;
  const failed = batchTasks.filter((t) => t.status === 'failed').length;
  const cancelled = batchTasks.filter((t) => t.status === 'cancelled').length;

  // Avoid notifying if everything was manually cancelled
  if (completed === 0 && failed === 0 && cancelled > 0) return;

  try {
    const title = failed > 0 ? '批次下載完成（含失敗項目）' : '批次下載完成';
    const message =
      failed > 0
        ? `成功 ${completed} 筆，失敗 ${failed} 筆。可在側邊欄進度面板一鍵重試。`
        : `已成功下載 ${completed} 個媒體檔案。`;

    await chrome.notifications.create(`batch_done_${batchId}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
      title,
      message,
    });
  } catch (err) {
    console.warn('[download-manager] Notification failed:', err);
  }
}

async function startTaskDownload(
  state: DownloadQueueState,
  task: DownloadTask
): Promise<void> {
  task.status = 'downloading';
  task.error = undefined;
  await saveDownloadQueueState(state);

  const intentId = await registerPendingFilenameIntent({
    url: task.url,
    targetRelativePath: task.targetRelativePath,
    conflictAction: task.conflictAction,
  });

  try {
    const downloadId = await chrome.downloads.download({
      url: task.url,
      filename: task.targetRelativePath,
      conflictAction: task.conflictAction,
      saveAs: false,
    });
    task.chromeDownloadId = downloadId;
    state.downloadIdMap[downloadId] = task.taskId;
    await bindDownloadIdToIntent(intentId, downloadId);
    await saveDownloadQueueState(state);
  } catch (err) {
    await removePendingIntent(intentId);
    task.status = 'failed';
    task.error = err instanceof Error ? err.message : String(err);
    await saveDownloadQueueState(state);
  }
}

async function pumpQueueUnlocked(state: DownloadQueueState): Promise<DownloadQueueState> {
  const settings = await getUserSettings();
  state.concurrency = Math.max(1, Math.min(10, settings.concurrency || 3));

  while (true) {
    const activeCount = state.tasks.filter((t) => t.status === 'downloading').length;
    if (activeCount >= state.concurrency) break;

    const nextTask = state.tasks.find((t) => t.status === 'queued');
    if (!nextTask) break;

    await startTaskDownload(state, nextTask);
  }

  await saveDownloadQueueState(state);
  await updateActionBadge(state.tasks);
  return state;
}

export async function enqueueBatchDownload(
  items: BatchDownloadItemInput[],
  subdir?: string
): Promise<{ batchId: string; count: number; state: DownloadQueueState }> {
  if (subdir && subdir.trim()) {
    await recordRecentSubdir(subdir);
  }

  return serializeQueueOp(async () => {
    const state = await getDownloadQueueState();
    const batchId = `batch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const now = Date.now();

    const newTasks: DownloadTask[] = items.map((item, idx) => ({
      taskId: `${batchId}_${idx}`,
      batchId,
      mediaId: item.mediaId,
      url: item.url,
      sourceTabId: item.sourceTabId,
      targetRelativePath: item.targetRelativePath,
      conflictAction: item.conflictAction,
      status: 'queued',
      bytesReceived: 0,
      totalBytes: 0,
      createdAt: now + idx,
    }));

    state.tasks = [...newTasks, ...state.tasks].slice(0, 500);
    await saveDownloadQueueState(state);
    const updated = await pumpQueueUnlocked(state);
    return { batchId, count: newTasks.length, state: updated };
  });
}

export async function handleDownloadDelta(
  delta: chrome.downloads.DownloadDelta
): Promise<void> {
  await serializeQueueOp(async () => {
    const state = await getDownloadQueueState();
    const taskId = state.downloadIdMap[delta.id];
    if (!taskId) return;

    const task = state.tasks.find((t) => t.taskId === taskId);
    if (!task) return;

    // Fetch current snapshot from Chrome downloads API for accurate byte totals
    try {
      const [item] = await chrome.downloads.search({ id: delta.id });
      if (item) {
        if (typeof item.bytesReceived === 'number' && item.bytesReceived >= 0) {
          task.bytesReceived = item.bytesReceived;
        }
        if (typeof item.totalBytes === 'number' && item.totalBytes > 0) {
          task.totalBytes = item.totalBytes;
        }
      }
    } catch {
      // ignore search race
    }

    let finishedTransition = false;

    if (delta.state?.current === 'complete') {
      task.status = 'completed';
      task.completedAt = Date.now();
      task.error = undefined;
      if (task.totalBytes > 0) {
        task.bytesReceived = task.totalBytes;
      }
      finishedTransition = true;
    } else if (delta.state?.current === 'interrupted') {
      const errCode = delta.error?.current || 'INTERRUPTED';
      if (errCode === 'USER_CANCELED') {
        task.status = 'cancelled';
      } else {
        task.status = 'failed';
        task.error = errCode;
      }
      finishedTransition = true;
    } else if (delta.paused?.current === true) {
      if (task.status === 'downloading') {
        task.status = 'paused';
      }
    } else if (delta.paused?.current === false) {
      if (task.status === 'paused') {
        task.status = 'downloading';
      }
    }

    await saveDownloadQueueState(state);

    if (finishedTransition) {
      await pumpQueueUnlocked(state);
      await maybeNotifyBatchComplete(state, task.batchId);
    } else {
      await updateActionBadge(state.tasks);
    }
  });
}

export async function reconcileQueueState(): Promise<DownloadQueueState> {
  return serializeQueueOp(async () => {
    const state = await getDownloadQueueState();
    let changed = false;

    for (const task of state.tasks) {
      if (
        (task.status === 'downloading' || task.status === 'paused') &&
        typeof task.chromeDownloadId === 'number'
      ) {
        try {
          const [item] = await chrome.downloads.search({ id: task.chromeDownloadId });
          if (!item) {
            task.status = 'failed';
            task.error = '下載紀錄不存在';
            changed = true;
            continue;
          }
          task.bytesReceived = item.bytesReceived ?? task.bytesReceived;
          task.totalBytes = item.totalBytes > 0 ? item.totalBytes : task.totalBytes;

          if (item.state === 'complete') {
            task.status = 'completed';
            task.completedAt = task.completedAt ?? Date.now();
            if (task.totalBytes > 0) task.bytesReceived = task.totalBytes;
            changed = true;
          } else if (item.state === 'interrupted') {
            task.status = item.error === 'USER_CANCELED' ? 'cancelled' : 'failed';
            task.error = item.error || 'INTERRUPTED';
            changed = true;
          } else if (item.paused && task.status !== 'paused') {
            task.status = 'paused';
            changed = true;
          } else if (!item.paused && task.status === 'paused') {
            task.status = 'downloading';
            changed = true;
          }
        } catch {
          // ignore
        }
      }
    }

    if (changed) {
      await saveDownloadQueueState(state);
    }
    return pumpQueueUnlocked(state);
  });
}

export async function controlDownloadQueue(payload: {
  action: 'pause' | 'resume' | 'cancel' | 'retry' | 'retry_via_tab' | 'clear_completed' | 'show';
  taskId?: string;
  batchId?: string;
  all?: boolean;
}): Promise<DownloadQueueState> {
  return serializeQueueOp(async () => {
    const state = await getDownloadQueueState();
    const { action, taskId, batchId, all } = payload;

    const matchTarget = (t: DownloadTask): boolean => {
      if (all) return true;
      if (taskId) return t.taskId === taskId;
      if (batchId) return t.batchId === batchId;
      return false;
    };

    if (action === 'show' && taskId) {
      const target = state.tasks.find((t) => t.taskId === taskId);
      if (target && typeof target.chromeDownloadId === 'number') {
        chrome.downloads.show(target.chromeDownloadId);
      }
      return state;
    }

    if (action === 'clear_completed') {
      const remaining = state.tasks.filter(
        (t) => t.status !== 'completed' && t.status !== 'cancelled'
      );
      const activeTaskIds = new Set(remaining.map((t) => t.taskId));
      const cleanedMap: Record<number, string> = {};
      for (const [dlId, tid] of Object.entries(state.downloadIdMap)) {
        if (activeTaskIds.has(tid)) {
          cleanedMap[Number(dlId)] = tid;
        }
      }
      state.tasks = remaining;
      state.downloadIdMap = cleanedMap;
      await saveDownloadQueueState(state);
      await updateActionBadge(state.tasks);
      return state;
    }

    if (action === 'pause') {
      for (const task of state.tasks) {
        if (!matchTarget(task)) continue;
        if (task.status === 'downloading' && typeof task.chromeDownloadId === 'number') {
          try {
            await chrome.downloads.pause(task.chromeDownloadId);
            task.status = 'paused';
          } catch (err) {
            console.warn('[download-manager] Pause failed:', task.taskId, err);
          }
        } else if (task.status === 'queued') {
          task.status = 'paused';
        }
      }
      await saveDownloadQueueState(state);
      await updateActionBadge(state.tasks);
      return state;
    }

    if (action === 'resume') {
      for (const task of state.tasks) {
        if (!matchTarget(task)) continue;
        if (task.status === 'paused') {
          if (typeof task.chromeDownloadId === 'number') {
            try {
              await chrome.downloads.resume(task.chromeDownloadId);
              task.status = 'downloading';
            } catch {
              // If Chrome no longer allows resuming, re-queue cleanly
              task.chromeDownloadId = undefined;
              task.status = 'queued';
            }
          } else {
            task.status = 'queued';
          }
        }
      }
      await saveDownloadQueueState(state);
      return pumpQueueUnlocked(state);
    }

    if (action === 'cancel') {
      for (const task of state.tasks) {
        if (!matchTarget(task)) continue;
        if (
          (task.status === 'downloading' || task.status === 'paused') &&
          typeof task.chromeDownloadId === 'number'
        ) {
          try {
            await chrome.downloads.cancel(task.chromeDownloadId);
          } catch {
            // ignore already stopped
          }
        }
        if (
          task.status === 'queued' ||
          task.status === 'downloading' ||
          task.status === 'paused'
        ) {
          task.status = 'cancelled';
        }
      }
      await saveDownloadQueueState(state);
      return pumpQueueUnlocked(state);
    }

    if (action === 'retry') {
      for (const task of state.tasks) {
        if (!matchTarget(task)) continue;
        if (task.status === 'failed' || task.status === 'cancelled') {
          task.status = 'queued';
          task.error = undefined;
          task.bytesReceived = 0;
          task.totalBytes = 0;
          task.chromeDownloadId = undefined;
          task.completedAt = undefined;
        }
      }
      await saveDownloadQueueState(state);
      return pumpQueueUnlocked(state);
    }

    if (action === 'retry_via_tab' && taskId) {
      const task = state.tasks.find((t) => t.taskId === taskId);
      if (!task) return state;
      if (typeof task.sourceTabId !== 'number') {
        task.error = '缺少來源分頁資訊，無法使用分頁環境重試';
        await saveDownloadQueueState(state);
        return state;
      }

      try {
        const tab = await chrome.tabs.get(task.sourceTabId);
        const check = checkTabScannable(tab.url);
        if (!check.scannable) {
          throw new Error(check.reason || '來源分頁無法注入腳本');
        }

        task.status = 'downloading';
        task.error = undefined;
        task.bytesReceived = 0;
        task.totalBytes = 0;
        await saveDownloadQueueState(state);

        const [injection] = await chrome.scripting.executeScript({
          target: { tabId: task.sourceTabId },
          func: async (targetUrl: string) => {
            const resp = await fetch(targetUrl, { credentials: 'include' });
            if (!resp.ok) {
              throw new Error(`Page fetch HTTP ${resp.status}`);
            }
            const blob = await resp.blob();
            if (blob.size > 25 * 1024 * 1024) {
              throw new Error('檔案超過 25MB，無法透過分頁記憶體中轉下載');
            }
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result));
              reader.onerror = () => reject(new Error('讀取 Blob 失敗'));
              reader.readAsDataURL(blob);
            });
            return { dataUrl, mime: blob.type, size: blob.size };
          },
          args: [task.url],
        });

        const payloadData = injection?.result as
          | { dataUrl: string; mime: string; size: number }
          | undefined;
        if (!payloadData?.dataUrl) {
          throw new Error('分頁擷取未回傳有效檔案資料');
        }

        const resolvedPath = resolveFinalRelativePath(task.targetRelativePath, payloadData.mime);
        const intentId = await registerPendingFilenameIntent({
          url: payloadData.dataUrl,
          targetRelativePath: resolvedPath,
          conflictAction: task.conflictAction,
        });

        try {
          const downloadId = await chrome.downloads.download({
            url: payloadData.dataUrl,
            filename: resolvedPath,
            conflictAction: task.conflictAction,
            saveAs: false,
          });
          task.chromeDownloadId = downloadId;
          task.totalBytes = payloadData.size;
          state.downloadIdMap[downloadId] = task.taskId;
          await bindDownloadIdToIntent(intentId, downloadId);
        } catch (dlErr) {
          await removePendingIntent(intentId);
          throw dlErr;
        }
      } catch (err) {
        task.status = 'failed';
        task.error = `分頁重試失敗：${err instanceof Error ? err.message : String(err)}`;
      }

      await saveDownloadQueueState(state);
      await updateActionBadge(state.tasks);
      return state;
    }

    return state;
  });
}
