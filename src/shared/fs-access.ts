import { sanitizeFilenameWithExt, sanitizeRelativeSubdir } from './rename-engine';
import { extFromMime } from './url-utils';
import type { SeekableByteSink } from './hls/mp4-muxer';

const DB_NAME = 'media-batch-fs-handles';
const STORE_NAME = 'handles';
const DB_VERSION = 1;
const OPFS_TEMP_DIR = 'hls-temp';
const DEFAULT_WRITE_BUFFER_BYTES = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_LOCAL_DIR_KEY = 'defaultLocalDir';

interface FileSystemPermissionDescriptor {
  mode?: 'read' | 'readwrite';
}

interface ExtendedDirectoryHandle extends FileSystemDirectoryHandle {
  queryPermission?: (desc?: FileSystemPermissionDescriptor) => Promise<PermissionState>;
  requestPermission?: (desc?: FileSystemPermissionDescriptor) => Promise<PermissionState>;
  entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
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

function toArrayBufferView(data: Uint8Array): Uint8Array<ArrayBuffer> {
  if (data.buffer instanceof ArrayBuffer) {
    return data as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
  copy.set(data);
  return copy;
}

/**
 * Coalesces small sequential writes (such as per-frame MP4 samples) into 4 MiB
 * chunks before flushing to FileSystemWritableFileStream, while safely supporting
 * random-access writeAt() for patching the mdat header before appending moov.
 */
export class BufferedFileWritableSink implements SeekableByteSink {
  private readonly buffer: Uint8Array<ArrayBuffer>;
  private bufLen = 0;
  private flushedLength = 0;
  private fileCursor = 0;
  private closed = false;
  private aborted = false;

  constructor(
    private readonly writable: FileSystemWritableFileStream,
    bufferBytes = DEFAULT_WRITE_BUFFER_BYTES
  ) {
    this.buffer = new Uint8Array(new ArrayBuffer(Math.max(64 * 1024, bufferBytes)));
  }

  private async flushBuffer(): Promise<void> {
    if (this.bufLen === 0) return;
    if (this.fileCursor !== this.flushedLength) {
      await this.writable.seek(this.flushedLength);
      this.fileCursor = this.flushedLength;
    }
    await this.writable.write(this.buffer.subarray(0, this.bufLen));
    this.flushedLength += this.bufLen;
    this.fileCursor = this.flushedLength;
    this.bufLen = 0;
  }

  async write(data: Uint8Array): Promise<void> {
    if (this.closed || this.aborted || data.byteLength === 0) return;

    if (this.bufLen + data.byteLength <= this.buffer.byteLength) {
      this.buffer.set(data, this.bufLen);
      this.bufLen += data.byteLength;
      if (this.bufLen === this.buffer.byteLength) {
        await this.flushBuffer();
      }
      return;
    }

    await this.flushBuffer();

    if (data.byteLength >= this.buffer.byteLength) {
      if (this.fileCursor !== this.flushedLength) {
        await this.writable.seek(this.flushedLength);
        this.fileCursor = this.flushedLength;
      }
      await this.writable.write(toArrayBufferView(data));
      this.flushedLength += data.byteLength;
      this.fileCursor = this.flushedLength;
    } else {
      this.buffer.set(data, 0);
      this.bufLen = data.byteLength;
    }
  }

  async writeAt(offset: number, data: Uint8Array): Promise<void> {
    if (this.closed || this.aborted || data.byteLength === 0) return;
    await this.flushBuffer();
    await this.writable.write({
      type: 'write',
      position: offset,
      data: toArrayBufferView(data),
    });
    this.fileCursor = offset + data.byteLength;
    if (this.fileCursor > this.flushedLength) {
      this.flushedLength = this.fileCursor;
    }
  }

  async close(): Promise<void> {
    if (this.closed || this.aborted) return;
    this.closed = true;
    await this.flushBuffer();
    await this.writable.close();
  }

  async abort(): Promise<void> {
    if (this.closed || this.aborted) return;
    this.aborted = true;
    this.bufLen = 0;
    await this.writable.abort();
  }
}

export interface LocalWritableTarget {
  sink: SeekableByteSink;
  finalPath: string;
  cleanupOnAbort: () => Promise<void>;
}

async function resolveDirectoryAndFilename(
  rootHandle: FileSystemDirectoryHandle,
  relativePath: string,
  defaultExt: string
): Promise<{ dir: FileSystemDirectoryHandle; filename: string; finalPath: string }> {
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

  return {
    dir: currentDir,
    filename,
    finalPath: safeSubdir ? `${safeSubdir}/${filename}` : filename,
  };
}

export async function openLocalDirectoryWritable(
  rootHandle: FileSystemDirectoryHandle,
  relativePath: string,
  defaultExt = 'mp4'
): Promise<LocalWritableTarget> {
  const { dir, filename, finalPath } = await resolveDirectoryAndFilename(
    rootHandle,
    relativePath,
    defaultExt
  );

  let existedBefore = false;
  try {
    await dir.getFileHandle(filename);
    existedBefore = true;
  } catch {
    existedBefore = false;
  }

  const fileHandle = await dir.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  const sink = new BufferedFileWritableSink(writable);

  return {
    sink,
    finalPath,
    cleanupOnAbort: async () => {
      await sink.abort().catch(() => {});
      if (!existedBefore) {
        await dir.removeEntry(filename).catch(() => {});
      }
    },
  };
}

export async function writeChunksToLocalDirectory(
  rootHandle: FileSystemDirectoryHandle,
  relativePath: string,
  chunks: Uint8Array[],
  defaultExt = 'mp4'
): Promise<{ finalPath: string; bytesWritten: number }> {
  const target = await openLocalDirectoryWritable(rootHandle, relativePath, defaultExt);

  let bytesWritten = 0;
  try {
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (chunk.byteLength === 0) continue;
      await target.sink.write(chunk);
      bytesWritten += chunk.byteLength;
    }
    await target.sink.close();
  } catch (err) {
    await target.cleanupOnAbort();
    throw err;
  }

  return {
    finalPath: target.finalPath,
    bytesWritten,
  };
}

export function isOpfsSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function'
  );
}

