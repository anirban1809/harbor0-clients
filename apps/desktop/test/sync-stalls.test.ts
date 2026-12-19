import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { lstat, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ApiClient, ApiError } from '@harbor/api-client';
import { Journal, type LocalJob, type Root } from '../src/journal';
import { BACKUP_QUIET_MS, FolderBackups } from '../src/backups';
import { LOCAL_TIMEOUT, SyncEngine } from '../src/sync';
import { setPrivateFolders } from '../src/paths';
import { syncIssueCode } from '../src/sync-state';

// Each watcher made is kept, so a test can make it fail.
const watchers = vi.hoisted(
  () => [] as (import('node:events').EventEmitter & { closed: boolean })[],
);
vi.mock('../src/local-watcher', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    watchTree: vi.fn(() => {
      const watcher = Object.assign(new EventEmitter(), {
        closed: false,
        async close() {
          watcher.closed = true;
        },
      });
      watchers.push(watcher);
      return watcher;
    }),
  };
});

let directory: string, journal: Journal, root: Root;
// The engine's own workings, which these tests look at directly.
type Inside = {
  observe: (...args: unknown[]) => boolean;
  scanLocalPass: (root: Root) => Promise<void>;
  watch: (root: Root) => Promise<void>;
  watchers: Map<string, unknown>;
  watchRetry: Map<string, { at: number; delay: number }>;
  drives: Map<string, string>;
  onShare: <T>(root: Root, work: () => Promise<T>) => Promise<T>;
  state: { issues: { code: string }[] };
};
const inside = (engine: SyncEngine) => engine as unknown as Inside;
// Every engine a test makes, stopped before its journal closes: a scan leaves a pass due, which
// would otherwise run after the test, against a closed journal.
const engines: SyncEngine[] = [];
class TestEngine extends SyncEngine {
  constructor(...args: ConstructorParameters<typeof SyncEngine>) {
    super(...args);
    engines.push(this);
  }
}
const api = new ApiClient(async () => ({}));
type SyncIssueLike = { rootId: string; code: string; relativePath?: string };

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'harbor-stalls-'));
  journal = new Journal(':memory:');
  root = {
    id: 'local',
    backupId: 'backup',
    localPath: directory,
    remoteId: 'remote',
    mode: 'backup',
    paused: false,
    excluded: [],
  };
  journal.root(root);
  watchers.length = 0;
});
afterEach(async () => {
  vi.useRealTimers();
  setPrivateFolders([]);
  await Promise.all(engines.splice(0).map((engine) => engine.stop(1000)));
  journal.close();
  await rm(directory, { recursive: true, force: true });
});

it('a backup scan queues new files but never its folders', async () => {
  await mkdir(path.join(directory, 'empty/deeper'), { recursive: true });
  await mkdir(path.join(directory, 'photos'));
  await writeFile(path.join(directory, 'photos/a.jpg'), 'a');
  const engine = inside(new TestEngine(api, journal, 'device', () => {}));
  for (let pass = 0; pass < 3; pass++) await engine.scanLocalPass(root);
  expect(journal.jobs().map((job) => job.relativePath)).toEqual(['photos/a.jpg']);
  // Rescans of an unchanged queue add nothing to the change history.
  const changes = journal.db.prepare('SELECT COUNT(*) AS n FROM changes').get() as { n: number };
  expect(changes.n).toBe(1);
  // A watcher event for a folder is ignored too.
  const info = await lstat(path.join(directory, 'empty'));
  expect(engine.observe(root.id, 'empty', 'upsert', info, 'watch')).toBe(false);
});

it('leaves out harbor0’s own data folder when it is inside a chosen folder', async () => {
  const appData = path.join(directory, '.config', 'harbor0');
  await mkdir(appData, { recursive: true });
  await writeFile(path.join(appData, 'harbor.sqlite'), 'journal');
  await writeFile(path.join(directory, 'notes.txt'), 'notes');
  setPrivateFolders([appData]);
  const engine = new TestEngine(api, journal, 'device', () => {});
  await inside(engine).scanLocalPass(root);
  expect(journal.jobs().map((job) => job.relativePath)).toEqual(['notes.txt']);
  // A folder inside it can't be chosen at all.
  expect(() => engine.validateRoot({ ...root, id: 'other', localPath: appData })).toThrow(
    /harbor0’s own data/,
  );
});

it('a watcher that runs out of watches is not started again on every pass', async () => {
  const engine = inside(new TestEngine(api, journal, 'device', () => {}));
  await engine.watch(root);
  watchers[0].emit(
    'error',
    Object.assign(new Error('Too many subfolders.'), { code: 'WATCH_LIMIT' }),
  );
  expect(engine.watchers.has(root.id)).toBe(false);
  expect(engine.watchRetry.get(root.id)!.at).toBeGreaterThan(Date.now() + 5 * 3600_000);
  // Not a fault: the folder is still checked by its scans, so nothing is shown as a problem.
  expect(engine.state.issues).toEqual([]);
});

