import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '@harbor/api-client';
import type { DavDrive, DavEntry } from '../src/drive-dav';
import { admit } from '../src/mcp-access';
import {
  DriveTools,
  WRITE_TOOLS,
  isTextFile,
  pathSegments,
  registerDriveTools,
} from '../src/mcp-tools';

const now = '2026-12-03T10:00:00.000Z';
type Item = DavEntry & { data?: Buffer };

/** My Drive in memory; `locked` makes reads fail as an encrypted account's do while locked. */
function fakeDrive() {
  let next = 0;
  const items: Item[] = [];
  const state = { locked: false, calls: [] as string[] };
  const add = (parentId: string | null, name: string, data?: string | Buffer, mimeType = '') => {
    const item: Item = {
      id: `i${++next}`,
      parentId,
      name,
      folder: data === undefined,
      size: data === undefined ? 0 : Buffer.from(data).length,
      mimeType,
      created: now,
      modified: now,
      etag: `e${next}`,
      data: data === undefined ? undefined : Buffer.from(data),
    };
    items.push(item);
    return item;
  };
  const drive: DavDrive = {
    async list(folderId) {
      state.calls.push(`list ${folderId}`);
      if (state.locked) throw new ApiError('E2EE_LOCKED', 'Unlock your files to continue.', 423);
      return items.filter((i) => i.parentId === folderId).map(({ data: _d, ...entry }) => entry);
    },
    async open(file) {
      const item = items.find((i) => i.id === file.id)!;
      return { size: item.data!.length, read: async (b, e) => item.data!.subarray(b, e) };
    },
    async write(parentId, name, source, existing) {
      const data = await readFile(source);
      if (existing) {
        const item = items.find((i) => i.id === existing.id)!;
        Object.assign(item, { data, size: data.length, etag: `e${++next}` });
        return item;
      }
      return add(parentId, name, data, name.endsWith('.txt') ? 'text/plain' : '');
    },
    async mkdir(parentId, name) {
      return add(parentId, name);
    },
    async move(entry, parentId, name) {
      Object.assign(
        items.find((i) => i.id === entry.id)!,
        { parentId, name },
      );
    },
    async remove(entry) {
      items.splice(
        items.findIndex((i) => i.id === entry.id),
        1,
      );
    },
    async quota() {
      return { usedBytes: 10, availableBytes: 90 };
    },
  };
  return { drive, items, add, state };
}

let drive: ReturnType<typeof fakeDrive>;
let tools: DriveTools;
let tmp: string;
let changed: number;

beforeEach(async () => {
  drive = fakeDrive();
  tmp = await mkdtemp(path.join(os.tmpdir(), 'harbor0-mcp-'));
  changed = 0;
  tools = new DriveTools({
    drive: drive.drive,
    tempDir: path.join(tmp, 'temp'),
    listingTtlMs: 0,
    onChanged: () => changed++,
  });
  const projects = drive.add(null, 'Projects');
  drive.add(projects.id, 'plan.md', '# Plan\nShip it.', 'text/markdown');
  drive.add(projects.id, 'photo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png');
  drive.add(projects.id, 'archive.zip', Buffer.from([1, 2, 3]), 'application/zip');
  drive.add(null, 'notes.txt', 'hello', 'text/plain');
});

async function connect(allowChanges: { value: boolean }) {
  const server = new McpServer({ name: 'harbor0', version: 'test' });
  const activity: { tool: string; ok: boolean }[] = [];
  const { refresh } = registerDriveTools(server, tools, {
    allowChanges: () => allowChanges.value,
    onActivity: (a) => activity.push(a),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { type: string; text?: string; data?: string; mimeType?: string }[];
    };
    return { ...result, text: result.content[0]?.text ?? '' };
  };
  return { client, call, refresh, activity };
}

describe('paths', () => {
  it('normalises slashes and refuses ..', () => {
    expect(pathSegments('/a//b/./c/')).toEqual(['a', 'b', 'c']);
    expect(pathSegments('a\\b')).toEqual(['a', 'b']);
    expect(pathSegments('/')).toEqual([]);
    expect(() => pathSegments('/a/../b')).toThrow('..');
  });
  it('knows text files by type or extension', () => {
    expect(isTextFile({ name: 'x.bin', mimeType: 'text/plain' })).toBe(true);
    expect(isTextFile({ name: 'main.go', mimeType: 'application/octet-stream' })).toBe(true);
    expect(isTextFile({ name: '.gitignore', mimeType: '' })).toBe(true);
    expect(isTextFile({ name: 'a.zip', mimeType: 'application/zip' })).toBe(false);
  });
});

