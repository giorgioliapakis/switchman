import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { compilePolicy, decide, emptyArm, lift, trainSlot, validateConfig, type Config } from '../packages/core/src/index.ts';
import { applyAct, createApp, plan, runAutopilot, Store, trainAll, trainSite } from '../packages/server/src/index.ts';
import { sqlite } from '../packages/server/src/sqlite.ts';
import { valueGain } from '../packages/server/src/impact.ts';

const day = 864e5, now = Date.UTC(2026, 10, 2);
const config: Config = {
  site: 'test', objective: { events: 'buy', window: '1h' },
  pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b'], original: 'a', fixed_share: 1 } } } },
};
const headers = { authorization: 'Bearer owner' };
async function setup(c = config) {
  const store = new Store(sqlite());
  await store.migrate();
  const app = createApp({ store, runtimeJs: '', adminKey: 'owner', now: () => now,
    env: { SWITCHMAN_SITE_KEY__test: 'limited', SWITCHMAN_STRIPE_WEBHOOK_SECRET: 'secret' } });
  const res = await app.request('/v1/sites/test', { method: 'PUT', headers, body: JSON.stringify(c) });
  expect(res.status).toBe(200);
  return { app, store, secret: (await res.json()).secret };
}

describe('impact', () => {
  it('suppresses claims with no control or no rate denominator and quantifies value uncertainty', () => {
    const a = { n: 50, conv: 10, value: 100, value2: 1000 };
    expect(lift(a, emptyArm())).toMatchObject({ lift: null, extra: null, lo: null });
    expect(valueGain(a, emptyArm()).extra).toBeNull();
    const b = { n: 50, conv: 5, value: 25, value2: 125 };
    const g = valueGain(a, b);
    expect(g.extra).toBe(75);
    expect(g.lo).toBeLessThan(75);
    expect(g.hi).toBeGreaterThan(75);
    const model = trainSlot({ variants:['a','b'], all:[a,b], segs:{} });
    expect(model.expectedLoss[1]).toBeGreaterThan(model.expectedLoss[0]!);
  });

  it('keeps a sticky original after promotion and archives complete days exactly once', async () => {
    const c = { ...config, holdout: 0.1, lookback_days: 3 };
    const { store } = await setup(c);
    const before = compilePolicy(c);
    const { policy } = await applyAct(store,'test',{action:'promote',page:'home',slot:'hero',variant:'b'},now);
    const exposures = Array.from({ length: 1000 }, (_,i) => {
      const vid = 'v'+i;
      const choice = decide(policy,'home',{},vid,'x').a['home.hero'];
      if (choice.h === 'C') expect(choice.v).toBe('b');
      if (choice.h === 'H') {
        expect(choice.v).toBe('a');
        expect(decide(before,'home',{},vid,'z').a['home.hero'].h).toBe('H');
      }
      return { vid, visit:'x', page:'home', slot:'hero', how:choice.h, variant:choice.v, ctx:'{}', pv:policy.version, ts:now+1000 };
    });
    await store.addExposures('test',exposures);
    const read = async (at: number) => (await trainSite(store,'test',at)).report.pages.home;
    const first = await read(now+2*day);
    const n = exposures.filter(x => x.how === 'H').length;
    expect(n).toBeGreaterThan(60);
    expect(first.permanent.control.n).toBe(n);
    expect(first.lift.routed.n + first.lift.control.n + n).toBe(1000);
    expect((await read(now+2*day)).permanent.control.n).toBe(n);
    expect((await read(now+7*day)).permanent.control.n).toBe(n);
    await expect(applyAct(store,'test',{ action:'retire',page:'home',slot:'hero',variant:'a' },now)).rejects.toThrow(/original/);
    expect(validateConfig({ ...c, pages:{ home:{ routes:['/'], slots:{ hero:{variants:['a','b']} } } } }).join()).toContain('original');
  });

  it('never promotes a guarded winner even when fixed traffic and minimum days allow it', async () => {
    const c: Config = { ...config, outcomes:['refund'], guardrails:{refund:'down'}, autopilot:{promote:true,min_days:0} };
    const { store } = await setup(c);
    const source = { async outcomes(_s:string, _f:number, _t:number, [event]:string[]) {
      return Array.from({ length:2000 },(_,i) => ({ vid:String(i), visit:'x', page:'home', slot:'hero',
        variant:i<1000?'a':'b', how:'F', ts:now-day, ctx:'{}', ver:null, value:0,
        conv:Number(i%1000 < (event==='buy' ? (i<1000?100:250) : (i<1000?5:80))) }));
    } };
    const { policy, report, meta } = await trainSite(store,'test',now,{source});
    expect(report.pages.home.slots.hero.arms[1].label).toBe('guarded');
    expect(plan(report,c,meta,now).some(r=>r.type==='promote')).toBe(false);
    expect(policy.pages.home.slots.hero.off).toContain('b');
    expect(decide(policy,'home',{},'v','s',{'home.hero':{v:'b',h:'F'}}).a['home.hero'].v).toBe('a');
    expect((await runAutopilot(store,'test',now,true)).applied).toHaveLength(0);
  });

  it('restores a regressed default only on enough post-promotion randomised evidence', () => {
    const arms = [{variant:'a',markupDefault:true,recent:{n:[500,500],pBetter:0.999}}, {variant:'b',default:true}];
    const report = {pages:{home:{slots:{hero:{arms}}}}};
    const c = {...config,autopilot:{rollback:true}};
    expect(plan(report,c,{},now)[0]).toMatchObject({auto:true,variant:'a',type:'promote'});
    arms[0].recent!.n[0]=50;
    expect(plan(report,c,{},now).some(r=>r.auto)).toBe(false);
  });

  it('scopes site keys and prevents configuration of privileged sources', async () => {
    const { app } = await setup();
    const headers = {authorization:'Bearer limited'};
    expect((await app.request('/v1/sites/test/show',{headers})).status).toBe(200);
    expect((await app.request('/v1/sites/other/show',{headers})).status).toBe(401);
    expect((await app.request('/dash/other?key=limited')).status).toBe(401);
    expect((await app.request('/v1/sites/test',{headers,method:'PUT',body:JSON.stringify({...config,source:{type:'posthog',host:'https://example.com',project_id:1}})})).status).toBe(403);
  });

  it('deduplicates a payment across signed events and accepts out-of-order partial refunds', async () => {
    const { store, app, secret } = await setup();
    async function post(type:string, object:object) {
      const body = JSON.stringify({ id:crypto.randomUUID(), type, data:{object:{currency:'usd',...object}} });
      const ts = now/1000, sig = createHmac('sha256','secret').update(ts+'.'+body).digest('hex');
      const r = await app.request('/v1/sites/test/connectors/stripe',{method:'POST',headers:{'stripe-signature':'t='+ts+',v1='+sig},body});
      expect(r.status).toBe(200);
    }
    await post('charge.refunded',{payment_intent:'pi_1',amount_refunded:250});
    await post('checkout.session.completed',{payment_intent:'pi_1',client_reference_id:'v',amount_total:1000,payment_status:'paid'});
    await post('payment_intent.succeeded',{id:'pi_1',metadata:{sm_vid:'v'},amount_received:1000});
    await post('charge.refunded',{payment_intent:'pi_1',amount_refunded:50});
    expect(await store.sql.all('SELECT value FROM conversions')).toEqual([{value:7.5}]);
    await app.request('/v1/sites/test/events',{method:'POST',headers:{authorization:'Bearer '+secret},
      body:JSON.stringify({events:[{vid:'v',event:'profit',value:65,cost:41}]})});
    expect(await store.sql.all("SELECT value FROM conversions WHERE event='profit'")).toEqual([{value:24}]);
  });
});

