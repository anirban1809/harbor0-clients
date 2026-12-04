import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

/** The path AI apps connect to: http://127.0.0.1:<port>/mcp */
export const MCP_PATH = '/mcp';

const sameSecret = (given: string, expected: string) => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * Only programs on this computer that know the secret get in. A browser page could reach
 * 127.0.0.1 too, so requests from web pages (an Origin header) and requests addressed to any
 * other host name (DNS rebinding) are refused before the secret is checked.
 */
export function admit(
  request: Pick<IncomingMessage, 'headers' | 'url'>,
  expected: { port: number; secret: string },
): { status: number; message: string } | undefined {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (url.pathname !== MCP_PATH) return { status: 404, message: 'Not found.' };
  const host = request.headers.host ?? '';
  const hosts = [`127.0.0.1:${expected.port}`, `localhost:${expected.port}`];
  if (!hosts.includes(host.toLowerCase())) return { status: 403, message: 'Wrong host.' };
  const origin = request.headers.origin;
  if (origin && !hosts.some((h) => origin.toLowerCase() === `http://${h}`))
    return { status: 403, message: 'Web pages can’t use this server.' };
  const auth = request.headers.authorization ?? '';
  const given = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() ?? '';
  if (!given || !sameSecret(given, expected.secret))
    return {
      status: 401,
      message: 'The secret is missing or wrong. Copy it from the harbor0 app.',
    };
  return undefined;
}
