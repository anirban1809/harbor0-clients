import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ApiError } from '@harbor/api-client';
import type { DavDrive, DavEntry } from './drive-dav';

/**
 * The tools AI apps use on My Drive through the MCP server. They work on the same drive the
 * local WebDAV server serves: names arrive decrypted and file contents are decrypted as they're
 * read, so encrypted and unencrypted accounts behave the same here.
 */

/** Text read in one call, at most; longer files are read in parts. */
export const TEXT_LIMIT = 1_000_000;
const TEXT_DEFAULT = 200_000;
/** Images returned to the AI app as images, at most. */
export const IMAGE_LIMIT = 5 * 1024 * 1024;
const LIST_DEFAULT = 200;
const LIST_MAX = 1000;
/** How long a folder listing is reused while resolving paths; changes made here clear it. */
const LISTING_TTL_MS = 5_000;
/** A search stops after this long or this many folders, and says it may have missed some. */
const SEARCH_BUDGET_MS = 20_000;
const SEARCH_FOLDERS_MAX = 2_000;
const READ_CHUNK = 8 * 1024 * 1024;

const TEXT_TYPES =
  /^(text\/|application\/(json|xml|javascript|x-javascript|typescript|x-sh|x-yaml|yaml|toml|sql|csv|x-ndjson|ld\+json|xhtml\+xml|x-tex|rtf)$)/;
const TEXT_EXTENSIONS = new Set(
  (
    'txt md markdown csv tsv json jsonl ndjson xml yaml yml toml ini cfg conf env log html htm css ' +
    'js mjs cjs jsx ts tsx py rb go rs java kt kts swift c h cc cpp hpp cs php sh bash zsh fish ps1 ' +
    'bat sql r lua pl scala dart vue svelte tex bib rst adoc org srt vtt ics vcf gitignore properties'
  ).split(' '),
);
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** A failure the AI app should see as it is. */
export class ToolError extends Error {}

export type ToolActivity = {
  tool: string;
  path?: string;
  ok: boolean;
  message?: string;
  at: string;
};

export type DriveToolsOptions = {
  drive: DavDrive;
  /** Where text written by the AI app waits while it uploads. */
  tempDir: string;
  /** Each tool call, for the app's activity list. */
  onActivity?: (activity: ToolActivity) => void;
  /** Something was changed through these tools, so other views read the drive again. */
  onChanged?: () => void;
  listingTtlMs?: number;
  searchBudgetMs?: number;
};

/** `/A/B/c.txt`, `A/B/c.txt` and `/A/B/c.txt/` are the same path; `/` is the top of My Drive. */
export function pathSegments(value: string) {
  const segments = value
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  if (segments.includes('..')) throw new ToolError('Paths can’t contain "..".');
  return segments;
}
const joinPath = (segments: string[]) => '/' + segments.join('/');

export function isTextFile(entry: Pick<DavEntry, 'name' | 'mimeType'>) {
  if (TEXT_TYPES.test(entry.mimeType.toLowerCase())) return true;
  const name = entry.name.toLowerCase();
  const dot = name.lastIndexOf('.');
  return TEXT_EXTENSIONS.has(dot >= 0 ? name.slice(dot + 1) : name.replace(/^\./, ''));
}

const describeEntry = (entry: DavEntry, at: string) => ({
  path: at,
  name: entry.name,
  type: entry.folder ? 'folder' : 'file',
  ...(entry.folder ? {} : { sizeBytes: entry.size, mimeType: entry.mimeType || undefined }),
  modified: entry.modified,
  created: entry.created,
  ...(entry.encrypted ? { endToEndEncrypted: true } : {}),
  id: entry.id,
});

