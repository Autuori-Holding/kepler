// Renders landing/src/og.png (1200x630) and desktop/docs/brand/kepler-banner.png (1280x400) from social.html.
// Needs playwright-core and a Chromium: PLAYWRIGHT_CORE=/path/to/playwright-core/index.mjs CHROMIUM=/usr/sbin/chromium node brand/render-social.mjs
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_CORE ?? 'playwright-core').href);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ['--no-sandbox', '--allow-file-access-from-files'] });
const jobs = [
  { out: '../landing/src/og.png', w: 1200, h: 630, v: { w: '1200px', h: '630px', gap: '56px', pad: '84px', mark: '400px', h1: '112px', tag: '40px', tw: '560px', m1: '22px', m2: '30px', sub: '19px' } },
  { out: '../desktop/docs/brand/kepler-banner.png', w: 1280, h: 400, v: { w: '1280px', h: '400px', gap: '48px', pad: '72px', mark: '260px', h1: '92px', tag: '34px', tw: '700px', m1: '16px', m2: '22px', sub: '18px' } },
];
for (const j of jobs) {
  const page = await browser.newPage({ viewport: { width: j.w, height: j.h } });
  await page.goto(pathToFileURL(path.join(here, 'social.html')).href);
  await page.addStyleTag({ content: `:root{${Object.entries(j.v).map(([k, v]) => `--${k}:${v}`).join(';')}}` });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(here, j.out) });
  await page.close();
}
await browser.close();
