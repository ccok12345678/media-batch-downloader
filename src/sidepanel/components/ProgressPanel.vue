<script setup lang="ts">
import { isHlsTask, useDownloadStore } from '../stores/downloadStore';
import type { DownloadTask } from '@/shared/types';

const downloadStore = useDownloadStore();

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function formatSpeed(bps: number): string {
  if (!bps || bps <= 0) return '0 B/s';
  return `${formatBytes(bps)}/s`;
}

function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return '--';
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function extractFilename(relativePath: string): string {
  const parts = relativePath.split('/');
  return parts[parts.length - 1] || relativePath;
}

function statusMeta(status: DownloadTask['status']): { label: string; cls: string; icon: string } {
  switch (status) {
    case 'downloading':
      return { label: '下載中', cls: 'text-info bg-info/15 border-info/35', icon: 'i-lucide-arrow-down-circle' };
    case 'queued':
      return { label: '排隊中', cls: 'text-ink-secondary bg-surface-2 border-line-subtle', icon: 'i-lucide-clock' };
    case 'paused':
      return { label: '已暫停', cls: 'text-warn bg-warn/15 border-warn/35', icon: 'i-lucide-pause-circle' };
    case 'completed':
      return { label: '已完成', cls: 'text-ok bg-ok/15 border-ok/35', icon: 'i-lucide-check-circle-2' };
    case 'failed':
      return { label: '失敗', cls: 'text-danger bg-danger/15 border-danger/35', icon: 'i-lucide-x-circle' };
    case 'cancelled':
      return { label: '已取消', cls: 'text-ink-muted bg-surface-2 border-line-subtle', icon: 'i-lucide-ban' };
  }
}
</script>

