import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runtimeJs, sample, starter } from '../../packages/cli/src/setup.ts';
import { verify } from '../../packages/cli/src/verify.ts';
import { createApp, Store } from '../../packages/server/src/index.ts';
import { sqlite } from '../../packages/server/src/sqlite.ts';

test('verification accepts a localhost config for the IPv4 sample and keeps writes isolated', async () => {
  const store = new Store(sqlite());
  await store.migrate();
  let html = '', script = '', writes = 0;
  const server = createServer((req, res) => {
    if (req.method !== 'GET') writes++;
    const js = req.url === '/v1/s/check.js';
    res.setHeader('content-type', js ? 'application/javascript' : 'text/html');
    res.end(js ? script : html);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const origin = 'http://127.0.0.1:' + port;
    const config = starter('check', origin);
    config.pages.home.routes = ['/landing/[slug]'];
    const app = createApp({ store, runtimeJs: runtimeJs(), adminKey: 'test', publicUrl: origin });
    const response = await app.request('/v1/sites/check', {
      method: 'PUT', headers: { authorization: 'Bearer test' }, body: JSON.stringify(config),
    });
    expect(response.ok).toBe(true);
    html = sample(config, 'home', origin);
    script = await (await app.request('/v1/s/check.js')).text();
    const result = await verify({ ...config, collector: 'http://localhost:' + port }, origin + '/landing/sample');
    expect(result).toMatchObject({ ok: true, page: 'home', event: 'signup', attributed: [{ slot: 'hero' }] });
    expect(writes).toBe(0);
  } finally {
    server.close();
  }
});