it('keeps visitors outside a gated slot out of every comparison', () => {
  const p = compilePolicy({ ...config, holdout:0.3 });
  p.pages.home.slots.hero.only = { device:'mobile' };
  for (let i=0; i<200; i++)
    expect(decide(p,'home',{device:'desktop'},String(i),'x').a['home.hero'].h).toBe('D');
});

it('publishes a rollback with post-promotion fixed evidence through scheduled training', async () => {
  const { store } = await setup({ ...config, autopilot:{rollback:true} });
  const { policy } = await applyAct(store,'test',{action:'promote',page:'home',slot:'hero',variant:'b'},now);
  const rows = Array.from({length:1600},(_,i) => {
    const vid = String(i);
    const choice = decide(policy,'home',{},vid,'x').a['home.hero'];
    return { vid, visit:'x', page:'home', slot:'hero', how:choice.h, variant:choice.v, ctx:'{}', pv:policy.version, ts:now+5000 };
  });
  await store.addExposures('test',rows);
  await store.addConversions('test',rows.filter((x,i)=>i%10 < (x.variant==='a'?4:1)).map(x=>({
    id:x.vid, vid:x.vid, event:'buy', ts:x.ts+100, value:1, src:'server',
  })));
  await trainAll(store,now+2*3600e3);
  const published = JSON.parse((await store.site('test'))!.policy);
  expect(published.pages.home.slots.hero.d).toBeUndefined();
  expect((await store.publications('test'))[0]).toMatchObject({actor:'autopilot',reason:'promote home.hero.a (autopilot)'});
});

