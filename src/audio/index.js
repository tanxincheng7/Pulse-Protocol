// audio — Phase 6: fully procedural Web Audio DSP engine (zero audio files).
//   · AUDIO_TABLE recipes (~78 names / ~150 seeded variants) synthesized into AudioBuffers from pure Float32Array
//     DSP primitives. Boot recipes (~11 names / 23 variants) + 2 convolution IRs are generated synchronously;
//     everything else is generated lazily in ~6 ms per-frame time slices by JS generators (never blocks boot).
//   · 45-voice pool with priority stealing, per-sound `max` concurrency, round-robin variants + pitch/gain jitter.
//   · Master chain: bus gains → DynamicsCompressor → tanh WaveShaper → destination.
//   · Synthetic stereo convolvers (ir_outdoor 2.2 s / ir_shed 1.4 s) crossfaded by interior (setInterior 0..1),
//     beds (rain / roof rain / wind / sea / shed hum / heartbeat / pulse hum / boat / arc) + 5 phase-locked
//     music stems (D minor, 92 BPM) whose gains follow the director intensity (calm 0.15 → alert 0.60 → combat 1.0).
//   · Event routing for weapon / impact / player / enemy / thunder / UI; first-gesture AudioContext unlock;
//     ?noaudio=1 stub respected by boot.js; visibilitychange ducks the master gain.
//   · selfTest(): OfflineAudioContext 10 s scripted firefight → nanCount 0, clipCount 0, active half-second RMS
//     buckets inside (-35, -6) dBFS.

import { AUDIO_TABLE, AUDIO_NAMES } from '../core/tables/audio-table.js';
import { FLOW_CONFIG } from '../core/tables/flow-config.js';
import { synthesize, mulberry32, hashStr } from './dsp.js';

export const implemented = true;
export const phase = 6;

const VOICE_MAX = 45;
const MUSIC_STEMS = ['mus_drone', 'mus_ost', 'mus_perc', 'mus_brass', 'mus_motif'];
const IR_NAMES = ['ir_outdoor', 'ir_shed'];
const QUEUE_PRIORITY = [
  'rifle_tail_out', 'rifle_tail_in',
  // quick impact / handling variants synthesize first so early lazy slices commit within budget; the long music
  // stems generate later in the background (never during the first frames, where one stem chunk could exceed 12 ms)
  'impact_concrete', 'impact_wood', 'impact_metal', 'impact_glass', 'impact_water', 'impact_armor', 'impact_crit',
  'wasp_rotor_loop', 'hound_servo_loop', 'wasp_telegraph', 'wasp_shot', 'wasp_die', 'hound_step', 'hound_telegraph', 'hound_bite', 'hound_shot', 'hound_die', 'sentry_servo', 'sentry_telegraph', 'sentry_shot', 'sentry_die',
  'rain_roof_loop', 'wind_loop', 'sea_loop', 'shed_hum_loop', 'pulse_hum_loop', 'heartbeat_loop', 'thunder_far', 'thunder_near',
  'explosion_small', 'explosion_large', 'enemy_alert', 'bolt_flyby', 'shell_bounce',
  'mag_release', 'melee_swing', 'melee_hit', 'step_asphalt', 'step_metal_deck', 'step_epoxy', 'player_jump', 'player_land', 'player_down',
  'ui_hover', 'ui_click', 'ui_back', 'hitmarker_crit', 'kill_confirm', 'radio_out',
  'hound_growl', 'sentry_servo', 'relay_sever_loop', 'relay_cut_done', 'relay_alarm_loop', 'extraction_horn', 'boat_engine_loop',
  ...MUSIC_STEMS,
];

