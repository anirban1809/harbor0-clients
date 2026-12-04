'use client';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Dialog as Base } from '@base-ui/react/dialog';
import {
  ArrowDownToLine,
  FileQuestion,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Music,
  PanelRightClose,
  PanelRightOpen,
  X,
} from 'lucide-react';
import { fileDate, fileKind, fileSize, type FileEntry } from '../lib/file-metadata';
import { useFeatureFlag } from '../lib/feature-flags';
import {
  previewKind,
  type PreviewKind,
  type PreviewContent,
  type PreviewLoader,
  type ReadRange,
} from '../lib/file-preview';
import { Drawer } from './ui/dialog';
import { previewCache, previewCacheKey } from '../lib/preview-cache';
import { Button } from './ui/button';
import { linkRanges, PdfPreview } from './pdf-preview';

/** What the preview learns about a file once it opens: shown with the file's details. */
export type MediaDetails = { width?: number; height?: number; duration?: number; pages?: number };

// The viewer remembers whether it was last used full screen, and whether its details were open.
const fullScreenKey = 'harbor0.preview.fullscreen';
const detailsKey = 'harbor0.preview.details';
const remembered = (key: string, fallback: boolean) => {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value === '1';
  } catch {
    return fallback;
  }
};
const remember = (key: string, value: boolean) => {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // Private windows may refuse storage; the choice then lasts for this preview only.
  }
};
/** Kinds that open full screen: the others read just as well in the tray. */
const fullScreenKinds: ReadonlySet<PreviewKind> = new Set(['image', 'video', 'pdf']);

export function FilePreview({
  item,
  cacheScope,
  load,
  pdf = false,
  onDownload,
  onClose,
}: {
  item: FileEntry;
  cacheScope: string;
  load: PreviewLoader;
  /** Show PDFs with pdf.js, while the pdf-preview flag is on. */
  pdf?: boolean;
  onDownload: () => void;
  onClose: () => void;
}) {
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const detected = previewKind(item);
  const enabled = useFeatureFlag('fullscreen-previews');
  const canFullScreen =
    enabled && !!detected && fullScreenKinds.has(detected) && (detected !== 'pdf' || pdf);
  const [fullScreen, setFullScreen] = useState(() => remembered(fullScreenKey, false));
  const [media, setMedia] = useState<MediaDetails>({});
  const key = previewCacheKey(cacheScope, item);
  useEffect(() => setMedia({}), [key]);
  const switchTo = (value: boolean) => {
    setFullScreen(value);
    remember(fullScreenKey, value);
  };
  const finalFocus = () => {
    const fallback = Array.from(document.querySelectorAll<HTMLElement>('.file-entry-open')).find(
      (button) => button.dataset.fileId === item.id,
    );
    return fallback ?? (opener?.isConnected ? opener : null);
  };
  const preview = (full: boolean) => (
    <PreviewBody
      key={key}
      item={item}
      cacheScope={cacheScope}
      load={load}
      pdf={pdf}
      full={full}
      onMedia={(found) => setMedia((current) => ({ ...current, ...found }))}
      onExpand={canFullScreen && !full ? () => switchTo(true) : undefined}
    />
  );
  if (fullScreen && canFullScreen)
    return (
      <FullScreenPreview
        item={item}
        media={media}
        finalFocus={finalFocus}
        onExit={() => switchTo(false)}
        onClose={onClose}
        onDownload={onDownload}
      >
        {preview(true)}
      </FullScreenPreview>
    );
  return (
    <Drawer
      open
      modal={false}
      className="file-preview-tray"
      title={item.name}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      finalFocus={finalFocus}
      actions={
        canFullScreen && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Open full screen"
            title="Open full screen"
            onClick={() => switchTo(true)}
          >
            <Maximize2 aria-hidden="true" />
          </Button>
        )
      }
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Close preview
          </Button>
          <Button onClick={onDownload}>
            <ArrowDownToLine />
            Download
          </Button>
        </>
      }
    >
      {preview(false)}
      <section className="file-preview-info" aria-label="File information">
        <h3>File information</h3>
        <FileDetails item={item} media={media} />
      </section>
    </Drawer>
  );
}

