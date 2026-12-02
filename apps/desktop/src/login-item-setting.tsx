import { useEffect, useState } from 'react';
import { Alert } from '../../web/components/ui/alert';
import { Button } from '../../web/components/ui/button';
import { Checkbox } from '../../web/components/ui/checkbox';

type LoginItemState = Awaited<ReturnType<Window['harbor']['loginItem']>>;

/** Settings → Desktop settings: start harbor0 in the tray when you log in. Off by default. */
export function LoginItemSetting() {
  const bridge = window.harbor;
  const [state, setState] = useState<LoginItemState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    void bridge.loginItem().then(setState, () => {});
  }, [bridge]);
  if (!state || state.support === 'none') return null;
  const mac = document.documentElement.classList.contains('platform-darwin');
  const where = mac ? 'menu bar' : 'system tray';
  const description = `harbor0 starts in the ${where} so sync, backups and the local WebDAV server are running before you open it.`;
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
            <strong>Open harbor0 when you sign in to Windows</strong>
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
          <strong>
            {mac ? 'Open harbor0 when you log in' : 'Open harbor0 when you sign in to Windows'}
          </strong>
          <span className="muted">{description}</span>
        </span>
      </label>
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
