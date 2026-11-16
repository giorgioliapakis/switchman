/** Cloudflare Workers deployment of the collector (D1 + cron-triggered training). */
import { createApp, trainAll } from './app.ts';
import { Store } from './store.ts';
import { d1 } from './d1.ts';
// wrangler: [[rules]] type = "Text" globs = ["**/*.min.js"]
import runtimeJs from '../../runtime/dist/sm.min.js';

let app: ReturnType<typeof createApp> | undefined;
let migrated = false;

export default {
  async fetch(req: Request, env: any, ctx: any) {
    const store = new Store(d1(env.DB));
    if (!migrated) { await store.migrate(); migrated = true; }
    app ||= createApp({ store, adminKey: env.SWITCHMAN_ADMIN_KEY, runtimeJs, publicUrl: env.SWITCHMAN_PUBLIC_URL, env });
    return app.fetch(req, env, ctx);
  },
  async scheduled(_e: unknown, env: any) {
    await trainAll(new Store(d1(env.DB)), Date.now(), env);
  },
};
