'use client';
import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeftRight,
  HandCoins,
  Info,
  LogOut,
  Mail,
  MoreHorizontal,
  Pencil,
  ShieldCheck,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type { ApiClient } from '@harbor/api-client';
import {
  SHARED_STORAGE_MAX_PEOPLE,
  type ShareInvite,
  type ShareMember,
  type ShareMode,
  type SharedIn,
  type SharedStorage,
  type StorageUsage,
} from '@harbor/contracts';
import { useFeatureFlag } from '../lib/feature-flags';
import { Alert } from './ui/alert';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Radio } from './ui/checkbox';
import { Dialog, DialogActions } from './ui/dialog';
import { Field } from './ui/field';
import { Input } from './ui/input';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from './ui/menu';

/*
 * Shared storage on the Storage page (behind `shared-storage`): invitations waiting for the
 * account, a meter split by person, the people the account shares with, and the storage others
 * share with it. Spec and mockups: docs/specs/shared-storage.md in harbor0-src.
 */

const GB = 1_000_000_000;
const KEY = ['shared-storage'];

/** "860 GB", "1.79 TB", "250 MB". */
export function shareSize(bytes: number) {
  if (bytes >= 1e12) return `${+(bytes / 1e12).toFixed(2)} TB`;
  if (bytes >= 1e10) return `${Math.round(bytes / GB)} GB`;
  if (bytes >= GB) return `${+(bytes / GB).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return bytes > 0 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : '0 GB';
}
const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
const initials = (name: string) =>
  name
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join('') || '?';
const first = (name: string) => name.split(' ')[0] || name;
const percent = (part: number, whole: number) =>
  whole > 0 ? Math.min(100, Math.round((part / whole) * 100)) : 0;
/** GB typed in a field, as bytes; NaN when it isn't a positive number. */
const typedBytes = (value: string) => {
  const n = Number(value.replace(',', '.'));
  return value.trim() && n > 0 ? Math.round(n * GB) : NaN;
};
const asGB = (bytes: number) => String(+(bytes / GB).toFixed(1));
const ownColor = 'share-p1';
const colorOf = (index: number) => `share-p${(index % 5) + 2}`;

type Run = (action: () => Promise<SharedStorage>) => Promise<boolean>;
/** Runs a change and shows its result; `error` holds why the last one failed. */
function useChange() {
  const cache = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run: Run = async (action) => {
    setBusy(true);
    setError('');
    try {
      cache.setQueryData(KEY, await action());
      void cache.invalidateQueries({ queryKey: ['me'] });
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong. Try again.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

/**
 * The Storage page: invitations, the meter, the sharing cards and `billing` in between. Without
 * the flag, or before anything loads, it shows `capacity` (the plain meter) and `billing`.
 * People who share see their group above the plan; others see the plan first, then an invite
 * row once the plan can share.
 */
export function SharedStorageSection({
  api,
  usage,
  plan,
  you,
  capacity,
  foot,
  billing,
}: {
  api: ApiClient;
  usage: StorageUsage;
  plan: string;
  /** The signed-in account, for its own row. */
  you: { name: string; email: string };
  capacity: ReactNode;
  /** The meter's foot: what counts toward storage, and the audit. */
  foot: ReactNode;
  /** Plans, or the account's plan and pay-once storage. */
  billing: ReactNode;
}) {
  const on = useFeatureFlag('shared-storage');
  const view = useQuery<SharedStorage>({
    queryKey: KEY,
    queryFn: () => api.request('/v1/storage/sharing'),
    enabled: on,
  });
  if (!on || !view.data)
    return (
      <>
        {capacity}
        {billing}
      </>
    );
  const data = view.data;
  const owning = data.members.length > 0;
  const receiving = data.received.length > 0;
  const group = owning || data.invites.length > 0;
  return (
    <>
      {data.invitations.map((invite) => (
        <InvitationCard key={invite.id} api={api} invite={invite} usage={usage} data={data} />
      ))}
      <SharingAlerts data={data} />
      {owning ? (
        <OwnerMeter data={data} usage={usage} plan={plan} foot={foot} />
      ) : receiving ? (
        <MemberMeter data={data} usage={usage} plan={plan} foot={foot} />
      ) : (
        capacity
      )}
      {receiving && <ReceivedCard api={api} data={data} />}
      {group && <OwnerCard api={api} data={data} usage={usage} you={you} />}
      {billing}
      {/* Free accounts read about sharing in the plan list. */}
      {!group && data.shareableBytes > 0 && (
        <OwnerCard api={api} data={data} usage={usage} you={you} />
      )}
    </>
  );
}

function InvitationCard({
  api,
  invite,
  usage,
  data,
}: {
  api: ApiClient;
  invite: SharedStorage['invitations'][number];
  usage: StorageUsage;
  data: SharedStorage;
}) {
  const change = useChange();
  const owner = first(invite.ownerName);
  const own = ownStorage(usage, data.received);
  const others = data.received.filter((r) => r.mode === 'AMOUNT' && !r.graceEndsAt);
  const onTop = [
    `your own ${shareSize(own)}`,
    ...others.map((r) => `${first(r.ownerName)}’s ${shareSize(r.amountBytes ?? 0)}`),
  ];
  const list = onTop.length > 1 ? `${onTop.slice(0, -1).join(', ')} and ${onTop.at(-1)}` : onTop[0];
  const inPool = data.received.some((r) => r.mode === 'POOL' && !r.graceEndsAt);
  return (
    <section className="card panel share-invite">
      <span className="avatar">{initials(invite.ownerName)}</span>
      <div>
        <h2>
          {invite.mode === 'AMOUNT'
            ? `${invite.ownerName} wants to give you ${shareSize(invite.amountBytes ?? 0)}`
            : `${invite.ownerName} is sharing storage with you`}
        </h2>
        <p>
          {invite.mode === 'POOL'
            ? `Free space from ${owner}’s plan${invite.limitBytes ? `, up to ${shareSize(invite.limitBytes)},` : ''} on top of ${list}.`
            : `On top of ${list}.`}{' '}
          {owner} sees how much you use, never your files.
        </p>
        {invite.mode === 'POOL' && inPool && (
          <p>You already use another shared pool. Ask {owner} for a set amount instead.</p>
        )}
        {change.error && <Alert tone="error">{change.error}</Alert>}
      </div>
      <div className="share-invite-actions">
        <Button
          variant="outline"
          disabled={change.busy}
          onClick={() =>
            void change.run(() =>
              api.request(`/v1/storage/sharing/invitations/${invite.id}/decline`, {
                method: 'POST',
              }),
            )
          }
        >
          Decline
        </Button>
        <Button
          disabled={change.busy || (invite.mode === 'POOL' && inPool)}
          onClick={() =>
            void change.run(() =>
              api.request(`/v1/storage/sharing/invitations/${invite.id}/accept`, {
                method: 'POST',
              }),
            )
          }
        >
          Accept
        </Button>
      </div>
    </section>
  );
}

function SharingAlerts({ data }: { data: SharedStorage }) {
  const ending = data.received.filter((r) => r.graceEndsAt);
  const pool = data.pool;
  return (
    <>
      {data.graceEndsAt && (
        <Alert tone="error">
          <b>Your plan no longer covers what you share.</b> Sharing ends on {day(data.graceEndsAt)}{' '}
          unless you renew, choose a larger plan, or give people less.
        </Alert>
      )}
      {ending.map((r) => (
        <Alert tone="warning" key={r.ownerId}>
          <b>
            Shared storage from {first(r.ownerName)} ends on {day(r.graceEndsAt!)}.
          </b>{' '}
          After that, files beyond your own storage are read-only until you make room. Nothing is
          deleted.
        </Alert>
      ))}
      {pool && !data.graceEndsAt && pool.poolBytes > 0 && pool.freeBytes < pool.poolBytes * 0.1 && (
        <Alert tone="warning">
          <b>Shared storage almost full.</b> {shareSize(pool.freeBytes)} left.
        </Alert>
      )}
    </>
  );
}

type Segment = {
  key: string;
  color: string;
  bytes: number;
  /** set-aside: kept for someone; room: space in a part not used yet; free: the owner's free space. */
  kind?: 'set-aside' | 'own' | 'own-room' | 'room' | 'free';
};
type LegendItem = {
  key: string;
  color: string;
  label: string;
  value: string;
  kind?: 'own' | 'free';
  /** Puts the amount first, for entries that read as a phrase: "10 GB to Dev". */
  lead?: boolean;
};
function Meter({
  segments,
  legend,
  total,
}: {
  segments: Segment[];
  legend: LegendItem[];
  total: string;
}) {
  return (
    <>
      <div
        className="share-meter"
        role="img"
        aria-label={legend
          .map((l) => (l.lead ? `${l.value} ${l.label}` : `${l.label} ${l.value}`))
          .join(', ')}
      >
        {segments
          .filter((s) => s.bytes > 0)
          .map((s) => (
            <span key={s.key} className={s.color} data-kind={s.kind} style={{ flex: s.bytes }} />
          ))}
      </div>
      <div className="share-legend">
        {legend.map((l) => (
          <span key={l.key} className={l.color}>
            <i data-kind={l.kind} />
            {l.lead ? (
              <>
                <b>{l.value}</b> {l.label}
              </>
            ) : (
              <>
                {l.label} <b>{l.value}</b>
              </>
            )}
          </span>
        ))}
        <span className="share-legend-total">{total}</span>
      </div>
    </>
  );
}

/** The owner's meter: their own use, each person's, set amounts kept aside, and what's free. */
function OwnerMeter({
  data,
  usage,
  plan,
  foot,
}: {
  data: SharedStorage;
  usage: StorageUsage;
  plan: string;
  foot: ReactNode;
}) {
  const segments: Segment[] = [{ key: 'you', color: ownColor, bytes: usage.usedBytes }];
  const legend: LegendItem[] = [
    { key: 'you', color: ownColor, label: 'You', value: shareSize(usage.usedBytes) },
  ];
  data.members.forEach((m, i) => {
    const color = colorOf(i);
    const kept = m.mode === 'AMOUNT' ? Math.max(0, (m.amountBytes ?? 0) - m.usedBytes) : 0;
    segments.push({ key: m.userId, color, bytes: m.usedBytes });
    if (kept) segments.push({ key: `${m.userId}-kept`, color, bytes: kept, kind: 'set-aside' });
    // A set amount is what was given; someone in the pool has what they've used of it.
    legend.push({
      key: m.userId,
      color,
      label: `to ${first(m.name)}`,
      value: shareSize(m.mode === 'AMOUNT' ? (m.amountBytes ?? 0) : m.usedBytes),
      lead: true,
    });
  });
  const free = data.pool ? data.pool.freeBytes : usage.availableBytes;
  segments.push({ key: 'free', color: '', bytes: free, kind: 'free' });
  legend.push({ key: 'free', color: '', label: 'Free', value: shareSize(free), kind: 'free' });
  const used = segments.filter((s) => !s.kind).reduce((n, s) => n + s.bytes, 0);
  const total = segments.reduce((n, s) => n + s.bytes, 0);
  return (
    <Card className="panel capacity">
      <Badge tone={data.graceEndsAt ? 'danger' : 'accent'}>{plan}</Badge>
      <p className="storage-amount">
        <strong>{shareSize(used)}</strong>
        <span>
          of {shareSize(total)} used · {shareSize(free)} free
        </span>
      </p>
      <Meter segments={segments} legend={legend} total={`${shareSize(total)} in all`} />
      {foot}
    </Card>
  );
}

/** What the account has of its own, without what others share with it. */
function ownStorage(usage: StorageUsage, received: SharedIn[]) {
  const shared = received.reduce(
    (n, r) =>
      n + (r.mode === 'AMOUNT' ? (r.amountBytes ?? 0) : r.usedBytes + (r.poolFreeBytes ?? 0)),
    0,
  );
  return Math.max(0, usage.quotaBytes - shared);
}

/** A member's meter: their own storage, then what each owner shares with them. */
function MemberMeter({
  data,
  usage,
  plan,
  foot,
}: {
  data: SharedStorage;
  usage: StorageUsage;
  plan: string;
  foot: ReactNode;
}) {
  // One part of the bar for each place the account's space comes from, its own first, each
  // as wide as the space it gives, filled as far as it is used. The legend gives the account's
  // own use, then how much each owner shares: "10 GB from Dev".
  const own = ownStorage(usage, data.received);
  const ownUsed = Math.max(0, usage.usedBytes - data.received.reduce((n, r) => n + r.usedBytes, 0));
  const segments: Segment[] = [
    { key: 'own', color: '', bytes: ownUsed, kind: 'own' },
    { key: 'own-room', color: '', bytes: Math.max(0, own - ownUsed), kind: 'own-room' },
  ];
  const legend: LegendItem[] = [
    {
      key: 'own',
      color: '',
      label: 'Yours',
      value: `${shareSize(ownUsed)} of ${shareSize(own)}`,
      kind: 'own',
    },
  ];
  data.received.forEach((r, i) => {
    const color = colorOf(i);
    const size =
      r.mode === 'AMOUNT' || r.poolFreeBytes === null
        ? Math.max(r.amountBytes ?? 0, r.usedBytes)
        : r.usedBytes + r.poolFreeBytes;
    segments.push({ key: r.ownerId, color, bytes: r.usedBytes });
    segments.push({
      key: `${r.ownerId}-room`,
      color,
      bytes: Math.max(0, size - r.usedBytes),
      kind: 'room',
    });
    legend.push({
      key: r.ownerId,
      color,
      label: `${r.mode === 'POOL' && !r.graceEndsAt ? 'pool from' : 'from'} ${first(r.ownerName)}`,
      value: shareSize(size),
      lead: true,
    });
  });
  const total = segments.reduce((n, s) => n + s.bytes, 0);
  const free = segments.filter((s) => s.kind?.endsWith('room')).reduce((n, s) => n + s.bytes, 0);
  return (
    <Card className="panel capacity">
      <Badge tone={data.received.some((r) => r.graceEndsAt) ? 'warning' : 'accent'}>{plan}</Badge>
      <p className="storage-amount">
        <strong>{shareSize(usage.usedBytes)}</strong>
        <span>
          of {shareSize(total)} used · {shareSize(free)} free
        </span>
      </p>
      <Meter segments={segments} legend={legend} total={`${shareSize(total)} in all`} />
      <p className="share-order">Your own storage fills first, then what’s shared with you.</p>
      {foot}
    </Card>
  );
}

function Person({
  color,
  avatar,
  name,
  sub,
  mode,
  modeSub,
  use,
  actions,
  pending,
}: {
  color?: string;
  avatar: ReactNode;
  name: string;
  sub: string;
  mode: string;
  modeSub: string;
  use: ReactNode;
  actions?: ReactNode;
  pending?: boolean;
}) {
  return (
    <div className={`share-person ${color ?? ''}`} data-pending={pending || undefined}>
      <span className="avatar" aria-hidden="true">
        {avatar}
      </span>
      <div>
        <strong>{name}</strong>
        <small>{sub}</small>
      </div>
      <div className="share-mode">
        <b>{mode}</b>
        {modeSub}
      </div>
      <div className="share-use">{use}</div>
      <div className="share-actions">{actions}</div>
    </div>
  );
}
function Usage({ used, of }: { used: number; of?: number | null }) {
  return (
    <>
      <b>{shareSize(used)}</b>
      {of ? ` · of ${shareSize(of)}` : ''}
      {of ? (
        <div className="share-mini">
          <span style={{ width: `${percent(used, of)}%` }} />
        </div>
      ) : null}
    </>
  );
}
const modeName = (mode: ShareMode) => (mode === 'POOL' ? 'Shared pool' : 'Set amount');

type Dialogs =
  | { kind: 'invite' }
  | { kind: 'edit'; member: ShareMember }
  | { kind: 'remove'; member: ShareMember }
  | null;

/** The account's own group: invite people, see their use, change or end how they share. */
function OwnerCard({
  api,
  data,
  usage,
  you,
}: {
  api: ApiClient;
  data: SharedStorage;
  usage: StorageUsage;
  you: { name: string; email: string };
}) {
  const [dialog, setDialog] = useState<Dialogs>(null);
  const change = useChange();
  const places = SHARED_STORAGE_MAX_PEOPLE - data.placesLeft;
  const canInvite = data.shareableBytes > 0 && data.placesLeft > 0 && !data.graceEndsAt;
  const invite = (
    <Button
      variant={data.members.length || data.invites.length ? 'primary' : 'outline'}
      disabled={!canInvite}
      onClick={() => setDialog({ kind: 'invite' })}
    >
      <UserPlus aria-hidden="true" />
      Invite someone
    </Button>
  );
  const dialogs = (
    <>
      {dialog?.kind === 'invite' && (
        <InviteDialog api={api} data={data} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'edit' && (
        <EditDialog api={api} data={data} member={dialog.member} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'remove' && (
        <RemoveDialog api={api} member={dialog.member} onClose={() => setDialog(null)} />
      )}
    </>
  );
  if (!data.members.length && !data.invites.length)
    return (
      <section className="card panel share-card">
        <div className="share-empty">
          <span className="share-empty-tile">
            <Users aria-hidden="true" />
          </span>
          <div>
            <strong>Share your storage</strong>
            <p>
              Give up to {SHARED_STORAGE_MAX_PEOPLE} people room from your plan. Nobody sees anyone
              else’s files.
            </p>
          </div>
          {invite}
        </div>
        {dialogs}
      </section>
    );
  const requests = data.members.filter((m) => m.request && !m.graceEndsAt);
  const pool = data.pool;
  return (
    <Card
      className="panel share-card"
      title="Shared storage"
      description="Nobody can see anyone else’s files."
      action={invite}
    >
      {requests.map((m) => (
        <div className="share-request" key={m.userId}>
          <HandCoins aria-hidden="true" />
          <p>
            {first(m.name)} asked for {shareSize(m.request!.bytes)} more
          </p>
          <Button
            size="sm"
            variant="ghost"
            disabled={change.busy}
            onClick={() =>
              void change.run(() =>
                api.request(`/v1/storage/sharing/members/${m.userId}/request`, {
                  method: 'POST',
                  body: { give: false },
                }),
              )
            }
          >
            Decline
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={change.busy}
            onClick={() =>
              void change.run(() =>
                api.request(`/v1/storage/sharing/members/${m.userId}/request`, {
                  method: 'POST',
                  body: { give: true },
                }),
              )
            }
          >
            Give {shareSize(m.request!.bytes)}
          </Button>
        </div>
      ))}
      {change.error && <Alert tone="error">{change.error}</Alert>}
      <div className="share-people">
        <Person
          color={ownColor}
          avatar={initials(you.name)}
          name="You"
          sub={you.email}
          mode={pool ? 'Shared pool' : 'Your storage'}
          modeSub={pool ? 'Owner' : shareSize(usage.quotaBytes)}
          use={<Usage used={usage.usedBytes} of={pool ? null : usage.quotaBytes} />}
        />
        {data.members.map((m, i) => (
          <Person
            key={m.userId}
            color={colorOf(i)}
            avatar={initials(m.name)}
            name={m.name}
            sub={m.email || `@${m.username}`}
            mode={m.graceEndsAt ? 'Leaving' : modeName(m.mode)}
            modeSub={
              m.graceEndsAt
                ? `Until ${day(m.graceEndsAt)}`
                : m.mode === 'AMOUNT'
                  ? shareSize(m.amountBytes ?? 0)
                  : m.limitBytes
                    ? `Limit ${shareSize(m.limitBytes)}`
                    : 'No limit'
            }
            use={
              <Usage used={m.usedBytes} of={m.mode === 'AMOUNT' ? m.amountBytes : m.limitBytes} />
            }
            actions={
              !m.graceEndsAt && (
                <Menu>
                  <MenuTrigger
                    render={<Button variant="ghost" size="icon-sm" />}
                    aria-label={`Options for ${m.name}`}
                  >
                    <MoreHorizontal />
                  </MenuTrigger>
                  <MenuContent>
                    <MenuItem onClick={() => setDialog({ kind: 'edit', member: m })}>
                      <Pencil />
                      {m.mode === 'POOL' ? 'Change limit' : 'Change amount'}
                    </MenuItem>
                    <MenuItem
                      onClick={() =>
                        setDialog({
                          kind: 'edit',
                          member: { ...m, mode: m.mode === 'POOL' ? 'AMOUNT' : 'POOL' },
                        })
                      }
                    >
                      <ArrowLeftRight />
                      {m.mode === 'POOL' ? 'Switch to set amount' : 'Switch to shared pool'}
                    </MenuItem>
                    <MenuSeparator />
                    <MenuItem
                      tone="danger"
                      onClick={() => setDialog({ kind: 'remove', member: m })}
                    >
                      <UserMinus />
                      Remove
                    </MenuItem>
                  </MenuContent>
                </Menu>
              )
            }
          />
        ))}
        {data.invites.map((invite) => (
          <PendingInvite key={invite.id} api={api} invite={invite} run={change.run} />
        ))}
      </div>
      <div className="share-foot">
        <Users aria-hidden="true" />
        <span>
          {places} of {SHARED_STORAGE_MAX_PEOPLE} places used
          {data.changesLeft === 0 &&
            ' · You’ve added or removed 5 people in the last 90 days, so changes wait until a place frees up.'}
        </span>
      </div>
      {dialogs}
    </Card>
  );
}

function PendingInvite({ api, invite, run }: { api: ApiClient; invite: ShareInvite; run: Run }) {
  return (
    <Person
      pending
      avatar={<Mail />}
      name={invite.to}
      sub={`Invite sent · expires ${day(invite.expiresAt)}`}
      mode={modeName(invite.mode)}
      modeSub={
        invite.mode === 'AMOUNT'
          ? shareSize(invite.amountBytes ?? 0)
          : invite.limitBytes
            ? `Limit ${shareSize(invite.limitBytes)}`
            : 'No limit'
      }
      use={<Badge tone="warning">Waiting to accept</Badge>}
      actions={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Cancel the invitation to ${invite.to}`}
          onClick={() =>
            void run(() =>
              api.request(`/v1/storage/sharing/invites/${invite.id}`, { method: 'DELETE' }),
            )
          }
        >
          <X />
        </Button>
      }
    />
  );
}

