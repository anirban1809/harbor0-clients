import { afterEach, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { ApiClient } from '@harbor/api-client';
import { Journal, type Root } from '../src/journal';
import { SyncEngine } from '../src/sync';
import { FolderBackups } from '../src/backups';
import { mountNotAnswering, syncIssueCode } from '../src/sync-state';
import { networkMountHolding, networkMountsInside } from '../src/volumes';
import { READ_STALL_MS, callStalled, downloadFile } from '../src/transfers';

// Folders whose file calls never return, as on an sshfs mount whose server went away, and a
// Linux mount table to read instead of the real one.
const fake = vi.hoisted(() => ({
  hung: [] as string[],
  // Folders where files open, but saving into them never returns.
  stuckWrites: [] as string[],
  mountinfo: undefined as string | undefined,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const { sep } = await import('node:path');
  const hung = (file: unknown) =>
    typeof file === 'string' &&
    fake.hung.some((folder) => file === folder || file.startsWith(folder + sep));
  const never = () => new Promise<never>(() => {});
  const stuckWrite = (file: unknown) =>
    typeof file === 'string' && fake.stuckWrites.some((folder) => file.startsWith(folder + sep));
  const mocked = {
    ...real,
    open: (async (file: string, ...rest: unknown[]) => {
      if (hung(file)) return never();
      const handle = await (real.open as (...args: unknown[]) => Promise<object>)(file, ...rest);
      if (!stuckWrite(file)) return handle;
      return new Proxy(handle, {
        get(target, key) {
          if (key === 'writeFile' || key === 'write') return () => never();
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }) as typeof real.open,
    readdir: ((file: string, ...rest: unknown[]) =>
      hung(file)
        ? never()
        : (real.readdir as (...args: unknown[]) => Promise<unknown>)(
            file,
            ...rest,
          )) as typeof real.readdir,
    lstat: ((file: string, ...rest: unknown[]) =>
      hung(file)
        ? never()
        : (real.lstat as (...args: unknown[]) => Promise<unknown>)(
            file,
            ...rest,
          )) as typeof real.lstat,
    readFile: ((file: string, ...rest: unknown[]) =>
      file === '/proc/self/mountinfo' && fake.mountinfo !== undefined
        ? Promise.resolve(fake.mountinfo)
        : (real.readFile as (...args: unknown[]) => Promise<unknown>)(
            file,
            ...rest,
          )) as typeof real.readFile,
  };
  return { ...mocked, default: mocked };
});
vi.mock('../src/local-watcher', async () => {
  const { EventEmitter } = await import('node:events');
  return { watchTree: vi.fn(() => Object.assign(new EventEmitter(), { close: async () => {} })) };
});

const platform = process.platform;
afterEach(() => {
  fake.hung = [];
  fake.stuckWrites = [];
  vi.unstubAllGlobals();
  fake.mountinfo = undefined;
  Object.defineProperty(process, 'platform', { value: platform });
  vi.useRealTimers();
});

it('finds network shares mounted inside a folder, and the share a folder is on', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  fake.mountinfo = [
    '22 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw',
    '40 22 0:41 / /home/al/immich/library rw,nosuid shared:20 - fuse.sshfs al@nas:/photos rw',
    '41 22 0:42 / /home/al/immich/old\\040photos rw shared:21 - nfs4 nas:/old rw',
    '42 22 8:17 / /home/al/immich/usb rw shared:22 - fuseblk /dev/sdb1 rw',
    '43 22 0:43 / /home/al/remote rw shared:23 - fuse.sshfs al@nas:/home rw',
    '44 22 0:44 / /home/al/immich2 rw shared:24 - nfs nas:/other rw',
  ].join('\n');
  // Network shares only, never a drive (fuseblk is ntfs-3g on a USB disk), nor a neighbour
  // whose name merely starts the same.
  expect(await networkMountsInside('/home/al/immich')).toEqual([
    '/home/al/immich/library',
    '/home/al/immich/old photos',
  ]);
  expect(await networkMountsInside('/home/al/immich/library')).toEqual([]);
  // A folder chosen on an sshfs mount in a home folder is on a network share.
  expect(await networkMountHolding('/home/al/remote/projects')).toBe('/home/al/remote');
  expect(await networkMountHolding('/home/al/remote')).toBe('/home/al/remote');
  expect(await networkMountHolding('/home/al/immich/notes')).toBeNull();
});

async function folderWithShare(mode: Root['mode']) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'harbor0-inner-share-test-'));
  const share = path.join(directory, 'library');
  await mkdir(share);
  await writeFile(path.join(share, 'a.jpg'), 'photo');
  await writeFile(path.join(directory, 'notes.txt'), 'notes');
  const journal = new Journal(':memory:');
  const root: Root = {
    id: 'r',
    localPath: directory,
    remoteId: 'c',
    mode,
    paused: false,
    excluded: [],
  };
  journal.root(root);
  const engine = new SyncEngine(new ApiClient(async () => ({})), journal, 'device', () => {});
  const inside = engine as unknown as {
    drives: Map<string, string>;
    innerShares: Map<string, string[]>;
    stalledShares: Set<string>;
    state: { issues: { code: string; relativePath?: string; scope?: string }[] };
    onShare: <T>(root: Root, work: () => Promise<T>, at?: string) => Promise<T>;
    readFailed: (root: Root, error: unknown, at?: string) => unknown;
    scanLocalPass: (root: Root) => Promise<void>;
    innerShareIssues: (root: Root) => void;
  };
  inside.drives.set(root.id, directory);
  inside.innerShares.set(root.id, [share]);
  const done = async () => {
    // A scan leaves a pass due: stopped before the journal closes, so it never runs after.
    await engine.stop(1000);
    journal.close();
    await rm(directory, { recursive: true, force: true });
  };
  return { directory, share, journal, root, inside, done };
}

/** Runs `work` with fake timers moved on until it settles, real file calls included. */
async function settle<T>(work: Promise<T>) {
  let settled = false;
  void work.finally(() => (settled = true)).catch(() => {});
  for (let i = 0; i < 200 && !settled; i++) {
    await vi.advanceTimersByTimeAsync(1000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return work;
}

it('a share inside the folder that stops answering holds up only what is in it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { directory, share, root, inside, done } = await folderWithShare('backup');
  try {
    const at = path.join(share, 'a.jpg');
    const look = inside.onShare(root, () => new Promise(() => {}), at).catch((e: unknown) => e);
    // Timed as a network share: given up on after 15 s, not the two minutes of a local drive.
    await vi.advanceTimersByTimeAsync(15_000);
    const error = await look;
    expect(mountNotAnswering(error)).toBe(true);
    expect(syncIssueCode(error)).toBe('DRIVE_NOT_RESPONDING');
    expect(inside.stalledShares.has(share)).toBe(true);
    // The drive the folder is on is not held up by it.
    expect(inside.stalledShares.has(directory)).toBe(false);
    expect(await inside.onShare(root, async () => 'read', path.join(directory, 'notes.txt'))).toBe(
      'read',
    );
    // More calls under the share fail at once, never sent.
    let sent = false;
    await expect(
      inside.onShare(root, async () => (sent = true), path.join(share, 'b.jpg')),
    ).rejects.toSatisfy(mountNotAnswering);
    expect(sent).toBe(false);
    // Shown on the share's folder, not as the whole folder unavailable.
    inside.innerShareIssues(root);
    expect(inside.state.issues).toEqual([
      expect.objectContaining({
        code: 'DRIVE_NOT_RESPONDING',
        relativePath: 'library',
        scope: 'item',
      }),
    ]);
    // A read that stalls under the share stops only the share too.
    const stalled = Object.assign(new Error('stalled'), { code: 'READ_STALLED' });
    expect(mountNotAnswering(inside.readFailed(root, stalled, at))).toBe(true);
    expect(mountNotAnswering(inside.readFailed(root, stalled, path.join(directory, 'x')))).toBe(
      false,
    );
  } finally {
    await done();
  }
});

it('a synced folder’s scan skips a share inside it that stopped answering, and keeps its files', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { share, journal, root, inside, done } = await folderWithShare('sync');
  try {
    for (const [relativePath, type] of [
      ['library', 'FOLDER'],
      ['library/a.jpg', 'FILE'],
    ] as const)
      journal.putFile({
        rootId: root.id,
        relativePath,
        itemId: relativePath,
        revision: 1,
        hash: null,
        type,
      });
    fake.hung = [share];
    await settle(inside.scanLocalPass(root));
    const jobs = journal.jobs(root.id).map((job) => `${job.kind} ${job.relativePath}`);
    // The rest of the folder was looked through.
    expect(jobs).toContain('upsert notes.txt');
    // What was synced from the share is not taken to be deleted.
    expect(jobs.filter((job) => job.startsWith('delete'))).toEqual([]);
    expect(inside.stalledShares.has(share)).toBe(true);
  } finally {
    await done();
  }
});

it('a backup’s look through the folder passes over a share inside it that stopped answering', async () => {
  const { directory, share, journal, root, done } = await folderWithShare('backup');
  try {
    const away = Object.assign(new Error('not responding'), {
      code: 'SHARE_UNAVAILABLE',
      nestedMount: share,
    });
    const backups = new FolderBackups(
      new ApiClient(async () => ({})),
      journal,
      async (_root, work, at) => {
        if (at && (at === share || at.startsWith(share + path.sep))) throw away;
        return work();
      },
    );
    await (backups as unknown as { scan: (root: Root) => Promise<void> }).scan(root);
    expect(journal.jobs(root.id).map((job) => job.relativePath)).toEqual(['notes.txt']);
    // Any other trouble with the folder still ends the look.
    const gone = new FolderBackups(
      new ApiClient(async () => ({})),
      journal,
      async (_root, _w, at) => {
        if (at === directory) throw Object.assign(new Error('gone'), { code: 'SHARE_UNAVAILABLE' });
        throw new Error('unreached');
      },
    );
    await expect(
      (gone as unknown as { scan: (root: Root) => Promise<void> }).scan(root),
    ).rejects.toMatchObject({ code: 'SHARE_UNAVAILABLE' });
  } finally {
    await done();
  }
});

it('a download into a share that stopped answering fails instead of waiting for ever', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { share, directory, root, inside, done } = await folderWithShare('sync');
  try {
    const data = Buffer.from('a photo from the cloud');
    const api = new ApiClient(async () => ({
      downloadUrl: 'https://storage.test/file',
      sizeBytes: data.length,
      contentHash: createHash('sha256').update(data).digest('hex'),
    }));
    vi.stubGlobal('fetch', async () => new Response(new Uint8Array(data)));
    const destination = path.join(share, 'a.jpg');
    // Saving the file never returns, as on an sshfs mount whose server went away mid-download.
    fake.stuckWrites = [share];
    const began = Date.now();
    const error = await settle(downloadFile(api, {}, destination).catch((e: unknown) => e));
    expect(callStalled(error)).toBe(true);
    expect(error).toMatchObject({ code: 'WRITE_STALLED' });
    expect(Date.now() - began).toBeLessThanOrEqual(READ_STALL_MS + 5_000);
    // The file that was there is left as it was.
    expect(await readFile(destination, 'utf8')).toBe('photo');
    // In the engine: the share is set aside, and only what is in it waits.
    expect(mountNotAnswering(inside.readFailed(root, error, destination))).toBe(true);
    expect(inside.stalledShares.has(share)).toBe(true);
    expect(inside.stalledShares.has(directory)).toBe(false);
    // Opening a file there that never answers fails the same way.
    fake.stuckWrites = [];
    fake.hung = [path.join(share, 'b.jpg.harbor-part')];
    const opening = await settle(
      downloadFile(api, {}, path.join(share, 'b.jpg')).catch((e: unknown) => e),
    );
    expect(opening).toMatchObject({ code: 'WRITE_STALLED' });
  } finally {
    await done();
  }
});

it('downloads still save files normally', async () => {
  const { directory, done } = await folderWithShare('sync');
  try {
    const data = Buffer.from('a new document');
    const api = new ApiClient(async () => ({
      downloadUrl: 'https://storage.test/file',
      sizeBytes: data.length,
      contentHash: createHash('sha256').update(data).digest('hex'),
    }));
    vi.stubGlobal('fetch', async () => new Response(new Uint8Array(data)));
    const destination = path.join(directory, 'docs', 'new.txt');
    await mkdir(path.dirname(destination), { recursive: true });
    await downloadFile(api, {}, destination);
    expect(await readFile(destination, 'utf8')).toBe('a new document');
  } finally {
    await done();
  }
});
