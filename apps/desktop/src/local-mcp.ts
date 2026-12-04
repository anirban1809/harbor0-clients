import { app } from 'electron';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { appExecutable } from './app-environment';
import { readSealed, writeSealed } from './credentials';
import type { McpLaunch } from './mcp-clients';
import { validPort } from './local-webdav';

/** The MCP server for AI apps (Settings → AI apps); the window app and `harbor0 mcp` share these. */
export const MCP_FLAG = 'mcp';
export const MCP_UNAVAILABLE = "AI apps (MCP) aren't available for your harbor0 account yet.";
export const DEFAULT_MCP_PORT = 6820;
/** `harbor0 mcp` asks a running app to start the server with this, without showing its window. */
const MCP_START_REQUEST = 'harbor0-mcp-start';
export const mcpStartRequest = { request: MCP_START_REQUEST };
export const isMcpStartRequest = (data: unknown) =>
  (data as { request?: unknown } | null)?.request === MCP_START_REQUEST;
/** The app was opened by `harbor0 mcp`, so it starts in the tray, without a window. */
export const MCP_LAUNCH_ARG = '--opened-for-mcp';

const settingsFile = () => path.join(app.getPath('userData'), 'mcp.json');
const secretsFile = () => path.join(app.getPath('userData'), 'mcp-secret.bin');
/** Text written by AI apps waits here while it uploads. */
export const mcpTempDir = () => path.join(app.getPath('temp'), 'harbor0-mcp');

export type McpSettings = { enabled: boolean; port: number; allowChanges: boolean };
export const parseMcpSettings = (saved: unknown): McpSettings => {
  const value = (saved ?? {}) as Partial<Record<keyof McpSettings, unknown>>;
  return {
    enabled: value.enabled === true,
    port: validPort(value.port) ? value.port : DEFAULT_MCP_PORT,
    allowChanges: value.allowChanges === true,
  };
};
export async function readMcpSettings(): Promise<McpSettings> {
  try {
    return parseMcpSettings(JSON.parse(await readFile(settingsFile(), 'utf8')));
  } catch {
    return parseMcpSettings(undefined);
  }
}
export const writeMcpSettings = (settings: McpSettings) =>
  writeFile(settingsFile(), JSON.stringify(settings) + '\n', { mode: 0o600 });

/**
 * One secret per account, sealed by the OS keychain, and where the signed-in account's server
 * listens, so `harbor0 mcp` can reach it. A different account signed in means a different
 * secret: an AI app set up with the address and secret never reaches someone else's files.
 */
type Secrets = { current?: { userId: string; port: number }; secrets: Record<string, string> };
const newSecret = () => randomBytes(24).toString('base64url');
const readSecrets = async (): Promise<Secrets> =>
  (await readSealed<Secrets>(secretsFile()).catch(() => undefined)) ?? { secrets: {} };

/** The account's secret, noting that its server listens on `port`. */
export async function mcpSecret(userId: string, port: number) {
  const saved = await readSecrets();
  const secret = saved.secrets[userId] ?? newSecret();
  await writeSealed(secretsFile(), {
    current: { userId, port },
    secrets: { ...saved.secrets, [userId]: secret },
  } satisfies Secrets);
  return secret;
}
/** A new secret for the account; AI apps set up with the old one stop working. */
export async function resetMcpSecret(userId: string) {
  const saved = await readSecrets();
  const secret = newSecret();
  await writeSealed(secretsFile(), { ...saved, secrets: { ...saved.secrets, [userId]: secret } });
  return secret;
}
/** Where `harbor0 mcp` connects: the signed-in account's server. */
export async function mcpEndpoint() {
  const saved = await readSecrets();
  const current = saved.current;
  const secret = current && saved.secrets[current.userId];
  return current && secret ? { port: current.port, secret } : undefined;
}

/**
 * Where AI apps on Windows find the stdio bridge (mcp-stdio.ts): a copy in the data folder, as
 * the install folder moves with every Store update. Refreshed whenever it differs from the app's.
 */
export function windowsMcpBridge() {
  const file = path.join(app.getPath('userData'), 'mcp-stdio.cjs');
  try {
    const bundled = readFileSync(path.join(__dirname, 'mcp-stdio.cjs'));
    let current: Buffer | undefined;
    try {
      current = readFileSync(file);
    } catch {
      // Not copied yet.
    }
    if (!current?.equals(bundled)) writeFileSync(file, bundled);
  } catch (error) {
    console.error('Could not copy the MCP bridge for AI apps', error);
  }
  return file;
}

/**
 * How AI apps start `harbor0 mcp`: this app (the AppImage itself on Linux), the Store package's
 * command alias, or the development app.
 *
 * On Windows the app's own main process never sees what arrives on a piped stdin, so AI apps
 * there run harbor0.exe as Node with the bridge script, which works with stdio and asks the app
 * for the server's address (see mcp-stdio.ts).
 */
export function mcpLaunch(): McpLaunch {
  // The Store package's folder can't be run from; its command alias can. By its full path, as
  // AI apps don't all look through PATH the way a terminal does.
  const command = process.windowsStore
    ? process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'harbor0.exe')
      : 'harbor0'
    : app.isPackaged
      ? appExecutable()
      : process.execPath;
  if (process.platform === 'win32' && (app.isPackaged || process.windowsStore))
    return { command, args: [windowsMcpBridge()], env: { ELECTRON_RUN_AS_NODE: '1' } };
  return app.isPackaged || process.windowsStore
    ? { command, args: ['mcp'] }
    : { command, args: [app.getAppPath(), 'mcp'] };
}
