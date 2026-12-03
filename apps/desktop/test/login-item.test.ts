import { describe, expect, it, vi } from 'vitest';
import {
  LOGIN_ARG,
  loginItemSupport,
  openedAtLogin,
  readLoginItem,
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
    expect(loginItemSupport({ platform: 'darwin', packaged: false })).toBe('none');
  });

  it('turns on and off on Windows with the argument that keeps the window in the tray', () => {
    const app = fakeApp('win32');
    const host = { platform: 'win32' as const, packaged: true, app };
    expect(readLoginItem(host).enabled).toBe(false);
    expect(writeLoginItem(host, true)).toEqual({
      support: 'app',
      enabled: true,
      needsApproval: false,
    });
    expect(app.saved).toEqual({ openAtLogin: true, args: [LOGIN_ARG] });
    expect(writeLoginItem(host, false).enabled).toBe(false);
  });

  it('reports a Mac login item waiting for approval', () => {
    const host = {
      platform: 'darwin' as const,
      packaged: true,
      app: fakeApp('darwin', 'requires-approval'),
    };
    expect(writeLoginItem(host, true)).toEqual({
      support: 'app',
      enabled: true,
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
      needsApproval: false,
    });
    expect(() => writeLoginItem(host, true)).toThrow('Not available');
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