/** Fills the window with the file, with its details in a panel that folds away. */
function FullScreenPreview({
  item,
  media,
  finalFocus,
  onExit,
  onClose,
  onDownload,
  children,
}: {
  item: FileEntry;
  media: MediaDetails;
  finalFocus: () => HTMLElement | null;
  onExit: () => void;
  onClose: () => void;
  onDownload: () => void;
  children: ReactNode;
}) {
  const [details, setDetails] = useState(() =>
    // Phones start with the details folded away, since there they cover the file.
    remembered(detailsKey, !matchMedia('(max-width: 760px)').matches),
  );
  const toggleDetails = () => {
    setDetails(!details);
    remember(detailsKey, !details);
  };
  return (
    <Base.Root
      open
      // Escape steps back to the tray; the close button closes the preview.
      onOpenChange={(open) => {
        if (!open) onExit();
      }}
    >
      <Base.Portal>
        <Base.Popup className="file-viewer dark" finalFocus={finalFocus}>
          <header className="file-viewer-bar">
            <Base.Title className="file-viewer-title">{item.name}</Base.Title>
            <div className="file-viewer-actions">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={details ? 'Hide file information' : 'Show file information'}
                title={details ? 'Hide file information' : 'Show file information'}
                aria-expanded={details}
                aria-controls="file-viewer-details"
                onClick={toggleDetails}
              >
                {details ? (
                  <PanelRightClose aria-hidden="true" />
                ) : (
                  <PanelRightOpen aria-hidden="true" />
                )}
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Download"
                title="Download"
                onClick={onDownload}
              >
                <ArrowDownToLine aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Exit full screen"
                title="Exit full screen"
                onClick={onExit}
              >
                <Minimize2 aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Close preview"
                title="Close preview"
                onClick={onClose}
              >
                <X aria-hidden="true" />
              </Button>
            </div>
          </header>
          <div className="file-viewer-main">
            <div className="file-viewer-stage">{children}</div>
            <aside
              id="file-viewer-details"
              className="file-viewer-details"
              aria-label="File information"
              hidden={!details}
            >
              <h3>File information</h3>
              <FileDetails item={item} media={media} />
            </aside>
          </div>
        </Base.Popup>
      </Base.Portal>
    </Base.Root>
  );
}