/** Pool or set amount, with the field that goes with it. */
function ModeFields({
  who,
  mode,
  setMode,
  value,
  setValue,
  hint,
  poolUnavailable,
}: {
  who: string;
  mode: ShareMode;
  setMode: (mode: ShareMode) => void;
  value: string;
  setValue: (value: string) => void;
  hint?: string;
  poolUnavailable?: boolean;
}) {
  return (
    <>
      <fieldset className="choice-list share-choices">
        <legend>
          How {who} share{who === 'they' ? '' : 's'}
        </legend>
        <label className="choice" data-disabled={poolUnavailable || undefined}>
          <Radio
            name="share-mode"
            checked={mode === 'POOL'}
            disabled={poolUnavailable}
            onChange={() => setMode('POOL')}
          />
          <span>
            <strong>Shared pool</strong>
            {poolUnavailable ? 'Not available' : 'Uses any free space'}
          </span>
        </label>
        <label className="choice">
          <Radio name="share-mode" checked={mode === 'AMOUNT'} onChange={() => setMode('AMOUNT')} />
          <span>
            <strong>Set amount</strong>
            Only for {who === 'they' ? 'them' : who}
          </span>
        </label>
      </fieldset>
      <Field label={mode === 'POOL' ? 'Limit' : 'Amount'} hint={hint}>
        <div className="share-amount">
          <Input
            inputMode="decimal"
            value={value}
            placeholder={mode === 'POOL' ? 'No limit' : ''}
            onChange={(e) => setValue(e.target.value)}
          />
          <span>GB</span>
        </div>
      </Field>
    </>
  );
}

