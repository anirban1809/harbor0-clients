import { Worker } from 'node:worker_threads';
import path from 'node:path';
import type { E2eeVaultView } from '../../../packages/api-client/src/e2ee-transport';
import type { ToolActivity } from './mcp-tools';
import type { McpHostMessage, McpWorkerConfig, McpWorkerMessage } from './mcp-worker';

const STOP_TIMEOUT_MS = 10_000;
const START_TIMEOUT_MS = 30_000;

/**
 * The MCP server for AI apps, run on its own thread (mcp-worker.ts) as the WebDAV server is, so
 * a long tool call never holds up the window and a busy window never holds up an AI app.
 */
export class McpHost {
  private worker?: Worker;
  private started = false;
  constructor(
    private hooks: {
      /** An access token for the account; a fresh one when `refresh` is set. */
      token: (refresh: boolean) => Promise<string>;
      vault: () => E2eeVaultView;
      onError: (message: string) => void;
      /** Each tool call, for the activity list in Settings. */
      onActivity: (activity: ToolActivity) => void;
      /** An AI app changed My Drive. */
      onChanged: () => void;
      /** The thread ended without stop() being called. */
      onExit: (reason: string) => void;
      /** For tests: how long a start may take. */
      startTimeoutMs?: number;
      /** The bundled worker; mcp-worker.cjs beside the main bundle. */
      script?: string;
    },
  ) {}

  get running() {
    return !!this.worker && this.started;
  }

  async start(config: McpWorkerConfig) {
    await this.stop();
    const worker = new Worker(this.hooks.script ?? path.join(__dirname, 'mcp-worker.cjs'));
    this.worker = worker;
    const post = (message: McpHostMessage) => worker.postMessage(message);
    let late: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve, reject) => {
      worker.on('message', (message: McpWorkerMessage) => {
        switch (message.type) {
          case 'started':
            this.started = true;
            return resolve();
          case 'failed':
            return reject(new Error(message.message));
          case 'token':
            this.hooks.token(message.refresh).then(
              (token) => post({ type: 'token', id: message.id, token }),
              (error) => post({ type: 'token', id: message.id, error: (error as Error).message }),
            );
            return;
          case 'error':
            return this.hooks.onError(message.message);
          case 'activity':
            return this.hooks.onActivity(message.activity);
          case 'changed':
            return this.hooks.onChanged();
        }
      });
      worker.once('error', (error) => reject(error));
      // A thread that neither starts nor fails (stuck making its folder on a drive that stopped
      // answering, say) would leave every later change to the server, and signing out, waiting.
      late = setTimeout(
        () => reject(new Error('The MCP server didn’t start in time.')),
        this.hooks.startTimeoutMs ?? START_TIMEOUT_MS,
      );
      worker.once('exit', (code) => {
        if (this.worker !== worker) return;
        this.worker = undefined;
        const wasRunning = this.started;
        this.started = false;
        if (wasRunning) this.hooks.onExit(`The MCP server stopped (exit code ${code}).`);
        reject(new Error(`The MCP server couldn't start (exit code ${code}).`));
      });
      post({ type: 'start', config, vault: this.hooks.vault() });
    })
      .finally(() => clearTimeout(late))
      .catch(async (error) => {
        await this.stop();
        throw error;
      });
  }

  /** The account's encryption changed, or it was locked or unlocked. */
  updateVault() {
    this.worker?.postMessage({ type: 'vault', vault: this.hooks.vault() } satisfies McpHostMessage);
  }

  /** Changing tools are offered to AI apps, or no longer. */
  allowChanges(allow: boolean) {
    this.worker?.postMessage({ type: 'allow-changes', allow } satisfies McpHostMessage);
  }

  /** Something changed elsewhere: listings are read again. */
  forget() {
    this.worker?.postMessage({ type: 'forget' } satisfies McpHostMessage);
  }

  async stop() {
    const worker = this.worker;
    this.worker = undefined;
    this.started = false;
    if (!worker) return;
    const stopped = new Promise<void>((resolve) => {
      worker.on('message', (message: McpWorkerMessage) => {
        if (message.type === 'stopped') resolve();
      });
      worker.once('exit', () => resolve());
    });
    worker.postMessage({ type: 'stop' } satisfies McpHostMessage);
    const timer = setTimeout(() => void worker.terminate(), STOP_TIMEOUT_MS);
    await stopped;
    clearTimeout(timer);
    await worker.terminate();
  }

  /** For quitting, which can't wait. */
  kill() {
    void this.worker?.terminate();
    this.worker = undefined;
    this.started = false;
  }
}
