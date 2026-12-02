/**
 * "Open harbor0 when you log in": macOS adds the app to Login Items, the Windows installer build
 * adds a run key. Both start it in the tray, with sync and the WebDAV server running and no
 * window. A Store package can't write a run key, so its manifest declares a startup task that
 * people turn on in Windows Settings instead. Linux isn't offered.
 */
export const LOGIN_ARG = '--opened-at-login';

export type LoginItemState = {
  /** Where the setting is offered: by the app, by Windows Settings (Store), or not at all. */
  support: 'app' | 'windows-settings' | 'none';
  enabled: boolean;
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
};

export function loginItemSupport(host: Omit<LoginItemHost, 'app'>): LoginItemState['support'] {
  if (!host.packaged) return 'none';
  if (host.platform === 'darwin') return 'app';
  if (host.platform === 'win32') return host.windowsStore ? 'windows-settings' : 'app';
  return 'none';
}

// Windows matches the run key's arguments too, so they're asked for as they were saved.
const options = (platform: NodeJS.Platform) =>
  platform === 'win32' ? { args: [LOGIN_ARG] } : undefined;

export function readLoginItem(host: LoginItemHost): LoginItemState {
  const support = loginItemSupport(host);
  if (support !== 'app') return { support, enabled: false, needsApproval: false };
  const settings = host.app.getLoginItemSettings(options(host.platform));
  return {
    support,
    enabled: settings.openAtLogin,
    needsApproval: host.platform === 'darwin' && settings.status === 'requires-approval',
  };
}

export function writeLoginItem(host: LoginItemHost, enabled: boolean): LoginItemState {
  if (loginItemSupport(host) !== 'app') throw new Error('Not available on this system.');
  host.app.setLoginItemSettings({ openAtLogin: enabled, ...options(host.platform) });
  return readLoginItem(host);
}

/** Started by logging in, so the window stays in the tray until opened. */
export function openedAtLogin(host: LoginItemHost, argv: readonly string[]) {
  if (loginItemSupport(host) !== 'app') return false;
  if (host.platform === 'win32') return argv.includes(LOGIN_ARG);
  return host.app.getLoginItemSettings().wasOpenedAtLogin === true;
}