function InviteDialog({
  api,
  data,
  onClose,
}: {
  api: ApiClient;
  data: SharedStorage;
  onClose: () => void;
}) {
  const change = useChange();
  const [to, setTo] = useState('');
  const [mode, setMode] = useState<ShareMode>('POOL');
  const [value, setValue] = useState('');
  const amount = typedBytes(value);
  const valid =
    to.trim().length > 0 && (mode === 'POOL' ? !value.trim() || amount > 0 : amount > 0);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title="Share your storage">
      <form
        className="share-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid || change.busy) return;
          void change
            .run(() =>
              api.request('/v1/storage/sharing/invites', {
                method: 'POST',
                body: {
                  to: to.trim(),
                  mode,
                  ...(mode === 'AMOUNT' ? { amountBytes: amount } : {}),
                  ...(mode === 'POOL' && amount > 0 ? { limitBytes: amount } : {}),
                },
              }),
            )
            .then((done) => done && onClose());
        }}
      >
        <Field label="Email or username">
          <Input autoFocus value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <ModeFields
          who="they"
          mode={mode}
          setMode={(next) => {
            setMode(next);
            setValue('');
          }}
          value={value}
          setValue={setValue}
          hint={mode === 'AMOUNT' ? `Up to ${shareSize(data.spareBytes)}` : undefined}
        />
        <div className="share-privacy">
          <ShieldCheck aria-hidden="true" />
          <div>You see how much they use, never their files.</div>
        </div>
        {change.error && <Alert tone="error">{change.error}</Alert>}
        <DialogActions>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={!valid || change.busy}>
            Send invite
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}

