/** Cloudflare Workers deployment of the collector (D1 + cron-triggered training). */
import { scheduledTraining } from './scheduled-training.ts';
import { createApp } from './app.ts';
import { Store } from './store.ts';
import { d1 } from './d1.ts';
// wrangler: [[rules]] type = "Text" globs = ["**/*.min.js"]
import runtimeJs from '../../runtime/dist/sm.min.js';

let app: ReturnType<typeof createApp> | undefined;
let ready: Promise<Store> | undefined;
function storage(env: any) {
  ready ??= (async () => {
    const store = new Store(d1(env.DB));
    await store.migrate();
    return store;
  })().catch((error) => { ready = undefined; throw error; });
  return ready;
}

export default {
  async fetch(req: Request, env: any, ctx: any) {
    if (!env.SWITCHMAN_ADMIN_KEY?.trim() || env.SWITCHMAN_ADMIN_KEY === 'dev-admin-key') {
      return new Response('Set SWITCHMAN_ADMIN_KEY', { status: 503 });
    }
    const store = await storage(env);
    app ||= createApp({ store, adminKey: env.SWITCHMAN_ADMIN_KEY, runtimeJs, publicUrl: env.SWITCHMAN_PUBLIC_URL, env });
    return app.fetch(req, env, ctx);
  },
  async scheduled(_e: unknown, env: any) {
    await scheduledTraining(await storage(env), Date.now(), env);
  },
};
