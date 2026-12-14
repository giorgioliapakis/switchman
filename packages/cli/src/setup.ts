import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { validateConfig, type Config } from '@switchman/core';
import { snippet } from './html.ts';
import { ApiError, client } from './client.ts';

export const localOrigin = (port = '8787') => {
  if (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535) throw new Error('port must be 1024 to 65535');
  return 'http://127.0.0.1:' + Number(port);
};
const home = join(homedir(), '.switchman');
const localEnv = (origin: string) => join(home, 'local-' + new URL(origin).port + '.env');
export function adminKey(origin: string) {
  return process.env.SWITCHMAN_ADMIN_KEY || (/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(origin) && existsSync(localEnv(origin))
    ? readFileSync(localEnv(origin), 'utf8').trim().split('=')[1] : undefined);
}

export function starter(site: string, collector: string, event = 'signup'): Config {
  return {
    site, collector, objective: { events: [event], window: '24h' }, control: 0.1, explore: 0.05,
    pages: { home: { routes: ['/'], slots: { hero: {
      variants: ['default', 'challenger'], personalize_by: ['device'],
      variant_info: { challenger: { description: 'Describe the idea', hypothesis: 'Why it should win' } },
    } } } },
  };
}

export function runtimeJs() {
  return readFileSync(createRequire(import.meta.url).resolve('@switchman/runtime/dist/sm.min.js'), 'utf8');
}

export function sample(config: Config, page: string, origin: string) {
  const slots = Object.entries(config.pages[page].slots).map(([slot, s]) =>
    `<section data-sm-slot="${slot}">${s.variants.map((v, i) =>
      `<div data-sm-variant="${v}"${i ? ' hidden' : ''}>${v}</div>`).join('')}</section>`).join('');
  return `<!doctype html><html><head>${snippet(origin, config.site)}</head><body>${slots}</body></html>`;
}

export async function setup(path: string, config: Config, local: boolean) {
  const errors = validateConfig(config);
  if (errors.length) throw new Error(errors.join('\n'));
  const origin = config.collector!;
  if (new URL(origin).origin !== origin || !/^https?:/.test(origin)) throw new Error('collector must be an HTTP(S) origin');
  if (new URL(origin).protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname)) {
    throw new Error('use HTTPS for a hosted collector');
  }
  if (local) {
    mkdirSync(home, { mode: 0o700, recursive: true });
    if (!adminKey(origin)) writeFileSync(localEnv(origin), 'SWITCHMAN_ADMIN_KEY=' + randomUUID() + '\n', { mode: 0o600, flag: 'wx' });
  }
  const first = Object.keys(config.pages)[0];
  const samplePath = config.pages[first].routes[0].replace(/\[[^\]]+\]|\*/g, 'sample');
  const key = adminKey(origin);
  if (!key) throw new Error('set SWITCHMAN_ADMIN_KEY for the hosted collector');
  const api = client({ collector: origin, site: config.site, adminKey: key });
  let close: (() => void) | undefined;
  try {
    if (local) {
      const { serve } = await import('@hono/node-server');
      const { createApp, Store, trainAll } = await import('@switchman/server');
      const { sqlite } = await import('@switchman/server/sqlite');
      const store = new Store(sqlite(join(home, 'local-' + new URL(origin).port + '.db')));
      await store.migrate();
      const app = createApp({ store, adminKey: key, runtimeJs: runtimeJs(), publicUrl: origin });
      app.get(samplePath, (c) => c.html(sample(config, first, origin)));
      const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: Number(new URL(origin).port) });
      const timer = setInterval(() => trainAll(store).catch(console.error), 3600e3);
      close = () => { clearInterval(timer); server.close(); };
      await new Promise<void>((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
      });
    }
    let version: number;
    try {
      version = (await api.show()).version;
      if (!local && !existsSync(path)) throw new Error('site already exists. Use the original config to avoid replacing live routing.');
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404 && (e.body as any)?.error === 'unknown site')) throw e;
      version = (await api.push(config)).version;
    }
    const policy = await api.policy();
    if (policy.site !== config.site) throw new Error('collector returned a different site');
    if (!existsSync(path)) writeFileSync(path, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
    return { site: config.site, collector: origin, version, local, snippet: snippet(origin, config.site),
      next: local ? `Leave this running. Open ${origin}${samplePath} and run switchman verify ${origin}${samplePath} in another terminal.` : 'Install the snippet and run switchman verify <page URL>.' };
  } catch (e) {
    close?.();
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new Error('Port in use. Try setup --port 8788 or connect with --collector URL.');
    throw e;
  }
}
