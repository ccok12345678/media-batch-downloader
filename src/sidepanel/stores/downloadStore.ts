import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { ConflictAction, DownloadQueueState, DownloadTask } from '@/shared/types';
import { STORAGE_KEYS } from '@/shared/storage';
import { downloadAndMuxHlsToSink, type HlsDownloadPhase } from '@/shared/hls/hls-downloader';
import { downloadAndMuxDashToSink } from '@/shared/dash/dash-downloader';
import { MemorySeekableSink, type SeekableByteSink } from '@/shared/hls/mp4-muxer';
import {
  cleanupStaleOpfsTempFiles,
  isOpfsSupported,
  openLocalDirectoryWritable,
  openOpfsTempWritable,
  type LocalWritableTarget,
  type OpfsTempWritableHandle,
} from '@/shared/fs-access';
import { extractDomain } from '@/shared/url-utils';
import { sendRuntimeMessage } from '../utils/runtime';

interface LiveProgressSample {
  bytesReceived: number;
  totalBytes: number;
  speedBps: number;
  sampledAt: number;
}

export interface HlsUiTask extends DownloadTask {
  isHls: true;
  streamType?: 'hls' | 'dash';
  outputContainer?: 'mp4' | 'webm';
  hlsPhase?: HlsDownloadPhase;
  hlsDetail?: string;
  hlsPercent?: number;
  completedSegments?: number;
  totalSegments?: number;
  hlsReferer?: string;
  variantUri?: string;
  saveAs?: boolean;
  localFsWrittenPath?: string;
}

export type AnyDownloadTask = DownloadTask | HlsUiTask;

export function isHlsTask(task: AnyDownloadTask): task is HlsUiTask {
  return (task as HlsUiTask).isHls === true;
}

export interface EnqueueHlsInput {
  mediaId: string;
  url: string;
  targetRelativePath: string;
  conflictAction: ConflictAction;
  sourceTabId?: number;
  streamType?: 'hls' | 'dash';
  outputContainer?: 'mp4' | 'webm';
  hlsReferer?: string;
  variantUri?: string;
  saveAs?: boolean;
  localDirHandle?: FileSystemDirectoryHandle | null;
}

function applyOutputContainerExt(relativePath: string, container: 'mp4' | 'webm'): string {
  const trimmed = relativePath.trim();
  if (!trimmed) return `video.${container}`;
  if (container === 'webm') {
    if (/\.webm$/i.test(trimmed)) return trimmed;
    if (/\.mp4$/i.test(trimmed)) return trimmed.replace(/\.mp4$/i, '.webm');
    return /\.[a-z0-9]{1,8}$/i.test(trimmed) ? trimmed : `${trimmed}.webm`;
  }
  if (/\.mp4$/i.test(trimmed)) return trimmed;
  if (/\.webm$/i.test(trimmed)) return trimmed.replace(/\.webm$/i, '.mp4');
  return /\.[a-z0-9]{1,8}$/i.test(trimmed) ? trimmed : `${trimmed}.mp4`;
}

interface HlsRuntimeController {
  abort: AbortController;
  paused: boolean;
  resumeWaiters: Array<() => void>;
  localDirHandle?: FileSystemDirectoryHandle | null;
  ruleId: number;
}

interface PendingBlobDownload {
  blobUrl: string;
  cleanup?: () => Promise<void>;
  monitorTimer?: number;
}

const HLS_MAX_CONCURRENT_JOBS = 1;
let nextRuleSeq = 1;

function expandRuleDomains(urlsOrHosts: Array<string | undefined>): string[] {
  const domains = new Set<string>();
  const addHost = (raw?: string): void => {
    if (!raw) return;
    let host = '';
    if (/^https?:\/\//i.test(raw)) {
      host = extractDomain(raw);
    } else if (!raw.includes('/') && !raw.includes(' ') && raw.includes('.')) {
      host = raw.trim().toLowerCase();
    }
    if (!host || host === 'data-url' || host === 'unknown') return;
    domains.add(host);
    // Also add parent eTLD+1 candidate (last 2 labels) so sibling CDN subdomains get Referer too
    const parts = host.split('.');
    if (parts.length >= 3) {
      domains.add(parts.slice(-2).join('.'));
    }
  };
  for (const item of urlsOrHosts) {
    addHost(item);
  }
  return Array.from(domains);
}

