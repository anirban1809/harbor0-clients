import { chmod, open, stat, lstat, rename, rm, utimes } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { ApiClient, ApiError, describeProblem } from '@harbor/api-client';
import type { DriveItem, CompletedPart, ClientEventStage } from '@harbor/contracts';
import {
  prepareFolderDownload,
  type FolderDownloadProgress,
} from '../../../packages/api-client/src/archive-download';
import {
  FileCipher,
  HEADER_SIZE,
  b64url,
  encryptedSize,
  fromB64url,
  plainSize,
  type AccountKeys,
} from '../../../packages/api-client/src/e2ee';

/**
 * The account's keys on an end-to-end encrypted account, once this app is unlocked: uploads are
 * encrypted with `upload` keys, and encrypted downloads are decrypted with `read` keys (still
 * there while encryption is being turned off, when uploads go up unencrypted).
 */
export const transferKeys: {
  upload: () => AccountKeys | undefined;
  read: () => AccountKeys | undefined;
} = { upload: () => undefined, read: () => undefined };
const lockedError = () => new ApiError('E2EE_LOCKED', 'Unlock your files to continue.', 423);

/**
 * Transfers started inside `work` end, with the signal's reason, once `signal` is aborted: their
 * storage requests are aborted, and nothing further of them is read, sent or written. Used for
 * the uploads and downloads someone starts by hand, which signing out must not wait hours for.
 * Sync and backups run outside it and are stopped their own way.
 */
export const withCancel = <T>(signal: AbortSignal, work: () => Promise<T>) =>
  cancelSignal.run(signal, work);
const cancelSignal = new AsyncLocalStorage<AbortSignal>();
/** Throws if the transfer this runs in was cancelled (see withCancel). */
export const throwIfCancelled = () => cancelSignal.getStore()?.throwIfAborted();
const cancelled = throwIfCancelled;
/** `limit`, ended early as well by a cancelled transfer. */
const orCancelled = (limit: AbortSignal) => {
  const signal = cancelSignal.getStore();
  return signal ? AbortSignal.any([limit, signal]) : limit;
};

