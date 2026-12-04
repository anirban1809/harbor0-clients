import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The Chromium data folder for `harbor0 mcp` and `harbor0 webdav`, beside the app's own: the
 * running app has the caches in its own folder open.
 *
 * On Windows, Chromium keeps the key safeStorage seals secrets with in the data folder's
 * `Local State` (os_crypt.encrypted_key, itself protected for this Windows user). A folder of its
 * own would get a new key and could not open the secrets the app sealed (the MCP secret, the
 * WebDAV access key), so the app's key is copied in before Chromium starts. macOS and Linux keep
 * the key in the system keychain, where every harbor0 process finds the same one.
 *
 * Call before the app is ready, with the result passed to app.setPath('sessionData', …).
 */
export function cliSessionData(userData: string, name: string, platform = process.platform) {
  const folder = path.join(userData, name);
  if (platform !== 'win32') return folder;
  try {
    const appState = JSON.parse(readFileSync(path.join(userData, 'Local State'), 'utf8'));
    const key = appState?.os_crypt;
    if (!key || typeof key !== 'object') return folder;
    const file = path.join(folder, 'Local State');
    let state: Record<string, unknown> = {};
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) state = saved;
    } catch {
      // Not there yet, or unreadable: written fresh.
    }
    if (JSON.stringify(state.os_crypt) === JSON.stringify(key)) return folder;
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, JSON.stringify({ ...state, os_crypt: key }));
  } catch {
    // The app hasn't run yet: there is nothing sealed to open.
  }
  return folder;
}

/** Thrown after process.exit, which in Electron lets the code after it run before the exit. */
export class CliExit extends Error {}
let exiting = false;
/**
 * Prints why the command stops and exits. Throws, so nothing after the call runs; a catch that
 * calls it again with the thrown error only throws again.
 */
export function exitWith(message: string, code = 1): never {
  if (!exiting) {
    exiting = true;
    console.error(message);
    process.exit(code);
  }
  throw new CliExit(message);
}
