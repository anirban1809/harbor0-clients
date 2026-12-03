'use client';
import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Code, Copy, KeyRound, Loader2, Terminal } from 'lucide-react';
import type { ApiClient } from '@harbor/api-client';
import type { AccessToken, AccessTokenScope } from '@harbor/contracts';
import { useFeatureFlag } from '../lib/feature-flags';
import { apiDocsUrl, apiUrl } from '../lib/routes';
import { Alert } from './ui/alert';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Dialog, DialogActions } from './ui/dialog';
import { Field } from './ui/field';
import { Input } from './ui/input';
import { Segmented } from './ui/segmented';
import { Select } from './ui/select';

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const expiries = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
  { value: 'never', label: 'Never' },
];
const rcloneCommand = (token: string) => `rclone config create harbor0 harbor0 token=${token}`;
const curlCommand = (token: string) =>
  `curl ${apiUrl}/v1/users/me -H "Authorization: Bearer ${token}"`;

/**
 * The same personal access tokens, shown two ways: for rclone, and as API keys for people's
 * own scripts and apps on the harbor0 REST API.
 */
export type TokenUse = 'rclone' | 'api';
const words = {
  rclone: { thing: 'token' },
  api: { thing: 'API key' },
} as const;

/**
 * Settings card for personal access tokens, which let rclone, scripts and apps use My Drive
 * without signing in. Each token is also a device, so it can be revoked here or on Devices.
 * With the harbor0 API card showing too, the rclone card leaves the list to it.
 */
