'use client';
import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import type { ApiClient } from '@harbor/api-client';
import { day, money, type PayOnceSummary } from '../lib/billing';
import { Alert } from './ui/alert';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Dialog, DialogActions } from './ui/dialog';
import { Field } from './ui/field';
import { Input } from './ui/input';

/** What `GET /v1/billing/pay-once` returns; amounts are in cents. */
type PayOnceOffer = PayOnceSummary & {
  amountPerTerabyte: number;
  currency: string;
  accountMaxTerabytes: number;
  graceDays: number;
  checkoutAvailable: boolean;
};

export function usePayOnce(api: ApiClient, enabled = true) {
  return useQuery({
    queryKey: ['billing', 'pay-once'],
    queryFn: () => api.request('/v1/billing/pay-once') as Promise<PayOnceOffer>,
    enabled,
  });
}

/** What the card says about the account's pay-once storage now. */
const status = (offer: PayOnceOffer) => {
  const price = `${money(offer.amountPerTerabyte, offer.currency)} per TB`;
  if (offer.graceEndsAt && offer.countedTerabytes)
    return `Your plan has ended. Your ${offer.terabytes} TB of pay-once storage still counts until ${day(offer.graceEndsAt)}. Choose an annual or 3-year plan to keep it.`;
  if (offer.terabytes && offer.maxTerabytes === null)
    return `You have ${offer.terabytes} TB of pay-once storage. It counts again as soon as you choose an annual or 3-year plan.`;
  if (offer.maxTerabytes === null)
    return `Add terabytes to an annual or 3-year plan for one payment of ${price}. The storage stays for as long as you have a plan. Choose a plan first.`;
  if (!offer.terabytes)
    return `Add up to ${offer.maxTerabytes} TB to your plan for one payment of ${price}. The storage stays for as long as you have an annual or 3-year plan.`;
  const counted =
    offer.countedTerabytes < offer.terabytes
      ? ` Your plan holds ${offer.maxTerabytes} TB of it, so ${offer.countedTerabytes} TB counts now; a bigger plan counts all of it.`
      : '';
  return `You have ${offer.terabytes} TB of pay-once storage on top of your plan.${counted}`;
};

/**
 * Pay-once storage on the Storage page: TB bought once, on top of an annual or 3-year plan.
 * The website's `?payOnce=1` opens the dialog; Polar sends people back with `?payOnceCheckout=`.
 */
export function PayOnceCard({ api }: { api: ApiClient }) {
  const cache = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const offer = usePayOnce(api);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const handled = useRef(false);

  // Back from checkout: the webhook may not have arrived yet, so ask for the order now.
  useEffect(() => {
    if (!searchParams.get('payOnceCheckout') || handled.current) return;
    handled.current = true;
    router.replace(pathname);
    setNotice('Confirming your payment…');
    void api
      .request('/v1/billing/pay-once/sync', { method: 'POST', body: {} })
      .then(({ terabytes }: { terabytes: number }) => {
        setNotice(
          terabytes
            ? `Thanks! You now have ${terabytes} TB of pay-once storage.`
            : 'Your payment is still processing. Your storage appears here in a minute or two.',
        );
        void cache.invalidateQueries({ queryKey: ['billing'] });
        void cache.invalidateQueries({ queryKey: ['me'] });
      })
      .catch((e: Error) => setNotice(e.message));
  }, [searchParams]);

  // From the website's pricing page: open the dialog, or say why it can't be bought yet.
  useEffect(() => {
    if (searchParams.get('payOnce') !== '1' || handled.current || !offer.data) return;
    handled.current = true;
    router.replace(pathname);
    if (offer.data.checkoutAvailable && offer.data.terabytesLeft) setOpen(true);
    else if (offer.data.maxTerabytes === null)
      setNotice('Pay-once storage goes with an annual or 3-year plan. Choose a plan first.');
  }, [searchParams, offer.data]);

  if (!offer.data) return null;
  const canBuy = offer.data.checkoutAvailable && offer.data.terabytesLeft > 0;
  const noticeAlert = notice && (
    <Alert tone="success" onDismiss={() => setNotice('')}>
      {notice}
    </Alert>
  );
  // Without a plan and with none bought, the plan list mentions it; only a notice shows here.
  if (offer.data.maxTerabytes === null && !offer.data.terabytes) return noticeAlert || null;
  // Nothing bought yet: the price, and what the plan holds.
  const fresh = canBuy && !offer.data.terabytes;
  return (
    <Card
      className="panel pay-once-card storage-option"
      title={fresh ? 'Add terabytes' : 'Pay-once storage'}
      description={fresh ? undefined : status(offer.data)}
      action={
        !canBuy &&
        offer.data.countedTerabytes > 0 && (
          <Badge tone="success">{offer.data.countedTerabytes} TB</Badge>
        )
      }
    >
      {noticeAlert}
      {fresh && (
        <>
          <p className="storage-figure">
            {money(offer.data.amountPerTerabyte, offer.data.currency)}
            <small>per TB, paid once</small>
          </p>
          <p className="muted">
            Stays on your plan for as long as you keep one. Up to {offer.data.maxTerabytes} TB on
            your plan.
          </p>
        </>
      )}
      {offer.data.maxTerabytes !== null && !offer.data.terabytesLeft && (
        <p className="muted">
          Your plan holds {offer.data.maxTerabytes} TB of pay-once storage, all bought.
          {offer.data.maxTerabytes < offer.data.accountMaxTerabytes && ' A bigger plan holds more.'}
        </p>
      )}
      {canBuy && (
        <div className="storage-option-actions">
          <Button variant="outline" onClick={() => setOpen(true)}>
            <Plus aria-hidden="true" />
            Add storage
          </Button>
        </div>
      )}
      {open && <PayOnceDialog api={api} offer={offer.data} onClose={() => setOpen(false)} />}
    </Card>
  );
}

