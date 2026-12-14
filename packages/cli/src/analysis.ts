import { decide, decodeAssign, matches, opportunities, segKey, type Ctx, type Horizon, type Policy } from '@switchman/core';

const reasons = {
  H: 'Permanent original holdout', C: 'Control holdout', F: 'Fixed visitor split', E: 'Uniform exploration',
  B: 'Learned allocation', U: 'Uniform cold start', D: 'Ineligible, unmeasured default',
};

function checkContext(context: Ctx) {
  if (!context || typeof context !== 'object' || Array.isArray(context) || Object.values(context).some((v) => typeof v !== 'string')) {
    throw new Error('context must be a JSON object of string dimensions');
  }
}

export function explain(policy: Policy, page: string, vid: string, visit: string, context: Ctx = {}, cookie = '') {
  if (!Object.hasOwn(policy.pages, page)) throw new Error(`unknown page ${page}`);
  if (!vid || !visit) throw new Error('supply both --vid and --visit');
  checkContext(context);
  const prior = decodeAssign(decodeURIComponent(cookie));
  const decision = decide(policy, page, context, vid, visit, prior);
  const slots = Object.entries(policy.pages[page].slots).map(([slot, s]) => {
    const key = page + '.' + slot;
    const choice = decision.a[key];
    if (policy.off) return { slot, variant: s.variants[0], reason: 'Kill switch, markup default' };
    const pinned = choice === prior[key];
    const segment = segKey(s.by, context);
    const eligible = matches(s.only, context, policy.audiences);
    const variants = s.variants.filter((v) => eligible && !s.off?.includes(v) &&
      (v === (s.d || s.variants[0]) || matches(s.rules?.[v], context, policy.audiences)));
    return {
      slot, variant: choice.v, how: choice.h, reason: reasons[choice.h], pinned,
      eligible, variants, disabled: s.off ?? [],
      segment: choice.h === 'B' && !pinned ? (s.alloc?.[segment] ? segment : '*') : undefined,
    };
  });
  return { page, version: policy.version, off: !!policy.off, control: !policy.off && decision.control, slots };
}

export function simulate(policy: Policy, report: Parameters<typeof opportunities>[0], page: string, slot: string, horizon: Horizon, context: Ctx = {}) {
  checkContext(context);
  const opportunity = opportunities(report, horizon).find((x) => x.page === page && x.slot === slot);
  if (!opportunity || !Object.hasOwn(policy.pages[page]?.slots ?? {}, slot)) throw new Error(`unknown slot ${page}/${slot}`);
  const samples = 10000;
  const counts = new Map<string, number>();
  if (!policy.off) for (let i = 0; i < samples; i++) {
    const a = decide(policy, page, context, 'visitor' + i, 'visit' + i).a[page + '.' + slot];
    const key = a.h + '.' + a.v;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const allocation = Array.from(counts, ([key, n]) => {
    const [how, variant] = key.split('.');
    return { how, variant, n, share: n / samples };
  });
  return {
    ...opportunity, version: policy.version, off: !!policy.off, samples: policy.off ? 0 : samples, allocation,
    assumptions: 'Synthetic fresh visitors at current policy and supplied context. Traffic plan uses historical pooled conversion rate and equal random splits. No revenue prediction.',
  };
}
