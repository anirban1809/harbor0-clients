import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { beforeEach, expect, it } from 'vitest';
import {
  addToMcpClient,
  claudeCodeCommand,
  mcpClientConfigPath,
  mcpClientState,
  withHarbor0Server,
} from '../src/mcp-clients';
import { relay } from '../src/mcp-relay';

const launch = { command: '/Applications/harbor0.app/Contents/MacOS/harbor0', args: ['mcp'] };
let env: { platform: NodeJS.Platform; home: string };
beforeEach(async () => {
  env = { platform: 'darwin', home: await mkdtemp(path.join(os.tmpdir(), 'harbor0-mcp-home-')) };
});

it('finds each AI app’s settings file', () => {
  expect(mcpClientConfigPath('claude-desktop', { platform: 'darwin', home: '/Users/a' })).toBe(
    '/Users/a/Library/Application Support/Claude/claude_desktop_config.json',
  );
  expect(
    mcpClientConfigPath('claude-desktop', {
      platform: 'win32',
      home: 'C:\\Users\\a',
      appData: '/roaming',
    }),
  ).toBe(path.join('/roaming', 'Claude', 'claude_desktop_config.json'));
  expect(mcpClientConfigPath('cursor', { platform: 'linux', home: '/home/a' })).toBe(
    '/home/a/.cursor/mcp.json',
  );
});

it('finds Claude Desktop’s settings in its Windows package', async () => {
  const local = await mkdtemp(path.join(os.tmpdir(), 'harbor0-mcp-local-'));
  const windows = { platform: 'win32' as const, home: 'C:\\Users\\a', appData: '/roaming' };
  // Installed with the classic installer, or not yet run: the real AppData.
  expect(mcpClientConfigPath('claude-desktop', { ...windows, localAppData: local })).toBe(
    path.join('/roaming', 'Claude', 'claude_desktop_config.json'),
  );
  await mkdir(
    path.join(local, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude'),
    {
      recursive: true,
    },
  );
  await mkdir(path.join(local, 'Packages', 'ClaudeOther_abc', 'LocalCache', 'Roaming', 'Claude'), {
    recursive: true,
  });
  expect(mcpClientConfigPath('claude-desktop', { ...windows, localAppData: local })).toBe(
    path.join(
      local,
      'Packages',
      'Claude_pzs8sxrjxfjjc',
      'LocalCache',
      'Roaming',
      'Claude',
      'claude_desktop_config.json',
    ),
  );
});

it('adds harbor0 and keeps everything else in the settings', () => {
  const before = JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'x' } } });
  const after = JSON.parse(withHarbor0Server(before, launch));
  expect(after).toEqual({
    theme: 'dark',
    mcpServers: { other: { command: 'x' }, harbor0: launch },
  });
  expect(JSON.parse(withHarbor0Server(undefined, launch))).toEqual({
    mcpServers: { harbor0: launch },
  });
  expect(() => withHarbor0Server('{ not json', launch)).toThrow();
  expect(() => withHarbor0Server('[1]', launch)).toThrow();
});

it('writes the settings file and reports the app as added', async () => {
  const file = mcpClientConfigPath('claude-desktop', env);
  expect(await mcpClientState('claude-desktop', launch, env)).toMatchObject({
    installed: false,
    added: false,
  });
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ globalShortcut: 'Cmd+Space' }));
  const state = await addToMcpClient('claude-desktop', launch, env);
  expect(state).toMatchObject({ installed: true, added: true, name: 'Claude Desktop' });
  expect(JSON.parse(await readFile(file, 'utf8')).globalShortcut).toBe('Cmd+Space');
});

it('leaves a settings file it can’t read alone', async () => {
  const file = mcpClientConfigPath('cursor', env);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '{ broken');
  await expect(addToMcpClient('cursor', launch, env)).rejects.toThrow('left as it is');
  expect(await readFile(file, 'utf8')).toBe('{ broken');
});

it('quotes paths with spaces in the Claude Code command', () => {
  expect(claudeCodeCommand({ command: '/Apps/my app/harbor0', args: ['mcp'] })).toBe(
    'claude mcp add --scope user harbor0 -- "/Apps/my app/harbor0" mcp',
  );
});

it('carries the Windows launch’s environment into settings and Claude Code', async () => {
  const windows = {
    command: 'C:\\Programs\\harbor0\\harbor0.exe',
    args: ['C:\\Data\\harbor0\\mcp-stdio.cjs'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  };
  expect(JSON.parse(withHarbor0Server(undefined, windows)).mcpServers.harbor0).toEqual(windows);
  expect(claudeCodeCommand(windows)).toBe(
    'claude mcp add --scope user --env ELECTRON_RUN_AS_NODE=1 harbor0 -- C:\\Programs\\harbor0\\harbor0.exe C:\\Data\\harbor0\\mcp-stdio.cjs',
  );
  // Added before the environment was needed: not added any more.
  await addToMcpClient('cursor', { command: windows.command, args: windows.args }, env);
  expect((await mcpClientState('cursor', windows, env)).added).toBe(false);
  await addToMcpClient('cursor', windows, env);
  expect((await mcpClientState('cursor', windows, env)).added).toBe(true);
});

it('relays messages both ways and answers requests the server can’t take', async () => {
  const server = new McpServer({ name: 'harbor0', version: 'test' });
  server.registerTool('ping', { description: 'Answers pong.' }, async () => ({
    content: [{ type: 'text', text: 'pong' }],
  }));
  // AI app ⇄ [local … relay … remote] ⇄ server
  const [appSide, local] = InMemoryTransport.createLinkedPair();
  const [remote, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  let ended = false;
  await relay(local, remote, { explain: (e) => (e as Error).message, onEnd: () => (ended = true) });
  const client = new Client({ name: 'ai-app', version: '1' });
  await client.connect(appSide);
  const result = await client.callTool({ name: 'ping', arguments: {} });
  expect(result.content).toEqual([{ type: 'text', text: 'pong' }]);
  remote.send = async () => {
    throw new Error('The harbor0 app closed.');
  };
  await expect(client.listTools()).rejects.toThrow('The harbor0 app closed.');
  await client.close();
  expect(ended).toBe(true);
});