it('counts funnel steps in order once per visit and compares crossed experiments by source', async () => {
  const slot = {variants:['a','b'],fixed_share:1};
  const { store } = await setup({...config,funnel:['cart','buy'],pages:{home:{routes:['/'],slots:{hero:slot,cta:slot}}}});
  const visits = Array.from({length:800},(_,i) => ({vid:String(i),visit:'v',page:'home',pv:2,ts:now,how:'F',ctx:JSON.stringify({source:i<400?'direct':'email'})}));
  await store.addExposures('test',visits.flatMap((x,i) => [
    {...x,slot:'hero',variant:i%2?'b':'a'}, {...x,slot:'cta',variant:i%4<2?'a':'b'},
  ]));
  await store.addConversions('test',visits.flatMap(({vid},i) => [
    {vid,id:vid+'c',src:'server' as const,event:'cart',ts:now+200,value:null},
    ...(i%4===3 ? [{vid,id:vid+'b',src:'server' as const,event:'buy',ts:now+(i<400?100:300),value:10}] : []),
  ]));
  const page = (await trainSite(store,'test',now+7200e3)).report.pages.home;
  expect(page.funnel).toEqual({started:800,steps:[{event:'cart',n:800,lost:0},{event:'buy',n:100,lost:700}]});
  expect(page.interactions[0].points).toBe(1);
  expect(page.adjusted[0]).toMatchObject({sources:2,points:0.5});
});

it('reports unmatched receipts and respects both direct and account attribution', async () => {
  const { app, store } = await setup({...config, objective:{events:'buy',value:true,window:'1h'}});
  await store.addExposures('test',[{vid:'v',visit:'s',page:'home',slot:'hero',variant:'a',how:'B',ctx:'{}',pv:2,ts:now-1000}]);
  await store.identify('test','v','account',now);
  await store.addConversions('test',['v','other','unlinked'].map((vid,i)=>({
    id:vid,vid,src:'server',event:'buy',value:10+i,ts:now,account:i===1?'account':null,
  })));
  const r = await app.request('/v1/sites/test/report',{headers});
  expect((await r.json()).pages.home.attribution).toEqual({receipts:3,unmatched:1,unmatchedValue:12});
});

it('keeps distinct mapped milestones without double-counting a pre-upgrade Stripe receipt', async () => {
  const { store } = await setup();
  const { settle } = await import('../packages/server/src/settle.ts');
  const old = {id:'stripe:evt_old',vid:'v',ts:now,event:'buy',value:23,src:'server' as const};
  await store.addConversions('test',[old]);
  await settle(store,'test','pi_a','usd',0,old,'evt_old');
  await settle(store,'test','pi_a','usd',0,{...old,event:'checkout'},'evt_other');
  await settle(store,'test','pi_a','usd',5);
  expect(await store.sql.all('SELECT event,value FROM conversions ORDER BY event')).toEqual([
    {event:'buy',value:18},{event:'checkout',value:null},
  ]);
});
