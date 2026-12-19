import { GAVE_UP_ATTEMPTS } from './retry-policy';
import { DatabaseSync } from 'node:sqlite';
import type { Volume } from './volumes';
export type Root = {
  id: string;
  localPath: string;
  remoteId: string | null;
  mode: 'sync' | 'backup';
  backupId?: string;
  // Backup folders only: set while the local copy is being removed, is gone, or is coming back.
  archive?: 'pending' | 'removing' | 'archived' | 'restoring';
  archiveError?: string;
  paused: boolean;
  excluded: string[];
  cloudPath?: string;
  needsReconcile?: boolean;
  shareId?: string;
  sharedBy?: string;
  // The owner's display name when the folder was joined, for notices once access ends.
  sharedByName?: string;
  sharedSequence?: number;
  lastSyncedAt?: string;
  // Backup folders only: why the last run skipped files or failed; cleared by a clean run.
  lastBackupError?: string;
  // Backup folders only: the files waiting to be saved need more cloud storage than is free.
  // Files that fit still back up; set when a run starts or an upload is refused for storage.
  backupStorage?: { requiredBytes: number; availableBytes: number; files: number };
  // The removable or secondary drive the folder is on, recorded when it is first seen there.
  volume?: Volume;
  // On a network share, which is checked with time limits; kept while the share is away.
  network?: boolean;
};
export type LocalFile = {
  rootId: string;
  relativePath: string;
  itemId: string;
  revision: number;
  hash: string | null;
  type: 'FILE' | 'FOLDER';
  // The local file's size and modification time when it last matched the cloud copy, so a
  // scan can tell an untouched file from an edit without reading it.
  sizeBytes?: number;
  mtimeMs?: number;
};
/** One detected local change. It stays pending until the job carrying it has finished. */
export type ChangeRecord = {
  id: string;
  rootId: string;
  relativePath: string;
  kind: 'upsert' | 'delete';
  source: string;
  detectedAt: number;
  syncedAt: number | null;
};
export type ChangeSummary = {
  pending: number;
  lastDetectedAt: number | null;
  lastSyncedAt: number | null;
};
/** The change ledger and its indexes; tidyJournal rebuilds it when most of it is old. */
export const CHANGES_TABLE = `
 CREATE TABLE IF NOT EXISTS changes(id TEXT PRIMARY KEY,job_id TEXT NOT NULL,root_id TEXT NOT NULL,relative_path TEXT NOT NULL,kind TEXT NOT NULL,source TEXT NOT NULL,detected_at INTEGER NOT NULL,synced_at INTEGER);
 CREATE INDEX IF NOT EXISTS changes_pending ON changes(root_id,synced_at);
 CREATE INDEX IF NOT EXISTS changes_job ON changes(job_id);
 CREATE INDEX IF NOT EXISTS changes_detected ON changes(root_id,detected_at);
 CREATE INDEX IF NOT EXISTS changes_synced ON changes(synced_at);
`;
// The size of a queued job's file: a new or changed file's as it was seen, a deleted file's as
// its record had it when the deletion was queued. See jobsOfSize.
const JOB_SIZE =
  "COALESCE(json_extract(payload,'$.sizeBytes'),json_extract(payload,'$.entry.sizeBytes'))";
/**
 * Indexes the queue is read through; tidyJournal builds them on an older journal before it opens.
 * jobs_queue: the queue in order, a page at a time, without sorting it for every page.
 * jobs_attempts: how much is waiting in each folder, counted on every status update.
 */
