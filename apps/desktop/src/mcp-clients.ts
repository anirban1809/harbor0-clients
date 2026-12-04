import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * The AI apps harbor0 can add itself to, by writing their MCP settings file, and the command
 * line other apps run. Nothing here needs Electron, so it can be tested on its own.
 */

/** How an AI app starts `harbor0 mcp`. */
export type McpLaunch = {
  command: string;
  args: string[];
  /** Set for the command as well (Windows runs harbor0.exe as Node). */
  env?: Record<string, string>;
};

export const MCP_CLIENTS = ['claude-desktop', 'cursor'] as const;
export type McpClient = (typeof MCP_CLIENTS)[number];
export const MCP_CLIENT_NAMES: Record<McpClient, string> = {
  'claude-desktop': 'Claude Desktop',
  cursor: 'Cursor',
};
/** The name harbor0 is listed under in an AI app's settings. */
export const MCP_SERVER_NAME = 'harbor0';

type Env = { platform: NodeJS.Platform; home: string; appData?: string; localAppData?: string };
const currentEnv = (): Env => ({
  platform: process.platform,
  home: os.homedir(),
  appData: process.env.APPDATA,
  localAppData: process.env.LOCALAPPDATA,
});

/**
 * Claude Desktop installed as a Windows package keeps its own copy of AppData, which it reads
 * before the real one, so its settings are in the package's folder rather than %APPDATA%.
 */
function packagedClaudeFolder(env: Env) {
  if (!env.localAppData) return undefined;
  const packages = path.join(env.localAppData, 'Packages');
  let names: string[];
  try {
    names = readdirSync(packages);
  } catch {
    return undefined;
  }
  for (const name of names.filter((entry) => /^Claude_[a-z0-9]+$/i.test(entry))) {
    const folder = path.join(packages, name, 'LocalCache', 'Roaming', 'Claude');
    if (existsSync(folder)) return folder;
  }
  return undefined;
}

/** Where each AI app keeps its MCP settings; its folder exists once the app has run. */
export function mcpClientConfigPath(client: McpClient, env: Env = currentEnv()) {
  if (client === 'cursor') return path.join(env.home, '.cursor', 'mcp.json');
  const folder =
    env.platform === 'darwin'
      ? path.join(env.home, 'Library', 'Application Support', 'Claude')
      : env.platform === 'win32'
        ? (packagedClaudeFolder(env) ??
          path.join(env.appData ?? path.join(env.home, 'AppData', 'Roaming'), 'Claude'))
        : path.join(env.home, '.config', 'Claude');
  return path.join(folder, 'claude_desktop_config.json');
}

/**
 * The settings file's text with harbor0 added under `mcpServers`; everything else in it stays.
 * Refuses a file it can't read as JSON rather than replace someone's settings.
 */
export function withHarbor0Server(text: string | undefined, launch: McpLaunch) {
  let settings: Record<string, unknown> = {};
  if (text?.trim()) {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('The settings file isn’t a JSON object.');
    settings = parsed as Record<string, unknown>;
  }
  const servers =
    settings.mcpServers && typeof settings.mcpServers === 'object'
      ? (settings.mcpServers as Record<string, unknown>)
      : {};
  return (
    JSON.stringify(
      {
        ...settings,
        mcpServers: {
          ...servers,
          [MCP_SERVER_NAME]: {
            command: launch.command,
            args: launch.args,
            ...(launch.env && { env: launch.env }),
          },
        },
      },
      null,
      2,
    ) + '\n'
  );
}

export type McpClientState = {
  client: McpClient;
  name: string;
  /** The app has run on this computer. */
  installed: boolean;
  /** harbor0 is in its settings with this app's current command. */
  added: boolean;
};

export async function mcpClientState(
  client: McpClient,
  launch: McpLaunch,
  env: Env = currentEnv(),
): Promise<McpClientState> {
  const file = mcpClientConfigPath(client, env);
  const installed = existsSync(path.dirname(file));
  let added = false;
  try {
    const entry = JSON.parse(await readFile(file, 'utf8'))?.mcpServers?.[MCP_SERVER_NAME];
    added =
      entry?.command === launch.command &&
      JSON.stringify(entry?.args ?? []) === JSON.stringify(launch.args) &&
      Object.entries(launch.env ?? {}).every(([name, value]) => entry?.env?.[name] === value);
  } catch {
    // Missing or unreadable: not added.
  }
  return { client, name: MCP_CLIENT_NAMES[client], installed, added };
}

/** Adds harbor0 to the AI app's settings; the app picks it up when it next starts. */
export async function addToMcpClient(
  client: McpClient,
  launch: McpLaunch,
  env: Env = currentEnv(),
) {
  const file = mcpClientConfigPath(client, env);
  const before = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  let after;
  try {
    after = withHarbor0Server(before, launch);
  } catch {
    throw new Error(
      `${MCP_CLIENT_NAMES[client]}’s settings file (${file}) couldn’t be read, so it was left as it is. Add harbor0 to it by hand.`,
    );
  }
  await mkdir(path.dirname(file), { recursive: true });
  // Written beside it and moved into place, so a crash never leaves half a file.
  const temporary = `${file}.harbor0-${process.pid}`;
  await writeFile(temporary, after, { mode: 0o600 });
  await rename(temporary, file);
  return mcpClientState(client, launch, env);
}

const quote = (value: string) => (/[\s"']/.test(value) ? JSON.stringify(value) : value);
/** The command as typed in a terminal, after its environment variables (NAME=value). */
export const commandLine = (launch: McpLaunch) =>
  [
    ...Object.entries(launch.env ?? {}).map(([name, value]) => `${name}=${value}`),
    launch.command,
    ...launch.args,
  ]
    .map(quote)
    .join(' ');
/** Adds harbor0 to Claude Code for every project of this computer's user. */
export const claudeCodeCommand = (launch: McpLaunch) =>
  [
    // The name first: --env takes every value after it, so it would read the name as a variable.
    `claude mcp add --scope user ${MCP_SERVER_NAME}`,
    ...Object.entries(launch.env ?? {}).map(
      ([name, value]) => `--env ${quote(`${name}=${value}`)}`,
    ),
    '--',
    [launch.command, ...launch.args].map(quote).join(' '),
  ].join(' ');