export async function downloadFolderZip(
  api: ApiClient,
  folder: Pick<DriveItem, 'id' | 'name'>,
  destination: string,
  onProgress?: (progress: FolderDownloadProgress) => void,
) {
  try {
    if ((await lstat(destination)).isSymbolicLink())
      throw new Error('Refusing to write through a symbolic link.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const archive = await prepareFolderDownload(api, folder.id, onProgress, cancelSignal.getStore());
  await downloadFile(api, { folderDownloadId: archive.id }, destination, (bytes, total) =>
    onProgress?.({
      phase: 'downloading',
      bytes,
      files: archive.files,
      currentFile: null,
      fileBytes: bytes,
      fileSize: total,
    }),
  );
}
const TRANSFER_CONCURRENCY = 4;
const DOWNLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
const UPLOAD_BUFFER_BUDGET = 64 * 1024 * 1024;
// Storage requests must end: a transfer slower than 32 KiB/s (or silent for a minute while
// streaming) fails and resumes on the next attempt instead of holding up sync forever.
// AbortSignal.timeout rejects fractional delays, so round up to whole milliseconds.
const sizedTimeout = (bytes: number) =>
  orCancelled(AbortSignal.timeout(Math.max(120_000, Math.ceil((bytes / (32 * 1024)) * 1000))));
function idleTimeout(ms = 60_000) {
  const controller = new AbortController();
  const abort = () =>
    controller.abort(
      Object.assign(new Error('Download stalled. It will resume automatically.'), {
        name: 'TimeoutError',
      }),
    );
  let timer = setTimeout(abort, ms);
  return {
    signal: orCancelled(controller.signal),
    touch() {
      clearTimeout(timer);
      timer = setTimeout(abort, ms);
    },
    done: () => clearTimeout(timer),
  };
}

// A read that gets nothing back for this long is from a drive that stopped answering (a FUSE
// mount whose driver hung, a disk failing): it fails instead of holding up sync for ever.
export const READ_STALL_MS = 2 * 60_000;
/** Waits for one read, failing like an unreadable drive if it takes longer than `limit`. */
export function readWithin<T>(read: Promise<T>, limit = READ_STALL_MS): Promise<T> {
  return callWithin(read, limit, 'read');
}
/**
 * Waits for one call that saves a file (a write, a rename, a close), failing the same way if it
 * takes longer than `limit`: a download into a drive or share that stopped answering fails
 * instead of holding up sync for ever.
 */
export function writeWithin<T>(write: Promise<T>, limit = READ_STALL_MS): Promise<T> {
  return callWithin(write, limit, 'write');
}
async function callWithin<T>(call: Promise<T>, limit: number, kind: 'read' | 'write') {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          Object.assign(
            new Error(
              kind === 'read'
                ? 'The drive stopped responding while a file was being read.'
                : 'The drive stopped responding while a file was being saved.',
            ),
            {
              code: kind === 'read' ? 'READ_STALLED' : 'WRITE_STALLED',
              // Marks it as a file system error, so callers check whether the folder is still
              // there.
              syscall: kind,
              // The call still waiting on the drive: once it ends, the drive is answering again.
              pending: call.then(
                () => {},
                () => {},
              ),
            },
          ),
        ),
      limit,
    );
  });
  try {
    return await Promise.race([call, stalled]);
  } finally {
    clearTimeout(timer);
  }
}
// A part is read a piece at a time, so the limit above measures a read that makes no progress,
// not how long a whole part takes on a slow drive or share.
const READ_SLICE = 4 * 1024 * 1024;
/** Whether a read or a save gave up on a drive that stopped answering; see readWithin. */
export const callStalled = (error: unknown) => {
  const code = (error as { code?: string } | undefined)?.code;
  return code === 'READ_STALLED' || code === 'WRITE_STALLED';
};
const readStalled = callStalled;
/**
 * Opens a file, to read by default, within the limit; one that opens only afterwards is closed
 * again.
 */
async function openWithin(filename: string, limit = READ_STALL_MS, flags = 'r', mode?: number) {
  const opening = open(filename, flags, mode);
  try {
    return await callWithin(opening, limit, flags === 'r' ? 'read' : 'write');
  } catch (error) {
    void opening.then((handle) => handle.close()).catch(() => {});
    throw error;
  }
}
/**
 * Closes a file after reading or saving it. Not waited for after a call to it stalled: the close
 * would wait for that call, and the transfer, the pass and anything waiting on them would hang
 * with it. Otherwise time-limited like the calls before it.
 */
async function closeFile(handle: Awaited<ReturnType<typeof open>>, stalled: boolean) {
  if (stalled) void handle.close().catch(() => {});
  else await writeWithin(handle.close());
}
/** Adds a file's contents to `hash`, each read time-limited; see readWithin. */
async function hashInto(hash: ReturnType<typeof createHash>, filename: string) {
  const handle = await openWithin(filename);
  let stalled = false;
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    for (;;) {
      const { bytesRead } = await readWithin(handle.read(buffer, 0, buffer.length, null));
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } catch (error) {
    stalled = callStalled(error);
    throw error;
  } finally {
    await closeFile(handle, stalled);
  }
}
export async function hashFile(filename: string, stallLimit = READ_STALL_MS) {
  const hash = createHash('sha256');
  const handle = await openWithin(filename, stallLimit);
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    for (;;) {
      cancelled();
      const { bytesRead } = await readWithin(
        handle.read(buffer, 0, buffer.length, null),
        stallLimit,
      );
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } catch (error) {
    // Not waited for: a read still stuck on a hung drive would hold the close up too.
    void handle.close().catch(() => {});
    throw error;
  }
  await handle.close();
  return hash.digest('hex');
}
/** Cancels an unfinished upload, freeing its reserved storage; one already gone needs nothing. */
export async function cancelUpload(api: ApiClient, uploadId: string) {
  try {
    await api.request(`/v1/uploads/${uploadId}`, { method: 'DELETE' });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status >= 500 || error.status === 429) throw error;
  }
}
export type UploadState = {
  operationId: string;
  uploadId?: string;
  partSize?: number;
  /** SHA-256 of the file on disk. */
  hash?: string;
  size?: number;
  mtime?: number;
  parts?: CompletedPart[];
  /** An encrypted upload's H0E1 header: resuming re-seals the same bytes with it. */
  header?: string;
  /** SHA-256 of the encrypted bytes as stored, once every part is sealed. */
  storedHash?: string;
};
/**
 * A file's modification time as a backup entry records it. Built from mtimeMs the way every
 * caller does: Stats.mtime rounds the fraction of a millisecond where new Date(mtimeMs)
 * truncates it, so mixing the two made about half of all saved files look changed.
 */
