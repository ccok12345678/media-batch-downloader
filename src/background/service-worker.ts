import {
  SCAN_PORT_NAME,
  type ExtensionMessage,
  type MessageResponse,
  type ScanStreamEvent,
  type ScanStreamRequest,
} from '../shared/types';
import { invalidateTabScanState, listScannableTabs, scanTabs } from './tab-scanner';
import {
  bindDownloadIdToIntent,
  handleDeterminingFilename,
  registerPendingFilenameIntent,
  removePendingIntent,
} from './filename-resolver';
import {
  controlDownloadQueue,
  enqueueBatchDownload,
  handleDownloadDelta,
  reconcileQueueState,
} from './download-manager';
import {
  clearCapturedHlsStreamsForTab,
  clearHlsRefererRule,
  detectStreamNetworkRequest,
  extractContentTypeHeader,
  getCapturedHlsStreamsForTab,
  recordCapturedHlsStream,
  setHlsRefererRule,
} from './hls-sniffer';

async function configureSidePanelBehavior(): Promise<void> {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (err) {
    console.error('[SW] Failed to set sidePanel behavior:', err);
  }
}

// Register ALL top-level listeners synchronously
chrome.runtime.onInstalled.addListener(() => {
  void configureSidePanelBehavior();
});

chrome.runtime.onStartup.addListener(() => {
  void configureSidePanelBehavior();
  void reconcileQueueState();
});

chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  void handleDeterminingFilename(downloadItem, suggest);
  return true;
});

chrome.downloads.onChanged.addListener((delta) => {
  void handleDownloadDelta(delta);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' || typeof changeInfo.url === 'string') {
    void invalidateTabScanState(tabId);
  }
  if (typeof changeInfo.url === 'string') {
    void clearCapturedHlsStreamsForTab(tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void invalidateTabScanState(tabId);
  void clearCapturedHlsStreamsForTab(tabId);
});

// Passive HLS (.m3u8) / DASH (.mpd) manifest network sniffer (MV3 non-blocking webRequest)
// Only record successful (2xx) responses so 404 probes and pre-redirect 3xx URLs are excluded.
if (chrome.webRequest?.onHeadersReceived) {
  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.tabId < 0) return undefined;
      if (details.statusCode < 200 || details.statusCode >= 300) return undefined;
      const contentType = extractContentTypeHeader(details.responseHeaders);
      const streamType = detectStreamNetworkRequest(details.url, contentType);
      if (streamType) {
        void recordCapturedHlsStream({
          tabId: details.tabId,
          url: details.url,
          initiator: details.initiator,
          mimeType: contentType,
          streamType,
        });
      }
      return undefined;
    },
    { urls: ['<all_urls>'] },
    ['responseHeaders']
  );
}

