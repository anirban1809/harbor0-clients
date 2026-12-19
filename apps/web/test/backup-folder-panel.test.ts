// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ApiClient } from '@harbor/api-client';
import { BackupFolderPanel, type BackupDesktop } from '../components/backup-folder-panel';

afterEach(cleanup);

const root = {
  id: 'b1',
  remoteRootDriveItemId: 'folder-1',
  localPathDisplayName: 'Documents',
  deviceName: 'Studio Mac',
  state: 'ACTIVE',
};
const run = {
  id: 'r1',
  state: 'COMPLETED',
  trigger: 'AUTOMATIC',
  startedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  completedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  fileCount: 3,
  sizeBytes: 2048,
};
function api(backups = [root]) {
  const request = vi.fn(async (path: string) => {
    if (path === '/v1/backups') return { items: backups };
    if (path.endsWith('/runs')) return { items: [run] };
    if (path.endsWith('/restores')) return { items: [] };
    throw new Error(`Unexpected ${path}`);
  });
  return { request } as unknown as ApiClient & { request: typeof request };
}

it('shows nothing for a folder that is not a backup', async () => {
  const client = api();
  const { container } = render(
    createElement(BackupFolderPanel, { api: client, folderId: 'other' }),
  );
  await waitFor(() => expect(client.request).toHaveBeenCalledWith('/v1/backups'));
  expect(container.innerHTML).toBe('');
});

it('on the web, shows the status and points to the source computer for controls', async () => {
  render(createElement(BackupFolderPanel, { api: api(), folderId: 'folder-1' }));
  await screen.findByText('Backed up');
  screen.getByText(/To back up now, pause or archive, open the desktop app on Studio Mac/);
  expect(screen.queryByRole('button', { name: 'Back up now' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /History/ }));
  await screen.findByText(/Automatic backup/);
});

it('on the computer that backs it up, offers back up now and pause', async () => {
  const desktop: BackupDesktop = {
    roots: [{ id: 'local-1', remoteId: 'folder-1', paused: false }],
    backup: vi.fn(async () => ({ changes: 2 })),
    disconnect: vi.fn(),
    archive: vi.fn(),
    setPaused: vi.fn(async () => {}),
    download: vi.fn(),
    options: vi.fn(),
    refresh: vi.fn(async () => {}),
  };
  render(createElement(BackupFolderPanel, { api: api(), folderId: 'folder-1', desktop }));
  fireEvent.click(await screen.findByRole('button', { name: 'Back up now' }));
  await screen.findByText('Backing up 2 changed files.');
  expect(desktop.backup).toHaveBeenCalledWith('local-1');
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  await waitFor(() => expect(desktop.setPaused).toHaveBeenCalledWith(desktop.roots[0], true));
});

it('keeps a run’s file list whole when it is read again while Show more is loading', async () => {
  // Only the panel's own polling is on a clock the test moves.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const running = { ...run, state: 'RUNNING', startedAt: new Date().toISOString() };
    const file = (name: string) => ({
      relativePath: name,
      itemId: name,
      versionId: 'v1',
      sizeBytes: 1,
      modifiedAt: running.startedAt,
      savedAt: running.startedAt,
    });
    const numbered = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, n) => file(`file-${from + n}`));
    // Once the backup saves one more file, it comes first and every other moves down one.
    let saved = false;
    let releaseMore: () => void = () => {};
    const held = new Promise<void>((resolve) => (releaseMore = resolve));
    const request = vi.fn(async (path: string) => {
      if (path === '/v1/backups') return { items: [root] };
      if (path.endsWith('/runs')) return { items: [running] };
      if (path.endsWith('/restores')) return { items: [] };
      const cursor = /files\?cursor=(.*)$/.exec(path)?.[1];
      if (cursor === 'old-200') {
        // What Show more asked for, answered late.
        await held;
        return { items: numbered(200, 400), nextCursor: 'old-400' };
      }
      if (cursor === 'new-200') return { items: numbered(199, 399), nextCursor: 'new-400' };
      if (path.endsWith('/files'))
        return saved
          ? { items: [file('newest'), ...numbered(0, 199)], nextCursor: 'new-200' }
          : { items: numbered(0, 200), nextCursor: 'old-200' };
      throw new Error(`Unexpected ${path}`);
    });
    const client = { request } as unknown as ApiClient;
    render(createElement(BackupFolderPanel, { api: client, folderId: 'folder-1' }));
    // The history opens in a dialog, outside the panel's own element.
    const shown = () =>
      [...document.querySelectorAll('.backup-run-files .list-row strong')].map(
        (row) => row.textContent,
      );
    fireEvent.click(await screen.findByRole('button', { name: /History/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Automatic backup/ }));
    await waitFor(() => expect(shown()).toHaveLength(200));

    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(expect.stringContaining('old-200')));
    // The panel's regular check comes round, and finds the newly saved file.
    saved = true;
    vi.advanceTimersByTime(30_000);
    await waitFor(() => expect(request).toHaveBeenCalledWith(expect.stringContaining('new-200')));
    releaseMore();

    await waitFor(() => expect(shown()).toHaveLength(400));
    const names = shown();
    // 400 different files, in the list's own order: none twice, none skipped.
    expect(new Set(names).size).toBe(400);
    expect(names.slice(0, 3)).toEqual(['newest', 'file-0', 'file-1']);
    expect(names).toContain('file-199');
    expect(names.at(-1)).toBe('file-398');
    // And it stays that way.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(shown()).toEqual(names);
  } finally {
    vi.useRealTimers();
  }
});
