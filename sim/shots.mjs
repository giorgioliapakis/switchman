import { chromium } from '@playwright/test';
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1100, height: 900 } });
await p.goto('file://' + process.cwd() + '/.context/dashboard.html');
await p.screenshot({ path: '.context/dashboard.png', fullPage: true });
await b.close();
