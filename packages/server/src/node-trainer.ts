import { Worker } from 'node:worker_threads';
import type { trainSite } from './training.ts';

type Result = Awaited<ReturnType<typeof trainSite>>;

function workerUrl() {
  if (import.meta.url.endsWith('.js')) return new URL('./training-worker.js', import.meta.url);
  // Workspace sources require tsx. Published workers load plain bundled ESM.
  const loader = import.meta.resolve('tsx/esm/api');
  const code = `import { tsImport } from '${loader}'; await tsImport('./training-worker.ts', ${JSON.stringify(import.meta.url)});`;
  return new URL('data:text/javascript,' + encodeURIComponent(code));
}

export function nodeTrainer(path: string) {
  let worker: Worker | undefined;
  let queue = Promise.resolve();
  let pending: { resolve: (value: Result) => void; reject: (reason: Error) => void } | undefined;

  function start() {
    const thread = new Worker(workerUrl(), { workerData: { path } });
    thread.on('message', ({ result, error }) => {
      if (error) pending?.reject(new Error(error));
      else pending?.resolve(result);
      pending = undefined;
    });
    let failure: Error | undefined;
    thread.on('error', (e) => { failure = e instanceof Error ? e : new Error(String(e)); });
    thread.on('exit', (code) => {
      pending?.reject(failure ?? new Error(`training worker exited with code ${code}`));
      worker = pending = undefined;
    });
    return thread;
  }
  function request(now: number, site?: string) {
    const job = queue.then(() => new Promise<Result>((resolve, reject) => {
      worker ??= start();
      pending = { resolve, reject };
      worker.postMessage({ site, now });
    }));
    queue = job.then(() => {}, () => {});
    return job;
  }
  return {
    train: (site: string, now: number) => request(now, site),
    scheduled: async (now: number) => { await request(now); },
    close: () => worker?.terminate(),
  };
}
