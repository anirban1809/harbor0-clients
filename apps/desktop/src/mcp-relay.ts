import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';

/**
 * Passes MCP messages between the AI app (`local`, over stdio) and the harbor0 app's server
 * (`remote`, over HTTP) unchanged. A request the server can't take gets an error answer, so the
 * AI app is never left waiting.
 */
export function relay(
  local: Transport,
  remote: Transport & { setProtocolVersion?: (version: string) => void },
  hooks: { onEnd: (reason?: string) => void; explain: (error: unknown) => string },
) {
  let ended = false;
  const end = (reason?: string) => {
    if (ended) return;
    ended = true;
    hooks.onEnd(reason);
  };
  local.onmessage = (message: JSONRPCMessage) => {
    remote.send(message).catch((error: unknown) => {
      if (isJSONRPCRequest(message))
        void local.send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32000, message: hooks.explain(error) },
        });
    });
  };
  remote.onmessage = (message: JSONRPCMessage) => {
    // Later requests carry the version the server agreed to, as MCP over HTTP asks.
    const version = isJSONRPCResultResponse(message)
      ? (message.result as { protocolVersion?: unknown }).protocolVersion
      : undefined;
    if (typeof version === 'string') remote.setProtocolVersion?.(version);
    void local.send(message);
  };
  local.onclose = () => {
    void remote.close().catch(() => {});
    end();
  };
  remote.onerror = (error) => {
    // A dropped notification stream is opened again on the next request; nothing to end.
    hooks.explain(error);
  };
  local.onerror = () => {};
  return Promise.all([remote.start(), local.start()]);
}
