import type { Store } from '../store.ts';
import type { Env } from './wire.ts';

/** One private app per store. Bind the configured shop and secret to the route, never to request input. */
export async function shopifyPaid(req: Request, store: Store, site: string, env: Env) {
  const secret = env['SWITCHMAN_SHOPIFY_SECRET__' + site];
  const shop = env['SWITCHMAN_SHOPIFY_SHOP__' + site];
  const currency = env['SWITCHMAN_SHOPIFY_CURRENCY__' + site];
  if (!secret || !shop || !currency || !await store.site(site)) return new Response(null, { status: 404 });
  if (req.headers.get('x-shopify-shop-domain') !== shop || req.headers.get('x-shopify-topic') !== 'orders/paid')
    return new Response(null, { status: 403 });
  const body = await req.arrayBuffer();
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name:'HMAC', hash:'SHA-256' }, false, ['verify']);
  const signature = req.headers.get('x-shopify-hmac-sha256') ?? '';
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature) ||
      !await crypto.subtle.verify('HMAC', key, Uint8Array.from(atob(signature), c => c.charCodeAt(0)), body))
    return new Response(null, { status: 401 });
  let order;
  try { order = JSON.parse(new TextDecoder().decode(body)); } catch { return new Response(null, { status: 400 }); }
  const id = order?.admin_graphql_api_id;
  const ts = Date.parse(order?.processed_at || order?.created_at);
  if (!/^gid:\/\/shopify\/Order\/\d+$/.test(id) || !Number.isFinite(ts) || !/^\d+(\.\d+)?$/.test(order?.total_price) ||
      !Number.isFinite(Number(order.total_price))) return new Response(null, { status: 400 });
  if (order.test || order.financial_status !== 'paid' || order.currency !== currency)
    return Response.json({ accepted: 0, ignored: 'test, unpaid or different currency' });
  const attr = Array.isArray(order.note_attributes) && order.note_attributes.find((x: any) => x?.name === 'sm_vid');
  const vid = typeof attr?.value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(attr.value) ? attr.value : 'unmatched:' + id;
  await store.addConversions(site, [{ id: 'shopify:' + id, vid, ts, src: 'server', event: 'purchase', value: Number(order.total_price) }]);
  return Response.json({ accepted: 1, linked: !vid.startsWith('unmatched:') });
}