describe('reading', () => {
  it('lists folders first and pages', async () => {
    const top = await tools.listFolder('/');
    expect(top.items.map((i) => i.name)).toEqual(['Projects', 'notes.txt']);
    const page = await tools.listFolder('/projects', 0, 2);
    expect(page.items.map((i) => i.path)).toEqual(['/Projects/archive.zip', '/Projects/photo.png']);
    expect(page.nextOffset).toBe(2);
  });

  it('reads text, images and refuses binaries', async () => {
    const { call } = await connect({ value: false });
    expect((await call('read_file', { path: '/Projects/plan.md' })).text).toBe('# Plan\nShip it.');
    const image = await call('read_file', { path: '/Projects/photo.png' });
    expect(image.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect((await call('read_file', { path: '/Projects/archive.zip' })).text).toContain(
      'download_file',
    );
    const part = await call('read_file', { path: '/notes.txt', offset: 1, length: 2 });
    expect(part.text).toContain('el\n\n[Read bytes 1–3 of 5. Call read_file with offset 3');
  });

  it('searches by name below a folder', async () => {
    const found = await tools.search('PLAN');
    expect(found.results.map((r) => r.path)).toEqual(['/Projects/plan.md']);
    expect(found.complete).toBe(true);
    expect((await tools.search('o', { type: 'folder' })).results.map((r) => r.name)).toEqual([
      'Projects',
    ]);
  });

  it('downloads into a folder without overwriting', async () => {
    const saved = await tools.download('/Projects/plan.md', tmp);
    expect(await readFile(path.join(tmp, 'plan.md'), 'utf8')).toBe('# Plan\nShip it.');
    expect(saved.sizeBytes).toBe(15);
    await expect(tools.download('/Projects/plan.md', tmp)).rejects.toThrow('already exists');
    await expect(tools.download('/Projects/plan.md', 'relative/x')).rejects.toThrow('full path');
  });

  it('explains a locked encrypted account', async () => {
    const { call } = await connect({ value: false });
    drive.state.locked = true;
    const result = await call('list_folder', { path: '/' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('harbor0 is locked on this computer');
  });

  it('reports missing paths', async () => {
    const { call, activity } = await connect({ value: false });
    const result = await call('get_info', { path: '/Nope/x.txt' });
    expect(result).toMatchObject({ isError: true, text: 'No folder at /Nope.' });
    expect(activity.at(-1)).toMatchObject({ tool: 'get_info', ok: false });
  });
});

describe('changes', () => {
  it('lists changing tools only while changes are allowed', async () => {
    const allow = { value: false };
    const { client, call, refresh } = await connect(allow);
    const names = async () => (await client.listTools()).tools.map((t) => t.name);
    expect(await names()).not.toContain('trash');
    expect((await call('trash', { path: '/notes.txt' })).isError).toBe(true);
    allow.value = true;
    refresh();
    expect(await names()).toEqual(expect.arrayContaining([...WRITE_TOOLS]));
    expect((await call('trash', { path: '/notes.txt' })).isError).toBeFalsy();
    expect(drive.items.some((i) => i.name === 'notes.txt')).toBe(false);
  });

  it('writes text, creating folders, and needs overwrite for a new version', async () => {
    await tools.writeText('/New/Deep/a.txt', 'one');
    expect((await tools.listFolder('/New/Deep')).items.map((i) => i.name)).toEqual(['a.txt']);
    await expect(tools.writeText('/New/Deep/a.txt', 'two')).rejects.toThrow('overwrite: true');
    const second = await tools.writeText('/New/Deep/a.txt', 'two', true);
    expect(second.newVersion).toBe(true);
    expect(drive.items.find((i) => i.name === 'a.txt')!.data!.toString()).toBe('two');
    expect(changed).toBeGreaterThan(0);
  });

  it('uploads a local file', async () => {
    const local = path.join(tmp, 'report.csv');
    await writeFile(local, 'a,b\n1,2\n');
    const stored = await tools.upload(local, '/Projects', 'data.csv');
    expect(stored.path).toBe('/Projects/data.csv');
    await expect(tools.upload(path.join(tmp, 'missing'), '/')).rejects.toThrow('Nothing at');
  });

  it('moves and renames, refusing clashes and moving a folder into itself', async () => {
    await tools.move('/notes.txt', '/Projects');
    expect((await tools.info('/Projects/notes.txt')).name).toBe('notes.txt');
    await tools.rename('/Projects/notes.txt', 'renamed.txt');
    expect((await tools.info('/Projects/renamed.txt')).path).toBe('/Projects/renamed.txt');
    await expect(tools.rename('/Projects/renamed.txt', 'plan.md')).rejects.toThrow(
      'already exists',
    );
    await tools.createFolder('/Projects/Sub');
    await expect(tools.move('/Projects', '/Projects/Sub')).rejects.toThrow('into itself');
  });

  it('create_folder leaves an existing folder alone', async () => {
    const again = await tools.createFolder('/Projects');
    expect(again).toMatchObject({ existed: true });
    await expect(tools.createFolder('/notes.txt')).rejects.toThrow('file called');
  });
});

describe('access', () => {
  const ok = { port: 6820, secret: 's3cret' };
  const request = (headers: Record<string, string>, url = '/mcp') => ({ url, headers });
  it('lets in this computer with the secret', () => {
    expect(
      admit(request({ host: '127.0.0.1:6820', authorization: 'Bearer s3cret' }), ok),
    ).toBeUndefined();
    expect(
      admit(request({ host: 'localhost:6820', authorization: 'bearer s3cret' }), ok),
    ).toBeUndefined();
  });
  it('refuses web pages, other hosts, wrong secrets and other paths', () => {
    const auth = { authorization: 'Bearer s3cret' };
    expect(admit(request({ host: '127.0.0.1:6820', ...auth }, '/'), ok)?.status).toBe(404);
    expect(admit(request({ host: 'evil.example:6820', ...auth }), ok)?.status).toBe(403);
    expect(
      admit(request({ host: '127.0.0.1:6820', origin: 'https://evil.example', ...auth }), ok)
        ?.status,
    ).toBe(403);
    expect(
      admit(request({ host: '127.0.0.1:6820', authorization: 'Bearer nope' }), ok)?.status,
    ).toBe(401);
    expect(admit(request({ host: '127.0.0.1:6820' }), ok)?.status).toBe(401);
  });
});