/** Changes a person's limit or amount, or switches how they share (`member.mode` is the choice). */
function EditDialog({
  api,
  data,
  member,
  onClose,
}: {
  api: ApiClient;
  data: SharedStorage;
  member: ShareMember;
  onClose: () => void;
}) {
  const current = data.members.find((m) => m.userId === member.userId) ?? member;
  const change = useChange();
  const [mode, setMode] = useState<ShareMode>(member.mode);
  const start = (m: ShareMode) =>
    m === current.mode
      ? m === 'AMOUNT'
        ? asGB(current.amountBytes ?? 0)
        : current.limitBytes
          ? asGB(current.limitBytes)
          : ''
      : m === 'AMOUNT'
        ? asGB(Math.max(current.usedBytes, 10 * GB))
        : '';
  const [value, setValue] = useState(start(member.mode));
  const amount = typedBytes(value);
  const valid = mode === 'POOL' ? !value.trim() || amount > 0 : amount > 0;
  const who = first(member.name);
  const max =
    mode === 'AMOUNT'
      ? current.mode === 'AMOUNT'
        ? (current.amountBytes ?? 0) + data.spareBytes
        : current.usedBytes + (data.pool?.freeBytes ?? 0)
      : null;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title={`Edit ${who}`}>
      <form
        className="share-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid || change.busy) return;
          void change
            .run(() =>
              api.request(`/v1/storage/sharing/members/${member.userId}`, {
                method: 'PATCH',
                body:
                  mode === 'AMOUNT'
                    ? { mode, amountBytes: amount }
                    : { mode, limitBytes: amount > 0 ? amount : null },
              }),
            )
            .then((done) => done && onClose());
        }}
      >
        <ModeFields
          who={who}
          mode={mode}
          setMode={(next) => {
            setMode(next);
            setValue(start(next));
          }}
          value={value}
          setValue={setValue}
          hint={
            max !== null
              ? `${shareSize(current.usedBytes)} to ${shareSize(max)}`
              : `${who} uses ${shareSize(current.usedBytes)}`
          }
        />
        {change.error && <Alert tone="error">{change.error}</Alert>}
        <DialogActions>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={!valid || change.busy}>
            Save
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}

