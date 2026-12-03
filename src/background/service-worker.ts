import type { ExtensionMessage, MessageResponse } from '../shared/types';
import { listScannableTabs, scanTabs } from './tab-scanner';

async function configureSidePanelBehavior(): Promise<void> {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (err) {
    console.error('[SW] Failed to set sidePanel behavior:', err);
  }
}

// Register all top-level listeners synchronously
chrome.runtime.onInstalled.addListener(() => {
  void configureSidePanelBehavior();
});

chrome.runtime.onStartup.addListener(() => {
  void configureSidePanelBehavior();
});

// Ensure behavior is configured immediately when SW wakes up
void configureSidePanelBehavior();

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
      });
      return { ok: true, data: result };
    }

    case 'DOWNLOAD_SINGLE': {
      const { url, filename, conflictAction = 'uniquify', saveAs = false } = message.payload;
      const downloadOptions: chrome.downloads.DownloadOptions = {
        url,
        conflictAction,
        saveAs,
      };
      if (filename) {
        downloadOptions.filename = filename;
      }
      const downloadId = await chrome.downloads.download(downloadOptions);
      return { ok: true, data: { downloadId } };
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
