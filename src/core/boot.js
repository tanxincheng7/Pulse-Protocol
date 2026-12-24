// Boot orchestrator — builds G, installs telemetry, mounts modules with crash isolation, runs the main loop.
// Boot order (architecture-and-harness.md §3): render → mats → physics/props/input → level → backdrop → ground →
// physics.build → fx → audio → player → combat → weapon → enemies → hud → game → render.onLevelReady() → loop.
// window.__ready flips true strictly on frame 2 (window.__frames === 2 at that moment).

import * as THREE from 'three';
import { parseParams, parseCam } from './params.js';
import { selectQualityPreset } from './quality.js';
import { createG, resolveSeed } from './context.js';
import { installTelemetry } from './telemetry.js';
import { STUBS } from './stubs.js';
import { MODULES, CRITICAL, SHOW_SUPPORTED, UPDATE_ORDER } from './registry.js';
import { createBench } from './bench.js';
import { FLOW_CONFIG } from './tables/flow-config.js';

const yieldToBrowser = () => new Promise((resolve) => setTimeout(resolve, 0));

export async function boot() {
  const { params, flags } = parseParams(window.location);
  const quality = selectQualityPreset(flags.q, flags);
  const seed = resolveSeed(flags);
  const G = createG({ THREE, params, flags, quality, seed });
  installTelemetry(G);

  // Seed the dynamic shot state from URL hooks.
  if (params.cam !== undefined) G.shot.cam = parseCam(params.cam);

  try {
    if (flags.show) await bootShow(G);
    else await bootGame(G);
    G.state.game = 'running';
    G.state.stage = 'running';
  } catch (err) {
    fatal(G, err);
    return;
  }
  startLoop(G);
}

// ————————————————————————————————————————————————————————————————
// Module mounting with crash isolation
// ————————————————————————————————————————————————————————————————
async function mount(G, name) {
  const mod = MODULES[name];
  let inst = null;
  try {
    if (!mod || typeof mod.create !== 'function') throw new Error(`module "${name}" has no create()`);
    inst = mod.create(G);
    if (inst == null) throw new Error(`module "${name}".create(G) returned null`);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    G.reportError('module', `[${name}] create failed: ${msg}`, { module: name, detail: err && err.stack });
    if (CRITICAL.includes(name) || typeof STUBS[name] !== 'function') throw err;
    inst = STUBS[name](G);
    inst.crash = msg;
  }
  inst.name = name;
  G.modules[name] = inst;
  return inst;
}

// ————————————————————————————————————————————————————————————————
// ?show=<mod> — isolated showcase: render + mats + 80×80 test pad + MODULES[mod].showcase
// ————————————————————————————————————————————————————————————————
async function bootShow(G) {
  const show = G.flags.show;
  const supported = SHOW_SUPPORTED.includes(show);
  G.bootOrder = [];

  setStage(G, `show:${show} — render`, 0.1);
  const render = await mount(G, 'render');
  await yieldToBrowser();

  setStage(G, `show:${show} — mats`, 0.3);
  await mount(G, 'mats');
  await yieldToBrowser();

  setStage(G, `show:${show} — test pad`, 0.5);
  // these stages bring their own world (ground / sea / level) — never lay the 80x80 test pad under them
  const NO_PAD = ['ground', 'backdrop', 'level'];
  if (render.mountTestPad && !NO_PAD.includes(show)) render.mountTestPad();
  await yieldToBrowser();

  setStage(G, `show:${show} — showcase`, 0.7);
  if (!supported) {
    G.reportError('param', `?show=${show} is not supported (supported: ${SHOW_SUPPORTED.join(', ')})`);
    showBadge(`unknown ?show=${show}`);
  } else if (show !== 'render') {
    // 'mats' was already mounted above (needed by the stage); never create a module twice.
    const inst = G.modules[show] || await mount(G, show);
    const mod = MODULES[show];
    const isStub = !inst || inst.stub === true;
    showBadge(isStub ? `?show=${show} — stub (planned Phase ${mod && mod.phase ? mod.phase : '?'})` : null);
    if (typeof inst.update === 'function' && !isStub) G.bootOrder.push(show);
    const showcaseFn = (typeof mod.showcase === 'function' && mod.showcase) || (typeof inst.showcase === 'function' && inst.showcase) || null;
    if (showcaseFn) {
      try {
        await showcaseFn.call(mod, G, inst);
      } catch (err) {
        G.reportError('module', `[${show}] showcase failed: ${err && err.message ? err.message : err}`, { module: show, detail: err && err.stack });
      }
    }
  } else {
    // ?show=render — the render module carries its own showcase on the instance.
    showBadge(null);
    if (typeof render.showcase === 'function') {
      try { await render.showcase(G); } catch (err) {
        G.reportError('module', `[render] showcase failed: ${err && err.message ? err.message : err}`, { module: 'render', detail: err && err.stack });
      }
    }
  }
  await yieldToBrowser();

  setStage(G, `show:${show} — warmup`, 0.9);
  if (typeof render.onLevelReady === 'function') await render.onLevelReady();
}

