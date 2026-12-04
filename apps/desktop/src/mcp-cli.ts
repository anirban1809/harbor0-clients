import { app } from 'electron';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { appExecutable, prepareAppEnvironment } from './app-environment';
import { cliSessionData } from './cli-session';
import { keychainReady } from './credentials';
import { MCP_LAUNCH_ARG, mcpEndpoint, mcpStartRequest, readMcpSettings } from './local-mcp';
import { MCP_PATH } from './mcp-access';
import { MCP_ENDPOINT_ARG, MCP_ENDPOINT_LINE } from './mcp-endpoint';
import { relay } from './mcp-relay';

const usage = `Usage: harbor0 mcp

Connects an AI app (Claude, Cursor and others) to your harbor0 files over MCP, through stdin
and stdout. AI apps run this command themselves; add it to the app's MCP settings, or use the
buttons in harbor0 → Settings → AI apps.

The harbor0 app does the work: it opens in the tray if it isn't running, and it decrypts
end-to-end encrypted files on this computer.`;

/** How long to wait for the app to start and its server to answer. */
const START_WAIT_MS = 60_000;

/** Thrown after process.exit, which in Electron lets the code after it run before the exit. */
export class CliExit extends Error {}

function fail(message: string, code = 1): never {
  // stdout carries MCP messages only; the AI app shows what went to stderr in its logs.
  console.error(`harbor0 mcp: ${message}`);
  process.exit(code);
  throw new CliExit(message);
}

/** `harbor0 mcp`: relays MCP between an AI app over stdio and the harbor0 app's server. */
export async function runMcpCli(args: string[]) {
  if (args.includes('--help') || args.includes('-h')) {
    console.error(usage);
    process.exit(0);
  }
  // Electron and Chromium switches (--user-data-dir=…) arrive here too and are theirs.
  const unknown = args.find((arg) => !arg.startsWith('--'));
  if (unknown) fail(`Unknown argument ${unknown}.\n\n${usage}`, 2);
  // Anything printed by shared code would corrupt the MCP stream on stdout.
  console.log = console.error;
  console.info = console.error;
  const { configured, configurationError } = prepareAppEnvironment();
  // Chromium keeps its own caches in the data folder; a running app has those open.
  app.setPath('sessionData', cliSessionData(app.getPath('userData'), 'mcp-cli'));
  app.dock?.hide();
  await app.whenReady();
  if (!configured) fail(configurationError);
  if (!keychainReady()) fail('harbor0 needs an OS keychain to keep the MCP secret.');

  const endpoint = await waitForServer();
  if (args.includes(MCP_ENDPOINT_ARG)) {
    // For the Windows bridge (mcp-stdio.ts), which does the relaying itself.
    process.stderr.write(`${MCP_ENDPOINT_LINE}${JSON.stringify(endpoint)}\n`, () =>
      process.exit(0),
    );
    return;
  }
  const remote = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${endpoint.port}${MCP_PATH}`),
    { requestInit: { headers: { Authorization: `Bearer ${endpoint.secret}` } } },
  );
  const local = new StdioServerTransport();
  const explain = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`harbor0 mcp: ${message}`);
    return /fetch failed|ECONNREFUSED/i.test(message)
      ? 'The harbor0 app closed or turned off AI apps. Open harbor0, then try again.'
      : message;
  };
  await relay(local, remote, {
    explain,
    onEnd: () => process.exit(0),
  });
}

/**
 * Starts the app when it isn't running, or asks the running one to start its server, then
 * waits until the server answers with this account's secret.
 */
async function waitForServer() {
  if (app.requestSingleInstanceLock(mcpStartRequest)) {
    // Not running: open it in the tray, where it signs in and starts the server itself.
    app.releaseSingleInstanceLock();
    const settings = await readMcpSettings();
    if (!settings.enabled) fail(turnOn);
    // The AppImage itself, not its mount, which goes away when this command ends.
    spawn(
      app.isPackaged ? appExecutable() : process.execPath,
      [
        ...(app.isPackaged ? [] : [app.getAppPath()]),
        MCP_LAUNCH_ARG,
        // The same data folder, when one was chosen (development profiles).
        ...process.argv.filter((arg) => arg.startsWith('--user-data-dir=')),
      ],
      { detached: true, stdio: 'ignore' },
    ).unref();
  }
  const deadline = Date.now() + START_WAIT_MS;
  let last = '';
  while (Date.now() < deadline) {
    const endpoint = await mcpEndpoint().catch(() => undefined);
    if (endpoint) {
      try {
        const response = await fetch(`http://127.0.0.1:${endpoint.port}${MCP_PATH}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${endpoint.secret}` },
          signal: AbortSignal.timeout(5_000),
        });
        await response.body?.cancel();
        // Any answer but a refused secret means the server is up; GET without a session is 404.
        if (response.status !== 401 && response.status !== 403) return endpoint;
        last = 'The harbor0 app refused the secret.';
      } catch {
        last = '';
      }
    }
    await delay(500);
  }
  const settings = await readMcpSettings();
  fail(
    !settings.enabled
      ? turnOn
      : last ||
          'The harbor0 app didn’t start its MCP server. Check that it’s signed in and that Settings → AI apps shows it running.',
  );
}
const turnOn = 'Turn on AI apps in the harbor0 app (Settings → AI apps), then try again.';
