import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * "Open harbor0 when you log in": macOS adds the app to Login Items, the Windows installer build
 * adds a run key, and Linux writes an XDG autostart entry (~/.config/autostart). By default all
 * three start it in the background, in the tray with sync and the WebDAV server running and no
 * window; "Start in the background" turned off opens the window too. A Store package can't write a
 * run key, so its manifest declares a startup task that people turn on in Windows Settings instead,
 * and its starts can't be told apart from a click, so they always open the window.
 */
export const LOGIN_ARG = '--opened-at-login';

export type LoginItemState = {
  /** Where the setting is offered: by the app, by Windows Settings (Store), or not at all. */
  support: 'app' | 'windows-settings' | 'none';
  enabled: boolean;
  /** Started at login, harbor0 stays in the tray instead of opening its window. On by default. */
  background: boolean;
  /** macOS: turned on, but waiting for approval in System Settings → Login Items. */
  needsApproval: boolean;
};

/** The parts of Electron's app this uses, so it can be tested without Electron. */
export type LoginItemApp = {
  getLoginItemSettings(options?: { args?: string[] }): {
    openAtLogin: boolean;
    wasOpenedAtLogin?: boolean;
    status?: string;
  };
  setLoginItemSettings(settings: { openAtLogin: boolean; args?: string[] }): void;
};
export type LoginItemHost = {
  platform: NodeJS.Platform;
  /** Development runs would add Electron itself to Login Items, so only packaged builds offer it. */
  packaged: boolean;
  windowsStore?: boolean;
  app: LoginItemApp;
  /** Where "Start in the background" is kept; without one it is always on. */
  settingsFile?: string;
  /** Linux: the autostart entry, such as ~/.config/autostart/harbor0.desktop. */
  autostartFile?: string;
  /** Linux: what the autostart entry runs (the AppImage, or the installed binary). */
  executable?: string;
};

export function loginItemSupport(
  host: Omit<LoginItemHost, 'app' | 'settingsFile'>,
): LoginItemState['support'] {
  if (!host.packaged) return 'none';
  if (host.platform === 'darwin') return 'app';
  if (host.platform === 'win32') return host.windowsStore ? 'windows-settings' : 'app';
  if (host.platform === 'linux' && host.autostartFile && host.executable) return 'app';
  return 'none';
}

// Windows matches the run key's arguments too, so they're asked for as they were saved.
const options = (platform: NodeJS.Platform) =>
  platform === 'win32' ? { args: [LOGIN_ARG] } : undefined;

/** The autostart directory the XDG spec names: $XDG_CONFIG_HOME/autostart, or ~/.config/autostart. */
export const linuxAutostartFile = (env: NodeJS.ProcessEnv, home: string) =>
  path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'autostart', 'harbor0.desktop');

/**
 * One argument of a desktop entry's Exec key: quoted, with the characters the spec reserves
 * escaped, then escaped again as a string value. `%` is doubled, since it starts a field code.
 */
export function desktopExecArg(value: string) {
  const quoted = `"${value.replace(/["`$\\]/g, (c) => `\\${c}`)}"`;
  return quoted.replace(/\\/g, '\\\\').replace(/%/g, '%%');
}

export function linuxAutostartEntry(executable: string) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=harbor0',
    'Comment=Sync, backups and the local WebDAV server',
    `Exec=${desktopExecArg(executable)} ${LOGIN_ARG}`,
    'Icon=harbor0',
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

function readText(file: string) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function linuxEnabled(file: string) {
  const entry = readText(file);
  // Desktops turn an entry off by marking it rather than deleting it.
  return (
    entry !== undefined &&
    !/^Hidden\s*=\s*true\s*$/m.test(entry) &&
    !/^X-GNOME-Autostart-enabled\s*=\s*false\s*$/m.test(entry)
  );
}

function readBackground(host: LoginItemHost) {
  if (!host.settingsFile) return true;
  try {
    return JSON.parse(readFileSync(host.settingsFile, 'utf8')).background !== false;
  } catch {
    return true;
  }
}

export function readLoginItem(host: LoginItemHost): LoginItemState {
  const support = loginItemSupport(host);
  if (support !== 'app') return { support, enabled: false, background: false, needsApproval: false };
  const background = readBackground(host);
  if (host.platform === 'linux')
    return { support, enabled: linuxEnabled(host.autostartFile!), background, needsApproval: false };
  const settings = host.app.getLoginItemSettings(options(host.platform));
  return {
    support,
    enabled: settings.openAtLogin,
    background,
    needsApproval: host.platform === 'darwin' && settings.status === 'requires-approval',
  };
}

export function writeLoginItem(
  host: LoginItemHost,
  change: { enabled?: boolean; background?: boolean },
): LoginItemState {
  if (loginItemSupport(host) !== 'app') throw new Error('Not available on this system.');
  if (change.background !== undefined) {
    if (!host.settingsFile) throw new Error('Not available on this system.');
    writeFileSync(host.settingsFile, JSON.stringify({ background: change.background }) + '\n', {
      mode: 0o600,
    });
  }
  if (change.enabled !== undefined) {
    if (host.platform === 'linux') {
      const file = host.autostartFile!;
      if (change.enabled) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, linuxAutostartEntry(host.executable!));
      } else rmSync(file, { force: true });
    } else host.app.setLoginItemSettings({ openAtLogin: change.enabled, ...options(host.platform) });
  }
  return readLoginItem(host);
}

/**
 * An AppImage moved since it was set up would leave the autostart entry pointing at nothing, so
 * each start rewrites an entry that runs something else.
 */
export function refreshLoginItem(host: LoginItemHost) {
  if (host.platform !== 'linux' || loginItemSupport(host) !== 'app') return;
  const file = host.autostartFile!;
  if (!linuxEnabled(file)) return;
  const entry = linuxAutostartEntry(host.executable!);
  if (readText(file) !== entry) writeFileSync(file, entry);
}

/** Started by logging in. */
export function openedAtLogin(host: LoginItemHost, argv: readonly string[]) {
  if (loginItemSupport(host) !== 'app') return false;
  if (host.platform === 'win32' || host.platform === 'linux') return argv.includes(LOGIN_ARG);
  return host.app.getLoginItemSettings().wasOpenedAtLogin === true;
}

/** Started by logging in with "Start in the background" on, so the window stays in the tray. */
export const startsInBackground = (host: LoginItemHost, argv: readonly string[]) =>
  openedAtLogin(host, argv) && readBackground(host);
