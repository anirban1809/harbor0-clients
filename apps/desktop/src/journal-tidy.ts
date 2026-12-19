import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import {
  CHANGE_HISTORY_MS,
  CHANGES_KEPT,
  CHANGES_TABLE,
  JOBS_INDEXES,
  WAL_SIZE_LIMIT,
} from './journal';

// Past this many old changes, keeping the recent ones in a new table is far quicker than
// deleting the old ones row by row.
const REBUILD_ABOVE = 100_000;
// A journal is compacted once this much of it is free space (64 MiB) and that is at least a
// quarter of the file; less is reused by new rows soon enough.
const COMPACT_ABOVE_BYTES = 64 * 1024 * 1024;
// Old changes deleted per commit when there are too few to rebuild the table.
const DELETE_BATCH = 10_000;

/** What the tidy is doing, for the window: one journal's step, of the journals being tidied. */
export type TidyStage = 'history' | 'indexes' | 'compacting';
export type TidyProgress = { stage: TidyStage; journal: number; journals: number };

export type TidyResult = {
  file: string;
  removedChanges: number;
  bytesBefore: number;
  bytesAfter: number;
  error?: string;
};

/**
 * The folder SQLite should write its scratch files in, or nothing to leave it be. On Mac and
 * Linux, SQLite puts the temporary files it needs for big statements and for compacting in
 * $SQLITE_TMPDIR, else $TMPDIR, else /var/tmp. That is often another disk than the journals' (a
 * Linux root disk apart from /home), and when that disk is full the tidy fails with "database or
 * disk is full" even with room beside the journal. A folder in the app's data folder keeps them on
 * the journals' own disk. Windows SQLite takes its temp folder from Windows and ignores
 * $SQLITE_TMPDIR, and a $SQLITE_TMPDIR someone set themselves is kept.
 */
export function sqliteTempFolder(
  userData: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === 'win32' || env.SQLITE_TMPDIR) return undefined;
  return path.join(userData, 'tmp');
}

/** The journals in an app data folder: the original one and one per extra account. */
export function journalFiles(directory: string): string[] {
  const files = [path.join(directory, 'harbor.sqlite')];
  const accounts = path.join(directory, 'accounts');
  if (existsSync(accounts))
    for (const name of readdirSync(accounts))
      if (/^[a-f0-9]{64}\.sqlite$/.test(name)) files.push(path.join(accounts, name));
  return files.filter((file) => existsSync(file));
}

function fileBytes(db: DatabaseSync) {
  const value = (pragma: string) =>
    Object.values(db.prepare(`PRAGMA ${pragma}`).get() as Record<string, number>)[0];
  return {
    pageSize: value('page_size'),
    pages: value('page_count'),
    free: value('freelist_count'),
  };
}

/**
 * Brings one journal back to a healthy size before the app opens it. Older versions pruned the
 * change history only when the app started, in one statement on the main thread, and never gave
 * space back, so a journal that ran for weeks could hold gigabytes of old history and a WAL file
 * as large. This removes old history, adds the index that lets the app prune it as it goes,
 * compacts the file when most of it is free space, and empties the WAL. It is slow on a large
 * journal, so it runs on a worker thread (see tidyJournals). Nothing the app needs is removed:
 * the history is kept for a week only to show recent activity.
 */
