export {};
/** A two-step sign-in either moves on or fails with a message; a wrong code returns its session. */
type TwoFactorStep = {
  twoFactor?: import('@harbor/contracts').TwoFactorChallenge;
  failed?: { code?: string; message: string; session?: string };
};
/** The local WebDAV server, as Settings shows it. */
type WebdavState = {
  enabled: boolean;
  running: boolean;
  /** End-to-end encrypted: served from inside the app, which decrypts on this computer. */
  encrypted: boolean;
  url: string;
  username: string;
  /** Shown only while the server runs. */
  password: string | null;
  /** Connected in Finder or File Explorer; undefined where neither exists. */
  mount?: { kind: 'finder' | 'explorer'; location: string } | null;
  error: string | null;
  /** How to start it from a terminal; null for encrypted accounts, which can't. */
  command: string | null;
};
/** The MCP server for AI apps, as Settings shows it. */
type McpState = {
  enabled: boolean;
  running: boolean;
  /** AI apps may create, change and move items to the Trash. */
  allowChanges: boolean;
  /** End-to-end encrypted: files are decrypted on this computer for the AI apps. */
  encrypted: boolean;
  /** For AI apps that connect over HTTP. */
  url: string;
  /** Sent as `Authorization: Bearer <secret>`; shown only while the server runs. */
  secret: string | null;
  /** What AI apps run to connect: `harbor0 mcp`. */
  command: string;
  /** Adds harbor0 to Claude Code, typed in a terminal. */
  claudeCode: string;
  clients: import('./mcp-clients').McpClientState[];
  /** The latest tool calls, newest first. */
  activity: import('./mcp-tools').ToolActivity[];
  error: string | null;
};
declare global {
  interface Window {
    harbor: {
      openSyncedItem: (input: { itemId: string }) => Promise<unknown>;
      status: () => Promise<any>;
      testNotification: () => Promise<{ shown: boolean }>;
      notificationSettings: () => Promise<void>;
      /** Unlocks an encrypted account here: the passphrase, or the recovery key and a new one. */
      e2eeUnlock: (
        input: { passphrase: string } | { recovery: string; passphrase: string },
      ) => Promise<{ unlocked: true }>;
      openAccountPage: (input: {
        page: 'signup' | 'forgot' | 'drive' | 'settings' | 'storage';
      }) => Promise<void>;
      /** The account's encryption for Settings, without its wrapped keys. */
      e2eeDetails: () => Promise<
        Omit<import('@harbor/contracts').E2eeState, 'passphrase' | 'recovery'> & {
          recoveryKey: boolean;
          thisDevice: string | null;
          locked: boolean;
        }
      >;
      /** Forgets the key on this computer; it needs the passphrase again. */
      e2eeLock: () => Promise<{ locked: true }>;
      /** After the keychain couldn't open this computer's saved key: the next sign-in gives it a new identity. */
      setUpAsNewComputer: () => Promise<{ ok: true }>;
      /** Signs in, or returns the account's two-step challenge to finish with loginVerify. */
      login: (input: {
        email: string;
        password: string;
      }) => Promise<{ twoFactor?: import('@harbor/contracts').TwoFactorChallenge }>;
      loginMethod: (input: {
        email: string;
        session: string;
        method: import('@harbor/contracts').TwoFactorMethod;
      }) => Promise<TwoFactorStep>;
      loginVerify: (input: {
        email: string;
        session: string;
        method: import('@harbor/contracts').TwoFactorMethod;
        code: string;
      }) => Promise<TwoFactorStep>;
      request: (input: { path: string; method?: string; body?: unknown }) => Promise<any>;
      disconnectBackup: (input: { id: string }) => Promise<{ disconnected: boolean }>;
      backupNow: (input: { id: string }) => Promise<{ queued: boolean; changes: number }>;
      archiveBackup: (input: { id: string; archived: boolean }) => Promise<{ queued: boolean }>;
      chooseRoot: (input: { mode: 'sync' | 'backup' }) => Promise<any>;
      rootSettings: (input: { id: string; paused: boolean; excluded: string[] }) => Promise<any>;
      selectSyncLocal: () => Promise<{ selectionId: string; path: string; name: string } | null>;
      syncCloudFolders: (input: { parentId: string | null; cursor?: string }) => Promise<{
        location: import('./sync-mapping').CloudLocation;
        items: import('@harbor/contracts').DriveItem[];
        nextCursor: string | null;
      }>;
      addSyncRoot: (input: {
        selectionId?: string;
        rootId?: string;
        cloudFolderId?: string | null;
        newFolderName?: string;
        shareId?: string;
      }) => Promise<any>;
      removeSyncFolder: (input: { folderId: string }) => Promise<unknown>;
      stopSyncRoot: (input: { id: string }) => Promise<any>;
      changeSyncLocal: (input: { id: string; selectionId: string }) => Promise<any>;
      reviewSyncConflict: (input: { id: string }) => Promise<any>;
      dismissSyncConflict: (input: { id: string }) => Promise<any>;
      pause: (input: { paused: boolean }) => Promise<any>;
      uploadDropped: (input: {
        entries: { file: File; folders: string[] }[];
        parentId: string | null;
      }) => Promise<any>;
      upload: (input: { parentId: string | null; recipient?: string }) => Promise<any>;
      /** Uploads files refused for a taken name as new versions, or under numbered names. */
      resolveUploads: (input: { keys: string[]; mode: 'replace' | 'keepBoth' }) => Promise<any>;
      previewText: (input: {
        driveItemId: string;
      }) => Promise<{ text: string; truncated: boolean }>;
      previewPdf: (input: { driveItemId: string }) => Promise<{ size: number }>;
      previewRange: (input: {
        driveItemId: string;
        begin: number;
        end: number;
      }) => Promise<Uint8Array>;
      readLink: (input: { url: string; open?: boolean }) => Promise<Uint8Array>;
      sealThumbnail: (input: { bytes: Uint8Array }) => Promise<Uint8Array>;
      pdfAsset: (input: { path: string }) => Promise<Uint8Array>;
      download: (input: {
        name: string;
        folder?: boolean;
        driveItemId?: string;
        versionId?: string;
        transferId?: string;
        entryId?: string;
      }) => Promise<any>;
      reveal: (input: { rootId: string }) => Promise<any>;
      diagnostics: () => Promise<any>;
      logout: () => Promise<any>;
      updateStatus: () => Promise<import('./updater').UpdateStatus>;
      checkForUpdate: () => Promise<import('./updater').UpdateStatus>;
      /** Downloads and installs the available update, then restarts the app. */
      installUpdate: () => Promise<{ restarting: boolean }>;
      /** Restarts into the update downloaded in the background. */
      restartToUpdate: () => Promise<{ restarting: boolean }>;
      mcp: () => Promise<McpState>;
      setMcp: (input: { enabled?: boolean; allowChanges?: boolean }) => Promise<McpState>;
      /** A new secret; AI apps set up with the old address and secret stop working. */
      resetMcpSecret: () => Promise<McpState>;
      /** Adds harbor0 to the AI app's MCP settings. */
      addMcpClient: (input: { client: import('./mcp-clients').McpClient }) => Promise<McpState>;
      onMcp: (callback: (state: McpState) => void) => () => void;
      webdav: () => Promise<WebdavState>;
      setWebdav: (input: { enabled: boolean }) => Promise<WebdavState>;
      /** Connects the server as a drive in Finder or File Explorer and opens it. */
      openWebdavDrive: () => Promise<WebdavState>;
      disconnectWebdavDrive: () => Promise<WebdavState>;
      /** Out of the Dock (macOS) or taskbar (Windows), opened from the tray icon instead. */
      trayOnly: () => Promise<{ supported: boolean; enabled: boolean }>;
      setTrayOnly: (input: {
        enabled: boolean;
      }) => Promise<{ supported: boolean; enabled: boolean }>;
      /** Opens harbor0 in the tray when this computer's user logs in. */
      loginItem: () => Promise<import('./login-item').LoginItemState>;
      setLoginItem: (input: { enabled?: boolean; background?: boolean }) => Promise<import('./login-item').LoginItemState>;
      /** Login Items (macOS) or Startup apps (Windows) in system settings. */
      openStartupSettings: () => Promise<void>;
      /** How long changed files wait before automatic backups save them, and whether files
       * written to while being saved are skipped. */
      backupSettings: () => Promise<import('./backups').BackupSettings>;
      setBackupSettings: (
        input: import('./backups').BackupSettings,
      ) => Promise<import('./backups').BackupSettings>;
      copyText: (input: { text: string }) => Promise<void>;
      /** Encrypted public links, whose secrets only this app's main process can open. */
      linkSecret: () => Promise<{ secretWrap: string }>;
      linkUrl: (input: { link: import('@harbor/contracts').PublicLink }) => Promise<string | null>;
      linkWrap: (input: {
        link: import('@harbor/contracts').PublicLink;
      }) => Promise<import('../../web/lib/e2ee-links').WrapProgress>;
      onLinkWrap: (
        callback: (update: {
          linkId: string;
          progress: import('../../web/lib/e2ee-links').WrapProgress;
        }) => void,
      ) => () => void;
      /** The folder the window shows, so the sync status lists only its pending items. */
      viewFolder: (input: { id: string | null }) => Promise<void>;
      onWebdav: (callback: (state: WebdavState) => void) => () => void;
      onUpdate: (callback: (status: import('./updater').UpdateStatus) => void) => () => void;
      onStatus: (callback: (state: any) => void) => () => void;
      /** Live updates connection changes and pushed hints to refresh. */
      onLive: (
        callback: (event: { connected: boolean; type?: 'changes' | 'notification' }) => void,
      ) => () => void;
      onIncoming: (callback: (content: import('./incoming').IncomingContent) => void) => () => void;
      onUploadProgress: (
        callback: (uploads: import('../../web/lib/upload-activity').FileUpload[]) => void,
      ) => () => void;
      onZipProgress: (
        callback: (
          progress:
            | (import('../../../packages/api-client/src/archive-download').FolderDownloadProgress & {
                name: string;
              })
            | null,
        ) => void,
      ) => () => void;
      onSend: (callback: () => void) => () => void;
      /** The startup tidy of the journals while it runs, step by step; null once it's done. */
      onTidying: (
        callback: (progress: import('./journal-tidy').TidyProgress | null) => void,
      ) => () => void;
      onAuthenticated: (callback: () => void) => () => void;
      onSignedOut: (callback: (reason: string | null) => void) => () => void;
    };
  }
}