/** The file was written to while harbor0 read it; what was sent is not one version of it. */
export class FileChangedError extends Error {}
export const modifiedAt = (info: { mtimeMs: number }) => new Date(info.mtimeMs).toISOString();
/** When the file was made, where the file system records it (it reads 0 where it doesn't). */
export const fileCreatedAt = (info: { birthtimeMs: number }) =>
  info.birthtimeMs > 0 ? { fileCreatedAt: new Date(info.birthtimeMs).toISOString() } : {};
export async function uploadFile(
  api: ApiClient,
  filename: string,
  name: string,
  parentId: string | null,
  state: UploadState,
  persist: () => void,
  existing?: { itemId: string; revision: number },
  progress?: (loaded: number, total: number) => void,
  beforeComplete?: () => Promise<void>,
  /** A backup run; `sourceName` is the file's own name when `name` had to differ. */
  backup?: { rootId: string; runId: string; sourceName?: string },
) {
  // Where the upload got to, for the problem report if it fails.
  const at = { stage: 'hash' as ClientEventStage };
  try {
    return await upload(
      api,
      filename,
      name,
      parentId,
      state,
      persist,
      existing,
      progress,
      beforeComplete,
      backup,
      at,
    );
  } catch (error) {
    // Ended on purpose (see withCancel): nothing went wrong.
    if (cancelSignal.getStore()?.aborted) throw error;
    api.reportProblem({
      kind: 'UPLOAD_FAILED',
      stage: at.stage,
      uploadId: state.uploadId,
      sizeBytes: state.size,
      ...describeProblem(error),
    });
    throw error;
  }
}
async function upload(
  api: ApiClient,
  filename: string,
  name: string,
  parentId: string | null,
  state: UploadState,
  persist: () => void,
  existing: { itemId: string; revision: number } | undefined,
  progress: ((loaded: number, total: number) => void) | undefined,
  beforeComplete: (() => Promise<void>) | undefined,
  backup: { rootId: string; runId: string; sourceName?: string } | undefined,
  at: { stage: ClientEventStage },
): Promise<DriveItem> {
  at.stage = 'hash';
  const info = await readWithin(stat(filename));
  const keys = transferKeys.upload();
  // A changed file, or encryption turned on or off since the upload started, starts over.
  if (
    (state.mtime !== undefined && (state.mtime !== info.mtimeMs || state.size !== info.size)) ||
    (state.uploadId && !!state.header !== !!keys)
  ) {
    if (state.uploadId) await cancelUpload(api, state.uploadId);
    Object.assign(state, {
      operationId: crypto.randomUUID(),
      uploadId: undefined,
      partSize: undefined,
      hash: undefined,
      parts: undefined,
      header: undefined,
      storedHash: undefined,
    });
  }
  state.mtime = info.mtimeMs;
  state.size = info.size;
  if (!state.hash) state.hash = await hashFile(filename);
  persist();
  at.stage = 'create';
  // A freshly created upload has no parts yet; only a resumed one needs its server status.
  let created = false;
  let cipher: FileCipher | undefined;
  if (!state.uploadId) {
    if (keys) {
      cipher = await FileCipher.create(keys);
      state.header = b64url(cipher.header);
    }
    const input = {
      operationId: state.operationId,
      parentId,
      name,
      // The server only ever sees the encrypted size and hash of an encrypted file.
      ...(cipher
        ? { sizeBytes: encryptedSize(info.size), encrypted: true }
        : { sizeBytes: info.size, contentHash: state.hash }),
      mimeType: 'application/octet-stream',
      // Kept with the version, so a restore can give the file back its time.
      modifiedAt: modifiedAt(info),
      ...fileCreatedAt(info),
      ...(existing ? { driveItemId: existing.itemId, baseRevision: existing.revision } : {}),
      // An encrypted account's names never go in plain text.
      ...(backup?.sourceName && !existing && !cipher ? { sourceName: backup.sourceName } : {}),
    };
    const result = backup
      ? await api.request(`/v1/backups/${backup.rootId}/runs/${backup.runId}/uploads`, {
          method: 'POST',
          body: input,
        })
      : await api.createUpload(input);
    state.uploadId = result.upload.id;
    state.partSize = result.upload.partSizeBytes;
    persist();
    created = true;
  }
  const status = created ? undefined : await api.request(`/v1/uploads/${state.uploadId}`);
  if (status?.upload.state === 'COMPLETED') return status.upload.item as DriveItem;
  if (status && ['ABORTED', 'FAILED', 'EXPIRED'].includes(status.upload.state)) {
    state.uploadId = undefined;
    state.operationId = crypto.randomUUID();
    state.header = undefined;
    state.storedHash = undefined;
    persist();
    return upload(
      api,
      filename,
      name,
      parentId,
      state,
      persist,
      existing,
      progress,
      beforeComplete,
      backup,
      at,
    );
  }
  const parts: CompletedPart[] =
    status?.upload.state === 'COMPLETING' ? (state.parts ?? []) : (status?.parts ?? []);
  if (state.header) {
    if (!keys) throw lockedError();
    cipher ??= await FileCipher.open(keys, fromB64url(state.header));
    return uploadEncrypted(
      api,
      filename,
      info,
      state,
      persist,
      parts,
      cipher,
      progress,
      beforeComplete,
      at,
    );
  }
  const count = Math.max(1, Math.ceil(info.size / state.partSize!));
  const completed = new Set(parts.map((part) => part.partNumber));
  const missing = Array.from({ length: count }, (_, i) => i + 1).filter((n) => !completed.has(n));
  const partBytes = (n: number) => Math.min(state.partSize!, info.size - (n - 1) * state.partSize!);
  let loaded = parts.reduce((sum, part) => sum + partBytes(part.partNumber), 0);
  progress?.(loaded, info.size);
  const concurrency = Math.max(
    1,
    Math.min(TRANSFER_CONCURRENCY, Math.floor(UPLOAD_BUFFER_BUDGET / state.partSize!)),
  );
  at.stage = 'storage';
  const handle = await openWithin(filename);
  let stalled = false;
  try {
    for (let start = 0; start < missing.length; start += concurrency) {
      cancelled();
      const batch = missing.slice(start, start + concurrency);
      const urls = await api.parts(state.uploadId!, batch);
      // Settle every worker before closing the shared file or retrying the job.
      const results = await Promise.allSettled(
        batch.map(async (n) => {
          const size = partBytes(n);
          const buffer = Buffer.alloc(size);
          let offset = 0;
          while (offset < size) {
            const result = await readWithin(
              handle.read(
                buffer,
                offset,
                Math.min(READ_SLICE, size - offset),
                (n - 1) * state.partSize! + offset,
              ),
            );
            if (!result.bytesRead)
              throw new FileChangedError(
                'File changed during upload. Retry to preserve the latest content.',
              );
            offset += result.bytesRead;
          }
          const etag = await putPart(
            api,
            state,
            n,
            buffer,
            urls.parts.find((part) => part.partNumber === n)!.uploadUrl,
            info.size,
          );
          parts.push({ partNumber: n, etag });
          state.parts = parts;
          persist();
          loaded += size;
          progress?.(loaded, info.size);
        }),
      );
      const failure = results.find((result) => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
    }
  } catch (error) {
    stalled = readStalled(error);
    throw error;
  } finally {
    await closeFile(handle, stalled);
  }
  const after = await readWithin(stat(filename));
  if (after.mtimeMs !== state.mtime || after.size !== state.size)
    throw new FileChangedError(
      'File changed while uploading. The next attempt will restart safely.',
    );
  await beforeComplete?.();
  at.stage = 'complete';
  return (
    await api.complete(
      state.uploadId!,
      parts.sort((a, b) => a.partNumber - b.partNumber),
      state.hash!,
    )
  ).item;
}
/** PUTs one part to storage, signing a new link for each retry; returns its ETag. */
export async function putPart(
  api: ApiClient,
  state: UploadState,
  n: number,
  buffer: Uint8Array,
  firstUrl: string | undefined,
  fileSize: number,
) {
  let url = firstUrl;
  for (let attempt = 0; ; attempt++) {
    cancelled();
    try {
      if (!url || attempt) url = (await api.parts(state.uploadId!, [n])).parts[0].uploadUrl;
      const response = await fetch(url, {
        method: 'PUT',
        body: buffer as Uint8Array<ArrayBuffer>,
        signal: sizedTimeout(buffer.length),
      });
      const etag = response.ok ? response.headers.get('etag') : null;
      await response.body?.cancel();
      if (!etag)
        throw Object.assign(new Error('Storage upload failed. It will resume automatically.'), {
          code: response.ok ? 'NO_ETAG' : 'STORAGE_REJECTED',
          httpStatus: response.status,
        });
      return etag;
    } catch (error) {
      cancelled();
      api.reportProblem({
        kind: 'UPLOAD_PART_RETRY',
        // Signing the URL is an API call; the PUT itself goes to storage.
        stage: error instanceof ApiError ? 'parts' : 'storage',
        uploadId: state.uploadId,
        sizeBytes: fileSize,
        partNumber: n,
        attempt,
        ...describeProblem(error),
      });
      if (attempt === 2) throw error;
    }
  }
}

/**
 * The parts of an encrypted upload. They are sealed in order, so the stored bytes' SHA-256 is
 * known at the end without reading the file twice, and upload a few at a time while the next is
 * sealed. Sealing is deterministic for the saved header, so a resumed upload re-seals the parts
 * storage already has only to hash them.
 */
async function uploadEncrypted(
  api: ApiClient,
  filename: string,
  info: { size: number },
  state: UploadState,
  persist: () => void,
  parts: CompletedPart[],
  cipher: FileCipher,
  progress: ((loaded: number, total: number) => void) | undefined,
  beforeComplete: (() => Promise<void>) | undefined,
  at: { stage: ClientEventStage },
): Promise<DriveItem> {
  const stored = encryptedSize(info.size);
  const partSize = state.partSize!;
  const count = Math.max(1, Math.ceil(stored / partSize));
  const partBytes = (n: number) => Math.min(partSize, stored - (n - 1) * partSize);
  const completed = new Set(parts.map((part) => part.partNumber));
  // Progress is shown against the file's own size.
  const shown = (bytes: number) => Math.round((bytes / stored) * info.size);
  let loaded = parts.reduce((sum, part) => sum + partBytes(part.partNumber), 0);
  progress?.(shown(loaded), info.size);
  if (!state.storedHash || parts.length < count) {
    at.stage = 'storage';
    const hash = createHash('sha256');
    const concurrency = Math.max(
      1,
      Math.min(TRANSFER_CONCURRENCY, Math.floor(UPLOAD_BUFFER_BUDGET / partSize)),
    );
    const handle = await openWithin(filename);
    let stalled = false;
    const read = async (begin: number, end: number) => {
      const buffer = Buffer.alloc(end - begin);
      let offset = 0;
      while (offset < buffer.length) {
        const result = await readWithin(
          handle.read(buffer, offset, Math.min(READ_SLICE, buffer.length - offset), begin + offset),
        );
        if (!result.bytesRead)
          throw new FileChangedError(
            'File changed during upload. Retry to preserve the latest content.',
          );
        offset += result.bytesRead;
      }
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.length);
    };
    const running = new Set<Promise<void>>();
    let failure: unknown;
    try {
      for (let n = 1; n <= count; n++) {
        if (failure) break;
        cancelled();
        const start = (n - 1) * partSize;
        const bytes = await cipher.encryptedRange(info.size, start, start + partBytes(n), read);
        hash.update(bytes);
        if (completed.has(n)) continue;
        while (running.size >= concurrency) await Promise.race(running);
        if (failure) break;
        const job = putPart(api, state, n, bytes, undefined, stored).then(
          (etag) => {
            parts.push({ partNumber: n, etag });
            state.parts = parts;
            persist();
            loaded += bytes.length;
            progress?.(shown(loaded), info.size);
          },
          (error) => {
            failure ??= error;
          },
        );
        running.add(job);
        void job.finally(() => running.delete(job));
      }
      await Promise.all(running);
    } catch (error) {
      stalled = readStalled(error);
      throw error;
    } finally {
      await closeFile(handle, stalled);
    }
    if (failure) throw failure;
    state.storedHash = hash.digest('hex');
    persist();
  }
  const after = await readWithin(stat(filename));
  if (after.mtimeMs !== state.mtime || after.size !== state.size)
    throw new FileChangedError(
      'File changed while uploading. The next attempt will restart safely.',
    );
  await beforeComplete?.();
  at.stage = 'complete';
  return (
    await api.complete(
      state.uploadId!,
      parts.sort((a, b) => a.partNumber - b.partNumber),
      state.storedHash!,
    )
  ).item;
}