// ————————————————————————————————————————————————————————————————
// Full boot (Phase 1: every gameplay module is a stub; the test pad stands in for the level)
// ————————————————————————————————————————————————————————————————
async function bootGame(G) {
  setStage(G, 'render', 0.05);
  const render = await mount(G, 'render');
  await yieldToBrowser();

  setStage(G, 'mats', 0.12);
  await mount(G, 'mats');
  await yieldToBrowser();

  setStage(G, 'physics / props / input', 0.2);
  await mount(G, 'physics');
  await mount(G, 'props');
  await mount(G, 'input');
  await yieldToBrowser();

  setStage(G, 'level', 0.32);
  await mount(G, 'level');
  await mount(G, 'backdrop');
  await mount(G, 'ground');
  try {
    if (G.modules.physics && typeof G.modules.physics.build === 'function' && !G.modules.physics.stub) G.modules.physics.build(G);
  } catch (err) {
    G.reportError('module', `[physics] build failed: ${err && err.message ? err.message : err}`, { module: 'physics', detail: err && err.stack });
  }
  await yieldToBrowser();

  setStage(G, 'fx / audio', 0.5);
  await mount(G, 'fx');
  if (G.flags.noaudio) {
    const a = STUBS.audio(G);
    a.name = 'audio';
    G.modules.audio = a;
  } else {
    await mount(G, 'audio');
  }
  await yieldToBrowser();

  setStage(G, 'player / combat / weapon / enemies', 0.68);
  await mount(G, 'player');
  await mount(G, 'combat');
  await mount(G, 'weapon');
  await mount(G, 'enemies');
  await yieldToBrowser();

  setStage(G, 'hud / game', 0.84);
  await mount(G, 'hud');
  await mount(G, 'game');
  await yieldToBrowser();

  // Phase 1 placeholder: with the level module still a stub nothing has built the world, so hang the test pad.
  if (G.modules.level && G.modules.level.stub) {
    if (render.mountTestPad) render.mountTestPad();
    if (render.setHomeCamera) render.setHomeCamera([14, 7, 18, 0, 0.8, 0]);
  } else if (render.setHomeCamera) {
    // Real level mounted (Phase 4+): until a player controller drives the camera (Phase 5), sit at the insertion eye point.
    const s = FLOW_CONFIG.flow.playerStart;
    render.setHomeCamera([s.pos[0], s.pos[1] + FLOW_CONFIG.player.eyeHeight, s.pos[2], s.pos[0], s.pos[1] + 1.5, s.pos[2] - 24]);
  }

  G.bootOrder = UPDATE_ORDER.filter((n) => G.modules[n]);
  await yieldToBrowser();

  setStage(G, 'warmup', 0.95);
  if (typeof render.onLevelReady === 'function') await render.onLevelReady();
}