if (chrome.webRequest?.onCompleted) {
  chrome.webRequest.onCompleted.addListener(
    (details) => {
      if (details.tabId < 0 || !details.fromCache) return;
      if (details.statusCode < 200 || details.statusCode >= 300) return;
      const contentType = extractContentTypeHeader(details.responseHeaders);
      const streamType = detectStreamNetworkRequest(details.url, contentType);
      if (streamType) {
        void recordCapturedHlsStream({
          tabId: details.tabId,
          url: details.url,
          initiator: details.initiator,
          mimeType: contentType,
          streamType,
        });
      }
    },
    { urls: ['<all_urls>'] },
    ['responseHeaders']
  );
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== SCAN_PORT_NAME) return;

  let disconnected = false;
  let activeAbort: AbortController | null = null;

  const postEvent = (event: ScanStreamEvent): void => {
    if (disconnected) return;
    try {
      port.postMessage(event);
    } catch {
      disconnected = true;
      activeAbort?.abort();
    }
  };

  port.onDisconnect.addListener(() => {
    disconnected = true;
    activeAbort?.abort();
  });

  port.onMessage.addListener((msg: ScanStreamRequest) => {
    if (msg?.type !== 'START_SCAN_STREAM') return;

    activeAbort?.abort();
    const controller = new AbortController();
    activeAbort = controller;

    void (async () => {
      try {
        const result = await scanTabs({
          tabIds: msg.payload?.tabIds,
          includeBackgroundImages: msg.payload?.includeBackgroundImages,
          includeSvg: msg.payload?.includeSvg,
          includeIframes: msg.payload?.includeIframes,
          forceRefresh: msg.payload?.forceRefresh,
          signal: controller.signal,
          onStart: ({ totalTabs, skippedTabs }) => {
            postEvent({ type: 'SCAN_STARTED', totalTabs, skippedTabs });
          },
          onTabResult: ({ completedTabs, totalTabs, tab, tabItems, fromCache }) => {
            postEvent({
              type: 'SCAN_TAB_RESULT',
              completedTabs,
              totalTabs,
              tabId: tab.id as number,
              tabTitle: tab.title || tab.url || `Tab #${tab.id}`,
              tabItems,
              fromCache,
            });
          },
          onTabSkipped: ({ completedTabs, totalTabs, skipped }) => {
            postEvent({
              type: 'SCAN_TAB_SKIPPED',
              completedTabs,
              totalTabs,
              skipped,
            });
          },
        });

        if (!controller.signal.aborted) {
          postEvent({
            type: 'SCAN_COMPLETE',
            result: {
              items: result.items,
              scannedTabIds: result.scannedTabIds,
              skippedTabs: result.skippedTabs,
              scannedAt: result.scannedAt,
            },
            cachedHits: result.cachedHits,
          });
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          postEvent({
            type: 'SCAN_ERROR',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })();
  });
});

void configureSidePanelBehavior();

async function initiateTrackedSingleDownload(params: {
  url: string;
  targetRelativePath?: string;
  conflictAction?: 'uniquify' | 'overwrite' | 'prompt';
  saveAs?: boolean;
}): Promise<number> {
  const conflictAction = params.conflictAction ?? 'uniquify';
  let intentId: string | null = null;

  if (params.targetRelativePath) {
    intentId = await registerPendingFilenameIntent({
      url: params.url,
      targetRelativePath: params.targetRelativePath,
      conflictAction,
    });
  }

  try {
    const options: chrome.downloads.DownloadOptions = {
      url: params.url,
      conflictAction,
      saveAs: Boolean(params.saveAs),
    };
    if (params.targetRelativePath) {
      options.filename = params.targetRelativePath;
    }

    const downloadId = await chrome.downloads.download(options);
    if (intentId) {
      await bindDownloadIdToIntent(intentId, downloadId);
    }
    return downloadId;
  } catch (err) {
    if (intentId) {
      await removePendingIntent(intentId);
    }
    throw err;
  }
}

async function handleMessage(message: ExtensionMessage): Promise<MessageResponse> {
  switch (message.type) {
    case 'LIST_SCANNABLE_TABS': {
      const tabs = await listScannableTabs(Boolean(message.payload?.allWindows));
      return { ok: true, data: tabs };
    }

    case 'SCAN_TABS': {
      const result = await scanTabs({
        tabIds: message.payload?.tabIds,
        includeBackgroundImages: message.payload?.includeBackgroundImages,
        includeSvg: message.payload?.includeSvg,
        includeIframes: message.payload?.includeIframes,
        forceRefresh: message.payload?.forceRefresh,
      });
      return {
        ok: true,
        data: {
          items: result.items,
          scannedTabIds: result.scannedTabIds,
          skippedTabs: result.skippedTabs,
          scannedAt: result.scannedAt,
        },
      };
    }

    case 'DOWNLOAD_SINGLE': {
      const { url, filename, conflictAction = 'uniquify', saveAs = false } = message.payload;
      const downloadId = await initiateTrackedSingleDownload({
        url,
        targetRelativePath: filename,
        conflictAction,
        saveAs,
      });
      return { ok: true, data: { downloadId } };
    }

    case 'START_BATCH_DOWNLOAD': {
      const { items, subdir } = message.payload;
      if (!items || items.length === 0) {
        return { ok: false, error: '沒有可下載的項目' };
      }
      const result = await enqueueBatchDownload(items, subdir);
      return { ok: true, data: result };
    }

    case 'CONTROL_DOWNLOAD': {
      const state = await controlDownloadQueue(message.payload);
      return { ok: true, data: state };
    }

    case 'GET_QUEUE_STATE': {
      const state = await reconcileQueueState();
      return { ok: true, data: state };
    }

    case 'SET_HLS_REFERER_RULE': {
      await setHlsRefererRule(message.payload);
      return { ok: true };
    }

    case 'CLEAR_HLS_REFERER_RULE': {
      await clearHlsRefererRule(message.payload.ruleId);
      return { ok: true };
    }

    case 'GET_CAPTURED_HLS_STREAMS': {
      const tabId = message.payload?.tabId;
      if (typeof tabId === 'number') {
        const streams = await getCapturedHlsStreamsForTab(tabId);
        return { ok: true, data: streams };
      }
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      const streams = typeof active?.id === 'number' ? await getCapturedHlsStreamsForTab(active.id) : [];
      return { ok: true, data: streams };
    }

    default:
      return {
        ok: false,
        error: `不支援的訊息類型：${(message as { type?: string }).type ?? 'unknown'}`,
      };
  }
}

chrome.runtime.onMessage.addListener(
  (
    message: ExtensionMessage,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response: MessageResponse) => void
  ) => {
    (async () => {
      try {
        const response = await handleMessage(message);
        sendResponse(response);
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        console.error('[SW] Message handling failed:', message?.type, err);
        sendResponse({ ok: false, error: errorMessage });
      }
    })();
    return true;
  }
);
