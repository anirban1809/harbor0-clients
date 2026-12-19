import { lstat, opendir } from 'node:fs/promises';
import path from 'node:path';
import { internalPath } from './paths';

/**
 * Total size of the files that sync, so every linked device reports the same figure. Allocated
 * blocks, directory entries, and files the engine ignores differ between filesystems and devices.
 */
export async function folderDiskUsage(directory: string, excluded: string[] = []): Promise<number> {
  const pending = [''];
  let bytes = 0;
  while (pending.length) {
    const relative = pending.pop()!;
    const info = await lstat(path.join(directory, relative));
    if (info.isFile()) bytes += info.size;
    if (!info.isDirectory()) continue;
    const entries = await opendir(path.join(directory, relative));
    for await (const entry of entries) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (
        !internalPath(child) &&
        !excluded.some((item) => child === item || child.startsWith(item + '/'))
      )
        pending.push(child);
    }
  }
  return bytes;
}

// A folder is measured again no sooner than this after the last time, and no sooner than this
// many times as long as that measuring took: a folder of half a million files that takes half a
// minute to walk is walked every ten minutes at most, not for half of every minute.
const MEASURE_EVERY_MS = 60_000;
const MEASURE_COST_FACTOR = 20;

/**
 * Status requests never wait for a filesystem scan. A folder is measured when first asked about,
 * and again only once something in it has changed (`revision` differs from when it was last
 * measured) and enough time has passed. An idle folder is never walked again: before, every
 * synced folder was walked in full once a minute for as long as the window was open.
 */
export class FolderDiskUsageCache {
  private entries = new Map<
    string,
    {
      bytes?: number | null;
      checked: number;
      took: number;
      pending: boolean;
      revision?: number;
    }
  >();
  /** `revision`: see Journal.revision. Left out, the folder counts as changed every time. */
  read(directory: string, excluded: string[] = [], revision?: number): number | null | undefined {
    const key = JSON.stringify([directory, excluded]);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { checked: 0, took: 0, pending: false };
      this.entries.set(key, entry);
    }
    const wait = Math.max(MEASURE_EVERY_MS, entry.took * MEASURE_COST_FACTOR);
    const changed =
      !entry.checked ||
      revision === undefined ||
      revision !== entry.revision ||
      // Not there or unreadable last time: looked at again, as it may be back.
      entry.bytes === null;
    if (!entry.pending && changed && Date.now() - entry.checked >= wait) {
      entry.pending = true;
      const current = entry;
      const started = Date.now();
      void folderDiskUsage(directory, excluded)
        .then((bytes) => {
          current.bytes = bytes;
        })
        .catch(() => {
          current.bytes = null;
        })
        .finally(() => {
          current.checked = Date.now();
          current.took = current.checked - started;
          // What was known when the walk began: a change during it is measured next time.
          current.revision = revision;
          current.pending = false;
        });
    }
    return entry.bytes;
  }
}
