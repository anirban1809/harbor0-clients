import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  LOGIN_ARG,
  desktopExecArg,
  linuxAutostartFile,
  loginItemSupport,
  openedAtLogin,
  readLoginItem,
  refreshLoginItem,
  startsInBackground,
  writeLoginItem,
  type LoginItemApp,
} from '../src/login-item';

/** Electron's login item settings, kept the way each system keeps them. */
function fakeApp(platform: NodeJS.Platform, status?: string): LoginItemApp & { saved?: unknown } {
  let open = false;
  let args: string[] = [];
  const fake: LoginItemApp & { saved?: unknown } = {
    getLoginItemSettings(options) {
      // Windows reports the run key only when the arguments match.
      const matches =
        platform !== 'win32' || JSON.stringify(options?.args ?? []) === JSON.stringify(args);
      return { openAtLogin: open && matches, wasOpenedAtLogin: false, status };
    },
    setLoginItemSettings(settings) {
      fake.saved = settings;
      open = settings.openAtLogin;
      args = settings.args ?? [];
    },
  };
  return fake;
}

describe('open at login', () => {
  it('is offered by packaged Mac and Windows builds, and by Windows Settings for the Store', () => {
    expect(loginItemSupport({ platform: 'darwin', packaged: true })).toBe('app');
    expect(loginItemSupport({ platform: 'win32', packaged: true })).toBe('app');
    expect(loginItemSupport({ platform: 'win32', packaged: true, windowsStore: true })).toBe(
      'windows-settings',
    );
    expect(loginItemSupport({ platform: 'linux', packaged: true })).toBe('none');
    expect(
      loginItemSupport({
        platform: 'linux',
        packaged: true,
        autostartFile: '/home/a/.config/autostart/harbor0.desktop',
        executable: '/opt/harbor0/harbor0',
      }),
    ).toBe('app');
    expect(loginItemSupport({ platform: 'darwin', packaged: false })).toBe('none');
  });

  it('turns on and off on Windows with the argument that keeps the window in the tray', () => {
    const app = fakeApp('win32');
    const host = { platform: 'win32' as const, packaged: true, app };
    expect(readLoginItem(host).enabled).toBe(false);
    expect(writeLoginItem(host, { enabled: true })).toEqual({
      support: 'app',
      enabled: true,
      background: true,
      needsApproval: false,
    });
    expect(app.saved).toEqual({ openAtLogin: true, args: [LOGIN_ARG] });
    expect(writeLoginItem(host, { enabled: false }).enabled).toBe(false);
  });

  it('reports a Mac login item waiting for approval', () => {
    const host = {
      platform: 'darwin' as const,
      packaged: true,
      app: fakeApp('darwin', 'requires-approval'),
    };
    expect(writeLoginItem(host, { enabled: true })).toEqual({
      support: 'app',
      enabled: true,
      background: true,
      needsApproval: true,
    });
  });

  it('can’t be changed where the app doesn’t offer it', () => {
    const host = {
      platform: 'win32' as const,
      packaged: true,
      windowsStore: true,
      app: fakeApp('win32'),
    };
    expect(readLoginItem(host)).toEqual({
      support: 'windows-settings',
      enabled: false,
      background: false,
      needsApproval: false,
    });
    expect(() => writeLoginItem(host, { enabled: true })).toThrow('Not available');
  });

  it('knows a Windows start at login by its argument and a Mac one by the system', () => {
    const windows = { platform: 'win32' as const, packaged: true, app: fakeApp('win32') };
    expect(openedAtLogin(windows, ['harbor0.exe', LOGIN_ARG])).toBe(true);
    expect(openedAtLogin(windows, ['harbor0.exe'])).toBe(false);
    const mac = fakeApp('darwin');
    mac.getLoginItemSettings = () => ({ openAtLogin: true, wasOpenedAtLogin: true });
    expect(openedAtLogin({ platform: 'darwin', packaged: true, app: mac }, [])).toBe(true);
    expect(openedAtLogin({ platform: 'darwin', packaged: false, app: mac }, [])).toBe(false);
  });

  it('starts in the background unless that is turned off', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'login-item-'));
    const host = {
      platform: 'win32' as const,
      packaged: true,
      app: fakeApp('win32'),
      settingsFile: path.join(dir, 'login-item.json'),
    };
    const argv = ['harbor0.exe', LOGIN_ARG];
    expect(readLoginItem(host).background).toBe(true);
    expect(startsInBackground(host, argv)).toBe(true);
    expect(writeLoginItem(host, { background: false }).background).toBe(false);
    expect(startsInBackground(host, argv)).toBe(false);
    // Opened by hand, the window opens whatever the setting.
    writeLoginItem(host, { background: true });
    expect(startsInBackground(host, ['harbor0.exe'])).toBe(false);
  });

  it('writes and removes an XDG autostart entry on Linux', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'login-item-'));
    const autostartFile = linuxAutostartFile({ XDG_CONFIG_HOME: dir }, '/home/a');
    expect(autostartFile).toBe(path.join(dir, 'autostart', 'harbor0.desktop'));
    expect(linuxAutostartFile({}, '/home/a')).toBe('/home/a/.config/autostart/harbor0.desktop');
    const host = {
      platform: 'linux' as const,
      packaged: true,
      app: fakeApp('linux'),
      settingsFile: path.join(dir, 'login-item.json'),
      autostartFile,
      executable: '/home/a/Apps/harbor0 $1.AppImage',
    };
    expect(readLoginItem(host).enabled).toBe(false);
    expect(writeLoginItem(host, { enabled: true })).toEqual({
      support: 'app',
      enabled: true,
      background: true,
      needsApproval: false,
    });
    const entry = readFileSync(autostartFile, 'utf8');
    expect(entry).toContain(`Exec="/home/a/Apps/harbor0 \\\\$1.AppImage" ${LOGIN_ARG}`);
    expect(openedAtLogin(host, ['harbor0', LOGIN_ARG])).toBe(true);
    // Moved since: the entry follows it.
    refreshLoginItem({ ...host, executable: '/opt/harbor0/harbor0' });
    expect(readFileSync(autostartFile, 'utf8')).toContain('Exec="/opt/harbor0/harbor0"');
    // Turned off from the desktop's own startup settings.
    writeFileSync(autostartFile, entry + 'Hidden=true\n');
    expect(readLoginItem(host).enabled).toBe(false);
    expect(writeLoginItem(host, { enabled: false }).enabled).toBe(false);
    expect(() => readFileSync(autostartFile)).toThrow();
  });

  it('quotes Exec arguments the way the desktop entry spec asks', () => {
    expect(desktopExecArg('/opt/harbor0/harbor0')).toBe('"/opt/harbor0/harbor0"');
    expect(desktopExecArg('/a "b"/100%')).toBe('"/a \\\\"b\\\\"/100%%"');
  });
});

