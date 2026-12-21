'use client';
import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Receipt } from 'lucide-react';
import type { ApiClient } from '@harbor/api-client';
import { SHARED_STORAGE_MAX_PEOPLE } from '@harbor/contracts';
import { billed, money, per, type PayOnceSummary } from '../lib/billing';
import { useFeatureFlag } from '../lib/feature-flags';
import { PayOnceCard, usePayOnce } from './pay-once';
import { Alert } from './ui/alert';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { Segmented } from './ui/segmented';

/** The billing periods sold now. */
type Interval = 'year' | '3year';
type Plan = {
  id: string;
  name: string;
  storageBytes: number;
  priceMinorUnits: number;
  /** The first payment's price while a sale is on; the plan renews at priceMinorUnits. */
  salePriceMinorUnits?: number | null;
  billingPeriod: 'MONTH' | 'YEAR' | 'THREE_YEARS';
};
const PERIODS: Record<Interval, Plan['billingPeriod']> = { year: 'YEAR', '3year': 'THREE_YEARS' };
/** The website links with `interval=3year` or `interval=year`; anything else is a year. */
const linkedInterval = (value: string | null): Interval => (value === '3year' ? '3year' : 'year');
type Subscription = {
  planId: string;
  /** A lifetime seat, which adds to any plan. */
  lifetime?: { seat: number; terabytes: number } | null;
  payOnce?: PayOnceSummary;
  entitlement: { baseFreeBytes: number; paidBytes: number; totalQuotaBytes: number };
  subscription?: {
    interval: Interval | 'month';
    status: string;
    cancelAtPeriodEnd: boolean;
    currentPeriodEnd: string | null;
  };
};

type Sale = { percent: number; months: number; endsAt: string };

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
/** The sale's last day: `endsAt` is when that day has ended everywhere, noon UTC the day after. */
const lastDay = (endsAt: string) =>
  new Date(Date.parse(endsAt) - 86_400_000).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });
const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

export function useBillingSubscription(api: ApiClient, enabled = true) {
  return useQuery({
    queryKey: ['billing', 'subscription'],
    queryFn: () => api.request('/v1/billing/subscription') as Promise<Subscription>,
    enabled,
  });
}

/** The badge on the storage meter: "Free plan", "500 GB plan". */
export const planLabel = (planId = 'free') =>
  planId === 'free'
    ? 'Free plan'
    : `${planId.replace(/(\d+)(gb|tb)/i, (_, n, u) => `${n} ${u.toUpperCase()}`)} plan`;

/**
 * Paid plans on the Storage page, for one year or three. Arriving with
 * `?plan=500gb&interval=year|3year` (the website's pricing page links here) goes straight to
 * checkout; Polar sends people back with `?checkout=`.
 */
