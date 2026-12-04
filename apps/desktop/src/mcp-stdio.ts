import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { MCP_PATH } from './mcp-access';
import { MCP_ENDPOINT_ARG, MCP_ENDPOINT_LINE } from './mcp-endpoint';
import { relay } from './mcp-relay';

/**
 * `harbor0 mcp` on Windows, where AI apps start harbor0.exe as Node (ELECTRON_RUN_AS_NODE=1):
 * the app's own main process can't read a pipe on stdin there, so AI apps never got an answer.
 * As Node, stdin and stdout work. This process has no keychain, so it asks harbor0.exe as the app
 * (`harbor0 mcp --endpoint`) to start the app if needed, wait for its MCP server and report the
 * address and secret on stderr, then relays MCP between stdio and that server like `harbor0 mcp`.
 *
 * Run from a copy in the data folder (windowsMcpBridge); nothing here may import Electron.
 */
const prefix = 'harbor0 mcp: ';

function endpoint(): Promise<{ port: number; secret: string }> {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // A Store install runs from its command alias; the package folder itself can't be run from.
  const store = /\\WindowsApps\\/i.test(process.execPath) && process.env.LOCALAPPDATA;
  const command = store
    ? path.join(store, 'Microsoft', 'WindowsApps', 'harbor0.exe')
    : process.execPath;
  const child = spawn(command, ['mcp', MCP_ENDPOINT_ARG], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    let found = false;
    createInterface({ input: child.stderr }).on('line', (line) => {
      if (line.startsWith(MCP_ENDPOINT_LINE)) {
        found = true;
        resolve(JSON.parse(line.slice(MCP_ENDPOINT_LINE.length)));
      } else if (line.trim()) console.error(line);
    });
    child.on('error', reject);
    // The app said why on stderr, passed on above.
    child.on('exit', (code) => {
      if (!found) reject(new Error(`The harbor0 app couldn’t be reached (exit ${code}).`));
    });
  });
}

async function main() {
  // The AI app closed its end: nothing more can arrive.
  process.stdin.on('end', () => process.exit(0));
  const { port, secret } = await endpoint();
  const remote = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MCP_PATH}`), {
    requestInit: { headers: { Authorization: `Bearer ${secret}` } },
  });
  await relay(new StdioServerTransport(), remote, {
    explain: (error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(prefix + message);
      return /fetch failed|ECONNREFUSED/i.test(message)
        ? 'The harbor0 app closed or turned off AI apps. Open harbor0, then try again.'
        : message;
    },
    onEnd: () => process.exit(0),
  });
}

main().catch((error: unknown) => {
  console.error(prefix + (error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
