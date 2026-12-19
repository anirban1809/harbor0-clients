import { expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { folderDiskUsage, FolderDiskUsageCache } from '../src/folder-disk-usage';

it('sums synced file sizes, skipping links, internal files, and excluded folders', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'harbor-disk-size-'));
  try {
    const root = path.join(temp, 'root');
    await mkdir(path.join(root, '.hidden'), { recursive: true });
    await mkdir(path.join(root, 'skipped'));
    await writeFile(path.join(root, '.hidden', 'file'), Buffer.alloc(8193));
    await writeFile(path.join(root, 'note.txt'), 'abc');
    await writeFile(path.join(root, 'download.harbor-part'), Buffer.alloc(500));
    await writeFile(path.join(root, 'skipped', 'big'), Buffer.alloc(4096));
    await writeFile(path.join(temp, 'outside'), Buffer.alloc(1024 * 1024));
    await symlink(temp, path.join(root, 'outside-link'));
    expect(await folderDiskUsage(root, ['skipped'])).toBe(8193 + 3);
    expect(await folderDiskUsage(root)).toBe(8193 + 3 + 4096);
    await expect(folderDiskUsage(path.join(temp, 'missing'))).rejects.toThrow();
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it('returns immediately, caches measurements, and refreshes changed or unavailable folders', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'harbor-disk-cache-'));
  const cache = new FolderDiskUsageCache();
  try {
    expect(cache.read(root)).toBeUndefined();
    const initial = await folderDiskUsage(root);
    await vi.waitFor(() => expect(cache.read(root)).toBe(initial));
    await writeFile(path.join(root, 'new'), Buffer.alloc(16384));
    expect(cache.read(root)).toBe(initial);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    const updated = await folderDiskUsage(root);
    expect(cache.read(root)).toBe(initial);
    await vi.waitFor(() => expect(cache.read(root)).toBe(updated));
    const missing = path.join(root, 'missing');
    expect(cache.read(missing)).toBeUndefined();
    await vi.waitFor(() => expect(cache.read(missing)).toBeNull());
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});

it('measures a folder again only once something in it has changed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'harbor-disk-idle-'));
  const cache = new FolderDiskUsageCache();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now');
  try {
    await writeFile(path.join(root, 'a'), Buffer.alloc(100));
    clock.mockReturnValue(now);
    expect(cache.read(root, [], 7)).toBeUndefined();
    await vi.waitFor(() => expect(cache.read(root, [], 7)).toBe(100));
    // Written behind the app's back: with nothing known to have changed, hours of status
    // requests walk the folder not once more.
    await writeFile(path.join(root, 'b'), Buffer.alloc(50));
    for (let minute = 1; minute <= 180; minute++) {
      clock.mockReturnValue(now + minute * 60_000);
      expect(cache.read(root, [], 7)).toBe(100);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(cache.read(root, [], 7)).toBe(100);
    // The app saw a change: measured again, though not more than once a minute.
    clock.mockReturnValue(now + 181 * 60_000);
    expect(cache.read(root, [], 8)).toBe(100);
    await vi.waitFor(() => expect(cache.read(root, [], 8)).toBe(150));
    await writeFile(path.join(root, 'c'), Buffer.alloc(25));
    clock.mockReturnValue(now + 181 * 60_000 + 30_000);
    expect(cache.read(root, [], 9)).toBe(150);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(cache.read(root, [], 9)).toBe(150);
    clock.mockReturnValue(now + 183 * 60_000);
    cache.read(root, [], 9);
    await vi.waitFor(() => expect(cache.read(root, [], 9)).toBe(175));
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});

it('a journal says a folder changed when a record or a queued change is new, and not otherwise', async () => {
  const { Journal } = await import('../src/journal');
  const journal = new Journal(':memory:');
  try {
    journal.root({
      id: 'r',
      localPath: '/x',
      remoteId: 'c',
      mode: 'sync',
      paused: false,
      excluded: [],
    });
    const at = () => journal.revision('r');
    const start = at();
    journal.enqueue('r', 'a.txt', 'upsert');
    expect(at()).toBe(start + 1);
    // The same change seen again, as every rescan of a queued file does, is nothing new.
    journal.enqueue('r', 'a.txt', 'upsert');
    expect(at()).toBe(start + 1);
    journal.putFile({
      rootId: 'r',
      relativePath: 'a.txt',
      itemId: 'i',
      revision: 1,
      hash: null,
      type: 'FILE',
    });
    expect(at()).toBe(start + 2);
    journal.deleteFile('r', 'a.txt');
    expect(at()).toBe(start + 3);
    expect(journal.revision('other')).toBe(0);
  } finally {
    journal.close();
  }
});
