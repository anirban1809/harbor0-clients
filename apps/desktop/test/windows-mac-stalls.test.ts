import { afterEach, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { ApiClient } from '@harbor/api-client';
import { insidePrivateFolder, privatePath, setPrivateFolders } from '../src/paths';
import { ownFolders } from '../src/own-folders';
import { findVolume } from '../src/volumes';
import { Journal, type Root } from '../src/journal';
import { LOOKUPS_PER_PLACE, SyncEngine } from '../src/sync';
import { syncIssueCode } from '../src/sync-state';

vi.mock('../src/local-watcher', async () => {
  const { EventEmitter } = await import('node:events');
  return { watchTree: vi.fn(() => Object.assign(new EventEmitter(), { close: async () => {} })) };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setPrivateFolders([]);
});

it('the Store app’s own folder and harbor0’s temp files are its own, never backed up', () => {
  const own = ownFolders({
    platform: 'win32',
    userData: 'C:\\Users\\Al\\AppData\\Roaming\\harbor0',
    temp: ['C:\\Users\\Al\\AppData\\Local\\Temp'],
    localAppData: 'C:\\Users\\Al\\AppData\\Local',
    list: () => ['Claude_pzs8sxrjxfjjc', 'harbor0.harbor0_4yh2a8k9fr5tc', 'harbor0.other_1'],
  });
  expect(own.folders).toEqual([
    'C:\\Users\\Al\\AppData\\Roaming\\harbor0',
    'C:\\Users\\Al\\AppData\\Local\\Packages\\harbor0.harbor0_4yh2a8k9fr5tc',
  ]);
  expect(own.prefixes).toContain(path.join('C:\\Users\\Al\\AppData\\Local\\Temp', 'harbor0-'));
  // Elsewhere, and with nothing from the Store, just the app data.
  const mac = ownFolders({
    platform: 'darwin',
    userData: '/Users/al/Library/Application Support/harbor0',
    temp: [],
  });
  expect(mac.folders).toEqual(['/Users/al/Library/Application Support/harbor0']);
});

it.runIf(process.platform === 'darwin' || process.platform === 'win32')(
  'on Mac and Windows, harbor0’s own folders are recognised whatever their capitals',
  () => {
    const home = path.resolve('/Users/Al');
    const temp = path.join(home, 'tmp');
    setPrivateFolders(
      [path.join(home, 'Library', 'Application Support', 'harbor0')],
      [path.join(temp, 'harbor0-')],
    );
    // The same folders, chosen or reported with other capitals, as these disks allow.
    const other = home.toLowerCase();
    expect(privatePath(other, 'library/application support/HARBOR0/harbor.sqlite-wal')).toBe(true);
    expect(
      insidePrivateFolder(path.join(other, 'Library', 'Application Support', 'Harbor0')),
    ).toBeTruthy();
    // harbor0's temporary files, and only those.
    expect(privatePath(home, 'tmp/harbor0-update-1234/harbor0 Setup.exe')).toBe(true);
    expect(privatePath(home, 'tmp/Harbor0-unpacked/photo.jpg')).toBe(true);
    expect(privatePath(home, 'tmp/other/harbor0-notes.txt')).toBe(false);
    expect(privatePath(home, 'Documents/harbor0/report.pdf')).toBe(false);
  },
);

it('a search for a drive passes over drives that don’t answer, and network drives', async () => {
  const roots =
    process.platform === 'win32'
      ? ['D:\\', 'E:\\', 'F:\\']
      : process.platform === 'linux'
        ? ['/mnt/dead', '/mnt/slow', '/mnt/usb']
        : ['/Volumes/Dead', '/Volumes/Slow', '/Volumes/USB'];
  const asked: string[] = [];
  const ask = (root: string) => {
    asked.push(root);
    // The first never answers, as a mapped drive whose server is away.
    if (root === roots[0]) return new Promise<string | null>(() => {});
    return Promise.resolve(root === roots[2] ? 'disk-id' : 'other');
  };
  const began = Date.now();
  expect(await findVolume('disk-id', { ask, timeoutMs: 50, candidates: roots })).toBe(roots[2]);
  expect(Date.now() - began).toBeLessThan(2000);
  // Not asked again while it still hasn't answered.
  asked.length = 0;
  expect(await findVolume('disk-id', { ask, timeoutMs: 50, candidates: roots })).toBe(roots[2]);
  expect(asked).toEqual([roots[1], roots[2]]);
});

function stuckDrive() {
  const directory = os.tmpdir();
  const journal = new Journal(':memory:');
  const root: Root = {
    id: 'r',
    localPath: path.join(directory, 'folder'),
    remoteId: 'c',
    mode: 'sync',
    paused: false,
    excluded: [],
  };
  journal.root(root);
  const engine = new SyncEngine(new ApiClient(async () => ({})), journal, 'device', () => {});
  const inside = engine as unknown as {
    drives: Map<string, string>;
    stalledShares: Set<string>;
    onShare: <T>(root: Root, work: () => Promise<T>) => Promise<T>;
    readFailed: (root: Root, error: unknown) => unknown;
  };
  inside.drives.set(root.id, directory);
  return { journal, root, inside, place: directory };
}

it('sends a drive no more file calls at once than half the app’s file threads', async () => {
  vi.useFakeTimers();
  const { journal, root, inside, place } = stuckDrive();
  try {
    let started = 0;
    const calls = Array.from({ length: LOOKUPS_PER_PLACE + 5 }, () =>
      inside
        .onShare(root, () => {
          started++;
          return new Promise(() => {});
        })
        .catch((error: unknown) => error),
    );
    await vi.advanceTimersByTimeAsync(0);
    // The rest wait for a turn instead of taking more threads.
    expect(started).toBe(LOOKUPS_PER_PLACE);
    // Once the drive is known not to answer, the waiting calls fail at once, never sent.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    const results = await Promise.all(calls);
    expect(started).toBe(LOOKUPS_PER_PLACE);
    expect(results.every((error) => syncIssueCode(error) === 'DRIVE_NOT_RESPONDING')).toBe(true);
    expect(inside.stalledShares.has(place)).toBe(true);
  } finally {
    vi.useRealTimers();
    journal.close();
  }
});

it('a file read that stalls stops all reading from its drive until that read ends', async () => {
  const { journal, root, inside, place } = stuckDrive();
  try {
    let answer!: () => void;
    const pending = new Promise<void>((resolve) => (answer = resolve));
    const stalled = Object.assign(new Error('The drive stopped responding'), {
      code: 'READ_STALLED',
      pending,
    });
    const shown = inside.readFailed(root, stalled);
    // Shown on the folder as its drive not answering, not as a problem with the file.
    expect(syncIssueCode(shown)).toBe('DRIVE_NOT_RESPONDING');
    expect(inside.stalledShares.has(place)).toBe(true);
    let read = false;
    await expect(
      inside.onShare(root, async () => {
        read = true;
      }),
    ).rejects.toMatchObject({ code: 'SHARE_UNAVAILABLE' });
    expect(read).toBe(false);
    answer();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(inside.stalledShares.has(place)).toBe(false);
    // Other errors are left as they are.
    const other = new Error('Permission denied');
    expect(inside.readFailed(root, other)).toBe(other);
  } finally {
    journal.close();
  }
});
