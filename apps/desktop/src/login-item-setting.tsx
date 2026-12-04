import { useEffect, useState } from 'react';
import { Alert } from '../../web/components/ui/alert';
import { Button } from '../../web/components/ui/button';
import { Checkbox } from '../../web/components/ui/checkbox';

type LoginItemState = Awaited<ReturnType<Window['harbor']['loginItem']>>;

/**
 * Settings → Desktop settings: open harbor0 when you log in, off by default, and whether it starts
 * in the background (in the tray, no window), on by default.
 */
export function LoginItemSetting() {
  const bridge = window.harbor;
  const [state, setState] = useState<LoginItemState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    void bridge.loginItem().then(setState, () => {});
  }, [bridge]);
  if (!state || state.support === 'none') return null;
  const classes = document.documentElement.classList;
  const mac = classes.contains('platform-darwin');
  const windows = classes.contains('platform-win32');
  const where = mac ? 'menu bar' : 'system tray';
  const title = windows ? 'Open harbor0 when you sign in to Windows' : 'Open harbor0 when you log in';
  const description =
    'Sync, backups and the local WebDAV server start as soon as you log in, before you open harbor0.';
  const backgroundDescription = classes.contains('platform-linux')
    ? `harbor0 stays in the ${where} without opening its window. On desktops that don’t show tray icons, the window starts minimized.`
    : `harbor0 stays in the ${where} without opening its window.`;
  async function act(task: () => Promise<LoginItemState | void>) {
    setBusy(true);
    setError('');
    try {
      const next = await task();
      if (next) setState(next);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  // The Store package's startup task can only be turned on in Windows Settings.
  if (state.support === 'windows-settings')
    return (
      <>
        {error && <Alert tone="error">{error}</Alert>}
        <div className="choice">
          <span>
            <strong>{title}</strong>
            <span className="muted">
              {description} Turn on harbor0 in Windows Settings under Apps → Startup.{' '}
              <Button
                variant="link"
                size="sm"
                disabled={busy}
                onClick={() => void act(() => bridge.openStartupSettings())}
              >
                Open Startup settings
              </Button>
            </span>
          </span>
        </div>
      </>
    );
  return (
    <>
      {error && <Alert tone="error">{error}</Alert>}
      <label className="choice">
        <Checkbox
          checked={state.enabled}
          disabled={busy}
          onChange={(event) =>
            void act(() => bridge.setLoginItem({ enabled: event.target.checked }))
          }
        />
        <span>
          <strong>{title}</strong>
          <span className="muted">{description}</span>
        </span>
      </label>
      {state.enabled && (
        <label className="choice login-item-background">
          <Checkbox
            checked={state.background}
            disabled={busy}
            onChange={(event) =>
              void act(() => bridge.setLoginItem({ background: event.target.checked }))
            }
          />
          <span>
            <strong>Start in the background</strong>
            <span className="muted">{backgroundDescription}</span>
          </span>
        </label>
      )}
      {state.needsApproval && (
        <Alert tone="warning">
          macOS needs your approval before harbor0 can open at login. Allow harbor0 in System
          Settings under General → Login Items.{' '}
          <Button
            variant="link"
            size="sm"
            disabled={busy}
            onClick={() => void act(() => bridge.openStartupSettings())}
          >
            Open Login Items
          </Button>
        </Alert>
      )}
    </>
  );
}
