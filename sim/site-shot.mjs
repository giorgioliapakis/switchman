import { chromium } from '@playwright/test';
const b = await chromium.launch();
for (const [w, h, name, wait] of [[1280, 900, 'site-desktop', 9000], [390, 844, 'site-mobile', 4000]]) {
  const p = await b.newPage({ viewport: { width: w, height: h } });
  const errs = []; p.on('pageerror', (e) => errs.push(String(e)));
  await p.goto('file://' + process.cwd() + '/site/index.html');
  await p.click('#fast'); await p.waitForTimeout(wait);
  await p.screenshot({ path: `.context/${name}.png`, fullPage: name === 'site-mobile' ? false : false });
  await p.screenshot({ path: `.context/${name}-full.png`, fullPage: true });
  console.log(name, errs);
}
await b.close();