export const useDownloadStore = defineStore('downloads', () => {
  const chromeTasks = ref<DownloadTask[]>([]);
  const hlsTasks = ref<HlsUiTask[]>([]);
  const concurrency = ref(3);
  const statusFilter = ref<'all' | 'active' | 'failed' | 'completed'>('all');
  const liveSamples = ref<Record<string, LiveProgressSample>>({});
  const isBusy = ref(false);

  const hlsControllers = new Map<string, HlsRuntimeController>();
  const pendingBlobDownloads = new Map<number, PendingBlobDownload>();
  const earlyFinishedDownloadIds = new Map<number, number>();

  let pollTimer: number | null = null;
  let storageListenerBound = false;
  let downloadChangeListenerBound = false;

  const tasks = computed<AnyDownloadTask[]>(() => [...hlsTasks.value, ...chromeTasks.value]);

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
        if (isHlsTask(t)) {
          sumFraction += Math.min(1, (t.hlsPercent ?? 0) / 100);
        } else {
          const live = liveSamples.value[t.taskId];
          const received = live?.bytesReceived ?? t.bytesReceived;
          const total = live?.totalBytes ?? t.totalBytes;
          if (total > 0) {
            sumFraction += Math.min(1, received / total);
          }
        }
      }
    }
    return Math.round((sumFraction / tasks.value.length) * 100);
  });

  const totalSpeedBps = computed(() => {
    let sum = 0;
    for (const t of tasks.value) {
      if (t.status === 'downloading') {
        if (isHlsTask(t)) {
          sum += t.speedBps ?? 0;
        } else {
          sum += liveSamples.value[t.taskId]?.speedBps ?? 0;
        }
      }
    }
    return sum;
  });

  const estimatedRemainingSeconds = computed<number | null>(() => {
    const speed = totalSpeedBps.value;
    if (speed <= 0) return null;
    let remainingBytes = 0;
    for (const t of tasks.value) {
      if (t.status !== 'downloading') continue;
      if (isHlsTask(t)) {
        const doneSeg = t.completedSegments ?? 0;
        const totalSeg = t.totalSegments ?? 0;
        if (doneSeg > 0 && totalSeg > doneSeg && t.bytesReceived > 0) {
          const estTotal = (t.bytesReceived / doneSeg) * totalSeg;
          remainingBytes += Math.max(0, estTotal - t.bytesReceived);
        }
      } else {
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
    chromeTasks.value = state.tasks;
    concurrency.value = state.concurrency;
    ensurePollingLifecycle();
  }

  async function pollInProgressDownloads(): Promise<void> {
    const activeTasks = chromeTasks.value.filter(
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
    const hasDownloading = chromeTasks.value.some((t) => t.status === 'downloading');
    if (hasDownloading) startPolling();
    else stopPolling();
  }

  function releasePendingBlobDownload(downloadId: number): void {
    const entry = pendingBlobDownloads.get(downloadId);
    if (!entry) return;
    pendingBlobDownloads.delete(downloadId);
    if (entry.monitorTimer !== undefined) {
      window.clearInterval(entry.monitorTimer);
    }
    URL.revokeObjectURL(entry.blobUrl);
    void entry.cleanup?.();
  }

  async function registerPendingBlobDownload(
    downloadId: number,
    blobUrl: string,
    cleanup?: () => Promise<void>
  ): Promise<void> {
    if (earlyFinishedDownloadIds.has(downloadId)) {
      earlyFinishedDownloadIds.delete(downloadId);
      URL.revokeObjectURL(blobUrl);
      await cleanup?.();
      return;
    }

    const monitorTimer = window.setInterval(() => {
      void (async () => {
        try {
          const items = await chrome.downloads.search({ id: downloadId });
          const item = items[0];
          if (!item || item.state === 'complete' || item.state === 'interrupted') {
            releasePendingBlobDownload(downloadId);
          }
        } catch {
          // ignore transient search errors
        }
      })();
    }, 30_000);

    pendingBlobDownloads.set(downloadId, { blobUrl, cleanup, monitorTimer });

    try {
      const items = await chrome.downloads.search({ id: downloadId });
      const item = items[0];
      if (item && (item.state === 'complete' || item.state === 'interrupted')) {
        releasePendingBlobDownload(downloadId);
      }
    } catch {
      // ignore
    }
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
    if (!downloadChangeListenerBound && chrome.downloads?.onChanged) {
      downloadChangeListenerBound = true;
      chrome.downloads.onChanged.addListener((delta) => {
        if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted') {
          if (pendingBlobDownloads.has(delta.id)) {
            releasePendingBlobDownload(delta.id);
          } else {
            const now = Date.now();
            earlyFinishedDownloadIds.set(delta.id, now);
            for (const [id, ts] of earlyFinishedDownloadIds.entries()) {
              if (now - ts > 60_000) earlyFinishedDownloadIds.delete(id);
            }
          }
        }
      });
    }
    void cleanupStaleOpfsTempFiles();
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

  function pumpHlsQueue(): void {
    const runningCount = hlsTasks.value.filter((t) => t.status === 'downloading').length;
    const slots = Math.max(0, HLS_MAX_CONCURRENT_JOBS - runningCount);
    if (slots === 0) return;

    const queued = hlsTasks.value.filter((t) => t.status === 'queued').slice(0, slots);
    for (const task of queued) {
      void executeHlsTask(task);
    }
  }

  async function executeHlsTask(task: HlsUiTask): Promise<void> {
    const existingCtrl = hlsControllers.get(task.taskId);
    const localDirHandle = existingCtrl?.localDirHandle ?? null;
    const ruleId = 90_000 + (nextRuleSeq++ % 4000);
    const abort = new AbortController();
    const ctrl: HlsRuntimeController = {
      abort,
      paused: false,
      resumeWaiters: [],
      localDirHandle,
      ruleId,
    };
    hlsControllers.set(task.taskId, ctrl);

    const isDash = task.streamType === 'dash';
    task.status = 'downloading';
    task.error = undefined;
    task.bytesReceived = 0;
    task.totalBytes = 0;
    task.speedBps = 0;
    task.hlsPhase = 'probing';
    task.hlsPercent = 0;
    task.hlsDetail = isDash ? '正在解析 DASH 清單…' : '正在解析 HLS 播放清單…';

    const waitIfPaused = async (): Promise<void> => {
      if (!ctrl.paused) return;
      await new Promise<void>((resolve) => {
        ctrl.resumeWaiters.push(resolve);
      });
    };

    let refererRuleInstalled = false;
    const installedRuleDomains = new Set<string>();
    const sinkState: {
      localTarget: LocalWritableTarget | null;
      opfsTemp: OpfsTempWritableHandle | null;
      memoryFallbackSink: MemorySeekableSink | null;
    } = {
      localTarget: null,
      opfsTemp: null,
      memoryFallbackSink: null,
    };

    const ensureRefererRuleFor = async (urlsOrHosts: Array<string | undefined>): Promise<void> => {
      if (!task.hlsReferer) return;
      const expanded = expandRuleDomains(urlsOrHosts);
      let added = false;
      for (const d of expanded) {
        if (!installedRuleDomains.has(d)) {
          installedRuleDomains.add(d);
          added = true;
        }
      }
      if (!added || installedRuleDomains.size === 0) return;
      await sendRuntimeMessage({
        type: 'SET_HLS_REFERER_RULE',
        payload: {
          ruleId,
          domains: Array.from(installedRuleDomains),
          referer: task.hlsReferer,
        },
      }).catch(() => {});
      refererRuleInstalled = true;
    };

    try {
      await ensureRefererRuleFor([task.url, isDash ? undefined : task.variantUri]);

      const prepareSink = async (container: 'mp4' | 'webm'): Promise<SeekableByteSink> => {
        task.outputContainer = container;
        task.targetRelativePath = applyOutputContainerExt(task.targetRelativePath, container);

        if (ctrl.localDirHandle) {
          sinkState.localTarget = await openLocalDirectoryWritable(
            ctrl.localDirHandle,
            task.targetRelativePath,
            container
          );
          return sinkState.localTarget.sink;
        }
        if (isOpfsSupported()) {
          try {
            sinkState.opfsTemp = await openOpfsTempWritable(isDash ? 'dash' : 'hls', container);
            return sinkState.opfsTemp.sink;
          } catch (opfsErr) {
            console.warn(
              '[downloadStore] Failed to open OPFS temp file, falling back to memory sink:',
              opfsErr
            );
          }
        }
        sinkState.memoryFallbackSink = new MemorySeekableSink();
        return sinkState.memoryFallbackSink;
      };

      const sharedStreamOpts = {
        concurrency: Math.max(3, Math.min(8, concurrency.value * 2)),
        signal: abort.signal,
        waitIfPaused,
        onSegmentHosts: (hosts: string[]) => ensureRefererRuleFor(hosts),
        onProgress: (p: {
          phase: HlsDownloadPhase;
          detail: string;
          completedSegments: number;
          totalSegments: number;
          bytesReceived: number;
          speedBps: number;
          percent: number;
        }) => {
          task.hlsPhase = p.phase;
          task.hlsDetail = p.detail;
          task.completedSegments = p.completedSegments;
          task.totalSegments = p.totalSegments;
          task.bytesReceived = p.bytesReceived;
          task.speedBps = p.speedBps;
          task.hlsPercent = p.percent;
        },
      };

      const result = isDash
        ? await downloadAndMuxDashToSink({
            manifestUrl: task.url,
            videoRepresentationId: task.variantUri,
            createSink: prepareSink,
            ...sharedStreamOpts,
          })
        : await downloadAndMuxHlsToSink({
            playlistUrl: task.url,
            variantUri: task.variantUri,
            sink: await prepareSink('mp4'),
            ...sharedStreamOpts,
          });

      if (abort.signal.aborted) {
        if (sinkState.localTarget) {
          await sinkState.localTarget.cleanupOnAbort();
          sinkState.localTarget = null;
        }
        if (sinkState.opfsTemp) {
          await sinkState.opfsTemp.dispose();
          sinkState.opfsTemp = null;
        }
        if (sinkState.memoryFallbackSink) {
          await sinkState.memoryFallbackSink.abort();
          sinkState.memoryFallbackSink = null;
        }
        task.status = 'cancelled';
        task.hlsDetail = '已取消';
        return;
      }

      const resolvedContainer: 'mp4' | 'webm' =
        result.outputContainer ?? task.outputContainer ?? 'mp4';
      task.outputContainer = resolvedContainer;
      task.targetRelativePath = applyOutputContainerExt(task.targetRelativePath, resolvedContainer);

      task.hlsPhase = 'saving';
      task.hlsPercent = 98;
      task.hlsDetail = resolvedContainer === 'webm' ? '正在儲存 WebM 檔案…' : '正在儲存 MP4 檔案…';
      task.totalBytes = result.totalBytes;

      if (sinkState.localTarget) {
        task.localFsWrittenPath = sinkState.localTarget.finalPath;
        task.bytesReceived = result.totalBytes;
        task.totalBytes = result.totalBytes;
        sinkState.localTarget = null;
      } else if (sinkState.opfsTemp) {
        const tempHandle = sinkState.opfsTemp;
        const file = await tempHandle.getFile();
        const blobUrl = URL.createObjectURL(file);
        try {
          const downloadId = await chrome.downloads.download({
            url: blobUrl,
            filename: task.targetRelativePath,
            conflictAction: task.conflictAction,
            saveAs: Boolean(task.saveAs),
          });
          task.chromeDownloadId = downloadId;
          sinkState.opfsTemp = null; // Ownership transferred to pendingBlobDownloads cleanup
          await registerPendingBlobDownload(downloadId, blobUrl, () => tempHandle.dispose());
        } catch (dlErr) {
          URL.revokeObjectURL(blobUrl);
          throw dlErr;
        }
        task.bytesReceived = result.totalBytes;
      } else if (sinkState.memoryFallbackSink) {
        const blob = sinkState.memoryFallbackSink.toBlob(
          resolvedContainer === 'webm' ? 'video/webm' : 'video/mp4'
        );
        await sinkState.memoryFallbackSink.abort();
        sinkState.memoryFallbackSink = null;
        const blobUrl = URL.createObjectURL(blob);
        try {
          const downloadId = await chrome.downloads.download({
            url: blobUrl,
            filename: task.targetRelativePath,
            conflictAction: task.conflictAction,
            saveAs: Boolean(task.saveAs),
          });
          task.chromeDownloadId = downloadId;
          await registerPendingBlobDownload(downloadId, blobUrl);
        } catch (dlErr) {
          URL.revokeObjectURL(blobUrl);
          throw dlErr;
        }
        task.bytesReceived = result.totalBytes;
      }

      task.status = 'completed';
      task.hlsPercent = 100;
      task.speedBps = 0;
      const skippedNote = result.skippedSegments ? ` · 略過 ${result.skippedSegments} 個失效分片` : '';
      task.hlsDetail = `已完成合併（${result.segmentCount} 分片${result.isEncrypted ? ' · AES-128' : ''}${skippedNote}）`;
      task.completedAt = Date.now();
    } catch (err) {
      if (sinkState.localTarget) {
        await sinkState.localTarget.cleanupOnAbort().catch(() => {});
      }
      if (sinkState.opfsTemp) {
        await sinkState.opfsTemp.dispose().catch(() => {});
      }
      if (sinkState.memoryFallbackSink) {
        await sinkState.memoryFallbackSink.abort().catch(() => {});
      }

      if (abort.signal.aborted || (err as { name?: string })?.name === 'AbortError') {
        task.status = 'cancelled';
        task.hlsDetail = '已取消';
      } else {
        task.status = 'failed';
        task.error = err instanceof Error ? err.message : String(err);
        task.hlsDetail = '合併失敗';
      }
      task.speedBps = 0;
    } finally {
      ctrl.resumeWaiters.length = 0;
      if (task.status === 'completed') {
        hlsControllers.delete(task.taskId);
      }
      if (refererRuleInstalled) {
        await sendRuntimeMessage({
          type: 'CLEAR_HLS_REFERER_RULE',
          payload: { ruleId },
        }).catch(() => {});
      }
      pumpHlsQueue();
    }
  }

  function enqueueHlsDownload(input: EnqueueHlsInput): HlsUiTask {
    const streamType = input.streamType ?? 'hls';
    const outputContainer = input.outputContainer ?? 'mp4';
    const prefix = streamType === 'dash' ? 'dash' : 'hls';
    const batchId = `${prefix}_batch_${Date.now()}`;
    const taskId = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const task: HlsUiTask = {
      taskId,
      batchId,
      mediaId: input.mediaId,
      url: input.url,
      sourceTabId: input.sourceTabId,
      targetRelativePath: applyOutputContainerExt(input.targetRelativePath, outputContainer),
      conflictAction: input.conflictAction,
      status: 'queued',
      bytesReceived: 0,
      totalBytes: 0,
      speedBps: 0,
      createdAt: Date.now(),
      isHls: true,
      streamType,
      outputContainer,
      hlsPhase: 'probing',
      hlsPercent: 0,
      hlsDetail: '等待開始…',
      hlsReferer: input.hlsReferer,
      variantUri: input.variantUri,
      saveAs: input.saveAs,
    };

    if (input.localDirHandle) {
      hlsControllers.set(taskId, {
        abort: new AbortController(),
        paused: false,
        resumeWaiters: [],
        localDirHandle: input.localDirHandle,
        ruleId: 0,
      });
    }

    hlsTasks.value = [task, ...hlsTasks.value];
    pumpHlsQueue();
    return task;
  }

  function enqueueHlsBatch(inputs: EnqueueHlsInput[]): HlsUiTask[] {
    const created: HlsUiTask[] = [];
    for (const input of inputs) {
      created.push(enqueueHlsDownload(input));
    }
    return created;
  }

  function controlHlsTasks(payload: {
    action: 'pause' | 'resume' | 'cancel' | 'retry' | 'retry_via_tab' | 'clear_completed' | 'show';
    taskId?: string;
    all?: boolean;
  }): boolean {
    const { action, taskId, all } = payload;

    if (action === 'clear_completed') {
      const kept: HlsUiTask[] = [];
      for (const t of hlsTasks.value) {
        if (t.status === 'completed' || t.status === 'cancelled') {
          hlsControllers.delete(t.taskId);
        } else {
          kept.push(t);
        }
      }
      hlsTasks.value = kept;
      return false; // Also clear chrome completed tasks
    }

    const targets = all
      ? hlsTasks.value
      : taskId
        ? hlsTasks.value.filter((t) => t.taskId === taskId)
        : [];

    if (targets.length === 0) return false;

    for (const task of targets) {
      const ctrl = hlsControllers.get(task.taskId);
      if (action === 'pause') {
        if (task.status === 'downloading') {
          if (ctrl) ctrl.paused = true;
          task.status = 'paused';
          task.speedBps = 0;
        } else if (task.status === 'queued') {
          task.status = 'paused';
        }
      } else if (action === 'resume') {
        if (task.status === 'paused') {
          if (ctrl && ctrl.paused) {
            ctrl.paused = false;
            task.status = 'downloading';
            const waiters = ctrl.resumeWaiters.splice(0);
            for (const wake of waiters) wake();
          } else {
            task.status = 'queued';
          }
        }
      } else if (action === 'cancel') {
        if (task.status === 'downloading' || task.status === 'paused' || task.status === 'queued') {
          if (ctrl) {
            ctrl.paused = false;
            ctrl.abort.abort();
            const waiters = ctrl.resumeWaiters.splice(0);
            for (const wake of waiters) wake();
          }
          task.status = 'cancelled';
          task.speedBps = 0;
        }
      } else if (action === 'retry') {
        if (task.status === 'failed' || task.status === 'cancelled') {
          task.status = 'queued';
          task.error = undefined;
          task.hlsPercent = 0;
          task.bytesReceived = 0;
          task.totalBytes = 0;
          task.completedSegments = 0;
          task.totalSegments = 0;
          task.hlsDetail = '等待重試…';
        }
      } else if (action === 'show' && typeof task.chromeDownloadId === 'number') {
        try {
          chrome.downloads.show(task.chromeDownloadId);
        } catch {
          // ignore
        }
      }
    }

    if (action === 'resume' || action === 'retry' || action === 'cancel') {
      pumpHlsQueue();
    }

    // If single HLS task action, no need to forward to background download-manager
    return !all && Boolean(taskId);
  }

  async function sendControl(payload: {
    action: 'pause' | 'resume' | 'cancel' | 'retry' | 'retry_via_tab' | 'clear_completed' | 'show';
    taskId?: string;
    batchId?: string;
    all?: boolean;
  }): Promise<void> {
    const handledExclusively = controlHlsTasks(payload);
    if (handledExclusively) return;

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

  function getTaskMetrics(task: AnyDownloadTask): {
    bytesReceived: number;
    totalBytes: number;
    percent: number | null;
    speedBps: number;
  } {
    if (isHlsTask(task)) {
      if (task.status === 'completed') {
        return {
          bytesReceived: task.bytesReceived,
          totalBytes: task.totalBytes,
          percent: 100,
          speedBps: 0,
        };
      }
      return {
        bytesReceived: task.bytesReceived,
        totalBytes: task.totalBytes,
        percent: typeof task.hlsPercent === 'number' ? task.hlsPercent : null,
        speedBps: task.status === 'downloading' ? (task.speedBps ?? 0) : 0,
      };
    }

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
    for (const ctrl of hlsControllers.values()) {
      ctrl.abort.abort();
    }
    for (const downloadId of Array.from(pendingBlobDownloads.keys())) {
      releasePendingBlobDownload(downloadId);
    }
    earlyFinishedDownloadIds.clear();
  }

  return {
    tasks,
    hlsTasks,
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
    enqueueHlsDownload,
    enqueueHlsBatch,
    sendControl,
    getTaskMetrics,
    dispose,
  };
});