export function BillingPlans({ api }: { api: ApiClient }) {
  const cache = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [interval, setPeriod] = useState<Interval>(linkedInterval(searchParams.get('interval')));
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const plans = useQuery({
    queryKey: ['billing', 'plans'],
    queryFn: () =>
      api.request('/v1/billing/plans') as Promise<{
        items: Plan[];
        checkoutAvailable: boolean;
        sale?: Sale | null;
      }>,
  });
  const current = useBillingSubscription(api);
  const started = useRef(false);

  const checkout = async (planId: string, period: Interval) => {
    setBusy(planId);
    setError('');
    try {
      const { checkoutUrl } = await api.request('/v1/billing/checkout', {
        method: 'POST',
        body: { planId, interval: period },
      });
      window.location.assign(checkoutUrl);
    } catch (e) {
      setError((e as Error).message);
      setBusy(undefined);
    }
  };

  // Back from checkout: the webhook may not have arrived yet, so ask for the plan now.
  useEffect(() => {
    if (!searchParams.get('checkout') || started.current) return;
    started.current = true;
    router.replace(pathname);
    setNotice('Confirming your payment…');
    void api
      .request('/v1/billing/sync', { method: 'POST', body: {} })
      .then(({ planId }: { planId: string }) => {
        setNotice(
          planId === 'free'
            ? 'Your payment is still processing. Your new storage appears here in a minute or two.'
            : 'Thanks! Your new plan is active.',
        );
        void cache.invalidateQueries({ queryKey: ['billing'] });
        void cache.invalidateQueries({ queryKey: ['me'] });
      })
      .catch((e: Error) => setNotice(e.message));
  }, [searchParams]);

  // From the website's pricing page: start checkout for the chosen plan.
  useEffect(() => {
    const planId = searchParams.get('plan');
    if (!planId || started.current || !plans.data || !current.data) return;
    started.current = true;
    router.replace(pathname);
    // Without checkout the card already says paid plans aren't available.
    if (!plans.data.checkoutAvailable) return;
    if (current.data.planId !== 'free')
      setError('You already have a plan. Change it from Settings → Billing.');
    else if (plans.data.items.some((p) => p.id === planId)) {
      void checkout(planId, linkedInterval(searchParams.get('interval')));
    }
  }, [searchParams, plans.data, current.data]);

  const paid = (plans.data?.items ?? []).filter(
    (p) => p.id !== 'free' && p.billingPeriod === PERIODS[interval],
  );
  const active = current.data?.planId !== 'free' ? current.data : undefined;
  const sub = active?.subscription;
  const sale = plans.data?.checkoutAvailable ? plans.data.sale : undefined;
  const alerts = (
    <>
      {notice && <Alert tone="success">{notice}</Alert>}
      {error && <Alert tone="error">{error}</Alert>}
    </>
  );

  if (active) {
    // The plan as sold now, for its size and price; older plans show their size alone.
    const plan = (plans.data?.items ?? []).find(
      (p) =>
        p.id === active.planId &&
        sub?.interval !== 'month' &&
        p.billingPeriod === PERIODS[sub?.interval ?? 'year'],
    );
    return (
      <div className="storage-pair">
        <Card className="panel storage-option" title="Your plan">
          {alerts}
          <p className="storage-figure">
            {plan?.name ?? planLabel(active.planId).replace(/ plan$/, '')}
            {plan && sub && sub.interval !== 'month' && (
              <small>
                {usd.format(plan.priceMinorUnits / 100)}{' '}
                {sub.interval === 'year' ? 'a year' : 'every 3 years'}
              </small>
            )}
          </p>
          {sub && (
            <p className="muted">
              {sub.cancelAtPeriodEnd && sub.currentPeriodEnd
                ? `Cancelled. Your storage stays until ${day(sub.currentPeriodEnd)}.`
                : sub.currentPeriodEnd
                  ? `Renews ${billed(sub.interval)} on ${day(sub.currentPeriodEnd)}.`
                  : null}
            </p>
          )}
          <div className="storage-option-actions">
            <Button variant="outline" onClick={() => router.push('/settings?tab=billing')}>
              <Receipt aria-hidden="true" />
              Change plan or billing
            </Button>
          </div>
        </Card>
        <PayOnceCard api={api} />
      </div>
    );
  }

  return (
    <>
      <Card
        className="panel billing-plans"
        title="Choose a plan"
        description={
          // The sale had discounts for annual plans only.
          sale && interval === 'year'
            ? `Black Friday: ${sale.percent}% off the first year, until ${lastDay(sale.endsAt)}.`
            : interval === '3year'
              ? 'Pay for three years at once and save. Plans differ only in storage.'
              : 'Plans differ only in storage.'
        }
        action={
          <Segmented
            label="Billing period"
            value={interval}
            onValueChange={setPeriod}
            options={[
              { value: 'year', label: '1 year' },
              { value: '3year', label: '3 years' },
            ]}
          />
        }
      >
        {alerts}
        {plans.data && !plans.data.checkoutAvailable && (
          <Alert role="none">Paid plans are not available yet.</Alert>
        )}
        {plans.data?.checkoutAvailable && (
          <>
            <div className="plan-tiles">
              {paid.map((plan) => (
                <div className="plan-tile" key={plan.id}>
                  <strong>{plan.name}</strong>
                  <span>
                    {plan.salePriceMinorUnits != null ? (
                      <>
                        <s>{usd.format(plan.priceMinorUnits / 100)}</s>{' '}
                        <b className="plan-sale">{usd.format(plan.salePriceMinorUnits / 100)}</b>
                      </>
                    ) : (
                      usd.format(plan.priceMinorUnits / 100)
                    )}{' '}
                    / {per(interval)}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!!busy}
                    onClick={() => void checkout(plan.id, interval)}
                  >
                    {busy === plan.id ? 'Opening checkout…' : 'Choose'}
                  </Button>
                </div>
              ))}
            </div>
            <PlanPerks api={api} />
          </>
        )}
      </Card>
      {/* Hidden without pay-once storage; still there for its checkout's return. */}
      <PayOnceCard api={api} />
    </>
  );
}

/** What every plan comes with, beside the list: sharing and pay-once storage need a plan. */
function PlanPerks({ api }: { api: ApiClient }) {
  const sharing = useFeatureFlag('shared-storage');
  const payOnce = usePayOnce(api);
  return (
    <ul className="plan-perks">
      <li>
        <Check aria-hidden="true" />
        Every feature on every plan
      </li>
      {sharing && (
        <li>
          <Check aria-hidden="true" />
          <span>
            <b>Share</b> with up to {SHARED_STORAGE_MAX_PEOPLE} people
          </span>
        </li>
      )}
      {payOnce.data?.checkoutAvailable && (
        <li>
          <Check aria-hidden="true" />
          <span>
            <b>Add terabytes</b> for a one-time{' '}
            {money(payOnce.data.amountPerTerabyte, payOnce.data.currency)} each
          </span>
        </li>
      )}
    </ul>
  );
}
