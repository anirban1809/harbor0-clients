import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { parentPort } from 'node:worker_threads';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ApiClient, ApiError, createTransport } from '@harbor/api-client';
import { e2eeTransport, type E2eeVaultView } from '../../../packages/api-client/src/e2ee-transport';
import { apiDrive } from './drive-dav-api';
import { apiCatalog, placesDrive } from './drive-dav-places';
import { admit } from './mcp-access';
import { DriveTools, registerDriveTools, type ToolActivity } from './mcp-tools';
import { retrying } from './retry';
import { transferKeys } from './transfers';

/** What the MCP thread needs to start. */
export type McpWorkerConfig = {
  apiUrl: string;
  port: number;
  /** AI apps send it as `Authorization: Bearer <secret>`. */
  secret: string;
  /** Changing tools are listed and allowed. */
  allowChanges: boolean;
  /** Where text written by AI apps waits while it uploads. */
  tempDir: string;
  /** The app's version, which AI apps show beside the server's name. */
  version: string;
};
export type McpHostMessage =
  | { type: 'start'; config: McpWorkerConfig; vault: E2eeVaultView }
  | { type: 'vault'; vault: E2eeVaultView }
  | { type: 'token'; id: number; token?: string; error?: string }
  | { type: 'allow-changes'; allow: boolean }
  | { type: 'forget' }
  | { type: 'stop' };
export type McpWorkerMessage =
  | { type: 'started' }
  | { type: 'failed'; message: string }
  | { type: 'token'; id: number; refresh: boolean }
  | { type: 'error'; message: string }
  | { type: 'activity'; activity: ToolActivity }
  | { type: 'changed' }
  | { type: 'stopped' };

/** Tool calls carry whole text files; anything larger than this is refused unread. */
const BODY_LIMIT = 16 * 1024 * 1024;

/**
 * The MCP server for AI apps, on a thread of its own as the WebDAV server is (dav-worker.ts).
 * It reads the drive through its own API client: names are decrypted by the transport and file
 * contents as they're read, with the account's keys from the main thread, so the keys never
 * leave the app. It listens on 127.0.0.1 only and answers only requests carrying the secret.
 */
const port = parentPort!;
const send = (message: McpWorkerMessage) => port.postMessage(message);

let vault: E2eeVaultView = { enabled: false };
transferKeys.upload = () => (vault.enabled && !vault.decrypting ? vault.keys : undefined);
transferKeys.read = () => (vault.enabled ? vault.keys : undefined);

// As in dav-worker.ts: the token comes from the main thread and is reused for a few minutes.
const TOKEN_REUSE_MS = 4 * 60_000;
let token: { value: string; at: number } | undefined;
let asked = 0;
const waiting = new Map<number, { resolve: (token: string) => void; reject: (e: Error) => void }>();
function askToken(refresh: boolean) {
  const id = ++asked;
  return new Promise<string>((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    send({ type: 'token', id, refresh });
  }).then((value) => {
    token = { value, at: Date.now() };
    return value;
  });
}

let config: McpWorkerConfig | undefined;
let tools: DriveTools | undefined;
let http: Server | undefined;
let allowChanges = false;
/** Servers of open sessions, told when changes are turned on or off. */
const sessions = new Map<
  string,
  { transport: StreamableHTTPServerTransport; refresh: () => void }
>();

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new Error('Request too large.');
    chunks.push(chunk);
  }
  if (!size) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

function newSession() {
  const server = new McpServer(
    { name: 'harbor0', version: config!.version },
    {
      instructions:
        'Files in the person’s harbor0 My Drive. Paths start at / (My Drive). Synced, backed-up and archived folders are under /Synced Folders, /Backups and /Archives. Changes may be turned off by the person; deleting moves items to the harbor0 Trash.',
    },
  );
  const { refresh } = registerDriveTools(server, tools!, {
    allowChanges: () => allowChanges,
    onActivity: (activity) => send({ type: 'activity', activity }),
  });
  const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
    onsessioninitialized: (id) => void sessions.set(id, { transport, refresh }),
  });
  transport.onclose = () => {
    if (transport.sessionId) sessions.delete(transport.sessionId);
  };
  return { server, transport };
}

const reply = (response: ServerResponse, status: number, message: string) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
};

async function handle(request: IncomingMessage, response: ServerResponse) {
  const refused = admit(request, config!);
  if (refused) return reply(response, refused.status, refused.message);
  const sessionId = request.headers['mcp-session-id'];
  const open = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
  if (request.method === 'POST') {
    let body: unknown;
    try {
      body = await readBody(request);
    } catch (error) {
      return reply(response, 400, (error as Error).message);
    }
    if (open) return open.transport.handleRequest(request, response, body);
    if (typeof sessionId === 'string')
      return reply(response, 404, 'Session not found. Connect again.');
    // A new connection: the request is the client's `initialize`.
    const { server, transport } = newSession();
    await server.connect(transport);
    return transport.handleRequest(request, response, body);
  }
  if (request.method === 'GET' || request.method === 'DELETE') {
    if (!open) return reply(response, 404, 'Session not found. Connect again.');
    return open.transport.handleRequest(request, response);
  }
  response.writeHead(405, { allow: 'GET, POST, DELETE' }).end();
}

async function start(next: McpWorkerConfig) {
  config = next;
  allowChanges = next.allowChanges;
  const transport = retrying(
    createTransport(
      next.apiUrl,
      async () => (token && Date.now() - token.at < TOKEN_REUSE_MS ? token.value : askToken(false)),
      async () => void (await askToken(true)),
    ),
  );
  const api = new ApiClient(
    e2eeTransport(transport, { vault: () => vault, onAccount: () => {}, strict: true }),
  );
  tools = new DriveTools({
    drive: placesDrive(apiDrive(api), apiCatalog(api)),
    tempDir: next.tempDir,
    onChanged: () => send({ type: 'changed' }),
  });
  http = createServer((request, response) => {
    handle(request, response).catch((error) => {
      send({ type: 'error', message: describe(error) });
      if (!response.headersSent) reply(response, 500, 'Something went wrong in harbor0.');
      else response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    http!.once('error', reject);
    http!.listen(next.port, '127.0.0.1', () => {
      http!.off('error', reject);
      resolve();
    });
  });
}

async function stop() {
  for (const { transport } of sessions.values()) await transport.close().catch(() => {});
  sessions.clear();
  const server = http;
  http = undefined;
  if (server)
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
}

const describe = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

port.on('message', (message: McpHostMessage) => {
  switch (message.type) {
    case 'start':
      vault = message.vault;
      start(message.config).then(
        () => send({ type: 'started' }),
        (error) =>
          send({
            type: 'failed',
            message:
              (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
                ? `Port ${message.config.port} is in use by another program.`
                : (error as Error).message,
          }),
      );
      break;
    case 'vault':
      vault = message.vault;
      tools?.forget();
      break;
    case 'token': {
      const request = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.token) request?.resolve(message.token);
      else request?.reject(new ApiError('SESSION_ENDED', message.error ?? 'Signed out.', 401));
      break;
    }
    case 'allow-changes':
      allowChanges = message.allow;
      // Open sessions list the changing tools, or stop listing them, and their AI apps are told.
      for (const session of sessions.values()) session.refresh();
      break;
    case 'forget':
      tools?.forget();
      break;
    case 'stop':
      void stop().finally(() => send({ type: 'stopped' }));
      break;
  }
});
