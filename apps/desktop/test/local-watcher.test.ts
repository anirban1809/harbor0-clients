import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { watchTree, type TreeWatcher, type WatchTreeOptions } from '../src/local-watcher';

// These tests run the Linux way of watching (one watch per folder) on any system.

let root: string;
let watchers: TreeWatcher[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'harbor0-watch-'));
});
afterEach(async () => {
  await Promise.all(watchers.map((watcher) => watcher.close()));
  watchers = [];
  await rm(root, { recursive: true, force: true });
});

interface Seen {
  events: { kind: string; full: string }[];
  errors: Error[];
}

function start(ignored: (full: string) => boolean, options: WatchTreeOptions = {}) {
  const watcher = watchTree(root, ignored, { perFolder: true, ...options });
  watchers.push(watcher);
  const seen: Seen = { events: [], errors: [] };
  for (const kind of ['add', 'addDir', 'change', 'unlink'] as const)
    watcher.on(kind, (full) => seen.events.push({ kind, full }));
  watcher.on('error', (error) => seen.errors.push(error));
  return { watcher, seen };
}

/** How many fs.watch handles this process has open. */
function openWatches() {
  return process.getActiveResourcesInfo().filter((name) => name === 'FSEventWrap').length;
}

async function waitFor(check: () => boolean, ms = 10000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('watchTree, one watch per folder', () => {
  it('reports a file written in a nested folder, without reporting files already there', async () => {
    await mkdir(path.join(root, 'a', 'b'), { recursive: true });
    await writeFile(path.join(root, 'a', 'old.txt'), 'old');
    // macOS can still deliver events for changes made just before a watch starts; let them pass.
    await sleep(1000);
    const before = openWatches();
    const { seen } = start(() => false);
    await waitFor(() => openWatches() === before + 3);

    const file = path.join(root, 'a', 'b', 'new.txt');
    await writeFile(file, 'hello');
    await waitFor(() => seen.events.some((event) => event.full === file));
    expect(seen.events.some((event) => event.full.endsWith('old.txt'))).toBe(false);
    expect(seen.errors).toEqual([]);
  });

  it('watches a new folder and reports a file written inside it', async () => {
    const before = openWatches();
    const { seen } = start(() => false);
    await waitFor(() => openWatches() === before + 1);

    const folder = path.join(root, 'new');
    await mkdir(folder);
    await waitFor(() => seen.events.some((e) => e.kind === 'addDir' && e.full === folder));
    expect(openWatches()).toBe(before + 2);

    const file = path.join(folder, 'inside.txt');
    await writeFile(file, 'hello');
    await waitFor(() => seen.events.some((event) => event.full === file));
    expect(seen.errors).toEqual([]);
  });

  it('stops watching a folder that is removed', async () => {
    await mkdir(path.join(root, 'gone', 'deeper'), { recursive: true });
    const before = openWatches();
    const { seen } = start(() => false);
    await waitFor(() => openWatches() === before + 3);

    await rm(path.join(root, 'gone'), { recursive: true });
    await waitFor(() => openWatches() === before + 1);
    expect(seen.events).toContainEqual({ kind: 'unlink', full: path.join(root, 'gone') });
  });

  it('does not watch ignored folders', async () => {
    await mkdir(path.join(root, 'kept'));
    for (let index = 0; index < 5; index += 1)
      await mkdir(path.join(root, 'skipped', `folder-${index}`), { recursive: true });
    const before = openWatches();
    // Room for the root and "kept" only: watching anything under "skipped" would hit the limit.
    const { seen } = start((full) => full.includes(`${path.sep}skipped`), { watchLimit: 2 });
    await waitFor(() => openWatches() === before + 2);
    await sleep(200);
    expect(openWatches()).toBe(before + 2);

    await writeFile(path.join(root, 'skipped', 'folder-0', 'x.txt'), 'x');
    const file = path.join(root, 'kept', 'y.txt');
    await writeFile(file, 'y');
    await waitFor(() => seen.events.some((event) => event.full === file));
    expect(seen.events.some((event) => event.full.includes('skipped'))).toBe(false);
    expect(seen.errors).toEqual([]);
  });

  it('gives up with one WATCH_LIMIT error and closes its watches when over the limit', async () => {
    for (let index = 0; index < 10; index += 1)
      await mkdir(path.join(root, `folder-${index}`, 'inner'), { recursive: true });
    const before = openWatches();
    const { seen } = start(() => false, { watchLimit: 5 });
    await waitFor(() => seen.errors.length > 0);
    await waitFor(() => openWatches() === before);

    // Nothing more is watched or reported after giving up.
    await writeFile(path.join(root, 'folder-0', 'late.txt'), 'late');
    await mkdir(path.join(root, 'folder-new'));
    await sleep(600);
    expect(seen.errors).toHaveLength(1);
    expect((seen.errors[0] as NodeJS.ErrnoException).code).toBe('WATCH_LIMIT');
    expect(seen.errors[0]?.message).toMatch(/too many subfolders/);
    expect(seen.events).toEqual([]);
    expect(openWatches()).toBe(before);
  });

  it('emits an error for a missing folder only after listeners are attached', async () => {
    const watcher = watchTree(path.join(root, 'missing'), () => false, {
      perFolder: true,
      watchLimit: 10,
    });
    watchers.push(watcher);
    const errors: Error[] = [];
    watcher.on('error', (error) => errors.push(error));
    await waitFor(() => errors.length > 0);
    expect((errors[0] as NodeJS.ErrnoException).code).toBe('ENOENT');
  });

  it('can be closed while the first walk is still running', async () => {
    for (let index = 0; index < 200; index += 1)
      await mkdir(path.join(root, `folder-${index}`, 'inner'), { recursive: true });
    const before = openWatches();
    const all = 1 + 200 + 200;
    const { watcher, seen } = start(() => false, { watchLimit: 1000 });
    // Close once the walk has gone past the first level but has not reached every folder.
    while (openWatches() < before + 202) await new Promise((resolve) => setImmediate(resolve));
    expect(openWatches()).toBeLessThan(before + all);
    await watcher.close();
    await waitFor(() => openWatches() === before);
    await sleep(100);
    expect(openWatches()).toBe(before);
    expect(seen.errors).toEqual([]);
    expect(seen.events).toEqual([]);
  });

  it('watches a folder the scan found before any event said so, once', async () => {
    const before = openWatches();
    const { watcher, seen } = start(() => false);
    await waitFor(() => openWatches() === before + 1);
    const folder = path.join(root, 'unseen');
    await mkdir(folder);
    watcher.ensure(folder);
    watcher.ensure(folder);
    await waitFor(() => openWatches() === before + 2);
    await sleep(600);
    expect(openWatches()).toBe(before + 2);
    await watcher.close();
    watcher.ensure(root);
    await waitFor(() => openWatches() === before);
    expect(seen.errors).toEqual([]);
  });

  // chmod can't take away read access on Windows.
  it.skipIf(process.platform === 'win32')(
    'leaves a folder it may not read to the scan instead of failing',
    async () => {
      await mkdir(path.join(root, 'ok'));
      const before = openWatches();
      const { seen } = start(() => false);
      await waitFor(() => openWatches() === before + 2);
      const locked = path.join(root, 'locked');
      await mkdir(locked, { mode: 0o000 });
      try {
        await sleep(800);
        const file = path.join(root, 'ok', 'f.txt');
        await writeFile(file, 'x');
        await waitFor(() => seen.events.some((event) => event.full === file));
        expect(seen.errors).toEqual([]);
      } finally {
        await chmod(locked, 0o755);
      }
    },
  );

  it('can be closed before it starts', async () => {
    const before = openWatches();
    const { watcher, seen } = start(() => false);
    await watcher.close();
    await sleep(50);
    expect(openWatches()).toBe(before);
    expect(seen.errors).toEqual([]);
  });
});
