import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { DownloadQueueState, DownloadTask } from '@/shared/types';
import { STORAGE_KEYS } from '@/shared/storage';
import { sendRuntimeMessage } from './mediaStore';

interface LiveProgressSample {
  bytesReceived: number;
  totalBytes: number;
  speedBps: number;
  sampledAt: number;
}

export const useDownloadStore = defineStore('downloads', () => {
  const tasks = ref<DownloadTask[]>([]);
  const concurrency = ref(3);
  const statusFilter = ref<'all' | 'active' | 'failed' | 'completed'>('all');
  const liveSamples = ref<Record<string, LiveProgressSample>>({});
  const isBusy = ref(false);

  let pollTimer: number | null = null;
  let storageListenerBound = false;

  const counts = computed(() => {
    let completed = 0;
    let downloading = 0;
    let queued = 0;
    let paused = 0;
    let failed = 0;
    let cancelled = 0;

    for (const t of tasks.value) {
      if (t.status === 'completed') completed++;
      else if (t.status === 'downloading') downloading++;
      else if (t.status === 'queued') queued++;
      else if (t.status === 'paused') paused++;
      else if (t.status === 'failed') failed++;
      else if (t.status === 'cancelled') cancelled++;
    }

    return {
      total: tasks.value.length,
      completed,
      downloading,
      queued,
      paused,
      failed,
      cancelled,
      active: downloading + queued + paused,
    };
  });

  const overallPercent = computed(() => {
    if (tasks.value.length === 0) return 0;
    let sumFraction = 0;
    for (const t of tasks.value) {
      if (t.status === 'completed') {
        sumFraction += 1;
      } else if (t.status === 'downloading' || t.status === 'paused') {
        const live = liveSamples.value[t.taskId];
        const received = live?.bytesReceived ?? t.bytesReceived;
        const total = live?.totalBytes ?? t.totalBytes;
        if (total > 0) {
          sumFraction += Math.min(1, received / total);
        }
      }
    }
    return Math.round((sumFraction / tasks.value.length) * 100);
  });

  const totalSpeedBps = computed(() => {
    let sum = 0;
    for (const t of tasks.value) {
      if (t.status === 'downloading') {
        sum += liveSamples.value[t.taskId]?.speedBps ?? 0;
      }
    }
    return sum;
  });

  const estimatedRemainingSeconds = computed<number | null>(() => {
    const speed = totalSpeedBps.value;
    if (speed <= 0) return null;
    let remainingBytes = 0;
    for (const t of tasks.value) {
      if (t.status === 'downloading') {
        const live = liveSamples.value[t.taskId];
        const received = live?.bytesReceived ?? t.bytesReceived;
        const total = live?.totalBytes ?? t.totalBytes;
        if (total > received) {
          remainingBytes += total - received;
        }
      }
    }
    if (remainingBytes <= 0) return null;
    return Math.ceil(remainingBytes / speed);
  });

  const filteredTasks = computed(() => {
    switch (statusFilter.value) {
      case 'active':
        return tasks.value.filter(
          (t) => t.status === 'downloading' || t.status === 'queued' || t.status === 'paused'
        );
      case 'failed':
        return tasks.value.filter((t) => t.status === 'failed' || t.status === 'cancelled');
      case 'completed':
        return tasks.value.filter((t) => t.status === 'completed');
      default:
        return tasks.value;
    }
  });

  function applyQueueState(state: DownloadQueueState): void {
    tasks.value = state.tasks;
    concurrency.value = state.concurrency;
    ensurePollingLifecycle();
  }

  async function pollInProgressDownloads(): Promise<void> {
    const activeTasks = tasks.value.filter(
      (t) => t.status === 'downloading' && typeof t.chromeDownloadId === 'number'
    );
    if (activeTasks.length === 0) {
      stopPolling();
      return;
    }

    try {
      const inProgress = await chrome.downloads.search({ state: 'in_progress' });
      const byId = new Map<number, chrome.downloads.DownloadItem>();
      for (const item of inProgress) {
        byId.set(item.id, item);
      }

      const now = Date.now();
      const nextSamples = { ...liveSamples.value };

      for (const task of activeTasks) {
        const dl = byId.get(task.chromeDownloadId as number);
        if (!dl) continue;
        const prev = nextSamples[task.taskId];
        const received = dl.bytesReceived ?? 0;
        const total = dl.totalBytes > 0 ? dl.totalBytes : 0;

        let speedBps = 0;
        if (prev && now > prev.sampledAt) {
          const dtSec = (now - prev.sampledAt) / 1000;
          const instant = Math.max(0, (received - prev.bytesReceived) / dtSec);
          speedBps = prev.speedBps > 0 ? prev.speedBps * 0.65 + instant * 0.35 : instant;
        }

        nextSamples[task.taskId] = {
          bytesReceived: received,
          totalBytes: total,
          speedBps,
          sampledAt: now,
        };
      }
      liveSamples.value = nextSamples;
    } catch (err) {
      console.warn('[downloadStore] Polling failed:', err);
    }
  }

  function startPolling(): void {
    if (pollTimer !== null) return;
    pollTimer = window.setInterval(() => {
      void pollInProgressDownloads();
    }, 500);
  }

  function stopPolling(): void {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function ensurePollingLifecycle(): void {
    const hasDownloading = tasks.value.some((t) => t.status === 'downloading');
    if (hasDownloading) startPolling();
    else stopPolling();
  }

  async function init(): Promise<void> {
    if (!storageListenerBound) {
      storageListenerBound = true;
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'session' && changes[STORAGE_KEYS.DOWNLOAD_QUEUE]?.newValue) {
          applyQueueState(changes[STORAGE_KEYS.DOWNLOAD_QUEUE].newValue as DownloadQueueState);
        }
      });
    }
    await fetchQueueState();
  }

  async function fetchQueueState(): Promise<void> {
    try {
      const state = await sendRuntimeMessage<DownloadQueueState>({
        type: 'GET_QUEUE_STATE',
      });
      applyQueueState(state);
    } catch (err) {
      console.error('[downloadStore] Failed to fetch queue state:', err);
    }
  }

  async function sendControl(payload: {
    action: 'pause' | 'resume' | 'cancel' | 'retry' | 'retry_via_tab' | 'clear_completed' | 'show';
    taskId?: string;
    batchId?: string;
    all?: boolean;
  }): Promise<void> {
    isBusy.value = true;
    try {
      const state = await sendRuntimeMessage<DownloadQueueState>({
        type: 'CONTROL_DOWNLOAD',
        payload,
      });
      applyQueueState(state);
    } finally {
      isBusy.value = false;
    }
  }

  function getTaskMetrics(task: DownloadTask): {
    bytesReceived: number;
    totalBytes: number;
    percent: number | null;
    speedBps: number;
  } {
    const live = liveSamples.value[task.taskId];
    const bytesReceived =
      task.status === 'downloading' && live ? live.bytesReceived : task.bytesReceived;
    const totalBytes =
      task.status === 'downloading' && live && live.totalBytes > 0
        ? live.totalBytes
        : task.totalBytes;
    const speedBps = task.status === 'downloading' && live ? live.speedBps : 0;

    if (task.status === 'completed') {
      return { bytesReceived, totalBytes, percent: 100, speedBps: 0 };
    }
    if (totalBytes > 0) {
      return {
        bytesReceived,
        totalBytes,
        percent: Math.min(100, Math.round((bytesReceived / totalBytes) * 100)),
        speedBps,
      };
    }
    return { bytesReceived, totalBytes: 0, percent: null, speedBps };
  }

  function dispose(): void {
    stopPolling();
  }

  return {
    tasks,
    concurrency,
    statusFilter,
    isBusy,
    counts,
    overallPercent,
    totalSpeedBps,
    estimatedRemainingSeconds,
    filteredTasks,
    init,
    fetchQueueState,
    sendControl,
    getTaskMetrics,
    dispose,
  };
});
