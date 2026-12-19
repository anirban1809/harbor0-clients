import { it, expect } from 'vitest';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { CHANGE_HISTORY_MS, Journal } from '../src/journal';
import { journalFiles, sqliteTempFolder, tidyJournalFile } from '../src/journal-tidy';
import { hashFile, readWithin } from '../src/transfers';
import { insidePrivateFolder, privatePath, setPrivateFolders } from '../src/paths';

const temp = () => mkdtemp(path.join(os.tmpdir(), 'harbor-tidy-'));
const DAY = 24 * 3600_000;

/** Adds `count` finished changes `age` ago, as weeks of rescans used to leave behind. */
function addChanges(journal: Journal, count: number, age: number, open = false) {
  const add = journal.db.prepare('INSERT INTO changes VALUES(?,?,?,?,?,?,?,?)');
  const at = Date.now() - age;
  journal.transaction(() => {
    for (let i = 0; i < count; i++)
      add.run(
        crypto.randomUUID(),
        crypto.randomUUID(),
        'root',
        `Empty/${i}`,
        'upsert',
        'scan',
        at,
        open ? null : at,
      );
  });
}
const changeCount = (journal: Journal) =>
  (journal.db.prepare('SELECT COUNT(*) AS count FROM changes').get() as { count: number }).count;