/**
 * Decrypts a downloaded encrypted file into `target`, chunk by chunk; returns the SHA-256 of
 * the decrypted file. Any damaged or swapped chunk fails the whole file.
 */
async function decryptFile(source: string, target: string, keys: AccountKeys) {
  const input = await openWithin(source);
  let output: Awaited<ReturnType<typeof open>> | undefined;
  let stalled = false;
  const hash = createHash('sha256');
  try {
    output = await openWithin(target, READ_STALL_MS, 'w', 0o600);
    const stored = (await readWithin(input.stat())).size;
    const header = Buffer.alloc(HEADER_SIZE);
    await readWithin(input.read(header, 0, HEADER_SIZE, 0));
    const cipher = await FileCipher.open(keys, new Uint8Array(header));
    const total = plainSize(stored);
    const chunks = Math.max(1, Math.ceil(total / cipher.chunkSize));
    let at = HEADER_SIZE;
    for (let i = 0; i < chunks; i++) {
      const length = Math.min(cipher.chunkSize, total - i * cipher.chunkSize) + 16;
      const sealed = Buffer.alloc(length);
      const { bytesRead } = await readWithin(input.read(sealed, 0, length, at));
      if (bytesRead !== length) throw new Error('The downloaded file is incomplete.');
      at += length;
      const plain = await cipher.decryptChunk(i, new Uint8Array(sealed), i === chunks - 1);
      await writeWithin(output.writeFile(plain));
      hash.update(plain);
    }
  } catch (error) {
    stalled = callStalled(error);
    throw error;
  } finally {
    await closeFile(input, stalled);
    if (output) await closeFile(output, stalled);
  }
  return hash.digest('hex');
}

