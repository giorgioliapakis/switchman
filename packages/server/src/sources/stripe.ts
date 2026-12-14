/**
 * Stripe connector: verify a webhook and turn paid events into trusted server-side conversions.
 * WebCrypto only (crypto.subtle), so it runs unchanged on Node 20+ and Cloudflare Workers.
 */

export interface StripeConversion {
  /** The Stripe event id (evt_...): idempotent across webhook retries. */
  id: string;
  /** Switchman visitor id (the sm_vid cookie), when the integration passed it through. */
  vid?: string;
  /** Your account / customer id, for joining when vid is missing (e.g. renewals). */
  account?: string;
  /** Conversion event name (objective event). */
  event: string;
  /** Amount in major units (e.g. 49.99 USD, 5000 JPY). */
  value: number;
  /** Lowercase ISO currency, as Stripe sends it. */
  currency?: string;
  /** Event time, epoch ms. */
  ts: number;
}

export interface StripeWebhookResult {
  conversions: StripeConversion[];
  payment?: string;
  refund?: { payment: string; amount: number; currency: string };
  /** Why nothing was produced ('' when the event was used). Respond 200 either way. */
  ignored: string;
}

export type StripeEventType =
  | 'checkout.session.completed'
  | 'checkout.session.async_payment_succeeded'
  | 'payment_intent.succeeded'
  | 'invoice.paid';

export interface StripeWebhookOptions {
  /** Current time in ms (for tests). */
  now?: number;
  /** Max age (and future skew) of the signed timestamp in seconds. Default 300. */
  toleranceSec?: number;
  /** Conversion event name, or one per Stripe event type. Default "purchase". */
  eventName?: string | Partial<Record<StripeEventType, string>>;
  /** Count $0 invoices (trials, 100% coupons). Default false. */
  includeZeroInvoices?: boolean;
}

export type StripeSignatureFailure = 'missing_header' | 'bad_header' | 'expired' | 'mismatch' | 'bad_payload';

export class StripeSignatureError extends Error {
  constructor(readonly code: StripeSignatureFailure, message: string) {
    super(message);
    this.name = 'StripeSignatureError';
  }
}

/** Stripe zero-decimal currencies (https://docs.stripe.com/currencies#zero-decimal). ISK and UGX are sent as two-decimal. */
const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);
const THREE_DECIMAL = new Set(['bhd', 'jod', 'kwd', 'omr', 'tnd']);

/** Minor units -> major units for a Stripe currency. */
export function fromMinorUnits(amount: number, currency?: string): number {
  const c = (currency || '').toLowerCase();
  if (ZERO_DECIMAL.has(c)) return amount;
  if (THREE_DECIMAL.has(c)) return amount / 1000;
  return amount / 100;
}

