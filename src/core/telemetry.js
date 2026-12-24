// Global telemetry & harness API (install on boot, before any module mounts):
//   window.__errors   — collected errors (window.onerror, unhandledrejection, console.error, module failures)
//   window.__fatal    — fatal boot error string (null when healthy)
//   window.__ready    — flips true strictly on frame 2 (see boot.js)
//   window.__frames   — frames rendered so far (equals 2 at the moment __ready flips)
//   window.__stats()  — live renderer/game stats
//   window.__setShot({ cam, fov, exposure, wpose, fxage }) — dynamic shot overrides
//   window.__G        — shared context

import { parseCam } from './params.js';

const MAX_ERRORS = 200;

function fmtArg(a) {
  if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`;
  if (typeof a === 'string') return a;
  if (a === null || a === undefined) return String(a);
  if (typeof a === 'object') {
    try { return JSON.stringify(a); } catch { return String(a); }
  }
  return String(a);
}

export function installTelemetry(G) {
  const w = window;

  w.__errors = [];
  w.__fatal = null;
  w.__ready = false;
  w.__frames = 0;
  w.__readyFrame = null;
  w.__G = G;

  /** Record an error. Identical (kind + message) records are deduplicated with a counter. */
  function pushError(kind, message, extra = {}) {
    const msg = String(message == null ? 'unknown error' : message).slice(0, 2000);
    for (let i = 0; i < w.__errors.length; i++) {
      const rec = w.__errors[i];
      if (rec.kind === kind && rec.message === msg && (rec.module || null) === (extra.module || null)) {
        rec.count = (rec.count || 1) + 1;
        rec.lastFrame = G.time.frame;
        return rec;
      }
    }
    const rec = {
      kind,
      message: msg,
      module: extra.module || null,
      detail: extra.detail ? String(extra.detail).slice(0, 4000) : null,
      frame: G.time.frame,
      count: 1,
      t: Date.now(),
    };
    w.__errors.push(rec);
    if (w.__errors.length > MAX_ERRORS) w.__errors.shift();
    return rec;
  }
  G.reportError = pushError;

  // Uncaught errors & unhandled promise rejections.
  w.addEventListener('error', (ev) => {
    pushError('uncaught', ev.message || 'unknown window error', {
      detail: ev.filename ? `${ev.filename}:${ev.lineno}:${ev.colno}` : (ev.error && ev.error.stack) || null,
    });
  });
  w.addEventListener('unhandledrejection', (ev) => {
    const r = ev.reason;
    pushError('rejection', (r && (r.message || r)) || 'unhandled rejection', { detail: r && r.stack ? r.stack : null });
  });

  // Wrap console.error so Three.js shader failures etc. land in __errors.
  const origConsoleError = console.error.bind(console);
  console.error = (...args) => {
    try { pushError('console.error', args.map(fmtArg).join(' ')); } catch { /* never break logging */ }
    origConsoleError(...args);
  };

  // Event bus listener errors route into __errors too.
  if (G.events && typeof G.events.setErrorHandler === 'function') {
    G.events.setErrorHandler((err, type) => {
      pushError('event-listener', `listener for "${type}" threw: ${err && err.message ? err.message : err}`, {
        detail: err && err.stack ? err.stack : null,
      });
    });
  }

  // ——— window.__setShot({ cam, fov, exposure, wpose, fxage }) ———
  w.__setShot = (opts) => {
    if (!opts || typeof opts !== 'object') return { ...G.shot };
    if ('cam' in opts) {
      if (opts.cam == null) G.shot.cam = null;
      else {
        const cam = parseCam(opts.cam);
        G.shot.cam = cam || null;
      }
    }
    for (const k of ['fov', 'exposure', 'fxage']) {
      if (k in opts) {
        const v = opts[k] == null ? null : Number(opts[k]);
        G.shot[k] = v !== null && Number.isFinite(v) ? v : null;
      }
    }
    if ('wpose' in opts) G.shot.wpose = opts.wpose ? String(opts.wpose) : null;
    return { ...G.shot };
  };

  // ——— Phase 11d: per-frame cost profiler (CPU JS module ms vs render pass ms / draw calls / triangles) ———
  // window.__perf() → rolling averages over the last 90 frames:
  //   { frames, avgFrameMs (rAF→rAF), avgCpuMs (JS inside one frame), cpu.modules {name: ms},
  //     pass: { world|view|shadow|mirror|post|readback: { ms, calls, tris } }, readbacks { perFrame, avgMs } }
  const perf = (() => {
    const N = 90;
    const ring = [];
    let cur = null;
    let syncTotal = 0;
    const now = () => performance.now();
    function beginFrame(frameNo, rawMs) {
      cur = { frame: frameNo, rawMs: rawMs || 0, t0: now(), mods: {}, pass: {}, syncCount: 0, syncMs: 0 };
    }
    function addModule(name, ms) { if (cur) cur.mods[name] = (cur.mods[name] || 0) + ms; }
    function addPass(passName, ms, calls, tris) {
      if (!cur) return;
      const p = cur.pass[passName] || (cur.pass[passName] = { ms: 0, calls: 0, tris: 0 });
      p.ms += ms; p.calls += calls || 0; p.tris += tris || 0;
    }
    function addSync(ms) { syncTotal++; if (cur) { cur.syncCount++; cur.syncMs += ms; } }
    function endFrame() { if (!cur) return; cur.cpuMs = now() - cur.t0; ring.push(cur); if (ring.length > N) ring.shift(); cur = null; }
    function summary() {
      const n = ring.length;
      if (!n) return { frames: 0 };
      const mods = {}, pass = {};
      let raw = 0, cpu = 0, syncN = 0, syncMs = 0;
      for (const r of ring) {
        raw += r.rawMs; cpu += r.cpuMs; syncN += r.syncCount; syncMs += r.syncMs;
        for (const k in r.mods) mods[k] = (mods[k] || 0) + r.mods[k];
        for (const k in r.pass) { const p = pass[k] || (pass[k] = { ms: 0, calls: 0, tris: 0 }); p.ms += r.pass[k].ms; p.calls += r.pass[k].calls; p.tris += r.pass[k].tris; }
      }
      for (const k in mods) mods[k] = +(mods[k] / n).toFixed(3);
      for (const k in pass) { pass[k].ms = +(pass[k].ms / n).toFixed(3); pass[k].calls = +(pass[k].calls / n).toFixed(1); pass[k].tris = +(pass[k].tris / n).toFixed(0); }
      const last = ring[n - 1];
      const lp = {}; for (const k in last.pass) lp[k] = { ms: +last.pass[k].ms.toFixed(2), calls: last.pass[k].calls, tris: last.pass[k].tris };
      return { frames: n, avgFrameMs: +(raw / n).toFixed(2), avgCpuMs: +(cpu / n).toFixed(2), cpu: { modules: mods }, pass, readbacks: { perFrame: +(syncN / n).toFixed(2), avgMs: +(syncMs / n).toFixed(3), total: syncTotal }, lastFrame: { frame: last.frame, rawMs: +last.rawMs.toFixed(1), cpuMs: +last.cpuMs.toFixed(2), pass: lp } };
    }
    return { beginFrame, addModule, addPass, addSync, endFrame, summary, reset() { ring.length = 0; syncTotal = 0; } };
  })();
  G.perf = perf;
  w.__perf = () => perf.summary();

  // ——— window.__stats() ———
  w.__stats = (opts) => {
    const r = G.modules.render;
    const info = r && typeof r.stats === 'function' ? r.stats(!(opts && opts.adapt === false)) : {};
    const gameMod = G.modules.game;
    const mods = G.modules;
    return {
      // spec fields
      calls: info.calls ?? 0,
      tris: info.tris ?? 0,
      geos: info.geos ?? 0,
      tex: info.tex ?? 0,
      programs: info.programs ?? 0,
      res: info.res ?? [0, 0],
      scale: info.scale ?? G.quality.scale,
      advanced: !!info.advanced,        // custom 9-pass HDR pipeline active (Phase 2+)
      softShadows: !!info.softShadows,  // PCSS active (Phase 2+)
      adapt: info.adapt ?? 1.0,
      fps: Math.round(G.time.fps || 0),
      state: (gameMod && gameMod.state) || G.state.game || 'boot',
      // extras
      frame: G.time.frame,
      quality: G.quality.name,
      mode: G.flags.show ? `show:${G.flags.show}` : G.flags.bench ? 'bench' : 'game',
      errors: w.__errors.length,
      gpu: G.gpu ? G.gpu.renderer : null,
      stubs: Object.keys(mods).filter((k) => mods[k] && mods[k].stub === true),
    };
  };

  return { pushError };
}