it('opening a journal leaves old history for the housekeeping instead of pruning it there', async () => {
  const dir = await temp();
  try {
    const file = path.join(dir, 'journal.sqlite');
    let journal = new Journal(file);
    addChanges(journal, 50, 30 * DAY);
    journal.close();
    journal = new Journal(file);
    expect(changeCount(journal)).toBe(50);
    // A little at a time: tidy removes at most its limit, and says more may be waiting.
    expect(journal.tidy(20)).toBeGreaterThanOrEqual(20);
    expect(changeCount(journal)).toBe(30);
    while (journal.tidy(20) >= 20);
    expect(changeCount(journal)).toBe(0);
    journal.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('housekeeping keeps recent history; changes whose job is gone are closed at startup', async () => {
  const dir = await temp();
  try {
    const file = path.join(dir, 'journal.sqlite');
    let journal = new Journal(file);
    addChanges(journal, 5, DAY);
    addChanges(journal, 3, DAY, true);
    const job = journal.enqueue('root', 'kept.txt', 'upsert');
    journal.tidy();
    expect(changeCount(journal)).toBe(9);
    const open = () =>
      (
        journal.db.prepare('SELECT job_id FROM changes WHERE synced_at IS NULL').all() as {
          job_id: string;
        }[]
      ).map((row) => row.job_id);
    // Looking for changes without a job reads every open change: left to the startup tidy.
    expect(open()).toHaveLength(4);
    journal.close();
    expect(tidyJournalFile(file).error).toBeUndefined();
    journal = new Journal(file);
    // The three without a job are closed; the queued file's change stays open.
    expect(open()).toEqual([job]);
    journal.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('prunes old history through an index, not by reading the whole ledger', async () => {
  const dir = await temp();
  try {
    const journal = new Journal(path.join(dir, 'journal.sqlite'));
    const plan = (sql: string) =>
      (journal.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
        .map((row) => row.detail)
        .join(' ');
    expect(plan('SELECT rowid FROM changes WHERE synced_at < 1 LIMIT 10')).toContain(
      'changes_synced',
    );
    expect(plan('SELECT rowid FROM changes WHERE synced_at IS NULL LIMIT 10')).toContain('INDEX');
    // The queue is paged in order from an index, never sorted afresh for each page.
    const page = plan(
      "SELECT * FROM jobs INDEXED BY jobs_queue WHERE (created_at,id) > (1,'') AND created_at <= 2 AND root_id IN ('a') ORDER BY created_at,id LIMIT 500",
    );
    expect(page).toContain('jobs_queue');
    expect(page).not.toContain('TEMP B-TREE');
    expect(
      plan('SELECT root_id, COUNT(*) FROM jobs WHERE attempts < 5 GROUP BY root_id'),
    ).toContain('COVERING INDEX jobs_attempts');
    // A renamed file's other half is found among the queued files of its size, not by reading
    // the whole queue.
    const sized = plan(
      "SELECT * FROM jobs INDEXED BY jobs_size WHERE root_id='a' AND kind='delete' AND COALESCE(json_extract(payload,'$.sizeBytes'),json_extract(payload,'$.entry.sizeBytes')) = 5",
    );
    expect(sized).toContain('jobs_size (root_id=? AND kind=? AND <expr>=?)');
    journal.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('moves abandoned uploads and sync receipts saved as single values into their tables', async () => {
  const dir = await temp();
  try {
    const file = path.join(dir, 'journal.sqlite');
    let journal = new Journal(file);
    journal.set('abandonedUploads', ['u1', 'u2']);
    journal.set('syncReceipts', { item: { rootId: 'root', relative: 'a.txt' } });
    journal.close();
    journal = new Journal(file);
    expect(journal.abandonedUploads().sort()).toEqual(['u1', 'u2']);
    expect(journal.receipts()).toEqual({ item: { rootId: 'root', relative: 'a.txt' } });
    expect(journal.get('abandonedUploads')).toBeUndefined();
    expect(journal.get('syncReceipts')).toBeUndefined();
    journal.uploadReleased('u1');
    journal.abandonUpload('u2');
    expect(journal.abandonedUploads()).toEqual(['u2']);
    journal.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('a repeated event for a queued file writes nothing new', async () => {
  const dir = await temp();
  try {
    const journal = new Journal(path.join(dir, 'journal.sqlite'));
    const entry = { type: 'FILE' as const, sizeBytes: 3, updatedAt: '2026-01-01T00:00:00.000Z' };
    const id = journal.enqueue('root', 'a.txt', 'upsert', entry);
    const before = journal.db.prepare('SELECT total_changes() AS n').get() as { n: number };
    journal.enqueue('root', 'a.txt', 'upsert', entry);
    const after = journal.db.prepare('SELECT total_changes() AS n').get() as { n: number };
    expect(after.n).toBe(before.n);
    // A new size is recorded, and a waiting retry is cleared.
    const job = journal.job(id)!;
    job.payload.retryAt = Date.now() + 60_000;
    journal.saveJob(job);
    journal.enqueue('root', 'a.txt', 'upsert', { ...entry, sizeBytes: 4 });
    expect(journal.job(id)!.payload).toEqual({ entry: { ...entry, sizeBytes: 4 } });
    journal.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('reads one folder’s records from the primary key', async () => {
  const dir = await temp();
  try {
    const journal = new Journal(path.join(dir, 'journal.sqlite'));
    for (const relativePath of ['a', 'a/b.txt', 'a/c/d.txt', 'a0.txt', 'ab/e.txt', 'b.txt'])
      journal.putFile({
        rootId: 'root',
        relativePath,
        itemId: relativePath,
        revision: 1,
        hash: null,
        type: 'FILE',
      });
    expect(journal.filesUnder('root', 'a').map((file) => file.relativePath)).toEqual([
      'a/b.txt',
      'a/c/d.txt',
    ]);
    expect(journal.filePaths('root', null, 4)).toEqual(['a', 'a/b.txt', 'a/c/d.txt', 'a0.txt']);
    expect(journal.filePaths('root', 'a0.txt', 4)).toEqual(['ab/e.txt', 'b.txt']);
    journal.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('tidying an overgrown journal keeps recent history and gives the space back', async () => {
  const dir = await temp();
  try {
    const file = path.join(dir, 'harbor.sqlite');
    const journal = new Journal(file);
    journal.root({
      id: 'root',
      localPath: dir,
      remoteId: 'remote',
      mode: 'backup',
      paused: false,
      excluded: [],
    });
    addChanges(journal, 150_000, 30 * DAY);
    addChanges(journal, 10, DAY);
    addChanges(journal, 2, DAY, true);
    journal.close();
    // As older versions left it: no index on synced_at, and pages of freed rows.
    const old = new DatabaseSync(file);
    old.exec('DROP INDEX changes_synced; PRAGMA auto_vacuum=NONE; VACUUM;');
    old.close();
    const before = (await stat(file)).size;

    const result = tidyJournalFile(file, { compactAboveBytes: 1024 * 1024 });
    expect(result.error).toBeUndefined();
    expect(result.removedChanges).toBe(150_000);
    expect(result.bytesAfter).toBeLessThan(result.bytesBefore / 4);
    expect((await stat(file)).size).toBeLessThan(before / 4);
    // The WAL is emptied.
    expect((await stat(file + '-wal').catch(() => ({ size: 0 }))).size).toBe(0);

    const reopened = new Journal(file);
    expect(changeCount(reopened)).toBe(12);
    // Changes without a job are closed.
    expect(
      (
        reopened.db.prepare('SELECT COUNT(*) AS n FROM changes WHERE synced_at IS NULL').get() as {
          n: number;
        }
      ).n,
    ).toBe(0);
    expect(reopened.roots().map((root) => root.id)).toEqual(['root']);
    // Indexes are back, and the file now gives space back as it goes.
    const indexes = (
      reopened.db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='changes'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        'changes_pending',
        'changes_job',
        'changes_detected',
        'changes_synced',
      ]),
    );
    expect(
      (reopened.db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
    ).toBe(2);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

it('tidying a small amount of old history deletes it in place', async () => {
  const dir = await temp();
  try {
    const file = path.join(dir, 'harbor.sqlite');
    const journal = new Journal(file);
    addChanges(journal, 500, CHANGE_HISTORY_MS + DAY);
    addChanges(journal, 5, DAY);
    journal.close();
    expect(tidyJournalFile(file).removedChanges).toBe(500);
    const reopened = new Journal(file);
    expect(changeCount(reopened)).toBe(5);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps only the newest finished changes, however recent, and every open one', async () => {
  const dir = await temp();
  try {
    const file = path.join(dir, 'harbor.sqlite');
    const journal = new Journal(file);
    // Open changes made first, then a burst of recent finished ones, as a folder that changes
    // all the time leaves: more than a million a day in one report.
    addChanges(journal, 10, DAY, true);
    addChanges(journal, 120_000, DAY);
    journal.close();
    const stages: string[] = [];
    const result = tidyJournalFile(file, {
      changesKept: 1000,
      compactAboveBytes: 0,
      onStage: (stage) => stages.push(stage),
    });
    expect(result.removedChanges).toBe(119_000);
    // Each step is said as it starts, for the window.
    expect(stages).toEqual(['history', 'indexes', 'compacting']);
    const reopened = new Journal(file);
    expect(changeCount(reopened)).toBe(1010);
    // The newest finished ones are the ones kept, in their order.
    const kept = reopened.db
      .prepare("SELECT relative_path AS path FROM changes WHERE kind='upsert' ORDER BY rowid")
      .all() as { path: string }[];
    expect(kept.slice(10, 12).map((row) => row.path)).toEqual(['Empty/119000', 'Empty/119001']);
    expect(kept.at(-1)?.path).toBe('Empty/119999');
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

it('the housekeeping keeps only the newest finished changes as the app runs', async () => {
  const dir = await temp();
  try {
    const journal = new Journal(path.join(dir, 'harbor.sqlite'));
    addChanges(journal, 5, DAY, true);
    addChanges(journal, 300, DAY);
    expect(journal.tidy(150, 100)).toBe(150);
    expect(journal.tidy(150, 100)).toBe(50);
    expect(journal.tidy(150, 100)).toBe(0);
    // The open ones stay, however old their numbers.
    expect(changeCount(journal)).toBe(105);
    expect(
      (
        journal.db
          .prepare('SELECT COUNT(*) AS count FROM changes WHERE synced_at IS NULL')
          .get() as {
          count: number;
        }
      ).count,
    ).toBe(5);
    journal.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('finds the original journal and one per extra account', async () => {
  const dir = await temp();
  try {
    expect(journalFiles(dir)).toEqual([]);
    new Journal(path.join(dir, 'harbor.sqlite')).close();
    const accounts = path.join(dir, 'accounts');
    await rm(accounts, { recursive: true, force: true });
    await import('node:fs/promises').then(({ mkdir }) => mkdir(accounts));
    const account = path.join(accounts, `${'a'.repeat(64)}.sqlite`);
    new Journal(account).close();
    await writeFile(path.join(accounts, 'notes.txt'), '');
    expect(journalFiles(dir)).toEqual([path.join(dir, 'harbor.sqlite'), account]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('never syncs or backs up harbor0’s own data inside a chosen folder', () => {
  const home = path.resolve('/home/al');
  setPrivateFolders([path.join(home, '.config', 'harbor0')]);
  try {
    expect(privatePath(home, '.config/harbor0/harbor.sqlite-wal')).toBe(true);
    expect(privatePath(home, '.config/harbor0')).toBe(true);
    expect(privatePath(home, '.config/harbor0-other/x')).toBe(false);
    expect(privatePath(home, 'Documents/a.txt')).toBe(false);
    expect(insidePrivateFolder(path.join(home, '.config', 'harbor0', 'accounts'))).toBeTruthy();
    expect(insidePrivateFolder(home)).toBeUndefined();
  } finally {
    setPrivateFolders([]);
  }
});

it('a read that never answers fails instead of waiting for ever', async () => {
  await expect(readWithin(new Promise(() => {}), 20)).rejects.toMatchObject({
    code: 'READ_STALLED',
    syscall: 'read',
  });
  expect(await readWithin(Promise.resolve(7), 20)).toBe(7);
  const dir = await temp();
  try {
    const file = path.join(dir, 'a.bin');
    await writeFile(file, Buffer.alloc(3 * 1024 * 1024 + 5, 1));
    // Same digest as before the change to reading by hand.
    const { createHash } = await import('node:crypto');
    const expected = createHash('sha256')
      .update(Buffer.alloc(3 * 1024 * 1024 + 5, 1))
      .digest('hex');
    expect(await hashFile(file)).toBe(expected);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps SQLite’s scratch files in the app’s data folder on Mac and Linux', () => {
  const data = path.join('/home/al/.config', 'harbor0');
  // Beside the journals, not in /var/tmp, which can be on a full root disk.
  expect(sqliteTempFolder(data, {}, 'linux')).toBe(path.join(data, 'tmp'));
  expect(sqliteTempFolder(data, { TMPDIR: '/var/tmp' }, 'darwin')).toBe(path.join(data, 'tmp'));
  // SQLite on Windows asks Windows for its temp folder, and a folder someone chose is kept.
  expect(sqliteTempFolder(data, {}, 'win32')).toBeUndefined();
  expect(sqliteTempFolder(data, { SQLITE_TMPDIR: '/scratch' }, 'linux')).toBeUndefined();
});
