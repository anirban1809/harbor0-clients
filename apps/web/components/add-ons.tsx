'use client';
import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import type { ApiClient } from '@harbor/api-client';
import {
  addOnSize,
  day,
  money,
  per,
  type AddOns,
  type BillingAccount,
  type Subscription,
} from '../lib/billing';
import { useFeatureFlag } from '../lib/feature-flags';
import { Alert } from './ui/alert';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Dialog, DialogActions } from './ui/dialog';
import { Field } from './ui/field';
import { Input } from './ui/input';

export function useBillingAccount(api: ApiClient, enabled = true) {
  return useQuery({
    queryKey: ['billing', 'account'],
    queryFn: () => api.request('/v1/billing/account') as Promise<BillingAccount>,
    enabled,
  });
}

/**
 * Add-ons on the Storage page, behind the `add-ons` flag: 100 GB at a time on an annual or 3-year
 * plan, renewing with it. The website's `?addOn=100gb` opens the dialog.
 */
export function AddOnsCard({ api }: { api: ApiClient }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const enabled = useFeatureFlag('add-ons');
  const account = useBillingAccount(api, enabled);
  const plans = useQuery({
    queryKey: ['billing', 'plans'],
    queryFn: () =>
      api.request('/v1/billing/plans') as Promise<{
        addOn?: { amounts: { year: number; '3year': number } };
      }>,
    enabled,
  });
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const handled = useRef(false);
  const sub = account.data?.subscription;
  const addOns = account.data?.addOns;
  const live = !!sub?.planId && !sub.endedAt && !!addOns;

  // From the website's pricing page: open the dialog, or say why add-ons can't be bought yet.
  useEffect(() => {
    if (!enabled || !searchParams.get('addOn') || handled.current || !account.data) return;
    handled.current = true;
    router.replace(pathname);
    if (live && addOns.available) setOpen(true);
    else if (!live)
      setNotice('Add-ons go with an annual or 3-year plan. Choose a plan below first.');
  }, [enabled, searchParams, account.data]);

  if (!enabled || !account.data?.available) return null;
  const prices = plans.data?.addOn?.amounts;
  const description = !live
    ? `Add storage 100 GB at a time to an annual or 3-year plan${prices ? `, for ${money(prices.year)} a year or ${money(prices['3year'])} for three years` : ''}. Add-ons renew with your plan, and the first payment covers only the time until it renews.`
    : !addOns.available
      ? `Add-ons open when your plan renews at today’s price${addOns.availableAt ? ` on ${day(addOns.availableAt)}` : ''}.`
      : addOns.blocks
        ? `You have ${addOnSize(addOns.blocks)} of add-ons, ${money(addOns.amountPerBlock * addOns.blocks)} / ${per(sub.interval)} with your plan.${addOns.pendingBlocks !== null ? ` From ${day(sub.currentPeriodEnd)} you’ll have ${addOnSize(addOns.pendingBlocks)}.` : ''}`
        : `Add storage 100 GB at a time for ${money(addOns.amountPerBlock)} / ${per(sub.interval)} each. Add-ons renew with your plan, and the first payment covers only the time until ${day(sub.currentPeriodEnd)}.`;
  return (
    <Card
      className="panel add-ons-card storage-option"
      title="Add-on storage"
      description={description}
    >
      {notice && (
        <Alert tone="success" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}
      {live && addOns.available && (
        <div className="storage-option-actions">
          <Button variant="outline" onClick={() => setOpen(true)}>
            <Plus aria-hidden="true" />
            {addOns.blocks ? 'Change add-ons' : 'Add storage'}
          </Button>
        </div>
      )}
      {open && live && (
        <AddOnsDialog
          api={api}
          subscription={sub}
          addOns={addOns}
          onClose={() => setOpen(false)}
          onChanged={(message) => {
            setOpen(false);
            setNotice(message);
          }}
        />
      )}
    </Card>
  );
}

/** Choose how many 100 GB blocks the plan has: more now, prorated; fewer at renewal. */
export function AddOnsDialog({
  api,
  subscription,
  addOns,
  onClose,
  onChanged,
}: {
  api: ApiClient;
  subscription: Subscription;
  addOns: AddOns;
  onClose: () => void;
  onChanged: (message: string) => void;
}) {
  const cache = useQueryClient();
  // Starts at what the plan will have, so one more is a step up.
  const [typed, setTyped] = useState(String((addOns.pendingBlocks ?? addOns.blocks) + 1));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const count = Number(typed);
  const valid = Number.isInteger(count) && count >= 0 && count <= addOns.maxBlocks;
  const blocks = valid ? count : addOns.blocks;
  const more = blocks - addOns.blocks;
  const renewal = day(subscription.currentPeriodEnd);
  const period = per(subscription.interval);
  // What the plan renews at with this many add-ons, before tax.
  const renewsAt = subscription.amount + more * addOns.amountPerBlock;
  const unchanged = blocks === (addOns.pendingBlocks ?? addOns.blocks);

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const { applies } = await api.request('/v1/billing/add-ons', {
        method: 'POST',
        body: { blocks },
      });
      void cache.invalidateQueries({ queryKey: ['billing'] });
      void cache.invalidateQueries({ queryKey: ['me'] });
      onChanged(
        applies === 'now'
          ? `You now have ${addOnSize(blocks)} of add-ons. The extra space is ready to use.`
          : applies === 'kept'
            ? `You’ll keep ${addOnSize(blocks)} of add-ons.`
            : `From ${renewal} you’ll have ${blocks ? addOnSize(blocks) : 'no'} add-ons. Until then nothing changes.`,
      );
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(value) => !value && !busy && onClose()}
      title="Add-on storage"
      description={`100 GB at a time, ${money(addOns.amountPerBlock)} / ${period} each, renewing with your plan on ${renewal}. More starts right away; fewer start at renewal.`}
    >
      <div className="form">
        {error && <Alert tone="error">{error}</Alert>}
        <Field
          label="Add-ons, in blocks of 100 GB"
          hint={
            !valid
              ? `Enter a whole number from 0 to ${addOns.maxBlocks}.`
              : blocks
                ? `${addOnSize(blocks)} on top of your plan`
                : 'No add-ons'
          }
        >
          <Input
            type="number"
            inputMode="numeric"
            min={0}
            max={addOns.maxBlocks}
            step={1}
            value={typed}
            disabled={busy}
            aria-invalid={!valid}
            onChange={(e) => setTyped(e.target.value)}
          />
        </Field>
        {valid && more > 0 && (
          <p className="muted">
            About {money(more * addOns.estimatePerBlock)} now, plus tax, for the time until{' '}
            {renewal}. Your plan then renews at {money(renewsAt)} / {period}.
          </p>
        )}
        {valid && more < 0 && (
          <p className="muted">
            You keep {addOnSize(addOns.blocks)} until {renewal}. Your plan then renews at{' '}
            {money(renewsAt)} / {period}.
          </p>
        )}
        <DialogActions>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Close
          </Button>
          <Button type="button" disabled={busy || !valid || unchanged} onClick={() => void save()}>
            {busy
              ? 'Saving…'
              : more > 0
                ? `Add ${addOnSize(more)} for about ${money(more * addOns.estimatePerBlock)}`
                : more < 0
                  ? `Remove ${addOnSize(-more)} at renewal`
                  : addOns.pendingBlocks !== null
                    ? `Keep ${addOnSize(blocks)}`
                    : 'Save'}
          </Button>
        </DialogActions>
      </div>
    </Dialog>
  );
}