export const JOBS_INDEXES = `
 CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(created_at,id,root_id);
 CREATE INDEX IF NOT EXISTS jobs_attempts ON jobs(root_id,attempts);
 CREATE INDEX IF NOT EXISTS jobs_size ON jobs(root_id,kind,${JOB_SIZE});
`;
// Finished changes are kept this long for diagnostics, then pruned.
export const CHANGE_HISTORY_MS = 7 * 24 * 3600_000;
// And no more than this many of them (about 40 MB), however recent: a folder that changes all
// the time once added over a million a day, and a week of those was gigabytes. Open changes,
// one per queued job, are always kept.
export const CHANGES_KEPT = 100_000;
// The WAL file is cut back to this size after a checkpoint (64 MiB).
export const WAL_SIZE_LIMIT = 64 * 1024 * 1024;
// Free pages left in the file for new rows before space is given back (about 16 MiB).
const FREE_PAGES_KEPT = 4096;
/** Every table and index of a journal. Also used by tidyJournal, which may run first. */
export const JOURNAL_SCHEMA = `
 CREATE TABLE IF NOT EXISTS schema_version(version INTEGER PRIMARY KEY); INSERT OR IGNORE INTO schema_version VALUES(1);
 CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS roots(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS files(root_id TEXT NOT NULL,relative_path TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(root_id,relative_path));
 CREATE INDEX IF NOT EXISTS files_item ON files(root_id,json_extract(data, '$.itemId'));
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,root_id TEXT NOT NULL,relative_path TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL DEFAULT '{}',attempts INTEGER NOT NULL DEFAULT 0,error TEXT,created_at INTEGER NOT NULL);
 ${CHANGES_TABLE}
 CREATE INDEX IF NOT EXISTS jobs_path ON jobs(root_id,relative_path,kind);
 CREATE INDEX IF NOT EXISTS jobs_kind ON jobs(root_id,kind);
 CREATE INDEX IF NOT EXISTS jobs_failed ON jobs(created_at,id) WHERE error IS NOT NULL;
 ${JOBS_INDEXES}
 CREATE INDEX IF NOT EXISTS files_type ON files(root_id,json_extract(data, '$.type'));
 CREATE TABLE IF NOT EXISTS abandoned_uploads(id TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS receipts(item_id TEXT PRIMARY KEY,data TEXT NOT NULL);
`;
export type LocalJob = {
  id: string;
  rootId: string;
  relativePath: string;
  kind: 'upsert' | 'delete';
  payload: Record<string, any>;
  attempts: number;
  error: string | null;
};
type JobRow = {
  id: string;
  root_id: string;
  relative_path: string;
  kind: 'upsert' | 'delete';
  payload: string;
  attempts: number;
  error: string | null;
};
const jobFromRow = (r: JobRow): LocalJob => ({
  id: r.id,
  rootId: r.root_id,
  relativePath: r.relative_path,
  kind: r.kind,
  payload: JSON.parse(r.payload),
  attempts: r.attempts,
  error: r.error,
});
// Pending items one folder lists; a folder with more shows the first of them.
const PENDING_CHILDREN = 5000;
// Failed jobs sent to the window; past this many it only needs to know there are failures.
const JOB_SUMMARY_FAILURES = 500;
export class Journal {
  db: DatabaseSync;
  private transactionDepth = 0;
  /**
   * Told of every file record saved (`present`) or removed, and of a folder's records all being
   * removed (path null), so what the engine keeps in memory about a folder's records stays right.
   */
  onFileChange?: (rootId: string, relativePath: string | null, present: boolean) => void;
  // See revision.
  private revisions = new Map<string, number>();
  /**
   * A number that grows whenever the app learns something changed in a folder: a file record
   * saved or removed, or a new change queued. The same number as last time means nothing the
   * app knows of has changed there since, so work that depends only on the folder's contents
   * (measuring its size on disk) need not be done again. Counted from when the app started.
   */
  revision(rootId: string) {
    return this.revisions.get(rootId) ?? 0;
  }
  private touched(rootId: string) {
    this.revisions.set(rootId, this.revision(rootId) + 1);
  }
  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    // NORMAL is safe with WAL: a power cut can lose the last commits but never corrupts the file,
    // and it saves a disk flush on every commit. The WAL file is cut back to a small size after
    // each checkpoint instead of staying as large as the biggest write ever made.
    // auto_vacuum only takes effect on a new, empty file; older ones are converted by tidyJournal.
    this.db
      .exec(`PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
 PRAGMA journal_size_limit=${WAL_SIZE_LIMIT}; PRAGMA foreign_keys=ON;
 ${JOURNAL_SCHEMA}`);
    this.moveSettingsToTables();
  }
  /**
   * Older versions kept abandoned uploads and sync receipts as one JSON value each, rewritten
   * whole on every change. They now have tables; anything saved the old way is moved over once.
   */
  private moveSettingsToTables() {
    const abandoned = this.get<string[]>('abandonedUploads');
    const receipts = this.get<Record<string, unknown>>('syncReceipts');
    if (!abandoned && !receipts) return;
    this.transaction(() => {
      const addUpload = this.db.prepare('INSERT OR IGNORE INTO abandoned_uploads(id) VALUES(?)');
      for (const id of abandoned ?? []) addUpload.run(id);
      const addReceipt = this.db.prepare(
        'INSERT OR REPLACE INTO receipts(item_id,data) VALUES(?,?)',
      );
      for (const [id, receipt] of Object.entries(receipts ?? {}))
        addReceipt.run(id, JSON.stringify(receipt));
      this.db
        .prepare("DELETE FROM settings WHERE key IN ('abandonedUploads','syncReceipts')")
        .run();
    });
  }
  /**
   * A little housekeeping, safe to run often: removes up to `limit` finished changes older than
   * the history kept, or beyond the newest `kept`, and gives back some free space. Each step reads an index, so it costs about
   * the same however large the journal is. Returns how many rows it changed; with `limit` of
   * them, more may be waiting.
   */
  tidy(limit = 2000, kept = CHANGES_KEPT): number {
    const now = Date.now();
    // Changes whose job is gone are closed once, when the app starts (tidyJournal): finding
    // them means looking at every open change, too slow to repeat here with a long queue, and
    // none are made while the app runs, since a job and its change are saved together.
    let changed = Number(
      this.db
        .prepare(
          'DELETE FROM changes WHERE rowid IN (SELECT rowid FROM changes WHERE synced_at < ? LIMIT ?)',
        )
        .run(now - CHANGE_HISTORY_MS, limit).changes,
    );
    // Changes are numbered in the order they were made, so the newest `kept` are the last
    // numbers; the oldest finished ones are found from the start of the table.
    const newest = (
      this.db.prepare('SELECT MAX(rowid) AS value FROM changes').get() as {
        value: number | null;
      }
    ).value;
    if (newest !== null && newest > kept && changed < limit)
      changed += Number(
        this.db
          .prepare(
            'DELETE FROM changes WHERE rowid IN (SELECT rowid FROM changes WHERE rowid <= ? AND synced_at IS NOT NULL LIMIT ?)',
          )
          .run(newest - kept, limit - changed).changes,
      );
    const free = (this.db.prepare('PRAGMA freelist_count').get() as { freelist_count: number })
      .freelist_count;
    if (free > FREE_PAGES_KEPT) {
      // Only gives space back in a journal with incremental vacuum; a no-op otherwise.
      this.db.exec(`PRAGMA incremental_vacuum(${Math.min(free - FREE_PAGES_KEPT, limit)})`);
      changed++;
    }
    return changed;
  }
  get<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as
      { value: string } | undefined;
    return row ? JSON.parse(row.value) : undefined;
  }
  set(key: string, value: unknown) {
    this.db
      .prepare(
        'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(key, JSON.stringify(value));
  }
  devicePublicId(): string {
    let id = this.get<string>('publicId');
    if (!id) {
      id = crypto.randomUUID();
      this.set('publicId', id);
    }
    return id;
  }
  roots(): Root[] {
    return (this.db.prepare('SELECT data FROM roots').all() as { data: string }[]).map((r) =>
      JSON.parse(r.data),
    );
  }
  root(root: Root) {
    this.db
      .prepare(
        'INSERT INTO roots(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
      )
      .run(root.id, JSON.stringify(root));
  }
  removeRoot(id: string) {
    // This removes only local bookkeeping. Neither copy of the files is deleted.
    this.transaction(() => {
      this.resetRootFiles(id);
      this.db.prepare('DELETE FROM roots WHERE id=?').run(id);
    });
  }
  resetRootFiles(id: string) {
    this.transaction(() => {
      this.abandonJobs(id);
      this.db.prepare('DELETE FROM jobs WHERE root_id=?').run(id);
      this.db.prepare('DELETE FROM changes WHERE root_id=?').run(id);
      this.db.prepare('DELETE FROM files WHERE root_id=?').run(id);
    });
    this.touched(id);
    this.onFileChange?.(id, null, false);
  }
  file(rootId: string, relativePath: string): LocalFile | undefined {
    const row = this.db
      .prepare('SELECT data FROM files WHERE root_id=? AND relative_path=?')
      .get(rootId, relativePath) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  fileByItem(rootId: string, itemId: string): LocalFile | undefined {
    const row = this.db
      .prepare("SELECT data FROM files WHERE root_id=? AND json_extract(data, '$.itemId')=?")
      .get(rootId, itemId) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  /** Work waiting, leaving out files harbor0 stopped retrying (see retry-policy). */
  jobCount(): number {
    return (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM jobs WHERE attempts < ?')
        .get(GAVE_UP_ATTEMPTS) as { count: number }
    ).count;
  }
  /**
   * Queued uploads seen from one folder (`prefix` is '' or ends in '/'): the jobs directly in it,
   * and one job from each subfolder holding more. A folder shows its pending children this way
   * without reading a queue that can hold hundreds of thousands of files.
   */
  pendingChildren(rootId: string, prefix: string): { direct: string[]; deeper: string[] } {
    const length = [...prefix].length;
    const under = `SELECT id, relative_path, instr(substr(relative_path, ? + 1), '/') AS slash
      FROM jobs WHERE root_id = ? AND kind = 'upsert' AND substr(relative_path, 1, ?) = ?`;
    const args = [length, rootId, length, prefix];
    const direct = this.db
      .prepare(`SELECT id FROM (${under}) WHERE slash = 0 LIMIT ?`)
      .all(...args, PENDING_CHILDREN) as { id: string }[];
    const deeper = this.db
      .prepare(
        `SELECT MIN(id) AS id FROM (${under}) WHERE slash > 0
         GROUP BY substr(relative_path, 1, ? + slash - 1) LIMIT ?`,
      )
      .all(...args, length, PENDING_CHILDREN) as { id: string }[];
    return { direct: direct.map((row) => row.id), deeper: deeper.map((row) => row.id) };
  }
  /** Paths with a job queued in one folder, without reading the jobs themselves. */
  pendingPaths(rootId: string): Set<string> {
    const rows = this.db.prepare('SELECT relative_path FROM jobs WHERE root_id=?').all(rootId) as {
      relative_path: string;
    }[];
    return new Set(rows.map((row) => row.relative_path));
  }
  pendingCount(rootId: string): number {
    return (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM jobs WHERE root_id=? AND attempts < ?')
        .get(rootId, GAVE_UP_ATTEMPTS) as {
        count: number;
      }
    ).count;
  }
  jobCounts(): Map<string, number> {
    const rows = this.db
      .prepare(
        'SELECT root_id AS rootId, COUNT(*) AS count FROM jobs WHERE attempts < ? GROUP BY root_id',
      )
      .all(GAVE_UP_ATTEMPTS) as { rootId: string; count: number }[];
    return new Map(rows.map((row) => [row.rootId, row.count]));
  }
  files(rootId: string): LocalFile[] {
    return (
      this.db.prepare('SELECT data FROM files WHERE root_id=?').all(rootId) as { data: string }[]
    ).map((r) => JSON.parse(r.data));
  }
  /**
   * The synced items directly inside `folder`, a relative path ('' for the top of the root).
   * Read from the primary key (see filesUnder), so only that folder's own records are looked at.
   */
  children(rootId: string, folder: string): LocalFile[] {
    const rows = folder
      ? this.db
          .prepare(
            "SELECT data FROM files WHERE root_id=? AND relative_path >= ? AND relative_path < ? AND instr(substr(relative_path, ?), '/') = 0",
          )
          .all(rootId, folder + '/', folder + '0', [...folder].length + 2)
      : this.db
          .prepare("SELECT data FROM files WHERE root_id=? AND instr(relative_path, '/') = 0")
          .all(rootId);
    return (rows as { data: string }[]).map((row) => JSON.parse(row.data));
  }
  /**
   * Everything recorded inside one folder, at any depth, read from the primary key: '/' sorts
   * just before '0', so the paths under 'a' are those from 'a/' up to 'a0'.
   */
  filesUnder(rootId: string, folder: string): LocalFile[] {
    return (
      this.db
        .prepare(
          'SELECT data FROM files WHERE root_id=? AND relative_path >= ? AND relative_path < ?',
        )
        .all(rootId, folder + '/', folder + '0') as { data: string }[]
    ).map((row) => JSON.parse(row.data));
  }
  /**
   * The recorded paths of one folder a page at a time, in path order after `after`. Paths only,
   * so a large folder is gone through without parsing every record.
   */
  filePaths(rootId: string, after: string | null, limit: number): string[] {
    return (
      this.db
        .prepare(
          'SELECT relative_path FROM files WHERE root_id=? AND relative_path > ? ORDER BY relative_path LIMIT ?',
        )
        .all(rootId, after ?? '', limit) as { relative_path: string }[]
    ).map((row) => row.relative_path);
  }
  folders(rootId: string): LocalFile[] {
    return (
      this.db
        .prepare("SELECT data FROM files WHERE root_id=? AND json_extract(data, '$.type')='FOLDER'")
        .all(rootId) as { data: string }[]
    ).map((row) => JSON.parse(row.data));
  }
  fileCounts(rootId: string): { fileCount: number; folderCount: number } {
    // Counted from the files_type index, so no row's JSON is read.
    const count = (type: string) =>
      (
        this.db
          .prepare(
            "SELECT COUNT(*) AS count FROM files WHERE root_id = ? AND json_extract(data, '$.type') = ?",
          )
          .get(rootId, type) as { count: number }
      ).count;
    return { fileCount: count('FILE'), folderCount: count('FOLDER') };
  }
  putFile(file: LocalFile) {
    this.db
      .prepare(
        'INSERT INTO files(root_id,relative_path,data) VALUES(?,?,?) ON CONFLICT(root_id,relative_path) DO UPDATE SET data=excluded.data',
      )
      .run(file.rootId, file.relativePath, JSON.stringify(file));
    this.touched(file.rootId);
    this.onFileChange?.(file.rootId, file.relativePath, true);
  }
  deleteFile(rootId: string, relativePath: string) {
    this.db
      .prepare('DELETE FROM files WHERE root_id=? AND relative_path=?')
      .run(rootId, relativePath);
    this.touched(rootId);
    this.onFileChange?.(rootId, relativePath, false);
  }
  enqueue(
    rootId: string,
    relativePath: string,
    kind: 'upsert' | 'delete',
    entry?: { type: 'FILE' | 'FOLDER'; sizeBytes: number; updatedAt: string },
    source = 'local',
  ): string {
    // One commit for the whole change: each commit is a disk write of its own.
    return this.transaction(() => this.enqueueNow(rootId, relativePath, kind, entry, source));
  }
  private enqueueNow(
    rootId: string,
    relativePath: string,
    kind: 'upsert' | 'delete',
    entry: { type: 'FILE' | 'FOLDER'; sizeBytes: number; updatedAt: string } | undefined,
    source: string,
  ): string {
    const existing = this.db
      .prepare('SELECT id, payload FROM jobs WHERE root_id=? AND relative_path=? AND kind=?')
      .get(rootId, relativePath, kind);
    const jobId = (existing?.id as string | undefined) ?? crypto.randomUUID();
    // Repeated events for a change that is still waiting are the same change.
    const open = this.db
      .prepare('SELECT 1 FROM changes WHERE job_id=? AND synced_at IS NULL')
      .get(jobId);
    if (!open)
      this.db
        .prepare(
          'INSERT INTO changes(id,job_id,root_id,relative_path,kind,source,detected_at) VALUES(?,?,?,?,?,?,?)',
        )
        .run(crypto.randomUUID(), jobId, rootId, relativePath, kind, source, Date.now());
    // A deleted file's size, kept with its job so a rename is matched by size (see jobsOfSize).
    const deleted =
      kind === 'delete'
        ? (this.db
            .prepare(
              "SELECT json_extract(data,'$.sizeBytes') AS size FROM files WHERE root_id=? AND relative_path=? AND json_extract(data,'$.type')='FILE'",
            )
            .get(rootId, relativePath) as { size: number | null } | undefined)
        : undefined;
    const sizeBytes = deleted?.size ?? undefined;
    if (existing) {
      const payload = JSON.parse(existing.payload as string);
      // A fresh local change retries immediately instead of waiting out an earlier failure.
      let changed = payload.retryAt !== undefined;
      delete payload.retryAt;
      if (kind === 'delete' && payload.sizeBytes !== sizeBytes) {
        payload.sizeBytes = sizeBytes;
        changed = true;
      }
      if (entry && JSON.stringify(payload.entry) !== JSON.stringify(entry)) {
        payload.entry = entry;
        changed = true;
      }
      // A repeated event with nothing new, such as a rescan of a queued file, writes nothing.
      if (changed) {
        this.db
          .prepare('UPDATE jobs SET payload=? WHERE id=?')
          .run(JSON.stringify(payload), existing.id as string);
        this.touched(rootId);
      }
      return jobId;
    }
    this.touched(rootId);
    this.db
      .prepare(
        'INSERT INTO jobs(id,root_id,relative_path,kind,created_at,payload) VALUES(?,?,?,?,?,?)',
      )
      .run(jobId, rootId, relativePath, kind, Date.now(), JSON.stringify({ entry, sizeBytes }));
    return jobId;
  }
  /**
   * A folder's queued jobs of one kind whose file has this size, and those whose size isn't
   * known, in queue order. A renamed or moved file is a deletion and a new file of the same
   * size: looking only at those, through the jobs_size index, costs the same however long the
   * queue is. Comparing every new file with every queued deletion took hours for a moved folder.
   */
  jobsOfSize(rootId: string, kind: 'upsert' | 'delete', sizeBytes: number): LocalJob[] {
    const some = (where: string, ...values: number[]) =>
      this.db
        .prepare(
          `SELECT * FROM jobs INDEXED BY jobs_size WHERE root_id=? AND kind=? AND ${JOB_SIZE} ${where}`,
        )
        .all(rootId, kind, ...values) as (JobRow & { created_at: number })[];
    return [...some('= ?', sizeBytes), ...some('IS NULL')]
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))
      .map(jobFromRow);
  }
  /** Every queued job, or one folder's. Reads and parses them all, so not once per file. */
  jobs(rootId?: string): LocalJob[] {
    const rows = (
      rootId === undefined
        ? this.db.prepare('SELECT * FROM jobs ORDER BY created_at,id').all()
        : this.db.prepare('SELECT * FROM jobs WHERE root_id=? ORDER BY created_at,id').all(rootId)
    ) as JobRow[];
    return rows.map(jobFromRow);
  }
  /** One folder's queued uploads or deletions. */
  jobsOfKind(rootId: string, kind: 'upsert' | 'delete'): LocalJob[] {
    return (
      this.db
        .prepare('SELECT * FROM jobs WHERE root_id=? AND kind=? ORDER BY created_at,id')
        .all(rootId, kind) as JobRow[]
    ).map(jobFromRow);
  }
  /**
   * The queued jobs of some folders a page at a time, in queue order, starting after `after` and
   * leaving out jobs queued after `before`. Reading a large queue whole costs hundreds of
   * megabytes; a page costs little, and later pages see changes made meanwhile.
   */
  jobsPage(
    rootIds: string[],
    after: { createdAt: number; id: string } | null,
    before: number,
    limit: number,
  ): { jobs: LocalJob[]; last: { createdAt: number; id: string } | null } {
    if (!rootIds.length) return { jobs: [], last: null };
    const rows = this.db
      .prepare(
        // Written so the jobs_queue index gives the order: each page starts where the last
        // ended instead of sorting the whole queue again.
        // Named, because without statistics SQLite would rather take one folder's jobs and sort.
        `SELECT * FROM jobs INDEXED BY jobs_queue WHERE (created_at,id) > (?,?) AND created_at <= ?
           AND root_id IN (${rootIds.map(() => '?').join(',')})
         ORDER BY created_at,id LIMIT ?`,
      )
      .all(after?.createdAt ?? -1, after?.id ?? '', before, ...rootIds, limit) as (JobRow & {
      created_at: number;
    })[];
    const end = rows.at(-1);
    return {
      jobs: rows.map(jobFromRow),
      last: end ? { createdAt: end.created_at, id: end.id } : null,
    };
  }
  job(id: string): LocalJob | undefined {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as JobRow | undefined;
    return row && jobFromRow(row);
  }
  /** The queued job for one path, if there is one. */
  pendingJob(
    rootId: string,
    relativePath: string,
    kind: 'upsert' | 'delete',
  ): LocalJob | undefined {
    const row = this.db
      .prepare('SELECT * FROM jobs WHERE root_id=? AND relative_path=? AND kind=?')
      .get(rootId, relativePath, kind) as JobRow | undefined;
    return row && jobFromRow(row);
  }
  /**
   * What the window shows of the queue: one job per folder with work waiting, so it can tell the
   * folder is busy, plus the failed ones. A folder can queue over a hundred thousand files, far
   * too many to send on every progress update.
   */
  jobSummary(): Omit<LocalJob, 'payload'>[] {
    const columns = 'id, root_id, relative_path, kind, attempts, error';
    const first = this.db.prepare(`SELECT ${columns} FROM jobs WHERE root_id=? LIMIT 1`);
    const rows = [
      // Read from the jobs_failed index.
      ...(this.db
        .prepare(
          `SELECT ${columns} FROM jobs WHERE error IS NOT NULL ORDER BY created_at,id LIMIT ?`,
        )
        .all(JOB_SUMMARY_FAILURES) as JobRow[]),
      ...(this.db.prepare('SELECT id FROM roots').all() as { id: string }[])
        .map(({ id }) => first.get(id) as JobRow | undefined)
        .filter((row): row is JobRow => !!row),
    ];
    const seen = new Set<string>();
    return rows
      .filter((r) => !seen.has(r.id) && !!seen.add(r.id))
      .map((r) => ({
        id: r.id,
        rootId: r.root_id,
        relativePath: r.relative_path,
        kind: r.kind,
        attempts: r.attempts,
        error: r.error,
      }));
  }
  /** Runs synchronous writes as one commit, which is far faster than one commit each. */
  transaction<T>(work: () => T): T {
    if (this.transactionDepth) return work();
    this.db.exec('BEGIN');
    this.transactionDepth++;
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.transactionDepth--;
    }
  }
  saveJob(job: LocalJob) {
    this.db
      .prepare('UPDATE jobs SET payload=?,attempts=?,error=? WHERE id=?')
      .run(JSON.stringify(job.payload), job.attempts, job.error, job.id);
  }
  /**
   * Uploads that will never complete because their file was deleted, replaced or is no longer
   * synced. The server holds their size as reserved storage until each is cancelled.
   */
  abandonedUploads(): string[] {
    return (this.db.prepare('SELECT id FROM abandoned_uploads').all() as { id: string }[]).map(
      (row) => row.id,
    );
  }
  abandonUpload(uploadId: string | undefined) {
    if (uploadId)
      this.db.prepare('INSERT OR IGNORE INTO abandoned_uploads(id) VALUES(?)').run(uploadId);
  }
  uploadReleased(uploadId: string) {
    this.db.prepare('DELETE FROM abandoned_uploads WHERE id=?').run(uploadId);
  }
  private abandonJobs(rootId: string) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO abandoned_uploads(id)
         SELECT json_extract(payload, '$.upload.uploadId') FROM jobs
         WHERE root_id=? AND json_extract(payload, '$.upload.uploadId') IS NOT NULL`,
      )
      .run(rootId);
  }
  /** Ends a job that did not complete, releasing any upload it had started. */
  drop(id: string) {
    this.transaction(() => {
      const row = this.db.prepare('SELECT payload FROM jobs WHERE id=?').get(id) as
        { payload: string } | undefined;
      if (row) this.abandonUpload(JSON.parse(row.payload).upload?.uploadId);
      this.finish(id);
    });
  }
  finish(id: string) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM jobs WHERE id=?').run(id);
      this.db
        .prepare('UPDATE changes SET synced_at=? WHERE job_id=? AND synced_at IS NULL')
        .run(Date.now(), id);
    });
  }
  /** Sync copies waiting for the server to confirm them, by drive item; see SyncReceipts. */
  receipts<T>(): Record<string, T> {
    // In the order they were queued: a receipt put back after failing goes last.
    const rows = this.db.prepare('SELECT item_id, data FROM receipts ORDER BY rowid').all() as {
      item_id: string;
      data: string;
    }[];
    return Object.fromEntries(rows.map((row) => [row.item_id, JSON.parse(row.data) as T]));
  }
  receipt<T>(itemId: string): T | undefined {
    const row = this.db.prepare('SELECT data FROM receipts WHERE item_id=?').get(itemId) as
      { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  putReceipt(itemId: string, receipt: unknown) {
    this.db
      .prepare('INSERT OR REPLACE INTO receipts(item_id,data) VALUES(?,?)')
      .run(itemId, JSON.stringify(receipt));
  }
  removeReceipt(itemId: string) {
    this.db.prepare('DELETE FROM receipts WHERE item_id=?').run(itemId);
  }
  changeSummaries(): Map<string, ChangeSummary> {
    // Folder by folder, each answered from an index: totalling the whole ledger on every status
    // update cost tens of milliseconds once a folder queued a few hundred thousand files.
    const summaries = new Map<string, ChangeSummary>();
    const value = (sql: string, rootId: string) =>
      (this.db.prepare(sql).get(rootId) as { value: number | null }).value;
    for (const { id } of this.db.prepare('SELECT id FROM roots').all() as { id: string }[]) {
      const lastDetectedAt = value(
        'SELECT MAX(detected_at) AS value FROM changes WHERE root_id=?',
        id,
      );
      if (lastDetectedAt === null) continue;
      summaries.set(id, {
        pending:
          value(
            'SELECT COUNT(*) AS value FROM changes WHERE root_id=? AND synced_at IS NULL',
            id,
          ) ?? 0,
        lastDetectedAt,
        lastSyncedAt: value('SELECT MAX(synced_at) AS value FROM changes WHERE root_id=?', id),
      });
    }
    return summaries;
  }
  changes(rootId: string, limit = 100): ChangeRecord[] {
    return (
      this.db
        .prepare(
          `SELECT id, root_id AS rootId, relative_path AS relativePath, kind, source,
                  detected_at AS detectedAt, synced_at AS syncedAt
           FROM changes WHERE root_id=? ORDER BY detected_at DESC LIMIT ?`,
        )
        .all(rootId, limit) as ChangeRecord[]
    ).map((row) => ({ ...row }));
  }
  close() {
    this.db.close();
  }
}
