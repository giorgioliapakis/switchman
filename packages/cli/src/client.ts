/** Typed access to a collector's admin API (shared by the CLI and the MCP server). */
export interface ClientOptions { collector: string; adminKey: string; site: string; actor?: string; fetch?: typeof fetch }

export class ApiError extends Error { constructor(readonly status: number, readonly body: unknown) { super(`${status} ${JSON.stringify(body)}`); } }

export function client(o: ClientOptions) {
  const f = o.fetch || fetch;
  const base = o.collector.replace(/\/$/, '');
  async function call(path: string, init: RequestInit = {}) {
    const r = await f(base + path, {
      ...init,
      headers: { authorization: `Bearer ${o.adminKey}`, 'content-type': 'application/json', 'x-switchman-actor': o.actor || 'cli', ...(init.headers || {}) },
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new ApiError(r.status, body);
    return body as any;
  }
  const s = `/v1/sites/${o.site}`;
  const post = (p: string, body?: unknown) => call(s + p, { method: 'POST', body: JSON.stringify(body ?? {}) });
  return {
    policy: async () => {
      const r = await f(base + '/v1/w/' + o.site, { cache: 'no-store' });
      if (!r.ok) throw new ApiError(r.status, await r.json().catch(() => ({})));
      return r.json();
    },
    push: (config: unknown) => call(s, { method: 'PUT', body: JSON.stringify(config) }),
    versions: (v: Record<string, string>) => call(s + '/versions', { method: 'PUT', body: JSON.stringify(v) }),
    train: () => post('/train'),
    report: () => call(s + '/report'),
    show: () => call(s + '/show'),
    plan: () => call(s + '/plan'),
    doctor: () => call(s + '/doctor'),
    pulse: () => call(s + '/pulse'),
    history: () => call(s + '/history'),
    learnings: () => call(s + '/learnings'),
    act: (a: { action: string; page?: string; slot?: string; variant?: string; version?: number; note?: string }) => post('/act', a),
    autopilot: () => post('/autopilot'),
    kill: (off: boolean) => post('/kill', { off }),
    gap: (g: { event: string; from: string; to: string; reason?: string }) => post('/gaps', g),
  };
}
export type Client = ReturnType<typeof client>;

/** "home/hero:b" -> { page, slot, variant } */
export function parseAddress(a: string): { page: string; slot: string; variant?: string } {
  const m = /^([\w-]+)\/([\w-]+)(?::([\w-]+))?$/.exec(a || '');
  if (!m) throw new Error(`expected page/slot or page/slot:variant, got "${a}"`);
  return { page: m[1], slot: m[2], variant: m[3] };
}