// ————————————————————————————————————————————————————————————————
// Main loop
// ————————————————————————————————————————————————————————————————
function startLoop(G) {
  const render = G.modules.render;
  const bench = createBench(G);
  const disabled = new Set();
  const errCounts = new Map();
  let last = performance.now();
  window.__frames = 0;

  function frame(now) {
    requestAnimationFrame(frame);

    const rawMs = Math.max(0, now - last);
    last = now;
    const rawSec = rawMs / 1000;
    const dt = G.flags.dt != null ? G.flags.dt : Math.min(Math.max(rawSec, 0.0001), 0.1);
    G.time.real += Math.min(rawSec, 0.25);
    G.time.dt = dt;
    G.time.t += dt;
    G.time.frame++;
    if (rawMs > 0 && rawMs < 2000) {
      const inst = 1000 / rawMs;
      G.time.fps = G.time.fps > 0 ? G.time.fps * 0.9 + inst * 0.1 : inst;
      G.time.frameMs = G.time.frameMs > 0 ? G.time.frameMs * 0.9 + rawMs * 0.1 : rawMs;
    }

    const perf = G.perf;
    if (perf) perf.beginFrame(G.time.frame, rawMs);
    for (let i = 0; i < G.bootOrder.length; i++) {
      const name = G.bootOrder[i];
      if (disabled.has(name)) continue;
      const m = G.modules[name];
      if (!m || typeof m.update !== 'function') continue;
      const pt0 = performance.now();
      try {
        m.update(dt);
      } catch (err) {
        noteLoopError(G, name, err, errCounts, disabled);
      }
      if (perf) perf.addModule(name, performance.now() - pt0);
    }

    if (bench) bench.update(dt, rawMs);

    if (render && !disabled.has('render')) {
      const rt0 = performance.now();
      try {
        render.update(dt);
        const rt1 = performance.now();
        if (perf) perf.addModule('render.update', rt1 - rt0);
        render.render();
        if (perf) perf.addModule('render.render', performance.now() - rt1);
      } catch (err) {
        noteLoopError(G, 'render', err, errCounts, disabled);
      }
    }
    if (perf) perf.endFrame();

    window.__frames = G.time.frame;
    if (G.time.frame === 2 && !window.__ready) {
      // Mandatory: __ready flips strictly on frame 2 (the frame counter equals 2 at this instant).
      window.__readyFrame = G.time.frame;
      window.__ready = true;
      hideBootOverlay();
    }
  }
  requestAnimationFrame(frame);
}

function noteLoopError(G, name, err, errCounts, disabled) {
  const msg = err && err.message ? err.message : String(err);
  G.reportError('update', `[${name}] update/render failed: ${msg}`, { module: name, detail: err && err.stack });
  const n = (errCounts.get(name) || 0) + 1;
  errCounts.set(name, n);
  if (n >= 3 && name !== 'render') {
    disabled.add(name); // stop spamming after 3 failures; error is already recorded
  } else if (n >= 3) {
    disabled.add('render');
  }
}

// ————————————————————————————————————————————————————————————————
// Fatal error path (render/WebGL2 failure or unrecoverable boot error)
// ————————————————————————————————————————————————————————————————
function fatal(G, err) {
  const msg = err && err.message ? err.message : String(err);
  window.__fatal = msg;
  G.fatal = msg;
  G.reportError('fatal', msg, { detail: err && err.stack });
  const el = document.getElementById('boot');
  if (el) {
    el.classList.remove('hidden');
    el.classList.add('fatal');
    const label = document.getElementById('boot-stage');
    if (label) label.textContent = '启动失败 — ' + msg;
  }
  console.error('[boot] fatal:', err);
}

// ————————————————————————————————————————————————————————————————
// DOM helpers (boot overlay + show badge)
// ————————————————————————————————————————————————————————————————
function setStage(G, stage, progress) {
  G.state.stage = stage;
  G.state.progress = progress;
  const fill = document.getElementById('boot-fill');
  if (fill) fill.style.width = `${Math.round(progress * 100)}%`;
  const label = document.getElementById('boot-stage');
  if (label) label.textContent = stage;
}

function hideBootOverlay() {
  const el = document.getElementById('boot');
  if (el) el.classList.add('hidden');
}

function showBadge(text) {
  const el = document.getElementById('show-badge');
  if (!el) return;
  if (!text) { el.hidden = true; return; }
  el.hidden = false;
  el.textContent = text;
}
