/**
 * How the Windows stdio bridge (mcp-stdio.ts, running as Node) learns where the app's MCP server
 * is: it runs `harbor0 mcp --endpoint`, which waits for the server and writes one line to stderr.
 * No Electron here, so both sides can import it.
 */
export const MCP_ENDPOINT_ARG = '--endpoint';
export const MCP_ENDPOINT_LINE = 'HARBOR0_MCP_ENDPOINT ';