/** Turns any failure into words the AI app can act on. */
export function explainError(error: unknown) {
  if (error instanceof ToolError) return error.message;
  if (error instanceof ApiError) {
    if (error.code === 'E2EE_LOCKED' || error.status === 423)
      return 'harbor0 is locked on this computer. Unlock it in the harbor0 app, then try again.';
    if (error.code === 'SESSION_ENDED' || error.status === 401)
      return 'The harbor0 app is signed out. Sign in to the harbor0 app, then try again.';
    if (error.status === 429)
      return 'harbor0 is getting too many requests. Wait a minute, then try again.';
    if (error.code === 'REVISION_CONFLICT' || error.code === 'CONCURRENT_UPDATE')
      return 'The item changed while this was running. Try again.';
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** My Drive by path, for the MCP tools. */
export class DriveTools {
  private listings = new Map<string, { entries: Promise<DavEntry[]>; at: number }>();
  constructor(private options: DriveToolsOptions) {}

  private get drive() {
    return this.options.drive;
  }

  /** Reads listings again; after a change here, or when the app says the drive changed. */
  forget() {
    this.listings.clear();
  }

  private list(folderId: string | null) {
    const key = folderId ?? '';
    const cached = this.listings.get(key);
    const ttl = this.options.listingTtlMs ?? LISTING_TTL_MS;
    if (cached && Date.now() - cached.at < ttl) return cached.entries;
    const entries = this.drive.list(folderId);
    this.listings.set(key, { entries, at: Date.now() });
    entries.catch(() => this.listings.delete(key));
    return entries;
  }

  /** The entry called `name` in a listing: the exact name first, then one that differs only in case. */
  private static find(entries: DavEntry[], name: string) {
    const exact = entries.find((entry) => entry.name === name);
    if (exact) return exact;
    const lower = name.toLowerCase();
    const matches = entries.filter((entry) => entry.name.toLowerCase() === lower);
    return matches.length === 1 ? matches[0] : undefined;
  }

  /**
   * The folder at `segments` (`null` is the top of My Drive) and its path as stored, which can
   * differ in case from the one asked for.
   */
  async folder(segments: string[], create = false) {
    let id: string | null = null;
    const names: string[] = [];
    for (const name of segments) {
      const found = DriveTools.find(await this.list(id), name);
      if (found && !found.folder)
        throw new ToolError(`${joinPath([...names, found.name])} is a file, not a folder.`);
      if (found) {
        id = found.id;
        names.push(found.name);
        continue;
      }
      if (!create) throw new ToolError(`No folder at ${joinPath([...names, name])}.`);
      id = (await this.drive.mkdir(id, name)).id;
      names.push(name);
      this.forget();
    }
    return { id, names };
  }

  /** The item at `value`, and the folder it is in. */
  async item(value: string) {
    const segments = pathSegments(value);
    if (!segments.length) throw new ToolError('That is the top of My Drive, not an item.');
    const { id: parentId, names } = await this.folder(segments.slice(0, -1));
    const entry = DriveTools.find(await this.list(parentId), segments.at(-1)!);
    if (!entry) throw new ToolError(`Nothing at ${joinPath([...names, segments.at(-1)!])}.`);
    return { entry, parentId, segments: [...names, entry.name] };
  }

  private async file(value: string) {
    const found = await this.item(value);
    if (found.entry.folder) throw new ToolError(`${joinPath(found.segments)} is a folder.`);
    return found;
  }

  private changed() {
    this.forget();
    this.options.onChanged?.();
  }

  // Reading

  async listFolder(value: string, offset = 0, limit = LIST_DEFAULT) {
    const { id, names: segments } = await this.folder(pathSegments(value));
    const entries = (await this.list(id)).toSorted(
      (a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name),
    );
    const page = entries.slice(offset, offset + limit);
    return {
      path: joinPath(segments),
      total: entries.length,
      items: page.map((entry) => describeEntry(entry, joinPath([...segments, entry.name]))),
      ...(offset + page.length < entries.length ? { nextOffset: offset + page.length } : {}),
    };
  }

  async info(value: string) {
    if (!pathSegments(value).length) {
      const usage = await this.drive.quota?.();
      return { path: '/', name: 'My Drive', type: 'folder', ...(usage ?? {}) };
    }
    const { entry, segments } = await this.item(value);
    return describeEntry(entry, joinPath(segments));
  }

  /** Names containing `query`, found by reading folders below `under` until the budget runs out. */
  async search(
    query: string,
    options: { under?: string; type?: 'file' | 'folder'; limit?: number } = {},
  ) {
    const needle = query.trim().toLowerCase();
    if (!needle) throw new ToolError('Give a name, or part of one, to search for.');
    const limit = options.limit ?? 50;
    const start = await this.folder(pathSegments(options.under ?? '/'));
    const queue: { id: string | null; segments: string[] }[] = [
      { id: start.id, segments: start.names },
    ];
    const results: ReturnType<typeof describeEntry>[] = [];
    const deadline = Date.now() + (this.options.searchBudgetMs ?? SEARCH_BUDGET_MS);
    let visited = 0;
    while (queue.length && results.length < limit) {
      if (Date.now() > deadline || visited >= SEARCH_FOLDERS_MAX) break;
      const next = queue.shift()!;
      visited++;
      for (const entry of await this.list(next.id)) {
        const at = [...next.segments, entry.name];
        if (entry.folder) queue.push({ id: entry.id, segments: at });
        const kind = entry.folder ? 'folder' : 'file';
        if ((!options.type || options.type === kind) && entry.name.toLowerCase().includes(needle))
          results.push(describeEntry(entry, joinPath(at)));
        if (results.length >= limit) break;
      }
    }
    return {
      results,
      complete: queue.length === 0 && results.length < limit,
      foldersSearched: visited,
    };
  }

  async readFile(value: string, offset = 0, length = TEXT_DEFAULT): Promise<CallToolResult> {
    const { entry, segments } = await this.file(value);
    const at = joinPath(segments);
    if (IMAGE_TYPES.has(entry.mimeType) && offset === 0) {
      if (entry.size > IMAGE_LIMIT)
        return text(
          `${at} is an image of ${entry.size} bytes, larger than the ${IMAGE_LIMIT} bytes that can be shown here. Use download_file to save it to this computer.`,
        );
      const reader = await this.drive.open(entry);
      const bytes = await reader.read(0, reader.size);
      return {
        content: [
          { type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: entry.mimeType },
        ],
      };
    }
    if (!isTextFile(entry))
      return text(
        `${at} is not a text file (${entry.mimeType || 'unknown type'}, ${entry.size} bytes). Use download_file to save it to this computer and open it there.`,
      );
    const reader = await this.drive.open(entry);
    const begin = Math.min(offset, reader.size);
    const end = Math.min(reader.size, begin + Math.min(length, TEXT_LIMIT));
    const bytes = await reader.read(begin, end);
    if (bytes.includes(0))
      return text(`${at} looks like binary data. Use download_file to save it to this computer.`);
    const body = new TextDecoder().decode(bytes);
    const more = end < reader.size;
    return text(
      more
        ? `${body}\n\n[Read bytes ${begin}–${end} of ${reader.size}. Call read_file with offset ${end} for the rest.]`
        : body,
    );
  }

  async download(value: string, localPath: string, overwrite = false) {
    if (!path.isAbsolute(localPath))
      throw new ToolError('localPath must be a full path on this computer.');
    const { entry, segments } = await this.file(value);
    const existing = await stat(localPath).catch(() => undefined);
    const target = existing?.isDirectory() ? path.join(localPath, entry.name) : localPath;
    if (target !== localPath && (await stat(target).catch(() => undefined)) && !overwrite)
      throw new ToolError(`${target} already exists. Pass overwrite: true to replace it.`);
    if (target === localPath && existing && !overwrite)
      throw new ToolError(`${target} already exists. Pass overwrite: true to replace it.`);
    await mkdir(path.dirname(target), { recursive: true });
    const reader = await this.drive.open(entry);
    const partial = `${target}.harbor0-${randomUUID().slice(0, 8)}.part`;
    try {
      const out = createWriteStream(partial, { mode: 0o600 });
      const done = new Promise<void>((resolve, reject) => {
        out.once('finish', resolve);
        out.once('error', reject);
      });
      for (let begin = 0; begin < reader.size; begin += READ_CHUNK) {
        const bytes = await reader.read(begin, Math.min(reader.size, begin + READ_CHUNK));
        if (!out.write(bytes)) await new Promise((resolve) => out.once('drain', resolve));
      }
      out.end();
      await done;
      await rename(partial, target);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
    return { path: joinPath(segments), savedTo: target, sizeBytes: reader.size };
  }

  async usage() {
    const usage = await this.drive.quota?.();
    if (!usage) throw new ToolError('Storage usage isn’t available.');
    return usage;
  }

  // Changes

  async createFolder(value: string) {
    const segments = pathSegments(value);
    if (!segments.length) throw new ToolError('Give the new folder’s path.');
    const { id: parentId, names } = await this.folder(segments.slice(0, -1), true);
    const name = segments.at(-1)!;
    const existing = DriveTools.find(await this.list(parentId), name);
    if (existing?.folder)
      return { ...describeEntry(existing, joinPath([...names, existing.name])), existed: true };
    if (existing) throw new ToolError(`A file called ${existing.name} is already there.`);
    const created = await this.drive.mkdir(parentId, name);
    this.changed();
    return describeEntry(created, joinPath([...names, created.name]));
  }

  /** Puts the file at `source` into the folder at `folder`, as a new version when one is there. */
  private async put(folder: string[], name: string, source: string, overwrite: boolean) {
    const { id: parentId, names } = await this.folder(folder, true);
    const existing = DriveTools.find(await this.list(parentId), name);
    if (existing?.folder) throw new ToolError(`A folder called ${existing.name} is already there.`);
    if (existing && !overwrite)
      throw new ToolError(
        `${joinPath([...names, existing.name])} already exists. Pass overwrite: true to save a new version of it.`,
      );
    const stored = await this.drive.write(parentId, existing?.name ?? name, source, existing);
    this.changed();
    return {
      ...describeEntry(stored, joinPath([...names, stored.name])),
      ...(existing ? { newVersion: true } : {}),
    };
  }

  async writeText(value: string, content: string, overwrite = false) {
    const segments = pathSegments(value);
    if (!segments.length) throw new ToolError('Give the file’s path.');
    await mkdir(this.options.tempDir, { recursive: true, mode: 0o700 });
    const source = path.join(this.options.tempDir, `${randomUUID()}.txt`);
    await writeFile(source, content, { mode: 0o600 });
    try {
      return await this.put(segments.slice(0, -1), segments.at(-1)!, source, overwrite);
    } finally {
      await rm(source, { force: true });
    }
  }

  async upload(localPath: string, folder: string, name?: string, overwrite = false) {
    if (!path.isAbsolute(localPath))
      throw new ToolError('localPath must be a full path on this computer.');
    const info = await stat(localPath).catch(() => undefined);
    if (!info) throw new ToolError(`Nothing at ${localPath}.`);
    if (!info.isFile()) throw new ToolError(`${localPath} is not a file.`);
    const fileName = name?.trim() || path.basename(localPath);
    if (fileName.includes('/') || fileName.includes('\\'))
      throw new ToolError('name can’t contain slashes.');
    return this.put(pathSegments(folder), fileName, localPath, overwrite);
  }

  async move(value: string, toFolder: string, newName?: string) {
    const { entry, parentId, segments } = await this.item(value);
    const name = newName?.trim() || entry.name;
    if (name.includes('/') || name.includes('\\'))
      throw new ToolError('newName can’t contain slashes.');
    const { id: targetId, names: target } = await this.folder(pathSegments(toFolder));
    if (entry.folder && (joinPath(target) + '/').startsWith(joinPath(segments) + '/'))
      throw new ToolError('A folder can’t move into itself.');
    if (targetId === parentId && name === entry.name)
      return describeEntry(entry, joinPath(segments));
    const clash = DriveTools.find(await this.list(targetId), name);
    if (clash && clash.id !== entry.id)
      throw new ToolError(`${joinPath([...target, name])} already exists.`);
    await this.drive.move(entry, targetId, name);
    this.changed();
    return { from: joinPath(segments), to: joinPath([...target, name]) };
  }

  async rename(value: string, newName: string) {
    const segments = pathSegments(value);
    return this.move(value, joinPath(segments.slice(0, -1)), newName);
  }

  async trash(value: string) {
    const { entry, segments } = await this.item(value);
    await this.drive.remove(entry);
    this.changed();
    return { trashed: joinPath(segments), type: entry.folder ? 'folder' : 'file' };
  }
}

const text = (body: string): CallToolResult => ({ content: [{ type: 'text', text: body }] });
const json = (value: unknown): CallToolResult => text(JSON.stringify(value, null, 2));

const pathArg = z
  .string()
  .describe('A My Drive path such as /Projects/plan.md. / is the top of My Drive.');

/** Tools that change the drive; they're listed only while the person allows changes. */
export const WRITE_TOOLS = [
  'create_folder',
  'write_text_file',
  'upload_file',
  'move',
  'rename',
  'trash',
] as const;

/**
 * Registers the drive tools on `server`. Changing tools are registered too, but stay disabled
 * (unlisted, and refused if called) unless `allowChanges()` says so; the returned `refresh`
 * follows a change to that setting.
 */
export function registerDriveTools(
  server: McpServer,
  tools: DriveTools,
  options: { allowChanges: () => boolean; onActivity?: (activity: ToolActivity) => void },
) {
  const run =
    <A>(
      name: string,
      at: (args: A) => string | undefined,
      body: (args: A) => Promise<CallToolResult>,
    ) =>
    async (args: A): Promise<CallToolResult> => {
      const where = at(args);
      try {
        if ((WRITE_TOOLS as readonly string[]).includes(name) && !options.allowChanges())
          throw new ToolError(
            'Changes are turned off. Turn on “Allow changes” for AI apps in the harbor0 app’s settings.',
          );
        const result = await body(args);
        options.onActivity?.({ tool: name, path: where, ok: true, at: new Date().toISOString() });
        return result;
      } catch (error) {
        const message = explainError(error);
        options.onActivity?.({
          tool: name,
          path: where,
          ok: false,
          message,
          at: new Date().toISOString(),
        });
        return { isError: true, content: [{ type: 'text', text: message }] };
      }
    };

  const registered: Record<string, RegisteredTool> = {};
  const read = { readOnlyHint: true, openWorldHint: false };

  registered.list_folder = server.registerTool(
    'list_folder',
    {
      title: 'List a folder',
      description:
        'Lists the files and folders in a harbor0 My Drive folder, folders first. Synced, backed-up and archived folders are under /Synced Folders, /Backups and /Archives, one folder per device.',
      inputSchema: {
        path: pathArg.default('/'),
        offset: z.number().int().min(0).optional().describe('Skip this many items (paging).'),
        limit: z.number().int().min(1).max(LIST_MAX).optional(),
      },
      annotations: read,
    },
    run(
      'list_folder',
      (a) => a.path,
      async (a) => json(await tools.listFolder(a.path, a.offset, a.limit)),
    ),
  );

  registered.search = server.registerTool(
    'search',
    {
      title: 'Search by name',
      description:
        'Finds files and folders whose name contains the query (not case-sensitive), looking through the folders below `path`. Large drives may not be searched completely; the answer says so.',
      inputSchema: {
        query: z.string().min(1),
        path: pathArg.default('/').describe('Search below this folder.'),
        type: z.enum(['file', 'folder']).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: read,
    },
    run(
      'search',
      (a) => a.path,
      async (a) =>
        json(await tools.search(a.query, { under: a.path, type: a.type, limit: a.limit })),
    ),
  );

  registered.get_info = server.registerTool(
    'get_info',
    {
      title: 'File or folder details',
      description: 'Size, type, dates and whether an item is end-to-end encrypted.',
      inputSchema: { path: pathArg },
      annotations: read,
    },
    run(
      'get_info',
      (a) => a.path,
      async (a) => json(await tools.info(a.path)),
    ),
  );

  registered.read_file = server.registerTool(
    'read_file',
    {
      title: 'Read a file',
      description: `Returns a text file's contents (up to ${TEXT_LIMIT} bytes a call; pass offset to read further) or an image (up to ${IMAGE_LIMIT} bytes). Other files can be saved with download_file.`,
      inputSchema: {
        path: pathArg,
        offset: z.number().int().min(0).optional().describe('Byte to start at (text files).'),
        length: z.number().int().min(1).max(TEXT_LIMIT).optional().describe('Bytes to read.'),
      },
      annotations: read,
    },
    run(
      'read_file',
      (a) => a.path,
      (a) => tools.readFile(a.path, a.offset, a.length),
    ),
  );

  registered.download_file = server.registerTool(
    'download_file',
    {
      title: 'Download a file',
      description:
        'Saves a file from harbor0 to this computer, decrypted. localPath is a full path to a file, or to a folder to save it in.',
      inputSchema: {
        path: pathArg,
        localPath: z.string().min(1),
        overwrite: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    run(
      'download_file',
      (a) => a.path,
      async (a) => json(await tools.download(a.path, a.localPath, a.overwrite)),
    ),
  );

  registered.storage_usage = server.registerTool(
    'storage_usage',
    {
      title: 'Storage usage',
      description: 'How much of the account’s storage is used and how much is left, in bytes.',
      annotations: read,
    },
    run(
      'storage_usage',
      () => undefined,
      async () => json(await tools.usage()),
    ),
  );

  registered.create_folder = server.registerTool(
    'create_folder',
    {
      title: 'Create a folder',
      description:
        'Creates a folder, and any missing folders above it. An existing folder is left as it is.',
      inputSchema: { path: pathArg },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    run(
      'create_folder',
      (a) => a.path,
      async (a) => json(await tools.createFolder(a.path)),
    ),
  );

  registered.write_text_file = server.registerTool(
    'write_text_file',
    {
      title: 'Write a text file',
      description:
        'Saves text as a file. Missing folders are created. An existing file is replaced only with overwrite: true, and its earlier content stays in version history.',
      inputSchema: {
        path: pathArg,
        content: z.string(),
        overwrite: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    run(
      'write_text_file',
      (a) => a.path,
      async (a) => json(await tools.writeText(a.path, a.content, a.overwrite)),
    ),
  );

  registered.upload_file = server.registerTool(
    'upload_file',
    {
      title: 'Upload a file',
      description:
        'Uploads a file from this computer into a harbor0 folder (created if missing). An existing file of the same name is replaced only with overwrite: true, keeping the old version in history.',
      inputSchema: {
        localPath: z.string().min(1).describe('Full path of the file on this computer.'),
        folder: pathArg.describe('The harbor0 folder to upload into.'),
        name: z.string().optional().describe('A different name to store it under.'),
        overwrite: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    run(
      'upload_file',
      (a) => a.folder,
      async (a) => json(await tools.upload(a.localPath, a.folder, a.name, a.overwrite)),
    ),
  );

  registered.move = server.registerTool(
    'move',
    {
      title: 'Move',
      description: 'Moves a file or folder into another folder, optionally under a new name.',
      inputSchema: {
        path: pathArg,
        toFolder: pathArg.describe('The folder to move it into.'),
        newName: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    run(
      'move',
      (a) => a.path,
      async (a) => json(await tools.move(a.path, a.toFolder, a.newName)),
    ),
  );

  registered.rename = server.registerTool(
    'rename',
    {
      title: 'Rename',
      description: 'Renames a file or folder where it is.',
      inputSchema: { path: pathArg, newName: z.string().min(1) },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    run(
      'rename',
      (a) => a.path,
      async (a) => json(await tools.rename(a.path, a.newName)),
    ),
  );

  registered.trash = server.registerTool(
    'trash',
    {
      title: 'Move to Trash',
      description:
        'Moves a file or folder to the harbor0 Trash, where it can be restored from the harbor0 app. Nothing is deleted for good.',
      inputSchema: { path: pathArg },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    run(
      'trash',
      (a) => a.path,
      async (a) => json(await tools.trash(a.path)),
    ),
  );

  const refresh = () => {
    const allowed = options.allowChanges();
    for (const name of WRITE_TOOLS) {
      const tool = registered[name]!;
      if (allowed && !tool.enabled) tool.enable();
      if (!allowed && tool.enabled) tool.disable();
    }
  };
  refresh();
  return { refresh };
}
