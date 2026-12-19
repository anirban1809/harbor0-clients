import { contextBridge, ipcRenderer, webUtils } from 'electron';
const channels = [
  'status',
  'testNotification',
  'notificationSettings',
  'openAccountPage',
  'login',
  'setUpAsNewComputer',
  'loginMethod',
  'loginVerify',
  'request',
  'chooseRoot',
  'backupNow',
  'archiveBackup',
  'disconnectBackup',
  'selectSyncLocal',
  'syncCloudFolders',
  'addSyncRoot',
  'stopSyncRoot',
  'removeSyncFolder',
  'changeSyncLocal',
  'reviewSyncConflict',
  'dismissSyncConflict',
  'rootSettings',
  'pause',
  'upload',
  'resolveUploads',
  'download',
  'previewText',
  'previewPdf',
  'previewRange',
  'readLink',
  'sealThumbnail',
  'pdfAsset',
  'reveal',
  'openSyncedItem',
  'diagnostics',
  'logout',
  'e2eeUnlock',
  'e2eeDetails',
  'e2eeLock',
  'updateStatus',
  'checkForUpdate',
  'installUpdate',
  'restartToUpdate',
  'webdav',
  'setWebdav',
  'openWebdavDrive',
  'disconnectWebdavDrive',
  'mcp',
  'setMcp',
  'resetMcpSecret',
  'addMcpClient',
  'trayOnly',
  'setTrayOnly',
  'loginItem',
  'setLoginItem',
  'openStartupSettings',
  'backupSettings',
  'setBackupSettings',
  'copyText',
  'linkSecret',
  'linkUrl',
  'linkWrap',
  'viewFolder',
] as const;
const bridge = Object.fromEntries(
  channels.map((name) => [
    name,
    async (input?: unknown) => {
      const result = await ipcRenderer.invoke('harbor:' + name, input);
      if (!result.ok) throw new Error(result.error);
      return result.data;
    },
  ]),
);
window.addEventListener('DOMContentLoaded', () => {
  document.documentElement.classList.add(`platform-${process.platform}`);
});
contextBridge.exposeInMainWorld('harbor', {
  ...bridge,
  onIncoming: (callback: (content: unknown) => void) => {
    const listener = (_: unknown, content: unknown) => callback(content);
    ipcRenderer.on('harbor:incoming', listener);
    return () => ipcRenderer.removeListener('harbor:incoming', listener);
  },
  uploadDropped: async ({
    entries,
    parentId,
  }: {
    entries: { file: File; folders: string[] }[];
    parentId: string | null;
  }) => {
    const dropped: { path: string; folders: string[] }[] = [];
    for (const { file, folders } of entries) {
      let filename = webUtils.getPathForFile(file);
      // Made in the window (unpacked from an archive): saved to disk first, then uploaded.
      if (!filename) {
        const staged = await ipcRenderer.invoke('harbor:stageUpload', {
          name: file.name,
          bytes: new Uint8Array(await file.arrayBuffer()),
          lastModified: file.lastModified,
        });
        if (!staged.ok) throw new Error(staged.error);
        filename = staged.data.path;
      }
      if (filename) dropped.push({ path: filename, folders });
    }
    if (!dropped.length) throw new Error('Drop files from your computer to upload them.');
    const result = await ipcRenderer.invoke('harbor:upload', { parentId, dropped });
    if (!result.ok) throw new Error(result.error);
    return result.data;
  },
  onUploadProgress: (callback: (uploads: unknown) => void) => {
    const listener = (_: unknown, uploads: unknown) => callback(uploads);
    ipcRenderer.on('harbor:upload-progress', listener);
    return () => ipcRenderer.removeListener('harbor:upload-progress', listener);
  },
  onLinkWrap: (callback: (update: unknown) => void) => {
    const listener = (_: unknown, update: unknown) => callback(update);
    ipcRenderer.on('harbor:link-wrap', listener);
    return () => ipcRenderer.removeListener('harbor:link-wrap', listener);
  },
  onZipProgress: (callback: (progress: unknown) => void) => {
    const listener = (_: unknown, progress: unknown) => callback(progress);
    ipcRenderer.on('harbor:zip-progress', listener);
    return () => ipcRenderer.removeListener('harbor:zip-progress', listener);
  },
  onUpdate: (callback: (status: unknown) => void) => {
    const listener = (_: unknown, status: unknown) => callback(status);
    ipcRenderer.on('harbor:update', listener);
    return () => ipcRenderer.removeListener('harbor:update', listener);
  },
  onStatus: (callback: (state: unknown) => void) => {
    const listener = (_: unknown, state: unknown) => callback(state);
    ipcRenderer.on('harbor:status', listener);
    return () => ipcRenderer.removeListener('harbor:status', listener);
  },
  onLive: (callback: (event: unknown) => void) => {
    const listener = (_: unknown, event: unknown) => callback(event);
    ipcRenderer.on('harbor:live', listener);
    return () => ipcRenderer.removeListener('harbor:live', listener);
  },
  // The tray's "Send a file".
  onSend: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('harbor:send', listener);
    return () => ipcRenderer.removeListener('harbor:send', listener);
  },
  onMcp: (callback: (state: unknown) => void) => {
    const listener = (_: unknown, state: unknown) => callback(state);
    ipcRenderer.on('harbor:mcp', listener);
    return () => ipcRenderer.removeListener('harbor:mcp', listener);
  },
  onWebdav: (callback: (state: unknown) => void) => {
    const listener = (_: unknown, state: unknown) => callback(state);
    ipcRenderer.on('harbor:webdav', listener);
    return () => ipcRenderer.removeListener('harbor:webdav', listener);
  },
  // The startup tidy of harbor0's records on this computer, while it runs; null once it's done.
  onTidying: (callback: (progress: unknown) => void) => {
    const listener = (_: unknown, progress: unknown) => callback(progress);
    ipcRenderer.on('harbor:tidying', listener);
    return () => ipcRenderer.removeListener('harbor:tidying', listener);
  },
  onAuthenticated: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('harbor:authenticated', listener);
    return () => ipcRenderer.removeListener('harbor:authenticated', listener);
  },
  onSignedOut: (callback: (reason: string | null) => void) => {
    const listener = (_event: unknown, reason?: string | null) =>
      callback(typeof reason === 'string' ? reason : null);
    ipcRenderer.on('harbor:signed-out', listener);
    return () => ipcRenderer.removeListener('harbor:signed-out', listener);
  },
});
