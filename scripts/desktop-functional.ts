import {
  _electron as electron,
  expect,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, realpath, stat, rm, utimes } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { uploadFile } from '../apps/desktop/src/transfers';
import { BACKUP_QUIET_MS } from '../apps/desktop/src/backups';
import { PASSWORD, freshAccount, signInApi } from './local-accounts';

// Requires the local development API. Native picker results are automated; file I/O,
// OS encryption, Electron IPC, renderer actions, API calls, and storage are real.
const base = process.env.HARBOR_TEST_API ?? 'http://127.0.0.1:8787';
const run = Date.now().toString();
const dir = await mkdtemp(path.join(os.tmpdir(), 'harbor-functional-'));
const evidence = path.resolve('test-results/desktop-functional');
await mkdir(evidence, { recursive: true });
const results: { name: string; status: string; detail?: string }[] = [];
const errors: string[] = [];
let app!: ElectronApplication;
let page: Page;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    results.push({ name, status: 'PASS' });
    console.log('PASS ' + name);
  } catch (e) {
    const detail = (e as Error).message;
    results.push({ name, status: 'FAIL', detail });
    console.log('FAIL ' + name + ': ' + detail.slice(0, 350));
    await page
      ?.screenshot({ path: path.join(evidence, `failure-${results.length}.png`) })
      .catch(() => {});
    // What the page showed, to find the control a step was looking for.
    await page
      ?.locator('body')
      .ariaSnapshot()
      .then((tree) => writeFile(path.join(evidence, `failure-${results.length}.yml`), tree))
      .catch(() => {});
  }
  await writeFile(
    path.join(evidence, 'results.json'),
    JSON.stringify({ results, errors }, null, 2),
  );
}
let sessionCounter = 0;
// New accounts each run: see local-accounts.ts.
const aliceAccount = await freshAccount(base, 'alice');
const bobAccount = await freshAccount(base, 'bob');
const loginApi = (email: string) =>
  signInApi(base, email, 'Desktop QA fixture ' + run + '-' + ++sessionCounter);
