import { EventEmitter } from 'node:events';
import { watch, type FSWatcher, type Stats } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

// Editors save in bursts (temp file, rename, metadata); report a path once it has settled.
const SETTLE_MS = 300;
// While watching folder by folder, let other work run after this many folders.
const FOLDERS_PER_PAUSE = 100;
// The usual Linux default, used when the real limit cannot be read.
const DEFAULT_SYSTEM_WATCH_LIMIT = 8192;
// Folders watched at most by all trees together, whatever the system allows: each watch costs a
// few kilobytes here and in the kernel, and recent kernels allow a million of them.
const MAX_WATCHED_FOLDERS = 50_000;
// Folders watched now, by every tree, and the most there may be (set from the system's limit).
let watchedByAll = 0;
let sharedLimit: Promise<number> | undefined;
// Errors that mean the system has no watches left to give.
const OUT_OF_WATCHES = new Set(['ENOSPC', 'EMFILE']);
// A subfolder that vanished or that we may not read is skipped; the scan reports it.
const SKIPPED_FOLDER = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']);

export type TreeEvent = 'add' | 'addDir' | 'change' | 'unlink';
export interface TreeWatcher {
  on(event: TreeEvent, listener: (full: string, info?: Stats) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  close(): Promise<void>;
  /**
   * Makes sure a folder seen on disk is watched. The engine's scan calls it for every folder
   * it visits, which picks up folders whose creation the system never reported (it drops
   * events when too many arrive at once). Does nothing where one watch covers the whole tree.
   */
  ensure(folder: string): void;
}

export interface WatchTreeOptions {
  /** Watch each folder on its own instead of one recursive watch. On by default on Linux. */
  perFolder?: boolean;
  /** The most folders this tree may watch. By default half of the Linux inotify limit. */
  watchLimit?: number;
}

interface WatchedFolder {
  watcher: FSWatcher;
  // Watched folders directly inside this one, so a removed folder takes its subfolders along.
  inside: Set<string>;
}

/**
 * macOS and Windows: one recursive OS watch per folder (FSEvents, ReadDirectoryChangesW).
 * Linux: Node's recursive watch lists the whole tree and adds every inotify watch in one
 * blocking call, so instead we walk the tree in the background and watch each folder on its
 * own. A tree with more folders than its share of the system limit is not watched at all:
 * the watcher emits one error with code 'WATCH_LIMIT' and the engine's periodic scan takes over.
 *
 * Events only say "look here": every reported path is checked on disk, and a directory is
 * walked, so renames and bulk moves are seen even when the OS coalesces their events.
 * The engine's periodic full scan covers whatever happened while nothing was watching.
 */
export function watchTree(
  root: string,
  ignored: (full: string) => boolean,
  options: WatchTreeOptions = {},
): TreeWatcher {
  const emitter = new EventEmitter() as EventEmitter & TreeWatcher;
  const perFolder = options.perFolder ?? process.platform === 'linux';
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let watcher: FSWatcher | undefined;
  const folders = new Map<string, WatchedFolder>();
  let watchLimit = Infinity;
  // The most all trees may watch together; known once the system's limit has been read.
  let allLimit = Infinity;

  // Errors wait until the caller has had a chance to add its listeners.
  const emitError = (error: unknown) => queueMicrotask(() => emitter.emit('error', error));

  const report = async (full: string) => {
    if (closed || ignored(full)) return;
    let info: Stats;
    try {
      info = await lstat(full);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      // ENOTDIR: a file now stands where a folder on the way was.
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        forget(full);
        emitter.emit('unlink', full);
      }
      // A place harbor0 may not read is left to the scan, which reports it; one such
      // file or folder must not end the watching of everything else.
      else if (!SKIPPED_FOLDER.has(code)) emitter.emit('error', error);
      return;
    }
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      // Watch a new folder before listing it, so nothing written meanwhile is missed.
      if (perFolder) watchFolder(full);
      if (closed) return;
      if (full !== root) emitter.emit('addDir', full, info);
      await walk(full);
    } else if (info.isFile()) emitter.emit('change', full, info);
  };
  const walk = async (directory: string) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      // The folder vanished mid-walk (its own event reports the removal), or may not be
      // read (the scan reports that).
      if (!SKIPPED_FOLDER.has((error as NodeJS.ErrnoException).code ?? ''))
        emitter.emit('error', error);
      return;
    }
    for (const entry of entries) {
      if (closed) return;
      const full = path.join(directory, entry.name);
      if (ignored(full) || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (perFolder) watchFolder(full);
        if (closed) return;
        try {
          emitter.emit('addDir', full, await lstat(full));
        } catch {
          continue;
        }
        await walk(full);
      } else if (entry.isFile()) {
        try {
          emitter.emit('add', full, await lstat(full));
        } catch {
          /* Removed during the walk. */
        }
      }
    }
  };
  const flush = async () => {
    timer = undefined;
    const paths = [...pending];
    pending.clear();
    for (const full of paths) await report(full);
  };
  const queue = (full: string) => {
    if (closed) return;
    pending.add(full);
    // A fixed window, not a trailing debounce: a file written nonstop must still be seen.
    timer ??= setTimeout(() => void flush(), SETTLE_MS);
  };

  const stop = () => {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    watcher?.close();
    for (const folder of folders.values()) folder.watcher.close();
    watchedByAll -= folders.size;
    folders.clear();
  };
  const tooManyFolders = () => {
    if (closed) return;
    stop();
    const error = new Error(
      'This folder has too many subfolders to watch for changes; harbor0 checks it every few minutes instead.',
    );
    emitError(Object.assign(error, { code: 'WATCH_LIMIT' }));
  };

  /** Starts watching one folder. Returns false when it is not watched. */
  const watchFolder = (folder: string): boolean => {
    if (closed) return false;
    if (folders.has(folder)) return true;
    if (folders.size >= watchLimit || watchedByAll >= allLimit) {
      tooManyFolders();
      return false;
    }
    let folderWatcher: FSWatcher;
    try {
      folderWatcher = watch(folder, (event, name) => {
        if (closed) return;
        // Some platforms omit the name when many changes coalesce; look at the whole folder.
        if (!name) return queue(folder);
        queue(path.join(folder, name));
        // Linux names the watched folder itself when that folder is deleted or moved away.
        if (event === 'rename' && name === path.basename(folder)) void changedItself(folder);
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (OUT_OF_WATCHES.has(code)) tooManyFolders();
      else if (folder === root || !SKIPPED_FOLDER.has(code)) emitError(error);
      return false;
    }
    folderWatcher.on('error', (error: NodeJS.ErrnoException) => {
      if (closed) return;
      if (OUT_OF_WATCHES.has(error.code ?? '')) tooManyFolders();
      else void forgetIfGone(folder, error);
    });
    folders.set(folder, { watcher: folderWatcher, inside: new Set() });
    watchedByAll++;
    folders.get(path.dirname(folder))?.inside.add(folder);
    return true;
  };
  /** Stops watching a folder and every watched folder inside it. */
  const forget = (folder: string) => {
    const watched = folders.get(folder);
    if (!watched) return;
    watched.watcher.close();
    folders.delete(folder);
    watchedByAll--;
    folders.get(path.dirname(folder))?.inside.delete(folder);
    for (const inner of watched.inside) forget(inner);
  };
  /** Forgets a folder that is no longer there; if it still is, reports the error (if any). */
  const forgetIfGone = async (folder: string, error?: Error) => {
    let gone = false;
    try {
      gone = !(await lstat(folder)).isDirectory();
    } catch {
      gone = true;
    }
    if (closed) return;
    if (gone) forget(folder);
    else if (error) emitter.emit('error', error);
    return gone;
  };
  /**
   * A watched folder was deleted or moved away, or (the same event) something with its own
   * name changed inside it. Its watch follows the old folder, not the path, so when a folder
   * is at that path again (deleted and made anew, or swapped for another) it is watched
   * afresh and looked through. The folder everything is under going away ends the watching:
   * the engine starts it again once the folder is back.
   */
  const changedItself = async (folder: string) => {
    const gone = await forgetIfGone(folder);
    if (closed) return;
    if (!gone) {
      forget(folder);
      queue(folder);
    } else if (folder === root) {
      stop();
      const error = new Error('The folder is no longer there.');
      emitError(Object.assign(error, { code: 'WATCH_ROOT_GONE' }));
    }
  };

  /** Walks the tree in the background, watching every folder that is not ignored. */
  const watchAllFolders = async () => {
    if (options.watchLimit !== undefined) watchLimit = options.watchLimit;
    else {
      sharedLimit ??= systemWatchLimit().then((limit) =>
        Math.min(MAX_WATCHED_FOLDERS, Math.floor(limit / 2)),
      );
      allLimit = await sharedLimit;
    }
    if (!watchFolder(root)) return;
    const waiting = [root];
    let sincePause = 0;
    while (!closed) {
      const folder = waiting.pop();
      if (folder === undefined) return;
      let entries;
      try {
        entries = await readdir(folder, { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (folder !== root && SKIPPED_FOLDER.has(code)) continue;
        if (!closed) emitError(error);
        return;
      }
      for (const entry of entries) {
        // Symbolic links are never followed (a Dirent for one is not a directory).
        if (!entry.isDirectory()) continue;
        const full = path.join(folder, entry.name);
        if (ignored(full)) continue;
        if (watchFolder(full)) waiting.push(full);
        if (closed) return;
      }
      sincePause += 1;
      if (sincePause >= FOLDERS_PER_PAUSE) {
        sincePause = 0;
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  };

  // Not waited for by close: a drive that stopped answering would hold it, and with it the
  // engine, for as long as its listing hangs. Once closed, nothing more is watched.
  emitter.close = async () => stop();
  emitter.ensure = (folder) => {
    if (perFolder && !closed && !ignored(folder)) watchFolder(folder);
  };
  if (perFolder) {
    void watchAllFolders();
  } else {
    try {
      watcher = watch(root, { recursive: true }, (_event, filename) => {
        // Some platforms omit the name when many changes coalesce; look at everything.
        queue(filename ? path.join(root, filename.toString()) : root);
      });
      watcher.on('error', (error) => emitter.emit('error', error));
    } catch (error) {
      emitError(error);
    }
  }
  return emitter;
}

/** The Linux inotify watch limit shared by every app of this user. */
async function systemWatchLimit(): Promise<number> {
  try {
    const text = await readFile('/proc/sys/fs/inotify/max_user_watches', 'utf8');
    const limit = Number.parseInt(text, 10);
    if (limit > 0) return limit;
  } catch {
    /* Not Linux, or not readable. */
  }
  return DEFAULT_SYSTEM_WATCH_LIMIT;
}
