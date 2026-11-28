/** What `GET /v1/billing/account` returns; amounts are in minor units (cents). */
/** Plans are sold for a year or three; `month` is left only on subscriptions from before. */
export type Interval = 'month' | 'year' | '3year';
/** "year", "3 years", "month": what a price is per. */
export const per = (interval: Interval) =>
  interval === '3year' ? '3 years' : interval === 'year' ? 'year' : 'month';
/** "yearly", "every 3 years", "monthly". */
export const billed = (interval: Interval) =>
  interval === '3year' ? 'every 3 years' : interval === 'year' ? 'yearly' : 'monthly';
export type Payment = {
  id: string;
  createdAt: string;
  description: string;
  status: string;
  billingReason: string;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  refunded: number;
  currency: string;
  invoiceNumber: string | null;
  periodStart: string | null;
  periodEnd: string | null;
};
export type Subscription = {
  planId: string | null;
  /** Blocks of the plan: more than 1 only on stacked plans bought before December 2026. */
  units: number;
  /** 100 GB add-on blocks. */
  addOns?: number;
  name: string;
  interval: Interval;
  status: string;
  amount: number;
  currency: string;
  startedAt: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: string | null;
  endedAt: string | null;
  pendingChange: {
    planId: string;
    units: number;
    addOns?: number;
    interval: Interval;
    name: string;
    /** What the plan renews at, before tax. */
    amount?: number;
    appliesAt: string;
  } | null;
};
export type BillingAddress = {
  line1: string;
  line2: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
};
export type PaymentMethod = {
  id: string;
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
  wallet: string | null;
  isDefault: boolean;
};
export type PlanOption = {
  planId: string;
  units: number;
  /** The add-ons the plan has now, which a change keeps. */
  addOns?: number;
  name: string;
  interval: Interval;
  storageBytes: number;
  amount: number;
  /** `now` charges the prorated difference today; `renewal` waits for the period to end. */
  kind: 'current' | 'now' | 'renewal' | 'unavailable';
  estimate: number | null;
  reason: string | null;
};
/** A lifetime purchase's size: "500 GB" for the invite-only plan, "3 TB" for a seat. */
export const lifetimeSize = (terabytes: number) =>
  terabytes < 1 ? `${terabytes * 1000} GB` : `${terabytes} TB`;
/** A lifetime seat, or the 500 GB plan (seat 0): storage paid for once. */
export type LifetimeSeat = {
  seat: number;
  terabytes: number;
  storageBytes: number;
  purchasedAt: string;
  refundedAt: string | null;
};
/** 100 GB add-ons on the plan's own subscription, renewing with it. */
export type AddOns = {
  /** Blocks the plan has now, and those it keeps at renewal when fewer are waiting. */
  blocks: number;
  pendingBlocks: number | null;
  maxBlocks: number;
  /** What a block adds to each renewal, and what one more costs now, before tax. */
  amountPerBlock: number;
  estimatePerBlock: number;
  /** False for a plan bought at an older price, until it renews at today's. */
  available: boolean;
  availableAt: string | null;
};
/** "300 GB", "1.2 TB": the storage in this many 100 GB blocks. */
export const addOnSize = (blocks: number) =>
  blocks >= 10 ? `${(blocks / 10).toLocaleString()} TB` : `${blocks * 100} GB`;
/** Pay-once storage: TB bought once, counted while an annual or 3-year plan is active. */
export type PayOnceSummary = {
  /** TB bought and not refunded. */
  terabytes: number;
  /** TB counted in the storage now: up to what the plan holds, while it or its grace lasts. */
  countedTerabytes: number;
  /** The most the annual or 3-year plan holds; null without one. */
  maxTerabytes: number | null;
  /** TB the account can buy now. */
  terabytesLeft: number;
  /** Once the plan has ended: when the storage stops counting. */
  graceEndsAt: string | null;
};
export type BillingAccount = {
  available: boolean;
  subscription: Subscription | null;
  lifetime?: LifetimeSeat | null;
  payOnce?: PayOnceSummary;
  /** Adding 100 GB blocks to the plan; null without an annual or 3-year plan. */
  addOns?: AddOns | null;
  customer: {
    name: string | null;
    email: string;
    country: string | null;
    address: string | null;
    taxId: string | null;
    billingAddress: BillingAddress;
  } | null;
  payments: Payment[];
  paymentMethods: PaymentMethod[];
  changes: PlanOption[];
};

/** Whether two plan choices are the same plan, period, number of blocks and add-ons. */
export const samePlan = (
  a: { planId: string | null; interval: Interval; units: number; addOns?: number },
  b: { planId: string | null; interval: Interval; units: number; addOns?: number },
) =>
  a.planId === b.planId &&
  a.interval === b.interval &&
  a.units === b.units &&
  (a.addOns ?? 0) === (b.addOns ?? 0);

export const money = (minor: number, currency = 'USD') =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(minor / 100);
export const day = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      })
    : '—';
export const countryName = (code: string | null) => {
  if (!code) return null;
  try {
    return new Intl.DisplayNames(undefined, { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
};

// Codes Intl names that aren't countries an address can be in.
const notCountries = new Set(['EU', 'EZ', 'UN', 'QO', 'XA', 'XB', 'ZZ']);
let countries: { code: string; name: string }[] | undefined;
/** Every country, by name, for the billing address form. */
export function countryOptions() {
  if (countries) return countries;
  const names = new Intl.DisplayNames(undefined, { type: 'region', fallback: 'none' });
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  countries = [];
  for (const a of letters)
    for (const b of letters) {
      const code = a + b;
      const name = names.of(code);
      if (name && name !== code && !notCountries.has(code)) countries.push({ code, name });
    }
  return countries.sort((x, y) => x.name.localeCompare(y.name));
}