// Hoisted above the imports, so it can't use them.
vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

describe('saved WebDAV settings', () => {
  it('remember a connected drive, and default to none', async () => {
    const { parseWebdavSettings } = await import('../src/local-webdav');
    expect(parseWebdavSettings(undefined)).toEqual({ enabled: false, port: 6810, drive: false });
    // Saved before the drive was remembered.
    expect(parseWebdavSettings({ enabled: true, port: 6810 })).toEqual({
      enabled: true,
      port: 6810,
      drive: false,
    });
    expect(parseWebdavSettings({ enabled: true, port: 7000, drive: true })).toEqual({
      enabled: true,
      port: 7000,
      drive: true,
    });
    expect(parseWebdavSettings({ enabled: 'yes', port: 80, drive: 'yes' })).toEqual({
      enabled: false,
      port: 6810,
      drive: false,
    });
  });

  it('remember the drive letter File Explorer gave it, so it reconnects there', async () => {
    const { parseWebdavSettings } = await import('../src/local-webdav');
    expect(
      parseWebdavSettings({ enabled: true, port: 6810, drive: true, driveLetter: 'Y:' }),
    ).toEqual({ enabled: true, port: 6810, drive: true, driveLetter: 'Y:' });
    for (const driveLetter of ['C:', 'y:', 'Y', 'YZ:', 5, '*'])
      expect(parseWebdavSettings({ drive: true, driveLetter })).not.toHaveProperty('driveLetter');
  });
});
