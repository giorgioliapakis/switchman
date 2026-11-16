import { chromium } from '@playwright/test';
const b = await chromium.launch();
for (const [name, q] of [['demo-default', '?sm=hero:default,cta:default,proof:default'], ['demo-variant', '?sm=hero:autopilot,cta:free,proof:numbers']]) {
  const c = await b.newContext({ viewport: { width: 1100, height: 760 }, userAgent: 'Mozilla/5.0 (Macintosh) Chrome/130 Safari/537.36' });
  await c.addInitScript('window.__smAllowWebdriver = true');
  const p = await c.newPage();
  await p.goto('http://localhost:8790/' + q);
  await p.screenshot({ path: `.context/${name}.png` });
  await c.close();
}
await b.close();
