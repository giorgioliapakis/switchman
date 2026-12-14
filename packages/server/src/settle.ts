import type { Conversion, Store } from './store.ts';

/** Stripe sends cumulative refunds. Retain the high water mark even when the payment arrives later. */
export async function settle(store: Store, site: string, payment: string, currency: string, refunded: number, sale?: Conversion, eventId?: string) {
  const id = 'stripe:' + payment;
  const items = [{
    q: `INSERT INTO stripe_payments(site,payment,currency,gross,refunded) VALUES(?,?,?,?,?)
        ON CONFLICT(site,payment) DO UPDATE SET refunded=MAX(refunded,excluded.refunded), gross=COALESCE(gross,excluded.gross)
        WHERE currency=excluded.currency`,
    params: [site, payment, currency, sale?.value ?? null, refunded],
  }];
  if (sale && eventId) {
    // Upgrade a pre-payment-key receipt in place on webhook retry.
    const legacy = 'stripe:' + eventId;
    items.push({
      q: `UPDATE OR IGNORE conversions SET id=? WHERE site=? AND id=? AND src='server'`,
      params: [id, site, legacy],
    });
    if (legacy !== id) items.push({
      q: `DELETE FROM conversions WHERE site=? AND id=? AND src='server' AND EXISTS
          (SELECT 1 FROM conversions WHERE site=? AND id=? AND src='server')`,
      params: [site, legacy, site, id],
    });
  }
  if (sale) items.push({
    q: `INSERT OR IGNORE INTO conversions(site,id,vid,event,value,src,ts,account) VALUES(?,?,?,?,?,'server',?,?)`,
    params: [site, id, sale.vid, sale.event, sale.value, sale.ts, sale.account ?? null],
  });
  // Keep other configured milestones while booking money only on the first receipt.
  if (sale) items.push({
    q: `INSERT OR IGNORE INTO conversions(site,id,vid,event,value,src,ts,account)
        SELECT ?,?,?,?,NULL,'server',?,? FROM conversions WHERE site=? AND id=? AND event<>?`,
    params: [site, id + ':' + sale.event, sale.vid, sale.event, sale.ts, sale.account ?? null, site, id, sale.event],
  });
  items.push({
    q: `UPDATE conversions SET value=(SELECT MAX(0,gross-refunded) FROM stripe_payments WHERE site=? AND payment=?)
        WHERE site=? AND id=? AND src='server'`,
    params: [site, payment, site, id],
  });
  await store.sql.batch(items);
}
