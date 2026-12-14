import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const temp = mkdtempSync(join(tmpdir(), 'switchman-'));
const file = join(temp, '.env');
const project = 'smoke' + randomBytes(6).toString('hex');
const key = randomBytes(32).toString('hex');
const admin = randomBytes(32).toString('hex');
const env = { ...process.env, SWITCHMAN_ENV_FILE: file, SWITCHMAN_PORT: '0', SWITCHMAN_ADMIN_KEY: admin,
  SWITCHMAN_PUBLIC_URL: 'http://127.0.0.1' };
writeFileSync(file, 'SWITCHMAN_SITE_KEY__demo=' + key + '\n', { mode: 0o600 });
const compose = (...args) => execFileSync('docker', ['compose', '--env-file', file, '-p', project, ...args], { env, encoding: 'utf8' });
async function start() {
  compose('up', '--build', '--force-recreate', '-d');
  const origin = 'http://' + compose('port', 'collector', '8787').trim();
  for (let i = 0; i < 50; i++) {
    if ((await fetch(origin + '/ready').catch(() => null))?.ok) return origin;
    await sleep(200);
  }
  throw new Error('collector failed readiness');
}

try {
  const origin = await start();
  const config = { site: 'demo', objective: { events: 'signup' }, pages: { home: { routes: ['/'], slots: { hero: { variants: ['a','b'] } } } } };
  const headers = { authorization: 'Bearer ' + key };
  const push = await fetch(origin + '/v1/sites/demo', { method: 'PUT', headers: { authorization: 'Bearer ' + admin }, body: JSON.stringify(config) });
  assert.equal(push.status, 200);
  assert.equal((await fetch(origin + '/v1/sites/other/report', { headers })).status, 401);
  assert.equal((await fetch(origin + '/v1/e', { method: 'POST', body: JSON.stringify({
    s: 'demo', vid: 'v', vis: '1', ev: [{ t:'x', page:'home', slot:'hero', v:'b', h:'B' }],
  }) })).status, 204);
  compose('exec', '-T', 'collector', 'node', '-e', `
    const { DatabaseSync, backup } = require('node:sqlite');
    backup(new DatabaseSync(process.env.SWITCHMAN_DB), '/data/snapshot.db').then(() => {
      const snapshot = new DatabaseSync('/data/snapshot.db', { readOnly: true });
      if (snapshot.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
          snapshot.prepare('SELECT COUNT(*) AS n FROM exposures').get().n !== 1) process.exit(1);
    });
  `);
  const restarted = await start();
  const report = await fetch(restarted + '/v1/sites/demo/report', { headers: { authorization: 'Bearer ' + admin } });
  assert.equal(report.status, 200);
  assert.equal((await report.json()).totals.exposures, 1);
  assert.equal((await fetch(restarted + '/v1/sites/demo/train', { method: 'POST', headers })).status, 200);
  console.log('Passed readiness, site key isolation, live backup integrity, persistence after recreation and training.');
} catch (error) {
  console.error(compose('logs', 'collector'));
  throw error;
} finally {
  compose('down', '--volumes', '--rmi', 'local');
  rmSync(temp, { recursive: true });
}