// What a newly created file gets on this computer: read and write as allowed by its umask.
const NEW_FILE_MODE = 0o666 & ~process.umask();
export async function downloadFile(
  api: ApiClient,
  input: {
    folderDownloadId?: string;
    driveItemId?: string;
    versionId?: string;
    transferId?: string;
    entryId?: string;
  },
  destination: string,
  onProgress?: (bytes: number, total: number) => void,
  beforeReplace?: () => Promise<void>,
  // When the file was last changed where it came from, such as a restored backup version.
  modifiedAt?: string | null,
) {
  const part = destination + '.harbor-part';
  // Every call to the file system below is time-limited: a download into a drive or share that
  // stopped answering fails (see writeWithin) rather than holding up sync for ever.
  const within = writeWithin;
  for (const target of [destination, part]) {
    try {
      if ((await within(lstat(target))).isSymbolicLink())
        throw new Error('Refusing to write through a symbolic link.');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  let offset = 0;
  try {
    offset = (await within(stat(part))).size;
  } catch (error) {
    if (callStalled(error)) throw error;
  }
  const signed: Awaited<ReturnType<ApiClient['download']>> & {
    encrypted?: boolean;
    uploadMismatch?: boolean;
  } = await api.download(input);
  if (signed.uploadMismatch)
    throw new Error(
      'This file was damaged while it was uploaded. Upload it again from the original. The local file was kept.',
    );
  const keys = signed.encrypted ? transferKeys.read() : undefined;
  if (signed.encrypted && !keys) throw lockedError();
  /**
   * Puts the checked download in place; an encrypted one is decrypted first. Returns the
   * SHA-256 of the file as written, which is the stored hash unless it was encrypted.
   */
  const finish = async () => {
    let written = part;
    let localHash = signed.contentHash;
    if (keys) {
      written = destination + '.harbor-plain';
      try {
        localHash = await decryptFile(part, written, keys);
      } catch (error) {
        // A drive that stopped answering is left alone: removing would hang the same way.
        if (callStalled(error)) throw error;
        await within(rm(written, { force: true }));
        // Damaged bytes come down again next time rather than failing for good.
        await within(rm(part, { force: true }));
        throw error;
      }
    }
    // Kept private while it downloads; in place, it has the permissions of the file it replaces,
    // or those of any new file.
    const replaced = await within(lstat(destination)).catch((error: unknown) => {
      if (callStalled(error)) throw error;
      return undefined;
    });
    await within(chmod(written, replaced?.isFile() ? replaced.mode & 0o7777 : NEW_FILE_MODE));
    const changed = modifiedAt ? new Date(modifiedAt) : undefined;
    if (changed && !Number.isNaN(changed.getTime()))
      await within(utimes(written, new Date(), changed));
    await beforeReplace?.();
    await replaceWith(written, destination);
    if (written !== part) await within(rm(part, { force: true }));
    return localHash;
  };
  if (offset > signed.sizeBytes) {
    await within(rm(part, { force: true }));
    offset = 0;
  }
  const hash = createHash('sha256');
  // What came down before is read again, to go on with its hash.
  if (offset) await hashInto(hash, part);
  if (offset < signed.sizeBytes || signed.sizeBytes === 0) {
    const parallel = signed.sizeBytes - offset > DOWNLOAD_CHUNK_BYTES * 2;
    const end = Math.min(offset + DOWNLOAD_CHUNK_BYTES, signed.sizeBytes) - 1;
    const idle = idleTimeout();
    try {
      const response = await fetch(signed.downloadUrl, {
        signal: idle.signal,
        headers: parallel
          ? { Range: `bytes=${offset}-${end}` }
          : offset
            ? { Range: `bytes=${offset}-` }
            : {},
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error('Download interrupted. It will resume automatically.');
      }
      if (parallel && response.status === 206) {
        const handle = await openWithin(part, READ_STALL_MS, offset ? 'a' : 'w', 0o600);
        let stalled = false;
        try {
          const first = await readRange(response, offset, end, signed.sizeBytes, idle.touch);
          idle.done();
          await within(handle.writeFile(first));
          hash.update(first);
          offset += first.length;
          onProgress?.(offset, signed.sizeBytes);
          while (offset < signed.sizeBytes) {
            cancelled();
            const ranges = Array.from(
              {
                length: Math.min(
                  TRANSFER_CONCURRENCY,
                  Math.ceil((signed.sizeBytes - offset) / DOWNLOAD_CHUNK_BYTES),
                ),
              },
              (_, i) => {
                const start = offset + i * DOWNLOAD_CHUNK_BYTES;
                return { start, end: Math.min(start + DOWNLOAD_CHUNK_BYTES, signed.sizeBytes) - 1 };
              },
            );
            const results = await Promise.allSettled(
              ranges.map(async (range) => {
                for (let attempt = 0; ; attempt++) {
                  cancelled();
                  try {
                    const chunk = await fetch(signed.downloadUrl, {
                      headers: { Range: `bytes=${range.start}-${range.end}` },
                      signal: sizedTimeout(range.end - range.start + 1),
                    });
                    return await readRange(chunk, range.start, range.end, signed.sizeBytes);
                  } catch (error) {
                    if (attempt === 2) throw error;
                  }
                }
              }),
            );
            // Commit only a contiguous prefix so interrupted downloads remain resumable.
            for (const result of results) {
              if (result.status === 'rejected') throw result.reason;
              await within(handle.writeFile(result.value));
              hash.update(result.value);
              offset += result.value.length;
              onProgress?.(offset, signed.sizeBytes);
            }
          }
        } catch (error) {
          stalled = callStalled(error);
          throw error;
        } finally {
          await closeFile(handle, stalled);
        }
      } else {
        // Servers that ignore Range can still send the complete file in one stream.
        if (
          response.status === 206 &&
          response.headers.get('content-range') !==
            `bytes ${offset}-${signed.sizeBytes - 1}/${signed.sizeBytes}`
        ) {
          await response.body.cancel();
          throw new Error('Storage returned an unexpected download range.');
        }
        if (offset && response.status !== 206) offset = 0;
        const streamHash = offset ? hash : createHash('sha256');
        let loaded = offset;
        // Written a piece at a time, each time-limited; the next piece is taken only once the
        // last is saved.
        const handle = await openWithin(part, READ_STALL_MS, offset ? 'a' : 'w', 0o600);
        let stalled = false;
        try {
          for await (const chunk of Readable.fromWeb(
            response.body as any,
          ) as AsyncIterable<Buffer>) {
            idle.touch();
            await within(handle.writeFile(chunk));
            loaded += chunk.length;
            streamHash.update(chunk);
            onProgress?.(loaded, signed.sizeBytes);
          }
        } catch (error) {
          stalled = callStalled(error);
          throw error;
        } finally {
          await closeFile(handle, stalled);
        }
        if (
          (await within(stat(part))).size !== signed.sizeBytes ||
          streamHash.digest('hex') !== signed.contentHash
        ) {
          await within(rm(part, { force: true }));
          throw new Error('Download integrity check failed. The original local file was kept.');
        }
        return await finish();
      }
    } finally {
      idle.done();
    }
  }
  if (
    (await within(stat(part))).size !== signed.sizeBytes ||
    hash.digest('hex') !== signed.contentHash
  ) {
    await within(rm(part, { force: true }));
    throw new Error('Download integrity check failed. The original local file was kept.');
  }
  return finish();
}

/**
 * Puts a finished download in place of the local file. Windows refuses to replace a read-only
 * file, which macOS and Linux allow; clearing the flag first gives the same result everywhere.
 */
async function replaceWith(part: string, destination: string) {
  try {
    await writeWithin(rename(part, destination));
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM')
      throw error;
    const current = await writeWithin(lstat(destination)).catch(() => undefined);
    if (!current?.isFile() || current.mode & 0o200) throw error;
    await writeWithin(chmod(destination, current.mode | 0o200));
    await writeWithin(rename(part, destination));
  }
}

async function readRange(
  response: Response,
  start: number,
  end: number,
  total: number,
  touch?: () => void,
) {
  if (
    response.status !== 206 ||
    !response.body ||
    response.headers.get('content-range') !== `bytes ${start}-${end}/${total}`
  ) {
    await response.body?.cancel();
    throw new Error('Storage returned an unexpected download range.');
  }
  const buffer = Buffer.alloc(end - start + 1);
  let offset = 0;
  for await (const chunk of Readable.fromWeb(response.body as any)) {
    if (offset + chunk.length > buffer.length)
      throw new Error('Download range exceeded its expected size.');
    buffer.set(chunk, offset);
    offset += chunk.length;
    touch?.();
  }
  if (offset !== buffer.length)
    throw new Error('Download interrupted. It will resume automatically.');
  return buffer;
}
