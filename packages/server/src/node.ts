#!/usr/bin/env -S npx tsx
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createApp, trainAll } from './app.ts';
import { Store } from './store.ts';
import { sqlite } from './sqlite.ts';

const env = process.env;
const port = Number(env.PORT || 8787);
const adminKey = env.SWITCHMAN_ADMIN_KEY || 'dev-admin-key';
if (!env.SWITCHMAN_ADMIN_KEY) console.warn('SWITCHMAN_ADMIN_KEY not set; using "dev-admin-key" (development only)');
const runtimeJs = readFileSync(createRequire(import.meta.url).resolve('@switchman/runtime/dist/sm.min.js'), 'utf8');

const store = new Store(sqlite(env.SWITCHMAN_DB || 'switchman.db'));
await store.migrate();
const app = createApp({ store, adminKey, runtimeJs, publicUrl: env.SWITCHMAN_PUBLIC_URL, env });
// Optional: serve a static site (the demo) from the same origin.
if (env.SWITCHMAN_STATIC) app.use('/*', serveStatic({ root: env.SWITCHMAN_STATIC }));

const every = Number(env.SWITCHMAN_TRAIN_MINUTES || 60);
setInterval(() => trainAll(store, Date.now(), env).catch((e) => console.error('training failed', e)), every * 60e3).unref();

serve({ fetch: app.fetch, port }, () => console.log(`switchman collector on http://localhost:${port} (training every ${every} min)`));
