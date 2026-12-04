import { useEffect, useState } from 'react';
import { Check, Eye, EyeOff, KeyRound, Plus, Power } from 'lucide-react';
import { Alert } from '../../web/components/ui/alert';
import { Badge } from '../../web/components/ui/badge';
import { Button } from '../../web/components/ui/button';
import { Card } from '../../web/components/ui/card';
import { Checkbox } from '../../web/components/ui/checkbox';
import { CopyValue } from './webdav-panel';

type McpState = Awaited<ReturnType<Window['harbor']['mcp']>>;
const ACTIVITY_SHOWN = 8;

/** Settings → AI apps: the MCP server that lets Claude, Cursor and others use My Drive. */
export function McpPanel() {
  const bridge = window.harbor;
  const [state, setState] = useState<McpState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [shown, setShown] = useState(false);
  const [allActivity, setAllActivity] = useState(false);
  useEffect(() => {
    void bridge.mcp().then(setState, () => {});
    return bridge.onMcp(setState);
  }, [bridge]);
  if (!state) return null;

  async function run(task: () => Promise<McpState>) {
    setBusy(true);
    setError('');
    try {
      setState(await task());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const starting = state.enabled && !state.running && !state.error;
  const activity = allActivity ? state.activity : state.activity.slice(0, ACTIVITY_SHOWN);
  return (
    <Card
      className="panel webdav-panel mcp-panel"
      title="AI apps"
      description={
        'Let AI apps such as Claude and Cursor find, read and save files in My Drive through MCP. The server runs in this app and only accepts connections from this computer.' +
        (state.encrypted
          ? ' Your files are decrypted here, on this computer, and the AI apps you connect see them unencrypted.'
          : '')
      }
      action={
        state.running ? (
          <Badge tone="success">Running</Badge>
        ) : state.enabled && state.error ? (
          <Badge tone="danger">Stopped</Badge>
        ) : undefined
      }
    >
      {(error || state.error) && <Alert tone="error">{error || state.error}</Alert>}
      <label className="choice">
        <Checkbox
          checked={state.allowChanges}
          disabled={busy}
          onChange={(event) =>
            void run(() => bridge.setMcp({ allowChanges: event.target.checked }))
          }
        />
        <span>
          <strong>Allow changes</strong>
          <span className="muted">
            AI apps can create folders, save files, move and rename items, and move items to the
            Trash. Files they replace keep their earlier versions.
          </span>
        </span>
      </label>
      {state.running && (
        <>
          <div className="settings-actions mcp-clients">
            {state.clients
              .filter((client) => client.installed)
              .map((client) => (
                <Button
                  key={client.client}
                  variant="outline"
                  disabled={busy || client.added}
                  onClick={() => void run(() => bridge.addMcpClient({ client: client.client }))}
                >
                  {client.added ? <Check /> : <Plus />}
                  {client.added ? `Added to ${client.name}` : `Add to ${client.name}`}
                </Button>
              ))}
          </div>
          {state.clients.some((client) => client.added) && (
            <p className="card-description">
              Restart the AI app to connect it. harbor0 opens in the tray when an AI app needs it.
            </p>
          )}
          <dl className="details">
            <dt>Claude Code</dt>
            <dd>
              <CopyValue value={state.claudeCode} />
            </dd>
            <dt>Command</dt>
            <dd>
              <CopyValue value={state.command} />
            </dd>
            <dt>Address</dt>
            <dd>
              <CopyValue value={state.url} />
            </dd>
            <dt>Secret</dt>
            <dd>
              <CopyValue value={state.secret ?? ''} hidden={!shown} />
              <Button
                variant="ghost"
                size="sm"
                aria-label={shown ? 'Hide secret' : 'Show secret'}
                onClick={() => setShown(!shown)}
              >
                {shown ? <EyeOff /> : <Eye />}
              </Button>
            </dd>
          </dl>
          <p className="card-description">
            Other AI apps run the command, or connect to the address and send the secret as{' '}
            <code>Authorization: Bearer</code>.
          </p>
          {state.activity.length > 0 && (
            <div className="mcp-activity">
              <strong>Recent activity</strong>
              <ul>
                {activity.map((entry, index) => (
                  <li key={`${entry.at}-${index}`} className={entry.ok ? undefined : 'failed'}>
                    <time>{new Date(entry.at).toLocaleTimeString()}</time>
                    <code>{entry.tool}</code>
                    <span>{entry.path ?? ''}</span>
                    {!entry.ok && <span className="muted">{entry.message}</span>}
                  </li>
                ))}
              </ul>
              {state.activity.length > ACTIVITY_SHOWN && (
                <Button variant="link" size="sm" onClick={() => setAllActivity(!allActivity)}>
                  {allActivity ? 'Show less' : `Show all ${state.activity.length}`}
                </Button>
              )}
            </div>
          )}
        </>
      )}
      <div className="settings-actions">
        {state.running && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void run(() => bridge.resetMcpSecret())}
          >
            <KeyRound />
            New secret
          </Button>
        )}
        <Button
          variant={state.enabled ? 'outline' : 'primary'}
          disabled={busy || starting}
          onClick={() => void run(() => bridge.setMcp({ enabled: !state.enabled }))}
        >
          <Power />
          {busy || starting
            ? state.enabled
              ? 'Starting…'
              : 'Stopping…'
            : state.enabled
              ? 'Turn off'
              : 'Turn on'}
        </Button>
      </div>
    </Card>
  );
}