function duration(seconds: number) {
  const whole = Math.round(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** The file's details: what the listing knows, then what opening it revealed. */
export function FileDetails({ item, media = {} }: { item: FileEntry; media?: MediaDetails }) {
  const rows: [string, string][] = [
    ['Type', fileKind(item)],
    ['Size', fileSize(item.sizeBytes)],
    ...(media.width && media.height
      ? [['Dimensions', `${media.width} × ${media.height}`] as [string, string]]
      : []),
    ...(media.duration && Number.isFinite(media.duration)
      ? [['Length', duration(media.duration)] as [string, string]]
      : []),
    ...(media.pages ? [['Pages', media.pages.toLocaleString()] as [string, string]] : []),
    ...(item.createdAt ? [['Created', fileDate(item.createdAt).full] as [string, string]] : []),
    ...(item.updatedAt ? [['Modified', fileDate(item.updatedAt).full] as [string, string]] : []),
  ];
  return (
    <dl className="details">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The preview itself, without the tray: public link pages show a shared file's inline. */
export function PreviewBody({
  item,
  load,
  cacheScope,
  pdf,
  full = false,
  onMedia,
  onExpand,
}: {
  item: FileEntry;
  load: PreviewLoader;
  cacheScope: string;
  pdf: boolean;
  /** Fill the space it is given, as the full-screen viewer does. */
  full?: boolean;
  /** Told the size, length or page count once the file opens. */
  onMedia?: (details: MediaDetails) => void;
  /** Clicking an image opens it full screen. */
  onExpand?: () => void;
}) {
  const cache = previewCache(load);
  const key = previewCacheKey(cacheScope, item);
  const detected = previewKind(item);
  const kind = detected === 'pdf' && !pdf ? null : detected;
  const [content, setContent] = useState<PreviewContent | undefined>(() => cache.get(key));
  const [error, setError] = useState('');
  const [ready, setReady] = useState(() => {
    const cached = cache.get(key);
    return !!cached && 'text' in cached;
  });
  const [attempt, setAttempt] = useState(0);
  // Full screen, an image fits the window until clicked, then shows at its own size.
  const [zoomed, setZoomed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const cached = cache.get(key);
    setContent(cached);
    setError('');
    setReady(!!cached && 'text' in cached);
    if (kind)
      void cache
        .load(
          key,
          async () => {
            // The request is shared across closes/reopens; only the subscriber is cancelled.
            const result = await load(item, new AbortController().signal);
            return result;
          },
          kind === 'text' ? 5 * 60_000 : 30_000,
        )
        .then((result) => {
          if (controller.signal.aborted) return;
          setContent(result);
          if ('text' in result) setReady(true);
        })
        .catch((e: Error) => {
          if (controller.signal.aborted) return;
          // A file that isn't text says so, as does a loader that can't show this file;
          // anything else is most likely the connection.
          setError(
            e?.message?.includes('binary data') || e?.name === 'PreviewUnavailable'
              ? e.message
              : 'Could not load this preview. Check your connection and try again.',
          );
        });
    return () => controller.abort();
  }, [item.id, item.name, item.mimeType, item.sizeBytes, load, kind, attempt, cache, key]);
  const readPdfRange = useMemo<ReadRange | undefined>(() => {
    if (kind !== 'pdf') return;
    // An encrypted file, or one the desktop app reads for this page, comes with its own reader.
    if (content && 'read' in content) return content.read;
    if (!content || !('url' in content)) return;
    return linkRanges(content.url, async () => {
      const fresh = await load(item, new AbortController().signal);
      if (!('url' in fresh)) throw new Error('Expected a download link.');
      return fresh.url;
    });
    // A new item or link is what starts a new read; the item's other fields do not.
  }, [kind, content, item.id]);
  const mediaError = () =>
    setError(
      'This file could not be displayed. Its format may not be supported, or the preview link may have expired. Try again or download the file.',
    );
  return (
    <div className={full ? 'file-preview-body is-full' : 'file-preview-body'}>
      {!kind ? (
        <div className="file-preview-message">
          <FileQuestion aria-hidden="true" />
          <p>No preview available for this file type. Download it to open it on your device.</p>
        </div>
      ) : error ? (
        <div className="file-preview-message" role="alert">
          <p>{error}</p>
          <Button
            variant="outline"
            onClick={() => {
              cache.delete(key);
              setAttempt((value) => value + 1);
            }}
          >
            Try again
          </Button>
        </div>
      ) : (
        <>
          {!ready && kind !== 'pdf' && (
            <div className="file-preview-loading" role="status">
              <LoaderCircle className="spin" size={18} />
              Loading preview…
            </div>
          )}
          {content && 'text' in content && (
            <>
              {content.truncated && (
                <p className="file-preview-notice">
                  Showing the first 1 MB. Download to read the full file.
                </p>
              )}
              {content.text === '' ? (
                <p className="file-preview-message">This text file is empty.</p>
              ) : (
                <pre className="file-preview-text" tabIndex={0} aria-label="Text preview">
                  {content.text}
                </pre>
              )}
            </>
          )}
          {content && 'url' in content && kind === 'image' && (
            <img
              className={zoomed ? 'file-preview-image is-zoomed' : 'file-preview-image'}
              data-action={
                full ? (zoomed ? 'zoom-out' : 'zoom-in') : onExpand ? 'expand' : undefined
              }
              src={content.url}
              alt={item.name}
              referrerPolicy="no-referrer"
              onClick={full ? () => setZoomed((value) => !value) : onExpand}
              onLoad={(event) => {
                setReady(true);
                const image = event.currentTarget;
                onMedia?.({ width: image.naturalWidth, height: image.naturalHeight });
              }}
              onError={mediaError}
            />
          )}
          {content && 'url' in content && kind === 'video' && (
            <video
              className="file-preview-video"
              src={content.url}
              controls
              playsInline
              preload="metadata"
              aria-label={`Video preview: ${item.name}`}
              onLoadedMetadata={(event) => {
                setReady(true);
                const video = event.currentTarget;
                onMedia?.({
                  width: video.videoWidth || undefined,
                  height: video.videoHeight || undefined,
                  duration: video.duration,
                });
              }}
              onError={mediaError}
            />
          )}
          {kind === 'pdf' && (
            // Shown at once as a blank page, then filled in once the link arrives.
            <PdfPreview
              read={readPdfRange}
              size={content && 'read' in content ? content.size : item.sizeBytes}
              name={item.name}
              onReady={(pages) => {
                setReady(true);
                onMedia?.({ pages });
              }}
              onError={(message) => (message ? setError(message) : mediaError())}
            />
          )}
          {content && 'url' in content && kind === 'audio' && (
            <div className="file-preview-audio">
              <Music size={48} aria-hidden="true" />
              <audio
                src={content.url}
                controls
                preload="metadata"
                aria-label={`Audio preview: ${item.name}`}
                onLoadedMetadata={(event) => {
                  setReady(true);
                  onMedia?.({ duration: event.currentTarget.duration });
                }}
                onError={mediaError}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}
