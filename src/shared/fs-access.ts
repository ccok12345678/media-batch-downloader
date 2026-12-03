import { sanitizeFilenameWithExt, sanitizeRelativeSubdir } from './rename-engine';
import { extFromMime } from './url-utils';

const DB_NAME = 'media-batch-fs-handles';
const STORE_NAME = 'handles';
const DB_VERSION = 1;
export const DEFAULT_LOCAL_DIR_KEY = 'defaultLocalDir';

interface FileSystemPermissionDescriptor {
  mode?: 'read' | 'readwrite';
}

interface ExtendedDirectoryHandle extends FileSystemDirectoryHandle {
  queryPermission?: (desc?: FileSystemPermissionDescriptor) => Promise<PermissionState>;
  requestPermission?: (desc?: FileSystemPermissionDescriptor) => Promise<PermissionState>;
}

interface WindowWithDirectoryPicker extends Window {
  showDirectoryPicker?: (options?: {
    id?: string;
    mode?: 'read' | 'readwrite';
  }) => Promise<FileSystemDirectoryHandle>;
}

export function isFileSystemAccessSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as WindowWithDirectoryPicker).showDirectoryPicker === 'function'
  );
}

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('無法開啟 IndexedDB'));
  });
}

export async function saveDirectoryHandle(
  handle: FileSystemDirectoryHandle,
  key = DEFAULT_LOCAL_DIR_KEY
): Promise<void> {
  const db = await openHandleDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(handle, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('儲存資料夾授權失敗'));
    });
  } finally {
    db.close();
  }
}

export async function loadDirectoryHandle(
  key = DEFAULT_LOCAL_DIR_KEY
): Promise<FileSystemDirectoryHandle | null> {
  if (typeof indexedDB === 'undefined') return null;
  const db = await openHandleDb();
  try {
    return await new Promise<FileSystemDirectoryHandle | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve((req.result as FileSystemDirectoryHandle | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error('讀取資料夾授權失敗'));
    });
  } finally {
    db.close();
  }
}

export async function clearDirectoryHandle(key = DEFAULT_LOCAL_DIR_KEY): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openHandleDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('移除資料夾授權失敗'));
    });
  } finally {
    db.close();
  }
}

export async function pickLocalDirectory(): Promise<FileSystemDirectoryHandle> {
  const picker = (window as WindowWithDirectoryPicker).showDirectoryPicker;
  if (!picker) {
    throw new Error('目前瀏覽器環境不支援 File System Access API');
  }
  const handle = await picker({ id: 'media-batch-output', mode: 'readwrite' });
  await saveDirectoryHandle(handle);
  return handle;
}

export async function ensureDirectoryPermission(
  handle: FileSystemDirectoryHandle,
  requestIfNeeded = true
): Promise<boolean> {
  const extHandle = handle as ExtendedDirectoryHandle;
  const descriptor: FileSystemPermissionDescriptor = { mode: 'readwrite' };
  if (typeof extHandle.queryPermission === 'function') {
    const status = await extHandle.queryPermission(descriptor);
    if (status === 'granted') return true;
  }
  if (requestIfNeeded && typeof extHandle.requestPermission === 'function') {
    const status = await extHandle.requestPermission(descriptor);
    return status === 'granted';
  }
  return false;
}

export interface LocalStreamProgress {
  bytesReceived: number;
  totalBytes: number;
}

export async function streamUrlToLocalDirectory(
  rootHandle: FileSystemDirectoryHandle,
  relativePath: string,
  url: string,
  onProgress?: (progress: LocalStreamProgress) => void
): Promise<{ finalPath: string; bytesWritten: number }> {
  const response = await fetch(url, { credentials: 'include' });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }

  const contentType = response.headers.get('content-type') || undefined;
  const totalBytes = Number(response.headers.get('content-length') || 0);

  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/').filter(Boolean);
  const rawFile = segments.pop() || 'media';
  const safeSubdir = sanitizeRelativeSubdir(segments.join('/'));

  let filename = rawFile;
  const hasExt = /\.[a-z0-9]{1,8}$/i.test(rawFile);
  if (!hasExt) {
    const inferred = extFromMime(contentType);
    filename = sanitizeFilenameWithExt(rawFile, inferred);
  }

  let currentDir = rootHandle;
  if (safeSubdir) {
    for (const seg of safeSubdir.split('/')) {
      currentDir = await currentDir.getDirectoryHandle(seg, { create: true });
    }
  }

  const fileHandle = await currentDir.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();

  let bytesWritten = 0;
  try {
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          await writable.write(value);
          bytesWritten += value.byteLength;
          onProgress?.({ bytesReceived: bytesWritten, totalBytes });
        }
      }
    } else {
      const buf = await response.arrayBuffer();
      await writable.write(buf);
      bytesWritten = buf.byteLength;
      onProgress?.({ bytesReceived: bytesWritten, totalBytes: bytesWritten });
    }
    await writable.close();
  } catch (err) {
    await writable.abort();
    throw err;
  }

  return {
    finalPath: safeSubdir ? `${safeSubdir}/${filename}` : filename,
    bytesWritten,
  };
}

export async function writeChunksToLocalDirectory(
  rootHandle: FileSystemDirectoryHandle,
  relativePath: string,
  chunks: Uint8Array[],
  defaultExt = 'mp4'
): Promise<{ finalPath: string; bytesWritten: number }> {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/').filter(Boolean);
  const rawFile = segments.pop() || 'media';
  const safeSubdir = sanitizeRelativeSubdir(segments.join('/'));

  const hasExt = /\.[a-z0-9]{1,8}$/i.test(rawFile);
  const filename = hasExt ? rawFile : sanitizeFilenameWithExt(rawFile, defaultExt);

  let currentDir = rootHandle;
  if (safeSubdir) {
    for (const seg of safeSubdir.split('/')) {
      currentDir = await currentDir.getDirectoryHandle(seg, { create: true });
    }
  }

  const fileHandle = await currentDir.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();

  let bytesWritten = 0;
  try {
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (chunk.byteLength === 0) continue;
      const copy = new Uint8Array(chunk.byteLength);
      copy.set(chunk);
      await writable.write(copy);
      bytesWritten += chunk.byteLength;
    }
    await writable.close();
  } catch (err) {
    await writable.abort();
    throw err;
  }

  return {
    finalPath: safeSubdir ? `${safeSubdir}/${filename}` : filename,
    bytesWritten,
  };
}