async function acquireOpfsLock(name: string): Promise<() => void> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks || typeof locks.request !== 'function') {
    return () => {};
  }

  let releaseLock!: () => void;
  const holdPromise = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });

  await new Promise<void>((resolveAcquired) => {
    void locks
      .request(`hls-opfs:${name}`, async () => {
        resolveAcquired();
        await holdPromise;
      })
      .catch(() => {
        resolveAcquired();
      });
  });

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseLock();
  };
}

export interface OpfsTempWritableHandle {
  filename: string;
  sink: SeekableByteSink;
  /** Returns a disk-backed File reference after sink.close() has completed */
  getFile: () => Promise<File>;
  /** Deletes the OPFS temp file and releases its Web Lock (idempotent) */
  dispose: () => Promise<void>;
}

export async function openOpfsTempWritable(
  prefix = 'hls',
  ext: 'mp4' | 'webm' = 'mp4'
): Promise<OpfsTempWritableHandle> {
  if (!isOpfsSupported()) {
    throw new Error('目前環境不支援 Origin Private File System (OPFS)');
  }

  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(OPFS_TEMP_DIR, { create: true });
  const filename = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;

  const releaseLock = await acquireOpfsLock(filename);
  let sink: BufferedFileWritableSink;
  let fileHandle: FileSystemFileHandle;

  try {
    fileHandle = await dir.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    sink = new BufferedFileWritableSink(writable);
  } catch (err) {
    await dir.removeEntry(filename).catch(() => {});
    releaseLock();
    throw err;
  }

  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    try {
      await sink.abort().catch(() => {});
      await dir.removeEntry(filename).catch(() => {});
    } finally {
      releaseLock();
    }
  };

  return {
    filename,
    sink,
    getFile: () => fileHandle.getFile(),
    dispose,
  };
}

/**
 * Removes orphaned OPFS temp files left behind by closed or crashed extension sessions.
 * Uses Web Locks (ifAvailable) so files actively used by another open panel are untouched.
 */
export async function cleanupStaleOpfsTempFiles(): Promise<void> {
  if (!isOpfsSupported()) return;

  try {
    const root = await navigator.storage.getDirectory();
    let dir: ExtendedDirectoryHandle;
    try {
      dir = (await root.getDirectoryHandle(OPFS_TEMP_DIR)) as ExtendedDirectoryHandle;
    } catch {
      return; // Temp directory does not exist yet
    }

    if (typeof dir.entries !== 'function') return;

    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    const staleThresholdMs = 30 * 60 * 1000;
    const now = Date.now();

    for await (const [name, handle] of dir.entries()) {
      if (handle.kind !== 'file') continue;

      if (locks && typeof locks.request === 'function') {
        await locks
          .request(`hls-opfs:${name}`, { ifAvailable: true }, async (lock) => {
            if (!lock) return;
            await dir.removeEntry(name).catch(() => {});
          })
          .catch(() => {});
      } else {
        try {
          const file = await (handle as FileSystemFileHandle).getFile();
          if (now - file.lastModified > staleThresholdMs) {
            await dir.removeEntry(name).catch(() => {});
          }
        } catch {
          // ignore
        }
      }
    }
  } catch (err) {
    console.warn('[fs-access] Failed to cleanup stale OPFS temp files:', err);
  }
}