export function tidyJournalFile(
  file: string,
  {
    now = Date.now(),
    compactAboveBytes = COMPACT_ABOVE_BYTES,
    changesKept = CHANGES_KEPT,
    onStage = (_stage: TidyStage) => {},
  } = {},
): TidyResult {
  const db = new DatabaseSync(file);
  try {
    // Opening recovers a WAL left by a crash or a power cut; that happens here, not in the app.
    db.exec(
      `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=${WAL_SIZE_LIMIT};`,
    );
    // A large WAL is folded into the file and emptied first, so the work below has that space
    // to write in: a disk nearly filled by the WAL itself is the likeliest way for it to fail.
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Tried again at the end.
    }
    const before = fileBytes(db);
    let removedChanges = 0;
    const hasChanges = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='changes'")
      .get();
    if (hasChanges) {
      onStage('history');
      const cutoff = now - CHANGE_HISTORY_MS;
      // Finished changes are also kept only up to the newest `changesKept` (see CHANGES_KEPT):
      // those numbered above `keepAfter`.
      const newest = (
        db.prepare('SELECT MAX(rowid) AS value FROM changes').get() as {
          value: number | null;
        }
      ).value;
      const keepAfter = Math.max(0, (newest ?? 0) - changesKept);
      const OLD = '(synced_at < ? OR (synced_at IS NOT NULL AND rowid <= ?))';
      const old = (
        db.prepare(`SELECT COUNT(*) AS count FROM changes WHERE ${OLD}`).get(cutoff, keepAfter) as {
          count: number;
        }
      ).count;
      if (old > REBUILD_ABOVE) {
        // Keep the recent and open changes in a fresh table; the old one is dropped whole.
        db.exec('BEGIN');
        try {
          db.exec('ALTER TABLE changes RENAME TO changes_old');
          // Index names belong to the old table until it is dropped.
          for (const { name } of db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='changes_old' AND sql IS NOT NULL",
            )
            .all() as { name: string }[])
            db.exec(`DROP INDEX "${name}"`);
          db.exec(CHANGES_TABLE);
          db.prepare(
            'INSERT INTO changes SELECT * FROM changes_old WHERE synced_at IS NULL OR (synced_at >= ? AND rowid > ?) ORDER BY rowid',
          ).run(cutoff, keepAfter);
          db.exec('DROP TABLE changes_old');
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        removedChanges = old;
      } else {
        db.exec(CHANGES_TABLE);
        const remove = db.prepare(
          `DELETE FROM changes WHERE rowid IN (SELECT rowid FROM changes WHERE ${OLD} LIMIT ?)`,
        );
        for (;;) {
          const removed = Number(remove.run(cutoff, keepAfter, DELETE_BATCH).changes);
          removedChanges += removed;
          if (removed < DELETE_BATCH) break;
        }
      }
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get()) {
      // Built here rather than when the app opens the journal: with a long queue it takes a while.
      onStage('indexes');
      db.exec(JOBS_INDEXES);
      // Changes whose job is gone (an older version, a crash between statements) cannot finish.
      if (hasChanges)
        db.prepare(
          'UPDATE changes SET synced_at=? WHERE synced_at IS NULL AND job_id NOT IN (SELECT id FROM jobs)',
        ).run(now);
    }
    const freed = fileBytes(db);
    const freeBytes = freed.free * freed.pageSize;
    const autoVacuum = (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number })
      .auto_vacuum;
    if (freeBytes > compactAboveBytes && freed.free * 4 > freed.pages) {
      // Rewrites the file with only what is in use. Switching to incremental vacuum here lets
      // the app give space back a little at a time from now on (Journal.tidy).
      if (autoVacuum !== 2) db.exec('PRAGMA auto_vacuum=INCREMENTAL');
      onStage('compacting');
      try {
        db.exec('VACUUM');
      } catch {
        // Not enough room on the disk for the copy: the file stays as it is, still working.
      }
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const after = fileBytes(db);
    return {
      file,
      removedChanges,
      bytesBefore: before.pages * before.pageSize,
      bytesAfter: after.pages * after.pageSize,
    };
  } finally {
    db.close();
  }
}

/**
 * Tidies every journal in the app data folder on a worker thread, so the window stays responsive
 * however long it takes. Resolves once all are done; a journal that can't be tidied is left as
 * it is and reported in the results.
 */
export function tidyJournals(
  directory: string,
  script: string,
  onProgress: (progress: TidyProgress) => void = () => {},
): Promise<TidyResult[]> {
  const files = journalFiles(directory);
  if (!files.length) return Promise.resolve([]);
  return new Promise((resolve) => {
    const worker = new Worker(script, { workerData: { files } });
    let results: TidyResult[] = [];
    // Progress as it goes, then the results.
    worker.on('message', (message: TidyResult[] | TidyProgress) => {
      if (Array.isArray(message)) results = message;
      else onProgress(message);
    });
    worker.on('error', (error: Error) => {
      results = files.map((file) => ({
        file,
        removedChanges: 0,
        bytesBefore: 0,
        bytesAfter: 0,
        error: error.message,
      }));
    });
    worker.on('exit', () => resolve(results));
  });
}
