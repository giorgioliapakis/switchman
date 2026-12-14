#!/usr/bin/env -S npx tsx
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { nodeTrainer } from './node-trainer.ts';
import { scheduledTraining } from './scheduled-training.ts';
import { createApp } from './app.ts';
import { Store } from './store.ts';
import { sqlite } from './sqlite.ts';

const env = process.env;
const port = Number(env.PORT || 8787);
if (env.NODE_ENV === 'production' && (!env.SWITCHMAN_ADMIN_KEY?.trim() || env.SWITCHMAN_ADMIN_KEY === 'dev-admin-key')) {
  throw new Error('Set SWITCHMAN_ADMIN_KEY to a private key in production');
}
const adminKey = env.SWITCHMAN_ADMIN_KEY || 'dev-admin-key';
if (!env.SWITCHMAN_ADMIN_KEY) console.warn('SWITCHMAN_ADMIN_KEY not set; using "dev-admin-key" (development only)');
const runtimeJs = readFileSync(createRequire(import.meta.url).resolve('@switchman/runtime/dist/sm.min.js'), 'utf8');

const path = env.SWITCHMAN_DB || 'switchman.db';
const store = new Store(sqlite(path));
await store.migrate();
const trainer = path === ':memory:' ? undefined : nodeTrainer(path);
const app = createApp({ store, train: trainer?.train, adminKey, runtimeJs, publicUrl: env.SWITCHMAN_PUBLIC_URL, env });
app.get('/ready', async (c) => {
  try {
    await store.sql.all('SELECT site FROM sites LIMIT 1');
    return c.json({ ok: true });
  } catch { return c.json({ ok: false }, 503); }
});
// Optional: serve a static site (the demo) from the same origin.
if (env.SWITCHMAN_STATIC) app.use('/*', serveStatic({ root: env.SWITCHMAN_STATIC }));

const every = Number(env.SWITCHMAN_TRAIN_MINUTES || 60);
let running = false;
setInterval(async () => {
  if (running) return;
  running = true;
  try {
    if (trainer) await trainer.scheduled(Date.now());
    else await scheduledTraining(store, Date.now(), env);
  } catch (e) { console.error('training failed', e); }
  finally { running = false; }
}, every * 60e3).unref();

serve({ fetch: app.fetch, port }, () => console.log(`switchman collector on http://localhost:${port} (training every ${every} min)`));