it('watching a folder again closes the watcher it had', async () => {
  const engine = inside(new TestEngine(api, journal, 'device', () => {}));
  await engine.watch(root);
  await engine.watch(root);
  expect(watchers.map((watcher) => watcher.closed)).toEqual([true, false]);
  expect(engine.watchers.get(root.id)).toBe(watchers[1]);
});

it('a watcher that keeps failing waits longer each time', async () => {
  const engine = inside(new TestEngine(api, journal, 'device', () => {}));
  await engine.watch(root);
  watchers[0].emit('error', Object.assign(new Error('I/O error'), { code: 'EIO' }));
  expect(engine.watchRetry.get(root.id)!.delay).toBe(60_000);
  await engine.watch(root);
  watchers[1].emit('error', Object.assign(new Error('I/O error'), { code: 'EIO' }));
  expect(engine.watchRetry.get(root.id)!.delay).toBe(120_000);
  expect(engine.state.issues.length).toBeGreaterThan(0);
});

it('a drive on this computer that stops answering is given up on, not waited for', async () => {
  vi.useFakeTimers();
  const engine = inside(new TestEngine(api, journal, 'device', () => {}));
  engine.drives.set(root.id, directory);
  const look = engine.onShare(root, () => new Promise(() => {}));
  const failed = expect(look).rejects.toMatchObject({ code: 'SHARE_UNAVAILABLE' });
  await vi.advanceTimersByTimeAsync(LOCAL_TIMEOUT);
  await failed;
  // Until that look ends, nothing more is sent to the drive.
  const again = await engine.onShare(root, async () => 1).catch((error: unknown) => error);
  expect((again as Error).message).toMatch(/isn’t responding/);
  // Shown as its own problem, which (unlike a share that went away) does not make a synced
  // folder forget its files and match everything with the cloud again.
  expect(syncIssueCode(again)).toBe('DRIVE_NOT_RESPONDING');
});

it('a synced folder whose drive stops answering part way waits, and the other folders go on', async () => {
  const elsewhere = await mkdtemp(path.join(os.tmpdir(), 'harbor-stalls-other-'));
  const stuck: Root = { ...root, id: 'stuck', mode: 'sync', backupId: undefined };
  const fine: Root = { ...stuck, id: 'fine', localPath: elsewhere, remoteId: 'remote-2' };
  // Only these two synced folders: a journal of its own, without the backup folder above.
  const journal = new Journal(':memory:');
  journal.root(stuck);
  journal.root(fine);
  const stalled = () => (engine as unknown as { stalledShares: Set<string> }).stalledShares;
  const calls: string[] = [];
  const engine: SyncEngine = new TestEngine(
    new ApiClient(async (endpoint, init) => {
      calls.push(`${(init as { method?: string } | undefined)?.method ?? 'GET'} ${endpoint}`);
      // The account's storage is read once the folders were checked, right before the queue:
      // from here on the first folder's drive answers nothing.
      if (endpoint.includes('/users/me')) {
        stalled().add(directory);
        return { storage: { availableBytes: 1e12, quotaBytes: 2e12, usedBytes: 0 } };
      }
      if (endpoint.includes('/changes')) return { changes: [], nextCursor: 0, hasMore: false };
      return {};
    }),
    journal,
    'device',
    () => {},
  );
  try {
    await writeFile(path.join(directory, 'a.txt'), 'a');
    await writeFile(path.join(directory, 'b.txt'), 'b');
    // Queued by hand, as changes seen earlier: the folder itself is fine when the pass starts.
    for (const relativePath of ['a.txt', 'b.txt'])
      journal.enqueue(stuck.id, relativePath, 'upsert');
    journal.enqueue(fine.id, 'gone.txt', 'delete');
    type Tried = { syncBatch: (root: Root, jobs: LocalJob[]) => Promise<unknown> };
    const tried = vi.spyOn(engine as unknown as Tried, 'syncBatch');
    await engine.tick();
    // The folder was fine when the pass began, so its files were started: only then did the
    // drive stop. Once it had, nothing more of that folder was tried.
    expect(tried.mock.calls.map(([root]) => root.id)).toEqual(['stuck']);
    const waiting = journal.jobs(stuck.id);
    // Both files wait, untried: the drive is the problem, not they.
    expect(waiting.map((job) => [job.relativePath, job.attempts]).sort()).toEqual([
      ['a.txt', 0],
      ['b.txt', 0],
    ]);
    expect(journal.jobs(fine.id)).toEqual([]);
    const issues = (engine as unknown as { state: { issues: SyncIssueLike[] } }).state.issues;
    expect(issues.map((issue) => [issue.rootId, issue.code, issue.relativePath ?? null])).toEqual([
      ['stuck', 'DRIVE_NOT_RESPONDING', null],
    ]);
    // Nothing of the stuck folder was sent anywhere.
    expect(calls.filter((call) => call.startsWith('POST') && call.includes('upload'))).toEqual([]);
  } finally {
    stalled().clear();
    await engine.stop();
    journal.close();
    await rm(elsewhere, { recursive: true, force: true });
  }
});

