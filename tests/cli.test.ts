import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { holdBootstrap, inject, scan, snippet, stamp } from '../packages/cli/src/html.ts';

const cli = (args: string[], cwd: string) => {
  try {
    return { code: 0, out: execFileSync('npx', ['tsx', join(process.cwd(), 'packages/cli/src/index.ts'), ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }) };
  } catch (e: any) { return { code: e.status, out: e.stdout + e.stderr }; }
};

describe('markup helpers', () => {
  const html = `<html><head><title>t</title></head><body>
    <section data-sm-slot="hero"><div data-sm-variant="a">A</div><div data-sm-variant="b" hidden><img src="x.png"></div></section></body></html>`;
  it('scans slots, variants and eager images in hidden variants', () => {
    expect(scan(html)).toEqual([{ slot: 'hero', variants: [{ key: 'a', hidden: false, lazyIssues: 0 }, { key: 'b', hidden: true, lazyIssues: 1 }] }]);
  });
  it('stamps data-nosnippet on hidden variants only', () => {
    const s = stamp(html);
    expect(s).toContain('<div data-sm-variant="b" hidden data-nosnippet>');
    expect(s).toContain('<div data-sm-variant="a">');
    expect(stamp(s)).toBe(s);
  });
  it('injects first in <head>, replaces on rebuild, and survives $ patterns in inline JS', () => {
    const once = inject(html, snippet('https://c', 'acme'));
    expect(once).toMatch(/<head><!-- switchman --><style>/);
    const js = 'var a="$&$\'$`";</script>';
    const twice = inject(once, snippet('https://c', 'acme', js));
    expect(twice.match(/<!-- switchman -->/g)).toHaveLength(1);
    expect(twice).toContain('var a="$&$\'$`";<\\/script>');
  });
  it('generates block (default), hold and inline snippets', () => {
    expect(snippet('https://c', 'acme')).toBe(
      '<!-- switchman --><style>[data-sm-variant]:not([hidden]){display:contents}</style><script data-cfasync="false" src="https://c/v1/s/acme.js"></script><!-- /switchman -->');
    expect(snippet('https://c', 'acme', { mode: 'block' })).toBe(snippet('https://c', 'acme'));
    expect(snippet('https://c', 'acme', '')).toBe(snippet('https://c', 'acme'));
    const hold = snippet('https://c', 'acme', { mode: 'hold', waitMs: 750 });
    expect(hold).toContain('<script async src="https://c/v1/s/acme.js"></script>');
    expect(hold).toContain("s.id='sm-hold'");
    expect(hold).toContain('[data-sm-slot]{visibility:hidden}');
    expect(hold).toContain('w.__smLate=true}},750)');
    expect(snippet('https://c', 'acme', { mode: 'hold' })).toContain('},1000)');
    expect(holdBootstrap(1000).length).toBeLessThan(300);
    expect(snippet('https://c', 'acme', { mode: 'inline', inlineJs: 'x()' })).toContain('<script data-cfasync="false">x()</script>');
    expect(() => snippet('https://c', 'acme', { mode: 'inline' })).toThrow();
  });
});

describe('switchman CLI', () => {
  it('init → validate catches markup mistakes → build stamps pages', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sm-'));
    expect(cli(['init', 'acme'], dir).out).toContain('data-sm-slot="hero"');
    mkdirSync(join(dir, 'public'));
    writeFileSync(join(dir, 'public/index.html'), `<html><head></head><body><div data-sm-slot="hero">
      <div data-sm-variant="default">x</div><div data-sm-variant="challenger">y</div></div></body></html>`);
    const bad = cli(['validate', '--html', 'public'], dir);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('"hero:challenger" must carry the hidden attribute');
    writeFileSync(join(dir, 'public/index.html'), readFileSync(join(dir, 'public/index.html'), 'utf8').replace('"challenger">', '"challenger" hidden>'));
    expect(cli(['validate', '--html', 'public'], dir)).toMatchObject({ code: 0 });
    expect(cli(['build', 'public'], dir).out).toContain('stamped 1 page');
    const out = readFileSync(join(dir, 'public/index.html'), 'utf8');
    expect(out).toContain('src="http://127.0.0.1:8787/v1/s/acme.js"');
    expect(out).toContain('hidden data-nosnippet');
  }, 30_000);

  it('validates the demo config', () => {
    expect(cli(['validate', '-c', 'examples/demo/switchman.config.json', '--html', 'examples/demo'], process.cwd()).code).toBe(0);
  }, 30_000);
});
