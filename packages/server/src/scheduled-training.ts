import { trainAll } from './app.ts';
import type { Store } from './store.ts';
import type { Env } from './sources/wire.ts';

export async function scheduledTraining(store: Store, now: number, env: Env) {
  await trainAll(store, now, env);
  if (env.SWITCHMAN_RETENTION_DAYS) {
    for (const site of await store.sites()) await store.prune(site, Number(env.SWITCHMAN_RETENTION_DAYS), now);
  }
}