export function create(G) {
  const T = G.THREE;
  const R = () => G.modules.render;
  const FC = FLOW_CONFIG;
  const rng = mulberry32(hashStr(G.seed + ':audio'));
  const liveRng = mulberry32(hashStr(G.seed + ':audio-live'));

  // ————————————————————————————————————————————————————————————
  // recipe inventory
  // ————————————————————————————————————————————————————————————
  const bootNames = AUDIO_NAMES.filter((n) => AUDIO_TABLE[n].boot);
  let totalPlanned = 0;
  for (const n of AUDIO_NAMES) totalPlanned += AUDIO_TABLE[n].variants;
  const stats = {
    recipes: AUDIO_NAMES.length, bootRecipes: bootNames.length, totalPlanned,
    bootBuffers: 0, lazyBuffers: 0, irBuffers: 0, generated: 0,
    slices: 0, sliceMs: 0, maxSliceMs: 0,
    plays: 0, stolen: 0, skipped: 0, pendingPlays: 0, voicesPeak: 0, bufferMisses: 0,
  };

  // ————————————————————————————————————————————————————————————
  // audio contexts: live (suspended until first gesture) + buffer factory
  // ————————————————————————————————————————————————————————————
  let ctx = null;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) ctx = new AC({ latencyHint: 'interactive' });
  } catch (err) { ctx = null; }
  let factoryCtx = ctx;
  try {
    if (!factoryCtx) {
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (OAC) factoryCtx = new OAC(1, 1, 44100);
    }
  } catch (err) { /* leave null */ }
  const SR = (ctx && ctx.sampleRate) || 44100;

  // ————————————————————————————————————————————————————————————
  // buffer bank + generator-sliced lazy synthesis
  // ————————————————————————————————————————————————————————————
  const bank = new Map();       // "name#variant" -> AudioBuffer (live sampleRate)
  const rawCache = new Map();   // "name#variant@sr" -> { ch, sr } (for selfTest / offline reuse)
  const genCache = new Map();   // "name#variant@sr" -> { ch, sr } raw arrays (any sr)

  function synthSync(name, variant, sr) {
    const k = name + '#' + variant + '@' + sr;
    let r = genCache.get(k);
    if (r) return r;
    const gen = synthesize(AUDIO_TABLE, name, variant, sr);
    let step = gen.next();
    while (!step.done) step = gen.next();
    r = step.value;
    genCache.set(k, r);
    return r;
  }
  function makeAudioBuffer(res) {
    if (!factoryCtx) return null;
    const n = res.ch[0].length, buf = factoryCtx.createBuffer(res.ch.length, n, res.sr);
    for (let c = 0; c < res.ch.length; c++) buf.getChannelData(c).set(res.ch[c]);
    return buf;
  }
  function commitBuffer(name, variant, res) {
    const key = name + '#' + variant;
    if (bank.has(key)) return;
    const buf = makeAudioBuffer(res);
    if (buf) bank.set(key, buf);
    else rawCache.set(key + '@' + res.sr, res);
    stats.generated++;
  }
  // boot batch: boot recipes (all variants) + convolution IRs, synchronously (kept cheap)
  const tBoot0 = performance.now();
  for (const name of bootNames) for (let v = 0; v < AUDIO_TABLE[name].variants; v++) { commitBuffer(name, v, synthSync(name, v, SR)); stats.bootBuffers++; }
  for (const name of IR_NAMES) { commitBuffer(name, 0, synthSync(name, 0, SR)); stats.irBuffers++; }
  stats.bootMs = +(performance.now() - tBoot0).toFixed(2);

  // lazy queue
  const pendingQueue = [];
  const seenQ = new Set([...bootNames, ...IR_NAMES]);
  for (const n of QUEUE_PRIORITY) {
    if (seenQ.has(n) || !AUDIO_TABLE[n]) continue;
    seenQ.add(n);
    for (let v = 0; v < AUDIO_TABLE[n].variants; v++) pendingQueue.push({ name: n, variant: v });
  }
  for (const n of AUDIO_NAMES) {
    if (seenQ.has(n)) continue;
    seenQ.add(n);
    for (let v = 0; v < AUDIO_TABLE[n].variants; v++) pendingQueue.push({ name: n, variant: v });
  }
  let currJob = null, currGen = null;
  stats.pendingTotal = pendingQueue.length;

  function pumpSlices(budgetMs = 2) {
    const t0 = performance.now();
    let did = 0;
    while (true) {
      const now = performance.now();
      if (now - t0 >= budgetMs) break;
      if (!currGen) {
        if (!pendingQueue.length) break;
        currJob = pendingQueue.shift();
        currGen = synthesize(AUDIO_TABLE, currJob.name, currJob.variant, SR);
      }
      const r = currGen.next();
      if (r.done) {
        commitBuffer(currJob.name, currJob.variant, r.value);
        stats.lazyBuffers++; did++;
        currJob = null; currGen = null;
        break; // at most one completed buffer per slice → a slice never stacks several syntheses past its budget
      }
    }
    const spent = performance.now() - t0;
    if (did) { stats.slices++; stats.sliceMs += spent; if (spent > stats.maxSliceMs) stats.maxSliceMs = +spent.toFixed(2); }
  }
  function pendingCount() { return pendingQueue.length + (currGen ? 1 : 0); }

  // ————————————————————————————————————————————————————————————
  // mixer graph (shared between the live AudioContext and the OfflineAudioContext self-test)
  // ————————————————————————————————————————————————————————————
  function makeShaper(c) {
    const sh = c.createWaveShaper();
    const n = 1024, curve = new Float32Array(n);
    for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; curve[i] = Math.tanh(x * 1.12) * 0.82; }
    sh.curve = curve; sh.oversample = '2x';
    return sh;
  }
  function createMix(c, irOut, irIn) {
    const masterIn = c.createGain(); masterIn.gain.value = 1.0;
    const comp = c.createDynamicsCompressor();
    comp.threshold.value = -14; comp.knee.value = 10; comp.ratio.value = 4; comp.attack.value = 0.003; comp.release.value = 0.14;
    const shaper = makeShaper(c);
    masterIn.connect(comp); comp.connect(shaper); shaper.connect(c.destination);
    const buses = {};
    const busGain = { weapon: 1.0, enemy: 0.92, player: 0.88, ui: 0.82, amb: 0.92, music: 0.74 };
    for (const b of Object.keys(busGain)) { const g = c.createGain(); g.gain.value = busGain[b]; g.connect(masterIn); buses[b] = g; }
    const convOut = c.createConvolver(); convOut.normalize = true; if (irOut) convOut.buffer = irOut;
    const convIn = c.createConvolver(); convIn.normalize = true; if (irIn) convIn.buffer = irIn;
    const convOutGain = c.createGain(); const convInGain = c.createGain();
    convOutGain.gain.value = 0.46; convInGain.gain.value = 0.0;
    convOut.connect(convOutGain); convIn.connect(convInGain);
    convOutGain.connect(masterIn); convInGain.connect(masterIn);
    c._mixerTailGain = null;

    /** Create & start one voice. Returns a handle { stop(), source, gain, endsAt }. */
    function play(name, when, o = {}) {
      const rec = AUDIO_TABLE[name];
      if (!rec) return null;
      const buf = o.buf || bank.get(name + '#' + (o.variant || 0) + '#na');
      if (!buf) return null;
      const src = c.createBufferSource();
      src.buffer = buf;
      src.loop = !!rec.loop;
      src.playbackRate.value = o.rate !== undefined ? o.rate : (1 + (o.rng ? o.rng() - 0.5 : (liveRng() - 0.5)) * 0.07);
      let g = rec.peak * (o.gain !== undefined ? o.gain : 1) * (1 - (o.rng ? o.rng() : liveRng()) * 0.08);
      if (o.gainAbs !== undefined) g = o.gainAbs;
      let pan = o.pan || 0;
      if (o.pos && rec.ref < 900) {
        const cam = o.cam || [0, 0, 0];
        const dx = o.pos[0] - cam[0], dy = o.pos[1] - cam[1], dz = o.pos[2] - cam[2];
        const dist = Math.hypot(dx, dy, dz) || 0.001;
        g *= 1 / (1 + Math.pow(dist / rec.ref, rec.roll));
        pan = o.right ? Math.max(-1, Math.min(1, (dx * o.right[0] + dz * o.right[2]) / dist)) * 0.85 : 0;
      }
      const gain = c.createGain(); gain.gain.value = g;
      let tail = gain;
      if (c.createStereoPanner) { const p = c.createStereoPanner(); p.pan.value = pan; gain.connect(p); tail = p; }
      tail.connect(buses[rec.bus] || buses.weapon);
      if (rec.ir) {
        if (rec.ir === 'out' || rec.ir === 'both') { const s = c.createGain(); s.gain.value = (rec.ir === 'both' ? 0.6 : 1.0); gain.connect(s); s.connect(convOut); }
        if (rec.ir === 'in' || rec.ir === 'both') { const s = c.createGain(); s.gain.value = (rec.ir === 'both' ? 0.6 : 1.0); gain.connect(s); s.connect(convIn); }
      }
      src.connect(gain);
      src.start(when || c.currentTime);
      const dur = buf.duration / Math.max(0.01, src.playbackRate.value);
      const endsAt = src.loop ? Infinity : (when || c.currentTime) + dur + 0.05;
      let stopped = false;
      return {
        name, pri: rec.pri, start: when || c.currentTime, endsAt, source: src, gain,
        stop() { if (stopped) return; stopped = true; try { src.stop(); } catch (err) { /* already stopped */ } try { gain.disconnect(); } catch (err) { /* noop */ } },
        setGain(v, tc = 0.05) { try { gain.gain.setTargetAtTime(v, c.currentTime, tc); } catch (err) { /* noop */ } },
      };
    }
    return { ctx: c, masterIn, buses, convOut, convIn, convOutGain, convInGain, play, shaper };
  }
  function resampleTo(buf) { /* not needed: buffers are generated at the live SR */ }

  // ————————————————————————————————————————————————————————————
  // live mixer
  // ————————————————————————————————————————————————————————————
  let mix = null;
  if (ctx) {
    const irO = bank.get('ir_outdoor#0') || rawCache.get('ir_outdoor#0@' + SR);
    const irI = bank.get('ir_shed#0') || rawCache.get('ir_shed#0@' + SR);
    mix = createMix(ctx, bank.get('ir_outdoor#0') || null, bank.get('ir_shed#0') || null);
  }
  // ——— Phase 11 debrief mix: entering `debrief` smoothly fades / mutes the enemy + weapon combat buses
  //     (rain / sea / UI / music / ambience stay untouched) and suppresses new combat one-shots; reset restores. ———
  const BUS_BASE = { weapon: 1.0, enemy: 0.92, player: 0.88, ui: 0.82, amb: 0.92, music: 0.74 };
  const busTarget = { ...BUS_BASE };
  let debriefed = false;
  function applyDebriefMix(on) {
    debriefed = !!on;
    for (const b of ['enemy', 'weapon']) busTarget[b] = on ? 0.0001 : BUS_BASE[b];
    if (!mix || !ctx) return;
    const t = ctx.currentTime;
    for (const b of ['enemy', 'weapon']) {
      try {
        mix.buses[b].gain.cancelScheduledValues(t);
        mix.buses[b].gain.setTargetAtTime(busTarget[b], t, on ? 0.085 : 0.12);
      } catch (err) { /* noop */ }
    }
  }
  if (G.events && G.events.on) {
    G.events.on('game:state', (p) => {
      if (!p) return;
      if (p.to === 'debrief') applyDebriefMix(true);
      else if (p.reset === true || p.to === 'roam' || p.to === 'title' || p.to === 'intro' || p.to === 'endless') applyDebriefMix(false);
    });
  }
  const activeVoices = [];
  const varCounter = Object.create(null);

  function livePlay(name, opts = {}) {
    if (!mix) return false;
    const rec = AUDIO_TABLE[name]; if (!rec) return false;
    if (debriefed && (rec.bus === 'enemy' || rec.bus === 'weapon')) { stats.mutedDebrief = (stats.mutedDebrief || 0) + 1; return false; }
    let same = 0;
    for (const v of activeVoices) if (v.name === name) same++;
    if (same >= rec.max) { stats.skipped++; return false; }
    const variant = opts.variant !== undefined ? opts.variant : ((varCounter[name] = (varCounter[name] || 0) + 1) % rec.variants);
    const buf = bank.get(name + '#' + variant);
    if (!buf) { stats.pendingPlays++; return false; }
    if (activeVoices.length >= VOICE_MAX) {
      let idx = -1, worstPri = 99, oldest = Infinity;
      for (let i = 0; i < activeVoices.length; i++) {
        const v = activeVoices[i];
        if (v.isLoop) continue;
        if (v.pri < rec.pri && (v.pri < worstPri || (v.pri === worstPri && v.start < oldest))) { worstPri = v.pri; oldest = v.start; idx = i; }
      }
      if (idx < 0) { stats.skipped++; return false; }
      stats.stolen++;
      activeVoices[idx].stop();
      activeVoices.splice(idx, 1);
    }
    const cam = camState();
    const v = mix.play(name, ctx.currentTime + 0.001, { ...opts, variant, buf, cam: cam.pos, right: cam.right });
    if (!v) return false;
    activeVoices.push(v);
    stats.plays++;
    stats.voicesPeak = Math.max(stats.voicesPeak, activeVoices.length);
    return true;
  }
  function pruneVoices() {
    if (!ctx) return;
    const now = ctx.currentTime;
    for (let i = activeVoices.length - 1; i >= 0; i--) if (activeVoices[i].endsAt <= now) activeVoices.splice(i, 1);
  }

  // ————————————————————————————————————————————————————————————
  // spatial listener state (player eye / heading)
  // ————————————————————————————————————————————————————————————
  function camState() {
    const pl = G.modules.player;
    if (pl && pl.stub !== true && pl.eye) {
      const sy = Math.sin(pl.yaw), cy = Math.cos(pl.yaw);
      return { pos: [pl.eye[0], pl.eye[1], pl.eye[2]], right: [cy, 0, -sy], yaw: pl.yaw };
    }
    const c = R().worldCamera;
    return { pos: [c.position.x, c.position.y, c.position.z], right: [1, 0, 0], yaw: 0 };
  }

  // ————————————————————————————————————————————————————————————
  // state: interior crossfade, music intensity, visibility
  // ————————————————————————————————————————————————————————————
  let interiorK = 0, interiorTarget = 0, interiorManual = false;
  let intensity = 0.15, intensityTarget = 0.15, intensityHold = 0, intensityManual = false;
  let hidden = false, bedStarted = false, stemsStarted = false, unlocked = false;
  const loops = {};              // key -> handle
  const stemGains = {};
  let updateTime = 0;

  function setInterior(v) {
    if (v === null || v === undefined) { interiorManual = false; return interiorK; }
    interiorManual = true; interiorTarget = Math.max(0, Math.min(1, Number(v)));
    return interiorTarget;
  }
  function setIntensity(v) {
    if (v === null || v === undefined) { intensityManual = false; return intensity; }
    intensityManual = true; intensityTarget = Math.max(0.15, Math.min(1, Number(v)));
    return intensityTarget;
  }
  function duckForVisibility() {
    hidden = !!document.hidden;
    if (mix && ctx) {
      const t = ctx.currentTime;
      try { mix.masterIn.gain.setTargetAtTime(hidden ? 0.0001 : 1.0, t, 0.03); } catch (err) { /* noop */ }
    }
  }
  function unlock() {
    if (!ctx || unlocked) return;
    try {
      if (ctx.state === 'suspended' && ctx.resume) {
        const p = ctx.resume();
        // Phase 12 (iOS Safari): only latch once the context actually leaves the suspended state — a rejected or
        // still-suspended attempt is retried by the next gesture (touchend / click / pointerdown / keydown).
        if (p && typeof p.then === 'function') p.then(() => { if (ctx.state === 'running') unlocked = true; }).catch(() => {});
        else if (ctx.state === 'running') unlocked = true;
      } else if (ctx.state === 'running') unlocked = true;
    } catch (err) { /* noop */ }
  }
  if (ctx) {
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('pointerup', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });
    window.addEventListener('touchstart', unlock, { passive: true });
    window.addEventListener('touchend', unlock, { passive: true });   // Phase 12: iOS Safari unlocks reliably on gesture end
    window.addEventListener('click', unlock, { passive: true });
    document.addEventListener('visibilitychange', duckForVisibility);
  }

  // ————————————————————————————————————————————————————————————
  // continuous loops: ambience beds, spatial enemy loops, music stems
  // ————————————————————————————————————————————————————————————
  function startLoopHandle(name, gain0 = 0.0001) {
    if (!mix || !ctx) return null;
    const rec = AUDIO_TABLE[name]; if (!rec) return null;
    const buf = bank.get(name + '#0');
    if (!buf) return null;
    const v = mix.play(name, ctx.currentTime + 0.02, { buf, gainAbs: rec.peak * gain0, rng: liveRng });
    if (!v) return null;
    v.isLoop = true; // never stolen by one-shot priority steals
    activeVoices.push(v);
    return { voice: v, gain: rec.peak, panner: null, set(g, tc = 0.12) { try { v.gain.gain.setTargetAtTime(rec.peak * g, ctx.currentTime, tc); } catch (err) { /* noop */ } }, setRate(r, tc = 0.2) { try { v.source.playbackRate.setTargetAtTime(r, ctx.currentTime, tc); } catch (err) { /* noop */ } }, stop() { try { v.source.stop(); } catch (err) { /* noop */ } } };
  }
  function ensureLoop(key, name, initialGain = 0.0001) {
    if (!mix || !ctx) return null;
    if (loops[key]) return loops[key];
    if (!bank.has(name + '#0')) return null;
    const h = startLoopHandle(name, initialGain);
    if (h) loops[key] = h;
    return h;
  }

  function ensureStems() {
    if (stemsStarted || !mix || !ctx) return;
    for (const n of MUSIC_STEMS) if (!bank.has(n + '#0')) return;
    // phase-locked: all 5 sources start at the same audio-clock instant and their loop lengths are integer bars
    const t0 = ctx.currentTime + 0.08;
    for (const n of MUSIC_STEMS) {
      const buf = bank.get(n + '#0');
      const v = mix.play(n, t0, { buf, gainAbs: 0.0001, rate: 1.0, rng: liveRng });
      if (v) { v.isLoop = true; activeVoices.push(v); stemGains[n] = { voice: v, w: 0 }; }
    }
    stemsStarted = Object.keys(stemGains).length === MUSIC_STEMS.length;
  }

  function intensityWeights(i) {
    return { mus_drone: 0.62 + 0.30 * i, mus_ost: 0.10 + 0.85 * i, mus_perc: 0.05 + 0.90 * Math.pow(i, 1.35), mus_brass: 0.04 + 0.90 * Math.pow(i, 1.5), mus_motif: 0.06 + 0.88 * Math.pow(i, 1.45) };
  }

  function updateLive(dt) {
    if (!mix || !ctx) return;
    pruneVoices();
    const cam = camState();
    const pl = G.modules.player && G.modules.player.stub !== true ? G.modules.player : null;
    // interior target from the shed interiorBox probe of render
    if (!interiorManual && pl) {
      const Rm = R();
      const inside = Rm && typeof Rm.isInsideInterior === 'function' ? Rm.isInsideInterior({ x: pl.eye[0], y: pl.eye[1], z: pl.eye[2] }) : false;
      interiorTarget = inside ? 1 : 0;
    }
    interiorK += (interiorTarget - interiorK) * Math.min(1, dt * 2.4);
    if (intensityManual) { /* target set externally */ }
    else {
      if (intensityHold > 0) { intensityHold -= dt; if (intensityHold <= 0) intensityTarget = 0.15; }
    }
    intensity += (intensityTarget - intensity) * Math.min(1, dt * 1.6);
    // convolver interior crossfade
    try {
      const t = ctx.currentTime;
      mix.convOutGain.gain.setTargetAtTime(0.46 * (1 - interiorK), t, 0.08);
      mix.convInGain.gain.setTargetAtTime(0.56 * interiorK, t, 0.08);
    } catch (err) { /* noop */ }

    // ——— ambience beds ———
    const hp = pl ? pl.hp : 100;
    const rainOut = ensureLoop('rainOut', 'rain_loop', 0.3);
    const rainIn = ensureLoop('rainIn', 'rain_roof_loop', 0.0001);
    const wind = ensureLoop('wind', 'wind_loop', 0.26);
    const sea = ensureLoop('sea', 'sea_loop', 0.24);
    const shedHum = ensureLoop('shedHum', 'shed_hum_loop', 0.0001);
    const heart = ensureLoop('heart', 'heartbeat_loop', 0.0001);
    const pulse = ensureLoop('pulse', 'pulse_hum_loop', 0.16);
    if (rainOut) rainOut.set(0.30 * (1 - 0.55 * interiorK));
    if (rainIn) rainIn.set(0.34 * interiorK + 0.0006);
    if (wind) wind.set(0.24 * (1 - 0.25 * interiorK));
    if (sea) sea.set(0.24 * (1 - 0.6 * interiorK));
    if (shedHum) shedHum.set(0.26 * interiorK + 0.0006);
    // heartbeat fades in below 30 HP, pitch rises as HP drops
    if (heart) {
      const low = Math.max(0, Math.min(1, (30 - hp) / 30));
      heart.set(0.55 * low + 0.0006, 0.25);
      heart.setRate(1 + 0.7 * (1 - hp / 30), 0.2);
    }
    if (pulse) {
      const dx = cam.pos[0] + 24, dy = cam.pos[1] - 3.2, dz = cam.pos[2] + 18;
      const d = Math.hypot(dx, dy, dz);
      pulse.set(0.20 * (1 / (1 + Math.pow(d / 7, 1.5))) + 0.0006);
    }
    // ——— spatial enemy loops (nearest wasp rotors / nearest hound servo) ———
    const en = G.modules.enemies;
    let nearW = null, nearH = null, dW = 1e9, dH = 1e9;
    if (en && en.stub !== true && en.list) {
      for (const e of en.list) {
        if (!e.alive || e.state !== 'active') continue;
        const dx = e.pos[0] - cam.pos[0], dy = e.pos[1] - cam.pos[1], dz = e.pos[2] - cam.pos[2];
        const d = Math.hypot(dx, dy, dz);
        if (e.kind === 'wasp' && d < dW) { dW = d; nearW = e; }
        if (e.kind === 'hound' && d < dH) { dH = d; nearH = e; }
      }
    }
    const rotor = ensureLoop('rotor', 'wasp_rotor_loop', 0.0001);
    if (rotor) {
      if (nearW && !debriefed) { const att = 1 / (1 + Math.pow(dW / 10, 1.4)); rotor.set(0.6 * att + 0.0006); rotor.setRate(0.9 + 0.35 * Math.min(1, Math.hypot(nearW.vel[0], nearW.vel[2]) / 7)); }
      else rotor.set(0.0006);
    }
    const servo = ensureLoop('servo', 'hound_servo_loop', 0.0001);
    if (servo) {
      if (nearH && !debriefed) { const att = 1 / (1 + Math.pow(dH / 8, 1.4)); servo.set(0.55 * att * (0.5 + 0.5 * Math.min(1, nearH.speed / 5)) + 0.0006); }
      else servo.set(0.0006);
    }
    // ——— music stems ———
    ensureStems();
    if (stemsStarted) {
      const w = intensityWeights(intensity);
      for (const n of MUSIC_STEMS) {
        const s = stemGains[n]; if (!s) continue;
        const target = 0.42 * w[n];
        s.w += (target - s.w) * Math.min(1, dt * 2.0);
        try { s.voice.gain.gain.setTargetAtTime(Math.max(0.0002, s.w), ctx.currentTime, 0.12); } catch (err) { /* noop */ }
      }
    }
  }

  // ————————————————————————————————————————————————————————————
  // event routing → sounds
  // ————————————————————————————————————————————————————————————
  function soundsFor(type, p, ik = interiorK) {
    const out = [];
    const push = (name, gain, pos) => { if (AUDIO_TABLE[name]) out.push({ name, opts: { gain, pos } }); };
    const pos = p && (p.pos || p.point || p.origin) ? (p.pos || p.point || p.origin) : null;
    switch (type) {
      case 'weapon:fire':
        out.push({ name: 'rifle_shot', opts: { gain: 0.92 } });
        out.push({ name: ik >= 0.5 ? 'rifle_tail_in' : 'rifle_tail_out', opts: { gain: 0.72 } });
        break;
      case 'weapon:dry': push('rifle_dry', 1, null); break;
      case 'weapon:reload':
        if (p.phase === 'magout') push('mag_release', 1);
        else if (p.phase === 'magin') push('mag_in', 1);
        else if (p.phase === 'bolt') push('bolt_rack', 1);
        break;
      case 'weapon:melee': push(p && p.hit ? 'melee_hit' : 'melee_swing', 1); break;
      case 'shell:bounce': push('shell_bounce', 0.8, p && p.pos ? p.pos : null); break;
      case 'impact': {
        const s = String((p && p.surface) || 'concrete');
        if (s === 'metal' || s === 'enemy') push('impact_metal', 1.0, p.point);
        else if (s === 'armor') push('impact_armor', 1.0, p.point);
        else if (s === 'crit') push('impact_crit', 1.0, p.point);
        else if (s === 'puddle' || s === 'water') push('impact_water', 1.0, p.point);
        else if (s === 'glass') push('impact_glass', 1.0, p.point);
        else if (s === 'wood' || s === 'pallet' || s === 'crate_wood') push('impact_wood', 1.0, p.point);
        else push('impact_concrete', 1.0, p.point);
        break;
      }
      case 'player:step': {
        const s = String((p && p.surface) || 'ground');
        if (p && p.puddle) push('step_puddle', 1);
        else if (s === 'metal') push('step_metal_deck', 1);
        else if (s === 'shed_floor') push('step_epoxy', 1);
        else if (s === 'ground') push('step_wet_concrete', 1);
        else push('step_asphalt', 1);
        break;
      }
      case 'player:jump': push('player_jump', 1); break;
      case 'player:land': push('player_land', p && p.speed > 5 ? 1 : 0.7); break;
      case 'player:hit': push('player_hit', 1); if (p && p.from === 'water') push('impact_water', 0.9); break;
      case 'player:dead': push('player_down', 1); break;
      case 'player:hitEnemy': push(p && p.crit ? 'hitmarker_crit' : 'hitmarker', 1); if (p && p.killed) push('kill_confirm', 1); break;
      case 'enemy:telegraph': {
        const k = (p && (p.kind || p.type)) || 'wasp';
        push(k === 'hound' || (p && p.type === 'hound_lunge') ? 'hound_telegraph' : k === 'sentry' ? 'sentry_telegraph' : 'wasp_telegraph', 1);
        break;
      }
      case 'enemy:fire': {
        const k = (p && p.type) || 'wasp';
        push(k === 'hound' ? 'hound_shot' : k === 'sentry' ? 'sentry_shot' : 'wasp_shot', 1, p && p.origin ? p.origin : null);
        if (p && p.dir) push('bolt_flyby', 0.5, p.origin);
        break;
      }
      case 'enemy:melee': push('hound_bite', 1, null); break;
      case 'enemy:step': push('hound_step', 0.9, p && p.pos ? p.pos : null); break;
      case 'enemy:alert': push('enemy_alert', 0.9, pos); break;
      case 'enemy:spawn': push('enemy_alert', 0.5, pos); break;
      case 'enemy:hit': push(p && p.crit ? 'impact_crit' : 'impact_armor', 0.85, p && p.point ? p.point : null); break;
      case 'enemy:killed': {
        const k = (p && p.type) || 'wasp';
        push(k === 'hound' ? 'hound_die' : k === 'sentry' ? 'sentry_die' : 'wasp_die', 1, pos);
        break;
      }
      case 'explosion': push(p && p.radius >= 2.2 ? 'explosion_large' : 'explosion_small', 1, pos); break;
      case 'thunder':
        if (p && p.near) { push('thunder_near', 1); push('thunder_far', 0.5); } else push('thunder_far', 0.85);
        break;
      case 'radio:line': push('radio_in', 1); break;
      case 'objective:done': push('objective_sting', 1); break;
      case 'extraction:reached': push('extraction_horn', 1); push('boat_engine_loop', 0.55); break;
      case 'ui:click': push('ui_click', 1); break;
      case 'ui:hover': push('ui_hover', 1); break;
      default: break;
    }
    return out;
  }

  function boostIntensity(v, holdSec) {
    if (intensityManual) return;
    if (v >= intensityTarget) { intensityTarget = v; intensityHold = Math.max(intensityHold, holdSec); }
  }
  function onEvent(type, payload) {
    // intensity shaping happens even before the context is unlocked
    if (type === 'weapon:fire') boostIntensity(1.0, 4.5);
    else if (type === 'enemy:telegraph' || type === 'enemy:fire' || type === 'enemy:melee' || type === 'explosion' || type === 'player:hit') boostIntensity(1.0, 5.0);
    else if (type === 'enemy:alert' || type === 'enemy:killed' || type === 'player:hitEnemy' || type === 'thunder') boostIntensity(0.6, 3.5);
    else if (type === 'extraction:reached' || type === 'objective:done') boostIntensity(0.6, 4.0);
    if (!mix) return;
    for (const s of soundsFor(type, payload, interiorK)) livePlay(s.name, s.opts);
  }
  const EVENTS_SUBSCRIBED = ['weapon:fire', 'weapon:dry', 'weapon:reload', 'weapon:melee', 'shell:bounce', 'impact', 'player:step', 'player:jump', 'player:land', 'player:hit', 'player:dead', 'player:hitEnemy', 'enemy:telegraph', 'enemy:fire', 'enemy:melee', 'enemy:step', 'enemy:alert', 'enemy:spawn', 'enemy:hit', 'enemy:killed', 'explosion', 'thunder', 'radio:line', 'objective:done', 'extraction:reached', 'ui:click', 'ui:hover'];
  for (const t of EVENTS_SUBSCRIBED) G.events.on(t, (payload) => onEvent(t, payload || {}));

  // ————————————————————————————————————————————————————————————
  // per-frame update: lazy 6 ms synthesis slices + live mix automations
  // ————————————————————————————————————————————————————————————
  function update(dt) {
    updateTime += dt;
    pumpSlices(2);
    if (mix && ctx) updateLive(dt);
  }

  // ————————————————————————————————————————————————————————————
  // mandatory offline acoustic self-test (OfflineAudioContext, 10 s scripted firefight)
  // ————————————————————————————————————————————————————————————
  async function selfTest(opts = {}) {
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OAC) return { ok: false, error: 'OfflineAudioContext unavailable' };
    const sr = opts.sr || SR;
    const seconds = 10;
    const off = new OAC(2, sr * seconds, sr);
    const getOffBuf = (name, variant = 0) => {
      const rec = AUDIO_TABLE[name];
      const v = ((variant % rec.variants) + rec.variants) % rec.variants;
      const res = synthSync(name, v, sr);
      const buf = off.createBuffer(res.ch.length, res.ch[0].length, res.sr);
      for (let c = 0; c < res.ch.length; c++) buf.getChannelData(c).set(res.ch[c]);
      return buf;
    };
    const omix = createMix(off, getOffBuf('ir_outdoor', 0), getOffBuf('ir_shed', 0));
    // phase-locked scripted interior switch at t = 5.5 s
    const interiorAt = (t) => (t >= 5.5 ? 1 : 0);
    try {
      omix.convOutGain.gain.setValueAtTime(0.46, 0); omix.convOutGain.gain.setTargetAtTime(0.0, 5.5, 0.3);
      omix.convInGain.gain.setValueAtTime(0.0, 0); omix.convInGain.gain.setTargetAtTime(0.56, 5.5, 0.3);
    } catch (err) { /* noop */ }
    const rf = mulberry32(0xC0FFEE);
    const orng = () => rf();
    let scheduled = 0;
    // ambience + phase-locked music bed (whole 10 s)
    const bed = [['rain_loop', 0.30], ['wind_loop', 0.26], ['sea_loop', 0.26], ['plate'], ['mus_drone', 0.16], ['mus_ost', 0.12], ['mus_perc', 0.10], ['mus_brass', 0.08], ['mus_motif', 0.08]];
    for (const [name, g] of bed) {
      if (name === 'plate') continue;
      const rec = AUDIO_TABLE[name]; if (!rec) continue;
      const buf = getOffBuf(name, 0);
      const v = omix.play(name, 0.02, { buf, gain: g, rng: orng });
      if (v) { try { v.source.loop = true; } catch (err) { /* noop */ } v.source.stop(seconds - 0.02); scheduled++; }
    }
    // 10 s scripted combat sequence (events routed through the same soundsFor table)
    const script = [
      [0.35, 'player:step', { surface: 'ground', puddle: true, speed: 5 }],
      [0.70, 'enemy:spawn', { type: 'wasp', pos: [-6, 4, -8] }],
      [1.00, 'enemy:telegraph', { type: 'wasp', kind: 'wasp', dur: 0.6 }],
      [1.35, 'weapon:fire', {}],
      [1.65, 'enemy:fire', { type: 'wasp', origin: [-6, 4, -8], dir: [0, 0, -1] }],
      [1.85, 'impact', { surface: 'metal', point: [-1, 1.2, 2] }],
      [2.15, 'weapon:fire', {}],
      [2.55, 'impact', { surface: 'concrete', point: [1, 0.8, 3] }],
      [2.85, 'player:hit', { dmg: 7, from: 'bolt_wasp' }],
      [3.10, 'weapon:reload', { phase: 'magout' }],
      [3.45, 'weapon:reload', { phase: 'magin' }],
      [3.75, 'weapon:reload', { phase: 'bolt' }],
      [4.00, 'enemy:alert', { pos: [8, 0, 6] }],
      [4.25, 'weapon:fire', {}],
      [4.50, 'impact', { surface: 'crit', point: [4, 1.4, 1] }],
      [4.80, 'player:hitEnemy', { crit: true, killed: true }],
      [5.10, 'enemy:killed', { type: 'wasp', pos: [-6, 0.3, -8] }],
      [5.45, 'thunder', { near: true }],
      [5.85, 'weapon:fire', {}],
      [6.15, 'impact', { surface: 'water', point: [0, 0.05, 4] }],
      [6.45, 'player:step', { surface: 'shed_floor', puddle: false, speed: 4 }],
      [6.80, 'enemy:telegraph', { type: 'hound', kind: 'hound', dur: 0.45 }],
      [7.20, 'enemy:fire', { type: 'hound', origin: [5, 0.8, -2], dir: [0, 0, -1] }],
      [7.55, 'weapon:fire', {}],
      [7.85, 'impact', { surface: 'armor', point: [5, 0.9, -2] }],
      [8.10, 'player:step', { surface: 'metal', puddle: false, speed: 5 }],
      [8.40, 'explosion', { pos: [3, 0.4, -3], radius: 2.6 }],
      [8.80, 'enemy:killed', { type: 'hound', pos: [3, 0.3, -3] }],
      [9.10, 'weapon:fire', {}],
      [9.45, 'shell:bounce', { pos: [1, 0.02, 2], surface: 'ground' }],
      [9.70, 'thunder', { near: false }],
    ];
    for (const [t, type, payload] of script) {
      for (const s of soundsFor(type, payload, interiorAt(t))) {
        const rec = AUDIO_TABLE[s.name]; if (!rec) continue;
        const buf = getOffBuf(s.name, Math.floor(rng() * rec.variants));
        const o = { buf, gain: s.opts.gain !== undefined ? s.opts.gain : 1, rng: orng, pos: s.opts.pos || null, cam: [0, 1.7, 0], right: [1, 0, 0] };
        const v = omix.play(s.name, t, o);
        if (v) scheduled++;
      }
    }
    const rendered = await off.startRendering();
    // ——— analysis ———
    const L = rendered.getChannelData(0), Rr = rendered.getChannelData(1);
    let nanCount = 0, clipCount = 0, peak = 0;
    const N = L.length;
    for (let i = 0; i < N; i++) {
      const a = L[i], b = Rr[i];
      if (a !== a || b !== b) { nanCount++; continue; }
      const m = Math.max(Math.abs(a), Math.abs(b));
      if (m > peak) peak = m;
      if (m >= 0.99) clipCount++;
    }
    const bucket = Math.floor(sr * 0.5);
    const buckets = Math.floor(N / bucket);
    const rmsDb = [];
    let active = 0, minA = 0, maxA = -120, clipped = 0;
    for (let b = 0; b < buckets; b++) {
      let s = 0;
      for (let i = b * bucket; i < (b + 1) * bucket; i++) { const a = L[i], c = Rr[i]; s += (a * a + c * c) * 0.5; }
      const rms = Math.sqrt(s / bucket);
      const db = rms > 1e-7 ? 20 * Math.log10(rms) : -120;
      rmsDb.push(+db.toFixed(2));
      if (db > -70) {
        active++;
        if (db < minA) minA = db;
        if (db > maxA) maxA = db;
        if (db <= -35 || db >= -6) clipped++;
      }
    }
    const rmsActive = active >= 14 && clipped === 0;
    // loop seam continuity on generated loop buffers
    let loopSeams = 0;
    for (const name of AUDIO_NAMES) {
      const rec = AUDIO_TABLE[name];
      if (!rec.loop) continue;
      const res = synthSync(name, 0, sr);
      for (const c of res.ch) { const d = Math.abs(c[0] - c[c.length - 1]); if (d > loopSeams) loopSeams = d; }
    }
    const ok = nanCount === 0 && clipCount === 0 && peak < 0.99 && rmsActive && scheduled > 20;
    return {
      ok, sr, seconds, scheduled,
      nanCount, clipCount, peak: +peak.toFixed(4),
      activeBuckets: active, totalBuckets: buckets,
      minActiveDb: +minA.toFixed(2), maxActiveDb: +maxA.toFixed(2),
      rmsDb,
      rmsWindowDb: [-35, -6], clipLimit: 0.99,
      loopSeams: +loopSeams.toFixed(4),
      recipes: AUDIO_NAMES.length, bootRecipes: bootNames.length, bootBuffers: stats.bootBuffers, totalPlanned,
    };
  }

  // ————————————————————————————————————————————————————————————
  // Phase 11 acoustic fingerprint helper (verify): peak / RMS / autocorrelation spectral centroid / high- & low-band
  // energy ratios / zero-crossing rate / attack crest of a synthesized recipe variant (no AudioContext needed).
  // ————————————————————————————————————————————————————————————
  function spectralStats(name, variant = 0) {
    const rec = AUDIO_TABLE[name];
    if (!rec) return null;
    const v = ((variant % rec.variants) + rec.variants) % rec.variants;
    const res = synthSync(name, v, SR);
    const ch = res.ch[0];
    const n = ch.length;
    const mk = (type, f, q) => {
      const w0 = 2 * Math.PI * Math.min(f, SR * 0.45) / SR, cs = Math.cos(w0), alpha = Math.sin(w0) / (2 * q);
      const a0 = 1 + alpha;
      if (type === 'hp') return [(1 + cs) / 2 / a0, -(1 + cs) / a0, (1 + cs) / 2 / a0, -2 * cs / a0, (1 - alpha) / a0];
      return [(1 - cs) / 2 / a0, (1 - cs) / a0, (1 - cs) / 2 / a0, -2 * cs / a0, (1 - alpha) / a0];
    };
    const hp = mk('hp', 2000, 0.707), lp = mk('lp', 450, 0.707);
    let e = 0, eDiff = 0, corr = 0, peak = 0, zc = 0, eHi = 0, eLo = 0;
    let hx1 = 0, hx2 = 0, hy1 = 0, hy2 = 0, lx1 = 0, lx2 = 0, ly1 = 0, ly2 = 0;
    for (let i = 0; i < n; i++) {
      const x = ch[i], a = Math.abs(x);
      if (a > peak) peak = a;
      e += x * x;
      if (i > 0) { const d = x - ch[i - 1]; eDiff += d * d; corr += x * ch[i - 1]; if ((x >= 0) !== (ch[i - 1] >= 0)) zc++; }
      const h = hp[0] * x + hp[1] * hx1 + hp[2] * hx2 - hp[3] * hy1 - hp[4] * hy2; hx2 = hx1; hx1 = x; hy2 = hy1; hy1 = h; eHi += h * h;
      const l = lp[0] * x + lp[1] * lx1 + lp[2] * lx2 - lp[3] * ly1 - lp[4] * ly2; lx2 = lx1; lx1 = x; ly2 = ly1; ly1 = l; eLo += l * l;
    }
    const c1 = e > 0 ? Math.min(0.9999, Math.max(-0.9999, corr / e)) : 0;
    const centroid = Math.acos(c1) * SR / (2 * Math.PI);
    const centroidDiff = e > 0 ? Math.acos(Math.min(1, Math.max(-1, 1 - eDiff / (2 * e)))) * SR / (2 * Math.PI) : 0;
    let e0 = 0; const n60 = Math.min(n, Math.floor(0.06 * SR));
    for (let i = 0; i < n60; i++) e0 += ch[i] * ch[i];
    // energy-envelope timings (Phase 11b): t50 / t90 = seconds to accumulate 50% / 90% of total energy;
    // tailAfter75 = fraction of total energy arriving after 75 ms (metal ricochet proof: ultra-short).
    let t50 = n / SR, t90 = n / SR, f50 = false, f90 = false, cum = 0;
    for (let i = 0; i < n; i++) { cum += ch[i] * ch[i]; const tt = i / SR; if (!f50 && cum >= 0.5 * e) { t50 = tt; f50 = true; } if (!f90 && cum >= 0.9 * e) { t90 = tt; f90 = true; break; } }
    const n75 = Math.min(n, Math.floor(0.075 * SR)); let e75 = 0;
    for (let i = 0; i < n75; i++) e75 += ch[i] * ch[i];
    const tailAfter75 = +(1 - e75 / Math.max(1e-12, e)).toFixed(4);
    return {
      name, variant: v, sr: SR, dur: +(n / SR).toFixed(3), envelopePeak: rec.peak,
      t50: +t50.toFixed(4), t90: +t90.toFixed(4), tailAfter75,
      peak: +peak.toFixed(4), rms: +Math.sqrt(e / n).toFixed(4),
      centroid: +centroid.toFixed(1), centroidDiff: +centroidDiff.toFixed(1),
      hiRatio: +(eHi / Math.max(1e-12, e)).toFixed(4), loRatio: +(eLo / Math.max(1e-12, e)).toFixed(4),
      zcr: +(zc / (n / SR) / 2).toFixed(1),
      attackCrest: +(peak / Math.max(1e-9, Math.sqrt(e0 / n60))).toFixed(2),
      attackRms60: +Math.sqrt(e0 / n60).toFixed(4),
    };
  }

  // ————————————————————————————————————————————————————————————
  // public API
  // ————————————————————————————————————————————————————————————
  function statsApi() {
    return {
      implemented: true, ctxState: ctx ? ctx.state : 'none', sampleRate: SR,
      recipes: AUDIO_NAMES.length, bootRecipes: bootNames.length, bootBuffers: stats.bootBuffers,
      irBuffers: stats.irBuffers, bootMs: stats.bootMs,
      totalPlanned, generated: stats.generated, lazyBuffers: stats.lazyBuffers,
      pending: pendingCount(), slices: stats.slices, sliceMs: +stats.sliceMs.toFixed(2), maxSliceMs: stats.maxSliceMs,
      plays: stats.plays, skipped: stats.skipped, stolen: stats.stolen, pendingPlays: stats.pendingPlays,
      voicesActive: activeVoices.length, voicesPeak: stats.voicesPeak, poolSize: VOICE_MAX,
      interior: +interiorK.toFixed(3), interiorTarget: +interiorTarget.toFixed(2),
      intensity: +intensity.toFixed(3), intensityTarget: +intensityTarget.toFixed(2),
      musicStarted: stemsStarted, stems: Object.keys(stemGains),
      loops: Object.keys(loops),
      debrief: debriefed, mutedDebrief: stats.mutedDebrief || 0,
      busTargets: { weapon: busTarget.weapon, enemy: busTarget.enemy, player: busTarget.player, ui: busTarget.ui, amb: busTarget.amb, music: busTarget.music },
      busBase: { ...BUS_BASE },
    };
  }
  function forceAll() { let guard = 0; while (pendingCount() > 0 && guard++ < 100000) pumpSlices(200); return stats.generated; }

  return {
    stub: false, implemented: true, phase: 6,
    update, selfTest, stats: statsApi, getDebug: statsApi, spectralStats,
    setInterior, setIntensity, forceAll, pumpSlices,
    play: livePlay, soundsFor,
    get ctx() { return ctx; },
  };
}
