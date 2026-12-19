import { readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The Microsoft Store package's name; see appx.identityName in electron-builder.yml.
const STORE_PACKAGE = 'harbor0.harbor0';

/**
 * The folders harbor0 writes to on its own, for setPrivateFolders: its app data (the journal
 * and caches), and the temporary files it names `harbor0-…`.
 *
 * The app installed from the Microsoft Store doesn't write to its app data folder where it
 * seems to: Windows moves what a Store app writes in AppData to the package's own folder,
 * %LOCALAPPDATA%\Packages\harbor0.harbor0_<id>, and its temporary files there too. A backup of
 * the home folder then saw every write to the journal as a change to back up, and backing it up
 * wrote to the journal again, round and round. That whole folder is harbor0's own.
 */
export function ownFolders(env: {
  platform: NodeJS.Platform;
  userData: string;
  temp: string[];
  localAppData?: string;
  list?: (folder: string) => string[];
}) {
  const folders = [env.userData];
  if (env.platform === 'win32' && env.localAppData) {
    const packages = path.win32.join(env.localAppData, 'Packages');
    let names: string[] = [];
    try {
      names = (env.list ?? readdirSync)(packages);
    } catch {
      // No packages folder: nothing installed from the Store.
    }
    const ours = new RegExp(`^${STORE_PACKAGE.replace('.', '\\.')}_[a-z0-9]+$`, 'i');
    for (const name of names) if (ours.test(name)) folders.push(path.win32.join(packages, name));
  }
  const prefixes = [...new Set([...env.temp, os.tmpdir()])].map((temp) =>
    path.join(temp, 'harbor0-'),
  );
  return { folders, prefixes };
}
