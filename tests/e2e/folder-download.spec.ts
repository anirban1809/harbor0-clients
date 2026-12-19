import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { ZipReader, Uint8ArrayReader, TextWriter } from '@zip.js/zip.js';

// A folder is downloaded as one ZIP built in the browser: the app lists the folder, downloads each
// file from storage and writes them into the ZIP, keeping empty folders.
const base = {
  ownerUserId: 'demo',
  revision: 1,
  updatedAt: '2026-09-26T00:00:00Z',
  createdAt: '2026-09-26T00:00:00Z',
};
const folder = { ...base, id: 'folder', name: 'Project 🌍', type: 'FOLDER', sizeBytes: 11 };
const children: Record<string, object[]> = {
  root: [folder],
  folder: [
    { ...base, id: 'nested', name: 'Nested', type: 'FOLDER', parentId: 'folder', sizeBytes: 5 },
    { ...base, id: 'empty', name: 'Empty', type: 'FOLDER', parentId: 'folder', sizeBytes: 0 },
    {
      ...base,
      id: 'readme',
      name: 'readme.md',
      type: 'FILE',
      parentId: 'folder',
      mimeType: 'text/markdown',
      sizeBytes: 6,
    },
  ],
  nested: [
    {
      ...base,
      id: 'notes',
      name: 'notes.txt',
      type: 'FILE',
      parentId: 'nested',
      mimeType: 'text/plain',
      sizeBytes: 5,
    },
  ],
  empty: [],
};
const contents: Record<string, string> = { readme: '# Hi!\n', notes: 'Hello' };

async function fixtures(page: Page) {
  const state = {
    /** Storage holds back the file named here until `release` is called. */
    holding: null as string | null,
    release: () => {},
    /** Storage fails the download of the file named here. */
    failing: null as string | null,
    fetched: [] as string[],
    serverZips: 0,
  };
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/users/me'))
      return route.fulfill({
        json: {
          user: {
            id: 'demo',
            displayName: 'ZIP test',
            username: 'ziptest',
            email: 'zip@example.test',
            createdAt: '2026-09-01T00:00:00Z',
          },
          storage: { usedBytes: 11, quotaBytes: 100000000000, reservedBytes: 0 },
        },
      });
    // The server no longer builds folder ZIPs.
    if (path.includes('/folder-downloads')) {
      state.serverZips++;
      return route.fulfill({ status: 404, json: {} });
    }
    if (path.endsWith('/downloads')) {
      const { driveItemId } = route.request().postDataJSON() as { driveItemId: string };
      return route.fulfill({
        json: {
          downloadUrl: `http://127.0.0.1:9100/files/${driveItemId}`,
          sizeBytes: contents[driveItemId].length,
          contentHash: 'unused',
        },
      });
    }
    const listed = /folders\/([^/]+)\/children/.exec(path);
    return route.fulfill({
      json: { items: listed ? (children[listed[1]] ?? []) : [], nextCursor: null },
    });
  });
  await page.route('http://127.0.0.1:9100/files/*', async (route) => {
    const id = route.request().url().split('/').at(-1)!;
    state.fetched.push(id);
    if (id === state.failing) return route.fulfill({ status: 500, body: 'Storage failed' });
    if (id === state.holding)
      await new Promise<void>((resolve) => {
        state.release = resolve;
      });
    await route
      .fulfill({
        headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain' },
        body: contents[id],
      })
      // Cancelled by the page meanwhile.
      .catch(() => {});
  });
  // Built in memory and saved as an ordinary download, which the test can read, instead of
  // through Chrome's save dialog.
  await page.addInitScript(() => {
    delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  await page.goto('/drive');
  await expect(
    page.getByRole('button', { name: `Actions for ${folder.name}`, exact: true }),
  ).toBeVisible();
  return state;
}
async function start(page: Page) {
  await page.getByRole('button', { name: `Actions for ${folder.name}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Download', exact: true }).click();
}
const status = (page: Page) => page.getByRole('status', { name: 'Download status' });

test('builds one ZIP in the browser with every file and empty folder', async ({
  page,
}, testInfo) => {
  const state = await fixtures(page);
  state.holding = 'notes';
  const pending = page.waitForEvent('download');
  await start(page);
  await expect(status(page)).toContainText('of 2 files');
  await page.screenshot({ path: testInfo.outputPath('zip-progress.png') });
  state.release();
  const download = await pending;
  expect(download.suggestedFilename()).toBe('Project 🌍.zip');
  await download.saveAs(testInfo.outputPath('Project.zip'));
  const reader = new ZipReader(
    new Uint8ArrayReader(await readFile(testInfo.outputPath('Project.zip'))),
    { useWebWorkers: false },
  );
  const entries = await reader.getEntries();
  const text = async (name: string) => {
    const entry = entries.find((e) => e.filename.endsWith(name))!;
    return !entry.directory && (await entry.getData(new TextWriter()));
  };
  expect(await text('Nested/notes.txt')).toBe('Hello');
  expect(await text('readme.md')).toBe('# Hi!\n');
  expect(entries.some((e) => e.directory && e.filename.endsWith('Empty/'))).toBe(true);
  await reader.close();
  expect(state.fetched.sort()).toEqual(['notes', 'readme']);
  expect(state.serverZips).toBe(0);
  await expect(page.getByText('Saved 2 files to Project 🌍.zip.')).toBeVisible();
  await expect(status(page)).toBeHidden();
});

test('cancelling saves nothing and allows another download', async ({ page }) => {
  const state = await fixtures(page);
  state.holding = 'notes';
  let downloads = 0;
  page.on('download', () => downloads++);
  await start(page);
  await expect(status(page)).toBeVisible();
  await expect.poll(() => state.fetched.includes('notes')).toBe(true);
  await status(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(status(page)).toBeHidden();
  state.release();
  expect(downloads).toBe(0);
  state.holding = null;
  const download = page.waitForEvent('download');
  await start(page);
  await download;
  expect(downloads).toBe(1);
});

test('a file that fails to download shows an error and saves no ZIP', async ({ page }) => {
  const state = await fixtures(page);
  state.failing = 'notes';
  let downloads = 0;
  page.on('download', () => downloads++);
  await start(page);
  await expect(
    page.getByRole('alert').filter({ hasText: 'The download failed (500)' }),
  ).toBeVisible();
  await expect(status(page)).toBeHidden();
  expect(downloads).toBe(0);
  // The folder can be downloaded again.
  await page.getByRole('button', { name: `Actions for ${folder.name}`, exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Download', exact: true })).toBeEnabled();
});

test('keeps download progress visible across workspace navigation', async ({ page }) => {
  const state = await fixtures(page);
  state.holding = 'notes';
  const download = page.waitForEvent('download');
  await start(page);
  await expect(status(page)).toBeVisible();
  await page.getByRole('link', { name: 'Storage', exact: true }).click();
  await expect(page).toHaveURL(/\/storage/);
  await expect(status(page)).toContainText('of 2 files');
  state.release();
  await download;
  await expect(status(page)).toBeHidden();
});
