import type { ConflictAction } from '../shared/types';
import { extFromMime, extractFilenameAndExt, inferMediaTypeFromExt } from '../shared/url-utils';
import { sanitizeFilenameWithExt, sanitizeRelativeSubdir } from '../shared/rename-engine';

const PENDING_INTENTS_KEY = 'pendingFilenameIntents';
const INTENT_TTL_MS = 5 * 60 * 1000;

let intentOpChain: Promise<unknown> = Promise.resolve();

function serializeIntentOp<T>(fn: () => Promise<T>): Promise<T> {
  const next = intentOpChain.then(fn, fn);
  intentOpChain = next.catch(() => {});
  return next;
}

export interface PendingFilenameIntent {
  id: string;
  url: string;
  targetRelativePath: string;
  conflictAction: ConflictAction;
  chromeDownloadId?: number;
  createdAt: number;
}

async function readPendingIntents(): Promise<PendingFilenameIntent[]> {
  try {
    const data = await chrome.storage.session.get(PENDING_INTENTS_KEY);
    const list = data[PENDING_INTENTS_KEY];
    if (!Array.isArray(list)) return [];
    const now = Date.now();
    return (list as PendingFilenameIntent[]).filter((i) => now - i.createdAt < INTENT_TTL_MS);
  } catch {
    return [];
  }
}

async function writePendingIntents(intents: PendingFilenameIntent[]): Promise<void> {
  await chrome.storage.session.set({
    [PENDING_INTENTS_KEY]: intents,
  });
}

async function registerPendingFilenameIntent(
  intent: Omit<PendingFilenameIntent, 'id' | 'createdAt'>
): Promise<string> {
  return serializeIntentOp(async () => {
    const id = `intent_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const current = await readPendingIntents();
    current.push({
      ...intent,
      id,
      createdAt: Date.now(),
    });
    await writePendingIntents(current);
    return id;
  });
}

async function bindDownloadIdToIntent(
  intentId: string,
  chromeDownloadId: number
): Promise<void> {
  return serializeIntentOp(async () => {
    const current = await readPendingIntents();
    const target = current.find((i) => i.id === intentId);
    if (target) {
      target.chromeDownloadId = chromeDownloadId;
      await writePendingIntents(current);
    }
  });
}

async function removePendingIntent(intentId: string): Promise<void> {
  return serializeIntentOp(async () => {
    const current = await readPendingIntents();
    const filtered = current.filter((i) => i.id !== intentId);
    await writePendingIntents(filtered);
  });
}

/**
 * Initiates a Chrome download with an associated pending filename intent so
 * onDeterminingFilename consistently applies the sanitized relative path.
 */
export async function startTrackedDownload(params: {
  url: string;
  targetRelativePath?: string;
  conflictAction?: ConflictAction;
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

export function resolveFinalRelativePath(
  targetRelativePath: string,
  mime?: string,
  browserSuggestedFilename?: string
): string {
  const normalized = targetRelativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/');
  const rawFile = parts.pop() || 'media';
  const rawSubdir = parts.join('/');
  const safeSubdir = sanitizeRelativeSubdir(rawSubdir);

  const dotIdx = rawFile.lastIndexOf('.');
  const candidateExt =
    dotIdx > 0 && dotIdx < rawFile.length - 1 ? rawFile.slice(dotIdx + 1) : '';
  const hasKnownMediaExt =
    Boolean(candidateExt) &&
    /^[a-z0-9]{1,8}$/i.test(candidateExt) &&
    inferMediaTypeFromExt(candidateExt) !== null;

  if (hasKnownMediaExt) {
    const stem = rawFile.slice(0, dotIdx);
    const safeFile = sanitizeFilenameWithExt(stem, candidateExt);
    return safeSubdir ? `${safeSubdir}/${safeFile}` : safeFile;
  }

  // Dynamically complete missing extension from response MIME or Chrome's suggested filename
  let inferredExt = extFromMime(mime);
  if (!inferredExt && browserSuggestedFilename) {
    const fromBrowser = extractFilenameAndExt(browserSuggestedFilename);
    inferredExt = fromBrowser.ext;
  }

  if (!inferredExt && candidateExt && /^[a-z0-9]{1,8}$/i.test(candidateExt)) {
    const stem = rawFile.slice(0, dotIdx);
    const safeFile = sanitizeFilenameWithExt(stem, candidateExt);
    return safeSubdir ? `${safeSubdir}/${safeFile}` : safeFile;
  }

  const safeFile = sanitizeFilenameWithExt(rawFile, inferredExt);
  return safeSubdir ? `${safeSubdir}/${safeFile}` : safeFile;
}

export async function handleDeterminingFilename(
  downloadItem: chrome.downloads.DownloadItem,
  suggest: (suggestion?: chrome.downloads.FilenameSuggestion) => void
): Promise<void> {
  try {
    const intent = await serializeIntentOp(async () => {
      const intents = await readPendingIntents();
      const matchIndex = intents.findIndex(
        (i) =>
          i.chromeDownloadId === downloadItem.id ||
          (i.chromeDownloadId === undefined &&
            (i.url === downloadItem.url || i.url === downloadItem.finalUrl))
      );

      if (matchIndex === -1) {
        return null;
      }

      const [matched] = intents.splice(matchIndex, 1);
      await writePendingIntents(intents);
      return matched;
    });

    if (!intent) {
      suggest();
      return;
    }

    const finalPath = resolveFinalRelativePath(
      intent.targetRelativePath,
      downloadItem.mime,
      downloadItem.filename
    );

    suggest({
      filename: finalPath,
      conflictAction: intent.conflictAction,
    });
  } catch (err) {
    console.error('[filename-resolver] Error determining filename:', err);
    suggest();
  }
}
