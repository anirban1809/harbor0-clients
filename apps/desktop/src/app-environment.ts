import { app } from 'electron';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { sqliteTempFolder } from './journal-tidy';
import {
  desktopConfiguration,
  loadDesktopEnvironment,
  loadBundledDesktopConfiguration,
} from './config';

/**
 * Names the app, picks its data folder and loads its connection settings. The window app and
 * `harbor0 webdav` both run this first, so they share credentials and settings.
 */
export function prepareAppEnvironment() {
  // Chromium keeps secrets in KWallet on KDE and in the Secret Service (GNOME Keyring, KeePassXC…)
  // on desktops it recognises, but falls back to plain text on the rest (Sway, i3, Hyprland…) even
  // when a keyring is running there. Ask for the Secret Service there; --password-store still
  // wins. Here rather than in the window app, so `harbor0 mcp` and `harbor0 webdav` open the
  // same keyring the app sealed their secrets with.
  if (
    process.platform === 'linux' &&
    !app.commandLine.hasSwitch('password-store') &&
    !/KDE/i.test(process.env.XDG_CURRENT_DESKTOP ?? '')
  )
    app.commandLine.appendSwitch('password-store', 'gnome-libsecret');
  // Keep existing credentials and sync state when the display name changes.
  const legacyDataPath = app.isPackaged
    ? path.join(app.getPath('appData'), 'Harbor')
    : app.getPath('userData');
  const userDataPath = existsSync(legacyDataPath) ? legacyDataPath : app.getPath('userData');
  app.setName('harbor0');
  app.setPath('userData', userDataPath);
  // SQLite reads this once, when the first database opens, so it is set before any does.
  const sqliteTemp = sqliteTempFolder(userDataPath);
  if (sqliteTemp) {
    try {
      mkdirSync(sqliteTemp, { recursive: true, mode: 0o700 });
      process.env.SQLITE_TMPDIR = sqliteTemp;
    } catch {
      // SQLite falls back to the system's temp folder, as before.
    }
  }
  // Development launches load public connection settings beside package.json.
  // Packaged applications load public release settings, with shell overrides.
  if (!app.isPackaged) loadDesktopEnvironment(path.resolve(__dirname, '..'), process.env);
  else loadBundledDesktopConfiguration(__dirname, process.env);
  return desktopConfiguration(process.env, app.isPackaged);
}

/**
 * The file that starts this app, for commands other apps run and for starting it again. An
 * AppImage runs from a mount that changes each time it opens and goes away when it closes, so
 * that is the AppImage file itself.
 */
export function appExecutable() {
  const appImage =
    process.platform === 'linux' && app.isPackaged ? process.env.APPIMAGE : undefined;
  return appImage || process.execPath;
}