const enc = new TextEncoder();
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Constant-time string comparison (length is not secret: signatures are fixed-size hex). */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Verify a Stripe-Signature header ("t=...,v1=...[,v1=...]") against the raw request body. Throws StripeSignatureError. */
export async function verifyStripeSignature(rawBody: string, header: string, secret: string, opts: { now?: number; toleranceSec?: number } = {}) {
  if (!header) throw new StripeSignatureError('missing_header', 'missing Stripe-Signature header');
  if (!secret) throw new StripeSignatureError('missing_header', 'missing signing secret');
  let t = NaN;
  const sigs: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't') t = /^\d+$/.test(v) ? Number(v) : NaN;
    else if (k === 'v1') sigs.push(v.toLowerCase());
  }
  if (!Number.isFinite(t) || !sigs.length) throw new StripeSignatureError('bad_header', 'Stripe-Signature needs t= and at least one v1=');
  const tolerance = opts.toleranceSec ?? 300;
  const nowSec = Math.floor((opts.now ?? Date.now()) / 1000);
  if (tolerance > 0 && Math.abs(nowSec - t) > tolerance) throw new StripeSignatureError('expired', 'Stripe-Signature timestamp outside tolerance');
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = hex(await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${rawBody}`)));
  // Check every v1 (Stripe sends several while a secret is being rolled); don't short-circuit.
  let ok = false;
  for (const s of sigs) ok = safeEqual(s, expected) || ok;
  if (!ok) throw new StripeSignatureError('mismatch', 'no matching v1 signature');
  return t;
}

const str = (v: unknown, max = 128): string | undefined => (typeof v === 'string' && v && v.length <= max ? v : undefined);
const idOf = (v: unknown) => str(v) ?? str((v as any)?.id);
const meta = (...ms: unknown[]) => {
  for (const m of ms) if (m && typeof m === 'object' && (str((m as any).sm_vid) || str((m as any).sm_account))) return m as Record<string, string>;
  return {} as Record<string, string>;
};

/**
 * Verify and translate one Stripe webhook. Unhandled or unattributable events come back with an
 * `ignored` reason (acknowledge them with 200 so Stripe stops retrying). A bad signature throws.
 */
export async function handleStripeWebhook(rawBody: string, signatureHeader: string, signingSecret: string, opts: StripeWebhookOptions = {}): Promise<StripeWebhookResult> {
  await verifyStripeSignature(rawBody, signatureHeader, signingSecret, opts);
  let evt: any;
  try { evt = JSON.parse(rawBody); } catch { throw new StripeSignatureError('bad_payload', 'body is not JSON'); }
  const type = evt?.type as string;
  const o = evt?.data?.object;
  const id = str(evt?.id);
  if (!id || !o || typeof o !== 'object') return { conversions: [], ignored: 'not a Stripe event' };
  if (evt.type === 'charge.refunded') {
    const payment = idOf(o.payment_intent);
    if (!payment || !Number.isFinite(o.amount_refunded) || o.amount_refunded < 0)
      return { conversions: [], ignored: 'missing payment or refund amount' };
    const currency = str(o.currency, 8)?.toLowerCase() || '';
    return { conversions: [], ignored: '', refund: { payment, amount: fromMinorUnits(o.amount_refunded, currency), currency } };
  }
  const name = (t: StripeEventType) =>
    typeof opts.eventName === 'string' ? opts.eventName : opts.eventName?.[t] ?? 'purchase';
  const ts = Number.isFinite(evt.created) ? evt.created * 1000 : opts.now ?? Date.now();

  let amount: unknown, vid: string | undefined, account: string | undefined;
  switch (type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      // Delayed payment methods complete "unpaid"; the async_payment_succeeded event follows.
      if (type === 'checkout.session.completed' && o.payment_status === 'unpaid') return { conversions: [], ignored: 'checkout unpaid (awaiting async payment)' };
      amount = o.amount_total;
      vid = str(o.client_reference_id) ?? str(o.metadata?.sm_vid);
      account = str(o.metadata?.sm_account) ?? idOf(o.customer);
      break;
    }
    case 'payment_intent.succeeded': {
      // Only metadata, never `customer`: Checkout also creates payment intents, and those are
      // already counted via checkout.session.completed unless you tag the intent yourself.
      amount = o.amount_received ?? o.amount;
      vid = str(o.metadata?.sm_vid);
      account = str(o.metadata?.sm_account);
      break;
    }
    case 'invoice.paid': {
      amount = o.amount_paid;
      if (amount === 0 && !opts.includeZeroInvoices) return { conversions: [], ignored: 'zero-amount invoice' };
      const lines = Array.isArray(o.lines?.data) ? o.lines.data.map((l: any) => l?.metadata) : [];
      const m = meta(o.metadata, o.subscription_details?.metadata, o.parent?.subscription_details?.metadata, ...lines);
      vid = str(m.sm_vid);
      account = str(m.sm_account) ?? idOf(o.customer);
      break;
    }
    default:
      return { conversions: [], ignored: `unhandled event type ${type}` };
  }
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return { conversions: [], ignored: 'no amount' };
  if (!vid && !account) return { conversions: [], ignored: 'no sm_vid or account to attribute to' };
  const currency = str(o.currency, 8)?.toLowerCase();
  const c: StripeConversion = { id, event: name(type as StripeEventType), value: fromMinorUnits(amount, currency), ts };
  if (vid) c.vid = vid;
  if (account) c.account = account;
  if (currency) c.currency = currency;
  const payment = type === 'payment_intent.succeeded' ? idOf(o.id) : idOf(o.payment_intent);
  return { conversions: [c], ignored: '', ...(payment && { payment }) };
}