export function AccessTokenSettings({
  api,
  encrypted,
  use = 'rclone',
}: {
  api: ApiClient;
  encrypted: boolean;
  use?: TokenUse;
}) {
  const rcloneOn = useFeatureFlag('rclone');
  const apiOn = useFeatureFlag('rest-api');
  const enabled = use === 'api' ? apiOn : rcloneOn;
  const listed = use === 'api' || !apiOn;
  const { thing } = words[use];
  const queries = useQueryClient();
  const tokens = useQuery<AccessToken[]>({
    queryKey: ['access-tokens'],
    queryFn: async () => (await api.request('/v1/tokens')).items,
    enabled: enabled && listed,
  });
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<string>();
  const [revoking, setRevoking] = useState<AccessToken>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!enabled) return null;

  async function revoke(token: AccessToken) {
    setBusy(true);
    setError('');
    try {
      await api.request(`/v1/tokens/${token.id}`, { method: 'DELETE' });
      queries.setQueryData<AccessToken[]>(['access-tokens'], (items) =>
        items?.filter((item) => item.id !== token.id),
      );
      void queries.invalidateQueries({ queryKey: ['devices'] });
      setRevoking(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      className="panel"
      title={
        use === 'api' ? (
          <>
            harbor0 API <Badge>Beta</Badge>
          </>
        ) : (
          'Use with rclone'
        )
      }
      description={
        use === 'api'
          ? 'Your own scripts and apps can list, upload and download files in My Drive through the harbor0 REST API. Each one uses an API key instead of your password.'
          : 'rclone copies, syncs and mounts files from the command line, on Linux, NAS boxes and servers. Give it an access token so it can use My Drive without your password.'
      }
      action={
        <Button size="sm" onClick={() => setCreating(true)}>
          <KeyRound aria-hidden="true" />
          {use === 'api' ? 'Create API key' : 'Create token'}
        </Button>
      }
    >
      {error && <Alert tone="error">{error}</Alert>}
      {use === 'api' && <ApiAddress encrypted={encrypted} />}
      {!listed ? (
        <p className="muted">
          Tokens you create here are listed with your API keys in the harbor0 API card, where you
          can revoke them.
        </p>
      ) : tokens.isPending ? (
        <Loader2 className="spin" aria-label="Loading" />
      ) : tokens.isError ? (
        <Alert tone="error">{(tokens.error as Error).message}</Alert>
      ) : tokens.data.length ? (
        <ul className="two-factor-methods token-list">
          {tokens.data.map((token) => (
            <li key={token.id}>
              <span className="two-factor-icon">
                {use === 'api' ? <Code aria-hidden="true" /> : <Terminal aria-hidden="true" />}
              </span>
              <div>
                <strong>
                  {token.name}
                  {token.scope === 'READ' && <Badge>Read-only</Badge>}
                </strong>
                <p className="muted">
                  {token.lastUsedAt ? `Last used ${day(token.lastUsedAt)}` : 'Not used yet'} ·{' '}
                  {token.expiresAt ? `Expires ${day(token.expiresAt)}` : 'Never expires'}
                </p>
              </div>
              <Button variant="outline" size="sm" onClick={() => setRevoking(token)}>
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      ) : use === 'api' ? (
        <p className="muted">No API keys yet. Create one for each script or app you connect.</p>
      ) : (
        <p className="muted">
          No access tokens yet. Create one, then follow the{' '}
          <a href="https://rclone.org/install/" target="_blank" rel="noreferrer">
            rclone install guide
          </a>
          .
        </p>
      )}
      {creating && (
        <CreateTokenDialog
          api={api}
          use={use}
          onClose={() => setCreating(false)}
          onCreated={(token, item) => {
            queries.setQueryData<AccessToken[]>(['access-tokens'], (items) => [
              item,
              ...(items ?? []),
            ]);
            void queries.invalidateQueries({ queryKey: ['devices'] });
            setCreating(false);
            setCreated(token);
          }}
        />
      )}
      {created && (
        <TokenCreatedDialog
          token={created}
          use={use}
          encrypted={encrypted}
          onClose={() => setCreated(undefined)}
        />
      )}
      <Dialog
        open={!!revoking}
        onOpenChange={(open) => {
          if (!open && !busy) setRevoking(undefined);
        }}
        title={`Revoke “${revoking?.name}”?`}
        description={`Anything using this ${thing} stops working at once. This can’t be undone.`}
      >
        <DialogActions>
          <Button variant="outline" disabled={busy} onClick={() => setRevoking(undefined)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={busy}
            onClick={() => revoking && void revoke(revoking)}
          >
            {busy ? 'Revoking…' : 'Revoke'}
          </Button>
        </DialogActions>
      </Dialog>
    </Card>
  );
}

function CreateTokenDialog({
  api,
  use,
  onClose,
  onCreated,
}: {
  api: ApiClient;
  use: TokenUse;
  onClose: () => void;
  onCreated: (token: string, item: AccessToken) => void;
}) {
  const [name, setName] = useState('');
  const [scope, setScope] = useState<AccessTokenScope>('FULL');
  const [expiry, setExpiry] = useState('365');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await api.request('/v1/tokens', {
        method: 'POST',
        body: {
          name: name.trim(),
          scope,
          expiresInDays: expiry === 'never' ? null : Number(expiry),
        },
      });
      onCreated(result.token, result.item);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={use === 'api' ? 'Create an API key' : 'Create an access token'}
      description={`The ${words[use].thing} can use your files in My Drive, but not your account settings, sharing or devices.`}
    >
      <form className="form" onSubmit={submit}>
        {error && <Alert tone="error">{error}</Alert>}
        <Field label="Name">
          <Input
            required
            autoFocus
            maxLength={60}
            placeholder={use === 'api' ? 'e.g. Backup script' : 'e.g. Home NAS'}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="Access">
          <Segmented
            label="Access"
            value={scope}
            onValueChange={setScope}
            options={[
              { value: 'FULL', label: 'Read and write' },
              { value: 'READ', label: 'Read-only' },
            ]}
          />
        </Field>
        <Field label="Expires">
          <Select block value={expiry} onChange={(e) => setExpiry(e.target.value)}>
            {expiries.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </Field>
        <DialogActions>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !name.trim()}>
            {busy && <Loader2 className="spin" aria-hidden="true" />}
            {busy ? 'Creating…' : use === 'api' ? 'Create API key' : 'Create token'}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}

function TokenCreatedDialog({
  token,
  use,
  encrypted,
  onClose,
}: {
  token: string;
  use: TokenUse;
  encrypted: boolean;
  onClose: () => void;
}) {
  const command = use === 'api' ? curlCommand(token) : rcloneCommand(token);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={use === 'api' ? 'Copy your API key now' : 'Copy your token now'}
      description="This is the only time harbor0 shows it. If you lose it, revoke it and create another."
    >
      <div className="form">
        <Field label={use === 'api' ? 'API key' : 'Token'}>
          <CopyField value={token} />
        </Field>
        <Field label={use === 'api' ? 'Try it' : 'Set up rclone with it'}>
          <CopyField value={command} />
        </Field>
        {encrypted && (
          <p className="muted token-help">
            Your files are end-to-end encrypted, so{' '}
            {use === 'api' ? 'your code' : 'the tool using this token'} encrypts and decrypts names
            and files with your passphrase, and sends <code>X-Harbor-E2EE: h0e1</code> with file
            requests. harbor0 refuses file requests without it.{' '}
            <a href={`${apiDocsUrl}/e2ee`} target="_blank" rel="noreferrer">
              How encryption works in the API
            </a>
            .
          </p>
        )}
        {use === 'api' ? (
          <p className="muted token-help">
            The command shows your account. Keep the key in an environment variable or a secrets
            manager, and send it only in the <code>Authorization</code> header.{' '}
            <a href={`${apiDocsUrl}/quickstart`} target="_blank" rel="noreferrer">
              Read the quickstart
            </a>
            .
          </p>
        ) : (
          <p className="muted">
            Then try <code>rclone lsd harbor0:</code> to list the folders in My Drive.
          </p>
        )}
        <DialogActions>
          <Button onClick={onClose}>Done</Button>
        </DialogActions>
      </div>
    </Dialog>
  );
}

/** The API's address and where its documentation is, above the API keys. */
function ApiAddress({ encrypted }: { encrypted: boolean }) {
  return (
    <div className="form api-address">
      <Field label="API address">
        <CopyField value={apiUrl} />
      </Field>
      <p className="muted">
        Send each request with <code>Authorization: Bearer</code> and an API key.
        {encrypted &&
          ' Your files are end-to-end encrypted, so your code encrypts and decrypts them with your passphrase.'}{' '}
        <a href={apiDocsUrl} target="_blank" rel="noreferrer">
          Read the API documentation
        </a>
        .
      </p>
    </div>
  );
}

function CopyField({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="token-secret">
      <code>{value}</code>
      <Button
        variant="outline"
        size="sm"
        onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}