<template>
  <main class="flex-1 min-h-0 flex flex-col">
    <!-- Overall Progress Card -->
    <section class="shrink-0 p-3 border-b border-line-subtle bg-surface-1/80 space-y-2.5">
      <div class="flex items-center justify-between gap-2">
        <div>
          <h2 class="text-sm font-semibold text-ink-primary">批次下載進度</h2>
          <p class="text-[11px] font-mono text-ink-secondary mt-0.5 tabular-nums">
            同時下載上限 {{ downloadStore.concurrency }} · 速度 {{ formatSpeed(downloadStore.totalSpeedBps) }} · ETA {{ formatEta(downloadStore.estimatedRemainingSeconds) }}
          </p>
        </div>
        <span class="text-xl font-mono font-semibold tabular-nums text-accent">
          {{ downloadStore.overallPercent }}%
        </span>
      </div>

      <!-- Overall Progress Bar -->
      <div role="progressbar" aria-label="整體進度" :aria-valuenow="downloadStore.overallPercent"
           class="h-2 rounded-full bg-canvas overflow-hidden border border-line-strong/60">
        <div
          class="h-full transition-all duration-300"
          :class="
            downloadStore.counts.failed > 0 && downloadStore.counts.active === 0
              ? 'bg-warn'
              : downloadStore.overallPercent === 100 && downloadStore.counts.total > 0
                ? 'bg-ok'
                : 'bg-accent'
          "
          :style="{ width: `${downloadStore.overallPercent}%` }"
        />
      </div>

      <!-- Summary Counters -->
      <div class="grid grid-cols-4 gap-1.5 text-center font-mono tabular-nums">
        <div class="rounded-md bg-canvas border border-line-subtle py-1.5">
          <div class="text-sm font-semibold text-ok">{{ downloadStore.counts.completed }}</div>
          <div class="text-[11px] font-sans text-ink-secondary">完成</div>
        </div>
        <div class="rounded-md bg-canvas border border-line-subtle py-1.5">
          <div class="text-sm font-semibold text-info">{{ downloadStore.counts.downloading }}</div>
          <div class="text-[11px] font-sans text-ink-secondary">進行中</div>
        </div>
        <div class="rounded-md bg-canvas border border-line-subtle py-1.5">
          <div class="text-sm font-semibold text-ink-primary">{{ downloadStore.counts.queued + downloadStore.counts.paused }}</div>
          <div class="text-[11px] font-sans text-ink-secondary">排隊/暫停</div>
        </div>
        <div class="rounded-md bg-canvas border border-line-subtle py-1.5">
          <div class="text-sm font-semibold text-danger">{{ downloadStore.counts.failed }}</div>
          <div class="text-[11px] font-sans text-ink-secondary">失敗</div>
        </div>
      </div>

      <!-- Global Controls -->
      <div class="queue-actions flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          class="btn-secondary px-2.5 py-1 text-xs"
          :disabled="downloadStore.counts.downloading + downloadStore.counts.queued === 0"
          @click="downloadStore.sendControl({ action: 'pause', all: true })"
        >
          <span class="i-lucide-pause text-xs" />
          <span>全部暫停</span>
        </button>

        <button
          type="button"
          class="btn-secondary px-2.5 py-1 text-xs"
          :disabled="downloadStore.counts.paused === 0"
          @click="downloadStore.sendControl({ action: 'resume', all: true })"
        >
          <span class="i-lucide-play text-xs" />
          <span>全部繼續</span>
        </button>

        <button
          type="button"
          class="btn-secondary px-2.5 py-1 text-xs text-warn"
          :disabled="downloadStore.counts.failed === 0"
          @click="downloadStore.sendControl({ action: 'retry', all: true })"
        >
          <span class="i-lucide-rotate-ccw text-xs" />
          <span>重試失敗</span>
        </button>

        <button
          type="button"
          class="btn-ghost px-2 py-1 text-xs text-danger"
          :disabled="downloadStore.counts.active === 0"
          @click="downloadStore.sendControl({ action: 'cancel', all: true })"
        >
          全部取消
        </button>

        <button
          type="button"
          class="btn-ghost px-2 py-1 text-xs ml-auto"
          :disabled="downloadStore.counts.completed + downloadStore.counts.cancelled === 0"
          @click="downloadStore.sendControl({ action: 'clear_completed' })"
        >
          清除完成
        </button>
      </div>
    </section>

    <!-- Status Filter Tabs -->
    <nav class="shrink-0 px-3 py-1.5 border-b border-line-subtle bg-canvas flex flex-wrap items-center gap-1" aria-label="任務狀態篩選">
      <button
        v-for="tab in [
          { id: 'all', label: `全部 (${downloadStore.counts.total})` },
          { id: 'active', label: `進行中 (${downloadStore.counts.active})` },
          { id: 'failed', label: `失敗 (${downloadStore.counts.failed + downloadStore.counts.cancelled})` },
          { id: 'completed', label: `已完成 (${downloadStore.counts.completed})` },
        ] as const"
        :key="tab.id"
        type="button"
        class="seg-btn px-2 py-1 text-xs"
        :class="downloadStore.statusFilter === tab.id ? 'seg-btn-active' : 'seg-btn-inactive'"
        :aria-pressed="downloadStore.statusFilter === tab.id"
        @click="downloadStore.statusFilter = tab.id"
      >
        {{ tab.label }}
      </button>
    </nav>

    <!-- Task Queue List -->
    <section class="flex-1 min-h-36 overflow-y-auto p-3 space-y-2">
      <div
        v-if="downloadStore.filteredTasks.length === 0"
        class="empty-state"
      >
        <span class="i-lucide-inbox text-4xl text-accent" />
        <p class="text-xs text-ink-primary font-medium">{{ downloadStore.counts.total ? '沒有符合此狀態的任務' : '目前沒有下載任務' }}</p>
        <p v-if="!downloadStore.counts.total">
          在「探索」勾選媒體並按「開始下載」，<br />就能在這裡查看進度。
        </p>
      </div>

      <article
        v-for="task in downloadStore.filteredTasks"
        :key="task.taskId"
        class="panel-card p-2.5 space-y-2"
      >
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="min-w-0 flex-1 basis-44">
            <div class="flex items-center gap-1.5">
              <span
                class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold border shrink-0"
                :class="statusMeta(task.status).cls"
              >
                <span :class="statusMeta(task.status).icon" class="text-[11px]" />
                <span>{{ statusMeta(task.status).label }}</span>
              </span>
              <span
                v-if="isHlsTask(task)"
                class="px-1 py-0.5 rounded text-[9px] font-mono font-semibold bg-ok/15 text-ok border border-ok/35 shrink-0"
              >
                {{
                  task.streamType === 'dash'
                    ? task.outputContainer === 'webm'
                      ? 'DASH→WEBM'
                      : 'DASH→MP4'
                    : 'HLS→MP4'
                }}
              </span>
              <p
                class="text-xs font-semibold text-ink-primary truncate"
                :title="extractFilename(task.targetRelativePath)"
              >
                {{ extractFilename(task.targetRelativePath) }}
              </p>
            </div>
            <p
              class="text-[11px] font-mono text-ink-muted truncate mt-1"
              :title="task.targetRelativePath"
            >
              <template v-if="isHlsTask(task) && task.hlsDetail">
                {{ task.hlsDetail }} · {{ task.targetRelativePath }}
              </template>
              <template v-else>
                {{ task.targetRelativePath }}
              </template>
            </p>
          </div>

          <!-- Single-task Actions -->
          <div class="flex items-center gap-1 shrink-0 ml-auto">
            <button
              v-if="task.status === 'downloading'"
              type="button"
              class="btn-ghost p-1"
              title="暫停"
              aria-label="暫停"
              @click="downloadStore.sendControl({ action: 'pause', taskId: task.taskId })"
            >
              <span class="i-lucide-pause text-xs" />
            </button>

            <button
              v-if="task.status === 'paused'"
              type="button"
              class="btn-ghost p-1 text-info"
              title="繼續"
              aria-label="繼續"
              @click="downloadStore.sendControl({ action: 'resume', taskId: task.taskId })"
            >
              <span class="i-lucide-play text-xs" />
            </button>

            <button
              v-if="task.status === 'queued' || task.status === 'downloading' || task.status === 'paused'"
              type="button"
              class="btn-ghost p-1 text-danger"
              title="取消"
              aria-label="取消"
              @click="downloadStore.sendControl({ action: 'cancel', taskId: task.taskId })"
            >
              <span class="i-lucide-x text-xs" />
            </button>

            <button
              v-if="task.status === 'failed' && !isHlsTask(task) && typeof task.sourceTabId === 'number'"
              type="button"
              class="btn-secondary px-2 py-1 text-[11px] text-warn border-warn/50"
              title="若因防盜鏈 (403/Referer) 失敗，改由原分頁環境 fetch 轉存"
              @click="downloadStore.sendControl({ action: 'retry_via_tab', taskId: task.taskId })"
            >
              <span class="i-lucide-shield-check text-xs" />
              <span>分頁重試</span>
            </button>

            <button
              v-if="task.status === 'failed' || task.status === 'cancelled'"
              type="button"
              class="btn-secondary px-2 py-1 text-[11px]"
              title="重新下載"
              @click="downloadStore.sendControl({ action: 'retry', taskId: task.taskId })"
            >
              <span class="i-lucide-rotate-ccw text-xs" />
              <span>重試</span>
            </button>

            <button
              v-if="task.status === 'completed' && typeof task.chromeDownloadId === 'number'"
              type="button"
              class="btn-secondary px-2 py-1 text-[11px]"
              title="在檔案總管中顯示"
              @click="downloadStore.sendControl({ action: 'show', taskId: task.taskId })"
            >
              <span class="i-lucide-folder-open text-xs" />
              <span>開啟</span>
            </button>
          </div>
        </div>

        <!-- Per-file Progress Bar & Byte Metrics -->
        <div
          v-if="task.status === 'downloading' || task.status === 'paused' || task.status === 'completed'"
          class="space-y-1"
        >
          <div class="h-1.5 rounded-full bg-canvas overflow-hidden">
            <div
              v-if="downloadStore.getTaskMetrics(task).percent !== null"
              class="h-full transition-all duration-200"
              :class="
                task.status === 'completed'
                  ? 'bg-ok'
                  : task.status === 'paused'
                    ? 'bg-warn'
                    : 'bg-info'
              "
              :style="{ width: `${downloadStore.getTaskMetrics(task).percent}%` }"
            />
            <div v-else class="h-full w-1/2 bg-info/70 animate-pulse rounded-full" />
          </div>

          <div class="flex flex-wrap items-center justify-between text-[11px] font-mono text-ink-secondary tabular-nums">
            <span>
              {{ formatBytes(downloadStore.getTaskMetrics(task).bytesReceived) }}
              <template v-if="downloadStore.getTaskMetrics(task).totalBytes > 0">
                / {{ formatBytes(downloadStore.getTaskMetrics(task).totalBytes) }}
              </template>
            </span>
            <span>
              <template v-if="task.status === 'downloading' && downloadStore.getTaskMetrics(task).speedBps > 0">
                {{ formatSpeed(downloadStore.getTaskMetrics(task).speedBps) }} ·
              </template>
              {{
                downloadStore.getTaskMetrics(task).percent !== null
                  ? `${downloadStore.getTaskMetrics(task).percent}%`
                  : '計算中…'
              }}
            </span>
          </div>
        </div>

        <!-- Error Banner -->
        <div
          v-if="task.error && task.status === 'failed'"
          class="text-[11px] font-mono text-danger bg-danger/12 border border-danger/35 rounded px-2 py-1.5 break-all"
        >
          錯誤：{{ task.error }}
        </div>
      </article>
    </section>
  </main>
</template>