const { api: alice } = await loginApi(aliceAccount.email);
const { api: bob } = await loginApi(bobAccount.email);
const profile = path.join(dir, 'profile');
const source = path.join(dir, `sample-${run}.txt`);
const empty = path.join(dir, `empty-${run}.txt`);
const large = path.join(dir, `multipart-${run}.bin`);
await writeFile(source, 'harbor0 desktop functional verification\nUnicode: résumé ✓\n');
await writeFile(empty, '');
await writeFile(large, Buffer.alloc(11 * 1024 * 1024, 83));
async function launch() {
  app = await electron.launch({
    args: ['apps/desktop', `--user-data-dir=${profile}`],
    env: { ...process.env, HARBOR_DEV_AUTH: 'true', HARBOR_API_URL: base },
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => errors.push(e.message));
  app.process().stderr?.on('data', (b) => {
    // macOS doesn't let this unsigned test build post notifications; the app reports that and
    // goes on, which is what it should do.
    if (/Error|failed/i.test(String(b)) && !String(b).includes('desktop_notification_failed'))
      errors.push(String(b));
  });
}
async function openFiles(files: string[], canceled = false) {
  await app.evaluate(
    ({ dialog }, input) => {
      dialog.showOpenDialog = (async () => ({
        canceled: input.canceled,
        filePaths: input.files,
      })) as any;
    },
    { files, canceled },
  );
}
async function saveAs(filePath: string, canceled = false) {
  await app.evaluate(
    ({ dialog }, input) => {
      dialog.showSaveDialog = (async () => input) as any;
    },
    { filePath, canceled },
  );
}
const main = () => page.getByRole('main');
async function nav(name: string) {
  if (name === 'Received' || name === 'Sent') {
    await nav('Shared');
    await page.getByRole('tab', { name, exact: true }).click();
    return;
  }
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('button', { name, exact: true })
    .click();
  await expect(main().getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
}
/** Opens Synced Folders or Backups in My Drive, then this computer's folder in it. */
async function place(name: 'Synced Folders' | 'Backups') {
  await nav('My Drive');
  await main()
    .getByRole('button', { name: new RegExp(`^${name},`) })
    .click();
  await main()
    .getByRole('button', { name: /(synced|backup) folders?,/ })
    .first()
    .click();
}
async function uiLogin(email = aliceAccount.email, password = PASSWORD) {
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in to local development' }).click();
}
const row = (name: string) =>
  main()
    .getByRole('row')
    .filter({ has: page.getByRole('button', { name, exact: true }) });
async function openFolder(name: string) {
  await row(name).getByRole('button', { name, exact: true }).click();
  await expect(main().getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
}
async function fileAction(name: string, action: string) {
  await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
  await page.getByRole('menuitem', { name: action, exact: true }).click();
}
/** The item named `name` in the cloud, once there: the app shows a change before it's saved. */
async function currentItem(name: string, parent: string | null = null) {
  const find = async () => (await alice.list(parent)).items.find((i) => i.name === name);
  await expect
    .poll(async () => !!(await find()), { message: 'Missing remote item ' + name })
    .toBe(true);
  return (await find())!;
}
const op = () => ({ operationId: crypto.randomUUID() });
let folder: any;
let uploaded: any;
let syncRoot: any;
let backupRoot: any;
const folderName = 'Desktop QA ' + run;
const renamedFolder = folderName + ' renamed';
const syncPath = path.join(dir, 'sync');
const backupPath = path.join(dir, 'backup');
await mkdir(syncPath);
await mkdir(backupPath);
try {
  await launch();
  await check('Startup: sign-in screen, no renderer errors, sandbox and keychain', async () => {
    await expect(page.getByRole('heading', { name: 'Sign in to harbor0' })).toBeVisible();
    assert.equal(await page.locator('.error').count(), 0);
    const security = await app.evaluate(({ BrowserWindow, safeStorage }) => {
      const p = (BrowserWindow.getAllWindows()[0].webContents as any).getLastWebPreferences();
      return {
        sandbox: p.sandbox,
        isolated: p.contextIsolation,
        node: p.nodeIntegration,
        keychain: safeStorage.isEncryptionAvailable(),
      };
    });
    assert.deepEqual(security, { sandbox: true, isolated: true, node: false, keychain: true });
  });
  await check('Invalid password shows an error and keeps the user signed out', async () => {
    await uiLogin(aliceAccount.email, 'incorrect-password');
    await expect(page.locator('.error')).toContainText('Development-only-123!');
    assert.equal((await page.evaluate(() => window.harbor.status())).signedIn, false);
  });
  await check('Successful sign-in and encrypted credential persistence', async () => {
    await uiLogin();
    await expect(page.getByRole('heading', { name: 'My Drive', exact: true })).toBeVisible();
    const cred = await readFile(path.join(profile, 'credentials.bin'));
    assert(!cred.toString().includes('refreshToken'));
    assert.equal((await stat(path.join(profile, 'credentials.bin'))).mode & 0o777, 0o600);
    assert.equal((await page.evaluate(() => window.harbor.status())).signedIn, true);
  });
  await check('Create a folder through the desktop dialog', async () => {
    await main().getByRole('button', { name: 'New folder', exact: true }).click();
    await main().getByRole('textbox', { name: 'Folder name', exact: true }).fill(folderName);
    await main().getByRole('button', { name: 'Create', exact: true }).click();
    await expect(row(folderName)).toBeVisible();
    folder = await currentItem(folderName);
  });
  await check('Rename a folder through the desktop dialog', async () => {
    await fileAction(folderName, 'Rename');
    await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill(renamedFolder);
    await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await expect(row(renamedFolder)).toBeVisible();
    folder = await currentItem(renamedFolder);
  });
  await check('Folder navigation and breadcrumbs', async () => {
    await openFolder(renamedFolder);
    await expect(page.getByRole('navigation', { name: 'Drive location' })).toContainText(
      renamedFolder,
    );
  });
  await check('Native file-picker cancellation leaves Drive unchanged', async () => {
    await openFiles([], true);
    // The toolbar's; an empty folder shows another in its middle.
    await main().getByRole('button', { name: 'Upload files', exact: true }).first().click();
    await expect(
      main().getByRole('button', { name: 'Upload files', exact: true }).first(),
    ).toBeEnabled();
    assert.equal((await alice.list(folder.id)).items.length, 0);
  });
  await check('Upload multiple files: text, empty, and 11 MiB binary content', async () => {
    await openFiles([source, empty, large]);
    await main().getByRole('button', { name: 'Upload files', exact: true }).first().click();
    for (const file of [source, empty, large]) await expect(row(path.basename(file))).toBeVisible();
    uploaded = await currentItem(path.basename(source), folder.id);
    assert.equal((await currentItem(path.basename(large), folder.id)).sizeBytes, 11 * 1024 * 1024);
  });
  await check('Download through native save picker, verify exact content', async () => {
    const dest = path.join(dir, 'download.txt');
    await saveAs(dest);
    // Opening a file previews it; Download saves it.
    await fileAction(path.basename(source), 'Download');
    await expect
      .poll(async () => readFile(dest, 'utf8').catch(() => ''))
      .toBe(await readFile(source, 'utf8'));
  });
  await check('Download cancellation writes no file', async () => {
    const dest = path.join(dir, 'cancelled.txt');
    await saveAs(dest, true);
    const result = await page.evaluate(
      (id) => window.harbor.download({ driveItemId: id, name: 'cancelled.txt' }),
      uploaded.id,
    );
    assert.equal(result, null);
    await assert.rejects(stat(dest), { code: 'ENOENT' });
  });
  await check('Favorites is absent from navigation', async () => {
    await expect(
      page
        .getByRole('navigation', { name: 'Main navigation' })
        .getByRole('button', { name: 'Favorites', exact: true }),
    ).toHaveCount(0);
  });
  await check('Trash a file and restore it', async () => {
    await nav('My Drive');
    await openFolder(renamedFolder);
    await fileAction(path.basename(empty), 'Move to trash');
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Move to trash', exact: true })
      .click();
    await nav('Trash');
    await expect(row(path.basename(empty))).toBeVisible();
    await fileAction(path.basename(empty), 'Restore');
    await expect(row(path.basename(empty))).toHaveCount(0);
    await currentItem(path.basename(empty), folder.id);
  });
  await check('Send a file to a local test recipient and cancel from Sent', async () => {
    await nav('My Drive');
    await openFolder(renamedFolder);
    await fileAction(path.basename(source), 'Send');
    await page
      .getByRole('dialog')
      .getByLabel('To', { exact: true })
      .fill(`@${bobAccount.username}`);
    await page.getByRole('dialog').getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await nav('Sent');
    const card = main()
      .getByRole('listitem')
      .filter({ hasText: path.basename(source) })
      .last();
    await expect(card).toContainText('Waiting for recipient');
    await card.getByRole('button', { name: 'Cancel transfer', exact: true }).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Cancel transfer', exact: true })
      .click();
    await expect(card).toContainText('Cancelled');
  });
  const incomingName = 'incoming-' + run + '.txt';
  const incoming = await uploadFile(
    bob,
    source,
    incomingName,
    null,
    { operationId: crypto.randomUUID() },
    () => {},
  );
  async function sendIncoming() {
    return (
      await bob.request('/v1/transfers', {
        method: 'POST',
        body: {
          ...op(),
          recipient: { type: 'USERNAME', value: aliceAccount.username },
          items: [{ driveItemId: incoming.id }],
        },
      })
    ).transfer;
  }
  const incomingTransfer = await sendIncoming();
  await check('Accept a received transfer, download it, and save to Drive', async () => {
    await nav('Received');
    const card = main().getByRole('listitem').filter({ hasText: incomingName }).last();
    await card.getByRole('button', { name: 'Accept', exact: true }).click();
    await expect(card).toContainText('Accepted');
    const dest = path.join(dir, 'received.txt');
    await saveAs(dest);
    await card.getByRole('button', { name: `Download ${incomingName}`, exact: true }).click();
    await expect
      .poll(async () => readFile(dest, 'utf8').catch(() => ''))
      .toBe(await readFile(source, 'utf8'));
    await card.getByRole('button', { name: 'Save to My Drive', exact: true }).click();
    await expect(card).toContainText('Saved to My Drive');
    await expect
      .poll(async () => (await alice.list()).items.some((i) => i.name === incomingName))
      .toBe(true);
  });
  await check('Decline a received transfer', async () => {
    const t = await sendIncoming();
    await nav('My Drive');
    await nav('Received');
    await main()
      .getByRole('listitem')
      .filter({ hasText: 'Waiting for you' })
      .filter({ hasText: incomingName })
      .getByRole('button', { name: 'Decline', exact: true })
      .click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Decline transfer', exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await alice.request('/v1/transfers/received')).items.find((i: any) => i.id === t.id)
            .state,
      )
      .toBe('DECLINED');
  });
  await check(
    'Devices lists sessions and revoking another test session blocks its access',
    async () => {
      const other = await loginApi(aliceAccount.email);
      await nav('Devices');
      const card = main()
        .getByRole('article')
        .filter({ has: page.getByText(other.session.device.name, { exact: true }) });
      await card.getByRole('button', { name: 'Revoke', exact: true }).click();
      await page
        .getByRole('dialog')
        .getByRole('button', { name: 'Revoke device', exact: true })
        .click();
      await expect(card).toHaveCount(0);
      await expect
        .poll(() =>
          other.api.me().then(
            () => 'still signed in',
            (e: Error) => e.message,
          ),
        )
        .toMatch(/revoked/i);
    },
  );
  await check('Map a selected cloud folder to a local folder and reconcile its files', async () => {
    await openFiles([syncPath]);
    const selection = await page.evaluate(() => window.harbor.selectSyncLocal());
    assert(selection);
    await page.evaluate((input) => window.harbor.addSyncRoot(input), {
      selectionId: selection.selectionId,
      cloudFolderId: folder.id,
    });
    // Listed under this computer in My Drive's Synced Folders.
    await place('Synced Folders');
    await expect(row('sync').or(main().getByRole('button', { name: /^sync,/ }))).toBeVisible();
    syncRoot = (await page.evaluate(() => window.harbor.status())).roots.find(
      (r: any) => r.mode === 'sync',
    );
    assert(syncRoot);
    await expect
      .poll(
        async () => readFile(path.join(syncPath, path.basename(source)), 'utf8').catch(() => ''),
        { timeout: 20000 },
      )
      .toBe(await readFile(source, 'utf8'));
  });
  await check('Filesystem watcher uploads a newly created local file', async () => {
    await writeFile(path.join(syncPath, 'watcher-' + run + '.txt'), 'watcher upload');
    await expect
      .poll(
        async () =>
          (await alice.list(folder.id)).items.some((i) => i.name === 'watcher-' + run + '.txt'),
        { timeout: 20000 },
      )
      .toBe(true);
  });
  await check('Pause and resume global sync', async () => {
    // In Settings, under Sync & backups, for everything on this computer.
    await nav('Settings');
    const computer = main().getByRole('listitem').filter({ hasText: 'On this computer' });
    await computer.getByRole('button', { name: 'Pause', exact: true }).click();
    await expect(computer.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
    assert.equal((await page.evaluate(() => window.harbor.status())).sync.paused, true);
    await computer.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect
      .poll(async () => (await page.evaluate(() => window.harbor.status())).sync.paused)
      .toBe(false);
  });
  await check('Folder options persist pause and excluded paths', async () => {
    // On the folder's own page: open it from Synced Folders.
    await place('Synced Folders');
    await main()
      .getByRole('button', { name: /^sync,/ })
      .click();
    // The folder's own panel, inside the page's file browser.
    const synced = main().getByRole('region').filter({ hasText: 'Synced on this computer' }).last();
    await synced.getByRole('button', { name: 'Pause', exact: true }).click();
    await synced.getByRole('button', { name: 'More actions for sync', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Manage exclusions', exact: true }).click();
    await page.getByRole('dialog').locator('textarea').fill('Excluded');
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Save exclusions', exact: true })
      .click();
    await expect(synced).toContainText('Paused');
    const root = (await page.evaluate(() => window.harbor.status())).roots.find(
      (r: any) => r.id === syncRoot.id,
    );
    assert.deepEqual(root.excluded, ['Excluded']);
    await page.evaluate(
      (id) => window.harbor.rootSettings({ id, paused: false, excluded: ['Excluded'] }),
      syncRoot.id,
    );
  });
  await check('Root validation rejects path traversal and overlapping sync folders', async () => {
    await assert.rejects(
      page.evaluate(
        (id) => window.harbor.rootSettings({ id, paused: false, excluded: ['../outside'] }),
        syncRoot.id,
      ),
    );
    await openFiles([syncPath]);
    await assert.rejects(
      page.evaluate(async (cloudFolderId) => {
        const selection = await window.harbor.selectSyncLocal();
        return window.harbor.addSyncRoot({ selectionId: selection!.selectionId, cloudFolderId });
      }, folder.id),
      /overlap/,
    );
  });
  await check('Choose a backup folder and upload its existing file', async () => {
    await writeFile(path.join(backupPath, 'backup-source.txt'), 'backup original');
    // Backed up once it has stopped changing for a while.
    const settled = new Date(Date.now() - BACKUP_QUIET_MS - 1000);
    await utimes(path.join(backupPath, 'backup-source.txt'), settled, settled);
    await nav('My Drive');
    await main()
      .getByRole('button', { name: /^Backups,/ })
      .click();
    await openFiles([backupPath]);
    await main().getByRole('button', { name: 'Back up a folder', exact: true }).first().click();
    await expect(main().getByRole('button', { name: /1 backup folder/ })).toBeVisible();
    backupRoot = (await page.evaluate(() => window.harbor.status())).roots.find(
      (r: any) => r.mode === 'backup',
    );
    await expect
      .poll(
        async () =>
          (await alice.list(backupRoot.remoteId)).items.some((i) => i.name === 'backup-source.txt'),
        { timeout: 20000 },
      )
      .toBe(true);
  });
  await check('Backup files are read-only in the cloud; source files stay unchanged', async () => {
    const remote = await currentItem('backup-source.txt', backupRoot.remoteId);
    await assert.rejects(
      alice.request(`/v1/drive/items/${remote.id}`, {
        method: 'PATCH',
        body: { ...op(), baseRevision: remote.revision, name: 'cloud-renamed.txt' },
      }),
      /read-only/,
    );
    assert.equal(
      await readFile(path.join(backupPath, 'backup-source.txt'), 'utf8'),
      'backup original',
    );
    await assert.rejects(stat(path.join(backupPath, 'cloud-renamed.txt')), { code: 'ENOENT' });
  });
  await check('Open local folder calls the OS with the configured path', async () => {
    await app.evaluate(({ shell }) => {
      shell.openPath = async (p) => {
        (globalThis as any).__revealed = p;
        return '';
      };
    });
    // A synced folder's page has the button.
    await place('Synced Folders');
    await main()
      .getByRole('button', { name: /^sync,/ })
      .click();
    await main().getByRole('button', { name: 'Open local folder', exact: true }).click();
    // Saved as its real path: on macOS the temporary folder is under /private.
    await expect
      .poll(() => app.evaluate(() => (globalThis as any).__revealed))
      .toBe(await realpath(syncPath));
    // A backup's page has none; the app's bridge opens it the same way.
    await page.evaluate((rootId) => window.harbor.reveal({ rootId }), backupRoot.id);
    await expect
      .poll(() => app.evaluate(() => (globalThis as any).__revealed))
      .toBe(await realpath(backupPath));
  });
  await check(
    'Export diagnostics contains sync information without tokens or full paths',
    async () => {
      await nav('Settings');
      const dest = path.join(dir, 'diagnostics.json');
      await saveAs(dest);
      await page.getByRole('button', { name: 'Export diagnostics', exact: true }).click();
      await expect
        .poll(async () =>
          stat(dest)
            .then((s) => s.size)
            .catch(() => 0),
        )
        .toBeGreaterThan(0);
      const raw = await readFile(dest, 'utf8');
      const data = JSON.parse(raw);
      assert.equal(data.platform, 'darwin');
      assert.equal(data.roots.length, 2);
      assert(!/accessToken|refreshToken|localPath/.test(raw));
      assert(!raw.includes(dir));
      await writeFile(path.join(evidence, 'diagnostics.json'), raw);
    },
  );
  await check(
    'Renderer API boundary rejects external URLs, traversal, and auth endpoints',
    async () => {
      for (const p of ['https://example.com', '/v1/drive/../auth/session', '/v1/auth/session'])
        await assert.rejects(page.evaluate((path) => window.harbor.request({ path }), p));
      assert.equal(await page.evaluate(() => typeof (window as any).require), 'undefined');
    },
  );
  await check('Closing the window keeps background app alive; activation reopens it', async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    assert.equal(
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
      false,
    );
    await app.evaluate(({ app }) => app.emit('activate'));
    assert.equal(
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
      true,
    );
  });
  await check('Restart restores the session, roots, and global pause state', async () => {
    await page.evaluate(() => window.harbor.pause({ paused: true }));
    await app.close();
    await launch();
    await expect(page.locator('nav')).toBeVisible();
    const s = await page.evaluate(() => window.harbor.status());
    assert.equal(s.signedIn, true);
    assert.equal(s.roots.length, 2);
    assert.equal(s.sync.paused, true);
    await page.screenshot({ path: path.join(evidence, 'signed-in.png') });
  });
  await check('Sign out removes saved credentials and returns to login', async () => {
    await nav('Settings');
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sign in to harbor0' })).toBeVisible();
    await assert.rejects(stat(path.join(profile, 'credentials.bin')), { code: 'ENOENT' });
  });
  await check('Another account gets a separate local sync profile', async () => {
    await uiLogin(bobAccount.email);
    await expect(page.locator('nav')).toBeVisible();
    const status = await page.evaluate(() => window.harbor.status());
    assert.equal(status.signedIn, true);
    assert.equal(status.roots.length, 0);
    assert.equal(status.jobs.length, 0);
  });
  await check(
    'No uncaught renderer or main-process errors during functional workflows',
    async () => {
      assert.deepEqual(errors, []);
    },
  );
  // Prevent this fixture from silently becoming unused as scenarios evolve.
  assert(incomingTransfer.id);
} finally {
  await app?.close().catch(() => {});
  await rm(dir, { recursive: true, force: true });
  await writeFile(
    path.join(evidence, 'results.json'),
    JSON.stringify({ results, errors }, null, 2),
  );
}
console.log(
  JSON.stringify({
    passed: results.filter((r) => r.status === 'PASS').length,
    failed: results.filter((r) => r.status === 'FAIL').length,
  }),
);
if (results.some((r) => r.status === 'FAIL')) process.exitCode = 1;
