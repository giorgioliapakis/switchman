#!/usr/bin/env node
/**
 * `npm create switchman [site]`: sets up Switchman in the current project.
 * Runs `switchman setup` from @switchman/cli, then tells you how to add the CLI to the project.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const pkgPath = require.resolve('@switchman/cli/package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
const bin = join(dirname(pkgPath), typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.switchman);

const r = spawnSync(process.execPath, [...(bin.endsWith('.ts') ? ['--import', import.meta.resolve('tsx')] : []), bin, 'setup', ...process.argv.slice(2)], { stdio: 'inherit' });
if (r.status === 0 && !process.argv.includes('--json')) {
  console.log('\nNext: add the CLI to this project so `npx switchman` works here:\n\n  npm install --save-dev @switchman/cli\n');
}
process.exit(r.status ?? 1);