const graceEnd = () => day(new Date(Date.now() + 30 * 86_400_000).toISOString());

function RemoveDialog({
  api,
  member,
  onClose,
}: {
  api: ApiClient;
  member: ShareMember;
  onClose: () => void;
}) {
  const change = useChange();
  const who = first(member.name);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title={`Remove ${who}?`}>
      <p>
        {member.usedBytes
          ? `${who} keeps ${shareSize(member.usedBytes)} until ${graceEnd()}, then goes read-only if still over. Nothing is deleted.`
          : `${who} goes back to their own storage.`}
      </p>
      {change.error && <Alert tone="error">{change.error}</Alert>}
      <DialogActions>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="danger"
          disabled={change.busy}
          onClick={() =>
            void change
              .run(() =>
                api.request(`/v1/storage/sharing/members/${member.userId}`, { method: 'DELETE' }),
              )
              .then((done) => done && onClose())
          }
        >
          Remove
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** The groups the account is in: what each owner gives, and asking for more or leaving. */
function ReceivedCard({ api, data }: { api: ApiClient; data: SharedStorage }) {
  const [asking, setAsking] = useState<SharedIn | null>(null);
  const [leaving, setLeaving] = useState<SharedIn | null>(null);
  return (
    <Card className="panel share-card" title="Shared with you">
      <div className="share-people">
        {data.received.map((r, i) => {
          const canAsk = !r.graceEndsAt && (r.mode === 'AMOUNT' || !!r.limitBytes);
          return (
            <Person
              key={r.ownerId}
              color={colorOf(i)}
              avatar={initials(r.ownerName)}
              name={r.ownerName}
              sub={r.graceEndsAt ? `Ends ${day(r.graceEndsAt)}` : 'Owner'}
              mode={r.graceEndsAt ? 'Ending' : modeName(r.mode)}
              modeSub={
                r.graceEndsAt
                  ? `Keeps ${shareSize(r.amountBytes ?? r.usedBytes)}`
                  : r.mode === 'AMOUNT'
                    ? shareSize(r.amountBytes ?? 0)
                    : r.limitBytes
                      ? `Limit ${shareSize(r.limitBytes)}`
                      : `${shareSize(r.poolFreeBytes ?? 0)} free`
              }
              use={
                <Usage used={r.usedBytes} of={r.mode === 'AMOUNT' ? r.amountBytes : r.limitBytes} />
              }
              actions={
                !r.graceEndsAt && (
                  <>
                    {r.request ? (
                      <Badge tone="neutral">Asked for {shareSize(r.request.bytes)}</Badge>
                    ) : (
                      canAsk && (
                        <Button size="sm" variant="outline" onClick={() => setAsking(r)}>
                          Ask for more
                        </Button>
                      )
                    )}
                    <Menu>
                      <MenuTrigger
                        render={<Button variant="ghost" size="icon-sm" />}
                        aria-label={`Options for ${r.ownerName}’s storage`}
                      >
                        <MoreHorizontal />
                      </MenuTrigger>
                      <MenuContent>
                        <MenuItem tone="danger" onClick={() => setLeaving(r)}>
                          <LogOut />
                          Leave
                        </MenuItem>
                      </MenuContent>
                    </Menu>
                  </>
                )
              }
            />
          );
        })}
      </div>
      {data.received.some((r) => r.mode === 'POOL') && (
        <div className="share-foot">
          <Info aria-hidden="true" />
          <span>Shared pools fill up as everyone in them adds files.</span>
        </div>
      )}
      {asking && <AskDialog api={api} from={asking} onClose={() => setAsking(null)} />}
      {leaving && <LeaveDialog api={api} from={leaving} onClose={() => setLeaving(null)} />}
    </Card>
  );
}

function AskDialog({
  api,
  from,
  onClose,
}: {
  api: ApiClient;
  from: SharedIn;
  onClose: () => void;
}) {
  const change = useChange();
  const options = [50, 100, 200].map((n) => n * GB);
  const [bytes, setBytes] = useState(options[0]!);
  const owner = first(from.ownerName);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title={`Ask ${owner} for more`}>
      <form
        className="share-form"
        onSubmit={(event) => {
          event.preventDefault();
          void change
            .run(() =>
              api.request(`/v1/storage/sharing/groups/${from.ownerId}/ask`, {
                method: 'POST',
                body: { bytes },
              }),
            )
            .then((done) => done && onClose());
        }}
      >
        <fieldset className="choice-list" data-compact="true">
          <legend>How much more</legend>
          {options.map((n) => (
            <label className="choice" key={n}>
              <Radio name="ask" checked={bytes === n} onChange={() => setBytes(n)} />
              <span>
                <strong>{shareSize(n)} more</strong>
              </span>
            </label>
          ))}
        </fieldset>
        {change.error && <Alert tone="error">{change.error}</Alert>}
        <DialogActions>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={change.busy}>
            Send request
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}

function LeaveDialog({
  api,
  from,
  onClose,
}: {
  api: ApiClient;
  from: SharedIn;
  onClose: () => void;
}) {
  const change = useChange();
  const owner = first(from.ownerName);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title={`Leave ${owner}’s storage?`}>
      <p>
        {from.usedBytes
          ? `You keep ${shareSize(from.usedBytes)} until ${graceEnd()}. Nothing is deleted.`
          : 'You go back to your own storage.'}
      </p>
      {change.error && <Alert tone="error">{change.error}</Alert>}
      <DialogActions>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="danger"
          disabled={change.busy}
          onClick={() =>
            void change
              .run(() =>
                api.request(`/v1/storage/sharing/groups/${from.ownerId}/leave`, { method: 'POST' }),
              )
              .then((done) => done && onClose())
          }
        >
          Leave
        </Button>
      </DialogActions>
    </Dialog>
  );
}
