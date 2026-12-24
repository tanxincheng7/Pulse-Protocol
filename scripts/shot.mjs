// Dev helper: capture a single screenshot of the built dist/index.html under a given URL query.
// Usage: node scripts/shot.mjs "<query-or-hash>" <out.png> [waitMs]
//   e.g. node scripts/shot.mjs "?show=render&shot=1&q=high" verify-out/hero.png 400
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist', 'index.html');
const [, , query = '?shot=1', outName = 'shot.png', waitMs = '300'] = process.argv;

const EXE = [
  process.env.CHROME_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].filter(Boolean).find((p) => fs.existsSync(p));

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(fs.readFileSync(DIST));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch({
  executablePath: EXE,
  headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--mute-audio'],
});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const logs = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') logs.push(`[${m.type()}] ${m.text()}`); });
page.on('pageerror', (e) => logs.push('[pageerror] ' + e.message));
const t0 = Date.now();
await page.goto(base + query, { waitUntil: 'domcontentloaded' });
try {
  await page.waitForFunction('window.__ready === true || window.__fatal !== null', null, { timeout: 90000 });
} catch { logs.push('TIMEOUT waiting for __ready'); }
await new Promise((r) => setTimeout(r, Number(waitMs)));
const info = await page.evaluate(() => ({
  ready: window.__ready, readyFrame: window.__readyFrame, frames: window.__frames, fatal: window.__fatal,
  errors: (window.__errors || []).map((e) => `${e.kind}: ${String(e.message).slice(0, 600)}${e.detail ? ' || ' + String(e.detail).slice(0, 800) : ''}`),
  stats: typeof window.__stats === 'function' ? window.__stats() : null,
}));
const outPath = path.resolve(ROOT, outName);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
await page.screenshot({ path: outPath });
console.log(`saved ${outPath}  (${Date.now() - t0}ms)`);
console.log(JSON.stringify(info, null, 2));
if (logs.length) console.log('--- console ---\n' + logs.slice(0, 20).join('\n'));
await browser.close();
server.close();