it('a drive that stopped answering is never read as files gone or changed', async () => {
  const engine = new TestEngine(api, journal, 'device', () => {});
  const sync: Root = { ...root, mode: 'sync', backupId: undefined };
  const within = engine as unknown as {
    drives: Map<string, string>;
    stalledShares: Set<string>;
    matchesDisk: (root: Root, known: unknown) => Promise<boolean>;
    exists: (root: Root, relative: string) => Promise<boolean>;
    sameContent: (root: Root, relative: string, known: unknown) => Promise<boolean>;
    uploadPlan: (root: Root, job: LocalJob) => Promise<unknown>;
  };
  await writeFile(path.join(directory, 'a.txt'), 'a');
  const known = { rootId: sync.id, relativePath: 'a.txt', type: 'FILE', hash: 'x', sizeBytes: 1 };
  within.drives.set(sync.id, directory);
  // Answering: plain answers.
  expect(await within.exists(sync, 'a.txt')).toBe(true);
  expect(await within.exists(sync, 'none.txt')).toBe(false);
  expect(await within.matchesDisk(sync, known)).toBe(false);
  within.stalledShares.add(directory);
  const away = { code: 'SHARE_UNAVAILABLE' };
  await expect(within.exists(sync, 'a.txt')).rejects.toMatchObject(away);
  await expect(within.matchesDisk(sync, known)).rejects.toMatchObject(away);
  await expect(within.sameContent(sync, 'a.txt', known)).rejects.toMatchObject(away);
  // A queued delete is not sent to the cloud because the file "isn't there".
  const job = journal.job(journal.enqueue(sync.id, 'a.txt', 'delete'))!;
  await expect(within.uploadPlan(sync, job)).rejects.toMatchObject(away);
});

it('stopping for good does not wait for ever on a pass stuck on a dead drive', async () => {
  const engine = new TestEngine(api, journal, 'device', () => {});
  (engine as unknown as { work: Promise<void> }).work = new Promise(() => {});
  const started = Date.now();
  await engine.stop(50);
  expect(Date.now() - started).toBeLessThan(2000);
});

it('reads a long queue in order, a page at a time, and leaves other folders out', async () => {
  const other = { ...root, id: 'other' };
  journal.root(other);
  journal.transaction(() => {
    for (let index = 0; index < 1200; index++)
      journal.enqueue(index % 3 ? root.id : other.id, `f${index}.txt`, 'upsert');
  });
  const seen: string[] = [];
  let after: { createdAt: number; id: string } | null = null;
  for (;;) {
    const page = journal.jobsPage([root.id], after, Date.now() + 1000, 100);
    if (!page.jobs.length) break;
    after = page.last;
    seen.push(...page.jobs.map((job) => job.relativePath));
  }
  expect(seen).toHaveLength(800);
  expect(new Set(seen).size).toBe(800);
  expect(seen).toEqual(journal.jobs(root.id).map((job) => job.relativePath));
});

it('finds the records directly inside one folder', () => {
  for (const relativePath of ['a', 'a/b.txt', 'a/c', 'a/c/d.txt', 'a0.txt', 'é/x.txt', 'top.txt'])
    journal.putFile({
      rootId: root.id,
      relativePath,
      itemId: relativePath,
      revision: 1,
      hash: null,
      type: relativePath.includes('.') ? 'FILE' : 'FOLDER',
    });
  const names = (folder: string) =>
    journal
      .children(root.id, folder)
      .map((file) => file.relativePath)
      .sort();
  expect(names('')).toEqual(['a', 'a0.txt', 'top.txt']);
  expect(names('a')).toEqual(['a/b.txt', 'a/c']);
  expect(names('a/c')).toEqual(['a/c/d.txt']);
  expect(names('é')).toEqual(['é/x.txt']);
});

