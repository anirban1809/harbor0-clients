import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cliSessionData } from '../src/cli-session';

const appKey = { encrypted_key: 'RFBBUEkBAAAA-app-key' };
function userData() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cli-session-'));
  writeFileSync(
    path.join(dir, 'Local State'),
    JSON.stringify({ os_crypt: appKey, browser: { enabled_labs_experiments: [] } }),
  );
  return dir;
}
const state = (folder: string) =>
  JSON.parse(readFileSync(path.join(folder, 'Local State'), 'utf8'));

describe('CLI Chromium folder', () => {
  it('gets the app’s safeStorage key on Windows, so it opens what the app sealed', () => {
    const dir = userData();
    const folder = cliSessionData(dir, 'mcp-cli', 'win32');
    expect(folder).toBe(path.join(dir, 'mcp-cli'));
    expect(state(folder)).toEqual({ os_crypt: appKey });
  });

  it('replaces a key Chromium made for the folder on its own, keeping the rest', () => {
    const dir = userData();
    const folder = path.join(dir, 'mcp-cli');
    mkdirSync(folder);
    writeFileSync(
      path.join(folder, 'Local State'),
      JSON.stringify({ os_crypt: { encrypted_key: 'its-own' }, other: 1 }),
    );
    cliSessionData(dir, 'mcp-cli', 'win32');
    expect(state(folder)).toEqual({ os_crypt: appKey, other: 1 });
  });

  it('leaves the folder alone on macOS and Linux, and before the app has run', () => {
    const dir = userData();
    cliSessionData(dir, 'mcp-cli', 'darwin');
    cliSessionData(dir, 'webdav-cli', 'linux');
    expect(existsSync(path.join(dir, 'mcp-cli'))).toBe(false);
    expect(existsSync(path.join(dir, 'webdav-cli'))).toBe(false);
    const fresh = mkdtempSync(path.join(tmpdir(), 'cli-session-'));
    expect(cliSessionData(fresh, 'mcp-cli', 'win32')).toBe(path.join(fresh, 'mcp-cli'));
    expect(existsSync(path.join(fresh, 'mcp-cli'))).toBe(false);
  });
});

describe('stopping a command', () => {
  it('prints once, exits, and throws so the code after it never runs', async () => {
    vi.resetModules();
    const { exitWith, CliExit } = await import('../src/cli-session');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let after = false;
      expect(() => {
        try {
          exitWith('Turn on AI apps.');
          after = true;
        } catch (caught) {
          // A catch around it that stops with the error's own message.
          exitWith((caught as Error).message);
        }
      }).toThrow(CliExit);
      expect(after).toBe(false);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith('Turn on AI apps.');
      expect(exit).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });
});