/** Pick how many TB and go to Polar's payment page; the size can't change there. */
function PayOnceDialog({
  api,
  offer,
  onClose,
}: {
  api: ApiClient;
  offer: PayOnceOffer;
  onClose: () => void;
}) {
  const most = offer.terabytesLeft;
  // What's typed in the TB box, which may be empty or out of range while typing.
  const [typed, setTyped] = useState('1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const count = Number(typed);
  const valid = Number.isInteger(count) && count >= 1 && count <= most;
  const amount = (valid ? count : 1) * offer.amountPerTerabyte;

  const checkout = async () => {
    setBusy(true);
    setError('');
    try {
      const { checkoutUrl } = await api.request('/v1/billing/pay-once/checkout', {
        method: 'POST',
        body: { terabytes: count },
      });
      window.location.assign(checkoutUrl);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(value) => !value && !busy && onClose()}
      title="Add terabytes"
      description={`Add up to ${most} TB${offer.terabytes ? ' more' : ''} to your plan, at ${money(offer.amountPerTerabyte, offer.currency)} for each TB. You pay once, and the storage stays for as long as you have an annual or 3-year plan.`}
    >
      <div className="form">
        {error && <Alert tone="error">{error}</Alert>}
        <Field
          label="Storage to add, in TB"
          hint={
            valid
              ? `${money(amount, offer.currency)}, one payment`
              : `Enter a whole number of TB, from 1 to ${most}.`
          }
        >
          <Input
            type="number"
            inputMode="numeric"
            min={1}
            max={most}
            step={1}
            value={typed}
            disabled={busy}
            aria-invalid={!valid}
            onChange={(e) => setTyped(e.target.value)}
          />
        </Field>
        <ul className="muted pay-once-terms">
          <li>
            Your plan holds up to {offer.maxTerabytes} TB of pay-once storage: twice its size, at
            least 1 TB, and at most {offer.accountMaxTerabytes} TB.
          </li>
          <li>
            If your plan ends, the storage still counts for {offer.graceDays} days. After that your
            files stay downloadable, and the storage comes back in full when you choose a plan
            again.
          </li>
          <li>Discount codes don’t apply. Sales tax or VAT may be added at checkout.</li>
        </ul>
        <DialogActions>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Close
          </Button>
          <Button type="button" disabled={busy || !valid} onClick={() => void checkout()}>
            {busy
              ? 'Opening checkout…'
              : valid
                ? `Add ${count} TB for ${money(amount, offer.currency)}`
                : 'Add storage'}
          </Button>
        </DialogActions>
      </div>
    </Dialog>
  );
}

/** Settings → Billing: the account's pay-once storage, once it has some. */
export function PayOnceSummaryCard({ payOnce }: { payOnce: PayOnceSummary }) {
  return (
    <Card
      className="panel billing-plan"
      title={`Pay-once storage: ${payOnce.terabytes} TB`}
      description={
        payOnce.graceEndsAt
          ? `Your plan has ended, so this storage counts until ${day(payOnce.graceEndsAt)}. It comes back in full when you choose an annual or 3-year plan.`
          : 'Paid once. It counts on top of your plan for as long as you have an annual or 3-year plan.'
      }
      action={
        <Badge tone={payOnce.countedTerabytes ? 'success' : 'neutral'}>
          {payOnce.countedTerabytes ? `${payOnce.countedTerabytes} TB counted` : 'Not counted'}
        </Badge>
      }
    />
  );
}
