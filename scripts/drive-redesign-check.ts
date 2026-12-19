import { chromium, expect, _electron as electron, type Page } from '@playwright/test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const output = 'test-results/drive-redesign';
// File and folder rows; My Drive also pins Synced Folders, Backups and Archives above them.
const fileRows = '.file-entry-row:not(.file-entry-pinned)';
const fileCards = '.file-entry-card:not(.file-entry-pinned)';
await mkdir(output, { recursive: true });
const fixtures = [
  { id: 'projects', name: 'Projects', type: 'FOLDER', sizeBytes: 0, parentId: null },
  { id: 'design', name: 'Design', type: 'FOLDER', sizeBytes: 0, parentId: null },
  {
    id: 'brief',
    name: 'Brand guidelines.pdf',
    type: 'FILE',
    mimeType: 'application/pdf',
    sizeBytes: 2400000,
    parentId: null,
  },
  {
    id: 'readme',
    name: 'README.md',
    type: 'FILE',
    mimeType: 'text/markdown',
    sizeBytes: 17000,
    parentId: null,
  },
  {
    id: 'photo',
    name: 'Weekend in the mountains.jpg',
    type: 'FILE',
    mimeType: 'image/jpeg',
    sizeBytes: 8200000,
    parentId: null,
  },
  { id: 'metadata', name: '.DS_Store', type: 'FILE', sizeBytes: 12, parentId: null },
  { id: 'thumbs', name: 'Thumbs.db', type: 'FILE', sizeBytes: 12, parentId: null },
  { id: 'nested', name: 'Engine notes.md', type: 'FILE', sizeBytes: 1200, parentId: 'projects' },
].map((item, index) => ({
  ...item,
  ownerUserId: 'demo',
  revision: 1,
  updatedAt: new Date(Date.now() - index * 86400000).toISOString(),
  createdAt: '2026-09-20T10:15:00Z',
  favorite: item.id === 'readme',
  currentVersionId: item.type === 'FILE' ? 'version-1' : null,
}));
// This handler is serialized into Electron's main process as well as used by web routes.
function fixtureApi(initial: any[]) {
  let items = structuredClone(initial);
  let appearance: unknown;
  let syncedIds: string[] = [];
  let syncFailure = false;
  let folderSyncState = 'SYNCING';
  const calls: any[] = [];
  return (raw: string, method = 'GET', body: any = {}): any => {
    calls.push({ raw, method, body });
    const url = new URL(raw, 'http://fixture.test');
    const pathname = url.pathname;
    if (pathname === '/test/calls') return calls;
    // People to send to: one test account, found by its username.
    if (pathname === '/v1/users/contacts' || pathname === '/v1/users/search')
      return {
        users: (url.searchParams.get('q') ?? 'test-recipient').includes('test')
          ? [{ id: 'recipient', username: 'test-recipient', displayName: 'Test Recipient' }]
          : [],
      };
    if (pathname === '/test/sync-state') {
      folderSyncState = body.state;
      return {};
    }
    if (pathname === '/test/sync-folders') {
      syncedIds = body.ids;
      syncFailure = body.fail ?? false;
      return {};
    }
    if (pathname.startsWith('/v1/sync/folders/') && method === 'DELETE') {
      const id = pathname.split('/').at(-1)!;
      syncedIds = syncedIds.filter((value) => value !== id);
      items = items.filter((item) => item.id !== id && item.parentId !== id);
      return { ok: true };
    }
    if (pathname === '/v1/sync/status')
      return {
        items: (url.searchParams.get('ids') ?? '')
          .split(',')
          .filter(
            (id) => syncedIds.includes(id) || (id === 'nested' && syncedIds.includes('projects')),
          )
          .map((itemId) => ({
            itemId,
            state: itemId === 'nested' ? 'SYNCED' : folderSyncState,
            confirmedDevices: itemId === 'nested' ? 2 : 1,
            requiredDevices: 2,
            pendingItems: itemId === 'nested' ? 0 : 1,
            cloudState: itemId === 'nested' ? 'RELEASED' : 'AVAILABLE',
          })),
      };
    if (pathname === '/v1/sync/folders')
      return syncFailure
        ? {
            status: 503,
            error: { code: 'REQUEST_FAILED', message: 'Sync folder lookup unavailable' },
          }
        : {
            items: items
              .filter((item) => syncedIds.includes(item.id))
              .map((item) => ({
                ...item,
                syncDevices: [
                  { id: 'mac', name: 'MacBook Pro' },
                  { id: 'pc', name: 'Office PC' },
                ],
              })),
          };
    if (pathname === '/v1/users/me') {
      if (method === 'PATCH') appearance = body.appearance;
      return {
        user: {
          id: 'demo',
          displayName: 'Anirban Deb Singha',
          username: 'anirban',
          email: 'anirban@example.test',
          appearance,
        },
        storage: { usedBytes: 144800000, reservedBytes: 0, quotaBytes: 100000000000 },
      };
    }
    if (pathname === '/v1/drive/folders' && method === 'POST') {
      const item = {
        ...initial[0],
        id: 'created-folder',
        name: body.name,
        parentId: body.parentId,
      };
      items.push(item);
      return { item };
    }
    if (pathname.includes('/children')) {
      const parent = pathname.split('/')[4];
      const filtered = items.filter(
        (item) => item.parentId === (parent === 'root' ? null : parent),
      );
      return {
        items: url.searchParams.has('cursor') ? filtered.slice(3) : filtered.slice(0, 3),
        nextCursor: !url.searchParams.has('cursor') && filtered.length > 3 ? 'second' : null,
      };
    }
    if (pathname === '/v1/search')
      return {
        items: items.filter((item) =>
          item.name.toLowerCase().includes((url.searchParams.get('q') ?? '').toLowerCase()),
        ),
        nextCursor: null,
      };
    if (pathname.includes('/shares/'))
      return { items: [{ driveItemId: 'brief', revokedAt: null }], nextCursor: null };
    if (pathname.endsWith('/versions'))
      return {
        items: [
          {
            id: 'version-1',
            versionNumber: 1,
            createdAt: '2026-09-20T10:15:00Z',
            sizeBytes: 17000,
          },
        ],
      };
    const item = items.find((item) => item.id === pathname.split('/')[4]);
    if (item) {
      if (pathname.endsWith('/favorite')) item.favorite = method === 'PUT';
      else if (pathname.endsWith('/move')) item.parentId = body.parentId;
      else if (method === 'PATCH') item.name = body.name;
      else if (method === 'DELETE') items = items.filter((entry) => entry.id !== item.id);
      return { item };
    }
    return { items: [], nextCursor: null };
  };
}
async function checkSeparation(page: Page, platform: string) {
  async function mappings(ids: string[], fail = false, refresh = true) {
    await page.evaluate(
      async ({ ids, platform, fail, refresh }) => {
        if (platform === 'desktop')
          await window.harbor.request({
            path: '/test/sync-folders',
            method: 'POST',
            body: { ids, fail },
          });
        else
          await fetch('/api/test/sync-folders', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids, fail }),
          });
        if (refresh) window.dispatchEvent(new Event('focus'));
      },
      { ids, platform, fail, refresh },
    );
  }
  // My Drive lists cloud files only. Synced folders and backups are places pinned above them.
  await expect(page.getByRole('tab')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Synced Folders,/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Backups,/ })).toBeVisible();
  // Until it knows which folders are synced, My Drive shows none of them and offers to retry.
  await mappings(['projects'], true);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Try again', exact: true })).toBeVisible();
  await expect(page.locator(fileRows)).toHaveCount(0);
  await mappings(['projects'], false, false);
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Design', exact: true })).toBeVisible();
  // A synced folder leaves My Drive, and comes back once nothing syncs it.
  await expect(page.getByRole('button', { name: 'Projects', exact: true })).toHaveCount(0);
  await expect(page.locator(fileRows)).toHaveCount(4);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth))
      throw new Error(`${platform} My Drive overflows`);
    await page.screenshot({ path: `${output}/${platform}-my-drive-${width}.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await mappings([]);
  await expect(page.getByRole('button', { name: 'Projects', exact: true })).toBeVisible();
  console.log(
    `PASS ${platform}: My Drive lists cloud files only, pinned places, synced folders leave and return, responsive widths`,
  );
}
async function check(page: Page, platform: string) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await expect(page.locator(`.drive-collection ${fileRows}`)).toHaveCount(5);
  await expect(page.locator('.workspace-overview, .drive-page .storage-overview')).toHaveCount(0);
  await expect(page.locator('.drive-collection th:visible')).toHaveText([
    'Name',
    'Size',
    'Modified',
    'Actions',
  ]);
  await expect(page.getByRole('button', { name: '.DS_Store', exact: true })).toHaveCount(0);
  await expect(page.locator('.drive-storage')).toContainText('144.8 MB of 100.0 GB');
  await page.locator('.topbar').getByRole('button', { name: 'Account menu' }).click();
  await expect(page.getByRole('menu')).toContainText('anirban@example.test');
  await expect(page.getByRole('menuitem', { name: 'Devices', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  for (const width of [1440, 1024, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    // Phones show the size and date under each name rather than in columns.
    const modified = page.getByRole('columnheader', { name: 'Modified', exact: true });
    if (width > 640) await expect(modified).toBeVisible();
    else await expect(modified).toBeHidden();
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth))
      throw new Error(`${platform} overflows at ${width}`);
    await page.screenshot({ path: `${output}/${platform}-${width}.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  // The menu stays open while its options are switched.
  await page.getByRole('button', { name: 'Sort', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Show system files' }).click();
  await expect(page.locator(fileRows)).toHaveCount(7);
  await page.getByRole('menuitemcheckbox', { name: 'Show system files' }).click();
  await expect(page.locator(fileRows)).toHaveCount(5);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Filter by type' }).selectOption('image');
  await expect(page.locator(fileRows)).toHaveCount(1);
  await page.getByRole('combobox', { name: 'Filter by type' }).selectOption('all');
  await page.getByRole('checkbox', { name: 'Select Projects', exact: true }).check();
  await page
    .getByRole('checkbox', { name: 'Select Brand guidelines.pdf', exact: true })
    .click({ modifiers: ['Shift'] });
  await expect(page.locator('.drive-toolbar')).toContainText('3 selected');
  await expect(page.getByRole('combobox', { name: 'Filter by type' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Move to trash', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Move 3 items to trash?');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Clear selection', exact: true }).click();
  await page.getByRole('button', { name: 'Actions for Brand guidelines.pdf' }).click();
  await expect(page.getByRole('menuitem')).toHaveText([
    'Open',
    'Download',
    'Send',
    'Share access',
    // Only the web app's Drive offers this; the desktop app's doesn't.
    ...(platform === 'web' ? ['Upload new version'] : []),
    'Rename',
    'Move',
    'Add to favorites',
    'View details',
    'Version history',
    'Move to trash',
  ]);
  await page.getByRole('menuitem', { name: 'View details', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Created');
  await expect(page.getByRole('dialog')).toContainText('Shared access');
  // A card floating 8 px in from the window's top and right edges.
  // Measured once it has slid in.
  await expect
    .poll(async () => {
      const panel = await page.getByRole('dialog').boundingBox();
      return panel && [Math.round(panel.y), Math.round(panel.x + panel.width)];
    })
    .toEqual([8, 1440 - 8]);
  await page.screenshot({ path: `${output}/${platform}-details.png` });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Grid view' }).click();
  await expect(page.locator(fileCards)).toHaveCount(5);
  await expect(page.locator('.file-card-details')).toHaveCount(0);
  await page.screenshot({ path: `${output}/${platform}-grid.png` });
  await page.reload();
  await expect(page.locator(fileCards)).toHaveCount(5);
  await page.getByRole('button', { name: 'List view' }).click();
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Folder name' })).toBeFocused();
  await page.getByRole('textbox', { name: 'Folder name' }).fill('Launch assets');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Launch assets', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Clear selection' }).click();
  await page.getByRole('button', { name: 'Actions for Launch assets' }).click();
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await page
    .getByRole('dialog')
    .getByRole('textbox', { name: 'Name', exact: true })
    .fill('Launch kit');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Launch kit', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Projects', exact: true }).click();
  await expect(page.locator('.drive-breadcrumbs')).toContainText('Projects');
  await expect(page.locator(fileRows)).toHaveCount(1);
  await page.getByPlaceholder('Search your files').fill('README');
  await expect(page.getByRole('button', { name: 'README.md', exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: 'Search scope' }).selectOption('folder');
  await expect(page.getByRole('heading', { name: 'No matching files' })).toBeVisible();
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Engine notes.md', exact: true })).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Drive location' })
    .getByRole(platform === 'web' ? 'link' : 'button', { name: 'My Drive', exact: true })
    .click();
  await expect(page.locator(fileRows)).toHaveCount(6);
  await page.getByRole('button', { name: 'Design', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();
  await page.screenshot({ path: `${output}/${platform}-empty.png` });
  await page
    .getByRole('navigation', { name: 'Drive location' })
    .getByRole(platform === 'web' ? 'link' : 'button', { name: 'My Drive', exact: true })
    .click();
  await page.getByRole('button', { name: 'Actions for Launch kit' }).click();
  await page.getByRole('menuitem', { name: 'Move', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Projects', exact: true }).click();
  await page.getByRole('button', { name: 'Move here', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Launch kit', exact: true })).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Select README.md', exact: true }).check();
  await page.getByRole('checkbox', { name: 'Select Brand guidelines.pdf', exact: true }).check();
  await expect(page.getByRole('button', { name: 'Share', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByRole('combobox', { name: 'To', exact: true }).fill('@test-recipient');
  await expect(page.getByRole('dialog').getByLabel('Account found')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Select README.md', exact: true }).check();
  await page.getByRole('button', { name: 'Move to trash', exact: true }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Move to trash', exact: true })
    .click();
  await expect(page.getByRole('button', { name: 'README.md', exact: true })).toHaveCount(0);
  await page.evaluate(async (platform) => {
    if (platform === 'desktop')
      await window.harbor.request({
        path: '/v1/drive/items/photo',
        method: 'PATCH',
        body: { name: 'Refreshed photo.jpg' },
      });
    else
      await fetch('/api/v1/drive/items/photo', {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Refreshed photo.jpg' }),
        headers: { 'Content-Type': 'application/json' },
      });
    window.dispatchEvent(new Event('focus'));
  }, platform);
  await expect(
    page.getByRole('button', { name: 'Refreshed photo.jpg', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await page.screenshot({ path: `${output}/${platform}-dark.png` });
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(
    `PASS ${platform}: compact list, pagination, system files, account, filters, shift selection, details, persistent grid, inline creation/focus, rename, breadcrumbs, search scope, move, bulk send, trash confirmation, and responsive widths`,
  );
}
async function checkRemoval(page: Page, platform: string) {
  await page.evaluate(async (platform) => {
    if (platform === 'desktop')
      await window.harbor.request({
        path: '/test/sync-folders',
        method: 'POST',
        body: { ids: ['projects'] },
      });
    else
      await fetch('/api/test/sync-folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['projects'] }),
      });
    window.dispatchEvent(new Event('focus'));
  }, platform);
  // While synced, the folder stays out of My Drive's search as well, so nothing there can trash
  // or move it. Its sync is managed from the app on the device that syncs it.
  const search = page.getByPlaceholder('Search your files');
  await search.fill('Projects');
  await expect(page.getByRole('heading', { name: 'Search results', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'No matching files', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Actions for Projects', exact: true })).toHaveCount(
    0,
  );
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  // Once nothing syncs it, it's an ordinary cloud folder again.
  await page.evaluate(async (platform) => {
    if (platform === 'desktop')
      await window.harbor.request({
        path: '/test/sync-folders',
        method: 'POST',
        body: { ids: [] },
      });
    else
      await fetch('/api/test/sync-folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [] }),
      });
    window.dispatchEvent(new Event('focus'));
  }, platform);
  await search.fill('Projects');
  await page.getByRole('button', { name: 'Actions for Projects', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Move to trash', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Remove from sync', exact: true })).toHaveCount(
    0,
  );
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  console.log(
    'PASS ' +
      platform +
      ': synced folders stay out of search, so they cannot be trashed or moved from My Drive; unsynced they act as cloud folders',
  );
}
const browser = await chromium.launch();
try {
  if (!process.env.DESKTOP_ONLY) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const api = fixtureApi(fixtures);
    await page.route('**/api/**', (route) => {
      const req = route.request();
      const result = api(
        new URL(req.url()).pathname.replace(/^\/api/, '') + new URL(req.url()).search,
        req.method(),
        req.postData() ? req.postDataJSON() : {},
      );
      return route.fulfill({ status: result.status ?? 200, json: result });
    });
    await page.goto(process.env.DRIVE_CHECK_URL ?? 'http://127.0.0.1:3000/drive');
    await checkSeparation(page, 'web');
    await check(page, 'web');
    await checkRemoval(page, 'web');
    const sends = api('/test/calls').filter(
      (call: any) => call.raw === '/v1/transfers' && call.method === 'POST',
    );
    expect(sends).toHaveLength(1);
    expect(
      sends[0].body.items.map((item: { driveItemId: string }) => item.driveItemId).sort(),
    ).toEqual(['brief', 'readme']);
  }
} finally {
  await browser.close();
}
const profile = await mkdtemp(path.join(os.tmpdir(), 'harbor-drive-check-'));
const app = await electron.launch({
  args: ['apps/desktop', `--user-data-dir=${profile}`],
  env: { ...process.env, HARBOR_DEV_AUTH: 'true', HARBOR_API_URL: 'http://127.0.0.1:8787' },
});
try {
  const first = await app.firstWindow();
  await expect(first.getByRole('heading', { name: 'Sign in to harbor0' })).toBeVisible();
  await app.evaluate(
    ({ ipcMain }, { fixtures, source }) => {
      const api = new Function(`return (${source})`)()(fixtures);
      ipcMain.removeHandler('harbor:status');
      ipcMain.handle('harbor:status', () => ({
        ok: true,
        data: {
          signedIn: true,
          accountId: 'demo',
          roots: [],
          jobs: [],
          sync: { queued: 0, paused: false, recent: [], driveItems: [] },
        },
      }));
      ipcMain.removeHandler('harbor:request');
      ipcMain.handle('harbor:request', (_event, input) => {
        const result = api(input.path, input.method, input.body);
        return result.error
          ? { ok: false, error: result.error.message }
          : { ok: true, data: result };
      });
      ipcMain.removeHandler('harbor:removeSyncFolder');
      ipcMain.handle('harbor:removeSyncFolder', (_event, input) => ({
        ok: true,
        data: api('/v1/sync/folders/' + input.folderId, 'DELETE'),
      }));
      ipcMain.removeHandler('harbor:upload');
      ipcMain.handle('harbor:upload', (_event, input) => ({ ok: true, data: input }));
      ipcMain.removeHandler('harbor:download');
      ipcMain.handle('harbor:download', () => ({ ok: true, data: {} }));
    },
    { fixtures, source: fixtureApi.toString() },
  );
  const page = await app.firstWindow();
  await page.reload();
  await checkSeparation(page, 'desktop');
  await check(page, 'desktop');
  await checkRemoval(page, 'desktop');
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.id = 'test-drop';
    document.body.append(input);
  });
  await page.locator('#test-drop').setInputFiles(path.resolve('tests/fixtures/preview.webm'));
  const dropped = await page.evaluate(async () => {
    const file = (document.getElementById('test-drop') as HTMLInputElement).files![0];
    return window.harbor.uploadDropped({
      entries: [{ file, folders: ['Clips', '2026'] }],
      parentId: null,
    });
  });
  if (dropped.dropped?.[0]?.path !== path.resolve('tests/fixtures/preview.webm'))
    throw new Error('Native drop did not preserve file path');
  if (dropped.dropped[0].folders.join('/') !== 'Clips/2026')
    throw new Error('Native folder drop did not preserve folder layout');
  console.log('PASS desktop: native dropped files and folders use the existing upload bridge');
} finally {
  await app.close();
  await rm(profile, { recursive: true, force: true });
}
