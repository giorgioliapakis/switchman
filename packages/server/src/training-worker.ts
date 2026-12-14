import { parentPort, workerData } from 'node:worker_threads';
import { Store } from './store.ts';
import { sqlite } from './sqlite.ts';
import { trainSite } from './training.ts';
import { sourceFromConfig } from './sources/wire.ts';
import { scheduledTraining } from './scheduled-training.ts';

// The parent has migrated this file. Keep the connection and closed window cache across jobs.
const store = new Store(sqlite(workerData.path));
parentPort!.on('message', async ({ site, now }) => {
  try {
    if (site === undefined) {
      await scheduledTraining(store, now, process.env);
      parentPort!.postMessage({});
    } else {
      const row = await store.site(site);
      if (!row) throw new Error(`unknown site ${site}`);
      const source = sourceFromConfig(site, JSON.parse(row.config), process.env);
      parentPort!.postMessage({ result: await trainSite(store, site, now, { source }) });
    }
  } catch (e) {
    parentPort!.postMessage({ error: String(e) });
  }
});