async function settledFile(name: string) {
  const target = path.join(directory, name);
  await writeFile(target, name);
  const old = new Date(Date.now() - BACKUP_QUIET_MS - 5000);
  await utimes(target, old, old);
  journal.enqueue(root.id, name, 'upsert');
}
function backupApi(onRun: () => void = () => {}) {
  return new ApiClient(async (url, init) => {
    if (url === '/v1/backups/backup') return { root: { state: 'ACTIVE' } };
    if (url === '/v1/backups/backup/runs' && init?.method === 'POST') onRun();
    if (url.endsWith('/pending-restores')) return { items: [] };
    if (url.startsWith('/v1/drive/items/'))
      return { item: { id: url.split('/').at(-1), currentVersionId: 'v1', sizeBytes: 5 } };
    return {};
  });
}

const savedFile = (saved: string[]) => async (r: Root, job: LocalJob) => {
  if (job.relativePath === 'a-slow.bin')
    throw Object.assign(new Error('The request timed out.'), { name: 'TimeoutError' });
  saved.push(job.relativePath);
  journal.putFile({
    rootId: r.id,
    relativePath: job.relativePath,
    itemId: job.relativePath,
    revision: 1,
    hash: 'hash',
    type: 'FILE',
  });
};
/** Runs passes until the slow file has stopped one, whichever file came first. */
async function untilSlowStops(backups: FolderBackups, perform: ReturnType<typeof savedFile>) {
  for (let pass = 0; pass < 5; pass++) {
    const stopped = await backups
      .process(root, perform, () => false)
      .then(
        () => false,
        () => true,
      );
    if (stopped) return;
  }
  throw new Error('The slow file never stopped the run');
}

it('a file that keeps timing out with nothing more of it sent is failed after a good while, and the run goes on', async () => {
  await settledFile('a-slow.bin');
  await settledFile('b.txt');
  const saved: string[] = [];
  const perform = savedFile(saved);
  const backups = new FolderBackups(backupApi(), journal);
  const slow = () => journal.pendingJob(root.id, 'a-slow.bin', 'upsert')!;
  await untilSlowStops(backups, perform);
  // The first failures stop the run and are only counted: the file is not failed.
  expect(slow().attempts).toBe(0);
  expect(slow().payload.stuck).toMatchObject({ failures: 1, sent: 0 });
  // Four failures over more than half an hour, nothing more of the file sent: the next one
  // fails the file, and the run goes on to the rest.
  const job = slow();
  job.payload.stuck = { failures: 4, since: Date.now() - 31 * 60_000, sent: 0 };
  journal.saveJob(job);
  await backups.process(root, perform, () => false);
  expect(saved).toEqual(['b.txt']);
  expect(slow().attempts).toBe(1);
  expect(slow().error).toMatch(/timed out/);
  expect(slow().payload.stuck).toBeUndefined();
  expect(slow().payload.retryAfter).toBeGreaterThan(Date.now());
});

it('a slow upload that keeps sending parts is never failed for its timeouts', async () => {
  await settledFile('a-slow.bin');
  const backups = new FolderBackups(backupApi(), journal);
  const slow = () => journal.pendingJob(root.id, 'a-slow.bin', 'upsert')!;
  const job = slow();
  // Many failures long ago, but three parts sent since they were counted.
  job.payload.stuck = { failures: 40, since: Date.now() - 3 * 3600_000, sent: 2 };
  job.payload.upload = {
    operationId: 'op',
    parts: [1, 2, 3, 4, 5].map((partNumber) => ({ partNumber, etag: 'e' })),
  };
  journal.saveJob(job);
  await untilSlowStops(backups, savedFile([]));
  expect(slow().attempts).toBe(0);
  expect(slow().payload.stuck).toMatchObject({ failures: 1, sent: 5 });
  expect(slow().payload.upload.parts).toHaveLength(5);
});

it('a batch the server takes none of is not sent again at once for ever', async () => {
  for (const name of ['1.txt', '2.txt', '3.txt']) await settledFile(name);
  const backups = new FolderBackups(backupApi(), journal);
  let batches = 0;
  backups.batch = async (_root, jobs) => {
    batches++;
    return new Map(jobs.map((job) => [job.id, { notReached: true as const }]));
  };
  const error = await backups
    .process(
      root,
      async () => {},
      () => false,
    )
    .catch((e) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error.code).toBe('CONCURRENT_UPDATE');
  expect(batches).toBe(2);
});

it('a backup moved to a new place keeps what it knows about its files', async () => {
  journal.putFile({
    rootId: root.id,
    relativePath: 'a.txt',
    itemId: 'item',
    revision: 1,
    hash: 'hash',
    type: 'FILE',
    sizeBytes: 1,
    mtimeMs: 1,
  });
  const moved = path.join(directory, 'moved');
  await mkdir(moved);
  const engine = new TestEngine(api, journal, 'device', () => {});
  await engine.updateRoot({ ...root, localPath: moved });
  expect(journal.file(root.id, 'a.txt')?.hash).toBe('hash');
  await engine.stop();
});
