import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DavHost, type DavWorkerConfig } from '../src/dav-host';
import { McpHost } from '../src/mcp-host';
import { RestartBackoff } from '../src/restart-backoff';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'harbor-threads-'));
});
afterEach(() => rm(directory, { recursive: true, force: true }));

/** A stand-in for the server's thread, doing what `body` says when told to start. */
async function script(name: string, body: string) {
  const file = path.join(directory, name + '.cjs');
  await writeFile(
    file,
    `const { parentPort } = require('node:worker_threads');
     parentPort.on('message', (message) => {
       if (message.type === 'stop') parentPort.postMessage({ type: 'stopped' });
       if (message.type === 'start') { ${body} }
     });`,
  );
  return file;
}
const hooks = (exits: string[]) => ({
  token: async () => 'token',
  vault: () => ({}) as never,
  onError: () => {},
  onExit: (reason: string) => void exits.push(reason),
  startTimeoutMs: 200,
});
const config = {} as DavWorkerConfig;

it('a server thread that never says it started is given up on, not waited for', async () => {
  const exits: string[] = [];
  // Alive, answering nothing: as when its first file-system call hangs.
  const silent = await script('silent', '');
  const webdav = new DavHost({ ...hooks(exits), script: silent });
  const began = Date.now();
  await expect(webdav.start(config)).rejects.toThrow('didn’t start in time');
  expect(Date.now() - began).toBeLessThan(5000);
  expect(webdav.running).toBe(false);
  const mcp = new McpHost({
    ...hooks(exits),
    onActivity: () => {},
    onChanged: () => {},
    script: silent,
  });
  await expect(mcp.start({} as never)).rejects.toThrow('didn’t start in time');
  expect(mcp.running).toBe(false);
  // Neither was ever running, so neither "stopped by itself".
  expect(exits).toEqual([]);
  // A later start is not held up by the one that failed.
  const fine = await script('fine', "parentPort.postMessage({ type: 'started' });");
  const next = new DavHost({ ...hooks(exits), script: fine });
  await next.start(config);
  expect(next.running).toBe(true);
  await next.stop();
});

it('says so when a running server thread ends by itself, which is what starts it again', async () => {
  const exits: string[] = [];
  const crashing = await script(
    'crashing',
    "parentPort.postMessage({ type: 'started' }); setTimeout(() => process.exit(3), 50);",
  );
  const webdav = new DavHost({ ...hooks(exits), script: crashing });
  await webdav.start(config);
  expect(webdav.running).toBe(true);
  await expect.poll(() => exits).toEqual(['The WebDAV server stopped (exit code 3).']);
  expect(webdav.running).toBe(false);
  // Stopped on purpose, it says nothing.
  const fine = await script('fine', "parentPort.postMessage({ type: 'started' });");
  const quiet = new DavHost({ ...hooks(exits), script: fine });
  await quiet.start(config);
  await quiet.stop();
  expect(exits).toHaveLength(1);
});

it('starts a crashed server again in seconds, and one that keeps crashing less and less often', () => {
  const backoff = new RestartBackoff();
  let now = 1_000_000;
  const waits: number[] = [];
  // Crashing again as soon as it is back.
  for (let n = 0; n < 10; n++) {
    const wait = backoff.next(now);
    waits.push(wait);
    now += wait + 1000;
  }
  expect(waits).toEqual([5, 10, 20, 40, 80, 160, 320, 600, 600, 600].map((s) => s * 1000));
  // Then it ran well for an hour: the next crash is a first one again.
  now += 3600_000;
  expect(backoff.next(now)).toBe(5000);
});
