// #bench / ?bench=1 — 30 s Catmull-Rom cinematic camera flythrough with a live telemetry overlay.
// Auto-forced flags (handled in params.js): noaudio=1, autostart=1. Result object: window.__bench
// { done, duration, samples, elapsed, avgMs, medianMs, p99Ms, fps, calls, tris, res, errors, gpu }.
// Phase 1 flies over the 80×80 m test pad; once the real level is mounted (Phase 4+) it uses
// FLOW_CONFIG.flythrough.waypoints.

import { FLOW_CONFIG } from './tables/flow-config.js';

// [x, y, z, lookX, lookY, lookZ] — closed loop over the test pad.
const PAD_WAYPOINTS = [
  [ 34, 5.5,  34,   8, 1.5,  8],
  [ 24, 3.0,  30,   0, 1.2,  6],
  [-28, 4.0,  30,  -6, 1.0,  0],
  [-34, 8.0, -30,   0, 1.0,  0],
  [  0, 11.0, -34,  0, 0.5,  0],
  [ 34, 7.0, -28,   0, 1.2,  0],
  [ 36, 2.6,   6,   0, 1.0,  0],
  [ 20, 2.2,  26,  -4, 1.0,  4],
];

// Phase 11d: warm-up is time-based (never eats short benchdur runs on slow/software GPUs): min(3 s, 25% of duration)
const WARMUP_SEC = (duration) => Math.min(3.0, duration * 0.25);

export function createBench(G) {
  if (!G.flags.bench) return null;
  const T = G.THREE;
  const duration = G.flags.benchDur || FLOW_CONFIG.bench.duration;

  const levelInst = G.modules.level;
  const usingLevel = !!(levelInst && !levelInst.stub && FLOW_CONFIG.flythrough.waypoints.length > 2);
  const wps = usingLevel ? FLOW_CONFIG.flythrough.waypoints : PAD_WAYPOINTS;

  const posCurve = new T.CatmullRomCurve3(wps.map((w) => new T.Vector3(w[0], w[1], w[2])), true, 'centripetal', 0.5);
  const tgtCurve = new T.CatmullRomCurve3(wps.map((w) => new T.Vector3(w[3], w[4], w[5])), true, 'centripetal', 0.5);

  const overlay = document.getElementById('bench-overlay');
  if (overlay) overlay.hidden = false;
  if (G.state) G.state.mode = 'bench';

  const samples = [];         // frame times (ms), after warmup
  const pos = new T.Vector3();
  const tgt = new T.Vector3();
  let elapsed = 0;
  let frames = 0;
  let done = false;
  let lastOverlay = -1;

  const result = { done: false, duration, samples: 0, elapsed: 0, avgMs: 0, medianMs: 0, p99Ms: 0, fps: 0, calls: 0, tris: 0, res: [0, 0], errors: 0, gpu: '' };
  window.__bench = result;

  function computeLive() {
    const n = samples.length;
    if (n === 0) return { avg: 0, median: 0, p99: 0, fps: 0 };
    let sum = 0;
    for (let i = 0; i < n; i++) sum += samples[i];
    const avg = sum / n;
    const sorted = samples.slice().sort((a, b) => a - b);
    const median = sorted[Math.floor(n * 0.5)];
    const p99 = sorted[Math.min(n - 1, Math.floor(n * 0.99))];
    return { avg, median, p99, fps: avg > 0 ? 1000 / avg : 0 };
  }

  function renderOverlay(final) {
    if (!overlay) return;
    const st = typeof window.__stats === 'function' ? window.__stats({ adapt: false }) : {};
    const live = computeLive();
    const gpu = (G.gpu && G.gpu.renderer) || 'n/a';
    const res = st.res || [0, 0];
    const lines = [
      `PULSE PROTOCOL — BENCH (${duration}s Catmull-Rom flythrough${usingLevel ? ', level path' : ', test pad path'})`,
      `GPU    : ${gpu}`,
      `Buffer : ${res[0]}x${res[1]}  quality=${G.quality.name}  scale=${st.scale ?? G.quality.scale}`,
      `Frame  : avg ${live.avg.toFixed(2)} ms · median ${live.median.toFixed(2)} ms · p99 ${live.p99.toFixed(2)} ms · ${live.fps.toFixed(1)} FPS`,
      `Draws  : ${st.calls ?? 0} calls · ${st.tris ?? 0} tris · ${st.programs ?? 0} programs`,
      `Errors : ${window.__errors ? window.__errors.length : 0}   Stubs: ${(st.stubs || []).length}`,
      final
        ? `DONE   — results frozen in window.__bench (samples=${samples.length})`
        : `t = ${elapsed.toFixed(1)} / ${duration.toFixed(1)} s   samples=${samples.length}`,
    ];
    overlay.textContent = lines.join('\n');
  }

  function finalize() {
    const live = computeLive();
    const st = typeof window.__stats === 'function' ? window.__stats({ adapt: false }) : {};
    Object.assign(result, {
      done: true,
      samples: samples.length,
      elapsed: +elapsed.toFixed(2),
      avgMs: +live.avg.toFixed(2),
      medianMs: +live.median.toFixed(2),
      p99Ms: +live.p99.toFixed(2),
      fps: +live.fps.toFixed(1),
      calls: st.calls ?? 0,
      tris: st.tris ?? 0,
      res: st.res ?? [0, 0],
      errors: window.__errors ? window.__errors.length : 0,
      gpu: (G.gpu && G.gpu.renderer) || 'n/a',
    });
    renderOverlay(true);
    return result;
  }

  let firstFrame = true;
  function update(dt, rawMs) {
    if (firstFrame) { firstFrame = false; renderOverlay(false); }
    if (done) return;

    elapsed += dt;
    const u = Math.min(elapsed / duration, 0.999999);
    posCurve.getPointAt(u, pos);
    tgtCurve.getPointAt(u, tgt);
    const r = G.modules.render;
    if (r && r.setFlyCamera) r.setFlyCamera(pos, tgt);

    frames++;
    if (elapsed > WARMUP_SEC(duration) && rawMs > 0 && rawMs < 5000) samples.push(rawMs);

    if (elapsed - lastOverlay >= 0.25) {
      lastOverlay = elapsed;
      renderOverlay(false);
    }
    if (elapsed >= duration) {
      done = true;
      finalize();
    }
  }

  return { update, isDone: () => done, result };
}
