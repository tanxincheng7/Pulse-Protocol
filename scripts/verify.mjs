// Automated verification harness — Phase 1 hooks + single-file dist acceptance.
//
//   1. Builds dist/index.html via `npm run build` (skip with `-- --no-build`).
//   2. Static audit: scans src/**/*.js, index.html and the dist bundle for Base64 / data-URI asset smuggling
//      (data:image/, data:audio/, ;base64, ...), external resource references, and asset-file imports.
//   3. Serves ONLY the dist/ directory over a local HTTP server (src/ and node_modules/ are unreachable),
//      opens the real bundle in a headless Chromium (local Edge/Chrome via playwright-core) and monitors
//      every request / response / failure: zero external network requests, zero failed loads.
//   4. Drives every URL hook + global telemetry API, then runs the explicit dist smoke suite
//      (?shot=1, ?show=render&shot=1&q=high, ?bench=1&benchdur=3) and saves screenshots to verify-out/.
//
// Usage:  npm run verify                 (build + verify)
//         npm run verify -- --no-build   (reuse existing dist/index.html)
// Env:    CHROME_PATH — override the browser executable.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import * as THREE from 'three';
import { mulberry32 } from '../src/core/prng.js';
import { createGeoKit } from '../src/world/geo.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT, 'dist');
const DIST = path.join(DIST_DIR, 'index.html');
const OUT = path.join(ROOT, 'verify-out');
const VIEWPORT = { width: 1280, height: 720 };
const SKIP_BUILD = process.argv.slice(2).includes('--no-build');

// ————————————————————————————————————————————————————————————————
// Forbidden-content patterns (source AND bundle)
// ————————————————————————————————————————————————————————————————
// Base64 / data-URI smuggled assets.
const SMUGGLE_PATTERNS = [
  { label: 'data:image/', re: /data:image\//i },
  { label: 'data:audio/', re: /data:audio\//i },
  { label: 'data:video/', re: /data:video\//i },
  { label: 'data:font/', re: /data:font\//i },
  { label: 'data:application/{octet-stream,zip,pdf,wasm}', re: /data:application\/(?:octet-stream|zip|pdf|wasm)/i },
  { label: ';base64,', re: /;base64,/i },
];
// External resource references inside HTML markup / CSS.
const EXTERNAL_REF_PATTERNS = [
  { label: 'script src external', re: /<script\b[^>]*\bsrc\s*=\s*["'](?:https?:)?\/\//i },
  { label: 'link href external', re: /<link\b[^>]*\bhref\s*=\s*["'](?:https?:)?\/\//i },
  { label: 'css url() external', re: /url\(\s*["']?(?:https?:)?\/\//i },
  { label: '@import external', re: /@import\s+(?:url\()?\s*["']?(?:https?:)?\/\//i },
  { label: 'media/iframe src external', re: /<(?:img|audio|video|source|iframe)\b[^>]*\bsrc\s*=\s*["'](?:https?:)?\/\//i },
];
// Asset-file imports / fetches in JS source.
const SOURCE_ASSET_IMPORT_PATTERNS = [
  { label: 'import asset file', re: /(?:from\s*|import\s*\(\s*|new\s+URL\s*\(\s*)["'][^"']+\.(?:glb|gltf|fbx|obj|png|jpe?g|webp|gif|bmp|svg|mp3|ogg|wav|flac|m4a|ttf|otf|woff2?|hdr|exr|ktx2?|bin)["']/i },
  { label: 'fetch/XHR asset file', re: /(?:fetch|XMLHttpRequest|\.open)\s*\(\s*["'][^"']+\.(?:glb|gltf|png|jpe?g|webp|mp3|ogg|wav|ttf|woff2?|hdr|exr)["']/i },
];
// Benign URL constants inside vendored Three.js (XML namespaces — never fetched).
const NS_URL_WHITELIST = /^http:\/\/www\.w3\.org\//;

// ————————————————————————————————————————————————————————————————
// Result collection
// ————————————————————————————————————————————————————————————————
const results = [];
let currentCase = '';
function check(name, cond, detail = '') {
  results.push({ case: currentCase, name, ok: !!cond, detail: String(detail ?? '') });
  const mark = cond ? '  PASS' : '  FAIL';
  console.log(`${mark}  ${name}${detail !== '' && !cond ? `  → ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function walk(dir, filter, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, filter, out);
    else if (filter(p)) out.push(p);
  }
  return out;
}

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return null;
}

// ————————————————————————————————————————————————————————————————
// Static audit — source + bundle content scan
// ————————————————————————————————————————————————————————————————
function staticAudit() {
  currentCase = 'static-audit';
  console.log('\n=== static-audit — source + dist bundle content scan ===');

  const srcJs = walk(path.join(ROOT, 'src'), (p) => p.endsWith('.js'));
  const indexHtml = path.join(ROOT, 'index.html');
  const sourceFiles = [...srcJs, indexHtml];
  const bundleFiles = [DIST];

  const smuggle = [];
  const externalRefs = [];
  const scanContent = (files, checkExternal) => {
    for (const f of files) {
      const txt = fs.readFileSync(f, 'utf8');
      const rel = path.relative(ROOT, f);
      for (const p of SMUGGLE_PATTERNS) {
        const m = p.re.exec(txt);
        if (m) smuggle.push({ file: rel, pattern: p.label, sample: txt.slice(Math.max(0, m.index - 24), m.index + 48).replace(/\s+/g, ' ') });
      }
      if (checkExternal) {
        for (const p of EXTERNAL_REF_PATTERNS) {
          const m = p.re.exec(txt);
          if (m) externalRefs.push({ file: rel, pattern: p.label, sample: m[0].slice(0, 140) });
        }
      }
    }
  };
  scanContent(sourceFiles, true);
  scanContent(bundleFiles, true);

  const assetImports = [];
  for (const f of srcJs) {
    const txt = fs.readFileSync(f, 'utf8');
    for (const p of SOURCE_ASSET_IMPORT_PATTERNS) {
      const m = p.re.exec(txt);
      if (m) assetImports.push({ file: path.relative(ROOT, f), pattern: p.label, sample: m[0].slice(0, 140) });
    }
  }

  check(`no Base64/data-URI asset smuggling in source (${sourceFiles.length} files) + dist bundle`, smuggle.length === 0, JSON.stringify(smuggle).slice(0, 700));
  check('no external resource references (script/link/css/url/media/iframe) in source + bundle', externalRefs.length === 0, JSON.stringify(externalRefs).slice(0, 700));
  check('no asset-file imports (glb/gltf/png/mp3/font/...) in src/**/*.js', assetImports.length === 0, JSON.stringify(assetImports).slice(0, 700));

  // Bundle URL audit: only XML-namespace constants from vendored Three.js are tolerated.
  const bundleTxt = fs.readFileSync(DIST, 'utf8');
  const urls = [...new Set(bundleTxt.match(/https?:\/\/[a-zA-Z0-9./_-]+/g) || [])];
  const nsUrls = urls.filter((u) => NS_URL_WHITELIST.test(u));
  const otherUrls = urls.filter((u) => !NS_URL_WHITELIST.test(u));
  check('bundle contains no non-namespace http(s) URLs', otherUrls.length === 0, JSON.stringify(otherUrls).slice(0, 400));
  console.log(`  info  namespace URL constants kept by Three.js (never fetched): ${nsUrls.join(', ') || 'none'}`);

  // ——— Phase 2 invariants: no EffectComposer / UnrealBloomPass, no clearDepth(), depthRange trick present ———
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:])\/\/.*$/gm, '$1');
  const forbidden = [
    { label: 'new EffectComposer', re: /new\s+(?:[A-Za-z_$][\w$]*\.)?EffectComposer\b/ },
    { label: 'UnrealBloomPass', re: /\bUnrealBloomPass\b/ },
    { label: '.clearDepth( )', re: /\.clearDepth\s*\(/ },
    { label: 'postprocessing import', re: /from\s+['"][^'"]*postprocessing/ },
  ];
  const p2Violations = [];
  let depthRangeUses = 0;
  for (const f of walk(path.join(ROOT, 'src', 'render'), (x) => x.endsWith('.js'))) {
    const code = stripComments(fs.readFileSync(f, 'utf8'));
    for (const p of forbidden) {
      const m = p.re.exec(code);
      if (m) p2Violations.push({ file: path.relative(ROOT, f), pattern: p.label, sample: m[0] });
    }
    if (/\.depthRange\s*\(\s*0(\.0)?\s*,\s*0\.05\s*\)/.test(code)) depthRangeUses++;
  }
  check('Phase-2 invariants: no EffectComposer / UnrealBloomPass / clearDepth() in src/render', p2Violations.length === 0, JSON.stringify(p2Violations).slice(0, 500));
  check('viewmodel depth trick present: gl.depthRange(0, 0.05) in src/render', depthRangeUses >= 1, `found ${depthRangeUses}`);
  // ——— Phase 8 invariants: Pass-5 viewmodel ghost mask (raw view-depth <= 0.0505), golden-dusk sky + warm key light ———
  const postSrc8 = fs.readFileSync(path.join(ROOT, 'src', 'render', 'post.js'), 'utf8');
  const skySrc8 = fs.readFileSync(path.join(ROOT, 'src', 'render', 'sky.js'), 'utf8');
  const flowSrc8 = fs.readFileSync(path.join(ROOT, 'src', 'core', 'tables', 'flow-config.js'), 'utf8');
  check('[p8] Pass-5 motion blur masks viewmodel pixels (raw <= 0.0505 + pre-blur rd <= 0.0505) → zero weapon/rail ghosting', /raw\s*<=\s*0\.0505/.test(postSrc8) && /rd\s*<=\s*0\.0505/.test(postSrc8) && /MOTION_FS/.test(postSrc8) && /uPrevViewProj/.test(postSrc8));
  check('[p8][p10] storm-dusk sky shader: blue-slate storm deck (#1e2a38→#384656 linear), narrow ember horizon, veiled small sun disk, low warm key #ffbe7a', /horSun/.test(skySrc8) && /horFar/.test(skySrc8) && /cloudLit/.test(skySrc8) && /cloudDark/.test(skySrc8) && /cloudMid/.test(skySrc8) && /disk/.test(skySrc8) && /0\.92,\s*0\.38,\s*0\.12/.test(skySrc8) && /0\.016,\s*0\.024,\s*0\.037/.test(skySrc8) && /sunColor:\s*'#ffbe7a'/.test(flowSrc8) && /sunDir:\s*Object\.freeze\(\[-0\.676,\s*0\.198,\s*0\.676\]\)/.test(flowSrc8));
  check('[p8][p10] bounded volumetric shafts: forward-scatter HG(0.70/0.22) clamped to 1.35× (no giant sun halo/bulb), restrained golden in-scatter ×0.62, σout 0.0022; storm-dusk split tone cools shadows / warms highlights', /slHG\(cosT,\s*0\.70\)/.test(postSrc8) && /phase = min\(phase, 1\.35\)/.test(postSrc8) && /uSunColor\s*\*\s*0\.62/.test(postSrc8) && /uSigmaOut:\s*\{\s*value:\s*0\.0022/.test(postSrc8) && /0\.90,\s*0\.97,\s*1\.09/.test(postSrc8));

  // ——— Phase 3 invariants: zero external fonts, no network APIs in src, GPU MRT baker markers ———
  const fontNetPatterns = [
    { label: 'document.fonts', re: /\bdocument\.fonts\b/ },
    { label: 'new FontFace', re: /\bnew\s+FontFace\b/ },
    { label: '@font-face', re: /@font-face\b/i },
    { label: 'remote font url', re: /fonts\.(googleapis|gstatic)\.com|\.woff2?\b/i },
    { label: 'fetch()', re: /\bfetch\s*\(/ },
    { label: 'XMLHttpRequest', re: /\bXMLHttpRequest\b/ },
    { label: 'WebSocket', re: /\bnew\s+WebSocket\b/ },
  ];
  const fontNet = [];
  for (const f of srcJs) {
    const code = stripComments(fs.readFileSync(f, 'utf8'));
    for (const p of fontNetPatterns) {
      const m = p.re.exec(code);
      if (m) fontNet.push({ file: path.relative(ROOT, f), pattern: p.label, sample: m[0] });
    }
  }
  check('Phase-3 invariants: no document.fonts / FontFace / @font-face / remote fonts / fetch / XHR / WebSocket in src', fontNet.length === 0, JSON.stringify(fontNet).slice(0, 500));
  const decalSrc = fs.readFileSync(path.join(ROOT, 'src', 'mats', 'decals.js'), 'utf8');
  check('decals use the local industrial font stack (Impact / Arial Narrow / Helvetica Neue / Arial)', decalSrc.includes('Impact') && decalSrc.includes('Arial Narrow') && decalSrc.includes('Helvetica Neue'));
  check('[p11] decals: no canvas pre-fill (no grey card film), 2 px straight-alpha ink bleed on upload (DataTexture), matte paint (roughness 1 / metalness 0 / envMapIntensity 0), alphaTest 0.08 + polygonOffset -2/-2', !/0\.012/.test(decalSrc) && /const BLEED_PX = 2;/.test(decalSrc) && /new T\.DataTexture\(/.test(decalSrc) && /roughness:\s*1\.0/.test(decalSrc) && /metalness:\s*0\.0/.test(decalSrc) && /envMapIntensity:\s*0\.0/.test(decalSrc) && /alphaTest:\s*0\.08/.test(decalSrc) && decalSrc.includes('depthWrite: false') && decalSrc.includes('polygonOffsetFactor: -2') && decalSrc.includes('polygonOffsetUnits: -2'));
  const bakeSrc = fs.readFileSync(path.join(ROOT, 'src', 'mats', 'shaders.js'), 'utf8');
  check('GPU MRT baker present: o0/o1/o2 attachments, pcg3 periodic noise, 16-bit height decode (t.r + t.g / 255.0), paintDmg', bakeSrc.includes('layout(location = 0) out vec4 o0') && bakeSrc.includes('layout(location = 1) out vec4 o1') && bakeSrc.includes('layout(location = 2) out vec4 o2') && bakeSrc.includes('slPcg3f') && bakeSrc.includes('t.r + t.g / 255.0') && bakeSrc.includes('void paintDmg'));
  check('bake shader covers all 22 baked surf families + water helper (emissive is a direct material)', ['surf_paint', 'surf_concrete', 'surf_asphalt', 'surf_metal', 'surf_treadplate', 'surf_corrugated', 'surf_rust', 'surf_gunmetal', 'surf_polymer', 'surf_rubber', 'surf_fabric', 'surf_wood', 'surf_epoxy', 'surf_grating', 'surf_mesh', 'surf_ceramic', 'surf_copper', 'surf_glass', 'surf_tarp', 'surf_cable', 'surf_riprap', 'surf_water'].every((fn) => bakeSrc.includes(fn + '(vec2 uv)')));

  const distEntries = fs.readdirSync(DIST_DIR);
  check('dist/ contains exactly one file: index.html (single-file build)', distEntries.length === 1 && distEntries[0] === 'index.html', distEntries.join(','));
  console.log(`  info  dist/index.html ${(fs.statSync(DIST).size / 1024).toFixed(1)} KB, ${sourceFiles.length} source files scanned`);
}

// ————————————————————————————————————————————————————————————————
// Static server — ONLY dist/ is reachable. src/ and node_modules/ cannot be served.
// ————————————————————————————————————————————————————————————————
function startDistServer() {
  const state = { served: [], rejected: [] };
  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
  const server = http.createServer((req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(u.pathname);
      if (rel === '/' || rel === '') rel = '/index.html';
      const filePath = path.resolve(DIST_DIR, '.' + rel);
      const inDist = filePath === DIST_DIR || filePath.startsWith(DIST_DIR + path.sep);
      if (!inDist) {
        state.rejected.push({ path: u.pathname, why: 'outside dist' });
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('forbidden');
        return;
      }
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        state.rejected.push({ path: u.pathname, why: 'not in dist' });
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      const data = fs.readFileSync(filePath);
      state.served.push(u.pathname);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': data.length });
      res.end(data);
    } catch (err) {
      state.rejected.push({ path: req.url, why: 'error: ' + (err && err.message) });
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('error');
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state })));
}

// ————————————————————————————————————————————————————————————————
// Runtime network monitors (attached to every page)
// ————————————————————————————————————————————————————————————————
function attachNet(page) {
  const net = { requests: [], failed: [], bad: [] };
  page.on('request', (req) => net.requests.push({ url: req.url(), type: req.resourceType(), method: req.method() }));
  page.on('requestfailed', (req) => net.failed.push({ url: req.url(), err: (req.failure() && req.failure().errorText) || 'unknown' }));
  page.on('response', (res) => { if (res.status() >= 400) net.bad.push({ url: res.url(), status: res.status() }); });
  return net;
}

function assertNet(net, consoleErrors, origin) {
  const local = net.requests.filter((r) => r.url.startsWith(origin));
  const external = net.requests.filter((r) => !r.url.startsWith(origin) && r.url !== 'data:,' && !r.url.startsWith('blob:') && !r.url.startsWith('about:'));
  const dataUrls = net.requests.filter((r) => r.url.startsWith('data:') && r.url !== 'data:,');
  check('runtime: zero external network requests', external.length === 0, JSON.stringify(external).slice(0, 400));
  check('runtime: zero data:/blob: asset requests', dataUrls.length === 0, JSON.stringify(dataUrls.map((d) => d.url.slice(0, 90))));
  check('runtime: zero failed resource loads (requestfailed)', net.failed.length === 0, JSON.stringify(net.failed).slice(0, 400));
  check('runtime: zero HTTP >= 400 responses', net.bad.length === 0, JSON.stringify(net.bad).slice(0, 400));
  check('runtime: only the local dist document was fetched', local.length >= 1 && local.every((r) => r.type === 'document'), JSON.stringify(local.map((r) => `${r.type} ${r.url}`)).slice(0, 400));
  check('runtime: zero browser console/page errors', consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 400));
}

// ————————————————————————————————————————————————————————————————
// Geometry winding / closure audit — every geo.js primitive must be a closed outward-facing (CCW) solid:
// signed volume > 0 and every triangle's geometric normal must agree with the stored vertex normals.
// (Guards the Phase-4 defect class: flipped chamferBox/softBox faces, inside-out lofts, folded centroid caps.)
// ————————————————————————————————————————————————————————————————
function geoWindingAudit() {
  currentCase = 'geo-winding';
  console.log('\n=== geo-winding audit (signed volume + normal agreement, node-side) ===');
  const K = createGeoKit({ THREE });
  const nonIndexed = (geo) => (geo.index ? geo.toNonIndexed() : geo);
  const signedVolume = (geo) => {
    const g = nonIndexed(geo); const p = g.attributes.position; let v = 0;
    for (let i = 0; i < p.count; i += 3) {
      const ax = p.getX(i), ay = p.getY(i), az = p.getZ(i);
      const bx = p.getX(i + 1), by = p.getY(i + 1), bz = p.getZ(i + 1);
      const cx = p.getX(i + 2), cy = p.getY(i + 2), cz = p.getZ(i + 2);
      v += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    }
    return v;
  };
  const normalAgree = (geo) => {
    const g = nonIndexed(geo); const p = g.attributes.position; const n = g.attributes.normal;
    let ok = 0, bad = 0;
    for (let i = 0; i < p.count; i += 3) {
      const ax = p.getX(i), ay = p.getY(i), az = p.getZ(i);
      const e1 = [p.getX(i + 1) - ax, p.getY(i + 1) - ay, p.getZ(i + 1) - az];
      const e2 = [p.getX(i + 2) - ax, p.getY(i + 2) - ay, p.getZ(i + 2) - az];
      const gn = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      let nx = 0, ny = 0, nz = 0;
      for (let k = 0; k < 3; k++) { nx += n.getX(i + k); ny += n.getY(i + k); nz += n.getZ(i + k); }
      if (gn[0] * nx + gn[1] * ny + gn[2] * nz >= 0) ok++; else bad++;
    }
    return { ok, bad };
  };
  const corrWall = (flip) => {
    const pts = []; const len = 2.9, ribs = 8, depth = 0.05, thick = 0.06; const n = ribs * 4;
    for (let i = 0; i <= n; i++) { const x = -len / 2 + (i / n) * len; const ph = i % 4; pts.push([x, flip * ((ph === 1 || ph === 2) ? depth : 0)]); }
    const back = []; for (let i = pts.length - 1; i >= 0; i--) back.push([pts[i][0], -flip * thick]);
    const ring = pts.concat(back); if (flip > 0) ring.reverse();
    return K.loft([{ y: 0, pts: ring }, { y: 2.4, pts: ring }], { capStart: true, capEnd: true });
  };
  const triShape = new THREE.Shape();
  triShape.moveTo(-1, 0); triShape.lineTo(1, 0); triShape.lineTo(0, 1.5); triShape.closePath();
  const rows = [
    ['chamferBox 24v/44t', K.chamferBox(1.5, 1.0, 1.0, 0.035), 44],
    ['chamferBox thin wall (truck bed / crate panels)', K.chamferBox(0.07, 0.5, 1.95, 0.02), 44],
    ['roundedBox 3x3x3', K.roundedBox(1.94, 0.95, 1.62, 0.07, 2), 108],
    ['softBox (tarp canvas, all 6 faces outward)', K.softBox(1.8, 0.9, 1.2, 8), 512],
    ['loft corrugated +Z wall (ear-clipped non-convex caps)', corrWall(1), 260],
    ['loft corrugated -Z wall', corrWall(-1), 260],
    ['loft CCW rings (box, 16 tris)', K.loft([{ y: 0, pts: [[-1, -1], [1, -1], [1, 1], [-1, 1]] }, { y: 2, pts: [[-1, -1], [1, -1], [1, 1], [-1, 1]] }], { capStart: true, capEnd: true }), 12],
    ['lathe (analytic normals)', K.lathe([[0.4, 0], [0.4, 1.0], [0, 1.0]], 16), 64],
    ['extrude (Shape)', K.extrude(triShape, 0.3), 8],
    ['tube (Catmull-Rom)', K.tube([[0, 0, 0], [0, 0.5, 0.2], [0, 1, 0]], 0.05, { radial: 6, tubular: 12 }), 144],
    ['torus', K.torus(0.4, 0.05, 8, 20), 320],
    ['cylinder', K.cylinder(0.3, 0.3, 1.0, 16), 64],
  ];
  for (const [name, geo, tris] of rows) {
    const v = signedVolume(geo); const a = normalAgree(geo); const t = nonIndexed(geo).attributes.position.count / 3;
    check(`geo winding: ${name} — closed outward solid (vol > 0), normals agree, ${tris} tris`, v > 0 && a.bad === 0 && t === tris, `vol=${v.toFixed(4)} agree=${a.ok}/${a.ok + a.bad} tris=${t}`);
  }
  // Phase-6 enemy rig contract (static): analytic bone spheres only — no THREE.Raycaster tri-mesh hits, no AnimationMixer
  const stripComments = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const enRaw = fs.readFileSync(path.join(ROOT, 'src', 'enemies', 'index.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'src', 'enemies', 'rig.js'), 'utf8');
  const enSrc = stripComments(enRaw);
  check('static: src/enemies uses rigid SkinnedMesh rigs + analytic hit volumes (no Raycaster / AnimationMixer)', /SkinnedMesh/.test(enSrc) && /skinIndex/.test(enSrc) && !/\bRaycaster\b/.test(enSrc) && !/\bAnimationMixer\b/.test(enSrc), '');
  const auSrc = stripComments(fs.readFileSync(path.join(ROOT, 'src', 'audio', 'index.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'src', 'audio', 'dsp.js'), 'utf8'));
  check('static: src/audio synthesizes everything (OfflineAudioContext self-test, ConvolverNode, no audio asset refs)', /OfflineAudioContext/.test(auSrc) && /createConvolver|ConvolverNode/.test(auSrc) && !/\.(mp3|ogg|wav|flac)['"]/.test(auSrc), '');
  const uiSrc = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'index.js'), 'utf8');
  check('static: src/ui is pure DOM/CSS with system fonts only (no remote fonts/images/imports; title, HUD, pause, debrief, touch)', /id="btn-connect"/.test(uiSrc) && /id="hud-prompt"/.test(uiSrc) && /id="debrief"/.test(uiSrc) && /id="touch"/.test(uiSrc) && !/https?:\/\//.test(uiSrc) && !/@import|@font-face/.test(uiSrc) && !/\.(png|jpg|svg|woff2?)['"]/.test(uiSrc), '');
  const gameSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'game.js'), 'utf8');
  check('static: src/core/game.js implements the mission FSM (title/intro/roam/extraction/debrief/dead/endless, order lock, interrupt grace, waves)', ['startCampaign','startEndless','skipIntro','restart','completeObjective','enterDead','respawn','startSeverWave','updateEndless','enterRoam'].every((f) => gameSrc.includes(f)), '');
  // ——— Phase 12 invariants: mobile viewport meta, fullscreen wrapper, touch input API, touch HUD, RT probe, audio unlock ———
  const idxHtml12 = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  check('[p12] index.html: mobile viewport (viewport-fit=cover, no zoom), theme-color + apple web-app meta, touch-action:none + overscroll lock', /name="viewport"[^>]*width=device-width[^>]*user-scalable=no[^>]*viewport-fit=cover/.test(idxHtml12) && /name="theme-color"/.test(idxHtml12) && /name="apple-mobile-web-app-capable" content="yes"/.test(idxHtml12) && /touch-action:\s*none/.test(idxHtml12) && /overscroll-behavior:\s*none/.test(idxHtml12), '');
  const qSrc12 = fs.readFileSync(path.join(ROOT, 'src', 'core', 'quality.js'), 'utf8');
  const fsSrc12 = fs.readFileSync(path.join(ROOT, 'src', 'core', 'fullscreen.js'), 'utf8');
  const uiSrc12 = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'index.js'), 'utf8');
  const inSrc12 = fs.readFileSync(path.join(ROOT, 'src', 'core', 'input.js'), 'utf8');
  const rdSrc12 = fs.readFileSync(path.join(ROOT, 'src', 'render', 'index.js'), 'utf8');
  const auSrc12 = fs.readFileSync(path.join(ROOT, 'src', 'audio', 'index.js'), 'utf8');
  const grSrc12 = fs.readFileSync(path.join(ROOT, 'src', 'world', 'ground.js'), 'utf8');
  check('[p12] quality.js: touch auto-detect (coarse pointer / mobile UA / iPadOS), ?touch flag, mobile DPR cap 1.5 + low pixelCap ×0.8, auto tier low on touch (desktop untouched)', /export function isTouchDevice/.test(qSrc12) && /export function resolveTouchMode/.test(qSrc12) && /dprCap:\s*touch \? 1\.5 : 2/.test(qSrc12) && /pixelCap \* 0\.8/.test(qSrc12) && /return 'low'/.test(qSrc12));
  check('[p12] fullscreen.js: Fullscreen API + webkit/moz/ms fallbacks, orientation.lock("landscape") best-effort, display:fullscreen event (plain factory, not a registry module)', /export function createFullscreen/.test(fsSrc12) && /'landscape'/.test(fsSrc12) && /webkitRequestFullscreen/.test(fsSrc12) && /display:fullscreen/.test(fsSrc12) && /G\.fullscreen = api/.test(fsSrc12));
  check('[p12] input.js touch API: Touch Events only (touchstart/move/end/cancel, non-passive, Touch.identifier; no touch PointerEvent handlers), floating stick + look zones (46/54 split), FIRE hold+drag look, ADS tap toggle, hold reset on pause/visibility/touchcancel', ['pressFire', 'dragFire', 'releaseFire', 'toggleAds', 'adsOff', 'TOUCH_LOOK_SENS', 'TOUCH_FIRE_LOOK', 'TOUCH_ADS_SLOW', 'TOUCH_ZONE_SPLIT', 'TOUCH_STICK_DEAD', 'TOUCH_FIRE_LATCH'].every((k) => inSrc12.includes(k)) && /state\.touchAds = !state\.touchAds/.test(inSrc12) && ['touchstart', 'touchmove', 'touchend', 'touchcancel'].every((k) => inSrc12.includes("window.addEventListener('" + k + "', onTouch")) && /window\.addEventListener\('touchstart', onTouchStart, \{ passive: false \}\)/.test(inSrc12) && /window\.addEventListener\('touchmove', onTouchMove, \{ passive: false \}\)/.test(inSrc12) && /dropTouchHolds\(\);\s*virtualKeys\.delete\('KeyE'\);/.test(inSrc12) && /resetTouchState\(\); virtualKeys\.clear\(\); pending\.jump = pending\.reload = pending\.melee = false/.test(inSrc12) && /txy\(t\)/.test(inSrc12) && /src: 'touch-events'/.test(inSrc12) && !/onPointerDown|onPointerMove|onPointerUp/.test(inSrc12));
  check('[p12] ui touch HUD: 8 buttons + floating stick on Touch Events (touchstart/touchmove/touchend/touchcancel), rotate-to-landscape overlay, auto-pause only when reason "orient" resumes, auto fullscreen on connect/endless tap, ?tdbg=1 readout', ['#rotate-hint', 'tbtn pause', 'id="t-stick"', "pauseReason === 'orient'", 'enterPlay', 'createFullscreen', '#ui-root.touch-ui', 'touch-keys', '#tdbg'].every((k) => uiSrc12.includes(k)) && ["addEventListener('touchstart', down, { passive: false })", "addEventListener('touchmove', move, { passive: false })", "addEventListener('touchend', up", "addEventListener('touchcancel', up", 'G.flags.touchDbg'].every((k) => uiSrc12.includes(k)) && !/setPointerCapture/.test(uiSrc12));
  const pmSrc12 = fs.readFileSync(path.join(ROOT, 'src', 'core', 'params.js'), 'utf8');
  check('[p12] params: ?touch=1|0 and ?tdbg=1 parsed into flags (touchDbg = real-device touch readout)', /\btouch,\s+\/\/ true = force touch UI/.test(pmSrc12) && /touchDbg: flag\('tdbg'\)/.test(pmSrc12));
  check('[p12] render half-float RT probe: EXT_color_buffer_float / EXT_color_buffer_half_float + FBO completeness → HDR post skipped for the ACES fallback (ground planar too)', /function probeHalfFloatRT/.test(rdSrc12) && /EXT_color_buffer_half_float/.test(rdSrc12) && /FRAMEBUFFER_COMPLETE/.test(rdSrc12) && /halfFloatRT === false/.test(rdSrc12) && /halfFloatRT === false\) \? 0/.test(grSrc12));
  check('[p12] audio unlock also on touchend / click (iOS Safari) and only marks unlocked once the context is running', ['touchend', 'click', 'pointerup'].every((k) => auSrc12.includes("'" + k + "', unlock")) && /ctx\.state === 'running'/.test(auSrc12));
  check('[p12] render resize: desktop keeps CSS 100vw/100vh (no inline canvas style); touch layout pins visual-viewport px and listens to orientationchange', /function touchLayout/.test(rdSrc12) && /visualViewport/.test(rdSrc12) && /orientationchange/.test(rdSrc12) && /G\.quality\.dprCap/.test(rdSrc12));
}

// ————————————————————————————————————————————————————————————————
// Main
// ————————————————————————————————————————————————————————————————
async function main() {
  fs.mkdirSync(OUT, { recursive: true });

  // 1) Build the single-file bundle (unless --no-build).
  if (SKIP_BUILD) {
    console.log('--no-build: reusing existing dist/index.html');
  } else {
    console.log('=== build — npm run build ===\n');
    const r = spawnSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit', shell: true });
    if (r.status !== 0) {
      console.error('`npm run build` failed — aborting verification.');
      process.exit(1);
    }
  }
  if (!fs.existsSync(DIST)) {
    console.error('dist/index.html not found — run `npm run build` first (or omit --no-build).');
    process.exit(1);
  }

  // 2) Static audit of source + bundle.
  staticAudit();
  // 2b) Geometry winding / closure audit of the procedural geo kit (node-side, no browser needed).
  geoWindingAudit();

  const exe = findBrowser();
  if (!exe) {
    console.error('No local Chrome/Edge found. Set CHROME_PATH to a Chromium-based browser executable.');
    process.exit(1);
  }

  // 3) Isolated static server: dist/ only.
  const { server, port, state: serverState } = await startDistServer();
  const base = `http://127.0.0.1:${port}/`;
  console.log(`Serving ONLY ${DIST_DIR} at ${base}`);
  console.log(`Browser: ${exe}\n`);

  const browser = await chromium.launch({
    executablePath: exe,
    headless: true,
    args: [
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--mute-audio',
    ],
  });

  const waitFrames = (page, n) => page.evaluate((k) => new Promise((res) => { let c = 0; const tick = () => { if (++c >= k) res(c); else requestAnimationFrame(tick); }; requestAnimationFrame(tick); }), n);

  async function openCase(label, urlPath, { waitReady = true, screenshot = null, timeout = 120000, viewport = VIEWPORT, deviceScaleFactor = 1, isMobile = false, hasTouch = false, userAgent = null } = {}) {
    currentCase = label;
    console.log(`\n=== ${label}  (${urlPath}) ===`);
    const ctxOpts = { viewport, deviceScaleFactor, isMobile, hasTouch };
    if (userAgent) ctxOpts.userAgent = userAgent;
    const ctx = await browser.newContext(ctxOpts);
    const page = await ctx.newPage();
    const net = attachNet(page);
    const consoleErrors = [];
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));
    await page.goto(base + urlPath, { waitUntil: 'domcontentloaded' });
    if (waitReady) {
      await page.waitForFunction('window.__ready === true', null, { timeout });
      await sleep(120); // let a few more frames run
    }
    if (screenshot) await page.screenshot({ path: path.join(OUT, screenshot), timeout: 150000 });
    return { ctx, page, consoleErrors, net };
  }

  // ——————————————————————————————————————————————————————————————
  // 1) Baseline: ?shot=1  (test preset, test pad, stubs, telemetry, event bus, rng, __setShot)
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('shot-default', '?shot=1', { screenshot: 'shot-default.png' });
    const r = await page.evaluate(() => {
      const G = window.__G;
      const s = window.__stats();
      const errs = window.__errors;
      // event bus round-trip (delta vs. listeners other modules already hold on the same event)
      let got = null;
      const busBefore = G.events.listenerCount('ui:click');
      G.events.once('ui:click', (p) => { got = p; });
      G.events.emit('ui:click', { id: 'verify' });
      // __setShot
      const before = G.shot.cam;
      const merged = window.__setShot({ cam: [10, 5, 10, 0, 0, 0], fov: 60, exposure: 1.15, wpose: 'hip' });
      return {
        ready: window.__ready, frames: window.__frames, readyFrame: window.__readyFrame,
        fatal: window.__fatal, errors: errs, stats: s, quality: G.quality.name,
        qAuto: G.quality.auto, dynRes: G.quality.dynRes,
        eventCount: G.events.eventCount(), listenerAfterOnce: G.events.listenerCount('ui:click') - busBefore, got,
        rng3: [G.rng(), G.rng(), G.rng()], seed: G.seed,
        beforeCam: before, merged, wpose: G.shot.wpose,
        padFloor: !!G.modules.render.scene.getObjectByName('TestPadFloor'),
        lvl: G.modules.level && !G.modules.level.stub ? {
          colliders: G.modules.level.colliders.length, placements: G.modules.level.placements.length,
          ramps: G.modules.level.ramps.length, interiorBoxes: G.modules.level.interiorBoxes.length,
          lstat: G.modules.level.stats(),
          ground: !!G.modules.ground && G.modules.ground.stub !== true && G.modules.ground.implemented === true,
          backdrop: !!G.modules.backdrop && G.modules.backdrop.stub !== true && G.modules.backdrop.implemented === true,
        } : null,
        phys: G.modules.physics && G.modules.physics.stats ? G.modules.physics.stats() : null,
        moduleKeys: Object.keys(G.modules).sort(),
        stubMats: G.modules.mats && G.modules.mats.stub === true,
        stubCount: window.__stats().stubs.length,
        impl5: ['weapon', 'fx', 'input', 'player', 'combat', 'enemies', 'audio', 'hud', 'game'].every((k) => G.modules[k] && G.modules[k].implemented === true && G.modules[k].stub !== true),
        stubList: window.__stats().stubs.slice().sort(),
        hasTables: !!(G.tables.PROP_SIZES && G.tables.MATERIAL_RECIPES && G.tables.AUDIO_TABLE && G.tables.ENEMY_TUNE && G.tables.QUALITY_PRESETS && G.tables.FLOW_CONFIG),
        propCount: Object.keys(G.tables.PROP_SIZES).length,
        matCount: Object.keys(G.tables.MATERIAL_RECIPES).length,
        audioCount: Object.keys(G.tables.AUDIO_TABLE).length,
      };
    });
    check('window.__ready === true', r.ready === true);
    check('window.__ready flipped strictly on frame 2 (__readyFrame === 2)', r.readyFrame === 2, `readyFrame=${r.readyFrame}`);
    check('window.__frames >= 2', r.frames >= 2, `frames=${r.frames}`);
    check('window.__fatal === null', r.fatal === null, r.fatal);
    check('window.__errors is empty', r.errors.length === 0, JSON.stringify(r.errors).slice(0, 400));
    check('quality defaults to "test" under ?shot=1', r.quality === 'test' && r.qAuto === false, `${r.quality}/${r.qAuto}`);
    check('dynamic resolution disabled in shot mode', r.dynRes === false);

    const s = r.stats;
    const specKeys = ['calls', 'tris', 'geos', 'tex', 'programs', 'res', 'scale', 'advanced', 'softShadows', 'adapt', 'fps', 'state'];
    const missing = specKeys.filter((k) => !(k in s));
    check('__stats() has all spec keys', missing.length === 0, `missing=${missing.join(',')}`);
    check('renderer drew geometry (calls>0, tris>0)', s.calls > 0 && s.tris > 0, JSON.stringify({ calls: s.calls, tris: s.tris }));
    check('__stats().mode === "game"', s.mode === 'game', s.mode);
    check('__stats().quality === "test"', s.quality === 'test', s.quality);
    check('Phase-2 pipeline active: advanced=true, softShadows=true', s.advanced === true && s.softShadows === true, JSON.stringify({ advanced: s.advanced, softShadows: s.softShadows }));
    check('__stats().adapt is within the [0.6, 2.0] exposure clamp', typeof s.adapt === 'number' && s.adapt >= 0.6 - 1e-6 && s.adapt <= 2.0 + 1e-6, String(s.adapt));
    check('post pipeline ramped up (programs >= 15, calls >= 25)', s.programs >= 15 && s.calls >= 25, JSON.stringify({ programs: s.programs, calls: s.calls }));
    check('resolution 1280x720 (test preset, DPR 1)', Array.isArray(s.res) && s.res[0] === 1280 && s.res[1] === 720, JSON.stringify(s.res));

    check('event bus once() delivered payload', r.got && r.got.id === 'verify', JSON.stringify(r.got));
    check('event bus once() auto-removed listener', r.listenerAfterOnce === 0, `left=${r.listenerAfterOnce}`);
    check('event bus counted emissions', r.eventCount >= 1, `emitted=${r.eventCount}`);

    const expected = mulberry32(4207);
    const exp3 = [expected(), expected(), expected()];
    check('G.rng deterministic for seed 4207', r.seed === 4207 && r.rng3.every((v, i) => Math.abs(v - exp3[i]) < 1e-12), JSON.stringify(r.rng3));

    check('__setShot merged cam/fov/exposure/wpose', Array.isArray(r.merged.cam) && r.merged.fov === 60 && r.merged.exposure === 1.15 && r.wpose === 'hip', JSON.stringify(r.merged));

    // __setShot takes effect on the next rendered frame — wait two animation frames before sampling the camera.
    const camr = await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const R = window.__G.modules.render;
        const c = R.worldCamera;
        const grade = R.post ? R.post.materials.find((m) => m.name === 'SL_P8_Grade') : null;
        resolve({
          pos: [c.position.x, c.position.y, c.position.z],
          fov: c.fov,
          exp: grade ? grade.uniforms.uExposureOverride.value : R.renderer.toneMappingExposure,
        });
      }));
    }));
    check('__setShot(cam) locks worldCamera position', Math.abs(camr.pos[0] - 10) < 1e-6 && Math.abs(camr.pos[1] - 5) < 1e-6 && Math.abs(camr.pos[2] - 10) < 1e-6, JSON.stringify(camr.pos));
    check('__setShot(fov/exposure override) applied (world fov 60, P8 uExposureOverride 1.15)', camr.fov === 60 && Math.abs(camr.exp - 1.15) < 1e-6, JSON.stringify(camr));

    check('no test pad on default boot — the TIDEGATE-7 level replaces it', r.padFloor === false);
    check('level mounted & implemented: >290 colliders, >160 placements, 10 ramps (2 main stairs + 4 tower flights + bridge + roof walkway + 2 roof slopes), 1 interiorBox', !!r.lvl && r.lvl.colliders > 290 && r.lvl.placements > 160 && r.lvl.ramps === 10 && r.lvl.interiorBoxes === 1, JSON.stringify(r.lvl && { c: r.lvl.colliders, p: r.lvl.placements, r: r.lvl.ramps, ib: r.lvl.interiorBoxes }));
    check('ground + backdrop implemented; physics built nav grid', !!r.lvl && r.lvl.ground === true && r.lvl.backdrop === true && !!r.phys && r.phys.built === true && r.phys.navWalkableGround > 5000 && r.phys.navWalkableDeck > 1000, JSON.stringify(r.phys));
    check('16 modules mounted: Phase 2–6 core + Phase-7 hud/game implemented — all 16 modules live, 0 stubs remain', r.moduleKeys.length === 16 && r.stubMats === false && r.stubCount === 0 && r.impl5 === true && r.stubList.length === 0, `${r.moduleKeys.join(',')} stubs=${r.stubList.join(',')} impl5=${r.impl5}`);
    check('data tables loaded (49 props / 50 materials / >=70 audio)', r.hasTables && r.propCount === 49 && r.matCount === 50 && r.audioCount >= 70, JSON.stringify({ p: r.propCount, m: r.matCount, a: r.audioCount }));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 2) ?cam lock + ?q=high + pixel cap
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('cam-high', '?shot=1&cam=-30,25,30,0,2,0&q=high', { screenshot: 'cam-high.png', timeout: 300000 });
    const r = await page.evaluate(() => {
      const G = window.__G;
      const c = G.modules.render.worldCamera;
      const s = window.__stats();
      return { pos: [c.position.x, c.position.y, c.position.z], q: G.quality.name, scale: s.scale, res: s.res, errors: window.__errors.length };
    });
    check('?cam locks worldCamera to (-30,25,30)', r.pos[0] === -30 && r.pos[1] === 25 && r.pos[2] === 30, JSON.stringify(r.pos));
    check('?q=high forces high preset', r.q === 'high' && r.scale === 1);
    check('pixelCap 2.3M respected on 1280x720@1x (unchanged)', r.res[0] === 1280 && r.res[1] === 720, JSON.stringify(r.res));
    check('no errors', r.errors === 0);
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 3) ?seed & ?dt determinism + invalid ?q fallback
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('seed-dt', '?shot=1&seed=1234&dt=0.016');
    const r = await page.evaluate(() => {
      const G = window.__G;
      return { seed: G.seed, dt: G.time.dt, t: G.time.t, frame: G.time.frame, rng3: [G.rng(), G.rng(), G.rng()], errors: window.__errors.length };
    });
    const exp = mulberry32(1234);
    const exp3 = [exp(), exp(), exp()];
    check('?seed=1234 applied', r.seed === 1234);
    check('?dt=0.016 fixed step applied', r.dt === 0.016, `dt=${r.dt}`);
    check('fixed-step clock consistent (t = frame × dt)', Math.abs(r.t - r.frame * 0.016) < 1e-6, `t=${r.t} frame=${r.frame}`);
    check('seeded rng matches mulberry32(1234)', r.rng3.every((v, i) => Math.abs(v - exp3[i]) < 1e-12), JSON.stringify(r.rng3));
    check('no errors', r.errors === 0);
    assertNet(net, consoleErrors, base);
    await ctx.close();

    const b = await openCase('bad-q', '?shot=1&q=bogus');
    const q = await b.page.evaluate(() => ({ name: window.__G.quality.name, errors: window.__errors.length }));
    check('invalid ?q falls back cleanly to shot default "test"', q.name === 'test' && q.errors === 0, JSON.stringify(q));
    assertNet(b.net, b.consoleErrors, base);
    await b.ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 4) flags: ?autostart=1&noaudio=1&noweapon=1&wpose=ads
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('flags', '?shot=1&autostart=1&noaudio=1&noweapon=1&wpose=ads');
    const r = await page.evaluate(() => {
      const G = window.__G;
      return { flags: { autostart: G.flags.autostart, noaudio: G.flags.noaudio, noweapon: G.flags.noweapon, wpose: G.flags.wpose }, wpose: G.shot.wpose, audioStub: G.modules.audio.stub === true, errors: window.__errors.length };
    });
    check('flags parsed into G.flags', r.flags.autostart && r.flags.noaudio && r.flags.noweapon && r.flags.wpose === 'ads', JSON.stringify(r.flags));
    check('?wpose=ads seeded into G.shot.wpose', r.wpose === 'ads', r.wpose);
    check('?noaudio=1 mounts audio stub', r.audioStub === true);
    check('no errors', r.errors === 0);
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 5) ?show=render — isolated showcase on the test pad
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('show-render', '?show=render&shot=1', { screenshot: 'show-render.png' });
    const r = await page.evaluate(() => ({
      ready: window.__ready, readyFrame: window.__readyFrame, errors: window.__errors, fatal: window.__fatal,
      mode: window.__stats().mode, stats: window.__stats(), moduleKeys: Object.keys(window.__G.modules).sort(),
      badgeHidden: document.getElementById('show-badge').hidden,
      pad: !!window.__G.modules.render.scene.getObjectByName('TestPadFloor'),
    }));
    check('?show=render boots cleanly (no errors / no fatal)', r.ready && r.errors.length === 0 && r.fatal === null, JSON.stringify(r.errors).slice(0, 300));
    check('show mode mounts only render + mats', r.moduleKeys.join(',') === 'mats,render', r.moduleKeys.join(','));
    check('__stats().mode === "show:render"', r.mode === 'show:render', r.mode);
    check('render showcase badge hidden (module implemented)', r.badgeHidden === true);
    check('test pad mounted in show mode', r.pad === true);
    check('show=render runs the 9-pass pipeline (advanced + softShadows)', r.stats.advanced === true && r.stats.softShadows === true, JSON.stringify({ a: r.stats.advanced, s: r.stats.softShadows }));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 6) PHASE 3 — ?show=mats (test preset): all 50 recipes via mats.get, shader compile, 23 families, decals, atlas
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('p3-show-mats-test', '?show=mats&shot=1', { screenshot: 'show-mats.png', timeout: 120000 });
    const baseInfo = await page.evaluate(() => ({
      ready: window.__ready, fatal: window.__fatal, errors: window.__errors, stats: window.__stats(),
      moduleKeys: Object.keys(window.__G.modules).sort(),
      badgeHidden: document.getElementById('show-badge').hidden,
      matsImpl: window.__G.modules.mats.stub !== true && window.__G.modules.mats.implemented === true,
    }));
    check('[p3] ?show=mats (test) boots cleanly: ready, no fatal, no errors', baseInfo.ready && baseInfo.fatal === null && baseInfo.errors.length === 0, JSON.stringify(baseInfo.errors).slice(0, 400));
    check('[p3] show mode mounts only render + mats; badge hidden (implemented)', baseInfo.moduleKeys.join(',') === 'mats,render' && baseInfo.badgeHidden === true && baseInfo.matsImpl === true, baseInfo.moduleKeys.join(','));
    check('[p3] pipeline still advanced + softShadows', baseInfo.stats.advanced === true && baseInfo.stats.softShadows === true);

    const res = await page.evaluate(() => {
      const G = window.__G;
      const M = G.modules.mats;
      const R = G.modules.render;
      const names = Object.keys(G.tables.MATERIAL_RECIPES);
      const out = { total: names.length, ok: 0, keys: [], bad: [], baked: 0, emissive: 0, missingMaps: [] };
      for (const n of names) {
        try {
          const m = M.get(n);
          if (!m || m.userData.recipe !== n) throw new Error('bad material');
          out.ok++;
          out.keys.push(m.customProgramCacheKey());
          if (m.userData.baked) {
            const u = m.userData.sl && m.userData.sl.uniforms;
            if (!u || !u.uSlAlbedo.value || !u.uSlORM.value || !u.uSlNormal.value || !u.uSlTint) out.missingMaps.push(n);
            out.baked++;
          } else if (m.userData.emissive) out.emissive++;
        } catch (e) { out.bad.push(n + ': ' + e.message); }
      }
      // compile every patched standard-material variant (all baked recipes + triplanar + cutout)
      const T = G.THREE;
      const texScene = new T.Scene();
      texScene.add(new T.HemisphereLight(0xffffff, 0x222222, 1));
      texScene.add(new T.DirectionalLight(0xffffff, 1));
      const geo = new T.SphereGeometry(1, 8, 6);
      for (const n of names) {
        const bm = M.get(n);
        if (bm.userData.baked) texScene.add(new T.Mesh(geo, bm));
      }
      texScene.add(new T.Mesh(geo, M.create('gunmetal_dark', { triplanar: true, wetness: 1 })));
      texScene.add(new T.Mesh(geo, M.create('mesh_fence', { wetness: 1 })));
      texScene.add(new T.Mesh(geo, M.create('glove_fabric', { wetness: 0.2 })));
      R.renderer.compile(texScene, R.worldCamera);
      texScene.clear();
      // all baked families bake directly (incl. the water helper family)
      out.families = [];
      for (const fam of G.tables.MATERIAL_FAMILIES) {
        if (fam === 'emissive') continue;
        const r = M.bakeRaw(fam, { size: 64 });
        if (r && r.albedo && r.orm && r.normal) out.families.push(fam);
      }
      // Phase 11 decal film / alpha rules + matte material flags
      const decal = M.createDecal({ text: 'ZERO-FRINGE-TEST', ink: '#e8e4d4', widthM: 2, heightM: 0.5, distress: 0.4, seed: 77 });
      const cv = decal.userData.decalCanvas;
      const px = cv.getContext('2d').getImageData(2, 2, 1, 1).data;
      out.decalCorner = [px[0], px[1], px[2], px[3]];
      // straight-alpha DataTexture: pixels outside strokes are alpha 0; only a 1-2 px same-ink RGB bleed ring is non-black
      const dimg = decal.material.map.image.data; const Wd = decal.material.map.image.width, Hd = decal.material.map.image.height;
      let a0 = 0, a0Ink = 0, farBlack = 0, opaque = 0;
      const inkOK = (v) => v > 150;
      for (let i = 0; i < dimg.length; i += 4) {
        if (dimg[i + 3] === 0) { a0++; if (inkOK(dimg[i]) && inkOK(dimg[i + 1]) && dimg[i + 2] > 120) a0Ink++; else farBlack++; } else opaque++;
      }
      const Nd = Wd * Hd; const dist = new Uint8Array(Nd).fill(255);
      let qd = [];
      for (let i = 0; i < Nd; i++) if (dimg[i * 4 + 3] > 0) { dist[i] = 0; qd.push(i); }
      for (let d = 1; d <= 3; d++) {
        const nq = [];
        for (const i of qd) {
          const x = i % Wd;
          const nb = [x > 0 ? i - 1 : -1, x < Wd - 1 ? i + 1 : -1, i >= Wd ? i - Wd : -1, i < Nd - Wd ? i + Wd : -1];
          for (const j of nb) if (j >= 0 && dist[j] === 255) { dist[j] = d; nq.push(j); }
        }
        qd = nq;
      }
      let bleed1 = 0, bleed2 = 0, bleedFar = 0;
      for (let i = 0; i < Nd; i++) { if (dimg[i * 4 + 3] === 0 && inkOK(dimg[i * 4])) { const d = dist[i]; if (d === 1) bleed1++; else if (d === 2) bleed2++; else bleedFar++; } }
      out.decalTex = { isData: !!decal.material.map.isDataTexture, w: Wd, h: Hd, alphaZero: a0, alphaZeroInk: a0Ink, alphaZeroBlack: farBlack, opaque, bleed1, bleed2, bleedFar, coverFrac: +(opaque / Nd).toFixed(4) };
      const atlasCv = M.getAtlas().canvas; const ac = atlasCv.getContext('2d').getImageData(2, 2, 1, 1).data;
      out.atlasCorner = [ac[0], ac[1], ac[2], ac[3]];
      out.decalFlags = {
        transparent: decal.material.transparent === true, depthWrite: decal.material.depthWrite === false,
        polygonOffset: decal.material.polygonOffset === true, factor: decal.material.polygonOffsetFactor, units: decal.material.polygonOffsetUnits,
        roughness: decal.material.roughness, metalness: decal.material.metalness, envMapIntensity: decal.material.envMapIntensity, alphaTest: decal.material.alphaTest,
      };
      // label atlas
      const atlas = M.getAtlas();
      out.atlas = {
        size: atlas.size, labels: Object.keys(atlas.labels).length,
        hasCore: ['tidegate7', 'relay_s1', 'relay_b2', 'relay_j3', 'hv_warn', 'serial_a', 'danger_pulse'].every((k) => !!atlas.labels[k]),
      };
      const lm = M.getLabelMaterial('tidegate7');
      out.labelMat = !!lm && lm.userData.decal === true && !!lm.map && lm.map.repeat.x > 0 && lm.map.repeat.x < 1;
      out.indexSample = M.getLabelMaterial('relay_s1').map.offset.toArray().map((v) => +v.toFixed(3));
      out.finalStats = M.stats();
      out.dbg = R.getDebug();
      out.errors = window.__errors.length;
      return out;
    });
    check('[p3] all 50 recipes resolve via mats.get()', res.ok === 50 && res.bad.length === 0 && res.total === 50, JSON.stringify(res.bad).slice(0, 300));
    check('[p3] 46 baked + 4 emissive (not MRT-baked), every baked recipe has albedo/ORM/normal/tint uniforms', res.baked === 46 && res.emissive === 4 && res.missingMaps.length === 0, JSON.stringify({ baked: res.baked, em: res.emissive, missing: res.missingMaps }));
    check('[p3] customProgramCacheKey unique for all 50 recipes', new Set(res.keys).size === 50, `unique=${new Set(res.keys).size}`);
    check('[p3] all patched shader variants compile (mat shader errors = 0, __errors = 0)', res.dbg.shaderErrors.mat === 0 && res.errors === 0, JSON.stringify(res.dbg.shaderErrors));
    check('[p3] 22 baked families (incl. water helper) bake directly via bakeRaw', res.families.length === 22 && res.families.includes('water') && res.families.includes('paint') && res.families.includes('grating'), `n=${res.families.length}`);
    check('[p11][p3] decal zero film: canvas + atlas corners are fully transparent (alpha 0, no 0.012 card prefill); straight-alpha DataTexture carries only a 1-2 px same-ink RGB bleed ring (bleedFar = 0), >= 55% of pixels alpha 0', res.decalCorner[3] === 0 && res.atlasCorner[3] === 0 && res.decalTex.isData === true && res.decalTex.alphaZero > 0.55 * res.decalTex.w * res.decalTex.h && res.decalTex.bleed1 > 0 && res.decalTex.bleed2 > 0 && res.decalTex.bleedFar === 0 && res.decalTex.coverFrac > 0.015 && res.decalTex.coverFrac < 0.5, JSON.stringify({ corner: res.decalCorner, atlas: res.atlasCorner, tex: res.decalTex }));
    check('[p11][p3] decal material: matte paint (roughness 1, metalness 0, envMapIntensity 0), alphaTest 0.08, transparent, depthWrite:false, polygonOffset -2/-2', res.decalFlags.transparent && res.decalFlags.depthWrite && res.decalFlags.polygonOffset && res.decalFlags.factor === -2 && res.decalFlags.units === -2 && res.decalFlags.roughness === 1 && res.decalFlags.metalness === 0 && res.decalFlags.envMapIntensity === 0 && res.decalFlags.alphaTest === 0.08, JSON.stringify(res.decalFlags));
    check('[p3] 2048px label atlas with 12 labels incl. TIDEGATE-7 / S-1 / B-2 / J-3 / warnings', res.atlas.size === 2048 && res.atlas.labels === 12 && res.atlas.hasCore === true, JSON.stringify(res.atlas));
    check('[p3] getLabelMaterial returns atlas-backed decal material with uv sub-rect', res.labelMat === true, JSON.stringify(res.indexSample));
    check('[p3] lazy bake cache: >= 40 unique baked textures reused across 50 recipes (no rebake)', res.finalStats.baked >= 40 && res.finalStats.recipesTouched === 50 && res.finalStats.recipeBakes === res.finalStats.baked, JSON.stringify({ baked: res.finalStats.baked, recipeBakes: res.finalStats.recipeBakes, totalBakes: res.finalStats.bakeCount, touched: res.finalStats.recipesTouched }));
    check('[p3] no console/page errors in test run', consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 7) ?show=bogus — unsupported module recorded in __errors
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('show-bogus', '?show=bogus&shot=1', { screenshot: 'show-bogus.png' });
    const r = await page.evaluate(() => ({
      errors: window.__errors, fatal: window.__fatal,
      badgeText: document.getElementById('show-badge').textContent,
    }));
    check('unknown ?show records a param error', r.errors.length === 1 && r.errors[0].kind === 'param', JSON.stringify(r.errors).slice(0, 300));
    check('unknown ?show does not crash boot', r.fatal === null && /unknown/.test(r.badgeText), r.badgeText);
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 7b) PHASE 2 — ?show=render acceptance: 9-pass HDR pipeline @ q=high, multi-angle captures, q=low comparison
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('p2-show-high', '?show=render&shot=1&q=high', { screenshot: 'show-render-high.png', timeout: 90000 });
    const r = await page.evaluate(() => {
      const G = window.__G;
      const R = G.modules.render;
      const s = window.__stats();
      const gl = R.renderer.getContext();
      const dr = gl.getParameter(gl.DEPTH_RANGE);
      const wc = R.worldCamera, vc = R.viewCamera;
      const mw = wc.matrixWorld.elements, mv = vc.matrixWorld.elements;
      let camDelta = 0;
      for (let i = 0; i < 16; i++) camDelta = Math.max(camDelta, Math.abs(mw[i] - mv[i]));
      const vmChildren = R.viewRig.children;
      const pool = R.lightPool;
      return {
        ready: window.__ready, fatal: window.__fatal, errors: window.__errors, stats: s, dbg: R.getDebug(),
        depthRange: [dr[0], dr[1]],
        fovs: [wc.fov, vc.fov], viewNearFar: [vc.near, vc.far], worldNearFar: [wc.near, wc.far],
        layerMasks: [wc.layers.mask, vc.layers.mask],
        vmCount: vmChildren.length, vmLayers: vmChildren.map((m) => m.layers.mask),
        camDelta,
        poolCount: pool.lights.length, poolVisible: pool.lights.every((l) => l.visible === true),
        poolShadow: pool.lights.some((l) => l.castShadow), poolActive: pool.slots.filter((x) => x.active).length,
        shadowMapSize: R.sunCtl.sun.shadow.mapSize.x, shadowBias: R.sunCtl.sun.shadow.bias, shadowNormalBias: R.sunCtl.sun.shadow.normalBias,
        pcssPatched: String(G.THREE.ShaderChunk.shadowmap_pars_fragment).includes('SALTLINE_SHADOW'),
        autoClear: R.renderer.autoClear, autoUpdateShadow: R.renderer.shadowMap.autoUpdate,
        toneMapping: R.renderer.toneMapping, noToneMappingConst: G.THREE.NoToneMapping,
        envIsSkyPmrem: R.scene.environment === R.sky.envTexture, envIntensity: R.scene.environmentIntensity,
        insideHero: R.isInsideInterior(wc.position),
        hasSky: !!R.scene.getObjectByName('Sky'), skyBackSide: R.sky.material.side === G.THREE.BackSide,
        sphereNames: ['ShowSphere_Chrome', 'ShowSphere_BrushedMetal', 'ShowSphere_Matte', 'ShowBeacon', 'ShowInteriorBoxOutline'].filter((n) => !!R.scene.getObjectByName(n)),
        isTestPreset: G.quality.name,
      };
    });
    check('[p2] ?show=render q=high: __ready, __fatal null, __errors empty', r.ready === true && r.fatal === null && r.errors.length === 0, JSON.stringify(r.errors).slice(0, 400));
    check('[p2] stats: advanced=true, softShadows=true, quality=high', r.stats.advanced === true && r.stats.softShadows === true && r.stats.quality === 'high' && r.isTestPreset === 'high', JSON.stringify({ a: r.stats.advanced, s: r.stats.softShadows, q: r.stats.quality }));
    check('[p2] stats: scale=1, res 1280x720, adapt in [0.6,2.0]', r.stats.scale === 1 && r.stats.res[0] === 1280 && r.stats.res[1] === 720 && r.stats.adapt >= 0.6 && r.stats.adapt <= 2.0, JSON.stringify({ scale: r.stats.scale, res: r.stats.res, adapt: r.stats.adapt }));
    check('[p2] 9-pass pipeline drew everything (calls>=35, tris>15000, programs>=15)', r.stats.calls >= 35 && r.stats.tris > 15000 && r.stats.programs >= 15, JSON.stringify({ calls: r.stats.calls, tris: r.stats.tris, programs: r.stats.programs }));
    check('[p2] shader self-test clean (post/sky/shadow/other = 0)', r.dbg.shaderErrors.post === 0 && r.dbg.shaderErrors.sky === 0 && r.dbg.shaderErrors.shadow === 0 && r.dbg.shaderErrors.other === 0, JSON.stringify(r.dbg.shaderErrors));
    check('[p2] renderer config: NoToneMapping, autoClear=false, shadowMap.autoUpdate=false', r.toneMapping === r.noToneMappingConst && r.autoClear === false && r.autoUpdateShadow === false, JSON.stringify({ tm: r.toneMapping, ac: r.autoClear, au: r.autoUpdateShadow }));
    check('[p2] dual cameras: world 74°/0.08/900, view 54°/0.01/10, layers 0 and 1', r.fovs[0] === 74 && r.fovs[1] === 54 && r.viewNearFar[0] === 0.01 && r.viewNearFar[1] === 10 && r.worldNearFar[0] === 0.08 && r.worldNearFar[1] === 900 && r.layerMasks[0] === 1 && r.layerMasks[1] === 2, JSON.stringify({ fovs: r.fovs, nf: r.viewNearFar, masks: r.layerMasks }));
    check('[p2] viewCamera synced to worldCamera matrixWorld every frame', r.camDelta < 1e-4, String(r.camDelta));
    check('[p2] viewmodel rig on layer 1 only (>=3 meshes, rendered via depthRange trick)', r.vmCount >= 3 && r.vmLayers.every((m) => m === 2), JSON.stringify({ n: r.vmCount, layers: r.vmLayers }));
    check('[p2] gl.depthRange restored to (0,1) after the viewmodel pass', Math.abs(r.depthRange[0]) < 1e-6 && Math.abs(r.depthRange[1] - 1) < 1e-6, JSON.stringify(r.depthRange));
    check('[p2] PCSS chunk patch active: SALTLINE_SHADOW in ShaderChunk, bias -0.00012, normalBias 0.02', r.pcssPatched === true && Math.abs(r.shadowBias + 0.00012) < 1e-9 && r.shadowNormalBias === 0.02 && r.shadowMapSize === 4096, JSON.stringify({ patched: r.pcssPatched, bias: r.shadowBias, nb: r.shadowNormalBias, size: r.shadowMapSize }));
    check('[p2] light pool: 6 preallocated PointLights, all visible, none shadow-casting, >=1 persistent active', r.poolCount === 6 && r.poolVisible === true && r.poolShadow === false && r.poolActive >= 1, JSON.stringify({ n: r.poolCount, vis: r.poolVisible, shadow: r.poolShadow, active: r.poolActive }));
    check('[p2][p10] sky: SALTLINE cube BackSide, scene.environment = PMREM sky, environmentIntensity = 1.42 (storm-dusk contrast grade)', r.hasSky === true && r.skyBackSide === true && r.envIsSkyPmrem === true && Math.abs(r.envIntensity - 1.42) < 1e-6, JSON.stringify({ sky: r.hasSky, env: r.envIsSkyPmrem, inten: r.envIntensity }));
    check('[p2] showcase rig complete (3 spheres + beacon + interior outline)', r.sphereNames.length === 5, r.sphereNames.join(','));
    check('[p2] interior probe captured on level-ready', r.dbg.interiorProbeReady === true, JSON.stringify(r.dbg));

    // thunder event -> uFlash sheet lightning
    const flash = await page.evaluate(() => new Promise((resolve) => {
      window.__G.events.emit('thunder', { near: true });
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.__G.modules.render.sky.uniforms.uFlash.value)));
    }));
    check('[p2] thunder event drives sky uFlash > 0', flash > 0.02, String(flash));

    // flash camera for the sheet-lightning visual check
    await page.evaluate(() => window.__setShot({ cam: [-8.5, 2.4, 13.5, -3.0, 3.0, 4.0] }));
    await page.evaluate(() => window.__G.events.emit('thunder', { near: true }));
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(OUT, 'show-render-high-thunder.png'), timeout: 150000 });

    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p2-show-high-spheres', '?show=render&shot=1&q=high&cam=-1.5,2.1,15.5,-4.8,1.2,9.3', { screenshot: 'show-render-high-spheres.png', timeout: 90000 });
    const r = await page.evaluate(() => ({ errors: window.__errors.length, fatal: window.__fatal, q: window.__stats().quality, adv: window.__stats().advanced, cam: window.__G.modules.render.worldCamera.position.toArray().map((v) => +v.toFixed(2)) }));
    check('[p2] spheres angle (front-lit materials): error-free, high preset, cam locked', r.errors === 0 && r.fatal === null && r.q === 'high' && r.adv === true && r.cam[0] === -1.5 && r.cam[2] === 15.5, JSON.stringify(r));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p2-show-high-penumbra', '?show=render&shot=1&q=high&cam=-8.5,2.4,13.5,-3.0,3.0,4.0', { screenshot: 'show-render-high-penumbra.png', timeout: 90000 });
    const r = await page.evaluate(() => ({ errors: window.__errors.length, fatal: window.__fatal }));
    check('[p2] penumbra / pillar-shadow angle: error-free', r.errors === 0 && r.fatal === null, JSON.stringify(r));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p2-show-high-top', '?show=render&shot=1&q=high&cam=0.5,58,12,0,0,2', { screenshot: 'show-render-high-top.png', timeout: 90000 });
    const r = await page.evaluate(() => ({ errors: window.__errors.length, fatal: window.__fatal }));
    check('[p2] overhead audit angle: error-free', r.errors === 0 && r.fatal === null, JSON.stringify(r));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p2-show-high-interior', '?show=render&shot=1&q=high&cam=-1.2,1.7,-5.2,-3,1.9,4', { screenshot: 'show-render-high-interior.png', timeout: 90000 });
    const r = await page.evaluate(() => {
      const R = window.__G.modules.render;
      const d = R.getDebug();
      return { errors: window.__errors.length, fatal: window.__fatal, swaps: d.interiorSwaps, probe: d.interiorProbeReady, inside: R.isInsideInterior(R.worldCamera.position), insideFar: R.isInsideInterior({ x: 10, y: 2, z: 10 }), envIntensity: R.scene.environmentIntensity };
    });
    check('[p2] interiorBox camera: inside=true, viewCamera env swap executed (interiorSwaps > 0)', r.errors === 0 && r.fatal === null && r.inside === true && r.insideFar === false && r.swaps > 0 && r.probe === true, JSON.stringify(r));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p2-show-low', '?show=render&shot=1&q=low', { screenshot: 'show-render-low.png', timeout: 90000 });
    const r = await page.evaluate(() => {
      const s = window.__stats();
      return { errors: window.__errors.length, fatal: window.__fatal, stats: s, dynRes: window.__G.quality.dynRes };
    });
    check('[p2] q=low comparison: advanced=true, scale=0.7, dynRes disabled under ?shot=1', r.errors === 0 && r.fatal === null && r.stats.advanced === true && r.stats.softShadows === true && r.stats.scale === 0.7 && r.dynRes === false, JSON.stringify({ a: r.stats.advanced, sc: r.stats.scale, dyn: r.dynRes }));
    check('[p2] q=low renders at 896x503 (70% of 1280x720)', r.stats.res[0] === 896 && r.stats.res[1] === 503, JSON.stringify(r.stats.res));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 7c) PHASE 3 — ?show=mats&shot=1&q=high: panorama + closeups from one page load (one lazy-bake pass)
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('p3-show-mats-high', '?show=mats&shot=1&q=high', { screenshot: 'show-mats-high.png', timeout: 180000 });
    const info = await page.evaluate(() => ({
      errors: window.__errors.length, fatal: window.__fatal, stats: window.__stats(),
      mats: window.__G.modules.mats.stats(), dbg: window.__G.modules.render.getDebug(),
      spheres: window.__G.modules.render.scene.children.filter((o) => String(o.name).startsWith('MatSphere_')).length,
    }));
    check('[p3] ?show=mats q=high: ready, no fatal, no errors', info.fatal === null && info.errors === 0, JSON.stringify(info.dbg));
    check('[p3] q=high: advanced + softShadows + 9-pass pipeline active, mat shader errors 0', info.stats.advanced === true && info.stats.softShadows === true && info.dbg.shaderErrors.mat === 0, JSON.stringify(info.dbg.shaderErrors));
    check('[p3] showcase built: 36 dry/wet spheres, >= 20 lazy GPU bakes, label atlas built', info.spheres === 36 && info.mats.baked >= 20 && info.mats.atlasBuilt === true, JSON.stringify({ spheres: info.spheres, baked: info.mats.baked, atlas: info.mats.atlasBuilt }));
    check('[p3] high baked texture sizes up to 1024', info.mats.bakedSizes.includes(1024), JSON.stringify(info.mats.bakedSizes));

    const cams = [
      ['paint', [-8.4, 2.3, 7.6, -8.4, 0.8, 1.0], 'show-mats-high-paint.png'],
      ['metal', [8.6, 2.3, 7.8, 8.6, 0.8, 1.0], 'show-mats-high-metal.png'],
      ['decals', [-0.9, 1.8, 3.6, -0.9, 1.5, -2.9], 'show-mats-high-decals.png'],
      ['fence', [11.6, 1.9, 12.6, 16.2, 1.25, 2.0], 'show-mats-high-fence.png'],
      ['grating', [-8.4, 1.7, 10.2, -11.2, 0.95, -2.0], 'show-mats-high-grating.png'],
      ['emissive', [10.3, 2.7, 5.8, 10.3, 2.4, -1.9], 'show-mats-high-emissive.png'],
    ];
    for (const [name, cam, file] of cams) {
      await page.evaluate((c) => window.__setShot({ cam: c }), cam);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await page.screenshot({ path: path.join(OUT, file), timeout: 150000 });
    }
    const after = await page.evaluate(() => {
      const R = window.__G.modules.render;
      return { pos: R.worldCamera.position.toArray().map((v) => +v.toFixed(2)), errors: window.__errors.length, fatal: window.__fatal };
    });
    check('[p3] closeup camera passes (paint/metal/decals/fence/grating/emissive) all captured, final cam locked', after.pos[0] === 10.3 && after.pos[2] === 5.8 && after.errors === 0 && after.fatal === null, JSON.stringify(after));
    check('[p3] no console/page errors during high showcase', consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 7d) PHASE 4 — ?show=props / ground / backdrop / level (TIDEGATE-7) + automated geometry audits
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('p4-props', '?show=props&shot=1&q=high', { screenshot: 'show-props-high.png', timeout: 240000 });
    const info = await page.evaluate(() => {
      const G = window.__G; const P = G.modules.props; const s = window.__stats(); const R = G.modules.render;
      const man = R.scene.getObjectByName('HumanRef_1.8m');
      return {
        errors: window.__errors.length, fatal: window.__fatal, stats: s, dbg: R.getDebug(),
        impl: !!P && P.implemented === true && P.stub === false, names: P && P.names ? P.names.length : 0,
        tables: Object.keys(G.tables.PROP_SIZES).length,
        badgeHidden: document.getElementById('show-badge').hidden,
        man: !!man, manH: man ? Math.max(...man.children.map((m) => m.position.y + 0.15)) : 0,
        dyn: R.scene.children.filter((o) => o.isMesh && o.userData && o.userData.dynKind).length,
        cams: P && P.camPresets ? P.camPresets : null,
        moduleKeys: Object.keys(G.modules).sort(),
      };
    });
    check('[p4] ?show=props q=high: ready, no fatal, no errors', info.fatal === null && info.errors === 0, JSON.stringify(info.dbg));
    check('[p4][p10][p11] props module implements all 49 PROP_SIZES recipes (30 + 9 Phase 9 + 7 Phase 10 clutter/outer-zone kit + 3 Phase 11 hall interior kit)', info.impl && info.names === 49 && info.tables === 49, JSON.stringify({ impl: info.impl, names: info.names }));
    check('[p4] props showcase: 1.8 m human reference + dynamic relay/pylon rings instantiated', info.man === true && info.manH > 1.6 && info.manH < 1.95 && info.dyn >= 4, JSON.stringify({ man: info.man, h: +info.manH.toFixed(2), dyn: info.dyn }));
    check('[p4] props showcase renders real merged geometry (tris > 60000, calls > 20)', info.stats.tris > 60000 && info.stats.calls > 20, JSON.stringify({ tris: info.stats.tris, calls: info.stats.calls }));
    check('[p4] ?show=props: only render/mats/props mounted, pipeline advanced + softShadows, badge hidden', info.moduleKeys.join(',') === 'mats,props,render' && info.stats.advanced === true && info.stats.softShadows === true && info.badgeHidden === true, JSON.stringify(info.moduleKeys));
    for (const [key, file] of [['front', 'show-props-high-front.png'], ['back', 'show-props-high-back.png']]) {
      await page.evaluate((k) => window.__setShot({ cam: window.__G.modules.props.camPresets[k] }), key);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await page.screenshot({ path: path.join(OUT, file), timeout: 150000 });
    }
    const after = await page.evaluate(() => {
      const c = window.__G.modules.render.worldCamera; const back = window.__G.modules.props.camPresets.back;
      return { pos: [c.position.x, c.position.y, c.position.z].map((v) => +v.toFixed(2)), back, errors: window.__errors.length, fatal: window.__fatal };
    });
    check('[p4] props 360° views (overview / front / back) captured, final cam locked on back preset', after.pos[0] === after.back[0] && after.pos[1] === after.back[1] && after.pos[2] === after.back[2] && after.errors === 0 && after.fatal === null, JSON.stringify(after));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p4-ground-high', '?show=ground&shot=1&q=high', { screenshot: 'show-ground-high.png', timeout: 240000 });
    const info = await page.evaluate(() => {
      const G = window.__G; const GD = G.modules.ground; const R = G.modules.render; const s = window.__stats();
      return {
        errors: window.__errors.length, fatal: window.__fatal, stats: s, dbg: GD.getDebug(), rdbg: R.getDebug(),
        gd: {
          hasMask: GD.mask instanceof Uint8Array, maskLen: GD.mask.length,
          sharedArray: !!(GD.maskTexture && GD.maskTexture.image && GD.maskTexture.image.data === GD.mask),
          hasSplash: !!GD._splash, splashCount: GD._splash ? GD._splash.geometry.instanceCount : 0,
          rtW: GD._planarRT ? GD._planarRT.width : 0, rtH: GD._planarRT ? GD._planarRT.height : 0, rtType: GD._planarRT ? GD._planarRT.texture.type : 0,
          mirrorY: GD._mirrorCam ? +GD._mirrorCam.position.y.toFixed(2) : 0,
          cams: GD.camPresets || null,
          impl: GD.implemented === true && GD.stub === false, pad: !!R.scene.getObjectByName('TestPadFloor'),
        },
        moduleKeys: Object.keys(G.modules).sort(),
      };
    });
    const d = info.dbg;
    check('[p4] ?show=ground q=high: ready, no fatal, no errors', info.fatal === null && info.errors === 0, JSON.stringify(info.rdbg && info.rdbg.shaderErrors));
    check('[p4] ground: single shared 160x160 RGBA mask drives isPuddle/wetnessAt AND the GPU DataTexture', info.gd.hasMask && info.gd.maskLen === 160 * 160 * 4 && info.gd.sharedArray === true, JSON.stringify({ len: info.gd.maskLen, shared: info.gd.sharedArray }));
    check('[p4] ground mask: main puddle wet (isPuddle=true, wetness=1, depth>0.2) vs dry yard (isPuddle=false, wetness<0.7)', d.isPuddleAtPuddleCenter === true && d.isPuddleDry === false && d.wetnessCenter === 1 && d.wetnessDry < 0.7 && d.puddleDepthCenter > 0.2, JSON.stringify(d));
    check('[p4] planar reflection active at q=high: reflActive=true, planar=0.5, HalfFloat mipmapped RT, mirror cam below y=0', d.reflActive === true && d.planar === 0.5 && info.gd.rtW > 0 && info.gd.rtH > 0 && info.gd.rtType === 1016 && info.gd.mirrorY < 0, JSON.stringify({ a: d.reflActive, p: d.planar, rt: [info.gd.rtW, info.gd.rtH, info.gd.rtType], my: info.gd.mirrorY }));
    check('[p4] ground splash particle system present; no test pad under the stage', info.gd.hasSplash && info.gd.splashCount >= 100 && info.gd.pad === false, JSON.stringify({ splash: info.gd.splashCount, pad: info.gd.pad }));
    check('[p4] ground showcase: modules render/mats/ground only, advanced + softShadows, shader errors 0', info.moduleKeys.join(',') === 'ground,mats,render' && info.stats.advanced === true && info.stats.softShadows === true && Object.values(info.rdbg.shaderErrors).reduce((a, b) => a + b, 0) === 0, JSON.stringify({ mods: info.moduleKeys, se: info.rdbg.shaderErrors }));
    // seam / expansion-joint overview closeup
    await page.evaluate(() => window.__setShot({ cam: window.__G.modules.ground.camPresets.seams }));
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: path.join(OUT, 'show-ground-high-seams.png'), timeout: 150000 });
    const after = await page.evaluate(() => {
      const c = window.__G.modules.render.worldCamera; const cam = window.__G.modules.ground.camPresets.seams;
      return { pos: [c.position.x, c.position.y, c.position.z], cam, errors: window.__errors.length, fatal: window.__fatal, refl: window.__G.modules.ground.getDebug().reflActive };
    });
    check('[p4] ground seams closeup captured, cam locked, reflection still active', after.pos[0] === after.cam[0] && after.pos[1] === after.cam[1] && after.pos[2] === after.cam[2] && after.refl === true && after.errors === 0 && after.fatal === null, JSON.stringify(after));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p4-backdrop', '?show=backdrop&shot=1&q=high', { screenshot: 'show-backdrop-sea.png', timeout: 240000 });
    const info = await page.evaluate(() => {
      const G = window.__G; const BD = G.modules.backdrop; const R = G.modules.render; const s = window.__stats();
      const h = (t) => BD.seaHeightAt(8, 58, t);
      return {
        errors: window.__errors.length, fatal: window.__fatal, stats: s, dbg: BD.getDebug(), rdbg: R.getDebug(),
        impl: BD.implemented === true && BD.stub === false, pad: !!R.scene.getObjectByName('TestPadFloor'),
        h0: h(0), h1: h(1.3), hFar: BD.seaHeightAt(-60, 90, 0.7), hOrigin: BD.seaHeightAt(0, 0, 0.7),
        noRefl: BD.noReflectMeshes ? BD.noReflectMeshes.length : 0,
        cams: BD.camPresets || null, moduleKeys: Object.keys(G.modules).sort(),
      };
    });
    const d = info.dbg;
    check('[p4] ?show=backdrop q=high: ready, no fatal, no errors', info.fatal === null && info.errors === 0, JSON.stringify(info.rdbg && info.rdbg.shaderErrors));
    check('[p4][p8] backdrop counts: 4 Gerstner vertex waves, >=6 detail waves, 18000 fine rain streaks, 17 beacons (skyline + far freighter + shipyard gantries + high masts), 12 birds, 1 floating skiff, sea y=-1.6', d.waves === 4 && d.detailWaves >= 6 && d.rainCount === 18000 && d.beacons === 17 && d.birds === 12 && d.floaters === 1 && d.seaY === -1.6, JSON.stringify(d));
    check('[p10] micro-rain: 18000 double-sided hairline streaks (0.31–0.53 m, 0.92 px minimum footprint, low alpha 0.012 base / 0.20 backlit — open sun-facing air only, roof band ×0.16–1 and low-altitude clutter ×0.32–1 dimmed — per-streak vertex cull (both quad vertices agree), 28×18×28 box, fragment-exact interiorBox kill', d.rainCount === 18000 && d.rainStreak === 0.42 && d.rainWidth === 0.0022 && d.rainMinPx === 0.92 && d.rainDoubleSided === true && d.rainBox[0] === 28 && d.rainBox[1] === 18 && d.rainBox[2] === 28 && d.rainFragmentInteriorCull === true && d.rainAlphaBase === 0.012 && d.rainAlphaBack === 0.2 && d.rainPerInstanceCull === true && d.rainRoofShade === true && d.rainRoofUvXZ === true && d.rainInteriorBox.min[0] === 10.16 && d.rainInteriorBox.max[1] === 14.56, JSON.stringify({ n: d.rainCount, st: d.rainStreak, w: d.rainWidth, px: d.rainMinPx, ds: d.rainDoubleSided, box: d.rainBox, cull: d.rainFragmentInteriorCull, a: [d.rainAlphaBase, d.rainAlphaBack] }));
    check('[p4] CPU seaHeightAt mirrors the GPU sea: animated in time and space, finite', Number.isFinite(info.h0) && Number.isFinite(info.h1) && Math.abs(info.h1 - info.h0) > 1e-3 && Math.abs(info.h0 - info.hOrigin) > 1e-3 && Math.abs(info.h0) < 2.5, JSON.stringify({ h0: +info.h0.toFixed(3), h1: +info.h1.toFixed(3), far: +info.hFar.toFixed(3), o: +info.hOrigin.toFixed(3) }));
    check('[p4] backdrop exposes no-reflect meshes (sea + rain) for the ground planar pass; no test pad', info.noRefl >= 2 && info.pad === false && info.impl === true, JSON.stringify({ noRefl: info.noRefl, pad: info.pad }));
    check('[p4] backdrop showcase: modules render/mats/backdrop only, advanced + softShadows, shader errors 0', info.moduleKeys.join(',') === 'backdrop,mats,render' && info.stats.advanced === true && info.stats.softShadows === true && Object.values(info.rdbg.shaderErrors).reduce((a, b) => a + b, 0) === 0, JSON.stringify({ mods: info.moduleKeys, se: info.rdbg.shaderErrors }));
    await page.evaluate(() => window.__setShot({ cam: window.__G.modules.backdrop.camPresets.skyline }));
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: path.join(OUT, 'show-backdrop-skyline.png'), timeout: 150000 });
    const after = await page.evaluate(() => {
      const c = window.__G.modules.render.worldCamera; const cam = window.__G.modules.backdrop.camPresets.skyline;
      return { pos: [c.position.x, c.position.y, c.position.z], cam, errors: window.__errors.length, fatal: window.__fatal };
    });
    check('[p4] backdrop skyline view captured, cam locked, error-free', after.pos[0] === after.cam[0] && after.pos[1] === after.cam[1] && after.pos[2] === after.cam[2] && after.errors === 0 && after.fatal === null, JSON.stringify(after));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p4-level-high', '?show=level&shot=1&q=high', { screenshot: 'level-v2-shoreline.png', timeout: 420000 });
    const info = await page.evaluate(() => {
      const G = window.__G; const R = G.modules.render; const L = G.modules.level; const P = G.modules.physics;
      const GD = G.modules.ground; const BD = G.modules.backdrop; const M = G.modules.mats; const FC = G.tables.FLOW_CONFIG;
      const scene = R.scene; const s = window.__stats(); const rdbg = R.getDebug();
      const infoBoxOf = (fc) => fc.world.shed.interiorBox;
      let pointLights = 0, pointShadow = 0, dirLights = 0, dirShadow = 0;
      scene.traverse((o) => { if (o.isPointLight) { pointLights++; if (o.castShadow) pointShadow++; } if (o.isDirectionalLight) { dirLights++; if (o.castShadow) dirShadow++; } });
      const hc = R.worldCamera.position;
      const out = {
        errors: window.__errors.map((e) => (e && e.message ? e.message : String(e)).slice(0, 160)), fatal: window.__fatal,
        stats: s, rdbg, pstats: P.stats(), lvl: L.stats(), mstats: M.stats(), gdbg: GD.getDebug(), bdbg: BD.getDebug(),
        mode: s.mode, quality: s.quality, moduleKeys: Object.keys(G.modules).sort(),
        lights: { pointLights, pointShadow, dirLights, dirShadow },
        interiorBoxes: L.interiorBoxes, shedBox: FC.world.shed.interiorBox,
        homeCam: [hc.x, hc.y, hc.z].map((v) => +v.toFixed(2)), v2: FC && L.camPresets ? L.camPresets.v2 : null,
        cams: L.camPresets || null,
        placements: L.placements.length,
        relayCount: L.placements.filter((p) => p.name === 'relay_node').length,
        stairCount: L.placements.filter((p) => p.name === 'stair_module').length,
        uniqueProps: new Set(L.placements.map((p) => p.name)).size,
        grand: L.getDebug().grand,
        camKeys: Object.keys(L.camPresets || {}),
      };
      // 1) unintended prop-prop AABB interpenetration (structural colliders are expected to touch)
      const structTags = new Set(['struct', 'deck', 'rail', 'boundary', 'seawall', 'quay', 'parapet', 'shed_wall', 'shed_floor', 'shed_column', 'jetty_rail', 'stair', 'stair_rail', 'stair_col', 'stair_rail_s1', 'bridge_rail', 'bridge_pipe', 'gantry', 'boarding_stop', 'roof_stop', 'roof_edge']);
      const props = L.colliders.filter((c) => !structTags.has(c.tag));
      out.overlaps = [];
      for (let i = 0; i < props.length; i++) for (let j = i + 1; j < props.length; j++) {
        const a = props[i], b = props[j];
        const ox = Math.min(a.max[0], b.max[0]) - Math.max(a.min[0], b.min[0]);
        const oy = Math.min(a.max[1], b.max[1]) - Math.max(a.min[1], b.min[1]);
        const oz = Math.min(a.max[2], b.max[2]) - Math.max(a.min[2], b.min[2]);
        if (ox > 0.05 && oy > 0.05 && oz > 0.05) out.overlaps.push([a.tag, b.tag, +ox.toFixed(2), +oy.toFixed(2), +oz.toFixed(2)]);
      }
      // 2) Phase 9 REAL-MESH grounding audit: every placement's rendered-geometry Box3.min.y (captured pre-merge) must
      //    rest on yard 0 / deck 3.2 / shed floor 0.025 / a supporting collider top (and that support must exist for stacks)
      out.floating = [];
      out.visBoxCount = 0;
      for (const pl of L.placements) {
        if (pl.name === 'extraction_skiff') continue;
        const vb = pl.visBox;
        if (!vb) { out.floating.push([pl.name, 'missing visBox']); continue; }
        out.visBoxCount++;
        const y = pl.y;
        const baseY = Math.abs(y - 3.2) < 0.005 ? 3.2 : (Math.abs(y - 0.025) < 0.005 ? 0.025 : (Math.abs(y) < 0.005 ? 0 : y));
        let ok = Math.abs(vb.min[1] - baseY) <= 0.035;
        if (ok && y > 0.05) {
          ok = L.colliders.some((c) => Math.abs(c.max[1] - y) < 0.04 &&
            vb.min[0] < c.max[0] - 0.1 && vb.max[0] > c.min[0] + 0.1 && vb.min[2] < c.max[2] - 0.1 && vb.max[2] > c.min[2] + 0.1);
        }
        if (!ok) out.floating.push([pl.name, +pl.x.toFixed(1), +y.toFixed(2), +pl.z.toFixed(1), 'visMinY=' + vb.min[1], 'baseY=' + baseY]);
      }
      // 2b) stair tower (Phase 9) must not intersect any prop collider / shed column collider
      out.stairClash = [];
      const stairC = L.colliders.filter((c) => c.tag === 'stair' || c.tag === 'roof_stop');
      const others = L.colliders.filter((c) => c.tag !== 'stair' && c.tag !== 'roof_stop' && c.tag !== 'roof_edge' && c.tag !== 'stair_rail_s1' && c.tag !== 'bridge_rail' && c.tag !== 'bridge_pipe' && !['shed_wall', 'deck', 'shed_floor', 'block'].includes(c.tag));
      for (const a of stairC) for (const b of others) {
        const ox = Math.min(a.max[0], b.max[0]) - Math.max(a.min[0], b.min[0]);
        const oy = Math.min(a.max[1], b.max[1]) - Math.max(a.min[1], b.min[1]);
        const oz = Math.min(a.max[2], b.max[2]) - Math.max(a.min[2], b.min[2]);
        if (ox > 0.05 && oy > 0.05 && oz > 0.05) out.stairClash.push([a.tag, b.tag, +ox.toFixed(2), +oy.toFixed(2), +oz.toFixed(2)]);
      }
      // 3) nav BFS connectivity from playerStart
      const O = FC.mission.objectives;
      const start = FC.flow.playerStart.pos;
      const pts = {
        relay_s: O.relay_s.pos, relay_b: O.relay_b.pos, relay_j: O.relay_j.pos, extract: O.extract.pos,
        underDeck: [-26, 0, -16], stairABase: [-8.5, 0, -11], stairBBase: [-20, 0, -1.5], corridor: [-2, 0, -14],
        shedPortal: [20, 0, -4], shedWestDoor: [10, 0, -18], jettyMouth: [8, 0, 25],
        yardMid: [10, 0, 14], eastLane: [19.5, 0, 10], stairTowerSouth: [27.35, 0, 5.2], pumpSide: [24, 0, 4.5],
        alleySouth: [-1.97, 0, 21.2], alleyMid: [-1.97, 0, 17.0], alleyNorth: [-1.97, 0, 12.6], nwAlley: [-15.7, 0, 7.0], nwLaneE: [-9.9, 0, 2.0], crossQuay: [-30, 0, 21.5],
      };
      out.nav = {};
      for (const [k, p] of Object.entries(pts)) { const r = P.findNavPath(start, p); out.nav[k] = { reachable: r.reachable, hops: r.hops, layer: r.goal ? r.goal.layer : -1 }; }
      // 4) clearance rings at the 4 interaction points (boundary / structural colliders whitelisted)
      const allowed = new Set(['relay_s1', 'relay_b2', 'relay_j3', 'jetty_rail', 'rail', 'boundary', 'seawall', 'quay', 'parapet', 'shed_wall', 'deck', 'shed_floor', 'jetty', 'struct', 'jetty_lamp', 'deck_light', 'boarding_stop', 'roof_stop', 'roof_edge', 'stair_rail', 'stair_rail_s1', 'stair_col', 'bridge_rail', 'bridge_pipe']);
      const ring = (p, rad, ignore) => P.clearanceViolations(p[0], p[1], p[2], rad, ignore).filter((v) => !allowed.has(v.tag)).map((v) => [v.tag, +v.dist.toFixed(2)]);
      out.clearance = {
        relay_s: ring(O.relay_s.pos, 2.4, 'relay_s1'), relay_b: ring(O.relay_b.pos, 2.4, 'relay_b2'),
        relay_j: ring(O.relay_j.pos, 2.4, 'relay_j3'), extract: ring(O.extract.pos, 2.6, 'relay_j3'),
      };
      // 5) support heights (stairs / deck / shed floor / under-deck clear space / yard)
      out.sup = {
        stairATop: +P.supportHeight(-13.6, -10.75, 2.9).toFixed(2),
        stairABase: +P.supportHeight(-8.4, -10.75, 0).toFixed(2),
        stairBTop: +P.supportHeight(-20.25, -6.6, 2.9).toFixed(2),
        deck: +P.supportHeight(-21, -15, 3.2).toFixed(2),
        shedFloor: +P.supportHeight(20, -10, 0).toFixed(3),
        underDeck: +P.supportHeight(-26, -16, 0).toFixed(2),
        yard: +P.supportHeight(8, 30, 0).toFixed(2),
      };
      // Phase 10 continuous inclined planes + full walkable gable roof samples
      const rampSamples = [];
      for (let i = 0; i <= 8; i++) { const z = 2.5 - i * 0.65; rampSamples.push(+(P.supportHeight(27.35, z, Math.max(0, 2.88 * ((2.5 - z) / 5.2)))).toFixed(3)); }
      out.towerSup = {
        base: +P.supportHeight(27.35, 2.45, 0).toFixed(2), mid: +P.supportHeight(27.35, -0.10, 1.44).toFixed(2),
        l1: +P.supportHeight(27.35, -3.00, 2.88).toFixed(2), l2: +P.supportHeight(28.95, 3.10, 5.76).toFixed(2),
        bridge: +P.supportHeight(27.35, 0.00, 11.52).toFixed(2), roof: +P.supportHeight(27.45, -9.60, 12.95).toFixed(2),
        roofPlane: +P.supportHeight(30.0, -8.0, 12.6).toFixed(2), roofRidge: +P.supportHeight(30.0, -16.0, 14.7).toFixed(2), roofNorth: +P.supportHeight(30.0, -22.0, 12.9).toFixed(2),
        sea: P.footingAt(20, 30, 0).supported, deckTop: P.footingAt(-26, -16, 3.2).height, underDeckTop: P.footingAt(-26, -16, 0).height,
        walkDeck: P.isWalkableAt(-26, -16, 3.2), walkUnder: P.isWalkableAt(-26, -16, 0), walkRoof: P.isWalkableAt(27.45, -6.5, 12.2), walkRoofOutside: P.isWalkableAt(32.0, -12.0, 13.62), walkSea: P.isWalkableAt(20, 30, 0),
        rampSamples, rampMaxStep: Math.max(...rampSamples.slice(1).map((v, i) => Math.abs(v - rampSamples[i]))),
        board: { on: +P.supportHeight(8, 50.8, 0).toFixed(3), edge: +P.supportHeight(8, 51.2, 0).toFixed(3), footing: P.footingAt(8, 51.2, 0).height },
      };
      const tm = L.placements.find((q) => q.name === 'sentry_mount');
      out.mountSeat = { visMaxY: tm ? tm.visBox.max[1] : null, spawnY: FC.world.spawns.sentries.se1[1], deckSpawnY: FC.world.spawns.sentries.deck[1], tmSeat: tm ? tm.seat : null, debug: L.getDebug().grand.sentrySeat };
      out.interiorCull = { box: infoBoxOf(FC), rain: BD.getDebug(), splash: GD.splashInteriorAt(20, -10), splashDebug: GD.getDebug() };
      out.outer = { count: L.placements.filter((q) => q.outer).length, kinds: [...new Set(L.placements.filter((q) => q.outer).map((q) => q.name))], debug: L.getDebug().grand.outerZone };
      out.p10props = ['ibc_tote', 'sandbag_wall', 'traffic_cone', 'warning_sign', 'port_office', 'storage_tank', 'harbor_lighthouse'].map((n) => [n, L.placements.filter((q) => q.name === n).length]);
      out.farView = { northernContainers: L.placements.filter((q) => q.outer && q.name === 'container40' && q.z < -30).length, outerLightMasts: L.placements.filter((q) => q.outer && q.name === 'light_mast').length };
      // 6) raycast surface classification
      const R0 = (o) => P.raycast(o, [0, -1, 0], 30);
      const pick = (r) => (r ? [r.surface, r.tag, +r.point[1].toFixed(2)] : null);
      out.rays = { jetty: pick(R0([8, 1.7, 44])), puddle: pick(R0([-8, 1.7, 15])), shedFloor: pick(R0([20, 1.7, -10])), deck: pick(R0([-21, 6, -15])) };
      // 7) capsule resolve smoke test: blocked by the shed west wall while sliding along Z; ramp height field rises on stair A
      const rA = P.resolveHorizontal([9.0, 0, -8.0], 0.6, 0.4, 0, 0.3, 1.7, 0.5);
      const rB = P.resolveHorizontal([-11.4, 0, -10.75], -0.12, 0, 1.95, 0.3, 1.7, 0.5);
      out.resolve = { x: +rA.x.toFixed(2), z: +rA.z.toFixed(2), rampX: +rB.x.toFixed(2), rampFeet: +rB.feet.toFixed(2), rampSup: +P.supportHeight(rB.x, -10.75, rB.feet).toFixed(2) };
      // 8) interior wetness gate: interior recipes carry uSlP1.w = 1 (dry indoors, no rain film / bead bumps)
      const slU = (n) => { const mm = M.world(n); return mm && mm.userData && mm.userData.sl ? mm.userData.sl.uniforms.uSlP1.value[3] : -1; };
      out.interiorGate = { epoxy: slU('epoxy_floor'), concrete: slU('concrete_quay') };
      // ——— Phase 11 audits ———
      {
        const g11 = L.getDebug().grand;
        // 1) container decals: strict inset (>= 0.25 m) from corner posts / top & bottom rails, zero rear-wall overflow
        const dec = { quads: 0, minMargin: 99, bad: [], rear: 0, containerCount: 0 };
        for (const pl of L.placements) {
          if (!/^container(20|40)(_open)?$/.test(pl.name) || pl.outer) continue;
          dec.containerCount++;
          const Lc = pl.name.startsWith('container40') ? 12.19 : 6.06, Wc = 2.44;
          for (const q of (pl.decalQuads || [])) {
            dec.quads++;
            const onSide = Math.abs(Math.abs(q.z) - (Wc / 2 + 0.005)) < 0.02;
            const onRear = Math.abs(q.x + Lc / 2 + 0.005) < 0.02;
            let m = -99;
            if (onSide) {
              const postIn = Lc / 2 - 0.14; const x0 = q.x - q.w / 2, x1 = q.x + q.w / 2, y0 = q.y - q.h / 2, y1 = q.y + q.h / 2;
              m = Math.min(x0 + postIn, postIn - x1, y0 - 0.10, 2.49 - y1);
            } else if (onRear) {
              dec.rear++;
              const postIn = Wc / 2 - 0.14; const z0 = q.z - q.w / 2, z1 = q.z + q.w / 2, y0 = q.y - q.h / 2, y1 = q.y + q.h / 2;
              m = Math.min(z0 + postIn, postIn - z1, y0 - 0.10, 2.49 - y1);
            }
            if (m < dec.minMargin) dec.minMargin = m;
            if (m < 0.25) dec.bad.push([pl.name, q.labelId, +m.toFixed(3)]);
          }
        }
        dec.minMargin = +dec.minMargin.toFixed(3);
        // 2) pass-through containers vs gantry legs + diagonal braces (world Box3 disjoint)
        const openC = L.placements.filter((p) => p.name.endsWith('_open'));
        const braceHits = [];
        for (const oc of openC) for (const b of g11.gantryBraces) {
          const ox = Math.min(oc.visBox.max[0], b.max[0]) - Math.max(oc.visBox.min[0], b.min[0]);
          const oy = Math.min(oc.visBox.max[1], b.max[1]) - Math.max(oc.visBox.min[1], b.min[1]);
          const oz = Math.min(oc.visBox.max[2], b.max[2]) - Math.max(oc.visBox.min[2], b.min[2]);
          if (ox > 0.01 && oy > 0.01 && oz > 0.01) braceHits.push([oc.name, b.gantry, b.kind]);
        }
        // 3) relay beacons: seated on the antenna mast cap, top fully inside the node visBox
        const beacons = g11.relayBeacons.map((b) => {
          const vb = b.visBox; const worldSupportTop = (b.baseY || 0) + b.supportTopY;
          const bottom = b.world[1] - b.half, top = b.world[1] + b.half;
          return { tag: b.tag, topInside: top <= vb.max[1] + 0.005, seatOk: bottom <= worldSupportTop + 0.005 && bottom >= worldSupportTop - 0.03, horizInside: b.world[0] > vb.min[0] && b.world[0] < vb.max[0] && b.world[2] > vb.min[2] && b.world[2] < vb.max[2], gap: +(bottom - worldSupportTop).toFixed(4), nearTop: (vb.max[1] - top) < 0.08, mastOnCabinet: Math.abs(b.mastBaseY - 2.42) < 0.005 };
        });
        // 4) jetty Z=24 seam: raycastBullet heights (BVH deck + lip over the analytic planes)
        const RY = (x, z) => { const h = P.raycastBullet([x, 2.5, z], [0, -1, 0], 6); return h ? { y: +h.point[1].toFixed(4), tag: h.tag, surf: h.surface } : null; };
        const seam = { jetty: RY(8, 24.25), lipMid: RY(8, 23.5), land: RY(8, 22.4), quaySide: RY(20, 24.12), jettyDeep: RY(8, 30.0), guide: g11.jettyDeck };
        // 5) external stair tower: capsule ring walk around the east/south/west ground sides + under-flight pass-through
        const walkTo = (start, wps) => { const p = [start[0], 0, start[1]]; let f = 0; const trace = []; for (const [tx, tz] of wps) { for (let i = 0; i < 160; i++) { const dx = tx - p[0], dz = tz - p[2], d = Math.hypot(dx, dz); if (d < 0.05) break; const st = Math.min(0.06, d); const r = P.resolveHorizontal(p, dx / d * st, dz / d * st, f); p[0] = r.x; p[2] = r.z; f = r.feet; } trace.push([+p[0].toFixed(2), +p[2].toFixed(2), +f.toFixed(2)]); } return trace; };
        const ringWps = [[29.7, 1.85], [29.25, 3.9], [27.6, 4.75], [25.6, 3.6], [25.4, 0.6], [25.4, -2.5]];
        const ringTrace = walkTo([30.9, 0.8], ringWps);
        const under = (() => { const p = [30.9, 0, -1.9]; let f = 0; for (let i = 0; i < 200; i++) { const r = P.resolveHorizontal(p, -0.03, 0, f); p[0] = r.x; p[2] = r.z; f = r.feet; } return [+p[0].toFixed(2), +f.toFixed(2)]; })();
        // ——— Phase 11b (round 5) audits ———
        const stairViol = [];
        for (const f of g11.stairFlights) {
          const zlo = Math.min(f.zFrom, f.zTo), zhi = Math.max(f.zFrom, f.zTo);
          const hAt = (z) => f.yFrom + (f.yTo - f.yFrom) * ((z - f.zFrom) / (f.zTo - f.zFrom));
          for (const m of g11.stairMembers) {
            const z0 = Math.max(zlo, m.z[0]), z1 = Math.min(zhi, m.z[1]);
            if (z1 <= z0) continue;
            if (m.x[1] <= f.cx - 0.65 || m.x[0] >= f.cx + 0.65) continue;
            const hA = hAt(z0), hB = hAt(z1); const ey0 = Math.min(hA, hB), ey1 = Math.max(hA, hB) + 1.85;
            if (Math.min(m.y[1], ey1) - Math.max(m.y[0], ey0) > 0.01) stairViol.push([f.cx, m.kind, m.y[0], m.y[1], +ey0.toFixed(2), +ey1.toFixed(2)]);
          }
        }
        const stairAudit = { members: g11.stairMembers.length, flights: g11.stairFlights.length, violations: stairViol, midBeams: g11.stairSupports.midCrossBeams, brackets: g11.stairSupports.sideBrackets, ties: g11.stairSupports.ties, landingBeams: g11.stairSupports.landingBeams };
        const tr11 = L.placements.find((p) => p.name === 'utility_truck');
        const truck11 = tr11 ? { x: tr11.x, y: tr11.y, z: tr11.z, rotY: tr11.rotY, roofLight: tr11.roofLight, visBox: tr11.visBox, assembly: tr11.assembly } : null;
        const rainDbg11 = BD.getDebug(), gdDbg11 = GD.getDebug();
        // ——— Phase 11c (round 6): static roof-height map + rain / splash cull probes ———
        const r6r = (x, z) => { const rh = BD.rainRoofAt(x, z); return { rh: +rh.toFixed(2), rainBelow: BD.rainCullAt(x, Math.max(0.15, rh - 0.4), z), rainAbove: BD.rainCullAt(x, rh + 0.4, z), splash: GD.splashCullAt(x, z), splashRoof: +GD.splashRoofAt(x, z).toFixed(2) }; };
        const r6c40 = L.placements.find((p) => p.name === 'container40' && !p.outer);
        const r6c20o = L.placements.find((p) => p.name === 'container20_open' && Math.abs(p.z + 17) < 0.1);
        const r6c40o = L.placements.find((p) => p.name === 'container40_open');
        out.r6s = {
          roof: g11.roof, s1StairRails: g11.s1StairRails, deckBraces: g11.deckBraces, roofMap: g11.roofHeightMap,
          s1RailCols: L.colliders.filter((c) => c.tag === 'stair_rail_s1').length,
          roofEdgeCols: L.colliders.filter((c) => c.tag === 'roof_edge' || c.tag === 'roof_stop').length,
          tex: { name: L.roofHeightMap.texture.name, w: L.roofHeightMap.texture.image.width, h: L.roofHeightMap.texture.image.height, bytes: L.roofHeightMap.data.length, flipY: L.roofHeightMap.texture.flipY, isData: !!L.roofHeightMap.texture.isDataTexture, isRGBA: L.roofHeightMap.texture.format === G.THREE.RGBAFormat, covered: L.roofHeightMap.covered, cell: L.roofHeightMap.cell, maxH: L.roofHeightMap.maxH },
          rain: { tex: rainDbg11.rainRoofTex, size: rainDbg11.rainRoofTexSize, shade: rainDbg11.rainRoofShade, cullV: rainDbg11.rainRoofCullVertex, cullF: rainDbg11.rainRoofCullFragment, samples: rainDbg11.rainRoofSamples },
          splash: { tex: gdDbg11.splashRoofTex, size: gdDbg11.splashRoofTexSize, cull: gdDbg11.splashRoofCull, samples: gdDbg11.splashRoofSamples },
          probes: {
            closedStack: r6c40 ? r6r(r6c40.x, r6c40.z) : null, openC40: r6c40o ? r6r(r6c40o.x, r6c40o.z) : null, openC20: r6c20o ? r6r(r6c20o.x, r6c20o.z) : null,
            shedRidge: r6r(24, -16), shedEave: r6r(24, -5), deck: r6r(-25, -15), bridge: r6r(-4, -8), silo: r6r(35.6, 17), yard: r6r(8, 30), yardFront: r6r(20, -1.5),
          },
          cull: { rainCount: rainDbg11.rainCullCount, rainTags: rainDbg11.rainCullBoxes.map((b) => b.tag), splashCount: gdDbg11.splashCullCount, splashTags: gdDbg11.splashCullBoxes.map((b) => b.tag) },
        };
        // ——— Phase 11d (round 7): roof-height pixel map, skybridge static audit, outer-zone cull + grid stats ———
        const r7map = L.roofHeightMap;
        const r7tex = (x, z) => { const S7 = r7map.size, ix = Math.floor((x + 40) / 80 * S7), iz = Math.floor((z + 30) / 80 * S7); return +(r7map.data[(iz * S7 + ix) * 4] / 255 * r7map.maxH).toFixed(3); };
        const r7c40o = L.placements.find((p) => p.name === 'container40_open');
        const r7stackTop = {};
        for (const p of L.placements) if (/^container/.test(p.name) && !p.outer) { const kk = p.x.toFixed(2) + ',' + p.z.toFixed(2); r7stackTop[kk] = Math.max(r7stackTop[kk] || 0, p.y + 2.59); }
        const r7three = L.placements.filter((p) => /^container/.test(p.name) && !p.outer && p.y >= 5.1 && Math.abs(r7stackTop[p.x.toFixed(2) + ',' + p.z.toFixed(2)] - (p.y + 2.59)) < 0.01).slice(0, 4);
        out.r7 = {
          outer: g11.outerCull,
          grid: P.gridStats(),
          rain: { instances: rainDbg11.rainInstances, max: rainDbg11.rainMax, qf: rainDbg11.rainQualityFactor, perInstance: rainDbg11.rainPerInstanceCull, uvXZ: rainDbg11.rainRoofUvXZ, shade: rainDbg11.rainRoofShade, cullV: rainDbg11.rainRoofCullVertex, cullF: rainDbg11.rainRoofCullFragment, alphaBase: rainDbg11.rainAlphaBase, alphaBack: rainDbg11.rainAlphaBack, splashUvXZ: gdDbg11.splashRoofUvXZ, reflCadence: gdDbg11.reflCadence },
          roofPix: {
            flipY: r7map.texture.flipY, size: r7map.size, cell: r7map.cell,
            shed: r7tex(24, -16), shedReal: 14.66, shedOutsideZ: r7tex(24, 16), yard: r7tex(8, 30),
            c40open: r7c40o ? r7tex(r7c40o.x, r7c40o.z) : 0, c40openReal: r7c40o ? +(r7c40o.y + 2.59).toFixed(2) : 0,
            three: r7three.map((p) => ({ x: p.x, z: p.z, realTop: +(p.y + 2.59).toFixed(2), tex: r7tex(p.x, p.z) })),
            bridge: r7tex(-4, -7.9), bridgeWalk: r7tex(-4, -5.6), stack17: r7tex(17, 6), yardNeg8: r7tex(-4, 8),
            cpuMirror: [BD.rainRoofAt(24, -16), r7c40o ? BD.rainRoofAt(r7c40o.x, r7c40o.z) : 0, GD.splashRoofAt(24, -16)],
            zFlip: { neg20: BD.rainRoofAt(24, -20), pos20: BD.rainRoofAt(24, 20), silo: BD.rainRoofAt(35.6, 17), bridge: BD.rainRoofAt(-4, -8), bridgeOpp: BD.rainRoofAt(-4, 8) },
          },
          skybridge: g11.skybridge,
          bridgeSup: { walk: +P.supportHeight(-4.0, -6.45, 6.55, 0.28, 0.55).toFixed(3), pipe: [+P.supportHeight(-4.0, -8.55, 7.5, 0.28, 0.55).toFixed(3), +P.supportHeight(-4.0, -7.88, 7.9, 0.28, 0.55).toFixed(3), +P.supportHeight(-4.0, -7.28, 8.25, 0.28, 0.55).toFixed(3)], walkDeck: P.isWalkableAt(-4.0, -6.45, 6.52), walkPipe: P.isWalkableAt(-4.0, -7.28, 8.22), underBridge: P.isWalkableAt(-4.0, -8.0, 0.0) },
        };
        const cull = {
          levelTags: g11.rainCullBoxes.map((b) => b.tag),
          rainCount: rainDbg11.rainCullCount, rainTags: rainDbg11.rainCullBoxes.map((b) => b.tag), rainFrag: rainDbg11.rainFragmentInteriorCull, rainVert: rainDbg11.rainVertexInteriorCull,
          splashCount: gdDbg11.splashCullCount, splashTags: gdDbg11.splashCullBoxes.map((b) => b.tag), splashV: gdDbg11.splashVertexHasInteriorCull,
          tests: {
            rain: { shed: BD.rainCullAt(20, 2, -10), c40: BD.rainCullAt(10.5, 1.2, 5.0), c20a: BD.rainCullAt(-5.5, 1.2, 3.5), c20b: BD.rainCullAt(6.0, 1.2, -17.0), aboveRoof: BD.rainCullAt(10.5, 3.4, 5.0), underDeck: BD.rainCullAt(-25, 1.5, -15), onDeck: BD.rainCullAt(-25, 3.3, -15), sky: BD.rainCullAt(8, 5, 30) },
            splash: { shed: GD.splashCullAt(20, -10), c40: GD.splashCullAt(10.5, 5.0), c20b: GD.splashCullAt(6.0, -17.0), underDeck: GD.splashCullAt(-25, -15), outside: GD.splashCullAt(8, 30) },
          },
        };
        // S-1 stair mouths: vertical BVH probes from y=4.3 down to 3.05 (the old edge-trim band 3.13..3.21) at the two
        // overhang bands of hole B (x −20.76..−20.65 / −19.35..−19.24, trim 1.52 m vs 1.30 m stair) and at hole A's east
        // edge (x=−12) must hit nothing; a probe over the stair top itself lands flush at deck level y=3.2 (d=1.10).
        const vprobe = (x, z) => { const h = P.raycastBullet([x, 4.3, z], [0, -1, 0], 1.25); return h ? { tag: h.tag, d: +h.dist.toFixed(3), y: +h.point[1].toFixed(3) } : null; };
        const mouth = { A: vprobe(-12.0, -11.0), Bw: vprobe(-20.71, -5.985), Be: vprobe(-19.29, -5.985), Btop: vprobe(-20.0, -6.0) };
        out.p11 = {
          dec, openContainers: openC.map((p) => [p.name, p.x, p.z]), braceHits, beacons, seam, supports: g11.stairSupports,
          ring: { wps: ringWps, trace: ringTrace }, under,
          navAround: [P.isWalkableAt(29.0, 0, 0), P.isWalkableAt(25.4, 0, 0), P.isWalkableAt(25.4, -2.6, 0), P.isWalkableAt(28.95, 3.1, 0), P.isWalkableAt(28.95, -3.3, 0)],
          pumps: g11.pumpLoops.map((p) => ({ x: p.x, z: p.z, visTop: p.visBox.max[1], visMinY: p.visBox.min[1], loop: p.loop })),
          stairAudit, truck11, ibcs: L.placements.filter((p) => p.name === 'ibc_tote').map((p) => ({ x: p.x, y: p.y, z: p.z, visBox: p.visBox, ibc: p.ibc })), cull, mouth, supportPosts: g11.supportPosts, tankLadders: g11.tankLadders, tankManifold: g11.tankManifold,
          interior: { count: g11.interiorProps.length, kinds: [...new Set(g11.interiorProps.map((p) => p.name))].sort(), badGround: g11.interiorProps.filter((p) => !(Math.abs(p.visBox.min[1] - 0.025) <= 0.035 || (p.y > 0.05 && Math.abs(p.visBox.min[1] - p.y) <= 0.012))).map((p) => [p.name, p.x, p.y, p.z, p.visBox.min[1]]) },
        };
      }
      out.grand2 = L.getDebug().grand;
      out.gdbg2 = GD.getDebug();
      out.bdbg2 = BD.getDebug();
      return out;
    });
    const failedNav = Object.entries(info.nav).filter(([, v]) => !v.reachable).map(([k]) => k);
    const badClear = Object.entries(info.clearance).filter(([, v]) => v.length > 0);
    check('[p4] ?show=level q=high: ready, no fatal, no errors', info.fatal === null && info.errors.length === 0, JSON.stringify(info.errors || info.rdbg.shaderErrors));
    check('[p4] mode show:level, high preset, 9-pass pipeline advanced + softShadows, all shader error buckets 0', info.mode === 'show:level' && info.quality === 'high' && info.stats.advanced === true && info.stats.softShadows === true && Object.values(info.rdbg.shaderErrors).reduce((a, b) => a + b, 0) === 0, JSON.stringify({ m: info.mode, q: info.quality, se: info.rdbg.shaderErrors }));
    check('[p4] level showcase mounts backdrop/ground/level/mats/physics/props/render (7 modules)', info.moduleKeys.join(',') === 'backdrop,ground,level,mats,physics,props,render', info.moduleKeys.join(','));
    check('[p10] physics built from level colliders: colliders match, 10 ramps (2 main stairs + 4 tower flights + bridge + roof walkway + 2 continuous roof slopes), triangle BVH built (>= 400k tris), nav grids populated', info.pstats.built === true && info.pstats.colliders === info.lvl.colliders && info.pstats.colliders > 290 && info.pstats.ramps === 10 && info.pstats.bvhTris >= 400000 && info.pstats.bvhNodes > 1000 && info.pstats.bvhMs < 1500 && info.pstats.navWalkableGround > 5000 && info.pstats.navWalkableDeck > 1000, JSON.stringify(info.pstats));
    check('[p4] level composition: relay_node x3 + stair_module x2 placed, >= 22 distinct prop types, dynamic relay/pylon rings live', info.relayCount === 3 && info.stairCount === 2 && info.uniqueProps >= 22 && info.lvl.dynamic >= 4, JSON.stringify({ relay: info.relayCount, stairs: info.stairCount, uniq: info.uniqueProps, dyn: info.lvl.dynamic }));
    check('[p4] lighting budget: 1 shadow-casting directional (golden-dusk sun) + 5 static non-shadow point lights + 6-light pool = 11 PointLights, 0 point shadows', info.lights.dirShadow === 1 && info.lights.pointLights === 11 && info.lights.pointShadow === 0, JSON.stringify(info.lights));
    check('[p8][p9][p10][p11][audit] grand architecture + density/outer kit: colliders >= 380, placements >= 250, dynamic rings >= 10; bullet BVH >= 400k real triangles (relay shells included); 49 prop types; grand camera preset', info.lvl.colliders >= 380 && info.lvl.placements >= 250 && info.lvl.dynamic >= 10 && info.grand.bulletTris >= 400000 && info.grand.bulletMeshes > 1000 && info.grand.relayStaticIncluded === true && info.grand.propCount === 49 && info.camKeys.includes('grand'), JSON.stringify({ col: info.lvl.colliders, pl: info.lvl.placements, dyn: info.lvl.dynamic, g: info.grand, ck: info.camKeys }));
    check('[p4] interiorBoxes[0] registered from FLOW_CONFIG shed box; interior probe captured (render.onLevelReady)', JSON.stringify(info.interiorBoxes) === JSON.stringify([info.shedBox]) && info.rdbg.interiorProbeReady === true, JSON.stringify({ ib: info.interiorBoxes, probe: info.rdbg.interiorProbeReady }));
    check('[p4] interior wetness gate: epoxy_floor flagged interior (uSlP1.w=1, dry / no beads), concrete_quay stays outdoor (0)', info.interiorGate.epoxy === 1 && info.interiorGate.concrete === 0, JSON.stringify(info.interiorGate));
    check('[p4] world materials lazily GPU-baked for the level (>= 25 recipes) + decal atlas built', info.mstats.baked >= 25 && info.mstats.atlasBuilt === true, JSON.stringify({ baked: info.mstats.baked, atlas: info.mstats.atlasBuilt }));
    check('[p4][p9][p10] ground + backdrop live: puddle mask shared, planar reflection on wet lanes (reflectiveWetLanes), Canvas road markings, 18000 hairline rain streaks, skyline running', info.gdbg.reflActive === true && info.gdbg.planar === 0.5 && info.gdbg.isPuddleAtPuddleCenter === true && info.gdbg.reflectiveWetLanes === true && info.gdbg.markTexture === true && info.gdbg.markCanvas === 1024 && info.bdbg.waves === 4 && info.bdbg.rainCount === 18000 && info.bdbg.floaters === 1, JSON.stringify({ g: info.gdbg, b: info.bdbg }));
    check('[p4][audit] zero unintended prop-prop AABB interpenetration', info.overlaps.length === 0, JSON.stringify(info.overlaps).slice(0, 400));
    check('[p9][audit] REAL-MESH Box3 grounding: every placement visBox.min.y rests on yard 0 / deck 3.2 / shed floor 0.025 / supporting collider top (zero floating containers or hardware)', info.visBoxCount === info.placements - 1 && info.floating.length === 0, JSON.stringify(info.floating).slice(0, 500));
    check('[p10][audit] south-wall stair tower: zero prop clash; 4 flights × 8 treads (0.65 × 0.36, 1.30 m lanes) driven by a SMOOTH CONTINUOUS ramp (equal-height sample steps, base 0.03 → mid 1.44 → landings 2.88/5.76/8.64/11.52 → bridge 11.52 → roof walkway 13.02)', info.stairClash.length === 0 && info.grand.stairTower.flights === 4 && info.grand.stairs.mode === 'continuous_inclined_plane' && info.grand.stairs.stepBlocksInPhysics === 0 && Math.abs(info.towerSup.base - 0.028) < 0.02 && info.towerSup.mid === 1.44 && info.towerSup.l1 === 2.88 && info.towerSup.l2 === 5.76 && info.towerSup.bridge === 11.52 && info.towerSup.roof > 12.8 && (() => { const d = info.towerSup.rampSamples.slice(1).map((v, i) => +(v - info.towerSup.rampSamples[i]).toFixed(3)); return Math.max(...d) - Math.min(...d) < 0.012 && Math.abs(d[0] - 0.36) < 0.02; })() && info.towerSup.sea === false && info.towerSup.deckTop === 3.2 && info.towerSup.underDeckTop === 0 && info.towerSup.walkDeck === true && info.towerSup.walkUnder === true && info.towerSup.walkRoof === true && info.towerSup.walkSea === false, JSON.stringify({ clash: info.stairClash, g: info.grand.stairTower, sup: info.towerSup }));
    check('[p10][audit] complete walkable gable roof: both slopes continuous (plane 12.62 / ridge 14.62 / north 12.12–13.13), roof outside the yellow rails is walkable; zero invisible roof-edge air walls (sealedEdges=false, edgeColliders=0, openDrop=true) while the yellow rails stay physical', info.towerSup.roofPlane > 12.60 && info.towerSup.roofPlane < 12.65 && info.towerSup.roofRidge > 14.60 && info.towerSup.roofRidge < 14.65 && info.towerSup.roofNorth > 13.10 && info.towerSup.walkRoofOutside === true && info.grand.roof.sealedEdges === false && info.grand.roof.edgeColliders === 0 && info.grand.roof.openDrop === true && info.grand.roof.walkable === true && info.grand.roof.railsKept === true && info.grand.roof.ridgeY === 14.6218 && info.r6s.roofEdgeCols === 0, JSON.stringify({ sup: info.towerSup, roof: info.grand.roof, edgeCols: info.r6s.roofEdgeCols }));
    check('[p10][audit] static boarding height plane: platform + lip are 0.0 m, never contaminated by stop-walls or the bobbing skiff', info.towerSup.board.on === 0 && info.towerSup.board.edge === 0 && info.towerSup.board.footing === 0, JSON.stringify(info.towerSup.board));
    check('[p11][bugfix] sentry mount: continuous fluted neck 1.215–1.495 (no hollow gap), rendered visBox top 1.605; seating is measured at runtime (mount visBox top − sentry bind-pose local min Y − 0.03 embed), spawn hints 1.575 / 4.775', info.mountSeat.visMaxY >= 1.58 && info.mountSeat.visMaxY <= 1.62 && info.mountSeat.spawnY === 1.575 && info.mountSeat.deckSpawnY === 4.775 && info.mountSeat.debug.mode === 'measured-at-runtime' && info.mountSeat.debug.embed === 0.03 && info.mountSeat.debug.mountTopFromVisBox === true && info.mountSeat.debug.localMinFromBindPose === true && info.mountSeat.tmSeat && info.mountSeat.tmSeat.embed === 0.03 && (info.mountSeat.tmSeat.neck[1] - info.mountSeat.tmSeat.neck[0]) > 0.25, JSON.stringify(info.mountSeat));
    check('[p11][audit] container decals strictly inset: every atlas quad on inner containers sits >= 0.25 m inside the corrugated face (clear of corner posts / top & bottom rails); rear-wall label fits the wall span (zero overflow)', info.p11.dec.quads >= 180 && info.p11.dec.containerCount >= 39 && info.p11.dec.rear >= 30 && info.p11.dec.minMargin >= 0.25 && info.p11.dec.bad.length === 0, JSON.stringify({ q: info.p11.dec.quads, c: info.p11.dec.containerCount, min: info.p11.dec.minMargin, bad: info.p11.dec.bad.slice(0, 6) }));
    check('[p11][audit] pass-through containers clear of every gantry leg / diagonal brace (3 open tunnels, world Box3 disjoint; container20_open moved to (6, −17) on the west approach)', info.p11.openContainers.length === 3 && info.p11.braceHits.length === 0 && info.p11.openContainers.some((c) => c[0] === 'container20_open' && Math.abs(c[1] - 6) < 0.01 && Math.abs(c[2] + 17) < 0.01), JSON.stringify({ oc: info.p11.openContainers, hits: info.p11.braceHits }));
    check('[p11][audit] relay beacons seated on the cabinet-top antenna mast tip: indicator inside the node visBox top, touching the mast cap (0.005 seat), mast base on the pylon cap', info.p11.beacons.length === 3 && info.p11.beacons.every((b) => b.topInside && b.seatOk && b.horizInside && b.nearTop && b.mastOnCabinet), JSON.stringify(info.p11.beacons));
    check('[p11d][audit] blue pump skids: closed loop (11 joint overlaps all >= 0.02 m) + coaxial gate-valve spindle stack welded on the valve axis: bonnet flange top 1.71 with 4 bolts → packing gland 1.72–1.79 → solid steel spindle 1.63–1.965 rising straight out of the gland through the hub (r 0.095, 1.81–1.91) and the handwheel centre to the hex retainer nut (1.93–1.965); red handwheel rim (R 0.16, tube 0.027, horizontal rx=π/2) centred EXACTLY at (bodyCenterX, 1.86, 0) = hub centre = spindle axis with 4 spokes at the wheel plane from hub into the rim; visBox top 1.965', info.p11.pumps.length === 2 && info.p11.pumps.every((p) => { const l = p.loop, v = l && l.valve, j = l && l.joints; return l && l.flanges === 9 && l.saddles.length === 2 && p.visTop > 1.90 && p.visTop < 2.02 && Math.abs(p.visTop - 1.965) < 0.01 && Math.abs(p.visMinY) < 0.005 && v && Math.abs(v.wheelCenter[0] - v.bodyCenterX) < 1e-6 && Math.abs(v.wheelCenter[2] - v.bodyCenterZ) < 1e-6 && Math.abs(v.wheelCenter[1] - l.handwheelY) < 1e-6 && v.wheelRx === Math.PI / 2 && v.wheelAxisY === true && v.wheelR === 0.16 && v.stemX === v.bodyCenterX && v.stemZ === v.bodyCenterZ && v.hubCenter[0] === v.stemX && v.hubCenter[1] === v.wheelCenter[1] && v.hubCenter[2] === v.stemZ && v.spokeY === v.wheelCenter[1] && v.spokes === 4 && v.hubR > v.stemR && v.stemThroughWheel === true && v.coaxial === true && v.stemY[0] <= v.bonnetTopY && v.stemY[0] < v.wheelCenter[1] - 0.15 && v.stemY[1] > v.wheelCenter[1] + 0.08 && v.stemY[1] >= v.hubY[1] && v.hubY[0] > v.glandY[1] && v.hubY[1] <= v.nutY[0] + 0.005 && Math.abs(v.nutY[1] - v.stemY[1]) < 0.005 && Math.abs(v.nutY[1] - v.stemTopY) < 1e-6 && v.flangeBolts === 4 && Object.values(j).every((x) => x >= 0.02); }), JSON.stringify(info.p11.pumps.map((p) => ({ x: p.x, z: p.z, visTop: p.visTop, handwheelY: p.handwheelY, valve: p.loop && p.loop.valve }))));
    check('[p11][audit] external stair tower: grounded frame (8 columns y 0→11.6 on footings, 10 cross beams, 76 thin sloped rail strips, 0 full-height face colliders); capsule walks the full east/south/west ground ring and straight under the flights (x 30.9 → 24.9) at y=0', info.p11.supports.columns === 8 && info.p11.supports.railStrips === 76 && info.p11.supports.airWallColliders === 0 && info.p11.ring.wps.every((w, i) => Math.hypot(info.p11.ring.trace[i][0] - w[0], info.p11.ring.trace[i][1] - w[1]) < 0.12 && Math.abs(info.p11.ring.trace[i][2]) < 0.02) && info.p11.under[0] < 25.2 && Math.abs(info.p11.under[1]) < 0.02 && info.p11.navAround.every(Boolean), JSON.stringify({ sup: info.p11.supports, ring: info.p11.ring, under: info.p11.under, nav: info.p11.navAround }));
    check('[p11][audit] jetty Z=24 seam: deck raised to y≈0.018 over land y=0 (+18 mm step, never coplanar), sloped lip bridges ≈0.010 at z=23.5, quay wall face moved to z[24.0,24.25] (outside the land slab), side quay ledge stays y≈0', Math.abs(info.p11.seam.jetty.y - 0.018) <= 0.004 && info.p11.seam.jetty.surf === 'metal' && info.p11.seam.land.tag === 'ground' && Math.abs(info.p11.seam.land.y) <= 0.004 && Math.abs(info.p11.seam.jettyDeep.y - 0.018) <= 0.004 && info.p11.seam.lipMid.y > 0.003 && info.p11.seam.lipMid.y < 0.017 && Math.abs(info.p11.seam.quaySide.y) <= 0.006 && info.p11.seam.guide.quayWallZ[0] === 24 && info.p11.seam.guide.quayWallZ[1] === 24.25 && (info.p11.seam.jetty.y - info.p11.seam.land.y) > 0.012, JSON.stringify(info.p11.seam));
    check('[p11][audit] B-2 assembly hall enriched: >= 55 interior placements incl. forklift, assembly jig, tool carts, workbenches, pallet piles, IBC totes, crate stacks, diesel generator, cable reel, bollards, signs (+ drone racks); all grounded on the 0.025 floor, in colliders + bullet BVH', info.p11.interior.count >= 55 && ['forklift', 'mech_assembly_jig', 'tool_cart', 'workbench', 'pallet', 'ibc_tote', 'crate_steel_l', 'crate_steel_s', 'generator_unit', 'cable_reel', 'bollard_guard', 'warning_sign', 'barrel_drum', 'pallet_stack', 'wood_crate_stack', 'drone_rack'].every((k) => info.p11.interior.kinds.includes(k)) && info.p11.interior.badGround.length === 0, JSON.stringify(info.p11.interior));
    check('[p11b][audit] stair tower walk envelopes free of horizontal members: 0 violations across 4 flights × 21 members (8 outer-edge brackets under the outer stringers, 5 landing beams under plates, 8 outer ties); mid-span cross beams = 0', info.p11.stairAudit.violations.length === 0 && info.p11.stairAudit.members === 21 && info.p11.stairAudit.flights === 4 && info.p11.stairAudit.midBeams === 0 && info.p11.stairAudit.brackets === 8 && info.p11.stairAudit.landingBeams === 5 && info.p11.stairAudit.ties === 8, JSON.stringify(info.p11.stairAudit));
    check('[p11b][audit] S-1 deck stair mouths clear of floating edge trims: vertical BVH probes through the old edge-trim band (y 3.13..3.21) at hole A east edge (x=−12) and both hole-B overhang bands (x=−20.71 / −19.29) hit nothing; the stair top itself lands flush at deck level y=3.2 (d=1.10)', info.p11.mouth.A === null && info.p11.mouth.Bw === null && info.p11.mouth.Be === null && info.p11.mouth.Btop && Math.abs(info.p11.mouth.Btop.y - 3.2) < 0.01 && Math.abs(info.p11.mouth.Btop.d - 1.1) < 0.02, JSON.stringify(info.p11.mouth));
    check('[p11b][audit] skybridge support posts grounded: 4 posts (west x=−11.6, east x=9.45) run from y=0.18 (embedded 0.24 m inside concrete footings, top 0.42) up to the deck chords (6.05 / 8.45); every footing is centred under its post', info.p11.supportPosts.length === 4 && info.p11.supportPosts.every((p) => p.bottomY <= p.footingTopY + 0.005 && p.bottomY >= 0 && p.bottomY <= 0.2 && p.topY >= 6.0 && p.x > p.footing[0] && p.x < p.footing[3] && p.z > p.footing[2] && p.z < p.footing[5] && p.footing[1] === 0 && p.footing[4] === 0.42) && info.p11.supportPosts.filter((p) => p.pair === 'west').length === 2 && info.p11.supportPosts.filter((p) => p.pair === 'east').length === 2, JSON.stringify(info.p11.supportPosts));
    check('[p11b][audit] silo maintenance ladders on the south faces (z = tz + 2.44), grounded y 0 → 8.5, world Box3 disjoint from the west-side copper manifold + drops (x 33.09–33.41, z 11.1–17.1)', info.p11.tankLadders.length === 2 && info.p11.tankLadders.every((l) => l.face === 'south' && l.y[0] === 0 && l.y[1] === 8.5 && l.box[1] === 0 && (l.box[0] > info.p11.tankManifold.max[0] || l.box[3] < info.p11.tankManifold.min[0])) && info.p11.tankManifold && info.p11.tankManifold.min[2] === 11.1 && info.p11.tankManifold.max[2] === 17.1, JSON.stringify({ l: info.p11.tankLadders, m: info.p11.tankManifold }));
    check('[p11c][audit] utility_truck rebuilt as one welded assembly: 4 tyres bottom y=0 (r 0.42) concentric on the axles (y 0.42) with hubs + hub caps; ladder-frame rails seated ON the axles (rail bottom 0.485 = front axle top) with 6 cross members + spring perches; cab, hood, bed floor and gap deck all nested 3 cm into the rails (0.615 = 0.645 − 0.03); solid bed side walls / headboard / tailgate rising from the floor with steel top caps; square roll hoop (2 gussets) seated in the bed floor; light bar foot embedded 3 cm into the hoop beam at z −0.12, housing bottom = foot top 1.775, top 1.885; visBox min y = 0', (() => { const t = info.p11.truck11, a = t && t.assembly, rl = t && t.roofLight; return !!(t && a && rl) && a.wheelBottomY === 0 && Math.abs(a.wheelY - a.tyreR) < 1e-9 && a.axleY === a.wheelY && Math.abs(a.frameBottomY - a.axleTopF) <= 0.002 && a.frameBottomY >= a.axleTopF - 0.02 && a.crossMembers === 6 && a.bodyNest >= 0.02 && a.bodyNest <= 0.05 && Math.abs(a.bodyBottomY - (a.frameTopY - a.bodyNest)) < 1e-6 && a.cabBottomY === a.bodyBottomY && a.hoodBottomY === a.bodyBottomY && a.bedFloorBottomY === a.bodyBottomY && Math.abs(a.gaps.frameToBody + 0.03) < 0.002 && a.bedWallBottomY <= a.bedFloorTopY + 1e-9 && a.bedWallBottomY >= a.bedFloorTopY - 0.03 && a.bedWallTopY < a.bedCapTopY && a.headboardZ === 0.05 && a.tailgateZ === -1.81 && a.hoopUprightBottomY > a.bedFloorBottomY && a.hoopUprightBottomY < a.bedFloorTopY && a.hoopBeamY[0] <= 1.70 && a.hoopBraces === 2 && rl.z === a.hoopZ && rl.z === a.lightZ && rl.z === -0.12 && rl.baseBottomY <= rl.strutTopY + 0.002 && rl.baseBottomY >= rl.strutTopY - 0.04 && Math.abs(rl.lightBottomY - rl.baseTopY) < 0.002 && rl.lightTopY === 1.885 && Math.abs(rl.lightTopY - a.lightTopY) < 1e-6 && Math.abs(t.visBox.min[1]) < 0.002 && t.visBox.max[1] > a.lightTopY && t.visBox.max[1] < 1.99; })(), JSON.stringify(info.p11.truck11));
    check('[p11c][audit] ibc_tote cage cleaned (all 8 totes): one filler cap sunk 5.25 cm into the tote top (0.9175..0.9925, 2.25 cm proud); 4 corner posts seated on the pallet/base (0.13 → 1.13) carrying 4 closed hoops incl. the top frame (y 1.115) whose arms land exactly on the post lines (X ±0.519 / Z ±0.449 = post radius 0.019); zero stray diagonal bars / floating cylinders; visBox spans p.y → p.y + 1.13 (ground, shed floor & stacked totes)', info.p11.ibcs.length >= 6 && info.p11.ibcs.every((p) => { const b = p.ibc; return !!b && b.posts === 4 && b.hoops === 4 && b.uprightHoops === 16 && b.strayBars === 0 && b.strayBlocks === 0 && b.capBottomY < b.toteTopY && b.capBottomY > b.toteTopY - 0.08 && b.capTopY > b.toteTopY && b.capTopY < b.toteTopY + 0.04 && Math.abs((b.toteTopY - b.capBottomY) - 0.0525) < 0.002 && b.palletTopY === b.toteBottomY && b.postBottomY === b.toteBottomY && b.postTopY === 1.13 && b.hoopYs.length === 4 && b.hoopYs[3] === b.topFrameY && Math.abs(b.hoopSpanX[1] - 0.519) < 0.002 && Math.abs(b.hoopSpanZ[1] - 0.449) < 0.002 && Math.abs(p.visBox.min[1] - p.y) < 0.005 && Math.abs(p.visBox.max[1] - (p.y + 1.13)) < 0.005 && p.visBox.max[0] - p.visBox.min[0] > 1.1 && p.visBox.max[0] - p.visBox.min[0] < 1.35; }), JSON.stringify({ n: info.p11.ibcs.length, first: info.p11.ibcs[0] }));
    check('[p11c][audit] static roof-height map uRoofHeightTex: 160×160 RGBA8 DataTexture "SL_RoofHeightMap" (0.5 m/texel over 80×80 m, flipY=false, covered cells > 6000) built at level build from the shed gable roof, S-1 deck, skybridge, every container stack and both silos; uploaded to the rain (VS+FS) and ground-splash (VS) shaders; open sky = 0. Container-interior rain cull verified: closed container stack, pass-through container40_open / container20_open, shed, deck, skybridge, silo interiors cull below the roof top and pass drops 0.4 m above it; open yard / jetty / yard front stay unculled; splashes culled under every roof', (() => { const s = info.r6s, t = s.tex, p = s.probes; return t.name === 'SL_RoofHeightMap' && t.w === 160 && t.h === 160 && t.bytes === 160 * 160 * 4 && t.flipY === false && t.isData === true && t.isRGBA === true && t.covered > 6000 && t.cell === 0.5 && t.maxH === 20 && s.roofMap.active === true && s.roofMap.size === 160 && s.roofMap.cell === 0.5 && s.rain.tex === true && s.rain.size === 160 && s.rain.shade === true && s.rain.cullV === true && s.rain.cullF === true && s.splash.tex === true && s.splash.size === 160 && s.splash.cull === true && s.roofMap.samples.shedRidge > 14.4 && s.roofMap.samples.shedRidge < 14.8 && s.roofMap.samples.shedEave > 11.5 && s.roofMap.samples.shedEave < 12.0 && s.roofMap.samples.deck > 3.1 && s.roofMap.samples.deck < 3.3 && s.roofMap.samples.bridge > 6.4 && s.roofMap.samples.bridge < 6.7 && s.roofMap.samples.containerStack > 5.0 && s.roofMap.samples.containerStack < 5.4 && s.roofMap.samples.container40open > 2.4 && s.roofMap.samples.container40open < 2.7 && s.roofMap.samples.silo > 8.8 && s.roofMap.samples.silo < 9.2 && s.roofMap.samples.openYard === 0 && s.roofMap.samples.jetty === 0 && p.closedStack && p.closedStack.rh > 2.5 && p.closedStack.rainBelow === true && p.closedStack.rainAbove === false && p.closedStack.splash === true && p.openC40 && p.openC40.rh > 2.4 && p.openC40.rainBelow === true && p.openC40.rainAbove === false && p.openC40.splash === true && p.openC20 && p.openC20.rh > 2.4 && p.openC20.rainBelow === true && p.openC20.rainAbove === false && p.openC20.splash === true && p.shedRidge.rh > 14.4 && p.shedRidge.rainBelow === true && p.shedRidge.rainAbove === false && p.shedEave.rh > 11.5 && p.shedEave.rh < 12.0 && p.shedEave.rainBelow === true && p.deck.rh > 3.1 && p.deck.rh < 3.3 && p.deck.rainBelow === true && p.deck.rainAbove === false && p.deck.splash === true && p.bridge.rh > 6.4 && p.bridge.rainBelow === true && p.bridge.rainAbove === false && p.bridge.splash === true && p.silo.rh > 8.8 && p.silo.rainBelow === true && p.silo.rainAbove === false && p.silo.splash === true && p.yard.rh === 0 && p.yard.rainBelow === false && p.yard.rainAbove === false && p.yard.splash === false && p.yardFront.rh === 0 && p.yardFront.rainAbove === false && p.yardFront.splash === false && s.cull.rainCount === 5 && s.cull.splashCount === 5; })(), JSON.stringify(info.r6s));
    check('[p11d][audit] pipe skybridge rebuilt: trough deck (z −9.2..−6.8) + 1.44 m grating inspection walkway (z −6.8..−5.36, top 6.5) between trusses at z −9.35 / −5.36 and yellow handrails at z −9.12 / −5.56; 3 pipe-trough solid colliders up to the pipe crowns (7.45 / 7.86 / 8.22) + 16 handrail capsule colliders (bridge_rail); support heights: grating walkway 6.52, pipe tops 7.45 / 7.86 / 8.22 (all walkable), yard under the bridge still walkable', (() => { const s = info.r7.skybridge, b = info.r7.bridgeSup; return s.railCols === 16 && s.pipeCols.length === 3 && Math.abs(s.pipeCols[0].top - 7.45) < 1e-6 && Math.abs(s.pipeCols[1].top - 7.86) < 1e-6 && Math.abs(s.pipeCols[2].top - 8.22) < 1e-6 && Math.abs(s.pipeCols[0].z[0] + 8.85) < 0.005 && Math.abs(s.pipeCols[0].z[1] + 8.25) < 0.005 && Math.abs(s.pipeCols[2].z[0] + 7.45) < 0.005 && Math.abs(s.pipeCols[2].z[1] + 7.11) < 0.005 && s.deckCol && s.deckCol.length === 1 && Math.abs(s.deckCol[0][0] + 9.2) < 0.01 && Math.abs(s.deckCol[0][1] + 5.42) < 0.01 && Math.abs(s.deckCol[0][2] - 6.52) < 0.01 && Math.abs(s.walkway.z[0] + 6.8) < 0.01 && Math.abs(s.walkway.z[1] + 5.36) < 0.01 && Math.abs(s.railLinesZ[0] + 9.12) < 0.01 && Math.abs(s.railLinesZ[1] + 5.56) < 0.01 && Math.abs(b.walk - 6.52) < 0.01 && Math.abs(b.pipe[0] - 7.45) < 0.01 && Math.abs(b.pipe[1] - 7.86) < 0.01 && Math.abs(b.pipe[2] - 8.22) < 0.01 && b.walkDeck === true && b.walkPipe === true && b.underBridge === true; })(), JSON.stringify({ s: info.r7.skybridge, b: info.r7.bridgeSup }));
    check('[p11d][audit] uRoofHeightTex pixel-exact mapping: texels read straight from the DataTexture with the shader UV ((x+40)/80, (z+30)/80), flipY=false, row 0 = z −30 — warehouse centre 14.6 m (> 3.0), pass-through container40_open centre = its real top 2.59 m, 3-tier container stack centres = real tops (> 3.0 m), skybridge deck 6.5 m; the symmetric opposite probe (no cover there) reads 0 → the Z axis is NOT flipped; CPU mirrors agree; the rain VS cull (per streak: pTail/pHead/center) and ground splash VS sample the same UV', (() => { const p = info.r7.roofPix, r = info.r7.rain; return p.flipY === false && p.size === 160 && Math.abs(p.cell - 0.5) < 1e-9 && p.shed > 14.3 && p.shed < 14.8 && Math.abs(p.shed - p.shedReal) < 0.2 && p.shedOutsideZ === 0 && p.yard === 0 && p.c40openReal > 2.5 && Math.abs(p.c40open - p.c40openReal) < 0.06 && p.three.length >= 2 && p.three.every((t) => t.realTop > 3.0 && Math.abs(t.tex - t.realTop) < 0.06) && p.bridge > 6.4 && p.bridge < 6.7 && p.bridgeWalk > 6.4 && p.bridgeWalk < 6.7 && p.stack17 > 5.0 && p.stack17 < 5.4 && Math.abs(p.cpuMirror[0] - p.shed) < 0.05 && Math.abs(p.cpuMirror[1] - p.c40open) < 0.05 && p.zFlip.neg20 > 13.4 && p.zFlip.pos20 === 0 && p.zFlip.silo > 8.8 && p.zFlip.bridge > 6.4 && p.zFlip.bridgeOpp === 0 && r.perInstance === true && r.uvXZ === true && r.shade === true && r.cullV === true && r.cullF === true && r.splashUvXZ === true && r.instances === 18000 && r.max === 18000 && r.qf === 1 && r.alphaBase === 0.012 && r.alphaBack === 0.2 && r.reflCadence === 1; })(), JSON.stringify({ p: info.r7.roofPix, r: info.r7.rain }));
    check('[p11d][audit] render-cost architecture (static): outer-zone kit (~211k tris of full-detail containers/tanks/lighthouses) rebuilt as low-poly far variants and merged into their own no-mirror buckets (>= 16 merged meshes, 40k–120k tris, EVERY one castShadow=false) → excluded from the sun shadow pass AND the ground planar-reflection pass; sun shadow frustum tightened from ±58 m to the light-space rect west −55 / east +46 / top +32 / bottom −12; physics 4 m spatial grid built (cells > 500, avg ≤ 6 colliders per filled cell vs 620 colliders total); rain culls per streak (both quad vertices share one decision)', (() => { const o = info.r7.outer, g = info.r7.grid; return o.noReflectMeshes >= 16 && o.noReflectTris > 40000 && o.noReflectTris < 120000 && o.outerCastShadow === 0 && o.outerPlacements === 55 && o.shadowBounds && o.shadowBounds.l === -55 && o.shadowBounds.r === 46 && o.shadowBounds.t === 32 && o.shadowBounds.b === -12 && g.grid === 4 && g.cells > 500 && g.filledCells > 200 && g.avgPerCell > 0 && g.avgPerCell <= 6 && g.colliders === info.lvl.colliders && info.r7.rain.perInstance === true; })(), JSON.stringify({ o: info.r7.outer, g: info.r7.grid }));
    check('[p11b][audit] rain + splash occlusion volumes: shed + all 3 pass-through containers (container40_open (10.5,5), container20_open (−5.5,3.5) & (6,−17)) + S-1 deck undercroft (x −40..−12, z −30..−6, y ≤ 2.9) uploaded (5 boxes) to rain VS/FS & splash VS; points inside volumes cull, open sky / container roof top / deck top do not', (() => { const c = info.p11.cull, t = c.tests; const want = ['shed', 'open:container40_open', 'open:container20_open', 'open:container20_open', 'deck_under']; return JSON.stringify(c.levelTags) === JSON.stringify(want) && JSON.stringify(c.rainTags) === JSON.stringify(want) && JSON.stringify(c.splashTags) === JSON.stringify(want) && c.rainCount === 5 && c.splashCount === 5 && c.rainFrag === true && c.rainVert === true && c.splashV === true && t.rain.shed && t.rain.c40 && t.rain.c20a && t.rain.c20b && t.rain.underDeck && !t.rain.aboveRoof && !t.rain.onDeck && !t.rain.sky && t.splash.shed && t.splash.c40 && t.splash.c20b && t.splash.underDeck && !t.splash.outside; })(), JSON.stringify(info.p11.cull));
    check('[p10][bugfix] warehouse dry shell: interiorBox == exact inner-wall/ridge cavity [10.16,0,-27.84]→[37.84,14.56,-4.16]; 18000 rain streaks + ground splashes fragment/vertex culled inside, 0 rendered inside', (() => { const b = info.interiorCull.box; const r = info.interiorCull.rain; const sd = info.interiorCull.splashDebug; const sa = info.interiorCull.splash; return b.min[0] === 10.16 && b.min[1] === 0 && b.min[2] === -27.84 && b.max[0] === 37.84 && b.max[1] === 14.56 && b.max[2] === -4.16 && r.rainFragmentInteriorCull === true && JSON.stringify(r.rainInteriorBox) === JSON.stringify(b) && sa.wouldBeInside > 0 && sa.renderedInside === 0 && sa.culledPadded >= sa.wouldBeInside && sd.splashInteriorCull === true && sd.splashVertexHasInteriorCull === true && JSON.stringify(sd.splashInteriorBox) === JSON.stringify({ min: b.min, max: b.max }) && sd.splashSeedsInInterior === 0; })() , JSON.stringify({ box: info.interiorCull.box, rain: info.interiorCull.rain && { c: info.interiorCull.rain.rainFragmentInteriorCull, b: info.interiorCull.rain.rainInteriorBox }, splash: info.interiorCull.splash }));
    check('[p10][audit] reference clutter + outer isolation port zone: all 7 new prop types placed; 55+ outer placements (container stacks/offices/tanks/lighthouses/light masts) + 4 outer lighthouses, 6 tanks, 3 offices, 2 outer gantries, northern row >= 5', info.p10props.every(([, n]) => n > 0) && info.outer.count >= 55 && info.outer.kinds.includes('container40') && info.outer.kinds.includes('port_office') && info.outer.kinds.includes('storage_tank') && info.outer.kinds.includes('harbor_lighthouse') && info.outer.kinds.includes('light_mast') && info.outer.debug.gantries === 2 && info.outer.debug.lighthouses === 4 && info.outer.debug.tanks === 6 && info.outer.debug.offices === 3 && info.farView.northernContainers >= 10 && info.farView.outerLightMasts >= 7, JSON.stringify({ p: info.p10props, outer: info.outer, far: info.farView }));
    check('[p10][audit] nav BFS: playerStart reaches S-1, B-2, J-3, extract + 18 landmarks incl. central container canyon (south/mid/north), NW stacked canyon, side lane and cross quay (all walkable, 2.0 m+ lanes)', failedNav.length === 0 && ['alleySouth', 'alleyMid', 'alleyNorth', 'nwAlley', 'nwLaneE', 'crossQuay'].every((k) => info.nav[k].reachable), 'unreachable: ' + failedNav.join(',') + ' ' + JSON.stringify(info.nav));
    // Phase 8: grand structures must stay walk-through where designed
    {
      const gp = { underGantry1: [-14.5, 0, 0], underGantry2: [25.8, 0, 6], underBridge: [-1, 0, -8] };
      const gres = await page.evaluate((pts) => { const P = window.__G.modules.physics; const st = window.__G.tables.FLOW_CONFIG.flow.playerStart.pos; const o = {}; for (const [k, p] of Object.entries(pts)) { const r = P.findNavPath(st, p); o[k] = { reachable: r.reachable, hops: r.hops }; } return o; }, gp);
      check('[p8][audit] new structures remain walkable: BFS reaches under both gantry portals + under the 6.5 m skybridge', Object.values(gres).every((v) => v.reachable), JSON.stringify(gres));
      console.log('  info  grand walkability: ' + JSON.stringify(gres));
    }
    check('[p4][audit] nav layers: S-1 & B-2 reached on layer 1 (deck) / layer 0, J-3 and extract on layer 0', info.nav.relay_s.layer === 1 && info.nav.relay_b.layer === 0 && info.nav.relay_j.layer === 0 && info.nav.extract.layer === 0, JSON.stringify(info.nav));
    check('[p4][audit] 4 interaction clearance rings (2.4 m / extract 2.6 m) free of blocking prop colliders', badClear.length === 0, JSON.stringify(info.clearance));
    check('[p4][audit] support heights: stair tops reach 3.2, deck 3.2, shed floor 0.025, under-deck clear at 0', info.sup.stairATop >= 3.15 && info.sup.stairATop <= 3.21 && info.sup.stairBTop >= 3.15 && info.sup.stairBTop <= 3.21 && info.sup.deck === 3.2 && Math.abs(info.sup.shedFloor - 0.025) < 1e-3 && info.sup.underDeck < 0.05 && info.sup.yard === 0, JSON.stringify(info.sup));
    check('[p4][audit] raycast surfaces: jetty metal, puddle, shed_floor, deck concrete', info.rays.jetty[0] === 'metal' && info.rays.jetty[1] === 'jetty' && info.rays.puddle[0] === 'puddle' && info.rays.shedFloor[0] === 'shed_floor' && Math.abs(info.rays.shedFloor[2] - 0.025) < 0.01 && info.rays.deck[0] === 'concrete' && info.rays.deck[1] === 'deck' && Math.abs(info.rays.deck[2] - 3.2) < 0.01, JSON.stringify(info.rays));
    check('[p4][p10] capsule resolve: slides along Z (−8 → −7.6) and stops flush against the shed west wall (x 9.0 → 9.55); stair-A continuous inclined plane at x=-11.52 = 2.01 m (linear 3.2 × 3.52/5.6, no discrete tread step)', info.resolve.x >= 9 && info.resolve.x <= 9.56 && info.resolve.z === -7.6 && info.resolve.rampX === -11.52 && info.resolve.rampSup > 1.99 && info.resolve.rampSup <= 2.03, JSON.stringify(info.resolve));
    check('[p4] home camera sits at V2 shoreline preset', info.cams && info.cams.v2 && info.homeCam[0] === info.cams.v2[0] && info.homeCam[1] === info.cams.v2[1] && info.homeCam[2] === info.cams.v2[2], JSON.stringify({ home: info.homeCam, v2: info.cams && info.cams.v2 }));
    const views = [['v1', 'level-v1-landing.png'], ['v3', 'level-v3-deck.png'], ['v4', 'level-v4-shed.png'], ['grand', 'grand-vista.png']];
    for (const [key, file] of views) {
      await page.evaluate((k) => window.__setShot({ cam: window.__G.modules.level.camPresets[k] }), key);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await page.screenshot({ path: path.join(OUT, file), timeout: 150000 });
    }
    // golden-hour backlight: view from the shed portal toward the low sun across the yard (volumetric god rays)
    await page.evaluate(() => window.__setShot({ cam: [20, 3.0, -6, -14, 10.5, 18] }));
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: path.join(OUT, 'dusk-godrays.png'), timeout: 150000 });
    // Phase 9 shots: dense yard vista, south-wall stair tower, readable golden-dusk rain
    for (const [file, cam, fov] of [
      ['yard-dense-panorama.png', [21.0, 6.6, 20.5, 2.0, 1.4, 0.0]],
      ['shed-stair-tower.png', [19.6, 2.3, 8.2, 28.1, 5.4, -1.4]],
      ['rain-dusk-closeup.png', [18.5, 1.75, 14.0, 4.0, 9.5, 26.0]],
      ['p10-container-alley.png', [-1.97, 1.72, 21.6, -1.97, 2.4, 12.0]],
      ['p10-wet-reflection-dusk.png', [2.2, 1.55, 8.8, -4.5, 1.0, 6.2]],
      ['p10-outside-port-east.png', [37.9, 2.0, 10.5, 52.0, 2.2, -2.0]],
      ['p10-outside-port-west.png', [-37.9, 2.0, 8.5, -52.0, 2.3, -4.0]],
      ['p10-storm-sunset-sea.png', [8.0, 1.75, 46.5, -10.0, 3.4, 62.0]],
      ['p10-shed-interior-dry.png', [12.4, 1.7, -8.6, 26.0, 2.4, -18.0]],
      ['p10-roof-outside-rails.png', [31.8, 12.95, -8.2, 27.0, 14.3, -16.0]],
      // Phase 11 comparison shots: soft sun disk over the golden sea, clean matte decals, clear S-1 stair opening,
      // grounded stair columns, closed pump loop, enriched B-2 hall interior, relocated pass-through container
      ['p11-sun-sky-sea.png', [8.0, 1.75, 46.5, -10.0, 5.6, 62.0], 62],
      ['p11-container-decal.png', [22.3, 1.55, 6.0, 17.0, 1.55, 6.0], 50],
      ['p11-container-decal-side.png', [-23.2, 1.6, 14.0, -29.7, 1.5, 14.0], 55],
      ['p11-s1-stair-clear.png', [-20.0, 4.85, -9.6, -20.0, 2.6, -5.6], 62],
      ['p11-stair-columns-west.png', [20.5, 1.7, 9.8, 28.1, 6.0, 0.6], 58],
      ['p11-stair-columns-east.png', [34.8, 1.7, 1.2, 29.2, 4.2, -0.4], 62],
      ['p11-pump-closed-loop.png', [29.2, 1.55, 7.6, 31.6, 1.15, 4.6], 50],
      ['p11-shed-enriched.png', [18.6, 1.75, -5.8, 23.0, 1.45, -19.0], 74],
      ['p11-shed-enriched-west.png', [12.0, 1.75, -14.2, 24.0, 1.4, -21.0], 74],
      ['p11-shed-enriched-east.png', [35.6, 1.8, -12.6, 20.5, 1.4, -19.8], 74],
      ['p11-container-west-tunnel.png', [9.1, 1.7, -19.6, 6.0, 1.5, -15.8], 64],
      // Phase 11b (round 5) comparison shots: pump valve + loop, silo south-face ladders, truck light bar, grounded
      // skybridge posts, clear stair tower, rain-free container interior, dry S-1 deck undercroft
      ['p12-pump-valve.png', [30.3, 1.95, 5.7, 31.8, 1.55, 4.55], 42],
      ['p12-pump-loop.png', [29.1, 1.55, 7.6, 31.6, 1.25, 4.6], 48],
      ['p12-silo-ladder.png', [31.6, 2.0, 21.6, 35.6, 4.3, 18.2], 55],
      ['p12-truck-lightbar.png', [-2.0, 2.8, -20.3, -2.0, 2.24, -25.2], 38],
      ['p12-bridge-posts.png', [-5.8, 1.65, -14.2, -11.6, 3.0, -8.0], 64],
      ['p12-tower-clear.png', [27.35, 12.9, 2.2, 27.35, 8.6, -2.8], 68],
      ['p12-container-interior-dry.png', [10.5, 1.55, 8.8, 10.5, 1.35, -1.2], 72],
      ['p12-deck-undercroft-dry.png', [-23.0, 1.6, -14.0, -8.0, 2.6, -4.0], 70],
      // Phase 11c (round 6) comparison shots: welded utility truck, clean IBC cage, S-1 stair handrails, brace-free
      // undercroft, open roof edge without air wall, roof-height-mapped rain in the yard
      ['p13-truck-front34.png', [3.4, 1.75, -20.2, -2, 1.05, -24.4], 46],
      ['p13-truck-rear34.png', [-6.4, 1.9, -28.6, -2, 1.0, -24.2], 46],
      ['p13-ibc-clean.png', [13.9, 1.55, 18.6, 11.3, 0.6, 17.1], 45],
      ['p13-s1-stair-rails.png', [-10.6, 2.6, -7.2, -10.6, 1.7, -11.4], 62],
      ['p13-s1-deck-under-clean.png', [-27.5, 1.6, -17.5, -19.5, 2.0, -13.5], 72],
      ['p13-roof-open-edge.png', [16.5, 16.4, -19.5, 7.5, 9.0, -12.0], 62],
      ['p13-rain-roof-map-yard.png', [8, 6, 28, 0, 2, 6], 60],
      // Phase 11d (round 7) comparison shots: coaxial pump handwheel close-ups, skybridge grating walkway over the pipe trough
      ['p14-pump-handwheel.png', [31.15, 1.95, 5.15, 31.76, 1.84, 4.6], 26],
      ['p14-pump-handwheel-side.png', [33.95, 1.98, 4.95, 34.64, 1.84, 4.02], 26],
      ['p14-skybridge-walkway.png', [-10.3, 8.25, -6.45, 4, 7.5, -6.5], 68],
      ['p14-skybridge-pipes.png', [5.5, 10.2, -0.8, -3.5, 6.9, -7.7], 55],
    ]) {
      await page.evaluate(([c, fv]) => window.__setShot(fv ? { cam: c, fov: fv } : { cam: c }), [cam, fov]);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await page.screenshot({ path: path.join(OUT, file), timeout: 150000 });
    }
    await page.evaluate(() => window.__setShot({ cam: null, fov: null }));
    check('[p8][p9][p10][p11] comparison screenshots captured (night-storm vista, dense yard, stair tower, micro-rain, container alley, wet reflection, outside-port east/west, sunset sea, dry shed interior, roof outside rails + sun disk, decals, stairs, pump, enriched hall, relocated container + pump valve, silo ladders, truck light bar, grounded bridge posts, clear tower stairs, dry container interior, dry deck undercroft, welded truck, clean IBC cage, S-1 stair rails, brace-free undercroft, open roof edge, roof-mapped rain, pump handwheel, skybridge walkway)', ['grand-vista.png', 'dusk-godrays.png', 'yard-dense-panorama.png', 'shed-stair-tower.png', 'rain-dusk-closeup.png', 'p10-container-alley.png', 'p10-wet-reflection-dusk.png', 'p10-outside-port-east.png', 'p10-outside-port-west.png', 'p10-storm-sunset-sea.png', 'p10-shed-interior-dry.png', 'p10-roof-outside-rails.png', 'p11-sun-sky-sea.png', 'p11-container-decal.png', 'p11-container-decal-side.png', 'p11-s1-stair-clear.png', 'p11-stair-columns-west.png', 'p11-stair-columns-east.png', 'p11-pump-closed-loop.png', 'p11-shed-enriched.png', 'p11-shed-enriched-west.png', 'p11-shed-enriched-east.png', 'p11-container-west-tunnel.png', 'p12-pump-valve.png', 'p12-pump-loop.png', 'p12-silo-ladder.png', 'p12-truck-lightbar.png', 'p12-bridge-posts.png', 'p12-tower-clear.png', 'p12-container-interior-dry.png', 'p12-deck-undercroft-dry.png', 'p13-truck-front34.png', 'p13-truck-rear34.png', 'p13-ibc-clean.png', 'p13-s1-stair-rails.png', 'p13-s1-deck-under-clean.png', 'p13-roof-open-edge.png', 'p13-rain-roof-map-yard.png', 'p14-pump-handwheel.png', 'p14-pump-handwheel-side.png', 'p14-skybridge-walkway.png', 'p14-skybridge-pipes.png'].every((f) => fs.existsSync(path.join(OUT, f)) && fs.statSync(path.join(OUT, f)).size > 20000));
    await page.evaluate((k) => window.__setShot({ cam: window.__G.modules.level.camPresets[k] }), 'top');
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const after = await page.evaluate(() => {
      const R = window.__G.modules.render; const c = R.worldCamera;
      return { pos: [c.position.x, c.position.y, c.position.z], errors: window.__errors.length, fatal: window.__fatal, stats: window.__stats(), dbg: R.getDebug() };
    });
    check('[p4] level views V1/V3/V4/top captured (V2 = home shot), final cam locked at top-down (0,65,0), 0 errors', after.pos[0] === 0 && after.pos[1] === 65 && after.pos[2] === 0 && after.errors === 0 && after.fatal === null && Object.values(after.dbg.shaderErrors).reduce((a, b) => a + b, 0) === 0, JSON.stringify({ pos: after.pos, e: after.errors, se: after.dbg.shaderErrors }));
    console.log(`  info  level-high: calls=${info.stats.calls} tris=${info.stats.tris} programs=${info.stats.programs} colliders=${info.lvl.colliders} placements=${info.lvl.placements} baked=${info.mstats.baked} merges=${JSON.stringify(info.lvl.mergeStats)}`);
    console.log(`  info  nav hops: ${Object.entries(info.nav).map(([k, v]) => `${k}=${v.hops}@L${v.layer}`).join(' ')}`);
    console.log(`  info  support: ${JSON.stringify(info.sup)}  rays: ${JSON.stringify(info.rays)}`);
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p4-level-low', '?show=level&shot=1&q=low', { timeout: 360000 });
    const info = await page.evaluate(() => {
      const G = window.__G; const R = G.modules.render; const GD = G.modules.ground; const s = window.__stats();
      return { errors: window.__errors.length, fatal: window.__fatal, stats: s, quality: G.quality.name, dynRes: G.quality.dynRes, gdbg: GD.getDebug(), rdbg: R.getDebug(), cams: G.modules.level.camPresets, moduleKeys: Object.keys(G.modules).sort() };
    });
    check('[p4] ?show=level q=low: ready, no fatal, no errors', info.fatal === null && info.errors === 0, JSON.stringify(info.rdbg && info.rdbg.shaderErrors));
    check('[p4] q=low: preset low, scale 0.7, 896x503, advanced + softShadows still on, dynRes off under ?shot=1', info.quality === 'low' && info.stats.scale === 0.7 && info.stats.res[0] === 896 && info.stats.res[1] === 503 && info.stats.advanced === true && info.stats.softShadows === true && info.dynRes === false, JSON.stringify({ q: info.quality, sc: info.stats.scale, res: info.stats.res, dyn: info.dynRes }));
    check('[p4] q=low: planar reflection disabled (planar=0, reflActive=false), mask still shared', info.gdbg.planar === 0 && info.gdbg.reflActive === false && info.gdbg.maskN === 160, JSON.stringify(info.gdbg));
    await page.evaluate(() => window.__setShot({ cam: window.__G.modules.level.camPresets.v1 }));
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: path.join(OUT, 'level-v1-low.png'), timeout: 150000 });
    const after = await page.evaluate(() => { const c = window.__G.modules.render.worldCamera; const v1 = window.__G.modules.level.camPresets.v1; return { pos: [c.position.x, c.position.y, c.position.z], v1, errors: window.__errors.length, fatal: window.__fatal }; });
    check('[p4] level-v1-low.png captured at V1 landing, cam locked, error-free', after.pos[0] === after.v1[0] && after.pos[1] === after.v1[1] && after.pos[2] === after.v1[2] && after.errors === 0 && after.fatal === null, JSON.stringify(after));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 7e) PHASE 5 — PR-9 hero weapon / lofted gloves / bore-axis red dot / 5-DC VFX / player + combat
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('p5-weapon-show', '?show=weapon&shot=1&q=high', { screenshot: 'show-weapon-hip.png', timeout: 240000 });
    const info = await page.evaluate(() => {
      const G = window.__G; const w = G.modules.weapon; const d = w.getDebug(); const R = G.modules.render;
      const hs = w.parts.hands, bk = w.parts.buckets;
      const palette = { anod: bk.anod.material.color.getHexString(), steel: bk.steel.material.color.getHexString(), polymer: bk.polymer.material.color.getHexString(), glove: hs.right.glove.material.color.getHexString(), pad: hs.right.pads.material.color.getHexString(), sleeve: hs.right.sleeve.material.color.getHexString() };
      return { errors: window.__errors.length, fatal: window.__fatal, mode: window.__stats().mode, quality: window.__stats().quality, mods: Object.keys(G.modules).sort(), adv: window.__stats().advanced, soft: window.__stats().softShadows, rdbg: R.getDebug(), wd: d, palette };
    });
    check('[p5] ?show=weapon q=high: ready, no fatal, no errors, mats+render+weapon mounted', info.fatal === null && info.errors === 0 && info.mods.join(',') === 'mats,render,weapon' && info.mode === 'show:weapon', JSON.stringify({ e: info.errors, m: info.mods, mode: info.mode }));
    check('[p5] pipeline advanced + softShadows; all shader buckets 0', info.adv === true && info.soft === true && Object.values(info.rdbg.shaderErrors).reduce((a, b) => a + b, 0) === 0, JSON.stringify(info.rdbg.shaderErrors));
    const P = info.wd.parts;
    check('[p5] PR-9 industrial specs: Picatinny 21.2 mm wide / 10.0 mm pitch / 49 teeth / 4.8–5.2 mm slots', P.railWidth === 0.0212 && P.railPitch === 0.01 && P.railTeeth === 49 && P.railSlot >= 0.0048 && P.railSlot <= 0.0052, JSON.stringify({ w: P.railWidth, p: P.railPitch, t: P.railTeeth, s: P.railSlot }));
    check('[p5] M-LOK handguard: 11 extruded 32×7 mm stadium cut-outs (Shape.holes); 4 static buckets + 3 moving sub-meshes', P.mlokSlots === 11 && P.mlokSize[0] === 0.032 && P.mlokSize[1] === 0.007 && Object.keys(P.staticBuckets).length === 4 && P.moving.join(',') === 'bolt,magazine,chamberedRound', JSON.stringify({ s: P.mlokSlots, b: P.staticBuckets, m: P.moving }));
    check('[p5] lofted gloves: 5 fingers per hand, > 1500 tris per hand; sub-stepped springs >= 9', P.fingersPerHand === 5 && P.handTris.right > 1500 && P.handTris.left > 1500 && info.wd.springCount >= 9, JSON.stringify({ f: P.fingersPerHand, hr: Math.round(P.handTris.right), hl: Math.round(P.handTris.left), sp: info.wd.springCount }));
    check('[p9] hand cleanup: zero wrist/palm ellipsoid blobs on the support hand (right keeps only the 4 flat knuckle-ridge strips), no spherical pads; support hand CL moved onto the angled foregrip', P.handBlobs && P.handBlobs.left === 0 && P.handBlobs.right <= 4 && P.handBlobs.ballPads === 0 && P.grip && Math.abs(P.CL[1] + 0.084) < 0.012 && Math.abs(P.CL[2] + 0.148) < 0.012, JSON.stringify({ b: P.handBlobs, CL: P.CL }));
    check('[p9][p10] PR-9 detail kit: T charging handle, dust cover, brass deflector, grooved angled foregrip (7 horizontal ribs), folding front sight, PEQ, 4-prong brake, 8 stock ribs, 2 QD sockets, cheek seam, chamfered slotted rail T1/T2, left M-LOK flashlight, octagonal heavy optic w/ 3 turrets + 4 lock screws + clear glass', P.details && P.details.chargingHandle === 'T' && P.details.dustCover === true && P.details.deflector === true && P.details.foregrip === 'angled' && P.details.foregripGrooves === 7 && P.details.frontSight === 'folding' && P.details.laserModule === 'PEQ' && P.details.slottedBrake === true && P.details.stockRibs === 8 && P.details.qdSling === 2 && P.details.cheekSeam === true && P.details.railPrecision && P.details.railPrecision.chamfer === true && P.details.railPrecision.centerGroove === true && P.details.railPrecision.marks.join('/') === 'T1/T2' && P.details.flashlight === 'cylindrical_left_mlok' && P.details.flashlightBody && P.details.flashlightBody.x < -0.02 && P.details.optic === 'octagonal_heavy' && P.details.opticTurrets === 3 && P.details.opticLockScrews === 4 && P.details.opticClearGlass === true && P.details.rainBeads === true && P.details.gloveTone === 'khaki_charcoal' && P.details.gloveArmorStrips.right >= 5 && P.details.gloveArmorStrips.left >= 8 && P.details.sleeveCuff === 'deep_navy' && P.tris.anod > 4800 && P.tris.steel > 1500, JSON.stringify({ d: P.details, tris: P.tris }));
    check('[p10] weapon palette: deep charcoal anod #20242b + satin gun steel #353b44 + charcoal polymer #1b1f25; two-tone olive-khaki glove shell #544d40 + charcoal rubberized armor/tips #111419 + deep navy sleeve #172a45', info.palette && info.palette.anod === '20242b' && info.palette.steel === '353b44' && info.palette.polymer === '1b1f25' && info.palette.glove === '544d40' && info.palette.pad === '111419' && info.palette.sleeve === '172a45', JSON.stringify(info.palette));
    check('[p5] viewmodel on layer 1; outdoor rain wetness ≈ 1.0; bore-axis lens uniforms populated', info.wd.layer === 1 && info.wd.wet > 0.9 && info.wd.lensUniforms.fwd.length === 3 && Math.hypot.apply(null, info.wd.lensUniforms.fwd) > 0.9, JSON.stringify({ layer: info.wd.layer, wet: info.wd.wet, fwd: info.wd.lensUniforms.fwd }));
    const poses = {};
    for (const [wp, fx, file] of [['ads', null, 'show-weapon-ads.png'], ['reload', 0.55, 'show-weapon-reload.png'], ['fire', 0.012, 'show-weapon-fire.png']]) {
      await page.evaluate(([w, f]) => { window.__G.modules.weapon.setWetness(null); window.__setShot({ wpose: w, fxage: f }); }, [wp, fx]);
      await waitFrames(page, 2);
      await page.screenshot({ path: path.join(OUT, file), timeout: 150000 });
      poses[wp] = await page.evaluate(() => window.__G.modules.weapon.getDebug());
    }
    check('[p5][p10] wpose=ads: camera-centred ADS pose (px≈0, py≈-0.072, ads=1) and the parallax reticle projects inside the octagonal glass (offset < 0.08, inWindow=true)', Math.abs(poses.ads.pose.px) < 0.01 && Math.abs(poses.ads.pose.py + 0.072) < 0.01 && poses.ads.ads === 1 && poses.ads.reticle.inWindow === true && poses.ads.reticle.dist < 0.05, JSON.stringify({ p: poses.ads.pose, r: poses.ads.reticle }));
    check('[p5] wpose=reload (t=0.55): magazine detached from the well and travelling with the left hand', poses.reload.magDetached === true && poses.reload.handHomeDelta > 0.03 && Math.abs(poses.reload.magOff[1]) > 0.02, JSON.stringify({ off: poses.reload.magOff, hand: poses.reload.handHomeDelta }));
    check('[p5] wpose=fire: muzzle flash shader visible, bolt blown back, trigger finger curled', poses.fire.flashVis === true && poses.fire.visBolt > 0.15 && poses.fire.trig > 0.95, JSON.stringify({ flash: poses.fire.flashAge, bolt: poses.fire.visBolt, trig: poses.fire.trig }));
    await page.evaluate(() => { window.__setShot({ wpose: 'reload', fxage: 0.62 }); });
    await waitFrames(page, 2);
    await page.screenshot({ path: path.join(OUT, 'p10-weapon-reload-glove.png'), timeout: 150000 });
    await page.screenshot({ path: path.join(OUT, 'show-weapon-p10-glove.png'), clip: { x: 430, y: 470, width: 780, height: 250 }, timeout: 150000 });
    await page.evaluate(() => { window.__setShot({ wpose: 'hip', fxage: null }); });
    await waitFrames(page, 3);
    await page.screenshot({ path: path.join(OUT, 'show-weapon-detail-stock.png'), clip: { x: 820, y: 330, width: 460, height: 390 }, timeout: 150000 });
    await page.screenshot({ path: path.join(OUT, 'show-weapon-detail-front.png'), clip: { x: 560, y: 300, width: 520, height: 330 }, timeout: 150000 });
    check('[p9][p10] weapon detail closeups saved (show-weapon-detail-stock / show-weapon-detail-front + Phase 10 reload glove closeup p10-weapon-reload-glove.png / show-weapon-p10-glove.png)', ['show-weapon-detail-stock.png', 'show-weapon-detail-front.png', 'show-weapon-p10-glove.png', 'p10-weapon-reload-glove.png'].every((f) => fs.existsSync(path.join(OUT, f)) && fs.statSync(path.join(OUT, f)).size > 8000));
    await page.evaluate(() => { window.__G.modules.weapon.setWetness(0.3); });
    await waitFrames(page, 14);
    const wetD = await page.evaluate(() => { const w = window.__G.modules.weapon; const d = w.getDebug(); w.setWetness(null); return d; });
    check('[p5] weapon.setWetness(0.3) ramps uWet uniformly through the object-space detail shader', wetD.wetOverride === 0.3 && Math.abs(wetD.wetUniform - 0.3) < 0.06 && Math.abs(wetD.wet - 0.3) < 0.08, JSON.stringify({ o: wetD.wetOverride, u: wetD.wetUniform, w: wetD.wet }));
    check('[p5] weapon showcase: zero console/page errors', consoleErrors.length === 0 && info.errors === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p5-fx-show', '?show=fx&shot=1&q=high', { screenshot: 'show-fx-surfaces.png', timeout: 240000 });
    // Phase 12 harness hardening (assertion unchanged): the auto volley's air tracer only lives ~0.14 s of game time, so a
    // single wall-clock sample after __ready can miss it on slow software frames. Poll per rAF in-page until the exact
    // predicate of the check below holds (the demo cycle fires every 0.42 s and an air shot every 4th cycle) and resolve
    // with that snapshot.
    const info = await page.evaluate(() => new Promise((resolve) => {
      const G = window.__G; const fx = G.modules.fx;
      const t0 = performance.now();
      const build = () => {
        const d = fx.getDebug();
        return { errors: window.__errors.length, fatal: window.__fatal, mode: window.__stats().mode, mods: Object.keys(G.modules).sort(), adv: window.__stats().advanced, soft: window.__stats().softShadows, calls: window.__stats().calls, dbg: d, rdbg: G.modules.render.getDebug(), poolTypes: fx.pools.map((m) => (m.isInstancedMesh ? 'inst:' + m.count : m.isMesh && m.geometry.attributes.position ? 'mesh:' + m.geometry.attributes.position.count : 'other')) };
      };
      const live = (d) => d.counters.impacts.metal >= 1 && d.counters.impacts.concrete >= 1 && d.counters.impacts.water >= 1 && d.active.decals >= 2 && d.active.smoke >= 3 && d.active.shells >= 1 && d.active.additive >= 4 && d.active.tracers >= 1 && d.counters.tracers >= 1;
      const tick = () => { const info = build(); if (live(info.dbg) || performance.now() - t0 > 45000) resolve(info); else requestAnimationFrame(tick); };
      tick();
    }));
    check('[p5] ?show=fx q=high: ready, no fatal, no errors, fx+mats+render mounted', info.fatal === null && info.errors === 0 && info.mods.join(',') === 'fx,mats,render' && info.mode === 'show:fx', JSON.stringify({ e: info.errors, m: info.mods, mode: info.mode }));
    check('[p5] pipeline advanced + softShadows; all shader buckets 0', info.adv === true && info.soft === true && Object.values(info.rdbg.shaderErrors).reduce((a, b) => a + b, 0) === 0, JSON.stringify(info.rdbg.shaderErrors));
    const d = info.dbg;
    check('[p5] VFX capped at 5 draw calls: 5 pool meshes (decals / debris / shells / smoke / additive+tracers)', d.drawCalls === 5 && d.poolMeshes === 5 && info.poolTypes.length === 5 && info.poolTypes[0].startsWith('mesh:') && info.poolTypes[3].startsWith('mesh:') && info.poolTypes[4].startsWith('mesh:'), JSON.stringify(info.poolTypes));
    check('[p5] fixed pool capacities: decals 160 · debris 256 · shells 60 · smoke 1400 · additive 3040 + 48×3 tracers', d.capacities.decals === 160 && d.capacities.debris === 256 && d.capacities.shells === 60 && d.capacities.smoke === 1400 && d.capacities.additive === 3040 && d.capacities.tracers === 48, JSON.stringify(d.capacities));
    check('[p5] auto demo volley live on first frames: metal + concrete + water impacts, decals, smoke, shells, freshly spawned tracer active (shrinks into impact)', d.counters.impacts.metal >= 1 && d.counters.impacts.concrete >= 1 && d.counters.impacts.water >= 1 && d.active.decals >= 2 && d.active.smoke >= 3 && d.active.shells >= 1 && d.active.additive >= 4 && d.active.tracers >= 1 && d.counters.tracers >= 1, JSON.stringify({ a: d.active, i: d.counters.impacts }));
    check('[p5] lit smoke soft-particle depth available (half-res linear depth texture from previous frame)', d.softDepth === true, JSON.stringify({ softDepth: d.softDepth }));
    const br = await page.evaluate(() => {
      const fx = window.__G.modules.fx;
      if (fx.showcaseDemo) fx.showcaseDemo.next = 1e9; // stop auto volley for deterministic branch checks
      const snap = () => { const x = fx.getDebug(); return { i: { ...x.counters.impacts }, decals: x.counters.decals, smokeBursts: x.counters.smokeBursts, splashes: x.counters.splashes, tracers: x.counters.tracers, shells: x.counters.shells, active: { ...x.active } }; };
      const out = {};
      fx.reset(); fx.demoShot('air'); fx.simulate(0.12); out.air = snap();
      fx.reset(); const b1 = snap(); fx.demoShot('metal'); fx.simulate(0.06); const a1 = snap(); out.metal = { d: { metal: a1.i.metal - b1.i.metal, concrete: a1.i.concrete - b1.i.concrete, water: a1.i.water - b1.i.water, decals: a1.decals - b1.decals, smoke: a1.smokeBursts - b1.smokeBursts }, add: a1.active.additive, deb: a1.active.debris };
      fx.reset(); const b2 = snap(); fx.demoShot('concrete'); fx.simulate(0.06); const a2 = snap(); out.concrete = { d: { metal: a2.i.metal - b2.i.metal, concrete: a2.i.concrete - b2.i.concrete, water: a2.i.water - b2.i.water, decals: a2.decals - b2.decals, smoke: a2.smokeBursts - b2.smokeBursts }, sm: a2.active.smoke, deb: a2.active.debris };
      fx.reset(); const b3 = snap(); fx.demoShot('puddle'); fx.simulate(0.06); const a3 = snap(); out.puddle = { d: { water: a3.i.water - b3.i.water, decals: a3.decals - b3.decals, smoke: a3.smokeBursts - b3.smokeBursts, splashes: a3.splashes - b3.splashes }, add: a3.active.additive, sm: a3.active.smoke, guard: fx.getDebug().matrixGuard };
      return out;
    });
    check('[p5] surface branch air: tracer + casing only — zero impacts, zero decals, zero smoke bursts', br.air.i.metal === 0 && br.air.i.concrete === 0 && br.air.i.water === 0 && br.air.decals === 0 && br.air.smokeBursts === 0 && br.air.tracers === 1 && br.air.shells === 1, JSON.stringify({ i: br.air.i, d: br.air.decals, s: br.air.smokeBursts, t: br.air.tracers, sh: br.air.shells }));
    check('[p5][p8] surface branch metal: golden-orange long-trail sparks + burnt crater decal & soot halo (2 decals) + dark smoke + shards (no concrete/water)', br.metal.d.metal === 1 && br.metal.d.decals === 2 && br.metal.d.smoke === 1 && br.metal.d.concrete === 0 && br.metal.d.water === 0 && br.metal.add >= 20 && br.metal.deb >= 4, JSON.stringify(br.metal));
    check('[p5][p8] surface branch concrete: pale-gray gouge decal + rising gray dust plume + chunks, zero metal sparks', br.concrete.d.concrete === 1 && br.concrete.d.decals === 1 && br.concrete.d.smoke === 1 && br.concrete.d.metal === 0 && br.concrete.d.water === 0 && br.concrete.sm >= 8 && br.concrete.deb >= 16, JSON.stringify({ d: br.concrete.d, sm: br.concrete.sm, deb: br.concrete.deb }));
    check('[p5][p8][p10] surface branch puddle: restrained droplet spray + 3 faint ripple rings (max radius 0.18–0.35 m, no opaque white disc / chalk column) — zero decals, zero dry dust', br.puddle.d.water === 1 && br.puddle.d.splashes === 1 && br.puddle.d.decals === 0 && br.puddle.d.smoke === 0 && br.puddle.add >= 16 && br.puddle.add <= 26 && br.puddle.sm <= 1 && br.puddle.guard.maxRippleSize >= 0.18 && br.puddle.guard.maxRippleSize <= 0.35 && br.puddle.guard.maxStreakLen <= 0.3, JSON.stringify({ p: br.puddle, g: br.puddle.guard }));
    // Phase 8 closeups: three visibly distinct impact signatures on the showcase targets
    for (const [kind, cam, file] of [
      ['metal', [-0.80, 1.50, -0.78, -1.58, 1.50, -2.72], 'fx-impact-metal.png'],
      ['concrete', [1.18, 1.42, -0.92, 1.78, 1.42, -2.86], 'fx-impact-concrete.png'],
      ['puddle', [0.92, 1.16, 2.38, 0.46, 0.05, 0.42], 'fx-impact-puddle.png'],
    ]) {
      await page.evaluate(([k, c]) => { const fx = window.__G.modules.fx; if (fx.showcaseDemo) fx.showcaseDemo.next = 1e9; fx.reset(); fx.demoShot(k); fx.simulate(0.06); window.__setShot({ cam: c }); }, [kind, cam]);
      await waitFrames(page, 2);
      await page.screenshot({ path: path.join(OUT, file), timeout: 150000 });
    }
    check('[p8] FX surface closeups saved (fx-impact-metal / concrete / puddle.png)', ['fx-impact-metal.png', 'fx-impact-concrete.png', 'fx-impact-puddle.png'].every((f) => fs.existsSync(path.join(OUT, f)) && fs.statSync(path.join(OUT, f)).size > 10000));
    check('[p5] fx showcase: zero console/page errors', consoleErrors.length === 0 && info.errors === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p5-game-v1', '?shot=1&q=high', { screenshot: 'game-v1-weapon.png', timeout: 300000 });
    const info = await page.evaluate(() => {
      const G = window.__G; const s = window.__stats();
      return {
        errors: window.__errors.length, fatal: window.__fatal, mode: s.mode, quality: s.quality, tris: s.tris, calls: s.calls,
        stubs: s.stubs.slice().sort(), mods: Object.keys(G.modules).sort(),
        impl: ['weapon', 'fx', 'input', 'player', 'combat'].every((k) => G.modules[k] && G.modules[k].implemented === true && G.modules[k].stub !== true && G.modules[k].phase === 5),
        impl6: ['enemies', 'audio'].every((k) => G.modules[k] && G.modules[k].implemented === true && G.modules[k].stub !== true && G.modules[k].phase === 6),
        impl7: ['hud', 'game'].every((k) => G.modules[k] && G.modules[k].implemented === true && G.modules[k].stub !== true && G.modules[k].phase === 7),
        pl: G.modules.player.getDebug(), wp: G.modules.weapon.getDebug(), fx: G.modules.fx.getDebug(), pad: !!G.modules.render.scene.getObjectByName('TestPadFloor'), rdbg: G.modules.render.getDebug(),
      };
    });
    check('[p5] default boot ?shot=1&q=high: ready, no fatal, no errors', info.fatal === null && info.errors === 0, JSON.stringify(info.errors));
    check('[p5] Phase-5/6/7 modules implemented (weapon/fx/input/player/combat/enemies/audio/hud/game); no stubs remain', info.impl === true && info.impl6 === true && info.impl7 === true && info.stubs.length === 0 && info.mods.length === 16, JSON.stringify({ stubs: info.stubs, impl: info.impl, impl6: info.impl6 }));
    check('[p5] high pipeline: advanced + softShadows, shader buckets 0, TIDEGATE-7 + viewmodel rendered (tris>350k)', info.quality === 'high' && Object.values(info.rdbg.shaderErrors).reduce((a, b) => a + b, 0) === 0 && info.tris > 350000 && info.calls >= 140 && info.pad === false, JSON.stringify({ tris: info.tris, calls: info.calls, se: info.rdbg.shaderErrors }));
    check('[p5] player spawned at jetty V1 [8,0,44] grounded hp 100; PR-9 idle 30/150; outdoor wet ≈ 1', Math.abs(info.pl.pos[0] - 8) < 0.05 && Math.abs(info.pl.pos[1]) < 0.05 && Math.abs(info.pl.pos[2] - 44) < 0.05 && info.pl.grounded === true && info.pl.hp === 100 && info.wp.state === 'idle' && info.wp.ammo === 30 && info.wp.reserve === 150 && info.wp.wet > 0.9, JSON.stringify({ pos: info.pl.pos, wp: [info.wp.state, info.wp.ammo, info.wp.reserve, info.wp.wet] }));
    check('[p5] VFX pools mounted in gameplay at 5 draw calls; first-person V1 screenshot saved', info.fx.drawCalls === 5 && info.fx.poolMeshes === 5 && fs.existsSync(path.join(OUT, 'game-v1-weapon.png')), JSON.stringify({ dc: info.fx.drawCalls }));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p5-gameplay', '?shot=1&q=low', { viewport: { width: 960, height: 540 }, timeout: 420000 });
    await page.evaluate(() => {
      window.__ev = { impact: [], fire: 0, sb: 0, step: 0, jump: 0, land: 0, hit: [], rescued: 0, reload: [], melee: 0, dry: 0 };
      const E = window.__G.events;
      E.on('impact', (e) => window.__ev.impact.push({ s: e.surface, tag: e.tag, p: e.point.map((v) => +v.toFixed(2)) }));
      E.on('weapon:fire', () => window.__ev.fire++);
      E.on('shell:bounce', () => window.__ev.sb++);
      E.on('player:step', () => window.__ev.step++);
      E.on('player:jump', () => window.__ev.jump++);
      E.on('player:land', () => window.__ev.land++);
      E.on('player:hit', (e) => window.__ev.hit.push(e.from + ':' + e.dmg));
      E.on('player:rescued', () => window.__ev.rescued++);
      E.on('weapon:reload', (e) => window.__ev.reload.push(e.phase));
      E.on('weapon:melee', () => window.__ev.melee++);
      E.on('weapon:dry', () => window.__ev.dry++);
    });
    const wdbg = () => page.evaluate(() => window.__G.modules.weapon.getDebug());
    // 1) full-auto on Enter, immediate stop on release
    await page.keyboard.down('Enter');
    await page.waitForFunction(() => window.__ev.fire >= 2, null, { timeout: 30000 });
    await page.keyboard.up('Enter');
    const s1 = (await wdbg()).shotsFired; await waitFrames(page, 4);
    const st1 = await page.evaluate(() => ({ shots: window.__G.modules.weapon.getDebug().shotsFired, ev: JSON.parse(JSON.stringify(window.__ev)), fx: window.__G.modules.fx.getDebug() }));
    check(' gameplay: Enter holds full-auto (>= 2 shots) and releasing stops firing at once', s1 >= 2 && st1.shots === s1 && st1.ev.fire === st1.shots, JSON.stringify({ s1, later: st1.shots, fireEv: st1.ev.fire }));
    check(' gameplay: firing spawns casings + tracers + surface impacts; VFX stays at 5 draw calls', st1.fx.drawCalls === 5 && st1.ev.impact.length >= 2 && st1.ev.sb + st1.fx.active.shells >= 1 && st1.fx.counters.tracers >= st1.ev.fire, JSON.stringify({ impacts: st1.ev.impact.length, bounces: st1.ev.sb, tr: st1.fx.counters.tracers, dc: st1.fx.drawCalls }));
    // 2) LMB fire / release (pointer lock or drag fallback)
    await page.mouse.move(480, 270); await page.mouse.down();
    const f0 = st1.ev.fire;
    await page.waitForFunction((k) => window.__ev.fire >= k + 1, f0, { timeout: 30000 });
    await page.mouse.up(); await waitFrames(page, 3);
    const m1 = await page.evaluate(() => ({ shots: window.__G.modules.weapon.getDebug().shotsFired, mode: window.__G.modules.input.getDebug() }));
    await waitFrames(page, 3);
    const m2 = await page.evaluate(() => ({ shots: window.__G.modules.weapon.getDebug().shotsFired, mode: window.__G.modules.input.getDebug() }));
    check(' gameplay: LMB fires and stops on release; input degrades to pointer-lock or drag fallback cleanly', m1.shots > s1 && m2.shots === m1.shots && (m2.mode.locked === true || m2.mode.fallback === true), JSON.stringify({ s: m1.shots, later: m2.shots, locked: m2.mode.locked, fallback: m2.mode.fallback }));
    // 3) reload interrupted by melee BEFORE the mag-in node — ammo must NOT refill
    await page.evaluate(() => { window.__ev.reload = []; window.__G.modules.weapon.setAmmo(12, 150); });
    await page.keyboard.press('KeyR');
    await page.waitForFunction(() => window.__G.modules.weapon.getDebug().reloadT > 0.42, null, { timeout: 30000 });
    await page.keyboard.press('KeyF');
    await page.waitForFunction(() => window.__G.modules.weapon.getDebug().reloadsAborted >= 1 && window.__ev.melee >= 1, null, { timeout: 30000 });
    const ab = await page.evaluate(() => ({ w: window.__G.modules.weapon.getDebug(), ev: JSON.parse(JSON.stringify(window.__ev)) }));
    check(' gameplay: reload aborted by melee (F) mid-way: magazine NOT refilled, magin phase never fired', ab.w.ammo === 12 && ab.w.abortsBeforeMagin === 1 && ab.w.phases.magout === true && ab.w.phases.magin === false && ab.ev.reload.join(',') === 'start,magout' && ab.ev.melee >= 1, JSON.stringify({ ammo: ab.w.ammo, phases: ab.w.phases, ev: ab.ev.reload }));
    await page.waitForFunction(() => window.__G.modules.weapon.getDebug().state === 'idle', null, { timeout: 30000 });
    // 3b) full reload — ammo commits only at magin
    await page.evaluate(() => { window.__ev.reload = []; window.__G.modules.weapon.setAmmo(12, 150); });
    const c0 = (await wdbg()).reloadsCompleted;
    await page.keyboard.press('KeyR');
    await page.waitForFunction(() => window.__G.modules.weapon.getDebug().reloadT >= 0.6, null, { timeout: 30000 });
    const mid = await wdbg();
    await page.waitForFunction((c) => window.__G.modules.weapon.getDebug().reloadsCompleted > c, c0, { timeout: 90000 });
    const r3 = await page.evaluate(() => ({ w: window.__G.modules.weapon.getDebug(), ev: JSON.parse(JSON.stringify(window.__ev.reload)) }));
    check(' gameplay: full reload emits start→magout→magin→bolt, ammo only refills at magin (12 mid → 30/132 end)', mid.ammo === 12 && r3.w.ammo === 30 && r3.w.reserve === 132 && r3.ev.join(',') === 'start,magout,magin,bolt', JSON.stringify({ mid: mid.ammo, end: r3.w.ammo, reserve: r3.w.reserve, ev: r3.ev }));
    // 3c) pause freezes the reload timeline (no refill while paused)
    await page.evaluate(() => { window.__ev.reload = []; window.__G.modules.weapon.setAmmo(10, 150); });
    await page.keyboard.press('KeyR');
    await page.waitForFunction(() => window.__G.modules.weapon.getDebug().reloadT >= 0.3, null, { timeout: 30000 });
    await page.keyboard.press('KeyP'); await waitFrames(page, 1);
    const p1 = await page.evaluate(() => ({ w: window.__G.modules.weapon.getDebug(), paused: window.__G.modules.input.state.paused }));
    await waitFrames(page, 4);
    const p2 = await page.evaluate(() => ({ w: window.__G.modules.weapon.getDebug(), paused: window.__G.modules.input.state.paused }));
    await page.keyboard.press('KeyP');
    await page.waitForFunction((c) => window.__G.modules.weapon.getDebug().reloadsCompleted > c, p2.w.reloadsCompleted, { timeout: 90000 });
    const p3 = await wdbg();
    check(' gameplay: pause (P) freezes reloadT + ammo (10); resume finishes at 30/130', p1.paused === true && p2.paused === true && p1.w.reloadT === p2.w.reloadT && p2.w.ammo === 10 && p3.ammo === 30 && p3.reserve === 130, JSON.stringify({ paused: [p1.paused, p2.paused], t: [p1.w.reloadT, p2.w.reloadT], midAmmo: p2.w.ammo, end: [p3.ammo, p3.reserve] }));
    // 4) shot into open air — tracer only, no impact / decal / dust
    await page.evaluate(() => { const G = window.__G; G.modules.player.teleport(8, 0, 44, 0, 1.15); window.__ev.impact = []; window.__a0 = { tr: G.modules.fx.getDebug().counters.tracers, sh: G.modules.combat.getDebug().shots, mi: G.modules.combat.getDebug().misses, fi: window.__ev.fire }; });
    await waitFrames(page, 2);
    await page.keyboard.down('Enter');
    await page.waitForFunction(() => window.__ev.fire >= window.__a0.fi + 1, null, { timeout: 30000 });
    await page.keyboard.up('Enter'); await waitFrames(page, 4);
    const air = await page.evaluate(() => { const G = window.__G; const f = G.modules.fx.getDebug(); const c = G.modules.combat.getDebug(); return { impacts: window.__ev.impact.length, fired: window.__ev.fire - window.__a0.fi, tracers: f.counters.tracers - window.__a0.tr, shots: c.shots - window.__a0.sh, missDelta: c.misses - window.__a0.mi }; });
    check(' gameplay: air shot → zero impact events (no decal/splash/hit), tracer + miss counted', air.impacts === 0 && air.fired >= 1 && air.tracers === air.fired && air.shots === air.fired && air.missDelta === air.fired, JSON.stringify(air));
    // 5) wall blocks the ray (no penetration through the shed wall)
    await page.evaluate(() => { window.__G.modules.player.teleport(30, 0, -1.5, 0, -0.03); window.__ev.impact = []; });
    await waitFrames(page, 2);
    await page.keyboard.down('Enter');
    await page.waitForFunction(() => window.__ev.impact.length >= 1, null, { timeout: 30000 });
    await page.keyboard.up('Enter'); await waitFrames(page, 2);
    const wall = await page.evaluate(() => window.__ev.impact[0]);
    check(' gameplay: wall blocks shot (shed south wall: metal/shed_wall at z≈-3.85, never penetrates)', wall && wall.s === 'metal' && wall.tag === 'shed_wall' && wall.p[2] > -3.95 && wall.p[2] < -3.7, JSON.stringify(wall));
    // 6) concrete surface (jersey barrier) → concrete branch
    await page.evaluate(() => { window.__G.modules.player.teleport(8, 0, 21.5, 0, -0.27); window.__ev.impact = []; window.__c0 = window.__G.modules.fx.getDebug().counters; });
    await waitFrames(page, 2);
    await page.keyboard.down('Enter');
    await page.waitForFunction(() => window.__ev.impact.length >= 1, null, { timeout: 30000 });
    await page.keyboard.up('Enter'); await waitFrames(page, 2);
    const conc = await page.evaluate(() => { const f = window.__G.modules.fx.getDebug(); const c0 = window.__c0; return { hit: window.__ev.impact[0], d: { concrete: f.counters.impacts.concrete - c0.impacts.concrete, metal: f.counters.impacts.metal - c0.impacts.metal, decals: f.counters.decals - c0.decals, smoke: f.counters.smokeBursts - c0.smokeBursts } }; });
    check(' gameplay: concrete hit returns surface=concrete + concrete FX branch (crater decal + lit dust)', conc.hit.s === 'concrete' && conc.hit.tag === 'jersey_barrier' && conc.d.concrete === 1 && conc.d.decals >= 1 && conc.d.smoke >= 1 && conc.d.metal === 0, JSON.stringify(conc));
    // 7) puddle surface → water branch, no decal / no dust
    await page.evaluate(() => { window.__G.modules.player.teleport(-8, 0, 19, 0, -0.40); window.__ev.impact = []; window.__p0 = window.__G.modules.fx.getDebug().counters; });
    await waitFrames(page, 2);
    await page.keyboard.down('Enter');
    await page.waitForFunction(() => window.__ev.impact.length >= 1, null, { timeout: 30000 });
    await page.keyboard.up('Enter'); await waitFrames(page, 2);
    const pud = await page.evaluate(() => { const f = window.__G.modules.fx.getDebug(); const c0 = window.__p0; return { hit: window.__ev.impact[0], d: { water: f.counters.impacts.water - c0.impacts.water, splashes: f.counters.splashes - c0.splashes, decals: f.counters.decals - c0.decals, smoke: f.counters.smokeBursts - c0.smokeBursts } }; });
    check(' gameplay: puddle hit returns surface=puddle → water splash + ripples, zero decal, zero dry dust', pud.hit.s === 'puddle' && pud.hit.tag === 'ground' && pud.d.water === 1 && pud.d.splashes === 1 && pud.d.decals === 0 && pud.d.smoke === 0, JSON.stringify(pud));
    // 8) movement / jump / stairs / water hazard / wetness
    await page.evaluate(() => { window.__G.modules.player.teleport(8, 0, 44, 0, 0); window.__ev.step = 0; window.__ev.jump = 0; window.__ev.land = 0; });
    await waitFrames(page, 1);
    await page.keyboard.down('KeyW');
    await page.waitForFunction(() => window.__G.modules.player.pos[2] < 41.4, null, { timeout: 30000 }).catch(() => {});
    await page.keyboard.up('KeyW');
    const mv = await page.evaluate(() => ({ p: window.__G.modules.player.getDebug().pos, steps: window.__ev.step }));
    check(' gameplay: WASD walk integrates physics capsule (moves > 2 m north on jetty, footstep events)', mv.p[2] < 41.6 && Math.abs(mv.p[0] - 8) < 0.3 && mv.steps >= 1, JSON.stringify(mv));
    await page.keyboard.down('Space'); await waitFrames(page, 1); await page.keyboard.up('Space');
    await page.waitForFunction(() => window.__ev.land >= 1, null, { timeout: 40000 });
    const jp = await page.evaluate(() => ({ jump: window.__ev.jump, land: window.__ev.land, grounded: window.__G.modules.player.grounded }));
    check(' gameplay: Space jumps (player:jump) and lands (player:land) with gravity', jp.jump === 1 && jp.land >= 1 && jp.grounded === true, JSON.stringify(jp));
    await page.evaluate(() => window.__G.modules.player.teleport(-8.2, 0, -10.75, Math.PI / 2, 0));
    await waitFrames(page, 1);
    await page.keyboard.down('KeyW');
    await page.waitForFunction(() => window.__G.modules.player.pos[1] > 2.6, null, { timeout: 60000 }).catch(() => {});
    await page.keyboard.up('KeyW');
    const st = await page.evaluate(() => window.__G.modules.player.getDebug());
    check(' gameplay: stair A ramp climbed by capsule controller (feet y > 2.6, still grounded)', st.pos[1] > 2.6 && st.grounded === true && st.pos[0] < -10, JSON.stringify({ p: st.pos, g: st.grounded }));
    await page.evaluate(() => { const p = window.__G.modules.player; p.teleport(8, 0, 44, 0, 0); window.__ev.hit = []; window.__ev.rescued = 0; });
    await waitFrames(page, 3);
    await page.evaluate(() => window.__G.modules.player.teleport(20, 2.0, 30, 0, 0));
    await page.waitForFunction(() => window.__ev.rescued >= 1, null, { timeout: 40000 });
    const wt = await page.evaluate(() => ({ hp: window.__G.modules.player.hp, pos: window.__G.modules.player.getDebug().pos, hit: window.__ev.hit, rescued: window.__ev.rescued, dead: window.__G.modules.player.dead }));
    check(' gameplay: falling into the sea (y < -0.4) costs 25 HP and rescues to the safe point [8,0,44]', wt.hp === 75 && wt.hit.indexOf('water:25') >= 0 && wt.rescued >= 1 && wt.dead === false && Math.abs(wt.pos[0] - 8) < 0.5 && Math.abs(wt.pos[2] - 44) < 0.5, JSON.stringify(wt));
    await page.evaluate(() => window.__G.modules.player.teleport(24, 0, -16, 0, 0));
    await page.waitForFunction(() => window.__G.modules.weapon.getDebug().wet < 0.45, null, { timeout: 60000 });
    const wIn = await wdbg();
    await page.evaluate(() => window.__G.modules.player.teleport(8, 0, 44, 0, 0));
    await page.waitForFunction(() => window.__G.modules.weapon.getDebug().wet > 0.85, null, { timeout: 60000 });
    const wOut = await wdbg();
    check(' gameplay: weapon wetness drops smoothly to ~0.3 inside the shed interiorBox and recovers ~1 outside', wIn.wet <= 0.45 && Math.abs(wIn.wetUniform - wIn.wet) < 0.01 && wOut.wet >= 0.85, JSON.stringify({ wIn: wIn.wet, wOut: wOut.wet, u: wIn.wetUniform }));
    const fin = await page.evaluate(() => { const G = window.__G; return { errors: window.__errors.length, fx: G.modules.fx.getDebug().drawCalls, stubs: window.__stats().stubs.slice().sort() }; });
    check(' gameplay: VFX remains at 5 draw calls after live firefight; zero runtime errors', fin.fx === 5 && fin.errors === 0 && consoleErrors.length === 0, JSON.stringify(fin));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 7e2) PHASE 8 — live regression: look-input spike guard + strict pitch clamp, 30-round held auto-fire
  //                recoil (hip + ADS near-plane safety + settle), railing-gap penetration, four-surface
  //                classification & SFX/VFX differentiation.
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('p8-runtime-fixes', '?shot=1&q=low', { viewport: { width: 960, height: 540 }, timeout: 420000 });
    await page.evaluate(() => {
      const G = window.__G; const E = G.modules.enemies;
      E.armAmbient(false); E.reset();
      window.__ev8 = { impact: [] };
      G.events.on('impact', (e) => window.__ev8.impact.push({ s: e.surface, tag: e.tag, p: e.point.map((v) => +v.toFixed(2)) }));
      window.__samp = [];
      (function loop() {
        const w = G.modules.weapon.getDebug(), p = G.modules.player.getDebug();
        window.__samp.push({ pitch: p.pitch, fc: p.fireClimb, rec: p.recoilRecover, pz: w.pose.pz, opticZ: w.pose.opticZ, stockZ: w.pose.stockFrontZ, px: w.pose.px, rx: w.pose.rx, safe: w.pose.nearSafe, adsE: w.pose.adsE, shots: w.shotsFired, rDist: w.reticle.dist, rIn: w.reticle.inWindow, rqx: w.reticle.qx, rqy: w.reticle.qy });
        requestAnimationFrame(loop);
      })();
    });
    await waitFrames(page, 2);
    // 1) look guard: spike event discarded; strict pitch clamp ±1.46 rad
    const inp = await page.evaluate(() => {
      const G = window.__G; const I = G.modules.input; const P = G.modules.player;
      const d0 = I.getDebug();
      const cv = document.getElementById('gl');
      cv.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 200, clientY: 200 }));
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, movementX: 400, movementY: 0, clientX: 200, clientY: 200 }));
      I.update(0.016);
      const lx = I.state.lookX, ly = I.state.lookY; const d1 = I.getDebug();
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
      P.setLook(0, 99); const hi = P.getDebug().pitch;
      P.setLook(0, -99); const lo = P.getDebug().pitch;
      P.setLook(0, 0); I.clear();
      return { spike0: d0.lockSpikes, spike1: d1.lockSpikes, lx, ly, hi: +hi.toFixed(4), lo: +lo.toFixed(4), locked: d1.locked, fallback: d1.fallback };
    });
    check('[p8] look input guard: single-event spike (>160 px) discarded (lookX/Y = 0), lock spikes counted; strict pitch clamp ±1.46 rad', inp.spike1 >= inp.spike0 + 1 && inp.lx === 0 && inp.ly === 0 && Math.abs(inp.hi - 1.46) < 1e-6 && Math.abs(inp.lo + 1.46) < 1e-6, JSON.stringify(inp));
    // 2) 30-round held auto fire (hip): bounded climb, bounded visual kick, recoil soft cap + settle
    await page.evaluate(() => { const G = window.__G; G.modules.player.teleport(8, 0, 44, 0, 0); G.modules.weapon.setAmmo(30, 150); G.modules.weapon.reset(); window.__samp = []; window.__s0 = G.modules.weapon.getDebug().shotsFired; });
    await waitFrames(page, 1);
    await page.keyboard.down('Enter');
    await page.waitForFunction(() => window.__G.modules.weapon.getDebug().shotsFired >= window.__s0 + 30, null, { timeout: 150000 });
    await page.keyboard.up('Enter');
    await waitFrames(page, 2);
    const hip = await page.evaluate(() => {
      const G = window.__G; const s = window.__samp; const p = G.modules.player.getDebug(); const w = G.modules.weapon.getDebug();
      return { n: s.length, shots: w.shotsFired - window.__s0, ammo: w.ammo, maxPitchDeg: Math.max(...s.map((x) => x.pitch)) * 57.2958, endPitchDeg: p.pitch * 57.2958, maxAbsRx: Math.max(...s.map((x) => Math.abs(x.rx))), maxAbsPx: Math.max(...s.map((x) => Math.abs(x.px))), maxPz: Math.max(...s.map((x) => x.pz)), maxOpticZ: Math.max(...s.map((x) => x.opticZ)), allSafe: s.every((x) => x.safe), fireClimb: p.fireClimb, recoilRecover: p.recoilRecover, lastShotAge: +(G.time.t - (w.lastShot ? w.lastShot.t : 0)).toFixed(2) };
    });
    check('[p8] 30-round held auto fire (hip): player pitch climbs to a few degrees (soft-capped, never > 35°), visual kick bounded, weapon stays near-safe on screen', hip.shots >= 30 && hip.ammo === 0 && hip.maxPitchDeg > 1.0 && hip.maxPitchDeg < 35 && hip.fireClimb <= 0.105 && hip.allSafe && hip.maxAbsRx < 0.20 && hip.maxAbsPx < 0.45 && hip.maxPz < -0.40, JSON.stringify(hip));
    await page.waitForFunction(() => window.__G.modules.player.getDebug().recoilRecover < 0.004, null, { timeout: 150000 }).catch(() => {});
    const settle = await page.evaluate(() => { const p = window.__G.modules.player.getDebug(); return { pitchDeg: p.pitch * 57.2958, fc: p.fireClimb, rec: p.recoilRecover }; });
    check('[p8] after firing stops, the climb settles slightly (pitch recovers, recovery pool drained)', settle.pitchDeg < hip.endPitchDeg - 0.2 && settle.fc < hip.fireClimb && settle.rec < 0.004, JSON.stringify({ settle, end: hip.endPitchDeg, fc: hip.fireClimb }));
    // 3) ADS + 30-round held auto fire: optic stays in front of viewCamera near plane (clamp active)
    await page.evaluate(() => { const G = window.__G; G.modules.enemies.reset(); G.modules.player.teleport(8, 0, 44, 0, 0); G.modules.weapon.setAmmo(30, 150); G.modules.weapon.reset(); window.__samp = []; G.modules.input.state.touchAds = true; window.__s0 = G.modules.weapon.getDebug().shotsFired; });
    await page.waitForFunction(() => window.__G.modules.weapon.getDebug().ads > 0.95, null, { timeout: 60000 });
    await page.keyboard.down('Enter');
    await page.waitForFunction(() => window.__G.modules.weapon.getDebug().shotsFired >= window.__s0 + 18, null, { timeout: 150000 });
    await page.screenshot({ path: path.join(OUT, 'p10-ads-burst.png'), timeout: 150000 });
    await page.waitForFunction(() => window.__G.modules.weapon.getDebug().shotsFired >= window.__s0 + 30, null, { timeout: 150000 });
    await page.keyboard.up('Enter');
    await waitFrames(page, 2);
    const ads = await page.evaluate(() => {
      const G = window.__G; const w = G.modules.weapon.getDebug(); const p = G.modules.player.getDebug(); const s = window.__samp.filter((x) => x.adsE > 0.85);
      G.modules.input.state.touchAds = false;
      return { nAds: s.length, shots: w.shotsFired - window.__s0, adsE: w.pose.adsE, maxPitchDeg: Math.max(...s.map((x) => x.pitch)) * 57.2958, minPz: Math.min(...s.map((x) => x.pz)), maxPz: Math.max(...s.map((x) => x.pz)), maxOpticZ: Math.max(...s.map((x) => x.opticZ)), allSafe: s.every((x) => x.safe), maxAbsRx: Math.max(...s.map((x) => Math.abs(x.rx))), maxRetDist: Math.max(...s.map((x) => x.rDist)), allRetInGlass: s.every((x) => x.rIn === true), retWorst: s.reduce((a, x) => x.rDist > a.rDist ? x : a, s[0] || { rDist: 0, rqx: 0, rqy: 0 }) };
    });
    check('[p8][p10] ADS 30-round held auto fire: optic stays near-safe, rig z clamped, pitch bounded, AND the parallax red dot stays inside the octagonal glass (visual ADS kick damped: max |rx| < 0.03, reticle bore-axis offset stays tiny) — never drops into the metal base', ads.nAds >= 5 && ads.shots >= 30 && ads.allSafe && ads.maxOpticZ <= -0.20 && ads.maxPz <= -0.205 && ads.minPz >= -0.30 && ads.maxPitchDeg < 35 && ads.maxAbsRx < 0.03 && ads.maxRetDist < 0.08 && ads.allRetInGlass === true && fs.existsSync(path.join(OUT, 'p10-ads-burst.png')) && fs.statSync(path.join(OUT, 'p10-ads-burst.png')).size > 15000, JSON.stringify(ads));
    // 4) live shots: railing-gap penetration (thin-rod colliders) + four-surface classification
    async function liveShot(label, x, y, z, yaw, pitch) {
      await page.evaluate(([a, b, c, d, e]) => { const G = window.__G; G.modules.enemies.reset(); G.modules.player.teleport(a, b, c, d, e); window.__ev8.impact = []; window.__f0 = JSON.parse(JSON.stringify(G.modules.fx.getDebug().counters)); window.__a0 = G.modules.audio.stats().plays; }, [x, y, z, yaw, pitch]);
      await waitFrames(page, 1);
      await page.evaluate(() => { window.__G.modules.player.update(0.001); window.__G.modules.weapon.shoot(); });
      await waitFrames(page, 1);
      return page.evaluate((lab) => {
        const G = window.__G; const c = G.modules.combat.getDebug(); const f = G.modules.fx.getDebug().counters; const f0 = window.__f0; const i0 = window.__ev8.impact[0] || null;
        const d = {}; for (const k of ['metal', 'concrete', 'wood', 'water']) d[k] = f.impacts[k] - f0.impacts[k];
        d.decals = f.decals - f0.decals; d.smoke = f.smokeBursts - f0.smokeBursts; d.splashes = f.splashes - f0.splashes; d.sparks = f.sparks - f0.sparks; d.audio = G.modules.audio.stats().plays - window.__a0;
        const sfx = {}; for (const s of ['metal', 'concrete', 'wood', 'puddle']) sfx[s] = G.modules.audio.soundsFor('impact', { surface: s, point: [0, 0, 0] }).map((v) => v.name).join('+');
        return { label: lab, last: c.last, ev: i0, d, sfx, hp: G.modules.player.getDebug().hp };
      }, label);
    }
    const gapPitch = Math.atan2(4.20 - 4.90, 9.0);      // eye (-23.2,4.9,-15) → gap between mid (y=3.8) & top (y=4.29) rails at z=-6
    const railPitch = Math.atan2(4.29 - 4.90, 9.0);    // straight at the top rail rod
    const postPitch = Math.atan2(4.00 - 4.90, 9.0);    // straight at a 3.2 cm vertical post (x=-22.702)
    const sg = await liveShot('railGap', -23.2, 3.2, -15.0, Math.PI, gapPitch);
    const sr = await liveShot('railHit', -23.2, 3.2, -15.0, Math.PI, railPitch);
    const sp = await liveShot('railPost', -22.702, 3.2, -15.0, Math.PI, postPitch);
    check('[p8] railing-gap penetration: shot passes the gap between the yellow rails (rail plane 9.0 m) and hits the container behind at 21+ m; direct shots hit the thin rod/post', sg.last && sg.last.kind === 'world' && sg.last.tag === 'container20' && sg.last.surface === 'metal' && sg.last.dist > 20.0 && sg.last.dist > sr.last.dist && sr.last.tag === 'rail' && sr.last.dist > 8.9 && sr.last.dist < 9.3 && sp.last.tag === 'rail' && sp.last.dist > 8.9 && sp.last.dist < 9.3, JSON.stringify({ gap: sg.last, rail: sr.last, post: sp.last }));
    const sm = await liveShot('metal', -19.6, 0, 12, Math.PI / 2, Math.atan2(2.2 - 1.7, 21.98 - 19.6));
    const sc = await liveShot('concrete', 14, 0, 21.2, 0, Math.atan2(0.75 - 1.7, 21.2 - 19.3));
    const sw = await liveShot('wood', -6.4, 0, -13.3, Math.PI / 2, Math.atan2(0.9 - 1.7, 2.45));
    const su = await liveShot('puddle', -8, 0, 17.8, 0, Math.atan2(0 - 1.7, 17.8 - 15.0));
    check('[p8] four-surface classification: metal container / concrete barrier / wooden cable reel / puddle each return their own physical surface + exact tag', sm.last.surface === 'metal' && sm.last.tag === 'container20' && sc.last.surface === 'concrete' && sc.last.tag === 'jersey_barrier' && sw.last.surface === 'wood' && sw.last.tag === 'cable_reel' && su.last.surface === 'puddle' && su.last.tag === 'ground', JSON.stringify({ m: sm.last, c: sc.last, w: sw.last, p: su.last }));
    check('[p8] four-surface VFX: metal → sparks + 2 decals + smoke; concrete → 1 pale decal + dust + chunks, zero metal; wood → 1 brown decal + splinters, zero metal; puddle → splash + water counter, zero decals/dust', sm.d.metal === 1 && sm.d.decals === 2 && sm.d.smoke === 1 && sm.d.water === 0 && sc.d.concrete === 1 && sc.d.decals === 1 && sc.d.smoke === 1 && sc.d.metal === 0 && sc.d.water === 0 && sw.d.wood === 1 && sw.d.decals === 1 && sw.d.metal === 0 && sw.d.concrete === 0 && su.d.water === 1 && su.d.splashes === 1 && su.d.decals === 0 && su.d.smoke === 0, JSON.stringify({ m: sm.d, c: sc.d, w: sw.d, p: su.d }));
    check('[p8] four-surface SFX routing distinct: metal→impact_metal, concrete→impact_concrete, wood→impact_wood, puddle→impact_water (each played live)', sm.sfx.metal === 'impact_metal' && sm.sfx.concrete === 'impact_concrete' && sm.sfx.wood === 'impact_wood' && sm.sfx.puddle === 'impact_water' && new Set([sm.sfx.metal, sm.sfx.concrete, sm.sfx.wood, sm.sfx.puddle]).size === 4 && [sm, sc, sw, su].every((r) => r.d.audio >= 1), JSON.stringify({ sfx: sm.sfx, plays: [sm.d.audio, sc.d.audio, sw.d.audio, su.d.audio] }));
    const fin = await page.evaluate(() => ({ errors: window.__errors.length, fatal: window.__fatal, hp: window.__G.modules.player.getDebug().hp, dead: window.__G.modules.player.dead }));
    check('[p8] runtime-fixes session: zero console/page errors, player alive & unharmed', fin.errors === 0 && fin.fatal === null && consoleErrors.length === 0 && fin.hp === 100 && fin.dead === false, JSON.stringify(fin));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    // ——— Phase 8 screenshot gallery: in-game first-person surface impacts, rail-gap penetration + hole closeup ———
    const { ctx, page, consoleErrors, net } = await openCase('p8-fx-gallery', '?shot=1&q=high', { viewport: { width: 1120, height: 630 }, timeout: 480000 });
    await page.evaluate(() => { const G = window.__G; G.modules.enemies.armAmbient(false); G.modules.enemies.reset(); window.__ev8 = { impact: [] }; G.events.on('impact', (e) => window.__ev8.impact.push({ s: e.surface, tag: e.tag, p: e.point.slice() })); });
    await waitFrames(page, 2);
    // rail-gap volley from the deck: three shots through the gap land on the container mid tier
    // aim at the container's door panel (x=-22.9, clear of the centre door seam) so the 3 holes sit on the visible front face
    await page.evaluate(() => { const G = window.__G; G.modules.enemies.reset(); G.modules.player.teleport(-22.9, 3.2, -15.0, Math.PI, Math.atan2(4.20 - 4.90, 9.0)); window.__ev8.impact = []; });
    await waitFrames(page, 1);
    await page.evaluate(() => { const G = window.__G; G.modules.player.update(0.001); G.modules.weapon.shoot(); });
    await waitFrames(page, 1);
    await page.evaluate(() => { const G = window.__G; G.modules.player.teleport(-22.9, 3.2, -15.0, Math.PI + 0.006, Math.atan2(4.24 - 4.90, 9.0)); G.modules.player.update(0.001); G.modules.weapon.shoot(); });
    await waitFrames(page, 1);
    await page.evaluate(() => { const G = window.__G; G.modules.player.teleport(-22.9, 3.2, -15.0, Math.PI - 0.007, Math.atan2(4.15 - 4.90, 9.0)); G.modules.player.update(0.001); G.modules.weapon.shoot(); });
    await waitFrames(page, 1);
    await page.screenshot({ path: path.join(OUT, 'fx-rail-penetration.png'), timeout: 180000 });
    const railRes = await page.evaluate(() => JSON.parse(JSON.stringify(window.__ev8.impact)));
    check('[p8][p9] gallery: rail-gap volley (3 shots) all pass the gap between yellow rails and land on the container door panel behind (real-triangle BVH, visible front-face holes)', railRes.length === 3 && railRes.every((r) => r.tag === 'container20' && r.s === 'metal' && Math.abs(r.p[2] - 6.57) < 0.05), JSON.stringify(railRes));
    // staged close-up of the bullet holes on the container (HUD & viewmodel hidden for a clean inspection shot)
    await page.evaluate(() => { const G = window.__G; G.flags.noweapon = true; const hud = document.getElementById('hud'); if (hud) hud.style.display = 'none'; window.__setShot({ cam: [-20.7, 3.18, 4.25, -22.9, 3.22, 6.57] }); });
    await waitFrames(page, 2);
    await page.screenshot({ path: path.join(OUT, 'fx-rail-gap-hole.png'), timeout: 180000 });
    await page.evaluate(() => { const G = window.__G; G.flags.noweapon = false; const hud = document.getElementById('hud'); if (hud) hud.style.display = ''; window.__setShot({ cam: null }); });
    await waitFrames(page, 1);
    // live first-person impact closeups
    for (const [label, x, y, z, yaw, pitch, file] of [
      ['metal', -19.6, 0, 12, Math.PI / 2, Math.atan2(2.2 - 1.7, 21.98 - 19.6), 'fx-impact-metal.png'],
      ['concrete', 14, 0, 21.2, 0, Math.atan2(0.75 - 1.7, 21.2 - 19.3), 'fx-impact-concrete.png'],
      ['wood', -6.4, 0, -13.3, Math.PI / 2, Math.atan2(0.9 - 1.7, 2.45), 'fx-impact-wood.png'],
      ['puddle', -8, 0, 17.8, 0, Math.atan2(0 - 1.7, 17.8 - 15.0), 'fx-impact-puddle.png'],
    ]) {
      await page.evaluate(([a, b, c, d, e]) => { const G = window.__G; G.modules.enemies.reset(); G.modules.player.teleport(a, b, c, d, e); window.__ev8.impact = []; }, [x, y, z, yaw, pitch]);
      await waitFrames(page, 1);
      await page.evaluate(() => { const G = window.__G; G.modules.player.update(0.001); G.modules.weapon.shoot(); });
      await waitFrames(page, 1);
      const hit = await page.evaluate((lab) => ({ lab, hit: window.__ev8.impact[0] || null }), label);
      await page.screenshot({ path: path.join(OUT, file), timeout: 180000 });
      check(`[p8] gallery: live first-person ${label} impact captured (${file})`, hit.hit && hit.hit.s === label && fs.existsSync(path.join(OUT, file)) && fs.statSync(path.join(OUT, file)).size > 20000, JSON.stringify(hit));
    }
    const gal = await page.evaluate(() => ({ errors: window.__errors.length, fatal: window.__fatal }));
    check('[p8] gallery session: zero console/page errors; all impact closeups saved', gal.errors === 0 && gal.fatal === null && consoleErrors.length === 0 && ['fx-rail-penetration.png', 'fx-rail-gap-hole.png', 'fx-impact-metal.png', 'fx-impact-concrete.png', 'fx-impact-wood.png', 'fx-impact-puddle.png'].every((f) => fs.existsSync(path.join(OUT, f))), JSON.stringify(gal));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 7e3) PHASE 9 — real-triangle BVH bullets, zero enemy decals, sentry destruction & token release,
  //                hound shoreline guard, open-sea skiff dock, walkable south-wall stair tower, highlights.
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('p9-runtime', '?shot=1&q=low', { viewport: { width: 960, height: 540 }, timeout: 480000 });
    await page.evaluate(() => {
      const G = window.__G; G.modules.enemies.armAmbient(false); G.modules.enemies.reset();
      window.__ev9 = { explosion: [], killed: [], hit: [], impact: [] };
      const E = G.events;
      for (const [evt, key] of [['explosion', 'explosion'], ['enemy:killed', 'killed'], ['enemy:hit', 'hit'], ['impact', 'impact']]) {
        E.on(evt, (p) => window.__ev9[key].push({ surface: p && p.surface, radius: p && p.radius, source: p && p.source, large: p && p.large, type: p && p.type, by: p && p.by, dmg: p && p.dmg, tag: p && p.tag, part: p && p.part, crit: p && p.crit }));
      }
    });
    await waitFrames(page, 2);
    // A) BVH real-mesh bullet tests
    const bva = await page.evaluate(() => {
      const G = window.__G; const P = G.modules.physics; const E = G.modules.enemies; E.reset();
      const rb = (o, d) => { const h = P.raycastBullet(o, d, 80); return h ? { s: h.surface, t: h.tag, d: +h.dist.toFixed(2), p: h.point.map((v) => +v.toFixed(2)) } : null; };
      const R = (o, t) => rb(o, [t[0] - o[0], t[1] - o[1], t[2] - o[2]]);
      const st = P.stats();
      return {
        bvh: { tris: st.bvhTris, nodes: st.bvhNodes, ms: st.bvhMs },
        tankAir: rb([28, 4, 7.5], [1, 0.35, 0.1]), // passes beside the tank and clears the 7.77 m outer container wall into open sky
        tankShell: rb([31, 4.0, 11.2], [1, 0, 0]),
        tankUp: rb([35.6, 4, 17.0], [0, 1, 0]),
        relay: rb([-26.2, 4.1, -18.0], [1, 0, 0]),
        pumpShell: R([27.4, 0.9, 4.6], [31.6, 0.8, 4.6]),
        railGap: rb([-23.2, 4.9, -15.0], [0, -0.07765, 1]),
        railRod: rb([-23.2, 4.9, -15.0], [0, Math.tan(-0.06768), 1]),
        wood: R([11, 1.0, 13.2], [13.0, 0.7, 13.2]),
        culvert: R([1, 1.0, 3.0], [4.6, 0.8, 3.0]),
        throughOpen: rb([10.5, 1.5, 14.0], [0, 0, -1]),
        sky: rb([8, 1.7, 44.0], [0, 1, 0]),
      };
    });
    check('[p9][audit] bullet BVH: >= 200k real rendered triangles; relay_node static cabinet shell is ray-hittable (metal, relay_s1)', bva.bvh.tris >= 200000 && bva.bvh.nodes > 1000 && bva.relay && bva.relay.s === 'metal' && bva.relay.t === 'relay_s1' && Math.abs(bva.relay.p[0] + 24.69) < 0.25, JSON.stringify({ bvh: bva.bvh, relay: bva.relay }));
    check('[p9][p10] tank/pump air-gap: aiming beside the tank (clearing the outer container wall) misses every real triangle (no coarse AABB hit); tank shell/dome, pump shell, wooden crates & concrete culvert classify by real material', bva.tankAir === null && bva.tankShell && bva.tankShell.s === 'metal' && bva.tankShell.p[0] > 33.0 && bva.tankShell.p[0] < 33.6 && bva.tankUp && bva.tankUp.s === 'metal' && bva.tankUp.t === 'tank' && bva.pumpShell && bva.pumpShell.s === 'metal' && bva.pumpShell.t === 'pump_skid' && bva.wood.s === 'wood' && bva.wood.t === 'wood_crate_stack' && bva.culvert.s === 'concrete' && bva.culvert.t === 'culvert_stack', JSON.stringify({ air: bva.tankAir, shell: bva.tankShell, up: bva.tankUp, pump: bva.pumpShell, wood: bva.wood, culvert: bva.culvert }));
    check('[p9] rail-gap penetration & open-air: gap shot hits container20 behind the 9 m rail plane; direct shot hits the thin rod; open container40_open lane is walk-through; sky misses', bva.railGap && bva.railGap.t === 'container20' && bva.railGap.d > 20 && bva.railRod && bva.railRod.t === 'rail' && Math.abs(bva.railRod.d - 9) < 0.15 && bva.sky === null && bva.throughOpen && bva.throughOpen.t !== 'container40_open', JSON.stringify({ gap: bva.railGap, rod: bva.railRod, open: bva.throughOpen, sky: bva.sky }));
    // B) enemy hits → ZERO static decals
    const ej = await page.evaluate(() => {
      const G = window.__G; const E = G.modules.enemies; const FX = G.modules.fx; E.reset(); FX.reset();
      const w = E.spawn('wasp', { pos: [8, 3.0, 38], passive: true }); E.update(0.016);
      const d0 = FX.getDebug().counters.decals;
      G.events.emit('impact', { point: [8, 3.0, 38], normal: [0, 0, -1], surface: 'armor', enemy: w, part: 'body', crit: false, from: [8, 1.7, 44], dir: [0, 0, -1], weapon: 'PR-9' });
      G.events.emit('impact', { point: [8, 3.1, 38], normal: [0, 0, -1], surface: 'crit', enemy: w, part: 'weak', crit: true, from: [8, 1.7, 44], dir: [0, 0, -1], weapon: 'PR-9' });
      const f = FX.getDebug().counters; const dd = f.decals - d0; const out = { decals: dd, enemyHits: f.enemyHits, sparks: f.sparks, smoke: f.smokeBursts, metal: f.impacts.metal, concrete: f.impacts.concrete };
      E.reset(); return out;
    });
    check('[p9] enemy hit → ZERO static world decals (armor & crit): sparks + smoke + enemyHits counter only', ej.decals === 0 && ej.enemyHits === 2 && ej.sparks >= 30 && ej.smoke >= 2 && ej.metal === 2 && ej.concrete === 0, JSON.stringify(ej));
    // C) sentry destruction + immediate token release
    const sj = await page.evaluate(() => {
      const G = window.__G; const E = G.modules.enemies; const PL = G.modules.player; const W = G.modules.weapon; const FX = G.modules.fx; const C = G.modules.combat;
      const ev = window.__ev9;
      E.reset(); FX.reset(); E._hooks({ focus: null });
      PL.teleport(29.8, 0, 2.0, -Math.PI / 2, 0.2); PL.update(0.001);
      const st = E.spawn('sentry', { pos: [33.5, 1.575, 2.0], tag: 'sentry_tok', yaw: 0.4 });
      let tokBefore = 0;
      for (let i = 0; i < 90; i++) { E.update(0.05); const d = E.getDebug(); if (d.tokens.holders.includes(st.id)) { tokBefore = d.tokens.holders.length; break; } }
      const tgBefore = !!st.tg.active;
      E.applyHit(st, 'body', 9999, [1, 0, 0], [33.0, 2.5, 2.0]);
      const tokAfter = E.getDebug().tokens.holders.includes(st.id); const tgAfter = !!st.tg.active; const stateAfterHit = st.state;
      ev.explosion.length = 0; ev.killed.length = 0; ev.hit.length = 0;
      for (let i = 0; i < 18; i++) E.update(0.05);
      const charred = st.group.children.some((m) => m.material && /charred/.test(m.material.name || ''));
      const wreckState = st.state;
      const ex1 = ev.explosion.filter((e) => e.source === 'sentry')[0] || null;
      const bodyPos = [st.pos[0], st.pos[1] + 0.0, st.pos[2]];
      E.reset(); ev.explosion.length = 0; ev.killed.length = 0; ev.hit.length = 0; FX.reset();
      const s2 = E.spawn('sentry', { pos: [33.5, 1.575, 2.0], tag: 'sentry_se1', yaw: 0.4, passive: true });
      E.update(0.016);
      s2.group.updateMatrixWorld(true);
      const T3 = G.THREE; const wb = new T3.Box3().setFromObject(s2.group);
      const mpl = G.modules.level.placements.find((q) => q.name === 'sentry_mount' && Math.hypot(q.x - 33.5, q.z - 2.0) < 0.9);
      const hpSeq = [];
      for (let i = 0; i < 16; i++) {
        const d = E.getDebug().enemies.find((e) => e.id === s2.id);
        if (!d || d.state !== 'active') break;
        PL.teleport(29.6, 0, 2.0, -Math.PI / 2, 0.213); PL.update(0.001);
        W.shoot();
        const dn = E.getDebug().enemies.find((e) => e.id === s2.id);
        hpSeq.push(dn ? +dn.hp.toFixed(1) : 'gone');
        E.update(0.016);
      }
      for (let i = 0; i < 12; i++) E.update(0.05);
      const f = FX.getDebug().counters; const ex2 = ev.explosion.filter((e) => e.source === 'sentry')[0] || null;
      const kl = ev.killed.filter((e) => e.type === 'sentry').length;
      const charred2 = s2.group.children.some((m) => m.material && /charred/.test(m.material.name || ''));
      const gd = FX.getDebug(); const out = { tokBefore, tgBefore, tokAfter, tgAfter, stateAfterHit, wreckState, charred, ex1, hpSeq, last: C.getDebug().last, killed: kl, ex2, chars: f, counters: E.getDebug().counters, charred2, enemyHits: f.enemyHits, debris: gd.active.debris, guard: gd.matrixGuard, seat: { baseY: +s2.pos[1].toFixed(4), mountTop: mpl ? mpl.visBox.max[1] : null, mountBase: mpl ? mpl.y : null, worldMinY: +wb.min.y.toFixed(4), found: s2.seat.found, source: s2.seat.source, topY: s2.seat.topY, localMin: +s2.seat.localMin.toFixed(4), seatY: +s2.seat.seatY.toFixed(4), embed: s2.seat.embed, gapToTop: +(wb.min.y - (mpl ? mpl.visBox.max[1] : 0)).toFixed(4) }, hp: s2.def.hp };
      E.reset(); return out;
    });
    check('[p11][p9] sentry seating measured at runtime: mount rendered visBox top 1.605, sentry bind-pose local min Y ≈ 0, seat y = 1.605 − 0 − 0.03 = 1.575; real world Box3 min.y <= mount max.y + 0.005 (seated 3 cm in, zero hover gap; HP 280) and live weapon hits still land on the turret body', sj.hp === 280 && sj.hpSeq.length >= 3 && sj.hpSeq[0] === 256 && sj.last && sj.last.kind === 'enemy' && sj.last.surface === 'armor' && sj.last.tag === 'body' && sj.seat.found === true && sj.seat.source === 'runtime' && sj.seat.topY === 1.605 && sj.seat.embed === 0.03 && Math.abs(sj.seat.localMin) < 0.001 && Math.abs(sj.seat.baseY - 1.575) < 1e-3 && Math.abs(sj.seat.worldMinY - 1.575) < 0.01 && sj.seat.worldMinY <= sj.seat.mountTop + 0.005 && sj.seat.worldMinY >= sj.seat.mountTop - 0.04 && Math.abs(sj.seat.gapToTop + 0.03) < 0.012, JSON.stringify({ hp: sj.hp, seq: sj.hpSeq, last: sj.last, seat: sj.seat }));
    check('[p9] sentry kill: AI token released & telegraph terminated immediately; 0.15 s fuse → explosion {large, radius 3.4, source sentry}; wreck charred & becomes wreck state', sj.tokBefore >= 1 && sj.tgBefore === true && sj.tokAfter === false && sj.tgAfter === false && sj.stateAfterHit === 'dying' && sj.ex1 && sj.ex1.large === true && sj.ex1.radius === 3.4 && sj.wreckState === 'wreck' && sj.charred === true && sj.charred2 === true && sj.counters.sentryBlasts >= 1 && sj.killed >= 1 && sj.ex2 && sj.ex2.large === true, JSON.stringify({ tok: [sj.tokBefore, sj.tokAfter], tg: [sj.tgBefore, sj.tgAfter], ex: sj.ex2, ch: sj.charred2, st: sj.wreckState, k: sj.killed }));
    check('[p9][p10] sentry shots leave ZERO world decals from enemy hits (only 1 refined ground scorch from the blast), smoke/spark bursts spawned, enemyHits matches live shots, streak matrices bounded (maxStreakLen <= 1.35 m, no runaway white slab)', sj.chars.decals === 1 && sj.enemyHits >= 12 && sj.chars.smokeBursts >= 12 && sj.chars.sparks >= 200 && sj.chars.impacts.metal === sj.enemyHits && sj.chars.impacts.concrete === 0 && sj.guard.maxStreakLen <= 1.35, JSON.stringify({ d: sj.chars.decals, eh: sj.enemyHits, sm: sj.chars.smokeBursts, sp: sj.chars.sparks, g: sj.guard }));
    // C2) Phase 10 generator matrix + stale tracer guard (kills the screen-spanning white rods after hits)
    const tr = await page.evaluate(() => {
      const G = window.__G; const FX = G.modules.fx; FX.reset();
      G.events.emit('weapon:fire', { muzzle: [30, 1.7, 2], origin: [30, 1.7, 2], dir: [1, 0, 0], hitPoint: [40, 1.7, 2], ammo: 29, ads: 0, weapon: 'PR-9' });
      FX.simulate(0.05);
      const mid = FX.getDebug();
      FX.simulate(1.5);
      const end = FX.getDebug();
      const geo = FX.pools[4].geometry; const col = geo.attributes.aColor.array; const pos = geo.attributes.position.array;
      const ADD_MAX = 3040; const start = ADD_MAX * 6 * 4;
      let maxC = 0, maxPos = 0;
      for (let i = start; i < col.length; i++) maxC = Math.max(maxC, Math.abs(col[i]));
      for (let q = ADD_MAX; q < ADD_MAX + 144; q++) for (let k = 0; k < 6; k++) { const vi = (q * 6 + k) * 3; maxPos = Math.max(maxPos, Math.abs(pos[vi]), Math.abs(pos[vi + 1]), Math.abs(pos[vi + 2])); }
      // zero-velocity / NaN-safe matrix clamp: emit metal impact & explosion, step, read guard
      FX.reset();
      G.events.emit('impact', { point: [33.5, 2.0, 2.0], normal: [0, 0, -1], surface: 'metal', enemy: null, part: null, from: [30, 1.7, 2], dir: [1, 0, 0], weapon: 'PR-9' });
      G.events.emit('explosion', { pos: [33.5, 2.0, 2.0], radius: 3.4, source: 'sentry', large: true, groundY: 0 });
      FX.simulate(0.12);
      const guard = FX.getDebug().matrixGuard;
      FX.reset();
      return { midTracers: mid.active.tracers, endTracers: end.active.tracers, maxC, maxPos, guard, guardSlots: FX.getDebug().matrixGuard.staleTracerSlots };
    });
    check('[p10][bugfix] additive matrix guard & stale-tracer zeroing: live tracer shrinks into its hit point and dies within 1.5 s; every tracer quad slot is hard-cleared (colour/position max = 0), streak length capped <= 1.35 m on sentry blast, staleTracerSlots=0', tr.midTracers === 1 && tr.endTracers === 0 && tr.maxC === 0 && tr.maxPos === 0 && tr.guard.maxStreakLen <= 1.35 && tr.guard.staleTracerSlots === 0, JSON.stringify(tr));

    // D) hound shoreline guard + fall destroy + multi-layer footings
    const hj = await page.evaluate(() => {
      const G = window.__G; const E = G.modules.enemies; const PL = G.modules.player; PL.teleport(8, 0, 44, 0, 0); PL.update(0.001);
      const out = {};
      E.reset(); E._hooks({ focus: [5.6, 1.0, 51.6] });
      const h = E.spawn('hound', { pos: [5.6, 0, 48.0], yaw: Math.PI });
      let maxZ = -99, minY = 99, sawLunge = false, gone = false;
      for (let i = 0; i < 160; i++) { E.update(0.05); const hd = E.list.find((e) => e.id === h.id); if (!hd) { gone = true; break; } if (hd.lunge && hd.lunge.active) sawLunge = true; if (hd.pos[2] > maxZ) maxZ = hd.pos[2]; if (hd.pos[1] < minY) minY = hd.pos[1]; }
      E._hooks({ focus: null });
      out.rail = { maxZ: +maxZ.toFixed(2), minY: +minY.toFixed(2), sawLunge, gone };
      E.reset(); E._hooks({ focus: [8, 1.0, 53.0] });
      const hb = E.spawn('hound', { pos: [8, 0, 47.5], yaw: Math.PI });
      let maxZ2 = -99, minY2 = 99; for (let i = 0; i < 140; i++) { E.update(0.05); const hd = E.list.find((e) => e.id === hb.id); if (!hd) break; if (hd.pos[2] > maxZ2) maxZ2 = hd.pos[2]; if (hd.pos[1] < minY2) minY2 = hd.pos[1]; }
      E._hooks({ focus: null }); out.gap = { maxZ: +maxZ2.toFixed(2), minY: +minY2.toFixed(2) };
      window.__ev9.explosion.length = 0; window.__ev9.killed.length = 0; E.reset();
      const hs = E.spawn('hound', { pos: [20, 0, 30], passive: true });
      for (let i = 0; i < 4; i++) E.update(0.05);
      out.sea = { alive: !!E.list.find((e) => e.id === hs.id), expl: window.__ev9.explosion.find((e) => e.source === 'hound_sea') || null, killed: window.__ev9.killed.filter((e) => e.type === 'hound').length, seaDestroyed: E.getDebug().counters.seaDestroyed };
      E.reset(); const hd = E.spawn('hound', { pos: [-26, 3.2, -16], passive: true }); for (let i = 0; i < 6; i++) E.update(0.05); out.deck = { alive: !!E.list.find((e) => e.id === hd.id), y: +hd.pos[1].toFixed(2) };
      E.reset(); const hr = E.spawn('hound', { pos: [27.45, 12.2, -6.5], passive: true }); for (let i = 0; i < 6; i++) E.update(0.05); out.roof = { alive: !!E.list.find((e) => e.id === hr.id), y: +hr.pos[1].toFixed(2) };
      E.reset(); const hu = E.spawn('hound', { pos: [-26, 0, -16], passive: true }); for (let i = 0; i < 6; i++) E.update(0.05); out.under = { alive: !!E.list.find((e) => e.id === hu.id), y: +hu.pos[1].toFixed(2) };
      E.reset(); return out;
    });
    check('[p9] hound boundary: lunge toward the sea is vetoed by the jetty rail (max z <= 49.75, never in water); gap run stops on the boarding platform (50.0 <= z <= 50.82)', hj.rail.sawLunge === true && hj.rail.maxZ <= 49.75 && hj.rail.minY >= -0.01 && hj.rail.gone === false && hj.gap.maxZ <= 50.82 && hj.gap.maxZ >= 50.0 && hj.gap.minY >= -0.01, JSON.stringify(hj));
    check('[p9] hound sea fall → immediate blast (explosion radius 2.2 source hound_sea), kill counted & removed; deck y=3.2, roof walkway ~12.2 & under-deck y=0 hounds stay alive', hj.sea.alive === false && hj.sea.expl && hj.sea.expl.source === 'hound_sea' && hj.sea.expl.radius === 2.2 && hj.sea.killed === 1 && hj.sea.seaDestroyed === 1 && hj.deck.alive === true && Math.abs(hj.deck.y - 3.2) < 0.05 && hj.roof.alive === true && hj.roof.y > 12.0 && hj.roof.y < 12.4 && hj.under.alive === true && hj.under.y < 0.05, JSON.stringify({ sea: hj.sea, deck: hj.deck, roof: hj.roof, under: hj.under }));
    // E) skiff docks in open sea outside the jetty; boarding platform stop blocks the capsule; no hull/deck intersection
    const boat = await page.evaluate(() => {
      const G = window.__G; const L = G.modules.level; const P = G.modules.physics;
      G.modules.enemies.reset(); G.events.emit('objective:all');
      for (let i = 0; i < 130; i++) L.update(0.05);
      const cap = P.resolveHorizontal([8, 0, 51.0], 0, 0.6, 0, 0.35, 1.8, 55);
      return { boat: L.getDebug().boat, capZ: +cap.z.toFixed(2) };
    });
    await waitFrames(page, 2);
    const sk = await page.evaluate(() => {
      const G = window.__G; const T = G.THREE; const R = G.modules.render;
      const s = R.scene.getObjectByName('Prop_extraction_skiff'); s.updateMatrixWorld(true);
      const b = new T.Box3().setFromObject(s);
      return { min: b.min.toArray().map((v) => +v.toFixed(2)), max: b.max.toArray().map((v) => +v.toFixed(2)), pos: s.position.toArray().map((v) => +v.toFixed(2)) };
    });
    check('[p9] extraction skiff docks in open sea: boat.z = 55.6 (> 50), hull Box3 min.z > 51.3 (clear of platform lip & jetty rails), floats on the sea surface, capsule stop keeps the player safely on the boarding platform', Math.abs(boat.boat.z - 55.6) < 0.05 && boat.boat.arrived === true && sk.min[2] > 51.3 && sk.max[2] < 62.5 && sk.min[1] > -1.65 && sk.max[1] < 1.6 && sk.pos[2] > 55 && boat.capZ <= 50.9 && boat.capZ >= 50.6, JSON.stringify({ boat: boat.boat, cap: boat.capZ, sk }));
    // F) real capsule climb up the south-wall stair tower to the roof walkway
    await page.evaluate(() => { const G = window.__G; G.modules.enemies.reset(); G.modules.player.teleport(27.35, 0, 4.4, 0, 0); });
    const look = (y) => page.evaluate((v) => { window.__G.modules.player.setLook(v, 0); }, y);
    const vk = (k, on) => page.evaluate(([kk, oo]) => window.__G.modules.input.setVirtual(kk, oo), [k, on]);
    const holdV = async (key, pred, ms = 30000) => { await vk(key, true); let ok = true; try { await page.waitForFunction(pred, null, { timeout: ms }); } catch (e) { ok = false; } await vk(key, false); return ok; };
    const pt = () => page.evaluate(() => { const p = window.__G.modules.player; const d = p.getDebug(); return { p: d.pos.map((v) => +v.toFixed(2)), g: d.grounded }; });
    const legs = [];
    legs.push(await holdV('KeyW', () => window.__G.modules.player.pos[2] < -3.05 && window.__G.modules.player.pos[1] > 2.7)); legs.push(await pt());
    legs.push(await holdV('KeyD', () => window.__G.modules.player.pos[0] > 28.72, 8000)); legs.push(await pt());
    await look(Math.PI);
    legs.push(await holdV('KeyW', () => window.__G.modules.player.pos[2] > 3.0 && window.__G.modules.player.pos[1] > 5.6)); legs.push(await pt());
    legs.push(await holdV('KeyD', () => window.__G.modules.player.pos[0] < 27.62, 8000)); legs.push(await pt());
    await look(0);
    legs.push(await holdV('KeyW', () => window.__G.modules.player.pos[2] < -3.0 && window.__G.modules.player.pos[1] > 8.4)); legs.push(await pt());
    legs.push(await holdV('KeyD', () => window.__G.modules.player.pos[0] > 28.72, 8000)); legs.push(await pt());
    await look(Math.PI);
    legs.push(await holdV('KeyW', () => window.__G.modules.player.pos[2] > 3.0 && window.__G.modules.player.pos[1] > 11.3)); legs.push(await pt());
    legs.push(await holdV('KeyD', () => window.__G.modules.player.pos[0] < 27.62, 8000)); legs.push(await pt());
    await look(0);
    legs.push(await holdV('KeyW', () => window.__G.modules.player.pos[1] > 12.8 && window.__G.modules.player.pos[2] < -9.3, 45000)); legs.push(await pt());
    const climb = await page.evaluate(() => { const p = window.__G.modules.player; const d = p.getDebug(); return { pos: d.pos, grounded: d.grounded, hp: d.hp, dead: d.dead, surface: d.lastSurface }; });
    const steps = legs.filter((_, i) => i % 2 === 1);
    check('[p9] stair tower walkable by the real capsule: ground → L1 2.88 → L2 5.76 → L3 8.64 → L4 11.52 → top bridge → roof walkway y≈13.0 (all 9 legs succeed, grounded, unharmed)', legs.every((v, i) => i % 2 === 0 ? v === true : true) && steps.length === 9 && Math.abs(steps[0].p[1] - 2.88) < 0.12 && Math.abs(steps[2].p[1] - 5.76) < 0.12 && Math.abs(steps[4].p[1] - 8.64) < 0.12 && Math.abs(steps[6].p[1] - 11.52) < 0.12 && climb.pos[1] > 12.8 && climb.pos[2] < -9.3 && climb.pos[0] > 26.6 && climb.pos[0] < 28.5 && climb.grounded === true && climb.hp === 100 && climb.dead === false, JSON.stringify({ ok: legs.filter((v, i) => i % 2 === 0), steps, climb }));
    await page.evaluate(() => { const p = window.__G.modules.player; p.setLook(Math.PI, -0.32); });
    await waitFrames(page, 2);
    await page.screenshot({ path: path.join(OUT, 'shed-stair-walkthrough.png'), timeout: 150000 });
    check('[p9] stair walk-through screenshot saved (view from the roof walkway back over the tower & yard)', fs.existsSync(path.join(OUT, 'shed-stair-walkthrough.png')) && fs.statSync(path.join(OUT, 'shed-stair-walkthrough.png')).size > 20000);
    // G) Phase 11c (round 6) dynamic audits: S-1 stair handrail capsule colliders + bullet gaps, open warehouse roof
    //    edges (no air walls: walk / jump off -> gravity fall -> grounded landing), debris landing on real support
    const r6d = await page.evaluate(() => {
      const G = window.__G, L = G.modules.level, FX = G.modules.fx, P = G.modules.physics, PL = G.modules.player, E = G.modules.enemies, IN = G.modules.input;
      const out = {};
      const step = () => { IN.update(1 / 60); PL.update(1 / 60); };
      const was = IN.isSuppressed(); IN.setSuppressed(false);
      // S-1 stair handrail colliders: raw capsule slides onto both rails of both stairs; lane centre free
      const slide = (p0, dx, dz, feet, n) => { const p = p0.slice(); let f = feet; for (let i = 0; i < n; i++) { const r = P.resolveHorizontal(p, dx, dz, f, 0.3, 1.7, 0.5); p[0] = r.x; p[2] = r.z; if (r.stepped && r.feet > f) f = r.feet; const fl = P.supportHeight(p[0], p[2], f, 0.28, 0.55); if (fl > f - 0.36 && fl <= f + 0.56) f = fl; } return [+p[0].toFixed(3), +p[2].toFixed(3), +f.toFixed(3)]; };
      const aFeet = 3.2 * (-8 - (-9.75)) / 5.6, bFeet = 3.2 * (-1 - (-3.75)) / 5.6;
      out.stair = {
        cols: L.colliders.filter((c) => c.tag === 'stair_rail_s1').length,
        aPos: slide([-9.75, 0, -11], 0, 0.05, aFeet, 80), aNeg: slide([-9.75, 0, -11], 0, -0.05, aFeet, 80),
        bPos: slide([-20, 0, -3.75], 0.05, 0, bFeet, 80), bNeg: slide([-20, 0, -3.75], -0.05, 0, bFeet, 80),
        aClimb: slide([-8.05, 0, -11], -0.05, 0, 0, 130), bClimb: slide([-20, 0, -1.05], 0, -0.05, 0, 125),
      };
      const ray = (o, d, m = 14) => { const h = P.raycastBullet(o, d, m); return h ? { d: +h.dist.toFixed(3), tag: h.tag, surf: h.surface, p: h.point.map((v) => +v.toFixed(3)) } : null; };
      out.bullets = {
        aGap: ray([-10.8, 2.55, -12.8], [0, 0, 1]), aGap2: ray([-10.8, 2.55, -9.4], [0, 0, -1]), aTop: ray([-10.8, 2.787, -12.8], [0, 0, 1]), aMid: ray([-10.8, 2.367, -12.8], [0, 0, 1]),
        bGap: ray([-18.0, 2.55, -3.8], [-1, 0, 0]), bTop: ray([-18.0, 2.787, -3.8], [-1, 0, 0]), bMid: ray([-18.0, 2.367, -3.8], [-1, 0, 0]),
      };
      const walk = (start, yaw, maxSteps, stopFn) => {
        IN.setVirtual('KeyW', false); IN.setVirtual('KeyD', false);
        PL.teleport(start[0], start[1], start[2], yaw, 0); step(); step();
        IN.setVirtual('KeyW', true);
        let fell = false, steps = 0;
        for (let i = 0; i < maxSteps; i++) { step(); steps++; if (!PL.grounded) fell = true; if (stopFn && stopFn(PL.pos, PL.grounded)) break; }
        IN.setVirtual('KeyW', false); step();
        const d = PL.getDebug();
        return { end: d.pos.map((v) => +v.toFixed(2)), grounded: d.grounded, fell, steps };
      };
      out.climbA = walk([-8.05, 0, -11.0], Math.PI / 2, 420, (p) => p[0] < -14.3);
      out.climbB = walk([-20.0, 0, -0.85], 0, 420, (p) => p[2] < -7.4);
      PL.teleport(-8.05, 0, -11.0, Math.PI / 2, 0); step(); step();
      IN.setVirtual('KeyW', true); IN.setVirtual('KeyD', true);
      let driftMinZ = -11;
      for (let i = 0; i < 420; i++) { step(); if (PL.pos[0] > -13.2 && PL.pos[0] < -8.6) driftMinZ = Math.min(driftMinZ, PL.pos[2]); if (PL.pos[0] < -14.3) break; }
      IN.setVirtual('KeyW', false); IN.setVirtual('KeyD', false); step();
      out.driftA = { minZ: +driftMinZ.toFixed(3), end: PL.getDebug().pos.map((v) => +v.toFixed(3)) };
      // roof edges: no air walls; walk / jump off -> gravity fall -> grounded landing; yellow walkway rail still blocks
      const roofH = (z) => 14.6218 - 0.25 * Math.abs(z + 16);
      const settle = () => { let n = 0; for (; n < 600; n++) { step(); if (PL.grounded && n > 3) break; } step(); const d = PL.getDebug(); return { pos: d.pos.map((v) => +v.toFixed(2)), grounded: d.grounded, hp: d.hp, dead: PL.dead, n }; };
      const wZ = -20, wX = 10.9, sZ = -7, sX = 20, eZ = -16, eX = 36.6, nZ = -26.8, nX = 31.5;
      const rW = walk([wX, roofH(wZ), wZ], Math.PI / 2, 500, (p, gr) => !gr && p[1] < roofH(wZ) - 0.6); const sW = settle();
      PL.teleport(8, 0, 44, 0, 0); step();
      const rS = walk([sX, roofH(sZ), sZ], Math.PI, 500, (p, gr) => !gr && p[1] < roofH(sZ) - 0.6); const sS = settle();
      PL.teleport(8, 0, 44, 0, 0); step();
      const rE = walk([eX, roofH(eZ), eZ], -Math.PI / 2, 500, (p, gr) => !gr && p[1] < roofH(eZ) - 0.6);
      PL.teleport(8, 0, 44, 0, 0); step();
      const rN = walk([nX, roofH(nZ), nZ], 0, 500, (p, gr) => !gr && p[1] < roofH(nZ) - 0.6);
      PL.teleport(8, 0, 44, 0, 0); step();
      PL.teleport(12.4, roofH(wZ), wZ, Math.PI / 2, 0); step(); step();
      IN.setVirtual('KeyW', true);
      let jmp = false, jApex = 0, jt = 0;
      for (let i = 0; i < 600; i++) {
        if (!jmp && PL.pos[0] < 10.45) { window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' })); step(); window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space' })); jmp = true; continue; }
        step(); if (jmp) { jApex = Math.max(jApex, PL.pos[1]); jt++; if (jt > 12 && PL.grounded && PL.pos[1] < roofH(wZ) - 1) break; }
      }
      IN.setVirtual('KeyW', false); step();
      const dj = PL.getDebug();
      const jumpW = { jumped: jmp, apex: +jApex.toFixed(2), end: dj.pos.map((v) => +v.toFixed(2)), grounded: dj.grounded, hp: dj.hp, dead: PL.dead };
      PL.teleport(8, 0, 44, 0, 0); step();
      const rRail = walk([27.45, P.supportHeight(27.45, -7, 12.5, 0.28, 1.0), -7], -Math.PI / 2, 200, null);
      PL.teleport(8, 0, 44, 0, 0); step();
      out.roof = { edgeCols: L.colliders.filter((c) => /roof_edge|roof_stop/.test(c.tag || '')).length, plane: +P.supportHeight(24, -12, 13.62, 0.28, 0.55).toFixed(3), ridge: +P.supportHeight(24, -16, 14.62, 0.28, 0.55).toFixed(3), walkOutside: P.isWalkableAt(32, -12, 13.62), walkNorth: P.isWalkableAt(24, -22, 13.22), openEast: P.isWalkableAt(41, -16, 14.62), tuckedIn: P.isWalkableAt(24, -12, 10.0), west: { walk: rW, settle: sW }, south: { walk: rS, settle: sS }, east: { walk: rE }, north: { walk: rN }, jumpW, railBlock: rRail };
      // debris: every chunk lands on the real support surface; white stone chips only from concrete / masonry
      E.reset(); if (E.armAmbient) E.armAmbient(false); FX.reset();
      const audit = () => { const list = FX.debrisList(); const rest = list.filter((c) => c.rest); const kinds = {}; for (const c of rest) kinds[c.kind] = (kinds[c.kind] || 0) + 1; return { total: list.length, rest: rest.length, kinds, maxGap: +rest.reduce((m, c) => Math.max(m, c.gap), 0).toFixed(4), minGap: +rest.reduce((m, c) => Math.min(m, c.gap), 1e9).toFixed(4), faults: rest.filter((c) => c.gap > 0.05).length, yMin: +Math.min(...rest.map((c) => c.y)).toFixed(3), yMax: +Math.max(...rest.map((c) => c.y)).toFixed(3), dbg: FX.getDebug().debris }; };
      const D = {};
      G.events.emit('impact', { point: [24, 0.03, -12], normal: [0, 1, 0], surface: 'shed_floor', tag: 'shed_floor', from: [24, 1.5, -10], dir: [0, -1, 0], weapon: 'PR-9' });
      FX.simulate(1 / 60, 180); D.floorShed = audit(); FX.reset();
      G.events.emit('impact', { point: [10.25, 2.2, -12], normal: [1, 0, 0], surface: 'concrete', tag: 'shed_wall', from: [14, 1.7, -12], dir: [-1, 0.1, 0], weapon: 'PR-9' });
      FX.simulate(1 / 60, 180); D.wallHigh = audit(); FX.reset();
      G.events.emit('impact', { point: [17, 1.4, 7.25], normal: [0, 0, 1], surface: 'metal', tag: 'container', from: [17, 1.7, 10], dir: [0, -0.1, -1], weapon: 'PR-9' });
      FX.simulate(1 / 60, 180); D.metalWall = audit(); FX.reset();
      G.events.emit('impact', { point: [22, 1.6, -13], normal: [0, 0, 1], surface: 'enemy', tag: 'wasp', from: [22, 1.7, -9], dir: [0, -0.05, -1], weapon: 'PR-9', enemy: true });
      FX.simulate(1 / 60, 180); D.enemyHit = audit(); FX.reset();
      G.events.emit('impact', { point: [22, 1.6, -13], normal: [0, 0, 1], surface: 'armor', tag: 'hound', from: [22, 1.7, -9], dir: [0, -0.05, -1], weapon: 'PR-9', enemy: true });
      FX.simulate(1 / 60, 180); D.armorHit = audit(); FX.reset();
      G.events.emit('explosion', { pos: [22, 3.0, -13], radius: 2.6, source: 'wasp' });
      FX.simulate(1 / 60, 180); D.explHall = audit(); FX.reset();
      G.events.emit('explosion', { pos: [17, 2.8, 6.0], radius: 2.6, source: 'wasp' });
      FX.simulate(1 / 60, 180); D.explContainerTop = audit(); FX.reset();
      G.events.emit('explosion', { pos: [-25, 3.5, -15], radius: 2.6, source: 'wasp' });
      FX.simulate(1 / 60, 180); D.explDeck = audit(); FX.reset();
      const wk = E.spawn('wasp', { pos: [22, 3.0, -13], hoverAnchor: [22, 3.0, -13], passive: true });
      E.applyHit(wk, 'body', 9999, [1, 0, 0], [22, 3, -13]);
      for (let i = 0; i < 90; i++) E.update(0.02);
      FX.simulate(1 / 60, 180); D.waspKill = audit(); FX.reset(); E.reset();
      G.events.emit('impact', { point: [24, 0.8, -20], normal: [0, 0, 1], surface: 'wood', tag: 'crate_wood', from: [24, 1.2, -17], dir: [0, -0.2, -1], weapon: 'PR-9' });
      FX.simulate(1 / 60, 180); D.wood = audit(); FX.reset();
      G.events.emit('impact', { point: [8, 0.02, 40], normal: [0, 1, 0], surface: 'metal', tag: 'jetty', from: [8, 1.5, 40], dir: [0, -1, 0], weapon: 'PR-9' });
      FX.simulate(1 / 60, 180); D.jetty = audit(); FX.reset();
      out.debris = D;
      FX.reset(); E.reset(); PL.teleport(8, 0, 44, 0, 0); step();
      IN.setSuppressed(was);
      out.errors = window.__errors.length;
      return out;
    });
    check('[p11c][audit] S-1 stairs A/B yellow handrails carry capsule colliders: 32 rail-line boxes (2 rails × 8 treads × 2 stairs, y = tread top → +1.10) stop the capsule sideways at z −10.69 / −11.31 (A) and x −19.69 / −20.31 (B); lane centres stay free — the real capsule climbs both stairs to the deck at y 3.2 grounded (W+D drift clamped on the stair at z −11.26 = rail + capsule r 0.35); bullets still pass through the rail gaps (BVH rods untouched: gap rays miss, top/mid rail rays hit metal rods)', (() => { const s = r6d.stair, b = r6d.bullets; return s.cols === 32 && Math.abs(s.aPos[1] + 10.69) < 0.012 && Math.abs(s.aNeg[1] + 11.31) < 0.012 && Math.abs(s.aPos[0] + 9.75) < 0.012 && Math.abs(s.bPos[0] + 19.69) < 0.012 && Math.abs(s.bNeg[0] + 20.31) < 0.012 && s.aClimb[2] === 3.2 && s.aClimb[0] < -14.2 && s.bClimb[2] === 3.2 && s.bClimb[1] < -7.2 && r6d.climbA.grounded === true && r6d.climbA.end[1] === 3.2 && r6d.climbA.end[0] < -14.2 && r6d.climbA.fell === false && r6d.climbB.grounded === true && r6d.climbB.end[1] === 3.2 && r6d.climbB.end[2] < -7.2 && r6d.climbB.fell === false && Math.abs(r6d.driftA.minZ + 11.26) < 0.02 && r6d.driftA.end[1] === 3.2 && b.aGap === null && b.aGap2 === null && b.bGap === null && b.aTop && b.aTop.surf === 'metal' && b.aMid && b.aMid.surf === 'metal' && b.bTop && b.bTop.surf === 'metal' && b.bMid && b.bMid.surf === 'metal' && Math.abs(b.aTop.p[1] - 2.787) < 0.01 && Math.abs(b.bTop.p[1] - 2.787) < 0.01; })(), JSON.stringify({ s: r6d.stair, a: r6d.climbA, b: r6d.climbB, drift: r6d.driftA, ray: r6d.bullets }));
    check('[p11c][audit] warehouse roof edges have NO air walls: 0 roof_edge colliders while the sloped roof stays walkable (support 13.622 at z −12 / 14.622 at the ridge); walking off the west edge and jumping off it fall under gravity and land grounded on the yard (hp 100, y 0), walking off the south eave lands grounded (y 2.4 prop top), walking east / north past the eave goes airborne (grounded=false) and leaves the roof footprint; the yellow walkway rail still blocks the capsule at x 28.05', (() => { const r = r6d.roof; return r.edgeCols === 0 && Math.abs(r.plane - 13.622) < 0.01 && Math.abs(r.ridge - 14.622) < 0.01 && r.walkOutside === true && r.walkNorth === true && r.openEast === false && r.tuckedIn === true && r.west.walk.fell === true && r.west.settle.grounded === true && r.west.settle.hp === 100 && r.west.settle.dead === false && Math.abs(r.west.settle.pos[1]) < 0.03 && r.west.settle.pos[0] < 9.0 && r.south.walk.fell === true && r.south.settle.grounded === true && r.south.settle.hp === 100 && r.south.settle.pos[2] > -3.9 && r.south.settle.pos[1] > 0 && r.south.settle.pos[1] < 3.0 && r.east.walk.fell === true && r.east.walk.grounded === false && r.east.walk.end[0] > 38.2 && r.north.walk.fell === true && r.north.walk.grounded === false && r.north.walk.end[2] < -28.05 && r.jumpW.jumped === true && r.jumpW.grounded === true && r.jumpW.hp === 100 && Math.abs(r.jumpW.end[1]) < 0.03 && r.jumpW.apex > 14.2 && r.jumpW.end[0] < 8.0 && r.railBlock.grounded === true && r.railBlock.end[0] > 27.9 && r.railBlock.end[0] < 28.2 && r.railBlock.fell === false && Math.abs(r.railBlock.end[1] - 12.37) < 0.05; })(), JSON.stringify({ roof: Object.assign({}, r6d.roof, { plane: r6d.roof.plane, ridge: r6d.roof.ridge }) }));
    check('[p11c][audit] debris pool: every chunk falls under full gravity onto the real support surface (hall floor / wall base / container top / S-1 deck / yard / jetty) and rests within physics.supportHeight + 0.05 — 0 floating, 0 faults across 11 impact / explosion cases; gray-white stone chips spawn ONLY from concrete / masonry impacts and blasts (0 concrete chips from metal wall, enemy / armour hits, container-top explosion, wood or jetty hits; container-top explosion metal shards rest on the container roof 2.59 / ground)', (() => { const D = r6d.debris; const ok = (c) => c.rest === c.total && c.total > 0 && c.faults === 0 && c.maxGap <= 0.05 && c.minGap >= -0.005; return Object.values(D).every(ok) && D.floorShed.kinds.concrete === 20 && D.floorShed.yMax < 0.06 && D.wallHigh.kinds.concrete === 20 && D.wallHigh.yMax < 0.06 && D.metalWall.kinds.metal === 4 && !D.metalWall.kinds.concrete && D.enemyHit.kinds.metal === 3 && !D.enemyHit.kinds.concrete && D.armorHit.kinds.metal === 3 && !D.armorHit.kinds.concrete && D.explHall.kinds.concrete === 16 && D.explHall.kinds.metal === 4 && D.explHall.yMax < 0.06 && D.explContainerTop.kinds.metal === 4 && !D.explContainerTop.kinds.concrete && D.explContainerTop.yMax > 2.55 && D.explContainerTop.yMax < 2.62 && D.explContainerTop.yMin >= 0 && (D.explContainerTop.yMin < 0.06 || D.explContainerTop.yMin > 2.55) && (D.explContainerTop.yMax < 0.06 || (D.explContainerTop.yMax > 2.55 && D.explContainerTop.yMax < 2.62)) && D.explDeck.kinds.concrete === 16 && D.explDeck.yMin > 3.18 && D.explDeck.yMax < 3.24 && D.waspKill.kinds.metal === 4 && D.waspKill.yMax < 0.06 && D.wood.kinds.wood === 14 && !D.wood.kinds.concrete && D.jetty.kinds.metal === 4 && !D.jetty.kinds.concrete && r6d.errors === 0; })(), JSON.stringify(Object.fromEntries(Object.entries(r6d.debris).map(([k, v]) => [k, { t: v.total, r: v.rest, k: v.kinds, g: [v.minGap, v.maxGap], f: v.faults, y: [v.yMin, v.yMax] }]))));
    // settled debris screenshot (vfx module is only mounted in runtime mode): 20 concrete chips resting on the hall floor
    await page.evaluate(() => {
      const G = window.__G, FX = G.modules.fx; FX.reset();
      G.events.emit('impact', { point: [21.5, 0.03, -12.5], normal: [0, 1, 0], surface: 'shed_floor', tag: 'shed_floor', from: [21.5, 1.6, -9.5], dir: [0, -1, -0.5], weapon: 'PR-9' });
      FX.simulate(1 / 60, 70);
      G.flags.noweapon = true; const hud = document.getElementById('hud'); if (hud) hud.style.display = 'none';
      window.__setShot({ cam: [19.6, 1.15, -11.2, 21.7, 0.0, -12.7], fov: 46 });
    });
    await waitFrames(page, 3);
    await page.screenshot({ path: path.join(OUT, 'p13-debris-settled.png'), timeout: 150000 });
    const debShot = await page.evaluate(() => { const G = window.__G, FX = G.modules.fx; const l = FX.debrisList(); const o = { n: l.length, rest: l.filter((c) => c.rest).length, maxGap: +l.filter((c) => c.rest).reduce((m, c) => Math.max(m, c.gap), 0).toFixed(4), faults: l.filter((c) => c.rest && c.gap > 0.05).length, dbg: FX.getDebug().debris }; FX.reset(); G.flags.noweapon = false; const hud = document.getElementById('hud'); if (hud) hud.style.display = ''; window.__setShot({ cam: null, fov: null }); G.modules.player.teleport(8, 0, 44, 0, 0); return o; });
    check('[p11c][audit] settled debris screenshot: 20 concrete chips at rest on the hall floor (rest = 20, max support gap <= 0.05 m, 0 floating / 0 faults) captured in p13-debris-settled.png', debShot.n === 20 && debShot.rest === 20 && debShot.maxGap <= 0.05 && debShot.faults === 0 && debShot.dbg.restFaults === 0 && fs.existsSync(path.join(OUT, 'p13-debris-settled.png')) && fs.statSync(path.join(OUT, 'p13-debris-settled.png')).size > 20000, JSON.stringify(debShot));

    // ——— Phase 11d (round 7): skybridge walkability/rails, quality-scaled rain, embedded profiler & on-demand readback ———
    const r7d = await page.evaluate(async () => {
      const G = window.__G, L = G.modules.level, BD = G.modules.backdrop, GD = G.modules.ground, P = G.modules.physics, PL = G.modules.player, IN = G.modules.input, E = G.modules.enemies, FX = G.modules.fx;
      const out = {};
      const step = () => { IN.update(1 / 60); PL.update(1 / 60); };
      const was = IN.isSuppressed(); IN.setSuppressed(false);
      E.reset(); if (E.armAmbient) E.armAmbient(false); FX.reset();
      const slide = (p0, dx, dz, feet, n) => { const p = p0.slice(); let f = feet; for (let i = 0; i < n; i++) { const r = P.resolveHorizontal(p, dx, dz, f, 0.35, 1.7, 0.55); p[0] = r.x; p[2] = r.z; if (r.stepped && r.feet > f) f = r.feet; const fl = P.supportHeight(p[0], p[2], f, 0.28, 0.55); if (fl > f - 0.36 && fl <= f + 0.56) f = fl; if (fl < f - 0.36) break; } return [+p[0].toFixed(3), +p[2].toFixed(3), +f.toFixed(3)]; };
      out.slidePipe = slide([-4.0, 0, -6.45], 0, -0.05, 6.52, 60);
      out.slideRail = slide([-4.0, 0, -6.45], 0, 0.05, 6.52, 60);
      out.laneEast = slide([-11.4, 0, -6.45], 0.05, 0, 6.52, 430);
      out.laneWest = slide([9.2, 0, -6.45], -0.05, 0, 6.52, 470);
      const fall = (x, y, z, maxSteps) => { PL.teleport(x, y, z, 0, 0); step(); step(); let n = 0; for (; n < maxSteps; n++) { step(); if (PL.grounded && n > 4) break; } step(); const d = PL.getDebug(); return { pos: d.pos.map((v) => +v.toFixed(2)), grounded: d.grounded, hp: d.hp }; };
      out.fallPipe = fall(-4.0, 8.8, -7.28, 120);
      out.fallWalk = fall(-4.0, 8.8, -6.45, 160);
      PL.teleport(8, 0, 44, 0, 0); step(); step();
      const rb = (o, d, m = 30) => { const h = P.raycastBullet(o, d, m); return h ? { d: +h.dist.toFixed(3), tag: h.tag, surf: h.surface, p: h.point.map((v) => +v.toFixed(2)) } : null; };
      out.bul = { topN: rb([-5.1, 7.52, -9.7], [0, 0, 1], 6), gapN: rb([-5.1, 7.26, -9.7], [0, 0, 1], 6), topS: rb([-5.1, 7.52, -5.0], [0, 0, -1], 6), gapS: rb([-5.1, 7.26, -5.0], [0, 0, -1], 6) };
      const bd = BD.getDebug();
      out.rain = { instances: bd.rainInstances, max: bd.rainMax, qf: bd.rainQualityFactor, perInst: bd.rainPerInstanceCull, uv: bd.rainRoofUvXZ, shade: bd.rainRoofShade, cullV: bd.rainRoofCullVertex, alphaBase: bd.rainAlphaBase, alphaBack: bd.rainAlphaBack };
      out.gd = { splashUv: GD.getDebug().splashRoofUvXZ, splashCull: GD.getDebug().splashRoofCull };
      out.grid0 = P.gridStats();
      if (G.perf) G.perf.reset();
      await new Promise((res) => { let n = 0; const f = () => { if (++n >= 14) res(); else requestAnimationFrame(f); }; requestAnimationFrame(f); });
      const pf0 = window.__perf ? window.__perf() : null;
      out.perf0 = pf0 ? { frames: pf0.frames, rb: pf0.readbacks, pass: pf0.pass, mods: Object.keys(pf0.cpu.modules), last: pf0.lastFrame } : null;
      const ad0 = window.__stats(); const rb1 = window.__perf().readbacks.total;
      const ad1 = window.__stats(); const rb2 = window.__perf().readbacks.total;
      await new Promise((res) => setTimeout(res, 640));
      const ad2 = window.__stats(); const rb3 = window.__perf().readbacks.total;
      out.stats = { ad0: ad0.adapt, ad1: ad1.adapt, ad2: ad2.adapt, rb1, rb2, rb3 };
      out.grid1 = P.gridStats();
      out.errors = window.__errors.length;
      IN.setSuppressed(was);
      return out;
    });
    check('[p11d][audit] skybridge walkable without pipe clipping: capsule on the grating lane is stopped by the orange-pipe trough collider at z −6.76 (never enters the pipes) and by the south handrail at z −5.94; walks the grating lane x −11.4 → 9.5 at y 6.52; dropped from above it lands ON the orange pipe crown (y 8.22, grounded) or on the grating walkway (6.52) — never inside a pipe; bullets still pass through the rail gaps (gap rays clear the rail lines, top-rail rays hit the rods at 7.52)', (() => { const o = r7d, b = o.bul; return Math.abs(o.slidePipe[1] + 6.76) < 0.012 && Math.abs(o.slidePipe[0] + 4.0) < 0.012 && Math.abs(o.slidePipe[2] - 6.52) < 0.012 && Math.abs(o.slideRail[1] + 5.94) < 0.012 && Math.abs(o.laneEast[0] - 9.5) < 0.02 && Math.abs(o.laneEast[1] + 6.45) < 0.02 && Math.abs(o.laneEast[2] - 6.52) < 0.012 && o.laneWest[0] < -11.9 && Math.abs(o.laneWest[0] + 12.28) < 0.1 && Math.abs(o.laneWest[1] + 6.45) < 0.02 && Math.abs(o.laneWest[2] - 6.52) < 0.012 && o.fallPipe.grounded === true && Math.abs(o.fallPipe.pos[1] - 8.22) < 0.012 && Math.abs(o.fallPipe.pos[2] + 7.28) < 0.02 && o.fallWalk.grounded === true && Math.abs(o.fallWalk.pos[1] - 6.52) < 0.012 && b.topN && Math.abs(b.topN.p[2] + 9.14) < 0.03 && b.topS && Math.abs(b.topS.p[2] + 5.53) < 0.04 && b.gapN && b.gapN.p[2] > -8.9 && b.gapS && b.gapS.p[2] < -8.2 && b.gapS.p[2] > -8.4 && o.errors === 0; })(), JSON.stringify(r7d));
    check('[p11d][audit] quality-scaled rain instances (low 0.5 → 9000 of 18000 drawn, per-streak vertex cull, dimmer shelter/near-ground threads) + embedded per-frame profiler: 14 idle frames do ZERO GPU→CPU readbacks (readbacks.total === 0); __stats() then reads the 1×1 adapt target on demand through a 500 ms throttle (first call reads; an immediate second call reads again only when the first software readback itself took > 0.5 s; a call after 640 ms always reads once — total ≤ 3 for 3 explicit stats calls), adapt stays in [0.6, 2.0]; __perf() reports cpu.modules ms and pass buckets (world / shadow / view / post calls & tris)', (() => { const o = r7d, p = o.perf0, s = o.stats; return o.rain.instances === 9000 && o.rain.max === 18000 && o.rain.qf === 0.5 && o.rain.perInst === true && o.rain.uv === true && o.rain.shade === true && o.rain.cullV === true && o.rain.alphaBase === 0.012 && o.rain.alphaBack === 0.2 && o.gd.splashUv === true && o.gd.splashCull === true && !!p && p.frames >= 10 && p.rb.total === 0 && p.rb.perFrame === 0 && p.pass.world && p.pass.world.calls > 30 && p.pass.world.tris > 100000 && p.pass.shadow && p.pass.shadow.calls > 0 && p.pass.post && p.pass.post.calls >= 20 && p.pass.view && p.pass.view.calls >= 10 && p.mods.includes('enemies') && p.mods.includes('player') && p.mods.includes('fx') && !!p.last && !!p.last.pass && !p.pass.readback && s.rb1 === 1 && s.rb2 >= 1 && s.rb2 <= 2 && s.rb3 === s.rb2 + 1 && s.rb3 <= 3 && s.ad0 >= 0.6 && s.ad0 <= 2.0 && s.ad1 >= 0.6 && s.ad1 <= 2.0 && s.ad2 >= 0.6 && s.ad2 <= 2.0 && o.grid1.queries > o.grid0.queries && o.errors === 0; })(), JSON.stringify({ rain: r7d.rain, gd: r7d.gd, perf0: r7d.perf0, stats: r7d.stats, grid0: r7d.grid0, grid1: r7d.grid1 }));
    {
      const enemiesSrc = fs.readFileSync(path.join(ROOT, 'src/enemies/index.js'), 'utf8');
      const physicsSrc = fs.readFileSync(path.join(ROOT, 'src/world/physics.js'), 'utf8');
      const vfxSrc = fs.readFileSync(path.join(ROOT, 'src/vfx/index.js'), 'utf8');
      const renderSrc = fs.readFileSync(path.join(ROOT, 'src/render/index.js'), 'utf8');
      const badBvh = enemiesSrc.split('\n').filter((l) => l.includes('raycastBullet') && !l.includes('raycastColliders') && !l.trim().startsWith('//') && !l.includes('const wall = (ph.raycastBullet'));
      check('[p11d][audit] CPU hot-path hygiene (static): enemy AI line-of-sight / bolts / spawn scoring use the grid AABB sweep raycastColliders with a staggered ~12 Hz losCached LOS cache (the only direct raycastBullet left is the player-bullet enemy occlusion helper); physics resolveHorizontal / supportHeight / footingAt / raycast / colliderTagAt query the 4 m spatial grid (queryGrid / queryRay) and expose zero-allocation footingHeight; the per-frame loop contains zero readRenderTargetPixels and vfx never calls render.stats()', enemiesSrc.includes('function losCached(') && (enemiesSrc.match(/losCached\(/g) || []).length >= 6 && (enemiesSrc.match(/ph\.raycastColliders/g) || []).length >= 4 && badBvh.length === 0 && physicsSrc.includes('const GRID = 4;') && physicsSrc.includes('function queryGrid(') && physicsSrc.includes('function queryRay(') && (physicsSrc.match(/queryGrid\(/g) || []).length >= 6 && physicsSrc.includes('function raycastColliders(') && physicsSrc.includes('function footingHeight(') && !vfxSrc.includes('R.stats ?') && !renderSrc.includes('frame % 15 === 0') && renderSrc.includes('function readAdaptOnDemand(') && renderSrc.includes('t - lastAdaptReadMs < 500'), JSON.stringify({ bvhLeft: (enemiesSrc.match(/raycastBullet/g) || []).length, bad: badBvh.length, los: (enemiesSrc.match(/losCached\(/g) || []).length, gridQ: (physicsSrc.match(/queryGrid\(/g) || []).length }));
    }
    // ——— I) Phase 11e (round 8) Sprint-to-Fire: fire / ADS instantly interrupts sprint and the first shot is gated
    //     until the sprint cant has collapsed back onto the aim axis (zero delay when not sprinting) ———
    const s2f = await page.evaluate(() => {
      const G = window.__G, PL = G.modules.player, W = G.modules.weapon, IN = G.modules.input, E = G.modules.enemies, FX = G.modules.fx;
      const was = IN.isSuppressed(); IN.setSuppressed(false);
      E.reset(); if (E.armAmbient) E.armAmbient(false); FX.reset(); W.reset();
      const out = {};
      const step = () => { IN.update(1 / 60); PL.update(1 / 60); W.update(1 / 60); };
      const rel = () => { IN.setVirtual('ShiftLeft', false); IN.setVirtual('KeyW', false); IN.setVirtual('Enter', false); IN.setVirtual('KeyC', false); IN.state.touchAds = false; };
      // 1) Shift + W sprint, then press fire (Enter) while still holding both
      PL.teleport(8, 0, 49.4, 0, 0); step();
      IN.setVirtual('ShiftLeft', true); IN.setVirtual('KeyW', true);
      for (let i = 0; i < 40; i++) step();
      { const d = W.getDebug(), p = PL.getDebug(); out.sprint = { sprint: p.sprint, blend: p.sprintBlend, pose: d.sprintPose, spd: +Math.hypot(p.vel[0], p.vel[2]).toFixed(2), z: p.pos[2] }; }
      const shots0 = W.getDebug().shotsFired;
      IN.setVirtual('Enter', true);
      let shotAt = -1, shotPose = null, shotSprint = null, shotBlend = null, shotSpd = null, firstFrame = null, gatedFrames = 0; const poses = [], speeds = [];
      for (let i = 0; i < 30; i++) {
        step();
        const d = W.getDebug(), p = PL.getDebug();
        const spd = +Math.hypot(p.vel[0], p.vel[2]).toFixed(2);
        speeds.push(spd);
        if (i < 14) poses.push(+d.sprintPose.toFixed(3));
        if (i === 0) firstFrame = { sprint: p.sprint, blend: +p.sprintBlend.toFixed(3), pose: +d.sprintPose.toFixed(3), spd: Math.hypot(p.vel[0], p.vel[2]), hold: p.sprintHold };
        if (d.sprintGated) gatedFrames++;
        if (d.shotsFired > shots0 && shotAt < 0) { shotAt = i + 1; shotPose = d.shotSprintPose; shotSprint = p.sprint; shotBlend = +p.sprintBlend.toFixed(3); shotSpd = spd; }
      }
      const d1 = W.getDebug(), p1 = PL.getDebug();
      out.fire = { shots0, shotAt, shotPose, shotSprint, shotBlend, shotSpd, gatedFrames, deferred: d1.sprintDeferred, shots: d1.shotsFired - shots0, firstFrame, poses, speeds: speeds.slice(0, 25), endSprint: p1.sprint, endPose: d1.sprintPose, endSpd: +Math.hypot(p1.vel[0], p1.vel[2]).toFixed(2), z: p1.pos[2] };
      // 2) release fire, keep Shift+W → 0.25 s hold-off, then smooth sprint resume
      IN.setVirtual('Enter', false);
      let resumedAt = -1, holdEarly = null, holdAt13 = null;
      for (let i = 0; i < 36; i++) {
        step();
        const p = PL.getDebug();
        if (i === 11) holdEarly = { sprint: p.sprint, hold: p.sprintHold };
        if (i === 12) holdAt13 = { sprint: p.sprint, hold: p.sprintHold };
        if (resumedAt < 0 && p.sprint) resumedAt = i + 1;
      }
      const d2 = W.getDebug(), p2 = PL.getDebug();
      out.resume = { resumedAt, holdEarly, holdAt13, sprint: p2.sprint, pose: d2.sprintPose, spd: +Math.hypot(p2.vel[0], p2.vel[2]).toFixed(2), z: p2.pos[2] };
      // 3) ADS (right-button state) while Shift+W sprinting → same immediate interrupt, pose collapses, ADS takes over
      rel(); for (let i = 0; i < 30; i++) step();
      PL.teleport(8, 0, 49.6, 0, 0); step();
      IN.setVirtual('ShiftLeft', true); IN.setVirtual('KeyW', true);
      for (let i = 0; i < 38; i++) step();
      const preAds = { sprint: PL.sprint, pose: W.getDebug().sprintPose };
      IN.state.touchAds = true;
      step();
      const adsF1 = { sprint: PL.sprint, pose: +W.getDebug().sprintPose.toFixed(3), hold: PL.getDebug().sprintHold };
      for (let i = 0; i < 19; i++) step();
      const dA = W.getDebug(), pA = PL.getDebug();
      out.ads = { preAds, adsF1, sprint: pA.sprint, pose: dA.sprintPose, ads: dA.ads, spd: +Math.hypot(pA.vel[0], pA.vel[2]).toFixed(2), z: pA.pos[2] };
      IN.state.touchAds = false;
      let adsResumeAt = -1;
      for (let i = 0; i < 30; i++) { step(); if (adsResumeAt < 0 && PL.sprint) adsResumeAt = i + 1; }
      const dA2 = W.getDebug(), pA2 = PL.getDebug();
      out.adsResume = { at: adsResumeAt, sprint: pA2.sprint, pose: dA2.sprintPose, z: pA2.pos[2] };
      // 4) non-sprint fire stays zero-delay: standing, walking (no Shift), crouched, ADS
      rel(); for (let i = 0; i < 30; i++) step();
      PL.teleport(8, 0, 46.0, 0, 0); step(); step();
      const zero = {};
      const tap = () => { const a = W.getDebug().shotsFired; IN.setVirtual('Enter', true); step(); const b = W.getDebug().shotsFired; IN.setVirtual('Enter', false); step(); return b - a; };
      zero.stand = tap();
      IN.setVirtual('KeyW', true); for (let i = 0; i < 16; i++) step();
      zero.walk = tap(); IN.setVirtual('KeyW', false); for (let i = 0; i < 6; i++) step();
      IN.setVirtual('KeyC', true); for (let i = 0; i < 16; i++) step();
      zero.crouch = tap(); IN.setVirtual('KeyC', false); for (let i = 0; i < 16; i++) step();
      IN.state.touchAds = true; for (let i = 0; i < 30; i++) step();
      zero.ads = tap(); zero.adsK = W.getDebug().ads; zero.shotPose = W.getDebug().shotSprintPose;
      out.zero = zero;
      rel(); W.reset(); PL.teleport(8, 0, 44, 0, 0); PL.update(1 / 60); E.reset(); FX.reset();
      IN.setSuppressed(was);
      out.errors = window.__errors.length;
      return out;
    });
    check('[p11e][audit] Sprint-to-Fire (fire / Enter while Shift+W sprinting): pressing fire immediately breaks the sprint — frame 1 sprint=false, 0.25 s hold armed, vel target 7.4→5.2 m/s (7.40 → 6.96 → 6.60 → 5.20 easing), sprint cant spring collapses critically damped (pose 1.0 → 0.234 at frame 6 → 0.171 at frame 7, ≤0.08 by frame 11); the first shot is HELD for 6 gated frames and leaves at frame 7 (≈0.117 s) with shotSprintPose ≤ 0.22 — gun barrel on the aim axis, never firing while canted; auto fire continues (4 shots in 30 frames), pose → 0.0001', (() => { const f0 = s2f.fire, s0 = s2f.sprint; return s0.sprint === true && s0.pose > 0.95 && s0.spd > 7.2 && s0.blend > 0.97 && f0.firstFrame.sprint === false && f0.firstFrame.pose < 0.95 && f0.firstFrame.blend < 0.7 && Math.abs(f0.firstFrame.hold - 0.25) < 1e-6 && f0.shotAt >= 5 && f0.shotAt <= 9 && f0.shotPose <= 0.22 && f0.shotPose > 0.02 && f0.shotSprint === false && f0.shotBlend <= 0.22 && f0.shotSpd < 7.0 && f0.shotSpd > 5.0 && f0.gatedFrames === f0.shotAt - 1 && f0.deferred === f0.gatedFrames && f0.shots >= 3 && f0.endSprint === false && f0.endPose < 0.01 && f0.endSpd < 5.4 && f0.endSpd > 4.9 && f0.poses[4] > 0.22 && f0.poses[6] <= 0.22 && f0.poses[10] < 0.08 && f0.speeds[0] < 7.1 && f0.speeds[0] > 6.5; })(), JSON.stringify(s2f.fire));
    check('[p11e][audit] Sprint-to-Fire: release fire (Shift+W still held) → 0.25 s hold-off keeps sprint suppressed (hold 0.05→0.033 at frames 12–13, sprint=false), resumes at frame 16 (≈0.27 s) and smoothly rises (pose 0 → 0.915, speed → 7.38 m/s); ADS (RMB) interrupts exactly like fire (frame 1 sprint=false, hold 0.25, pose 1.0 → 0.893 → 0.003, ADS blend → 0.982, speed 7.4 → 3.5 m/s) and resumes after release at frame 16; non-sprint fire is zero-delay instant: standing / walking / crouched / ADS each fire on the very first step with shotSprintPose = 0', (() => { const r0 = s2f.resume, a0 = s2f.ads, ar0 = s2f.adsResume, z0 = s2f.zero; return r0.resumedAt >= 15 && r0.resumedAt <= 17 && r0.holdEarly.sprint === false && r0.holdEarly.hold > 0.03 && r0.holdAt13.sprint === false && r0.sprint === true && r0.pose > 0.8 && r0.spd > 6.8 && a0.preAds.sprint === true && a0.preAds.pose > 0.95 && a0.adsF1.sprint === false && a0.adsF1.pose < 0.95 && Math.abs(a0.adsF1.hold - 0.25) < 1e-6 && a0.sprint === false && a0.pose < 0.05 && a0.ads > 0.9 && a0.spd < 5.4 && ar0.at >= 15 && ar0.at <= 17 && ar0.sprint === true && ar0.pose > 0.55 && z0.stand === 1 && z0.walk === 1 && z0.crouch === 1 && z0.ads === 1 && z0.adsK > 0.9 && z0.shotPose === 0 && s2f.errors === 0; })(), JSON.stringify({ resume: s2f.resume, ads: s2f.ads, adsResume: s2f.adsResume, zero: s2f.zero }));
    // ——— H) Phase 11: wasp 3D obstacle avoidance, audio spectral fingerprints, debrief freeze + combat-bus mute ———
    const p11w = await page.evaluate(() => {
      const E = window.__G.modules.enemies;
      const runPassive = (pos, anchor, ticks = 540) => {
        E.reset();
        const e = E.spawn('wasp', { pos: pos.slice(), passive: true, hoverAnchor: anchor.slice() });
        let minZ = 1e9, maxZ = -1e9, minY = 1e9, maxY = -1e9, inBox = 0, inWall = 0;
        for (let i = 0; i < ticks; i++) {
          E.debugTick(1 / 60, 1);
          const x = e.pos[0], y = e.pos[1], z = e.pos[2];
          if (Math.abs(x - anchor[0]) < 3.5) { minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z); }
          if (Math.abs(z - anchor[2]) < 3.5) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
          if (x > 10.16 && x < 37.84 && y > 0 && y < 14.56 && z > -27.84 && z < -4.16) inBox++;
          if (x > 10.0 && x < 16.0 && z > -4.15 && z < -3.85 && y < 11.5) inWall++;
        }
        const d = E.getDebug();
        return { final: e.pos.map((v) => +v.toFixed(2)), state: e.state, minZ: +minZ.toFixed(2), maxZ: +maxZ.toFixed(2), minY: +minY.toFixed(2), maxY: +maxY.toFixed(2), inBox, inWall, blocked: d.counters.waspBlocked, steers: d.counters.waspSteers, obstacles: d.waspObstacles, radius: d.waspRadius, avoidR: d.waspAvoidRadius };
      };
      const out = {};
      out.wall = runPassive([13.0, 3.2, 1.6], [13.0, 3.2, -9.0], 540);
      out.portal = runPassive([20.0, 2.6, -1.2], [20.0, 2.6, -8.0], 420);
      out.roof = runPassive([24.0, 17.2, -10.0], [24.0, 12.0, -16.0], 480);
      out.container = runPassive([17.0, 3.4, 1.0], [17.0, 3.4, 9.0], 480);
      E.reset();
      return out;
    });
    check('[p11][bugfix] wasp never flies through solid shed walls: direct flight at the south wall segment (x 10–16) is pushed out at r=0.65 m (z stays in front of the z=−3.85 face, min z >= −3.2, zero frames inside wall or interiorBoxes[0])', p11w.wall.state === 'active' && p11w.wall.minZ >= -3.21 && p11w.wall.final[2] >= -3.21 && p11w.wall.inWall === 0 && p11w.wall.inBox === 0 && p11w.wall.steers > 20 && p11w.wall.radius === 0.65 && p11w.wall.obstacles > 150, JSON.stringify(p11w.wall));
    check('[p11] wasp avoidance keeps designed openings & other solids opaque: flies through the 8 m portal to its anchor inside the hall, gable-roof dive stays above the roof block (y >= 15.4), container stack face stops it at z <= 2.35', p11w.portal.state === 'active' && p11w.portal.inBox > 50 && Math.hypot(p11w.portal.final[0] - 20, p11w.portal.final[2] + 8) < 1.6 && p11w.roof.state === 'active' && p11w.roof.inBox === 0 && p11w.roof.minY >= 15.39 && p11w.container.state === 'active' && p11w.container.inBox === 0 && p11w.container.maxZ <= 2.35 && p11w.container.inWall === 0, JSON.stringify({ portal: p11w.portal, roof: p11w.roof, container: p11w.container }));
    const p11a = await page.evaluate(() => {
      const A = window.__G.modules.audio; const T = window.__G.tables.AUDIO_TABLE;
      const sp = {}; for (const n of ['impact_water', 'impact_concrete', 'impact_metal', 'impact_wood', 'rifle_shot', 'rifle_tail_out']) sp[n] = A.spectralStats(n, 0);
      return {
        sp,
        table: { rifle: [T.rifle_shot.peak, T.rifle_tail_out.peak, T.rifle_tail_in.peak], metal: [T.impact_metal.peak, T.impact_metal.ref, T.impact_metal.roll], concrete: [T.impact_concrete.peak, T.impact_concrete.ref, T.impact_concrete.roll], wood: [T.impact_wood.peak, T.impact_wood.ref, T.impact_wood.roll], water: [T.impact_water.peak, T.impact_water.ref, T.impact_water.roll] },
        gains: { fire: A.soundsFor('weapon:fire', {}, 0).map((s) => [s.name, s.opts.gain]), metal: A.soundsFor('impact', { surface: 'metal', point: [0, 0, 0] }, 0).map((s) => [s.name, s.opts.gain]), water: A.soundsFor('impact', { surface: 'puddle', point: [0, 0, 0] }, 0).map((s) => [s.name, s.opts.gain]), wood: A.soundsFor('impact', { surface: 'wood', point: [0, 0, 0] }, 0).map((s) => [s.name, s.opts.gain]), concrete: A.soundsFor('impact', { surface: 'concrete', point: [0, 0, 0] }, 0).map((s) => [s.name, s.opts.gain]) },
      };
    });
    check('[p11] audio mix: rifle transient lowered (peak 0.90→0.62, tails 0.32/0.27, fire gains 0.92/0.72), impact bus raised (peaks 0.82–0.90, gain 1.0) and near-mid rolloff compressed (ref 10 m, roll 0.85)', p11a.table.rifle[0] === 0.62 && p11a.table.rifle[1] === 0.32 && p11a.table.rifle[2] === 0.27 && p11a.gains.fire[0][1] === 0.92 && p11a.gains.fire[1][1] === 0.72 && ['metal', 'concrete', 'wood', 'water'].every((k) => p11a.table[k][0] >= 0.82 && p11a.table[k][0] <= 0.90 && p11a.table[k][1] === 10 && p11a.table[k][2] === 0.85) && ['metal', 'water', 'wood', 'concrete'].every((k) => p11a.gains[k][0][1] === 1), JSON.stringify(p11a.table));
    const S = p11a.sp;
    check('[p11b] impact_metal → ultra-short bright high-frequency ricochet "ta/ding" (t90 30–75 ms, ≤ 2% energy after 75 ms, centroid > 4 kHz, > 85% energy above 2 kHz, low body < 2% — blacksmith anvil ring gone)', S.impact_metal.t90 >= 0.030 && S.impact_metal.t90 <= 0.075 && S.impact_metal.tailAfter75 <= 0.02 && S.impact_metal.centroid > 4000 && S.impact_metal.hiRatio > 0.85 && S.impact_metal.loRatio < 0.02 && S.impact_metal.zcr > 2500 && S.impact_metal.envelopePeak === 0.86, JSON.stringify({ m: S.impact_metal }));
    check('[p11b] impact_water/puddle → wideband filtered-noise liquid spray (no tonal bubble bloops): 40–78% energy above 2 kHz, < 8% below 450 Hz, centroid 2.5–6.5 kHz, zcr > 1800, t90 ≤ 120 ms; concrete stays dull & wood hollow; metal vs water high-band gap ≥ 0.15 and water tail ≥ 4× metal tail', S.impact_water.centroid > 2500 && S.impact_water.centroid < 6500 && S.impact_water.hiRatio > 0.4 && S.impact_water.hiRatio < 0.78 && S.impact_water.loRatio < 0.08 && S.impact_water.zcr > 1800 && S.impact_water.t90 <= 0.12 && S.impact_water.envelopePeak === 0.82 && S.impact_concrete.centroid < 900 && S.impact_concrete.hiRatio < 0.05 && S.impact_concrete.loRatio > 0.8 && S.impact_wood.centroid < 450 && S.impact_wood.zcr < 450 && S.impact_metal.hiRatio - S.impact_water.hiRatio >= 0.15 && S.impact_metal.tailAfter75 * 4 < S.impact_water.tailAfter75 && S.impact_water.centroid / S.impact_concrete.centroid >= 4 && S.impact_water.hiRatio / Math.max(1e-4, S.impact_concrete.hiRatio) >= 20, JSON.stringify({ w: S.impact_water, m: S.impact_metal, c: S.impact_concrete, wd: S.impact_wood }));
    const p11d = await page.evaluate(() => {
      const G = window.__G; const E = G.modules.enemies; const A = G.modules.audio; const gm = G.modules.game; const PL = G.modules.player;
      E.reset(); E.armAmbient(false);
      PL.teleport(8, 0, 44, 0, 0); PL.update(0.001);
      const ev = { fire: 0, tb: 0 }; G.events.on('enemy:fire', () => { ev.fire++; }); G.events.on('enemy:telegraph', () => { ev.tb++; });
      const w = E.spawn('wasp', { pos: [8.0, 4.0, 36.0], hoverAnchor: [8.0, 4.0, 36.0] });
      w.alerted = true; w.tg = { active: true, t: 0, dur: 0.05, type: 'burst' }; w.cooldown = 0;
      for (let i = 0; i < 20; i++) E.debugTick(0.02, 1);
      const preFire = ev.fire;
      w.tg = { active: true, t: 0, dur: 0.02, type: 'burst' }; w.burstLeft = 3; w.burstT = 0;
      const h = E.spawn('hound', { pos: [10.0, 0, 40.0], yaw: 0 }); h.alerted = true; h.tg = { active: true, t: 0, dur: 0.02, type: 'lunge' }; h.lunge.active = false;
      A.forceAll();
      gm.finish('extracted');
      const just = { state: gm.state, debrief: A.stats().debrief, buses: A.stats().busTargets, frozen: E.fireFrozen, tg: [w.tg.active, h.tg.active], burst: [w.burstLeft, h.burstLeft], lunge: !!h.lunge.active, bolts: E.getDebug().bolts.active };
      const f0 = ev.fire, tb0 = ev.tb;
      E.debugTick(1 / 60, 12);
      const at02 = { dfire: ev.fire - f0, dtb: ev.tb - tb0, bolts: E.getDebug().bolts.active, frozen: E.fireFrozen };
      E.debugTick(1 / 60, 48);
      const at10 = { dfire: ev.fire - f0, dtb: ev.tb - tb0, bolts: E.getDebug().bolts.active };
      const a1 = A.stats();
      const play = { shot: A.play('rifle_shot'), impact: A.play('impact_metal', { gain: 1 }), enemy: A.play('wasp_shot'), ui: A.play('ui_click'), amb: A.play('thunder_far') };
      const a2 = A.stats();
      return { preFire, just, at02, at10, play, mutedDelta: a2.mutedDebrief - a1.mutedDebrief, keep: { amb: a2.busTargets.amb, music: a2.busTargets.music, ui: a2.busTargets.ui, player: a2.busTargets.player } };
    });
    check('[p11][bugfix] debrief freezes enemy AI instantly: live wasp burst + hound lunge telegraph cancelled by finish() (tg/burst/lunge cleared, bolts hidden), ZERO enemy:fire / enemy:telegraph events in the 0.2 s and 1.0 s windows after entering debrief', p11d.preFire >= 1 && p11d.just.state === 'debrief' && p11d.just.frozen === true && p11d.just.tg.every((v) => v === false) && p11d.just.burst.every((v) => v === 0) && p11d.just.lunge === false && p11d.just.bolts === 0 && p11d.at02.dfire === 0 && p11d.at02.dtb === 0 && p11d.at02.bolts === 0 && p11d.at10.dfire === 0 && p11d.at10.dtb === 0 && p11d.at10.bolts === 0, JSON.stringify(p11d));
    check('[p11][bugfix] debrief audio: enemy + weapon combat buses fade/mute to 0.0001 (amb 0.92 / music 0.74 / ui 0.82 / player 0.88 untouched), new combat one-shots rejected (rifle / impact / enemy) while UI + ambience still play', p11d.just.debrief === true && p11d.just.buses.enemy === 0.0001 && p11d.just.buses.weapon === 0.0001 && p11d.just.buses.amb === 0.92 && p11d.just.buses.music === 0.74 && p11d.just.buses.ui === 0.82 && p11d.just.buses.player === 0.88 && p11d.keep.amb === 0.92 && p11d.keep.music === 0.74 && p11d.play.shot === false && p11d.play.impact === false && p11d.play.enemy === false && p11d.play.ui === true && p11d.play.amb === true && p11d.mutedDelta === 3, JSON.stringify(p11d));
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: path.join(OUT, 'p11-debrief-muted.png'), timeout: 150000 });
    check('[p11] debrief muted-state screenshot saved (debrief UI over quiet rain/sea)', fs.existsSync(path.join(OUT, 'p11-debrief-muted.png')) && fs.statSync(path.join(OUT, 'p11-debrief-muted.png')).size > 20000);
    const p11r = await page.evaluate(() => { const G = window.__G; G.modules.game.restart(); const A = G.modules.audio.stats(); return { state: G.modules.game.state, debrief: A.debrief, bus: A.busTargets, frozen: G.modules.enemies.fireFrozen }; });
    check('[p11] restart restores the combat buses (weapon 1.0 / enemy 0.92), clears the freeze and leaves debrief state', p11r.debrief === false && p11r.frozen === false && p11r.bus.weapon === 1 && p11r.bus.enemy === 0.92 && p11r.state !== 'debrief', JSON.stringify(p11r));
    const fin = await page.evaluate(() => ({ errors: window.__errors.length, fatal: window.__fatal }));
    check('[p9] runtime session: zero console/page errors', fin.errors === 0 && fin.fatal === null && consoleErrors.length === 0, JSON.stringify(fin));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    // ——— Phase 9 screenshot gallery: sentry hit (no decal) + charred wreck, open-sea skiff dock, hound rail guard ———
    const { ctx, page, consoleErrors, net } = await openCase('p9-gallery', '?shot=1&q=high', { viewport: { width: 1120, height: 630 }, timeout: 540000 });
    await page.evaluate(() => { const G = window.__G; G.modules.enemies.armAmbient(false); G.modules.enemies.reset(); window.__ev9 = { explosion: [] }; G.events.on('explosion', (p) => window.__ev9.explosion.push({ source: p && p.source, radius: p && p.radius, large: !!(p && p.large) })); });
    await waitFrames(page, 2);
    await page.evaluate(() => { const G = window.__G; const E = G.modules.enemies; const PL = G.modules.player; G.modules.fx.reset(); E.reset(); E.spawn('sentry', { pos: [33.5, 1.575, 2.0], tag: 'sentry_se1', yaw: 0.4, passive: true }); E.update(0.016); PL.teleport(30.4, 0, 2.0, -Math.PI / 2, 0.20); });
    await waitFrames(page, 2);
    // Phase 11 comparison shot: sentry seated on the runtime-measured mount (close contact view, HUD + weapon hidden)
    await page.evaluate(() => { const G = window.__G; G.flags.noweapon = true; const hud = document.getElementById('hud'); if (hud) hud.style.display = 'none'; window.__setShot({ cam: [31.7, 1.52, 3.75, 33.5, 1.42, 2.0], fov: 40 }); });
    await waitFrames(page, 3);
    await page.screenshot({ path: path.join(OUT, 'p11-sentry-seated.png'), timeout: 180000 });
    await page.evaluate(() => { const G = window.__G; G.flags.noweapon = false; window.__setShot({ cam: null, fov: null }); const hud = document.getElementById('hud'); if (hud) hud.style.display = ''; });
    await waitFrames(page, 2);
    await page.evaluate(() => { const G = window.__G; G.modules.player.update(0.001); G.modules.weapon.shoot(); });
    await waitFrames(page, 1);
    await page.screenshot({ path: path.join(OUT, 'fx-enemy-hit-nodecal.png'), timeout: 180000 });
    const hitState = await page.evaluate(() => { const G = window.__G; const c = G.modules.fx.getDebug().counters; return { last: G.modules.combat.getDebug().last, decals: c.decals, enemyHits: c.enemyHits }; });
    check('[p9][p11] gallery: live shot on the sentry → sparks/smoke with ZERO static decal (enemy hit); fx-enemy-hit-nodecal.png + p11-sentry-seated.png saved', hitState.last && hitState.last.kind === 'enemy' && hitState.decals === 0 && hitState.enemyHits === 1 && ['fx-enemy-hit-nodecal.png', 'p11-sentry-seated.png'].every((f) => fs.existsSync(path.join(OUT, f)) && fs.statSync(path.join(OUT, f)).size > 20000), JSON.stringify(hitState));
    await page.evaluate(() => { const G = window.__G; const E = G.modules.enemies; const s = E.list.find((e) => e.tag === 'sentry_se1'); G.modules.fx.reset(); E.applyHit(s, 'body', 9999, [1, 0, 0], [33, 2.5, 2]); for (let i = 0; i < 3; i++) E.update(0.05); G.modules.fx.simulate(0.08); G.flags.noweapon = true; const hud = document.getElementById('hud'); if (hud) hud.style.display = 'none'; window.__setShot({ cam: [30.2, 2.5, 5.2, 33.5, 2.05, 2.0] }); });
    await waitFrames(page, 1);
    await page.screenshot({ path: path.join(OUT, 'sentry-blast-frame.png'), timeout: 180000 });
    await page.evaluate(() => { const G = window.__G; const E = G.modules.enemies; for (let i = 0; i < 12; i++) E.update(0.05); G.modules.fx.simulate(0.55); });
    await waitFrames(page, 2);
    await page.screenshot({ path: path.join(OUT, 'sentry-wreck.png'), timeout: 180000 });
    await page.evaluate(() => { const G = window.__G; const L = G.modules.level; G.modules.enemies.reset(); G.events.emit('objective:all'); for (let i = 0; i < 130; i++) L.update(0.05); window.__setShot({ cam: [8.0, 1.75, 45.4, 8.0, -0.25, 55.8] }); });
    await waitFrames(page, 3);
    await page.screenshot({ path: path.join(OUT, 'extraction-skiff-docked.png'), timeout: 180000 });
    await page.evaluate(() => { const G = window.__G; const E = G.modules.enemies; E.reset(); E._hooks({ focus: [5.6, 1.0, 51.6] }); E.spawn('hound', { pos: [5.6, 0, 48.0], yaw: Math.PI }); for (let i = 0; i < 40; i++) E.update(0.05); E._hooks({ focus: null }); window.__setShot({ cam: [2.3, 1.9, 44.6, 6.4, 0.8, 49.8] }); });
    await waitFrames(page, 2);
    await page.screenshot({ path: path.join(OUT, 'hound-jetty-guard.png'), timeout: 180000 });
    const gal = await page.evaluate(() => {
      const G = window.__G; const T = G.THREE; const R = G.modules.render;
      const s = R.scene.getObjectByName('Prop_extraction_skiff'); s.updateMatrixWorld(true); const b = new T.Box3().setFromObject(s);
      return { errors: window.__errors.length, fatal: window.__fatal, expl: window.__ev9.explosion.slice(), boat: G.modules.level.getDebug().boat, skmin: b.min.toArray().map((v) => +v.toFixed(2)) };
    });
    check('[p9][p10] gallery: sentry large blast + charred wreck, skiff docked in open sea (Box3 min.z > 51.3, clear of jetty), hound rail guard; all new key shots saved', gal.errors === 0 && gal.fatal === null && gal.expl.some((e) => e.source === 'sentry' && e.large && e.radius === 3.4) && Math.abs(gal.boat.z - 55.6) < 0.05 && gal.skmin[2] > 51.3 && ['sentry-blast-frame.png', 'sentry-wreck.png', 'extraction-skiff-docked.png', 'hound-jetty-guard.png'].every((f) => fs.existsSync(path.join(OUT, f)) && fs.statSync(path.join(OUT, f)).size > 20000), JSON.stringify(gal));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 7f) PHASE 6 — mechanical enemies (rigid-skin rigs / IK / analytic hits / attack-token director)
  //               + Web Audio DSP engine (74 recipes, lazy 6 ms slices, 45-voice pool, dual convolution, selfTest)
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('p6-enemies-show', '?show=enemies&shot=1&q=high', { screenshot: 'show-enemies-high.png', timeout: 240000 });
    const info = await page.evaluate(() => {
      const G = window.__G; const E = G.modules.enemies; const d = E.getDebug(); const s = window.__stats();
      let skinned = 0, instanced = 0;
      G.modules.render.scene.traverse((o) => { if (o.isSkinnedMesh) skinned++; if (o.isInstancedMesh) instanced++; });
      return {
        errors: window.__errors.length, fatal: window.__fatal, mode: s.mode, quality: s.quality, mods: Object.keys(G.modules).sort(), adv: s.advanced, soft: s.softShadows, calls: s.calls, tris: s.tris,
        rdbg: G.modules.render.getDebug(), packs: d.packs, skinned, enemies: d.enemies.map((e) => ({ id: e.id, kind: e.kind, state: e.state, tag: e.tag, feet: e.feet || null, rotors: e.rotorScales || null, weakPos: e.weakPos || null, tilt: e.tilt || null })),
        cams: E.camPresets ? Object.keys(E.camPresets) : [],
      };
    });
    check('[p6] ?show=enemies q=high: ready, no fatal, no errors, enemies+mats+render mounted', info.fatal === null && info.errors === 0 && info.mods.join(',') === 'enemies,mats,render' && info.mode === 'show:enemies', JSON.stringify({ e: info.errors, m: info.mods, mode: info.mode }));
    check('[p6] pipeline advanced + softShadows; all shader buckets 0', info.adv === true && info.soft === true && Object.values(info.rdbg.shaderErrors).reduce((a, b) => a + b, 0) === 0, JSON.stringify(info.rdbg.shaderErrors));
    const pk = info.packs;
    check('[p6] rigid-skin rigs: wasp 11 bones / hound 22 bones (~20) / sentry 7 bones; shared geometry, single-vertex skin weights', pk.wasp && pk.hound && pk.sentry && pk.wasp.bones === 11 && pk.hound.bones === 22 && pk.sentry.bones === 7 && pk.hound.tris > 2000 && pk.wasp.tris > 1500 && pk.sentry.tris > 600, JSON.stringify(pk));
    check('[p6] 3 archetypes rendered as SkinnedMesh instances (multi-material slots share skeleton)', info.skinned >= 9 && info.enemies.length === 3 && ['wasp', 'hound', 'sentry'].every((k) => info.enemies.some((e) => e.kind === k && e.state === 'active')), JSON.stringify({ skinned: info.skinned, kinds: info.enemies.map((e) => e.kind) }));
    const hw = info.enemies.find((e) => e.kind === 'wasp');
    const hh = info.enemies.find((e) => e.kind === 'hound');
    check('[p6] wasp hovering with 4 intact rotors + lens weak point; hound feet planted flat on the pad (|y - ground| <= 0.012)', hw && hw.rotors.join(',') === '1,1,1,1' && hw.weakPos && hw.weakPos.length === 3 && hh && hh.feet && hh.feet.some((f) => f.swing < 0.01 && Math.abs(f.y - f.ground) <= 0.012) && hh.feet.every((f) => f.swing >= 0.01 || Math.abs(f.y - f.ground) <= 0.012), JSON.stringify({ rotors: hw && hw.rotors, feet: hh && hh.feet }));
    // freeze the live enemy sim and advance deterministically so the hound closeup catches it mid-pad on the steel step
    await page.evaluate(() => { const E = window.__G.modules.enemies; window.__emu = E.update; E.update = () => {}; });
    const padShot = await page.evaluate(() => {
      const E = window.__G.modules.enemies; let hit = null;
      for (let i = 0; i < 600; i++) {
        window.__emu(0.02);
        const h = E.getDebug().enemies.find((e) => e.kind === 'hound');
        if (!h || !h.feet || !(h.pos[0] > 1.62 && h.pos[0] < 2.0 && Math.abs(h.pos[2] + 0.55) < 0.25 && h.pos[1] > 0.17)) continue;
        const planted = h.feet.filter((f) => f.swing < 0.01);
        const onPad = planted.filter((f) => f.ground > 0.12 && Math.abs(f.y - f.ground) <= 0.012);
        if (onPad.length >= 2 && planted.every((f) => Math.abs(f.y - f.ground) <= 0.012)) {
          hit = { x: +h.pos[0].toFixed(2), y: +h.pos[1].toFixed(3), z: +h.pos[2].toFixed(2), onPad: onPad.length, planted: planted.length, feet: h.feet.map((f) => ({ k: f.k, x: f.x, y: f.y, z: f.z, g: f.ground, sw: f.swing })), groups: h.feet.map((f) => +(f.sw > 0 ? 1 : 0)).join('') };
          break;
        }
      }
      return hit;
    });
    check('[p6] alternating diagonal gait carries the hound onto the 0.185 m steel pad (>= 2 feet planted at ground height, all planted |y - ground| <= 12 mm)', !!padShot && padShot.onPad >= 2 && padShot.feet.filter((f) => f.sw < 0.01).every((f) => Math.abs(f.y - f.g) <= 0.012), JSON.stringify(padShot));
    for (const [key, file] of [['wasp', 'show-enemies-wasp.png'], ['hound', 'show-enemies-hound.png'], ['sentry', 'show-enemies-sentry.png']]) {
      await page.evaluate((k) => window.__setShot({ cam: window.__G.modules.enemies.camPresets[k] }), key);
      await waitFrames(page, 2);
      await page.screenshot({ path: path.join(OUT, file), timeout: 150000 });
    }
    await page.evaluate(() => { const E = window.__G.modules.enemies; if (window.__emu) { E.update = window.__emu; delete window.__emu; } });
    const sim = await page.evaluate(() => {
      const G = window.__G; const E = G.modules.enemies; const ev = []; const bus = G.events;
      bus.on('explosion', (p) => ev.push('explosion'));
      bus.on('enemy:killed', (p) => ev.push('killed:' + p.type));
      const sc = E.showcase;
      let maxPlantedErr = 0, maxPlantedY = 0, onPlat = 0, maxLift = 0;
      const swung = { fl: 0, fr: 0, rl: 0, rr: 0 };
      for (let i = 0; i < 240; i++) {
        E.update(0.05);
        const d = E.getDebug().enemies.find((e) => e.kind === 'hound');
        if (d && d.feet) for (const f of d.feet) {
          if (f.swing < 0.01) { maxPlantedErr = Math.max(maxPlantedErr, Math.abs(f.y - f.ground)); maxPlantedY = Math.max(maxPlantedY, f.y); if (f.ground > 0.15) onPlat++; }
          else { maxLift = Math.max(maxLift, f.y - f.ground); if (f.swing >= 0.25) swung[f.k] = 1; }
        }
      }
      const pre = E.getDebug().enemies.find((e) => e.kind === 'wasp');
      E.kill(E.list.find((e) => e.id === sc.waspId), 'demo');
      let dying = null, wreck = null;
      for (let i = 0; i < 400; i++) {
        E.update(0.02);
        const w = E.getDebug().enemies.find((e) => e.id === sc.waspId);
        if (w && w.state === 'dying' && !dying) dying = { rotors: w.rotorScales.slice(), pos: w.pos.slice() };
        if (w && w.state === 'wreck' && !wreck) wreck = { rotors: w.rotorScales.slice(), pos: w.pos.slice() };
        if (!w && wreck) break;
      }
      return { maxPlantedErr: +maxPlantedErr.toFixed(4), maxPlantedY: +maxPlantedY.toFixed(3), onPlat, maxLift: +maxLift.toFixed(3), swung: Object.keys(swung).filter((k) => swung[k]).join(','), preRotors: pre ? pre.rotorScales : null, dying, wreck, ev, plat: sc.ground(1.8, -0.5), errs: window.__errors.length };
    });
    check('[p6] hound IK trots over the raised pad: all 4 legs swing (diagonal pairs alternate), plant stays within 12 mm of support height, feet climb onto the 0.185 m steel step', sim.plat === 0.185 && sim.swung === 'fl,fr,rl,rr' && sim.maxPlantedErr <= 0.012 && sim.onPlat > 0 && sim.maxPlantedY >= 0.17 && sim.maxLift > 0.02, JSON.stringify(sim));
    const oneDown = sim.dying && sim.dying.rotors.filter((v) => Math.abs(v - 0.0001) < 1e-4).length === 1 && sim.dying.rotors.filter((v) => v === 1).length === 3;
    check('[p6] wasp kill demo: exactly 1 rotor bone snapped to 0.0001 (geometry untouched), tumbles into ground explosion', sim.preRotors.join(',') === '1,1,1,1' && oneDown && sim.wreck && sim.wreck.pos[1] <= 0.45 && sim.ev.indexOf('explosion') >= 0 && sim.ev.indexOf('killed:wasp') >= 0 && sim.errs === 0, JSON.stringify(sim));
    check('[p6] enemies showcase: zero console/page errors', consoleErrors.length === 0 && info.errors === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p6-combat-audit', '?shot=1&q=low', { viewport: { width: 800, height: 450 }, timeout: 360000 });
    const out = await page.evaluate(() => {
      const G = window.__G; const E = G.modules.enemies; const P = G.modules.physics; const PL = G.modules.player;
      const ev = []; window.__evt = ev;
      const bus = G.events;
      for (const t of ['enemy:telegraph', 'enemy:fire', 'enemy:alert', 'enemy:hit', 'enemy:killed', 'enemy:melee', 'explosion', 'player:hit', 'player:hitEnemy']) bus.on(t, (p) => ev.push({ t, at: +E.getDebug().time.toFixed(2), id: p.enemy, type: p.type || p.kind, dur: p.dur, dmg: p.dmg, part: p.part, crit: p.crit, killed: p.killed, from: p.from }));
      E.reset();
      const res = {};
      // A) occlusion: passive wasp behind container40 (-28.5, 14) — wall blocks the ray
      const w = E.spawn('wasp', { pos: [-32.2, 1.4, 11.0], passive: true }); // Phase 8: clear spot west of the container (old spot is now inside the 3-tier stack)
      E.update(0.016);
      res.occluded = E.raycast([-24, 1.4, 14], [-1, 0, 0], 50);
      res.throughWallWorld = P.raycast([-24, 1.4, 14], [-1, 0, 0], 50) ? P.raycast([-24, 1.4, 14], [-1, 0, 0], 50).surface : null;
      const side = E.raycast([-32.2, 1.4, 9.2], [0, 0, 1], 50);
      res.side = side ? { part: side.part, crit: side.crit, dist: +side.dist.toFixed(2) } : null;
      // B) weak vs body via exposure gate: gimbal aims at player eye → frontal ray through lens crits
      const wd = E.getDebug().enemies.find((e) => e.id === w.id); const wp = wd.weakPos;
      const ldx = PL.eye[0] - wp[0], ldy = PL.eye[1] - wp[1], ldz = PL.eye[2] - wp[2], ll = Math.hypot(ldx, ldy, ldz);
      const ldir = [ldx / ll, ldy / ll, ldz / ll];
      const front = E.raycast([wp[0] + ldir[0] * 2, wp[1] + ldir[1] * 2, wp[2] + ldir[2] * 2], [-ldir[0], -ldir[1], -ldir[2]], 10);
      res.front = front ? { part: front.part, crit: front.crit, dist: +front.dist.toFixed(2) } : null;
      // C) multipliers + kill + crash
      ev.length = 0;
      const hBody = E.applyHit(w, 'body', 24);
      const hWeak = E.applyHit(w, 'weak', 24);
      res.hits = { body: hBody, weak: hWeak, weakMul: E.list.find((e) => e.id === w.id) ? E.list.find((e) => e.id === w.id).def.weakMul : null };
      let dying = null, wreck = null;
      for (let i = 0; i < 400; i++) {
        E.update(0.02);
        const d = E.getDebug().enemies.find((e) => e.id === w.id);
        if (d && d.state === 'dying' && !dying) dying = { rotors: d.rotorScales.slice() };
        if (d && d.state === 'wreck' && !wreck) wreck = { pos: d.pos.slice(), rotors: d.rotorScales.slice() };
        if (!d && wreck) break;
      }
      res.crash = { dying, wreck, expl: ev.filter((x) => x.t === 'explosion').length, killed: ev.filter((x) => x.t === 'enemy:killed').length };
      // D) hound IK grounding
      E.reset();
      E.spawn('hound', { pos: [8, 0, 31], yaw: 0, passive: true, patrol: { pts: [[8, 31], [6.5, 28.5], [9.5, 26.5], [11, 29.5]], speed: 3.4 } });
      let plantedErr = 0, plantedN = 0; const sw = { fl: 0, fr: 0, rl: 0, rr: 0 };
      for (let i = 0; i < 24; i++) {
        E.update(0.05);
        const hd = E.getDebug().enemies.find((e) => e.kind === 'hound');
        for (const f of hd.feet) {
          if (f.swing < 0.01) { plantedN++; plantedErr = Math.max(plantedErr, Math.abs(f.y - f.ground)); }
          else if (f.swing >= 0.25) sw[f.k] = 1;
        }
      }
      res.ik = { plantedErr: +plantedErr.toFixed(4), plantedN, swung: Object.keys(sw).filter((k) => sw[k]).join(','), pos: E.getDebug().enemies.find((e) => e.kind === 'hound').pos };
      // E) attack-token director: 2 wasps + 2 hounds on the jetty around the player
      E.reset(); ev.length = 0; PL.reset({ pos: [8, 0, 44], yaw: 0, pitch: 0 });
      E.spawn('wasp', { pos: [-2, 6, 37] }); E.spawn('wasp', { pos: [18, 6, 39] });
      E.spawn('hound', { pos: [8, 0, 47], yaw: 0.0 }); E.spawn('hound', { pos: [8, 0, 41], yaw: Math.PI });
      for (let i = 0; i < 180; i++) E.update(0.05);
      const D = E.getDebug();
      const fires = ev.filter((e) => e.t === 'enemy:fire');
      const tgs = ev.filter((e) => e.t === 'enemy:telegraph');
      let badFire = 0;
      for (const f of fires) { if (!tgs.some((g) => g.id === f.id && g.at <= f.at + 1e-6 && f.at - g.at <= 2.2)) badFire++; }
      const grants = D.tokens.grants;
      let minGap = 99; for (let i = 1; i < grants.length; i++) minGap = Math.min(minGap, +(grants[i].t - grants[i - 1].t).toFixed(2));
      const melee = ev.filter((e) => e.t === 'enemy:melee');
      const allPush = [...fires, ...tgs].every((e) => e.at === undefined || e.at <= D.time + 0.01);
      res.tokens = { peak: D.tokens.peak, max: D.tokens.max, grants: grants.length, minGap, fires: fires.length, telegraphs: tgs.length, badFire, tgDur: [...new Set(tgs.map((g) => g.dur))].sort(), melee: melee.length, meleeDmg: melee.map((m) => m.dmg), alerts: ev.filter((e) => e.t === 'enemy:alert').length, allPush };
      // F) single-damage guarantee: one debug bolt crossing the player applies its 7 dmg exactly once
      E.reset(); PL.reset({ pos: [8, 0, 44], yaw: 0, pitch: 0 }); ev.length = 0;
      const hp0 = PL.getDebug().hp;
      E.debugBolt([8, 1.1, 40], [0, 0, 1], 38, 7, 'wasp');
      for (let i = 0; i < 70; i++) E.update(0.008);
      res.bolt = { loss: hp0 - PL.getDebug().hp, hits: ev.filter((e) => e.t === 'player:hit').map((e) => e.from + ':' + e.dmg) };
      res.errs = window.__errors.length;
      return res;
    });
    check('[p6][audit] analytic raycast blocked by a container (occluded ray → null) while the clear side ray hits the body sphere', out.occluded === null && out.side && out.side.part === 'body' && out.side.crit === false, JSON.stringify({ o: out.occluded, side: out.side, wall: out.throughWallWorld }));
    check('[p6][audit] weak-zone ray (lens from the front) → part=weak crit=true; armor multipliers wasp body 24 vs weak 60 (×2.5)', out.front && out.front.part === 'weak' && out.front.crit === true && out.hits.body.dmg === 24 && out.hits.body.crit === false && out.hits.weak.dmg === 60 && out.hits.weak.crit === true && out.hits.weakMul === 2.5, JSON.stringify({ front: out.front, body: out.hits.body, weak: out.hits.weak }));
    check('[p6][audit] crit kill → rotor bone snapped to 0.0001, wreck falls to ground, explosion + enemy:killed emitted', out.crash.dying && out.crash.dying.rotors.filter((v) => Math.abs(v - 0.0001) < 1e-4).length === 1 && out.crash.wreck && out.crash.wreck.pos[1] <= 0.45 && out.crash.expl === 1 && out.crash.killed === 1, JSON.stringify(out.crash));
    check('[p6][audit] hound 3-DOF IK: all four legs cycle in alternating diagonal pairs and planted feet stay on supportHeight (y == ground, err <= 5 mm) while patrolling', out.ik.plantedErr <= 0.005 && out.ik.plantedN > 20 && out.ik.swung === 'fl,fr,rl,rr', JSON.stringify(out.ik));
    const tgOk = out.tokens.tgDur.every((d) => (d >= 0.45 - 1e-6 && d <= 0.9 + 1e-6));
    check('[p6][audit] attack-token director: concurrent holders <= maxTokens 2, grant gap >= 1.25 s, every burst preceded by 0.45–0.9 s telegraph, hound lunge bites land (18 dmg)', out.tokens.peak <= 2 && out.tokens.max === 2 && out.tokens.grants >= 4 && out.tokens.minGap >= 1.25 - 1e-6 && out.tokens.badFire === 0 && tgOk && out.tokens.fires >= 4 && out.tokens.telegraphs >= 4 && out.tokens.melee >= 1 && out.tokens.meleeDmg.every((d) => d === 18) && out.tokens.alerts >= 4, JSON.stringify(out.tokens));
    check('[p6][audit] single-hit damage: one enemy bolt crossing the player removes exactly 7 HP and logs exactly one player:hit', out.bolt.loss === 7 && out.bolt.hits.length === 1 && out.bolt.hits[0] === 'bolt_wasp:7' && out.errs === 0, JSON.stringify(out.bolt));
    check('[p6][audit] combat audit: zero console/page errors', consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p6-audio', '?shot=1&q=low', { viewport: { width: 800, height: 450 }, timeout: 360000 });
    const pre = await page.evaluate(() => { const a = window.__G.modules.audio; return { ...a.stats(), isImpl: a.implemented === true && a.stub !== true }; });
    const st = await page.evaluate(() => window.__G.modules.audio.selfTest());
    const post = await page.evaluate(() => {
      const G = window.__G; const a = G.modules.audio;
      a.forceAll();
      for (let i = 0; i < 4; i++) a.update(0.05);
      const s1 = a.stats();
      const plays0 = s1.plays;
      let rifleOk = 0, uiOk = 0;
      for (let i = 0; i < 8; i++) if (a.play('rifle_shot', {})) rifleOk++;
      for (let i = 0; i < 6; i++) if (a.play('ui_click', {})) uiOk++;
      G.events.emit('impact', { surface: 'concrete', point: [1, 0.5, 2] });
      G.events.emit('enemy:telegraph', { type: 'wasp', kind: 'wasp', dur: 0.6 });
      G.events.emit('player:step', { surface: 'ground', puddle: true, speed: 5 });
      const s2 = a.stats();
      a.setInterior(1); for (let i = 0; i < 14; i++) a.update(0.05); const interior = a.stats().interior;
      a.setInterior(0); a.setIntensity(0.9); for (let i = 0; i < 26; i++) a.update(0.05); const inten = a.stats().intensity;
      a.setIntensity(null); a.setInterior(null);
      return { s1, s2, rifleOk, uiOk, plays0, interior, inten, errs: window.__errors.length };
    });
    check('[p6] audio boots implemented with 75 AUDIO_TABLE recipes (incl. impact_wood), 15 boot recipes / 30 boot buffers (tails + first impacts pre-warm sync) + 2 synthetic IRs', pre.isImpl === true && pre.recipes === 75 && pre.bootRecipes === 15 && pre.bootBuffers === 30 && pre.irBuffers === 2 && pre.totalPlanned === 131 && pre.bootMs < 500 && pre.ctxState !== 'none', JSON.stringify({ r: pre.recipes, br: pre.bootRecipes, bb: pre.bootBuffers, ir: pre.irBuffers, tp: pre.totalPlanned, ms: pre.bootMs, ctx: pre.ctxState }));
    check('[p6] lazy synthesis is time-sliced (pending variants queued at boot, 2 ms slice budget → mean slice <= 12 ms even with a GC pause, 45-voice pool preallocated)', pre.pending > 40 && pre.slices >= 1 && pre.sliceMs / pre.slices <= 12 && pre.poolSize === 45, JSON.stringify({ pending: pre.pending, avgSlice: +(pre.sliceMs / pre.slices).toFixed(2), sliceMs: pre.sliceMs, maxSlice: pre.maxSliceMs, slices: pre.slices, pool: pre.poolSize }));
    const active = st.activeBuckets, tot = st.totalBuckets;
    check('[p6] await audio.selfTest() (OfflineAudioContext 10 s scripted firefight): nanCount 0, clipCount 0, peak < 0.99', st.ok === true && st.nanCount === 0 && st.clipCount === 0 && st.peak < 0.99 && st.scheduled >= 20, JSON.stringify({ ok: st.ok, nan: st.nanCount, clip: st.clipCount, peak: st.peak, sched: st.scheduled }));
    check('[p6] selfTest RMS: active half-second buckets within (-35 dBFS, -6 dBFS), all 20/20 buckets live, loop seams < 0.12', active === 20 && tot === 20 && st.minActiveDb > -35 && st.maxActiveDb < -6 && st.loopSeams < 0.12 && st.rmsWindowDb[0] === -35 && st.rmsWindowDb[1] === -6, JSON.stringify({ a: active, tot, min: st.minActiveDb, max: st.maxActiveDb, seam: st.loopSeams }));
    check('[p6] full bank generated: 131/131 buffers, pending 0, 5 phase-locked music stems started, all ambience loops running', post.s1.generated === 131 && post.s1.pending === 0 && post.s1.musicStarted === true && post.s1.stems.slice().sort().join(',') === 'mus_brass,mus_drone,mus_motif,mus_ost,mus_perc' && ['rainOut', 'rainIn', 'wind', 'sea', 'shedHum', 'heart', 'pulse'].every((k) => post.s1.loops.includes(k)), JSON.stringify({ gen: post.s1.generated, pending: post.s1.pending, music: post.s1.musicStarted, stems: post.s1.stems, loops: post.s1.loops }));
    check('[p6] 45-voice pool + per-sound max concurrency + variant/pitch routing: rifle_shot x8 → 4 voices, ui_click x6 → 2 voices; events play through the same bus', post.rifleOk === 4 && post.uiOk === 2 && post.s2.voicesActive <= 45 && post.s2.plays >= post.plays0 + 3 && post.s2.skipped >= 8 && post.s2.voicesPeak <= 45, JSON.stringify({ rifle: post.rifleOk, ui: post.uiOk, active: post.s2.voicesActive, plays: post.s2.plays, skipped: post.s2.skipped, peak: post.s2.voicesPeak }));
    check('[p6] setInterior(1) crossfades toward indoor (> 0.75); setIntensity(0.9) ramps the music stems (> 0.75)', post.interior > 0.75 && post.inten > 0.75, JSON.stringify({ interior: post.interior, intensity: post.inten }));
    check('[p6] audio engine: zero console/page errors', consoleErrors.length === 0 && post.errs === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 7g) PHASE 7 — full campaign FSM (title → intro → S-1 → B-2 → J-3 → extraction → debrief → clean restart),
  //               HUD combat, interior probe/wetness/audio swap, endless mode, pause/quality/resize stability,
  //               30 s TIDEGATE-7 closed-loop #bench & same-camera high-vs-low comparison
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('p7-title-campaign', '?q=high', { viewport: { width: 1280, height: 720 }, timeout: 480000 });
    await waitFrames(page, 3);
    const t0 = await page.evaluate(() => {
      const G = window.__G; const gm = G.modules.game; const ui = G.modules.hud; const L = G.modules.level.getDebug(); const R = G.modules.render.getDebug();
      return { state: gm.state, ui: ui.getDebug(), relays: L.relays, relayColors: L.relayColors, rdbg: R, errors: window.__errors.length, fatal: window.__fatal, viewmodel: G.modules.weapon.rig.visible, quality: G.quality.name, amb: gm.getDebug().ambientArmed };
    });
    check('[p7] title: normal boot lands on the title overlay over the live storm harbor (viewmodel + in-game HUD hidden)', t0.fatal === null && t0.errors === 0 && t0.state === 'title' && t0.ui.titleVisible === true && t0.ui.hudHidden === true && t0.viewmodel === false, JSON.stringify({ s: t0.state, ui: t0.ui, vm: t0.viewmodel }));
    check('[p7] interior probe (128px CubeCamera → PMREM) + await renderer.compileAsync warmup done on level-ready', t0.rdbg.interiorProbeReady === true && t0.rdbg.compileAsyncDone === true && t0.rdbg.interiorBoxes === 1 && t0.rdbg.advanced === true, JSON.stringify(t0.rdbg));
    check('[p7] order-lock relays at boot: S-1 online cyan; B-2 and J-3 protocol-locked red', t0.relays.s === 'online' && t0.relays.b === 'locked' && t0.relays.j === 'locked' && t0.relayColors.s === '#35e0ff' && t0.relayColors.b === '#ff2a1c' && t0.relayColors.j === '#ff2a1c', JSON.stringify({ r: t0.relays, c: t0.relayColors }));
    await page.screenshot({ path: path.join(OUT, 'ui-title.png'), timeout: 150000 });
    await page.click('#btn-connect');
    await waitFrames(page, 2);
    const t1 = await page.evaluate(() => { const G = window.__G; return { state: G.modules.game.state, ui: G.modules.hud.getDebug(), intro: G.modules.game.getDebug().intro, viewmodel: G.modules.weapon.rig.visible }; });
    check('[p7] clicking 接入 starts the 6 s intro flythrough (letterbox + caption, title hidden, viewmodel hidden)', t1.state === 'intro' && t1.ui.titleVisible === false && t1.ui.introHidden === false && t1.ui.hudHidden === false && t1.viewmodel === false && t1.intro.len === 6, JSON.stringify(t1));
    await page.keyboard.press('Space');
    await waitFrames(page, 3);
    const t2 = await page.evaluate(() => { const G = window.__G; const gm = G.modules.game; const pl = G.modules.player.getDebug(); return { state: gm.state, pl, gd: gm.getDebug(), ui: G.modules.hud.getDebug(), vm: G.modules.weapon.rig.visible, errors: window.__errors.length }; });
    check('[p7] intro skip lands in roam at playerStart [8,0,44] with HUD visible, viewmodel shown & ambient patrol armed', t2.state === 'roam' && Math.abs(t2.pl.pos[0] - 8) < 0.05 && Math.abs(t2.pl.pos[2] - 44) < 0.05 && t2.gd.ambientArmed === true && t2.ui.hudHidden === false && t2.vm === true && t2.errors === 0, JSON.stringify({ s: t2.state, p: t2.pl.pos, amb: t2.gd.ambientArmed, ui: t2.ui.hudHidden }));
    await page.evaluate(() => { window.__G.modules.render.applyQuality('low'); });

    // ——— part 1: J-3 lock, S-1 partial/interrupt, then hold in progress for the ui-hud-sever shot ———
    await page.evaluate(() => {
      const G = window.__G; const gm = G.modules.game; const IN = G.modules.input; const E = G.modules.enemies; const PL = G.modules.player;
      window.__p7 = {};
      E.armAmbient(false); E.reset();
      // (A) J-3 protocol-locked: holding E does nothing, prompt shows locked state
      PL.teleport(5.8, 0, 34.6, 0, 0); IN.setVirtual('KeyE', true); gm.debugAdvance(2.5);
      let d = gm.getDebug();
      window.__p7.locked = { holdT: d.hold.t, holdId: d.hold.id, done: d.done.slice(), prompt: gm.hud.prompt.kind, promptText: gm.hud.prompt.text, uLocked: gm.hud.objective.locked, spawned: E.getDebug().counters.spawned };
      IN.setVirtual('KeyE', false); gm.debugAdvance(0.2);
      // (B) S-1 partial hold 2.0 s → release → grace 0.6 s exceeded → interruption decays, never completes
      PL.teleport(-24, 3.2, -18.6, 0, 0); IN.setVirtual('KeyE', true); gm.debugAdvance(2.0);
      d = gm.getDebug();
      window.__p7.partial = { t: d.hold.t, wave: d.wave && d.wave.stage, status: gm.hud.objective.status, spawned: E.getDebug().counters.spawned, tokensMax: d.tokensMax };
      IN.setVirtual('KeyE', false); gm.debugAdvance(0.66);
      d = gm.getDebug();
      window.__p7.broken = { interrupted: d.hold.interrupted, t: d.hold.t, done: d.done.slice() };
      gm.debugAdvance(0.42);
      d = gm.getDebug();
      window.__p7.decayed = { t: d.hold.t, id: d.hold.id, done: d.done.slice() };
      // (C) stand at S-1 facing the relay node, hold E for the severity screenshot (hold in progress + wave alarm live)
      PL.teleport(-24, 3.2, -19.7, Math.PI, 0.06);
      IN.setVirtual('KeyE', true); gm.debugAdvance(3.2);
      d = gm.getDebug();
      window.__p7.holdNow = { t: d.hold.t, wave: d.wave && d.wave.stage, spawned: E.getDebug().counters.spawned, tokensMax: d.tokensMax };
    });
    await waitFrames(page, 2);
    await page.screenshot({ path: path.join(OUT, 'ui-hud-sever.png'), timeout: 150000 });
    const c1 = await page.evaluate(() => {
      const G = window.__G; const gm = G.modules.game; const IN = G.modules.input; const E = G.modules.enemies; const PL = G.modules.player; const L = G.modules.level; const W = G.modules.weapon; const FX = G.modules.fx;
      const P = window.__p7; const out = { locked: P.locked, partial: P.partial, broken: P.broken, decayed: P.decayed, holdNow: P.holdNow };
      // finish the S-1 hold → severed (7.0 s total)
      gm.debugAdvance(3.9); IN.setVirtual('KeyE', false);
      let d = gm.getDebug();
      out.sDone = { done: d.done.slice(), holdT: d.hold.t, waveEntries: d.wave ? d.wave.entries.map((e) => e.type + 'x' + e.emitted) : null, spawned: E.getDebug().counters.spawned, tokensMax: d.tokensMax, radio: d.lastRadio && d.lastRadio.id };
      // relay visual: cyan → ember #ff7a2e within 0.8 s → fades to off (energy 0)
      const seq = [];
      for (let i = 0; i < 4; i++) L.update(0.05);
      seq.push(L.getDebug().relayColors.s + '|' + L.getDebug().relayEnergy.s);
      for (let i = 0; i < 12; i++) L.update(0.05);
      seq.push(L.getDebug().relayColors.s + '|' + L.getDebug().relayEnergy.s);
      for (let i = 0; i < 44; i++) L.update(0.05);
      seq.push(L.getDebug().relayColors.s + '|' + L.getDebug().relayEnergy.s);
      out.relaySeq = seq;
      // (D) completed node is permanently locked: holding E again never re-triggers a wave / counter
      const sp0 = E.getDebug().counters.spawned; const dn0 = d.done.length;
      IN.setVirtual('KeyE', true); gm.debugAdvance(2.2); IN.setVirtual('KeyE', false);
      d = gm.getDebug();
      out.repeat = { doneLen: d.done.length, deltaDone: d.done.length - dn0, spawnedDelta: E.getDebug().counters.spawned - sp0, started: d.startedWaves.slice(), holdT: d.hold.t };
      // (E) B-2 full hold 7.5 s → severed; C-3 sentry activated in the wave tail; J-3 unlocks
      E.reset();
      PL.teleport(24, 0.025, -21.3, 0, 0); IN.setVirtual('KeyE', true); gm.debugAdvance(7.6); IN.setVirtual('KeyE', false);
      d = gm.getDebug();
      out.bDone = { done: d.done.slice(), sentry: E.getDebug().enemies.filter((e) => e.kind === 'sentry').map((e) => e.tag), wave: d.wave && d.wave.stage };
      for (let i = 0; i < 4; i++) L.update(0.05);
      out.jUnlocked = { state: L.getDebug().relays.j, color: L.getDebug().relayColors.j };
      // (F) J-3 full hold 8.0 s → all severed → extraction; boat docks in 6 s → extraction:reached
      E.reset();
      PL.teleport(5.8, 0, 34.3, 0, 0); IN.setVirtual('KeyE', true); gm.debugAdvance(8.05); IN.setVirtual('KeyE', false);
      d = gm.getDebug();
      out.jDone = { done: d.done.slice(), state: d.state, wave: d.wave && d.wave.stage, extraction: { active: d.extraction.active, arrived: d.extraction.arrived } };
      for (let i = 0; i < 122; i++) L.update(0.05); // 6.1 s skiff docking tween
      const bd = L.getDebug().boat;
      out.boat = { z: bd.z, baseY: bd.baseY, arrived: bd.arrived };
      gm.debugAdvance(6.05); d = gm.getDebug();
      out.arrived = { arrived: d.extraction.arrived, radio: d.lastRadio && d.lastRadio.id };
      // leave a decal on the jetty deck before boarding (restart must clear VFX pools)
      E.reset();
      PL.teleport(8, 0, 47.6, 0.0, -0.9); PL.update(0.001);
      W.shoot(); W.shoot();
      out.decalsBefore = FX.getDebug().active.decals;
      // (G) board: hold E 1.5 s at the docked skiff boarding gap → W-X tail wave starts → debrief
      const spWx = E.getDebug().counters.spawned;
      PL.teleport(8, 0, 48.9, 0, 0); IN.setVirtual('KeyE', true); gm.debugAdvance(0.7);
      out.wx = { wave: gm.getDebug().wave && gm.getDebug().wave.stage, spawned: E.getDebug().counters.spawned - spWx };
      gm.debugAdvance(0.9); IN.setVirtual('KeyE', false);
      d = gm.getDebug();
      out.debrief = { state: d.state, result: d.result, wave: d.wave && d.wave.stage };
      out.errors = window.__errors.length;
      return out;
    });
    check('[p7] campaign: J-3 protocol-locked before S-1/B-2 — holding E 2.5 s advances nothing (prompt locked, 0 spawns)', c1.locked.holdT === 0 && c1.locked.holdId === null && c1.locked.done.length === 0 && c1.locked.prompt === 'locked' && c1.locked.uLocked === true && c1.locked.spawned === 0, JSON.stringify(c1.locked));
    check('[p7] S-1 hold: partial 2.0 s starts W-A defense wave (tokens capped at 2); releasing E beyond 0.6 s grace interrupts & decays to 0 without completing', Math.abs(c1.partial.t - 2.0) < 0.01 && c1.partial.wave === 'relay_s' && c1.partial.status === 'holding' && c1.partial.tokensMax === 2 && c1.broken.interrupted === true && c1.broken.done.length === 0 && c1.decayed.t === 0 && c1.decayed.id === null && c1.decayed.done.length === 0, JSON.stringify({ partial: c1.partial, broken: c1.broken, decayed: c1.decayed }));
    check('[p7] S-1 full 7.0 s hold severs W-A node: objective done, W-A script emitted (wasps/hounds), token cap 2 during the wave, radio line', c1.holdNow.wave === 'relay_s' && c1.holdNow.spawned >= 3 && c1.sDone.done.join(',') === 'relay_s' && c1.sDone.waveEntries.join(',') === 'waspx2,houndx1,waspx2,houndx1' && c1.sDone.spawned >= 6 && c1.sDone.radio === 'relay_s_done', JSON.stringify({ h: c1.holdNow, s: c1.sDone }));
    check('[p7] severed relay: pulses turn ember #ff7a2e within 0.8 s, then fade to off (energy 0)', /^#ff7a2e\|/.test(c1.relaySeq[1]) && /^#ff7a2e\|0$/.test(c1.relaySeq[2]) && !/^#35e0ff/.test(c1.relaySeq[1]), JSON.stringify(c1.relaySeq));
    check('[p7] completed node stays permanently locked: holding E again spawns nothing and never re-counts', c1.repeat.deltaDone === 0 && c1.repeat.doneLen === 1 && c1.repeat.spawnedDelta === 0 && c1.repeat.started.join(',') === 'relay_s', JSON.stringify(c1.repeat));
    check('[p7] B-2 7.5 s hold severs node & activates pre-placed sentry C-3; J-3 unlocks back to cyan online', c1.bDone.done.join(',') === 'relay_s,relay_b' && c1.bDone.sentry.join(',') === 'sentry_c3' && c1.jUnlocked.state === 'online' && c1.jUnlocked.color === '#35e0ff', JSON.stringify({ b: c1.bDone, j: c1.jUnlocked }));
    check('[p7][p9] J-3 8.0 s hold completes all nodes → extraction; skiff docks from berth [8,-1.35,58] to open-sea dock [8, 55.6] (z>50, outside the jetty) in 6 s → extraction:reached horn + radio', c1.jDone.done.join(',') === 'relay_s,relay_b,relay_j' && c1.jDone.state === 'extraction' && Math.abs(c1.boat.z - 55.6) < 0.05 && c1.boat.arrived === true && c1.arrived.arrived === true && c1.arrived.radio === 'extraction_arrived', JSON.stringify({ j: c1.jDone, boat: c1.boat, arr: c1.arrived }));
    check('[p7] boarding: hold E 1.5 s at the dock fires W-X tail wave then enters debrief with stats (time / accuracy / kills / grade)', c1.wx.wave === 'extraction' && c1.wx.spawned >= 3 && c1.debrief.state === 'debrief' && c1.debrief.result && c1.debrief.result.mode === 'campaign' && c1.debrief.result.time > 0 && !!c1.debrief.result.grade && c1.errors === 0, JSON.stringify({ wx: c1.wx, db: c1.debrief }));
    await waitFrames(page, 3);
    const db = await page.evaluate(() => ({ ui: window.__G.modules.hud.getDebug(), title: document.getElementById('db-title').textContent, grade: document.getElementById('db-grade').textContent, stats: document.getElementById('db-stats').textContent }));
    check('[p7] debrief panel rendered: title, grade badge & 6 stat tiles', db.ui.debriefVisible === true && db.grade.length === 1 && /用时/.test(db.stats) && /命中率/.test(db.stats) && /击杀/.test(db.stats), JSON.stringify({ g: db.grade, t: db.title }));
    await page.screenshot({ path: path.join(OUT, 'ui-debrief.png'), timeout: 150000 });
    await page.click('#btn-restart');
    await waitFrames(page, 3);
    const rs = await page.evaluate(() => {
      const G = window.__G; const gm = G.modules.game; const L = G.modules.level.getDebug(); const E = G.modules.enemies; const W = G.modules.weapon; const PL = G.modules.player.getDebug(); const FX = G.modules.fx.getDebug(); const ui = G.modules.hud.getDebug();
      return { state: gm.state, gd: gm.getDebug(), enemies: E.list.filter((e) => e.alive).length, ammo: [W.ammo, W.reserve], wstate: W.state, hp: PL.hp, pos: PL.pos, relays: L.relays, boat: L.boat, fxActive: FX.active, decals: FX.counters.decals, ui, errors: window.__errors.length };
    });
    check('[p7] 重新接入 → 100% clean reset: intro state, objectives/waves/result cleared, 0 enemies, ammo 30/150, HP 100 at playerStart, relays & skiff reset', rs.state === 'intro' && rs.gd.done.length === 0 && rs.gd.wave === null && rs.gd.result === null && rs.gd.startedWaves.length === 0 && rs.enemies === 0 && rs.ammo[0] === 30 && rs.ammo[1] === 150 && rs.wstate === 'idle' && rs.hp === 100 && Math.abs(rs.pos[0] - 8) < 0.05 && Math.abs(rs.pos[2] - 44) < 0.05 && rs.relays.s === 'online' && rs.relays.b === 'locked' && rs.relays.j === 'locked' && Math.abs(rs.boat.z - 58) < 0.05 && rs.errors === 0, JSON.stringify(rs));
    check('[p7] restart wiped VFX pools (decals/particles/tracers) created during the run', c1.decalsBefore > 0 && rs.fxActive.decals === 0 && rs.fxActive.debris === 0 && rs.fxActive.smoke === 0 && rs.fxActive.additive === 0 && rs.fxActive.tracers === 0 && rs.decals === 0, JSON.stringify({ before: c1.decalsBefore, after: rs.fxActive }));
    check('[p7] title/campaign showcase: zero console/page errors', consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p7-hud-combat', '?shot=1&q=high', { viewport: { width: 1280, height: 720 }, timeout: 420000 });
    const pre = await page.evaluate(() => {
      const G = window.__G; G.flags.dt = 0.016; // fixed 16 ms sim steps for deterministic capture on software GL
      const gm = G.modules.game; const PL = G.modules.player; const E = G.modules.enemies; const W = G.modules.weapon;
      E.armAmbient(false); E.reset();
      PL.teleport(8, 0, 41, 0, 0);
      const h = E.spawn('hound', { pos: [7.2, 0, 33.5], yaw: 0 });
      const w1 = E.spawn('wasp', { pos: [5.0, 3.4, 31.5], hoverAnchor: [5.0, 3.4, 31.5] });
      const w2 = E.spawn('wasp', { pos: [11.4, 3.0, 30.5], hoverAnchor: [11.4, 3.0, 30.5] });
      // miss test: aim at open sky & fire → no impact, no hitmarker
      PL.setLook(0, 0.9); PL.update(0.001); W.shoot();
      return { state: gm.state, houndId: h.id, waspIds: [w1.id, w2.id] };
    });
    await waitFrames(page, 2);
    const miss = await page.evaluate(() => ({ hitOpacity: window.__G.modules.hud.getDebug().hitOpacity, shots: window.__G.modules.combat.getDebug().shots, hits: window.__G.modules.combat.getDebug().hits }));
    check('[p7] open-air shot ≠ hit: no impact, no hitmarker flash (hitmarker only from real enemy hits)', pre.state === 'roam' && miss.hitOpacity === 0 && miss.shots === 1 && miss.hits === 0, JSON.stringify(miss));
    const fired = await page.evaluate(() => {
      const G = window.__G; const PL = G.modules.player; const W = G.modules.weapon;
      PL.teleport(8, 0, 41, 0.1063, -0.1318); // aim at the hound body
      PL.update(0.001); // refresh eye pose & camera for the camera-centre ray
      W.shoot();
      return { ammo: W.ammo, shots: G.modules.combat.getDebug().shots, hits: G.modules.combat.getDebug().hits, last: G.modules.combat.getDebug().last };
    });
    await waitFrames(page, 1);
    const hud = await page.evaluate(() => { const G = window.__G; const ui = G.modules.hud.getDebug(); return { ui, fx: G.modules.fx.getDebug(), w: G.modules.weapon.getDebug(), hp: G.modules.player.getDebug().hp }; });
    check('[p7] live shot hits the hound: combat ray → enemy hit volume (armor) + hitmarker flash + impact VFX + ammo 28', fired.shots === 2 && fired.hits === 1 && fired.last && fired.last.kind === 'enemy' && fired.last.surface === 'armor' && fired.ammo === 28 && hud.ui.hitOpacity > 0.3 && hud.fx.active.additive > 0, JSON.stringify({ fired, hit: hud.ui.hitOpacity, fx: hud.fx.counters, active: hud.fx.active }));
    check('[p7] HUD values live: HP 100, ammo 28/150, objective text S-1, dynamic crosshair present', hud.ui.hpText === '100' && hud.ui.ammoText === '28' && /S-1/.test(hud.ui.objText), JSON.stringify({ hp: hud.ui.hpText, am: hud.ui.ammoText, obj: hud.ui.objText }));
    await page.screenshot({ path: path.join(OUT, 'ui-hud-combat.png'), timeout: 150000 });
    check('[p7] HUD combat shot saved; zero console/page errors', consoleErrors.length === 0 && hud.hp === 100, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p7-shed-interior', '?shot=1&q=high', { viewport: { width: 1280, height: 720 }, timeout: 420000 });
    const before = await page.evaluate(() => { const G = window.__G; return { swaps: G.modules.render.getDebug().interiorSwaps, probe: G.modules.render.getDebug().interiorProbeReady }; });
    await page.evaluate(() => { window.__G.modules.player.teleport(21, 0.025, -17, -0.6435, -0.02); });
    await waitFrames(page, 10);
    const inside = await page.evaluate(() => { const G = window.__G; const R = G.modules.render; const w = R.worldCamera.position; const wd = G.modules.weapon.getDebug(); return { inside: R.isInsideInterior(w), pos: [w.x, w.y, w.z], swaps: R.getDebug().interiorSwaps, wet: wd.wet, wetU: wd.wetUniform, interior: G.modules.audio.stats().interior, errors: window.__errors.length }; });
    check('[p7] entering the shed interiorBox: camera inside, interior CubeCamera probe swaps in, weapon wetness → 0.3, audio interior → 1', before.probe === true && inside.inside === true && inside.swaps > before.swaps && inside.wet < 0.45 && Math.abs(inside.wetU - inside.wet) < 0.02 && inside.interior > 0.7 && inside.errors === 0, JSON.stringify({ before, inside }));
    await page.screenshot({ path: path.join(OUT, 'ui-shed-interior.png'), timeout: 150000 });
    await page.evaluate(() => { window.__G.modules.player.teleport(8, 0, 44, 0, 0); });
    await waitFrames(page, 10);
    const out2 = await page.evaluate(() => { const G = window.__G; const wd = G.modules.weapon.getDebug(); return { wet: wd.wet, interior: G.modules.audio.stats().interior, inside: G.modules.render.isInsideInterior(G.modules.render.worldCamera.position) }; });
    check('[p7] back outside: weapon wetness recovers to rain (≈1.0) and audio interior crossfades back outdoors', out2.inside === false && out2.wet > 0.8 && out2.interior < 0.3, JSON.stringify(out2));
    check('[p7] shed interior shot saved; zero console/page errors', consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p7-endless', '?mode=endless&shot=1&q=low', { viewport: { width: 960, height: 540 }, timeout: 360000 });
    const e = await page.evaluate(() => {
      const G = window.__G; const gm = G.modules.game; const E = G.modules.enemies; const PL = G.modules.player; const out = {};
      out.boot = { state: gm.state, mode: gm.mode, pos: PL.getDebug().pos, ui: G.modules.hud.getDebug().state, envCount: E.list.filter((x) => x.alive).length };
      gm.debugAdvance(2.7, 0.05);
      let d = gm.getDebug();
      out.w1 = { wave: d.endless.wave, active: d.endless.waveActive, spawned: E.getDebug().counters.spawned, kinds: E.getDebug().enemies.map((x) => x.kind), tokensMax: d.tokensMax, entries: d.wave ? d.wave.entries.map((x) => x.type + 'x' + x.emitted) : [] };
      const victim = E.list.find((x) => x.alive && x.kind === 'wasp');
      if (victim) E.kill(victim, 'test');
      gm.debugAdvance(0.1);
      out.kill = { kills: gm.getDebug().kills, killsBy: gm.getDebug().killsBy };
      E.reset(); gm.debugAdvance(0.15);
      d = gm.getDebug();
      out.cleared = { waveActive: d.endless.waveActive, inter: d.endless.interT };
      gm.debugAdvance(8.2, 0.05);
      d = gm.getDebug();
      out.w2 = { wave: d.endless.wave, active: d.endless.waveActive, spawned: E.getDebug().counters.spawned, alive: E.countAlive() };
      PL.damage(999, 'test');
      out.dead = gm.state;
      gm.debugAdvance(2.6, 0.05);
      d = gm.getDebug();
      out.debrief = { state: d.state, result: d.result };
      return out;
    });
    await waitFrames(page, 2);
    const ui = await page.evaluate(() => ({ db: window.__G.modules.hud.getDebug(), title: document.getElementById('db-title').textContent, txt: document.getElementById('db-stats').textContent }));
    await page.click('#btn-restart');
    await waitFrames(page, 2);
    const e2 = await page.evaluate(() => { const G = window.__G; const gm = G.modules.game; return { state: gm.state, mode: gm.mode, wave: gm.getDebug().endless.wave, result: gm.getDebug().result, enemies: G.modules.enemies.list.filter((x) => x.alive).length, hp: G.modules.player.getDebug().hp, errors: window.__errors.length }; });
    check('[p7] ?mode=endless boots straight into the endless defense at the yard centre with HUD live', e.boot.state === 'endless' && e.boot.mode === 'endless' && Math.abs(e.boot.pos[0] + 2) < 0.05 && Math.abs(e.boot.pos[2] - 8) < 0.05 && e.boot.envCount === 0 && e.boot.ui === 'endless', JSON.stringify(e.boot));
    check('[p7] endless wave 1 spawns (budget 6 → wasps + hound, token cap 2) and kill counting works', e.w1.wave === 1 && e.w1.active === true && e.w1.spawned >= 3 && e.w1.kinds.includes('wasp') && e.w1.kinds.includes('hound') && e.w1.tokensMax === 2 && e.kill.kills === 1, JSON.stringify({ w1: e.w1, kill: e.kill }));
    check('[p7] clearing the wave opens the intermission, then wave 2 advances with a larger budget', e.cleared.waveActive === false && e.cleared.inter > 6 && e.cleared.inter <= 8.01 && e.w2.wave === 2 && e.w2.active === true && e.w2.spawned > e.w1.spawned && e.w2.alive >= 2, JSON.stringify({ cl: e.cleared, w2: e.w2 }));
    check('[p7] death in endless → debrief panel with endless stats (wave reached, kills, survival time, grade)', e.dead === 'dead' && e.debrief.state === 'debrief' && e.debrief.result && e.debrief.result.mode === 'endless' && e.debrief.result.wave === 2 && e.debrief.result.kills === 1 && e.debrief.result.time > 5 && !!e.debrief.result.grade && ui.db.debriefVisible === true && /防守|无尽/.test(ui.title), JSON.stringify(e.debrief));
    check('[p7] endless 重新接入 restarts the defense cleanly (wave 0, no result, full HP, 0 enemies, 0 errors)', e2.state === 'endless' && e2.mode === 'endless' && e2.wave === 0 && e2.result === null && e2.enemies === 0 && e2.hp === 100 && e2.errors === 0, JSON.stringify(e2));
    check('[p7] endless showcase: zero console/page errors', consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p7-stability', '?shot=1&q=low', { viewport: { width: 960, height: 540 }, timeout: 360000 });
    await waitFrames(page, 2);
    await page.keyboard.press('KeyP');
    await waitFrames(page, 2);
    const p1 = await page.evaluate(() => { const G = window.__G; const gm = G.modules.game; const t0 = gm.getDebug().missionT; gm.debugAdvance(1.0); return { paused: G.modules.input.state.paused, reason: G.modules.input.state.pauseReason, t0, t1: gm.getDebug().missionT, ui: G.modules.hud.getDebug().pauseVisible, wstate: G.modules.weapon.state }; });
    check('[p7] P pauses: pause menu visible, mission timer & weapon frozen while paused', p1.paused === true && p1.reason === 'manual' && p1.ui === true && p1.t0 === p1.t1 && p1.wstate === 'idle', JSON.stringify(p1));
    await page.click('#pause-q .qbtn[data-q="high"]'); await waitFrames(page, 2);
    const qh = await page.evaluate(() => ({ q: window.__G.quality.name, res: window.__stats().res, adv: window.__stats().advanced, soft: window.__stats().softShadows, shader: window.__G.modules.render.getDebug().shaderErrors, errors: window.__errors.length }));
    await page.screenshot({ path: path.join(OUT, 'ui-pause.png'), timeout: 120000 });
    await page.click('#pause-q .qbtn[data-q="low"]'); await waitFrames(page, 2);
    const ql = await page.evaluate(() => ({ q: window.__G.quality.name, res: window.__stats().res, adv: window.__stats().advanced, errors: window.__errors.length }));
    await page.evaluate(() => { const s = document.getElementById('pause-sens'); s.value = '150'; s.dispatchEvent(new Event('input', { bubbles: true })); });
    const sens = await page.evaluate(() => ({ s: window.__G.modules.input.getSensitivity(), lab: document.getElementById('pause-sens-val').textContent }));
    check('[p7] pause menu quality switch high ↔ low at runtime (buffers, pipeline, 0 shader errors) + sensitivity slider 150%', qh.q === 'high' && qh.adv === true && qh.soft === true && Object.values(qh.shader).reduce((a, b) => a + b, 0) === 0 && qh.errors === 0 && ql.q === 'low' && ql.adv === true && ql.errors === 0 && sens.s === 1.5 && sens.lab === '150%', JSON.stringify({ qh, ql, sens }));
    await page.click('#btn-resume'); await waitFrames(page, 2);
    const r2 = await page.evaluate(() => ({ paused: window.__G.modules.input.state.paused, ui: window.__G.modules.hud.getDebug().pauseVisible }));
    check('[p7] resume button closes pause menu & unpauses', r2.paused === false && r2.ui === false, JSON.stringify(r2));
    await page.setViewportSize({ width: 760, height: 520 }); await waitFrames(page, 3);
    const rs1 = await page.evaluate(() => ({ res: window.__stats().res, scale: window.__stats().scale, calls: window.__stats().calls, tris: window.__stats().tris, adv: window.__stats().advanced, errs: window.__errors.length }));
    await page.setViewportSize({ width: 960, height: 540 }); await waitFrames(page, 3);
    const rs2 = await page.evaluate(() => ({ res: window.__stats().res, scale: window.__stats().scale, calls: window.__stats().calls, tris: window.__stats().tris, adv: window.__stats().advanced, errs: window.__errors.length }));
    check('[p7] live window resize: render buffers follow 760×520 ↔ 960×540 (× preset scale) with pipeline intact and no errors', Math.abs(rs1.res[0] - Math.round(760 * rs1.scale)) <= 1 && Math.abs(rs1.res[1] - Math.round(520 * rs1.scale)) <= 1 && Math.abs(rs2.res[0] - Math.round(960 * rs2.scale)) <= 1 && Math.abs(rs2.res[1] - Math.round(540 * rs2.scale)) <= 1 && rs1.res[0] < rs2.res[0] && rs1.adv === true && rs2.adv === true && rs1.calls > 50 && rs2.calls > 50 && rs1.tris > 100000 && rs2.tris > 100000 && rs1.errs === 0 && rs2.errs === 0, JSON.stringify({ rs1, rs2 }));
    await page.evaluate(() => { const c = document.getElementById('gl'); try { const p = c.requestPointerLock && c.requestPointerLock(); if (p && p.catch) p.catch(() => {}); } catch (err) { /* noop */ } });
    await sleep(600);
    const lk = await page.evaluate(() => { const d = window.__G.modules.input.getDebug(); return { locked: d.locked, ever: d.everLocked, fallback: d.fallback, hintHidden: window.__G.modules.hud.getDebug().hintHidden }; });
    if (lk.locked) {
      await page.evaluate(() => { if (document.exitPointerLock) document.exitPointerLock(); });
      await sleep(350); await waitFrames(page, 1);
      const lp = await page.evaluate(() => ({ paused: window.__G.modules.input.state.paused, reason: window.__G.modules.input.state.pauseReason, ui: window.__G.modules.hud.getDebug().pauseVisible }));
      await page.click('#btn-resume'); await waitFrames(page, 1);
      const lr = await page.evaluate(() => ({ paused: window.__G.modules.input.state.paused }));
      check('[p7] Pointer Lock exit (Esc) auto-opens pause menu with reason locklost; resume continues play', lp.paused === true && lp.reason === 'locklost' && lp.ui === true && lr.paused === false, JSON.stringify({ lk, lp, lr }));
    } else {
      await page.evaluate(() => window.__G.modules.input.setPaused(true, 'locklost')); await waitFrames(page, 1);
      const lp = await page.evaluate(() => ({ paused: window.__G.modules.input.state.paused, reason: window.__G.modules.input.state.pauseReason, ui: window.__G.modules.hud.getDebug().pauseVisible }));
      await page.click('#btn-resume'); await waitFrames(page, 1);
      const lr = await page.evaluate(() => ({ paused: window.__G.modules.input.state.paused }));
      check('[p7] pointer lock unavailable in headless: drag-look fallback + on-screen hint kept, lock-loss pause path resumes cleanly', lk.fallback === true && lk.hintHidden === false && lp.paused === true && lp.reason === 'locklost' && lp.ui === true && lr.paused === false, JSON.stringify({ lk, lp, lr }));
    }
    check('[p7] stability case: zero console/page errors', consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('p7-bench30', '?bench=1&q=low', { waitReady: false, viewport: { width: 960, height: 540 }, timeout: 240000 });
    await page.waitForFunction('window.__ready === true', null, { timeout: 240000 });
    let gotShot = false;
    // heavy scene + SwiftShader: wait on the real bench condition instead of a fixed poll budget, then grab mid-flight
    await page.waitForFunction(() => {
      const o = document.getElementById('bench-overlay'); const txt = o ? o.textContent : '';
      const m = /t = ([\d.]+) \/ 30/.exec(txt);
      return (m && Number(m[1]) >= 12) || !!(window.__bench && window.__bench.done);
    }, null, { timeout: 480000 });
    const mid = await page.evaluate(() => ({ done: !!(window.__bench && window.__bench.done), t: (() => { const m = /t = ([\d.]+) \/ 30/.exec((document.getElementById('bench-overlay') || {}).textContent || ''); return m ? Number(m[1]) : -1; })() }));
    if (!mid.done) {
      await page.screenshot({ path: path.join(OUT, 'bench-flythrough.png'), timeout: 240000 });
      gotShot = true;
    }
    await page.waitForFunction('window.__bench && window.__bench.done === true', null, { timeout: 480000 });
    await sleep(200);
    const b = await page.evaluate(() => ({ bench: window.__bench, overlay: (document.getElementById('bench-overlay') || {}).textContent || '', stats: window.__stats(), errors: window.__errors.length, fatal: window.__fatal }));
    console.log(`  info  bench30: samples=${b.bench.samples} avg=${b.bench.avgMs} median=${b.bench.medianMs} p99=${b.bench.p99Ms} fps=${b.bench.fps} calls=${b.bench.calls} tris=${b.bench.tris} res=${(b.bench.res || []).join('x')}`);
    check('[p7] 30 s #bench completes the DESIGN §2.7 12-point TIDEGATE-7 closed-loop flythrough (level path)', b.bench.done === true && b.bench.duration === 30 && b.bench.elapsed >= 29.5 && /BENCH \(30s .*level path/.test(b.overlay) && b.fatal === null && b.errors === 0, JSON.stringify({ d: b.bench.done, dur: b.bench.duration, el: b.bench.elapsed, ov: b.overlay.slice(0, 120) }));
    check('[p7] bench telemetry: frame samples collected, avg/median/p99 ms consistent, fps > 0, draws/tris recorded, GPU string shown', b.bench.samples > 15 && b.bench.avgMs > 0 && b.bench.medianMs > 0 && b.bench.p99Ms >= b.bench.medianMs && b.bench.fps > 0 && b.bench.calls > 0 && b.bench.tris > 200000 && b.stats.mode === 'bench' && /GPU\s*:/.test(b.overlay) && /Draws\s*:/.test(b.overlay), JSON.stringify({ s: b.bench.samples, avg: b.bench.avgMs, med: b.bench.medianMs, p99: b.bench.p99Ms, fps: b.bench.fps, calls: b.bench.calls, tris: b.bench.tris }));
    check('[p7] mid-flight bench screenshot saved; zero console/page errors', gotShot === true && fs.existsSync(path.join(OUT, 'bench-flythrough.png')) && consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  for (const [label, q, file] of [['p7-compare-high', 'high', 'compare-high.png'], ['p7-compare-low', 'low', 'compare-low.png']]) {
    const { ctx, page, consoleErrors, net } = await openCase(label, `?shot=1&q=${q}&cam=8,1.95,43.5,1,3.0,4`, { screenshot: file, timeout: 360000 });
    const c = await page.evaluate(() => { const s = window.__stats(); const G = window.__G; return { q: s.quality, mode: s.mode, calls: s.calls, tris: s.tris, res: s.res, scale: s.scale, adv: s.advanced, soft: s.softShadows, errs: window.__errors.length, fatal: window.__fatal, state: G.modules.game.state }; });
    check(`[p7] same-camera ${q} capture (jetty approach): game mode, pipeline advanced, geometry drawn, 0 errors`, c.fatal === null && c.errs === 0 && c.mode === 'game' && c.q === q && c.adv === true && c.calls > 50 && c.tris > 150000 && c.state === 'roam', JSON.stringify(c));
    check(`[p7] compare-${q}.png screenshot saved; zero console/page errors`, fs.existsSync(path.join(OUT, file)) && consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 300));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 8) ?bench=1 (shortened with benchdur for CI) — flythrough + overlay + __bench
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('bench', '?bench=1&benchdur=4&q=low', { waitReady: false, timeout: 180000 });
    await page.waitForFunction('window.__ready === true', null, { timeout: 180000 });
    await page.waitForFunction('window.__bench && window.__bench.done === true', null, { timeout: 300000 });
    await sleep(100);
    await page.screenshot({ path: path.join(OUT, 'bench-done.png'), timeout: 150000 });
    const r = await page.evaluate(() => ({
      bench: window.__bench, errors: window.__errors,
      overlayHidden: document.getElementById('bench-overlay').hidden,
      overlayText: document.getElementById('bench-overlay').textContent,
      flags: { noaudio: window.__G.flags.noaudio, autostart: window.__G.flags.autostart, bench: window.__G.flags.bench },
      quality: window.__G.quality.name, mode: window.__stats().mode,
    }));
    check('bench completes and sets window.__bench.done', r.bench.done === true);
    check('bench collected frame samples', r.bench.samples > 5 && r.bench.avgMs > 0, JSON.stringify({ samples: r.bench.samples, avg: r.bench.avgMs }));
    check('bench stats sane (p99 >= median >= 0, fps > 0)', r.bench.p99Ms >= r.bench.medianMs && r.bench.medianMs > 0 && r.bench.fps > 0, JSON.stringify(r.bench));
    check('bench recorded draws/tris', r.bench.calls > 0 && r.bench.tris > 0, JSON.stringify({ calls: r.bench.calls, tris: r.bench.tris }));
    check('bench auto-forced noaudio + autostart', r.flags.noaudio && r.flags.autostart && r.flags.bench);
    check('bench overlay visible with GPU + frame lines', r.overlayHidden === false && /GPU/.test(r.overlayText) && /DONE/.test(r.overlayText), r.overlayText.slice(0, 120));
    check('bench run has zero errors', r.errors.length === 0 && r.bench.errors === 0, JSON.stringify(r.errors).slice(0, 300));
    check('bench uses ?q=low', r.quality === 'low' && r.mode === 'bench', `${r.quality}/${r.mode}`);
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 9) #bench hash form is recognized (without waiting for completion)
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('bench-hash', '?benchdur=2#bench', { waitReady: true, timeout: 240000 });
    const r = await page.evaluate(() => ({ bench: window.__G.flags.bench, noaudio: window.__G.flags.noaudio, errors: window.__errors.length }));
    check('#bench hash activates bench mode + noaudio', r.bench === true && r.noaudio === true && r.errors === 0, JSON.stringify(r));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }


  // ——————————————————————————————————————————————————————————————
  // 9b) PHASE 12 — mobile-adaptive touch gameplay (Android UA, 844×390 landscape @2x, real CDP touch events)
  // ——————————————————————————————————————————————————————————————
  const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
  const MOBILE_VP = { width: 844, height: 390 };
  const mobileCtxOpts = { viewport: MOBILE_VP, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: MOBILE_UA };
  const p15Touch = (cdp) => {
    const active = new Map();
    const tp = (arr) => arr.filter(Boolean).map((p) => ({ x: Math.round(p.x), y: Math.round(p.y), id: p.id, radiusX: 6, radiusY: 6, force: 1 }));
    const send = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: tp(pts) });
    const api = {
      start(id, x, y) { active.set(id, { x, y, id }); return send('touchStart', [...active.values()]); },
      move(id, x, y) { active.set(id, { x, y, id }); return send('touchMove', [...active.values()]); },
      end(id) { const p = active.get(id); active.delete(id); return send('touchEnd', [p]); },
      endAll() { const all = [...active.values()]; active.clear(); return send('touchEnd', all); },
      cancel() { active.clear(); return send('touchCancel', []); },
      async tap(x, y, id = 1, hold = 60) { await api.start(id, x, y); await sleep(hold); await api.end(id); },
    };
    return api;
  };
  const p15Rect = (page, sel) => page.evaluate((s) => {
    const e = document.querySelector(s); if (!e) return null;
    const r = e.getBoundingClientRect(); const cs = getComputedStyle(e);
    return { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2, right: r.right, bottom: r.bottom, display: cs.display, vis: !!(e.offsetWidth || e.offsetHeight) };
  }, sel);
  const p15Wf = async (page, fn, arg, timeout = 15000) => { try { await page.waitForFunction(fn, arg, { timeout, polling: 50 }); return true; } catch (e) { return false; } };
  const p15Snap = (page) => page.evaluate(() => {
    const G = window.__G; const I = G.modules.input; const id = I.getDebug(); const P = G.modules.player; const W = G.modules.weapon; const gd = G.modules.game.getDebug();
    return { st: gd.state, paused: I.state.paused, reason: I.state.pauseReason, mv: [+I.state.moveX.toFixed(3), +I.state.moveZ.toFixed(3)], sprint: I.state.sprint, fire: I.state.fire, ads: I.state.ads,
      interact: I.state.interact, crouch: I.state.crouch, touchAds: I.state.touchAds, touchFire: I.state.touchFire, keys: id.virtualKeys, td: id.touch,
      yaw: +P.yaw.toFixed(4), pitch: +P.pitch.toFixed(4), pos: P.pos.map((v) => +v.toFixed(2)), hp: P.hp, psprint: P.getDebug().sprint,
      shots: W.getDebug().shotsFired, wads: +W.ads.toFixed(3), wstate: W.state, ammo: W.ammo, ui: G.modules.hud.getDebug() };
  });

  // 9b-1) mobile title / boot / fullscreen gesture
  {
    const { ctx, page, consoleErrors, net } = await openCase('p15-mobile-title', '?', { screenshot: 'p15-mobile-title.png', timeout: 360000, ...mobileCtxOpts });
    const cdp = await ctx.newCDPSession(page);
    const touch = p15Touch(cdp);
    const t = await page.evaluate(() => {
      const G = window.__G; const q = G.quality; const ui = G.modules.hud.getDebug(); const cv = document.getElementById('gl'); const rm = G.modules.render.getDebug();
      return { ready: window.__ready, fatal: window.__fatal, errors: window.__errors.length, state: G.modules.game.state,
        q: { name: q.name, auto: q.auto, touch: q.touch, dprCap: q.dprCap, pixelCap: q.pixelCap, dynRes: q.dynRes },
        ui: { title: ui.titleVisible, touchUi: ui.touchUi, touch: ui.touch, rotateHidden: ui.rotateHidden, fs: ui.fullscreen },
        inner: [innerWidth, innerHeight], coarse: matchMedia('(pointer: coarse)').matches, cv: [cv.width, cv.height, cv.style.width, cv.style.height],
        rm: { touch: rm.touchLayout, dprCap: rm.dprCap, halfFloatRT: rm.halfFloatRT }, advanced: window.__stats().advanced };
    });
    check('[p15] mobile boot (Android UA, 844×390 @2x, no ?touch): lands on title, touch UI auto-resolved, overlay hidden on title, 0 errors', t.ready === true && t.fatal === null && t.errors === 0 && t.state === 'title' && t.ui.title === true && t.ui.touchUi === true && t.ui.touch === false && t.ui.rotateHidden === true, JSON.stringify({ st: t.state, ui: t.ui, err: t.errors }));
    check('[p15] mobile quality auto-pick: tier low (touch), DPR cap 1.5, low pixel budget ×0.8 = 800k, dynRes on — desktop preset untouched', t.q.name === 'low' && t.q.auto === true && t.q.touch === true && t.q.dprCap === 1.5 && t.q.pixelCap === 800000 && t.q.dynRes === true, JSON.stringify(t.q));
    check('[p15] touch-layout renderer: canvas pinned to visual-viewport px (844×390), backing ≤ 1.5× CSS and ≤ 800k px, half-float RT probed (advanced iff supported)', t.inner[0] === 844 && t.inner[1] === 390 && t.cv[2] === '844px' && t.cv[3] === '390px' && t.cv[0] / 844 <= 1.5 && t.cv[0] * t.cv[1] <= 800000 && t.rm.touch === true && t.rm.dprCap === 1.5 && (t.rm.halfFloatRT === true ? t.advanced === true : t.advanced === false), JSON.stringify({ inner: t.inner, cv: t.cv, rm: t.rm, adv: t.advanced }));
    const btns = {}; for (const sel of ['#btn-connect', '#btn-endless', '#btn-fs-title']) btns[sel] = await p15Rect(page, sel);
    const tk = await p15Rect(page, '#title .touch-keys'); const keys = await p15Rect(page, '#title .keys');
    const bArr = Object.values(btns);
    const inVp = bArr.every((r) => r && r.vis && r.x >= 0 && r.y >= 0 && r.right <= 844 && r.bottom <= 390 && r.h >= 40 && r.w >= 60);
    let overlap = false; for (let i = 0; i < bArr.length; i++) for (let j = i + 1; j < bArr.length; j++) { const a = bArr[i], b = bArr[j]; if (a.x < b.right - 0.5 && b.x < a.right - 0.5 && a.y < b.bottom - 0.5 && b.y < a.bottom - 0.5) overlap = true; }
    check('[p15] title layout: 接入 / 无尽防守 / 全屏 inside 844×390 (≥ 40 px tall, no overlap); touch hint row shown, desktop keys row hidden', inVp && !overlap && tk && tk.vis && tk.display !== 'none' && tk.bottom <= 390 && keys && keys.display === 'none', JSON.stringify({ btns, tk, kd: keys && keys.display }));
    check('[p15] mobile title screenshot saved → verify-out/p15-mobile-title.png', fs.existsSync(path.join(OUT, 'p15-mobile-title.png')));
    assertNet(net, consoleErrors, base);
    // portrait on the title: rotate overlay covers the page, title state is not paused
    await page.setViewportSize({ width: 390, height: 844 });
    const rotP = await p15Wf(page, () => { const u = window.__G.modules.hud.getDebug(); return u.rotateHidden === false && innerWidth === 390 && innerHeight === 844; }, null, 25000);
    const rotT = await page.evaluate(() => ({ paused: window.__G.modules.input.state.paused, hint: !document.getElementById('rotate-hint').hidden, text: document.getElementById('rotate-hint').textContent }));
    check('[p15] portrait on title → rotate-to-landscape overlay (请横屏游玩), title not paused', rotP && rotT.hint === true && rotT.paused === false && rotT.text.includes('请横屏游玩'), JSON.stringify(rotT));
    await page.setViewportSize(MOBILE_VP);
    const rotB = await p15Wf(page, () => { const u = window.__G.modules.hud.getDebug(); return u.rotateHidden === true && innerWidth === 844 && u.titleVisible === true; }, null, 25000);
    check('[p15] back to landscape → rotate overlay hidden, title visible', rotB);
    // tap 接入: campaign intro starts; the touch tap doubles as the fullscreen user gesture
    const rc = await p15Rect(page, '#btn-connect');
    await touch.tap(rc.cx, rc.cy, 1, 80);
    const introOk = await p15Wf(page, () => window.__G.modules.game.state === 'intro', null, 25000);
    const fsr = await p15Wf(page, () => window.__G.modules.hud.getDebug().fullscreen.autoTried === true && window.__G.modules.hud.getDebug().fullscreen.active === true, null, 15000);
    const fsD = await page.evaluate(() => ({ st: window.__G.modules.game.state, fs: window.__G.modules.hud.getDebug().fullscreen, tag: document.fullscreenElement ? document.fullscreenElement.tagName : null }));
    check('[p15] tapping 接入 by touch starts the intro and auto-requests fullscreen inside the user gesture (granted: fullscreenElement=HTML, autoRejected 0)', introOk && fsr && fsD.fs.autoTried === true && fsD.fs.autoRejected === 0 && fsD.fs.active === true && fsD.tag === 'HTML' && fsD.st === 'intro', JSON.stringify(fsD));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // 9b-2) mobile gameplay: every touch control, FIRE hold+drag, ADS tap-toggle, resets, rotate, fullscreen
  {
    const { ctx, page, consoleErrors, net } = await openCase('p15-mobile-play', '?autostart=1&q=low', { timeout: 420000, ...mobileCtxOpts });
    const cdp = await ctx.newCDPSession(page);
    const touch = p15Touch(cdp);
    const ev = (fn, arg) => page.evaluate(fn, arg);
    const ready = await p15Wf(page, () => { const G = window.__G; return G && G.modules.game.state === 'roam' && G.modules.hud.getDebug().touch === true; }, null, 30000);
    // calm the yard (no ambient spawns / sentries / damage) so the touch script is deterministic
    await ev(() => { const G = window.__G; G.modules.enemies.ceaseFire(); G.modules.enemies.armAmbient(false); G.modules.enemies.reset(); window.__healIv = setInterval(() => { try { G.modules.player.heal(100); } catch (e) {} }, 400); });
    check('[p15] mobile gameplay boots straight into roam with the touch overlay visible', ready);
    const evSrc = await ev(() => { const d = window.__G.modules.input.getDebug().touch; return { src: d.src, starts: d.starts, moves: d.moves, ends: d.ends, cancels: d.cancels }; });
    check('[p15] touch input source: Touch Events only (src = touch-events, zero events before the first touch)', evSrc.src === 'touch-events' && evSrc.starts === 0 && evSrc.moves === 0 && evSrc.ends === 0 && evSrc.cancels === 0, JSON.stringify(evSrc));
    // regression (real-device finding): touch-type PointerEvents — e.g. browsers that deliver clientX/clientY = 0 — must be ignored outright
    const zc = await ev(() => {
      const G = window.__G; const I = G.modules.input;
      const mk = (type) => new PointerEvent(type, { pointerType: 'touch', pointerId: 99, clientX: 0, clientY: 0, bubbles: true, cancelable: true });
      window.dispatchEvent(mk('pointerdown')); window.dispatchEvent(mk('pointermove')); window.dispatchEvent(mk('pointerup'));
      const d = I.getDebug().touch;
      return { moveId: d.moveId, lookId: d.lookId, fireId: d.fireId, starts: d.starts, mv: [I.state.moveX, I.state.moveZ] };
    });
    check('[p15] regression: touch-type PointerEvents (zero clientX/clientY) are ignored — they cannot start stick/look/fire; Touch Events are the sole touch source', zc.moveId === -1 && zc.lookId === -1 && zc.fireId === -1 && zc.starts === 0 && zc.mv[0] === 0 && zc.mv[1] === 0, JSON.stringify(zc));
    // layout: all buttons + floating stick + HUD panels inside the viewport, ≥ 40 px targets, pairwise disjoint
    const rects = await ev(() => {
      const sels = ['#t-stick', '.tbtn.fire', '.tbtn.ads', '.tbtn.jump', '.tbtn.reload', '.tbtn.melee', '.tbtn.crouch', '.tbtn.interact', '.tbtn.pause', '#hud-tl', '#hud-obj', '#hud-hp', '#hud-ammo', '#hud-radio'];
      const out = {}; for (const s of sels) { const e = document.querySelector(s); const r = e.getBoundingClientRect(); out[s] = { x: r.left, y: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; }
      out._vp = [innerWidth, innerHeight]; out._hint = document.getElementById('hud-hint').hidden; out._n = document.querySelectorAll('#touch .tbtn').length;
      out._tk = getComputedStyle(document.querySelector('#title .touch-keys')).display; out._keys = getComputedStyle(document.querySelector('#title .keys')).display;
      return out;
    });
    const rNames = Object.keys(rects).filter((k) => !k.startsWith('_'));
    const allIn = rNames.every((k) => { const r = rects[k]; return r.w > 0 && r.h > 0 && r.x >= -0.5 && r.y >= -0.5 && r.r <= rects._vp[0] + 0.5 && r.b <= rects._vp[1] + 0.5; });
    const btnSizes = ['.tbtn.fire', '.tbtn.ads', '.tbtn.jump', '.tbtn.reload', '.tbtn.melee', '.tbtn.crouch', '.tbtn.interact', '.tbtn.pause'].every((k) => Math.min(rects[k].w, rects[k].h) >= 40);
    const pairs = []; for (let i = 0; i < rNames.length; i++) for (let j = i + 1; j < rNames.length; j++) { const a = rects[rNames[i]], b = rects[rNames[j]]; if (a.x < b.r - 0.5 && b.x < a.r - 0.5 && a.y < b.b - 0.5 && b.y < a.b - 0.5) pairs.push(rNames[i] + '×' + rNames[j]); }
    check('[p15] touch HUD layout 844×390: 8 buttons + floating stick + 4 HUD panels + radio subtitle all inside the viewport, pairwise non-overlapping; buttons ≥ 40 px', rects._n === 8 && allIn && btnSizes && pairs.length === 0 && rects._hint === true, JSON.stringify({ n: rects._n, allIn, btnSizes, pairs }));
    await page.screenshot({ path: path.join(OUT, 'p15-mobile-hud.png'), timeout: 150000 });
    check('[p15] mobile HUD screenshot saved → verify-out/p15-mobile-hud.png', fs.existsSync(path.join(OUT, 'p15-mobile-hud.png')));
    // reset the player to the insertion point facing forward for deterministic look/move math
    await ev(() => { window.__G.modules.player.teleport(8, 0, 44, 0, 0); });
    await sleep(200);

    // ——— floating move stick + sprint push ———
    const st0 = { x: 110, y: 300 };
    await touch.start(1, st0.x, st0.y); await touch.move(1, st0.x, st0.y - 50);
    const mvOk = await p15Wf(page, () => window.__G.modules.input.state.moveZ > 0.5, null, 12000);
    const sv = await ev(() => { const st = document.getElementById('t-stick'); const d = window.__G.modules.input.getDebug().touch; const r = st.getBoundingClientRect(); return { live: st.classList.contains('live'), cx: r.left + r.width / 2, cy: r.top + r.height / 2, left: parseFloat(st.style.left), top: parseFloat(st.style.top), w: st.offsetWidth, knob: document.getElementById('t-knob').style.transform, ox: d.ox, oy: d.oy, vx: d.vx, vy: d.vy, radius: d.radius, starts: d.starts, log: d.log.slice(-8) }; });
    let s = await p15Snap(page);
    check('[p15] floating stick: left-zone touch → forward move (moveZ > 0.5); touch origin = real coords (110,300); stick visual localised at the finger (left/top = ox/oy − sb/2, never the (0,0) corner), knob tracks the vector, event log records start (110,300)', mvOk && s.mv[1] > 0.5 && sv.live === true && Math.abs(sv.ox - 110) <= 1 && Math.abs(sv.oy - 300) <= 1 && Math.abs(sv.cx - sv.ox) <= 1.5 && Math.abs(sv.cy - sv.oy) <= 1.5 && sv.left > 20 && Math.abs(sv.left - (sv.ox - sv.w / 2)) <= 1.5 && Math.abs(sv.top - (sv.oy - sv.w / 2)) <= 1.5 && /translate\(/.test(sv.knob) && sv.vy > 0.7 && sv.starts >= 1 && sv.log.some((l) => l.t === 'start' && Math.abs(l.x - 110) <= 1 && Math.abs(l.y - 300) <= 1), JSON.stringify({ mv: s.mv, sv }));
    await touch.move(1, st0.x, st0.y - 70);
    const sprOk = await p15Wf(page, () => { const G = window.__G; const st = G.modules.input.state; return st.sprint === true && G.modules.input.getDebug().touch.sprint === true && G.modules.player.getDebug().sprint === true; }, null, 15000);
    check('[p15] pushing the stick to the top rim triggers sprint (input sprint + player sprint pose)', sprOk);
    await touch.end(1);
    const stopOk = await p15Wf(page, () => { const G = window.__G; const st = G.modules.input.state; return st.moveZ === 0 && st.sprint === false && G.modules.input.getDebug().touch.moveId === -1 && G.modules.hud.getDebug().stickLive === false; }, null, 12000);
    check('[p15] releasing the stick stops movement + sprint and parks the stick visual', stopOk);

    // ——— right-half drag look (sensitivity 0.010 rad/px, drag right = look right, drag down = look down) ———
    s = await p15Snap(page); let yaw0 = s.yaw, pitch0 = s.pitch;
    await touch.start(1, 600, 140); await touch.move(1, 620, 140); await sleep(70); await touch.move(1, 640, 140); await sleep(70); await touch.move(1, 660, 140);
    const lookOk = await p15Wf(page, (y) => Math.abs(window.__G.modules.player.yaw - y + 0.6) < 0.05, yaw0, 15000);
    s = await p15Snap(page);
    check('[p15] right-half drag +60 px → yaw −0.60 rad (0.010 rad/px, drag right = look right)', lookOk && s.yaw < yaw0 - 0.5, JSON.stringify({ yaw0, yaw: s.yaw }));
    const pitch1 = s.pitch;
    await touch.move(1, 660, 160); await sleep(70); await touch.move(1, 660, 180); await sleep(100); await touch.move(1, 660, 180);
    const pitOk = await p15Wf(page, (p) => window.__G.modules.player.pitch < p - 0.35, pitch1, 15000);
    check('[p15] drag down +40 px → pitch decreases (look down)', pitOk, JSON.stringify({ pitch1, p2: (await p15Snap(page)).pitch }));
    await touch.end(1);
    await ev(() => { window.__G.modules.player.teleport(8, 0, 44, 0, 0); });
    await sleep(200);

    // ——— three-finger multi-touch: stick + look + FIRE, partial release ———
    const rf = await p15Rect(page, '.tbtn.fire'); const fx = rf.cx, fy = rf.cy;
    await touch.start(1, st0.x, st0.y); await touch.move(1, st0.x, st0.y - 50);
    await p15Wf(page, () => window.__G.modules.input.state.moveZ > 0.5, null, 12000);
    await touch.start(2, 560, 140); await touch.move(2, 590, 140);
    await touch.start(3, fx, fy);
    const mtOk = await p15Wf(page, () => { const G = window.__G; const d = G.modules.input.getDebug().touch; const st = G.modules.input.state; return st.touchFire === true && d.lookId >= 0 && d.moveId >= 0 && d.fireId >= 0 && new Set([d.moveId, d.lookId, d.fireId]).size === 3; }, null, 15000);
    check('[p15] multi-touch: move stick + look drag + FIRE held at once (3 independent pointers tracked)', mtOk);
    await touch.end(3);
    const relOk = await p15Wf(page, () => { const G = window.__G; const d = G.modules.input.getDebug().touch; const st = G.modules.input.state; return st.touchFire === false && d.fireId === -1 && d.moveId >= 0 && d.lookId >= 0 && st.moveZ > 0.5; }, null, 12000);
    check('[p15] lifting only the FIRE finger stops firing while stick + look fingers stay held', relOk);
    yaw0 = (await p15Snap(page)).yaw;
    await touch.move(2, 620, 140); await sleep(70); await touch.move(2, 650, 140); await sleep(100); await touch.move(2, 650, 140);
    const keepOk = await p15Wf(page, (y) => window.__G.modules.player.yaw < y - 0.5, yaw0, 15000);
    check('[p15] the remaining look finger keeps steering after FIRE is released', keepOk);
    await touch.end(1); await touch.end(2);
    const zeroOk = await p15Wf(page, () => { const G = window.__G; const d = G.modules.input.getDebug(); return G.modules.input.state.moveZ === 0 && G.modules.input.state.touchFire === false && d.touch.moveId === -1 && d.touch.lookId === -1; }, null, 12000);
    check('[p15] all fingers up → movement + look inputs zero', zeroOk);

    // ——— FIRE: quick tap, hold = continuous fire, hold + drag = fire AND steer ———
    await ev(() => { window.__G.modules.player.teleport(8, 0, 44, 0, 0); });
    await sleep(300);
    s = await p15Snap(page); let shots0 = s.shots;
    await touch.tap(fx, fy, 1, 40);
    const tapShot = await p15Wf(page, (n) => window.__G.modules.weapon.getDebug().shotsFired > n, shots0, 15000);
    const tapRel = await p15Wf(page, () => { const st = window.__G.modules.input.state; return st.fire === false && st.touchFire === false; }, null, 12000);
    check('[p15] FIRE quick tap fires ≥ 1 shot (fire latch) and releases cleanly', tapShot && tapRel, JSON.stringify({ tapShot, tapRel, shots0 }));
    await sleep(300);
    s = await p15Snap(page); shots0 = s.shots; yaw0 = s.yaw; const pitch0b = s.pitch;
    await touch.start(1, fx, fy);
    const fireDown = await p15Wf(page, () => { const st = window.__G.modules.input.state; return st.fire === true && st.touchFire === true; }, null, 12000);
    const heldShots = await p15Wf(page, (n) => window.__G.modules.weapon.getDebug().shotsFired >= n + 4, shots0, 25000);
    check('[p15] holding FIRE → continuous automatic fire (≥ 4 shots)', fireDown && heldShots, JSON.stringify({ fireDown, heldShots }));
    const shotsMid = (await p15Snap(page)).shots;
    // drag the captured finger 45 px left (leaves the button bounds — only pointer capture keeps delivering deltas) and 12 px up
    for (let i = 1; i <= 3; i++) { await touch.move(1, fx - 15 * i, fy); await sleep(90); }
    await touch.move(1, fx - 45, fy);
    const dxSeen = await p15Wf(page, () => window.__G.modules.input.getDebug().touch.fireDragX <= -45, null, 15000);
    await touch.move(1, fx - 45, fy - 6); await sleep(90);
    await touch.move(1, fx - 45, fy - 12);
    const dySeen = await p15Wf(page, () => window.__G.modules.input.getDebug().touch.fireDragY <= -12, null, 15000);
    await touch.move(1, fx - 45, fy - 12); await sleep(80);
    const dragFire = await p15Wf(page, (n) => window.__G.modules.weapon.getDebug().shotsFired >= n + 3, shotsMid, 25000);
    s = await p15Snap(page);
    const dyaw = s.yaw - yaw0, dpitch = s.pitch - pitch0b;
    check('[p15] 按住 FIRE 同时拖拽手指：keeps firing (≥ 3 more shots) AND steers the view — yaw +≈0.405 (45 px left × 0.010 × 0.9), pitch up for 12 px', dxSeen && dySeen && dragFire && s.fire === true && Math.abs(dyaw - 0.405) < 0.1 && dpitch > 0.09 && dpitch < 0.55, JSON.stringify({ dxSeen, dySeen, dragFire, fire: s.fire, dyaw, dpitch, drag: [s.td.fireDragX, s.td.fireDragY] }));
    check('[p15] FIRE button highlighted (.on) while held; captured drag deltas recorded by input (fireDragX −45, fireDragY −12 — finger left the button)', s.ui.touchCls.fire === true && Math.abs(s.td.fireDragX + 45) <= 1.5 && Math.abs(s.td.fireDragY + 12) <= 1.5, JSON.stringify(s.td));
    await touch.end(1);
    const stop1 = await p15Wf(page, () => { const G = window.__G; const st = G.modules.input.state; return st.fire === false && st.touchFire === false && G.modules.hud.getDebug().touchCls.fire === false; }, null, 12000);
    const shotsAfter = (await p15Snap(page)).shots;
    await sleep(900);
    const shotsLater = (await p15Snap(page)).shots;
    check('[p15] releasing FIRE stops firing at once (button un-highlights, no shots after release)', stop1 && shotsLater === shotsAfter, JSON.stringify({ stop1, shotsAfter, shotsLater }));

    // ——— ADS: tap to toggle on, fine aim (slow look + FIRE drag), tap again / reload / melee / sprint push exit ———
    await sleep(400);
    const ra = await p15Rect(page, '.tbtn.ads');
    await touch.tap(ra.cx, ra.cy, 1, 50);
    const adsOn = await p15Wf(page, () => window.__G.modules.input.state.touchAds === true, null, 10000);
    const adsPull = await p15Wf(page, () => window.__G.modules.weapon.ads > 0.8 && window.__G.modules.hud.getDebug().touchCls.ads === true && window.__G.modules.input.state.ads === true, null, 25000);
    check('[p15] ADS 点按切换开镜：tap once → ON (touchAds/ads true, button highlighted .on, weapon.ads > 0.8)', adsOn && adsPull, JSON.stringify({ adsOn, adsPull }));
    s = await p15Snap(page); yaw0 = s.yaw;
    await touch.start(1, 580, 180); await touch.move(1, 593, 180); await sleep(70); await touch.move(1, 606, 180); await sleep(70); await touch.move(1, 620, 180); await sleep(100); await touch.move(1, 620, 180);
    const slowOk = await p15Wf(page, (y) => Math.abs(window.__G.modules.player.yaw - y + 0.248) < 0.045, yaw0, 15000);
    await touch.end(1);
    check('[p15] ADS on: right-half drag is fine-aimed with ADS slowdown (40 px → −0.248 rad = 0.62×); still aiming after', slowOk && (await p15Snap(page)).touchAds === true, JSON.stringify({ yaw0, yaw: (await p15Snap(page)).yaw }));
    s = await p15Snap(page); yaw0 = s.yaw; shots0 = s.shots;
    await touch.start(1, fx, fy);
    await p15Wf(page, () => window.__G.modules.input.state.fire === true, null, 10000);
    await touch.move(1, fx - 15, fy); await sleep(90); await touch.move(1, fx - 30, fy);
    const adsDrag = await p15Wf(page, (y) => { const G = window.__G; return Math.abs((G.modules.player.yaw - y) - 0.167) < 0.07 && G.modules.input.state.fire === true && G.modules.input.state.touchAds === true; }, yaw0, 20000);
    const adsFire = await p15Wf(page, (n) => window.__G.modules.weapon.getDebug().shotsFired >= n + 2, shots0, 25000);
    await touch.move(1, fx - 30, fy); await sleep(100);
    s = await p15Snap(page);
    check('[p15] ADS stays on while firing; FIRE drag steers with ADS slowdown (30 px → +0.167 rad) and keeps firing', adsFire && adsDrag && s.touchAds === true && s.fire === true && Math.abs((s.yaw - yaw0) - 0.167) < 0.09, JSON.stringify({ adsFire, adsDrag, ta: s.touchAds, fire: s.fire, dyaw: s.yaw - yaw0 }));
    await touch.end(1);
    await p15Wf(page, () => window.__G.modules.input.state.fire === false, null, 10000);
    await sleep(300);
    await touch.tap(ra.cx, ra.cy, 1, 50);
    const offOk = await p15Wf(page, () => { const G = window.__G; return G.modules.input.state.touchAds === false && G.modules.weapon.ads < 0.15 && G.modules.hud.getDebug().touchCls.ads === false; }, null, 25000);
    check('[p15] ADS 再点退出：tapping the highlighted button again exits aim (touchAds false, button .on removed, weapon.ads → 0)', offOk);
    await sleep(300);
    await touch.tap(ra.cx, ra.cy, 1, 50);
    await p15Wf(page, () => window.__G.modules.input.state.touchAds === true, null, 10000);
    await p15Wf(page, () => window.__G.modules.weapon.ads > 0.8, null, 25000);
    const rr = await p15Rect(page, '.tbtn.reload');
    await touch.tap(rr.cx, rr.cy, 1, 50);
    const rlAds = await p15Wf(page, () => { const G = window.__G; return G.modules.input.state.touchAds === false && G.modules.weapon.state === 'reloading' && G.modules.hud.getDebug().touchCls.reload === true && G.modules.hud.getDebug().touchCls.ads === false; }, null, 15000);
    const rlClose = await p15Wf(page, () => window.__G.modules.weapon.ads < 0.15, null, 25000);
    check('[p15] 换弹 exits ADS: reload tap clears touchAds (ADS un-highlights, weapon.ads closes) and starts reloading (R highlighted)', rlAds && rlClose, JSON.stringify({ rlAds, rlClose }));
    const rlDone = await p15Wf(page, () => { const W = window.__G.modules.weapon; return W.state === 'idle' && W.ammo === 30 && window.__G.modules.hud.getDebug().touchCls.reload === false; }, null, 45000);
    check('[p15] reload completes on touch: ammo 30, weapon idle, R button un-highlights', rlDone, JSON.stringify(await p15Snap(page).then((x) => ({ wstate: x.wstate, ammo: x.ammo }))));
    await sleep(300);
    await touch.tap(ra.cx, ra.cy, 1, 50);
    await p15Wf(page, () => window.__G.modules.input.state.touchAds === true, null, 10000);
    const rm = await p15Rect(page, '.tbtn.melee');
    await touch.tap(rm.cx, rm.cy, 1, 50);
    const mlAds = await p15Wf(page, () => { const G = window.__G; return G.modules.input.state.touchAds === false && G.modules.weapon.state === 'melee'; }, null, 15000);
    const mlIdle = await p15Wf(page, () => window.__G.modules.weapon.state === 'idle', null, 25000);
    check('[p15] 近战 exits ADS: melee tap clears touchAds and starts the butt-strike (melee → idle)', mlAds && mlIdle, JSON.stringify({ mlAds, mlIdle }));
    await sleep(300);
    await touch.tap(ra.cx, ra.cy, 1, 50);
    await p15Wf(page, () => window.__G.modules.input.state.touchAds === true, null, 10000);
    await touch.start(1, st0.x, st0.y); await touch.move(1, st0.x, st0.y - 25); await sleep(70); await touch.move(1, st0.x, st0.y - 70);
    const spAds = await p15Wf(page, () => { const G = window.__G; const st = G.modules.input.state; return st.touchAds === false && st.sprint === true && G.modules.hud.getDebug().touchCls.ads === false; }, null, 15000);
    const spClose = await p15Wf(page, () => window.__G.modules.weapon.ads < 0.15, null, 25000);
    check('[p15] 推满冲刺 exits ADS: pushing the stick full turns ADS off and sprints (weapon.ads closes)', spAds && spClose, JSON.stringify({ spAds, spClose }));
    await touch.end(1);
    await p15Wf(page, () => { const st = window.__G.modules.input.state; return st.sprint === false && st.moveZ === 0; }, null, 12000);

    // ——— JUMP / CROUCH / INTERACT ———
    const rj = await p15Rect(page, '.tbtn.jump');
    await touch.tap(rj.cx, rj.cy, 1, 50);
    const jumpOk = await p15Wf(page, () => window.__G.modules.player.pos[1] > 0.25, null, 15000);
    const landOk = await p15Wf(page, () => { const P = window.__G.modules.player; return P.pos[1] < 0.05 && P.grounded === true; }, null, 25000);
    check('[p15] JUMP tap: one-shot jump (leaves the ground, lands again)', jumpOk && landOk, JSON.stringify({ jumpOk, landOk }));
    const rc2 = await p15Rect(page, '.tbtn.crouch');
    await touch.tap(rc2.cx, rc2.cy, 1, 50);
    const crOn = await p15Wf(page, () => window.__G.modules.input.state.crouch === true && window.__G.modules.hud.getDebug().touchCls.crouch === true, null, 12000);
    await touch.tap(rc2.cx, rc2.cy, 1, 50);
    const crOff = await p15Wf(page, () => window.__G.modules.input.state.crouch === false && window.__G.modules.hud.getDebug().touchCls.crouch === false, null, 12000);
    check('[p15] CROUCH tap toggles: ON (highlighted) → tap again → OFF', crOn && crOff, JSON.stringify({ crOn, crOff }));
    const ri = await p15Rect(page, '.tbtn.interact');
    await touch.start(1, ri.cx, ri.cy);
    const itOn = await p15Wf(page, () => { const G = window.__G; const d = G.modules.input.getDebug(); return G.modules.input.state.interact === true && d.virtualKeys.includes('KeyE') && G.modules.hud.getDebug().touchCls.interact === true; }, null, 12000);
    await touch.end(1);
    const itOff = await p15Wf(page, () => { const G = window.__G; return G.modules.input.state.interact === false && !G.modules.input.getDebug().virtualKeys.includes('KeyE') && G.modules.hud.getDebug().touchCls.interact === false; }, null, 12000);
    check('[p15] E (交互) hold: virtual KeyE held while pressed (highlighted), released on lift', itOn && itOff, JSON.stringify({ itOn, itOff }));

    // ——— pointercancel resets E hold + stick ———
    await touch.start(1, ri.cx, ri.cy);
    await p15Wf(page, () => window.__G.modules.input.state.interact === true, null, 12000);
    await touch.start(2, st0.x, st0.y); await touch.move(2, st0.x, st0.y - 50);
    await p15Wf(page, () => window.__G.modules.input.state.moveZ > 0.5, null, 12000);
    await touch.cancel();
    const pcOk = await p15Wf(page, () => { const G = window.__G; const d = G.modules.input.getDebug(); const st = G.modules.input.state; return st.interact === false && d.virtualKeys.length === 0 && d.touch.moveId === -1 && d.touch.lookId === -1 && st.moveZ === 0; }, null, 12000);
    check('[p15] touchcancel → KeyE hold + stick reset (nothing sticks, cancel counter ≥ 1)', pcOk && (await ev(() => window.__G.modules.input.getDebug().touch.cancels)) >= 1);
    await sleep(200);

    // ——— visibilitychange resets E hold, FIRE latch, ADS toggle ———
    await touch.tap(ra.cx, ra.cy, 1, 50);
    await p15Wf(page, () => window.__G.modules.input.state.touchAds === true, null, 10000);
    await touch.start(1, ri.cx, ri.cy);
    await p15Wf(page, () => window.__G.modules.input.state.interact === true, null, 12000);
    await touch.start(2, fx, fy);
    await p15Wf(page, () => window.__G.modules.input.state.touchFire === true, null, 12000);
    await ev(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
    const visHide = await p15Wf(page, () => { const G = window.__G; const d = G.modules.input.getDebug(); const st = G.modules.input.state; return st.paused === true && st.pauseReason === 'hidden' && st.interact === false && st.touchFire === false && st.fire === false && st.touchAds === false && d.virtualKeys.length === 0 && d.touch.fireId === -1; }, null, 15000);
    check('[p15] visibilitychange(hidden) → paused(hidden); KeyE hold, FIRE latch, stick/look, ADS toggle all reset', visHide);
    await touch.endAll();
    await ev(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
    const visShow = await p15Wf(page, () => window.__G.modules.input.state.paused === false && window.__G.modules.hud.getDebug().touch === true, null, 25000);
    check('[p15] visible again → auto-resumed and the touch overlay returns', visShow);
    await sleep(250);

    // ——— pause button, pause layout, pause resets held E + FIRE ———
    const rp = await p15Rect(page, '.tbtn.pause');
    await touch.tap(rp.cx, rp.cy, 1, 50);
    const pOn = await p15Wf(page, () => { const G = window.__G; const u = G.modules.hud.getDebug(); return G.modules.input.state.paused === true && G.modules.input.state.pauseReason === 'manual' && u.pauseVisible === true && u.touch === false; }, null, 15000);
    check('[p15] Ⅱ pause button → manual pause menu, touch overlay hidden', pOn);
    const pr = await ev(() => { const out = {}; for (const s of ['#pause .box', '#btn-resume', '#btn-pause-restart', '#btn-fs-pause']) { const e = document.querySelector(s); const r = e.getBoundingClientRect(); out[s] = { x: r.left, y: r.top, r: r.right, b: r.bottom, h: r.height, w: r.width }; } out.thint = getComputedStyle(document.querySelector('#pause .touch-hint')).display; out.hint = getComputedStyle(document.querySelector('#pause .hint')).display; return out; });
    check('[p15] pause panel fits 844×390: 继续行动 / 重新接入 / 全屏 ≥ 40 px tall; touch hint shown instead of the desktop hint', pr['#pause .box'].y >= 0 && pr['#pause .box'].b <= 390 && pr['#btn-resume'].h >= 40 && pr['#btn-pause-restart'].h >= 40 && pr['#btn-fs-pause'].h >= 40 && pr.thint !== 'none' && pr.hint === 'none', JSON.stringify(pr));
    const rres = await p15Rect(page, '#btn-resume');
    await touch.tap(rres.cx, rres.cy, 1, 50);
    const rOk = await p15Wf(page, () => { const G = window.__G; const u = G.modules.hud.getDebug(); return G.modules.input.state.paused === false && u.touch === true; }, null, 25000);
    check('[p15] 继续行动 tap resumes; touch overlay back', rOk);
    await sleep(200);
    await touch.start(1, ri.cx, ri.cy);
    await p15Wf(page, () => window.__G.modules.input.state.interact === true, null, 12000);
    await touch.start(2, fx, fy);
    await p15Wf(page, () => window.__G.modules.input.state.touchFire === true, null, 12000);
    await ev(() => window.__G.modules.input.setPaused(true, 'manual'));
    const prst = await p15Wf(page, () => { const G = window.__G; const d = G.modules.input.getDebug(); const st = G.modules.input.state; return st.paused === true && st.interact === false && st.touchFire === false && st.fire === false && d.virtualKeys.length === 0 && d.touch.fireId === -1 && d.touch.moveId === -1; }, null, 15000);
    check('[p15] pausing while holding E + FIRE forcibly resets the KeyE hold and the FIRE latch', prst);
    await touch.endAll();
    await ev(() => window.__G.modules.input.setPaused(false));
    await p15Wf(page, () => window.__G.modules.input.state.paused === false && window.__G.modules.hud.getDebug().touch === true, null, 25000);
    await sleep(250);

    // ——— rotate: orient pause + auto-resume ONLY for reason "orient"; manual pause stays paused ———
    await page.setViewportSize({ width: 390, height: 844 });
    const port = await p15Wf(page, () => { const G = window.__G; const u = G.modules.hud.getDebug(); return innerWidth === 390 && innerHeight === 844 && u.rotateHidden === false && G.modules.input.state.paused === true && G.modules.input.state.pauseReason === 'orient'; }, null, 25000);
    check('[p15] rotate to portrait while playing → rotate-to-landscape overlay + auto-pause with pauseReason "orient"', port);
    await sleep(700);
    await page.screenshot({ path: path.join(OUT, 'p15-mobile-portrait-rotate.png'), timeout: 150000 });
    check('[p15] rotate overlay screenshot saved → verify-out/p15-mobile-portrait-rotate.png', fs.existsSync(path.join(OUT, 'p15-mobile-portrait-rotate.png')));
    await page.setViewportSize(MOBILE_VP);
    const back = await p15Wf(page, () => { const G = window.__G; const u = G.modules.hud.getDebug(); return innerWidth === 844 && u.rotateHidden === true && G.modules.input.state.paused === false && u.touch === true; }, null, 30000);
    check('[p15] rotate back to landscape → overlay hidden and auto-resumed (pauseReason was "orient")', back);
    await sleep(300);
    await touch.tap(rp.cx, rp.cy, 1, 50);
    const mp = await p15Wf(page, () => window.__G.modules.input.state.paused === true && window.__G.modules.input.state.pauseReason === 'manual', null, 15000);
    await page.setViewportSize({ width: 390, height: 844 });
    await p15Wf(page, () => window.__G.modules.hud.getDebug().rotateHidden === false && innerWidth === 390, null, 25000);
    await sleep(600);
    const still1 = await ev(() => ({ paused: window.__G.modules.input.state.paused, reason: window.__G.modules.input.state.pauseReason }));
    await page.setViewportSize(MOBILE_VP);
    await p15Wf(page, () => window.__G.modules.hud.getDebug().rotateHidden === true && innerWidth === 844, null, 25000);
    await sleep(900);
    const still2 = await ev(() => ({ paused: window.__G.modules.input.state.paused, reason: window.__G.modules.input.state.pauseReason, ui: window.__G.modules.hud.getDebug() }));
    check('[p15] manual pause → portrait → back to landscape: stays paused (only "orient" pauses auto-resume); pause menu visible', mp && still1.paused === true && still1.reason === 'manual' && still2.paused === true && still2.reason === 'manual' && still2.ui.pauseVisible === true && still2.ui.rotateHidden === true, JSON.stringify({ mp, still1, still2: { p: still2.paused, r: still2.reason, pv: still2.ui.pauseVisible } }));

    // ——— fullscreen buttons in the pause menu ———
    const rfs = await p15Rect(page, '#btn-fs-pause');
    await touch.tap(rfs.cx, rfs.cy, 1, 50);
    const fsOn = await p15Wf(page, () => window.__G.modules.hud.getDebug().fullscreen.active === true && document.getElementById('btn-fs-pause').textContent === '退出全屏', null, 15000);
    await sleep(250);
    const rfs2 = await p15Rect(page, '#btn-fs-pause');
    await touch.tap(rfs2.cx, rfs2.cy, 1, 50);
    const fsOff = await p15Wf(page, () => window.__G.modules.hud.getDebug().fullscreen.active === false && document.getElementById('btn-fs-pause').textContent === '全屏', null, 15000);
    check('[p15] pause menu 全屏 button: tap enters fullscreen (label → 退出全屏), tap again exits (label → 全屏)', fsOn && fsOff, JSON.stringify({ fsOn, fsOff }));
    const rres2 = await p15Rect(page, '#btn-resume');
    await touch.tap(rres2.cx, rres2.cy, 1, 50);
    await p15Wf(page, () => window.__G.modules.input.state.paused === false && window.__G.modules.hud.getDebug().touch === true, null, 25000);
    await sleep(250);

    // ——— three fingers together: run + look + FIRE ———
    await ev(() => { window.__G.modules.player.teleport(8, 0, 44, 0, 0); });
    await sleep(250);
    s = await p15Snap(page); shots0 = s.shots; yaw0 = s.yaw; const pos0 = s.pos;
    await touch.start(1, st0.x, st0.y); await touch.move(1, st0.x, st0.y - 45);
    await p15Wf(page, () => window.__G.modules.input.state.moveZ > 0.5, null, 12000);
    await touch.start(2, 554, 140);
    for (let i = 1; i <= 3; i++) { await touch.move(2, 554 + 15 * i, 140); await sleep(80); }
    await touch.move(2, 604, 140); await sleep(80);
    await touch.start(3, fx, fy);
    const combo = await p15Wf(page, (n) => window.__G.modules.weapon.getDebug().shotsFired >= n + 4, shots0, 30000);
    s = await p15Snap(page);
    const moved = Math.hypot(s.pos[0] - pos0[0], s.pos[2] - pos0[2]);
    check('[p15] three fingers: running + dragging look + holding FIRE → moves, turns ≈ −0.5 rad and fires continuously', combo && moved > 0.5 && Math.abs(s.yaw - yaw0) > 0.3 && s.fire === true && s.shots - shots0 >= 4, JSON.stringify({ combo, moved, dyaw: s.yaw - yaw0, shots: s.shots - shots0 }));
    await touch.endAll();
    check('[p15] release all fingers → idle (fire off, movement zero)', await p15Wf(page, () => { const st = window.__G.modules.input.state; return st.fire === false && st.moveZ === 0; }, null, 12000));
    await ev(() => { clearInterval(window.__healIv); });
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  // ——————————————————————————————————————————————————————————————
  // 10) DIST SMOKE — explicit acceptance run against the shipped single-file bundle
  // ——————————————————————————————————————————————————————————————
  {
    const { ctx, page, consoleErrors, net } = await openCase('dist-smoke-1 shot', '?shot=1', { screenshot: 'dist-smoke.png', timeout: 240000 });
    const r = await page.evaluate(() => ({
      ready: window.__ready, readyFrame: window.__readyFrame, fatal: window.__fatal, errors: window.__errors,
      stats: window.__stats(),
      pad: !!window.__G.modules.render.scene.getObjectByName('TestPadFloor'),
      colliders: window.__G.modules.level && window.__G.modules.level.colliders ? window.__G.modules.level.colliders.length : 0,
    }));
    const shotPng = path.join(OUT, 'dist-smoke.png');
    check('[dist] ?shot=1: __ready === true (flipped on frame 2)', r.ready === true && r.readyFrame === 2, `ready=${r.ready} frame=${r.readyFrame}`);
    check('[dist] ?shot=1: __fatal === null', r.fatal === null, r.fatal);
    check('[dist] ?shot=1: __errors.length === 0', r.errors.length === 0, JSON.stringify(r.errors).slice(0, 300));
    check('[dist] ?shot=1: bundle rendered the TIDEGATE-7 level (calls>0, tris>50000, colliders>150, no test pad)', r.stats.calls > 0 && r.stats.tris > 50000 && r.colliders > 150 && r.pad === false, JSON.stringify({ calls: r.stats.calls, tris: r.stats.tris, col: r.colliders, pad: r.pad }));
    check('[dist] ?shot=1: screenshot saved → verify-out/dist-smoke.png', fs.existsSync(shotPng) && fs.statSync(shotPng).size > 1000, fs.existsSync(shotPng) ? `${fs.statSync(shotPng).size} bytes` : 'missing');
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('dist-smoke-2 show render high', '?show=render&shot=1&q=high', { screenshot: 'dist-smoke-render.png' });
    const r = await page.evaluate(() => ({
      ready: window.__ready, fatal: window.__fatal, errors: window.__errors,
      quality: window.__G.quality.name, mode: window.__stats().mode,
      badgeHidden: document.getElementById('show-badge').hidden,
      moduleKeys: Object.keys(window.__G.modules).sort(),
      pad: !!window.__G.modules.render.scene.getObjectByName('TestPadFloor'),
      stats: window.__stats(),
    }));
    check('[dist] ?show=render&q=high: __ready === true', r.ready === true, `ready=${r.ready}`);
    check('[dist] ?show=render&q=high: __fatal === null & __errors.length === 0', r.fatal === null && r.errors.length === 0, JSON.stringify(r.errors).slice(0, 300));
    check('[dist] ?show=render&q=high: quality high + mode show:render + only render/mats mounted', r.quality === 'high' && r.mode === 'show:render' && r.moduleKeys.join(',') === 'mats,render', JSON.stringify({ q: r.quality, mode: r.mode, mods: r.moduleKeys }));
    check('[dist] ?show=render&q=high: test pad rendered, badge hidden', r.pad === true && r.badgeHidden === true && r.stats.calls > 0, JSON.stringify({ pad: r.pad, badge: r.badgeHidden, calls: r.stats.calls }));
    check('[dist] ?show=render&q=high: advanced=true, softShadows=true in the single-file bundle', r.stats.advanced === true && r.stats.softShadows === true, JSON.stringify({ a: r.stats.advanced, s: r.stats.softShadows }));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }
  {
    const { ctx, page, consoleErrors, net } = await openCase('dist-smoke-3 bench', '?bench=1&benchdur=3', { waitReady: false, timeout: 180000 });
    await page.waitForFunction('window.__ready === true', null, { timeout: 180000 });
    await page.waitForFunction('window.__bench && window.__bench.done === true', null, { timeout: 300000 });
    await sleep(100);
    await page.screenshot({ path: path.join(OUT, 'dist-smoke-bench.png'), timeout: 150000 });
    const r = await page.evaluate(() => ({
      ready: window.__ready, fatal: window.__fatal, errors: window.__errors,
      bench: window.__bench,
      overlayText: document.getElementById('bench-overlay').textContent,
    }));
    check('[dist] ?bench=1&benchdur=3: __ready === true', r.ready === true, `ready=${r.ready}`);
    check('[dist] ?bench=1&benchdur=3: __bench.done === true', r.bench.done === true, JSON.stringify(r.bench));
    check('[dist] ?bench=1&benchdur=3: __fatal === null & __errors.length === 0', r.fatal === null && r.errors.length === 0, JSON.stringify(r.errors).slice(0, 300));
    check('[dist] ?bench=1&benchdur=3: samples collected + overlay DONE', r.bench.samples > 5 && r.bench.avgMs > 0 && /DONE/.test(r.overlayText), JSON.stringify({ samples: r.bench.samples, avg: r.bench.avgMs }));
    check('[dist] ?bench=1&benchdur=3: draws/tris recorded in result', r.bench.calls > 0 && r.bench.tris > 0, JSON.stringify({ calls: r.bench.calls, tris: r.bench.tris }));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  {
    const { ctx, page, consoleErrors, net } = await openCase('dist-smoke-4 mobile landscape', '?autostart=1&q=low', { timeout: 360000, ...mobileCtxOpts });
    const cdp = await ctx.newCDPSession(page);
    const touch = p15Touch(cdp);
    await p15Wf(page, () => { const G = window.__G; return G && G.modules.game.state === 'roam' && G.modules.hud.getDebug().touch === true; }, null, 30000);
    await page.evaluate(() => { const G = window.__G; G.modules.enemies.ceaseFire(); G.modules.enemies.armAmbient(false); G.modules.enemies.reset(); });
    const a = await page.evaluate(() => { const G = window.__G; const q = G.quality; const u = G.modules.hud.getDebug(); const cv = document.getElementById('gl'); return { ready: window.__ready, fatal: window.__fatal, errors: window.__errors.length, state: G.modules.game.state, q: q.name, qtouch: q.touch, dprCap: q.dprCap, pixelCap: q.pixelCap, touchUi: document.getElementById('ui-root').classList.contains('touch-ui'), uiTouch: u.touch, rotateHidden: u.rotateHidden, cv: [cv.width, cv.height, cv.style.width, cv.style.height], buttons: document.querySelectorAll('#touch .tbtn').length, inner: [innerWidth, innerHeight] }; });
    check('[dist] mobile landscape (?autostart&q=low, Android UA 844×390@2x): bundle boots into roam with the touch layout, 0 errors', a.ready === true && a.fatal === null && a.errors === 0 && a.state === 'roam' && a.q === 'low' && a.qtouch === true && a.touchUi === true && a.uiTouch === true && a.rotateHidden === true, JSON.stringify(a));
    check('[dist] mobile landscape: quality auto-fit (DPR cap 1.5, low pixel budget 800k), 8 touch buttons, canvas pinned to the visual viewport', a.dprCap === 1.5 && a.pixelCap === 800000 && a.buttons === 8 && a.inner[0] === 844 && a.inner[1] === 390 && a.cv[2] === '844px' && a.cv[3] === '390px' && a.cv[0] / 844 <= 1.5, JSON.stringify(a));
    const rf = await p15Rect(page, '.tbtn.fire'); const ra2 = await p15Rect(page, '.tbtn.ads');
    const s0 = await page.evaluate(() => ({ shots: window.__G.modules.weapon.getDebug().shotsFired, yaw: window.__G.modules.player.yaw }));
    await touch.start(1, rf.cx, rf.cy);
    const fireOn = await p15Wf(page, () => { const st = window.__G.modules.input.state; return st.fire === true && st.touchFire === true; }, null, 15000);
    const fired = await p15Wf(page, (n) => window.__G.modules.weapon.getDebug().shotsFired >= n + 2, s0.shots, 30000);
    await touch.move(1, rf.cx - 20, rf.cy); await sleep(90); await touch.move(1, rf.cx - 40, rf.cy); await sleep(150); await touch.move(1, rf.cx - 40, rf.cy);
    const dragOk = await p15Wf(page, (y) => window.__G.modules.player.yaw > y + 0.2, s0.yaw, 20000);
    await touch.end(1);
    const fireOff = await p15Wf(page, () => window.__G.modules.input.state.fire === false && window.__G.modules.input.state.touchFire === false, null, 15000);
    check('[dist] mobile touch baseline: hold FIRE → fires, dragging the held FIRE finger steers the view (yaw changes), release stops firing', fireOn && fired && dragOk && fireOff, JSON.stringify({ fireOn, fired, dragOk, fireOff }));
    const y1 = await page.evaluate(() => window.__G.modules.player.yaw);
    await touch.start(2, 560, 150); await touch.move(2, 600, 150); await sleep(120); await touch.move(2, 600, 150);
    const lookOk = await p15Wf(page, (y) => window.__G.modules.player.yaw < y - 0.3, y1, 20000);
    await touch.end(2);
    await touch.tap(ra2.cx, ra2.cy, 1, 50);
    const adsOk = await p15Wf(page, () => window.__G.modules.input.state.touchAds === true && window.__G.modules.hud.getDebug().touchCls.ads === true, null, 15000);
    check('[dist] mobile touch baseline: right-half look drag turns the view; tapping ADS toggles aim on (button highlighted)', lookOk && adsOk, JSON.stringify({ lookOk, adsOk }));
    await page.screenshot({ path: path.join(OUT, 'dist-smoke-mobile.png'), timeout: 150000 });
    check('[dist] mobile smoke screenshot saved → verify-out/dist-smoke-mobile.png', fs.existsSync(path.join(OUT, 'dist-smoke-mobile.png')));
    assertNet(net, consoleErrors, base);
    await ctx.close();
  }

  await browser.close();
  server.close();

  // ——————————————————————————————————————————————————————————————
  // Server isolation audit — everything the page ever asked for was dist/index.html only.
  // ——————————————————————————————————————————————————————————————
  currentCase = 'static-audit';
  console.log('\n=== server isolation audit ===');
  const distinctServed = [...new Set(serverState.served)];
  check('static server served ONLY dist/index.html via "/" (no /src, no /node_modules, no other dist files)', distinctServed.length > 0 && distinctServed.every((p) => p === '/'), JSON.stringify(distinctServed));
  check('static server rejected zero requests (no traversal / missing-asset probes)', serverState.rejected.length === 0, JSON.stringify(serverState.rejected.slice(0, 10)));
  console.log(`  info  total document loads served: ${serverState.served.length}`);

  const failed = results.filter((x) => !x.ok);
  const report = {
    when: new Date().toISOString(),
    viewport: VIEWPORT,
    browser: exe,
    bundle: { file: 'dist/index.html', bytes: fs.statSync(DIST).size },
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    failures: failed,
    results,
  };
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\n${'='.repeat(60)}`);
  console.log(`RESULT: ${report.passed}/${report.total} checks passed${failed.length ? `, ${failed.length} FAILED` : ''}`);
  if (failed.length) {
    for (const f of failed) console.log(`  FAIL [${f.case}] ${f.name} → ${f.detail}`);
  }
  console.log(`Report: ${path.join(OUT, 'report.json')}`);
  console.log(`Screenshots: ${OUT}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error('verify crashed:', err);
  process.exit(1);
});
