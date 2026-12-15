export type MediaType = 'image' | 'video';

export type ConflictAction = 'uniquify' | 'overwrite' | 'prompt';

export interface MediaItem {
  id: string;
  url: string;
  type: MediaType;
  ext: string;
  mimeType?: string;
  originalFilename: string;
  width?: number;
  height?: number;
  fileSize?: number;
  sourceTabIds: number[];
  primaryTabTitle: string;
  primaryTabUrl: string;
  domain: string;
  previewUrl?: string;
  sourceTag?: string;
  streamType?: 'hls' | 'dash';
  /** Referer of the page that played the stream (HLS or DASH) */
  hlsReferer?: string;
  restricted?: boolean;
  restrictionReason?: string;
}

export interface ExtractedRawMedia {
  url: string;
  type: MediaType;
  width?: number;
  height?: number;
  mimeType?: string;
  previewUrl?: string;
  sourceTag?: string;
  streamType?: 'hls' | 'dash';
  /** Referer of the page that played the stream (HLS or DASH) */
  hlsReferer?: string;
  restricted?: boolean;
  restrictionReason?: string;
  /** True when url has already been passed through normalizeUrl() */
  normalized?: boolean;
}

export interface CapturedHlsStream {
  url: string;
  tabId: number;
  streamType?: 'hls' | 'dash';
  initiator?: string;
  mimeType?: string;
  capturedAt: number;
}

export interface ScannableTab {
  id: number;
  windowId: number;
  title: string;
  url: string;
  domain: string;
  favIconUrl?: string;
  active: boolean;
  discarded?: boolean;
  frozen?: boolean;
  scannable: boolean;
  unscannableReason?: string;
}

export interface SkippedTabInfo {
  tabId: number;
  title: string;
  reason: string;
  retryable?: boolean;
}

export interface FilterConfig {
  mediaTypes: MediaType[];
  extensions: string[];
  tabIds: number[];
  urlInclude: string;
  urlExclude: string;
  urlUseRegex: boolean;
  filenameInclude: string;
  filenameExclude: string;
  filenameUseRegex: boolean;
  filenameCaseSensitive: boolean;
  minWidth?: number;
  minHeight?: number;
  minFileSize?: number;
  maxFileSize?: number;
  hideRestricted?: boolean;
}

export interface FilterPreset {
  id: string;
  name: string;
  filter: FilterConfig;
  createdAt: number;
}

export interface RenameConfig {
  enabled: boolean;
  template: string;
  startIndex: number;
  step: number;
  padLength: number;
  prefix: string;
  suffix: string;
  findText: string;
  replaceText: string;
  useRegex: boolean;
  caseTransform: 'none' | 'lower' | 'upper';
}

export interface DownloadLocationConfig {
  subdir: string;
  conflictAction: ConflictAction;
}

export interface ScanPreferences {
  includeBackgroundImages: boolean;
  includeSvg: boolean;
  includeIframes: boolean;
  defaultMinSize: number;
}

export interface UserSettings {
  defaultLocation: DownloadLocationConfig;
  defaultRename: RenameConfig;
  concurrency: number;
  scanPreferences: ScanPreferences;
  notificationsEnabled: boolean;
}

export type TaskStatus =
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface DownloadTask {
  taskId: string;
  batchId: string;
  mediaId: string;
  url: string;
  sourceTabId?: number;
  targetRelativePath: string;
  conflictAction: ConflictAction;
  chromeDownloadId?: number;
  status: TaskStatus;
  bytesReceived: number;
  totalBytes: number;
  speedBps?: number;
  error?: string;
  createdAt: number;
  completedAt?: number;
}

export interface BatchDownloadItemInput {
  mediaId: string;
  url: string;
  sourceTabId?: number;
  targetRelativePath: string;
  conflictAction: ConflictAction;
}

export interface ScanTabsResult {
  items: MediaItem[];
  scannedTabIds: number[];
  skippedTabs: SkippedTabInfo[];
  scannedAt: number;
}

export interface DownloadQueueState {
  tasks: DownloadTask[];
  downloadIdMap: Record<number, string>;
  concurrency: number;
  updatedAt: number;
}

// Runtime Message Protocol
export type ExtensionMessage =
  | {
      type: 'LIST_SCANNABLE_TABS';
      payload?: { allWindows?: boolean };
    }
  | {
      type: 'SCAN_TABS';
      payload: {
        tabIds?: number[];
        includeBackgroundImages?: boolean;
        includeSvg?: boolean;
        includeIframes?: boolean;
        forceRefresh?: boolean;
      };
    }
  | {
      type: 'DOWNLOAD_SINGLE';
      payload: {
        url: string;
        filename?: string;
        conflictAction?: ConflictAction;
        saveAs?: boolean;
        sourceTabId?: number;
      };
    }
  | {
      type: 'START_BATCH_DOWNLOAD';
      payload: {
        items: BatchDownloadItemInput[];
        subdir?: string;
      };
    }
  | {
      type: 'CONTROL_DOWNLOAD';
      payload: {
        action: 'pause' | 'resume' | 'cancel' | 'retry' | 'retry_via_tab' | 'clear_completed' | 'show';
        taskId?: string;
        batchId?: string;
        all?: boolean;
      };
    }
  | {
      type: 'GET_QUEUE_STATE';
    }
  | {
      type: 'SET_HLS_REFERER_RULE';
      payload: {
        ruleId: number;
        domains: string[];
        referer: string;
      };
    }
  | {
      type: 'CLEAR_HLS_REFERER_RULE';
      payload: {
        ruleId: number;
      };
    }
  | {
      type: 'GET_CAPTURED_HLS_STREAMS';
      payload?: {
        tabId?: number;
      };
    };

export interface MessageResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

// Streaming Scan Port Protocol
export const SCAN_PORT_NAME = 'media-scan-stream';

export interface ScanStreamRequest {
  type: 'START_SCAN_STREAM';
  payload: {
    tabIds?: number[];
    includeBackgroundImages?: boolean;
    includeSvg?: boolean;
    includeIframes?: boolean;
    forceRefresh?: boolean;
  };
}

export type ScanStreamEvent =
  | {
      type: 'SCAN_STARTED';
      totalTabs: number;
      skippedTabs: SkippedTabInfo[];
    }
  | {
      type: 'SCAN_TAB_RESULT';
      completedTabs: number;
      totalTabs: number;
      tabId: number;
      tabTitle: string;
      tabItems: MediaItem[];
      fromCache?: boolean;
    }
  | {
      type: 'SCAN_TAB_SKIPPED';
      completedTabs: number;
      totalTabs: number;
      skipped: SkippedTabInfo;
    }
  | {
      type: 'SCAN_COMPLETE';
      result: ScanTabsResult;
      cachedHits: number;
    }
  | {
      type: 'SCAN_ERROR';
      error: string;
    };
