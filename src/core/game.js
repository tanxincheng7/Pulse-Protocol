// game — Phase 7: full mission FSM & director.
//   boot → title → intro (6 s flythrough prefix → playerStart) → roam (S-1 → B-2 → J-3 order lock + hold-E sever
//   with interrupt grace + defense waves) → extraction (skiff docks in 6 s, hold E 1.5 s to board + W-X) → debrief
//   overlays: dead (2.5 s respawn at the region checkpoint, wave reset), paused, endless (?mode=endless or title).
// All cross-module effects go through the Event Bus (game:state / objective:progress / objective:done / objective:all /
// extraction:reached / radio:line). Level visuals, audio and the HUD all react to those events.

import { FLOW_CONFIG } from './tables/flow-config.js';
import { ENEMY_TUNE } from './tables/enemy-tune.js';

export const implemented = true;
export const phase = 7;

const SMOOTH = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * t * (t * (t * 6 - 15) + 10));
const CLAMP01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const LERP = (a, b, t) => a + (b - a) * t;

export function create(G) {
  const T = G.THREE;
  const CFG = FLOW_CONFIG;
  const OBJ = CFG.mission.objectives;
  const ORDER = CFG.mission.order;
  const START = CFG.flow.playerStart;
  const CHECKPOINTS = CFG.flow.checkpoints;
  const EXTRACT_POS = OBJ.extract.pos;
  const SEVER_GRACE = CFG.flow.sever.interruptGraceSec;
  const DEATH_RESPAWN = CFG.flow.deathRespawnSec;
  const EXTRACT_ARRIVE = CFG.flow.extractionBoat.arriveSec;
  const ENDLESS = ENEMY_TUNE.scaling.endless; // { baseBudget 6, perWave 0.85, maxBudget 26, waveGapSec 8, tokens [2,3] }

  const M = () => G.modules;
  const R = () => M().render;
  const PL = () => M().player;
  const INP = () => M().input;
  const EN = () => M().enemies;

  // ——— flythrough curves (title backdrop + intro prefix + reused by bench) ———
  const wps = CFG.flythrough.waypoints;
  const posCurve = new T.CatmullRomCurve3(wps.map((w) => new T.Vector3(w[0], w[1], w[2])), true, 'centripetal', 0.5);
  const tgtCurve = new T.CatmullRomCurve3(wps.map((w) => new T.Vector3(w[3], w[4], w[5])), true, 'centripetal', 0.5);
  const _p = new T.Vector3(), _t3 = new T.Vector3(), _pa = new T.Vector3(), _ta = new T.Vector3();

  // ——— FSM state ———
  const benchMode = !!G.flags.bench;
  const wantAmbient = !G.flags.shot || G.params.ambient === '1';
  let mode = G.params.mode === 'endless' ? 'endless' : 'campaign';
  let state = 'boot';
  let prevState = 'roam';
  let stateT = 0;
  let missionT = 0;
  let deathT = 0;
  let deathCause = '';
  let introT = 0, introLen = 6.0, introLock = 5.15;
  let titleT = 0;
  let tickT = 0;
  let deaths = 0, kills = 0;
  const killsBy = { wasp: 0, hound: 0, sentry: 0 };
  let deathsAtStart = 0;
  let ambientArmedNow = false;
  let tokensNow = 1;
  let restartCount = 0;
  let radioCount = 0;
  const done = new Set();
  const startedWaves = new Set();
  let wave = null;
  let hold = { id: null, t: 0, grace: 0, interrupted: false };
  let extraction = { active: false, arrived: false, t: 0, boardStarted: false };
  let endless = { wave: 0, waveActive: false, waveT: 0, interT: 2.2, gap: ENDLESS.waveGapSec, spawned: 0 };
  let result = null;
  let progressThrottle = 0;
  let lastRadio = null;

  // HUD snapshot (mutated in place every frame; ui reads G.modules.game.hud)
  const hud = {
    state: 'boot', mode: 'campaign', paused: false, time: 0, elapsed: 0,
    objective: { visible: false, id: '', text: '', short: '', dist: 0, locked: false, status: 'idle', t: 0, hold: 0 },
    prompt: { visible: false, kind: 'none', key: 'E', text: '', sub: '', ring: 0 },
    wave: { label: '', index: 0, active: false, enemies: 0, kills: 0 },
    extraction: { active: false, arrived: false, eta: 0 },
    dead: { active: false, countdown: 0, cause: '' },
    endless: { wave: 0, inter: 0, active: false },
    intro: { active: false, t: 0, len: 0 },
  };

  // ————————————————————————————————————————————————————————————
  // helpers
  // ————————————————————————————————————————————————————————————
  function radio(id) {
    const line = CFG.flow.radio[id];
    if (!line) return;
    radioCount++;
    lastRadio = { id, speaker: line.speaker, text: line.text, t: G.time.t };
    G.events.emit('radio:line', { id, speaker: line.speaker, text: line.text });
  }
  function setTokenMax(n) {
    const k = Math.max(1, n | 0);
    if (k === tokensNow) return;
    tokensNow = k;
    const en = EN();
    if (en && !en.stub && en.setTokenMax) en.setTokenMax(k);
  }
  function armAmbient(on) {
    ambientArmedNow = !!on;
    const en = EN();
    if (en && !en.stub && en.armAmbient) en.armAmbient(!!on);
  }
  function setSuppressed(v) { const inp = INP(); if (inp && inp.setSuppressed) inp.setSuppressed(v); }
  function emitState(from, to, extra) {
    G.events.emit('game:state', Object.assign({ from, to }, extra || {}));
  }
  function setState(to, extra) {
    if (state === to && !(extra && extra.reset)) return;
    const from = state;
    state = to;
    stateT = 0;
    emitState(from, to, extra || {});
  }
  function currentObjectiveId() {
    if (mode !== 'campaign') return null;
    if (state === 'extraction' || state === 'debrief') return 'extract';
    for (const id of ORDER) if (!done.has(id)) return id;
    return null;
  }
  // strict order lock: S-1 → B-2 → J-3 (each waits for its predecessors)
  function isLocked(id) {
    if (id === 'relay_b') return !done.has('relay_s');
    if (id === 'relay_j') return !(done.has('relay_s') && done.has('relay_b'));
    return false;
  }
  function lockPrereqText(id) {
    if (id === 'relay_b') return '需先切断 S-1 高台变电区节点';
    if (id === 'relay_j') return '需先切断 S-1 与 B-2';
    return '';
  }
  function playerWithin(pos, radius) {
    const pl = PL();
    if (!pl || pl.dead) return false;
    const dx = pl.pos[0] - pos[0], dz = pl.pos[2] - pos[2], dy = pl.pos[1] - pos[1];
    return Math.hypot(dx, dz) <= radius && Math.abs(dy) <= 2.2;
  }
  function distTo(pos) {
    const pl = PL();
    if (!pl) return 0;
    return Math.hypot(pl.pos[0] - pos[0], pl.pos[2] - pos[2]);
  }
  function resetHold() { hold.id = null; hold.t = 0; hold.grace = 0; hold.interrupted = false; }

  // ————————————————————————————————————————————————————————————
  // camera: title backdrop (live storm harbor) & 6 s intro flythrough prefix
  // ————————————————————————————————————————————————————————————
  function applyTitleCamera() {
    const u = 0.008 + 0.034 * (0.5 - 0.5 * Math.cos(titleT * 0.085));
    posCurve.getPointAt(u, _p);
    tgtCurve.getPointAt(u, _t3);
    _p.y += Math.sin(titleT * 0.45) * 0.10;
    _p.x += Math.sin(titleT * 0.31) * 0.35;
    R().setFlyCamera(_p, _t3);
  }
  function applyIntroCamera() {
    const t = introT;
    const uEnd = 0.2; // 6 s of the 30 s loop
    const u = Math.max(0, Math.min(uEnd, (t / introLock) * uEnd));
    posCurve.getPointAt(u, _pa);
    tgtCurve.getPointAt(u, _ta);
    if (t <= introLock) {
      R().setFlyCamera(_pa, _ta);
      return;
    }
    // final 0.85 s: glide from the flythrough pose onto the player eye at playerStart facing north
    const s = SMOOTH(CLAMP01((t - introLock) / (introLen - introLock)));
    const pl = PL();
    const eye = pl ? [pl.eye[0], pl.eye[1], pl.eye[2]] : [START.pos[0], START.pos[1] + CFG.player.eyeHeight, START.pos[2]];
    _p.set(LERP(_pa.x, eye[0], s), LERP(_pa.y, eye[1], s), LERP(_pa.z, eye[2], s));
    _t3.set(LERP(_ta.x, eye[0], s), LERP(_ta.y, eye[1] - 0.15, s), LERP(_ta.z, eye[2] - 24, s));
    R().setFlyCamera(_p, _t3);
  }

  // ————————————————————————————————————————————————————————————
  // waves director
  // ————————————————————————————————————————————————————————————
  function spawnEntry(type, count, at) {
    const en = EN();
    if (!en || en.stub) return;
    for (let i = 0; i < count; i++) {
      if (type === 'sentry') {
        const key = at || 'c3';
        const pos = CFG.world.spawns.sentries[key];
        if (!pos) continue;
        const tag = 'sentry_' + key;
        if (!en.list.some((e) => e.alive && e.tag === tag)) en.spawn('sentry', { pos: pos.slice(), tag, yaw: 0.4 });
      } else {
        const c = en.pickSpawn ? en.pickSpawn(type) : null;
        if (c) en.spawn(type, { pos: c.pos.slice(), tag: c.id, yaw: type === 'hound' ? (i * 2.1 + 0.3) : 0 });
        else {
          const cand = type === 'wasp' ? Object.values(CFG.world.spawns.air) : Object.values(CFG.world.spawns.ground);
          en.spawn(type, { pos: cand[i % cand.length].slice(), yaw: 0 });
        }
      }
    }
  }
  function startWave(stage, entries, tokenMax) {
    wave = { stage, t: 0, active: true, tokenMax: tokenMax || CFG.waves.maxTokensByStage[stage] || 2, entries: entries.map((e) => ({ t: e.t, type: e.type, count: e.count, at: e.at || null, emitted: 0 })) };
    tokensNow = -1;
    setTokenMax(wave.tokenMax);
  }
  function updateWave(dt) {
    if (!wave || !wave.active) return;
    wave.t += dt;
    let pending = false;
    for (const e of wave.entries) {
      if (e.emitted >= e.count) continue;
      pending = true;
      if (wave.t >= e.t) { spawnEntry(e.type, e.count - e.emitted, e.at); e.emitted = e.count; }
    }
    if (!pending) wave.active = false;
  }
  function startSeverWave(id) {
    if (startedWaves.has(id)) return;
    startedWaves.add(id);
    const def = CFG.waves.sever[id];
    if (def) startWave(id, def);
  }

  // ————————————————————————————————————————————————————————————
  // objective hold logic (interrupt-safe)
  // ————————————————————————————————————————————————————————————
  function emitProgress(id, t, dur, extra) {
    G.events.emit('objective:progress', Object.assign({ id, t: +t.toFixed(3), hold: dur, frac: dur > 0 ? +Math.min(1, t / dur).toFixed(3) : 0 }, extra || {}));
  }
  function updateHoldLogic(dt) {
    let target = null;
    if (state === 'roam' && mode === 'campaign') {
      const cur = currentObjectiveId();
      // whatever pending relay the player is physically standing at (locked ones show the protocol-lock prompt)
      let near = null;
      for (const id of ORDER) { if (!done.has(id) && playerWithin(OBJ[id].pos, OBJ[id].useRadius)) { near = id; break; } }
      const id = near || cur;
      if (id && id !== 'extract' && !done.has(id)) {
        target = { id, pos: OBJ[id].pos, radius: OBJ[id].useRadius, dur: OBJ[id].severSec, locked: isLocked(id), label: OBJ[id].name, short: OBJ[id].short };
      }
    } else if (state === 'extraction' && extraction.arrived) {
      target = { id: 'extract', pos: EXTRACT_POS, radius: OBJ.extract.useRadius, dur: OBJ.extract.holdSec, locked: false, label: OBJ.extract.name, short: OBJ.extract.short };
    }
    const inp = INP() && INP().state ? INP().state : null;
    const eHeld = !!(inp && inp.interact && !inp.paused);
    progressThrottle = Math.max(0, progressThrottle - dt);
    const o = hud.objective, pr = hud.prompt;
    o.visible = false; pr.visible = false; pr.kind = 'none'; pr.ring = 0;

    if (!target) {
      if (hold.id) resetHold();
      return;
    }
    const d = distTo(target.pos);
    const inRange = playerWithin(target.pos, target.radius);
    const cond = !target.locked && inRange && eHeld && !(PL() && PL().dead);

    if (target.locked) {
      if (hold.id) resetHold();
      o.visible = true; o.id = target.id; o.text = target.label; o.short = target.short; o.dist = d; o.locked = true; o.status = 'locked'; o.t = 0; o.hold = target.dur;
      if (inRange) {
        o.locked = true;
        pr.visible = true; pr.kind = 'locked'; pr.key = 'E';
        pr.text = '协议锁定 · ' + target.short;
        pr.sub = lockPrereqText(target.id);
      }
      return;
    }

    if (cond) {
      if (hold.id !== target.id) { resetHold(); hold.id = target.id; }
      if (!hold.interrupted) {
        hold.grace = 0;
        if (hold.t === 0 && target.id !== 'extract') startSeverWave(target.id);
        if (hold.t === 0 && target.id === 'extract' && !extraction.boardStarted) { extraction.boardStarted = true; startWave('extraction', CFG.waves.extraction); }
        hold.t = Math.min(target.dur, hold.t + dt);
        if (progressThrottle <= 0) { progressThrottle = 0.08; emitProgress(target.id, hold.t, target.dur, { state: 'holding' }); }
        if (hold.t >= target.dur) { completeObjective(target); return; }
      }
    } else if (hold.id === target.id && (hold.t > 0 || hold.interrupted)) {
      if (!hold.interrupted) {
        hold.grace += dt;
        if (hold.grace > SEVER_GRACE) {
          hold.interrupted = true;
          emitProgress(target.id, hold.t, target.dur, { state: 'interrupted' });
        }
      } else {
        hold.t = Math.max(0, hold.t - dt * 12);
        if (progressThrottle <= 0) { progressThrottle = 0.1; emitProgress(target.id, hold.t, target.dur, { state: 'decay' }); }
        if (hold.t <= 0) { resetHold(); return; }
      }
    }

    // ——— HUD snapshot ———
    o.visible = true; o.id = target.id; o.text = target.label; o.short = target.short; o.dist = d; o.locked = false;
    o.t = hold.id === target.id ? hold.t : 0; o.hold = target.dur;
    o.status = hold.id === target.id && hold.t > 0 ? (hold.interrupted ? 'decay' : 'holding') : (inRange ? 'ready' : 'roam');
    if (!inRange) {
      if (target.id === 'extract') { pr.visible = true; pr.kind = 'wait'; pr.text = '前往栈桥南端撤离点'; pr.sub = Math.round(d) + ' m'; }
      return;
    }
    pr.visible = true;
    if (target.id === 'extract') { pr.kind = 'hold'; pr.text = '按住 登艇撤离'; pr.sub = ''; pr.ring = target.dur > 0 ? CLAMP01(o.t / target.dur) : 0; }
    else { pr.kind = 'hold'; pr.text = '按住 切断 ' + OBJ[target.id].short; pr.sub = eHeld ? (hold.interrupted ? '中断 · 回退中' : '切断中…') : ''; pr.ring = CLAMP01(o.t / target.dur); }
  }

  function completeObjective(target) {
    const id = target.id;
    resetHold();
    if (id === 'extract') {
      emitProgress('extract', target.dur, target.dur, { done: true });
      finish('campaign');
      return;
    }
    done.add(id);
    emitProgress(id, target.dur, target.dur, { done: true });
    G.events.emit('objective:done', { id });
    if (id === 'relay_s') radio('relay_s_done');
    else if (id === 'relay_b') radio('relay_b_done');
    else if (id === 'relay_j') {
      radio('relay_j_done');
      extraction = { active: true, arrived: false, t: 0, boardStarted: false };
      G.events.emit('objective:all', {});
      setState('extraction');
    }
  }

  // ————————————————————————————————————————————————————————————
  // debrief
  // ————————————————————————————————————————————————————————————
  function finish(cause) {
    const c = M().combat && M().combat.getDebug ? M().combat.getDebug() : { shots: 0, hits: 0 };
    const shots = c.shots || 0, hits = c.hits || 0;
    const acc = shots > 0 ? hits / shots : 0;
    let grade = 'C';
    if (mode === 'endless') {
      const w = endless.wave;
      grade = w >= 8 ? 'S' : w >= 5 ? 'A' : w >= 3 ? 'B' : 'C';
      result = {
        mode: 'endless', cause, time: +missionT.toFixed(1), wave: w, kills, killsBy: { ...killsBy },
        shots, hits, accuracy: +acc.toFixed(3), deaths, score: kills * 100 + w * 250, grade,
      };
    } else {
      if (missionT <= 220 && acc >= 0.45 && deaths === 0) grade = 'S';
      else if (missionT <= 320 && acc >= 0.30) grade = 'A';
      else if (missionT <= 450) grade = 'B';
      result = {
        mode: 'campaign', cause, time: +missionT.toFixed(1), wave: 4, kills, killsBy: { ...killsBy },
        shots, hits, accuracy: +acc.toFixed(3), deaths, score: Math.max(0, Math.round(2000 + kills * 80 + (acc * 600) - missionT * 2 - deaths * 200)), grade,
      };
    }
    armAmbient(false);
    setSuppressed(true);
    resetHold();
    // Phase 11: debrief immediately cancels every enemy telegraph / burst / lunge coroutine (no fire after the UI opens)
    const enF = EN();
    if (enF && !enF.stub && enF.ceaseFire) enF.ceaseFire();
    setState('debrief', { cause: cause || (mode === 'endless' ? 'overrun' : 'extracted') });
  }

  // ————————————————————————————————————————————————————————————
  // full clean-slate reset (restart / new mission / endless entry)
  // ————————————————————————————————————————————————————————————
  function resetWorld() {
    resetHold();
    wave = null; startedWaves.clear(); done.clear();
    extraction = { active: false, arrived: false, t: 0, boardStarted: false };
    missionT = 0; deaths = 0; kills = 0; killsBy.wasp = killsBy.hound = killsBy.sentry = 0; result = null; deathT = 0; deathCause = '';
    stateT = 0; progressThrottle = 0;
    endless = { wave: 0, waveActive: false, waveT: 0, interT: 2.2, gap: ENDLESS.waveGapSec, spawned: 0 };
    tokensNow = -1;
    const m = M();
    if (m.enemies && !m.enemies.stub) m.enemies.reset();
    if (m.fx && !m.fx.stub && m.fx.reset) m.fx.reset();
    if (m.combat && m.combat.resetStats) m.combat.resetStats();
    if (m.weapon && !m.weapon.stub && m.weapon.reset) m.weapon.reset();
    if (m.input) {
      if (m.input.clear) m.input.clear();
      if (m.input.setPaused) m.input.setPaused(false);
    }
    if (m.audio) {
      if (m.audio.setIntensity) m.audio.setIntensity(null);
      if (m.audio.setInterior) m.audio.setInterior(null);
    }
    armAmbient(false);
    setTokenMax(1);
  }

  function setupIntro() {
    introT = 0;
    const pl = PL();
    if (pl && !pl.stub) pl.reset(START);
    armAmbient(false);
    resetHold();
    setSuppressed(true);
    applyIntroCamera();
  }
  function enterRoam() {
    const pl = PL();
    if (pl && !pl.stub) pl.reset(START);
    setSuppressed(false);
    const inp = INP();
    if (inp && inp.setPaused) inp.setPaused(false);
    R().clearFlyCamera && R().clearFlyCamera();
    missionT = 0; deathsAtStart = 0;
    armAmbient(mode === 'campaign' ? wantAmbient : false);
    setTokenMax(1);
    setState('roam');
    radio('intro');
  }
  function enterEndless() {
    mode = 'endless';
    resetWorld();
    const pl = PL();
    if (pl && !pl.stub) pl.reset({ pos: CFG.flow.endlessCenter.slice(), yaw: 0, pitch: 0 });
    setSuppressed(false);
    const inp = INP();
    if (inp && inp.setPaused) inp.setPaused(false);
    R().clearFlyCamera && R().clearFlyCamera();
    missionT = 0;
    endless = { wave: 0, waveActive: false, waveT: 0, interT: 1.6, gap: ENDLESS.waveGapSec, spawned: 0 };
    setState('endless', { reset: true });
    radio('endless_intro');
  }

  // ————————————————————————————————————————————————————————————
  // endless director
  // ————————————————————————————————————————————————————————————
  function startEndlessWave() {
    endless.wave++;
    const n = endless.wave;
    const budget = Math.min(ENDLESS.maxBudget, ENDLESS.baseBudget + (n - 1) * ENDLESS.perWave);
    let rem = budget;
    const houndsN = Math.min(4, Math.floor(rem / 6));
    rem -= houndsN * 2;
    const waspsN = Math.min(9, Math.max(2, Math.floor(rem)));
    const entries = [];
    entries.push({ t: 0.2, type: 'wasp', count: Math.max(1, Math.ceil(waspsN / 2)) });
    entries.push({ t: 2.3, type: 'wasp', count: Math.max(1, Math.floor(waspsN / 2)) });
    if (houndsN > 0) {
      entries.push({ t: 1.1, type: 'hound', count: Math.max(1, Math.ceil(houndsN / 2)) });
      if (houndsN > 1) entries.push({ t: 3.3, type: 'hound', count: Math.floor(houndsN / 2) });
    }
    if (n % 4 === 0) entries.push({ t: 2.8, type: 'sentry', count: 1, at: 'se1' });
    const tm = n >= 4 ? ENDLESS.tokens[1] : ENDLESS.tokens[0];
    startWave('endless', entries, tm);
    endless.waveActive = true; endless.waveT = 0;
  }
  function updateEndless(dt) {
    if (!endless.waveActive) {
      endless.interT -= dt;
      if (endless.interT <= 0) startEndlessWave();
      return;
    }
    endless.waveT += dt;
    updateWave(dt);
    const en = EN();
    const alive = en && !en.stub && en.countAlive ? en.countAlive() : 0;
    const allEmitted = !wave || !wave.active;
    if (allEmitted && (alive === 0 || endless.waveT >= 34)) {
      endless.waveActive = false;
      endless.interT = endless.gap;
      wave = null;
    }
  }

  // ————————————————————————————————————————————————————————————
  // death / respawn
  // ————————————————————————————————————————————————————————————
  function enterDead(cause) {
    if (state === 'dead' || state === 'debrief' || state === 'title' || state === 'intro') return;
    prevState = state;
    deaths++;
    deathT = 0; deathCause = cause || 'unknown';
    resetHold();
    armAmbient(false);
    setSuppressed(true);
    setState('dead', { cause: deathCause });
    radio('player_dead');
  }
  function checkpointForState() {
    if (mode === 'endless') return { pos: CFG.flow.endlessCenter.slice(), yaw: 0 };
    const id = currentObjectiveId();
    if (id === 'relay_s') return CHECKPOINTS.relay_s;
    if (id === 'relay_b') return CHECKPOINTS.relay_b;
    if (id === 'relay_j' || id === 'extract') return CHECKPOINTS.relay_j;
    return START;
  }
  function respawn() {
    // reset the active wave: clear enemies & re-arm the stage wave so holding E again replays it in full
    const en = EN();
    if (en && !en.stub) en.reset();
    startedWaves.clear();
    wave = null;
    tokensNow = -1; setTokenMax(1);
    if (extraction.active) { extraction.boardStarted = false; }
    const cp = checkpointForState();
    const pl = PL();
    if (pl && !pl.stub) pl.reset({ pos: cp.pos.slice(), yaw: cp.yaw, pitch: 0 });
    const wpn = M().weapon;
    if (wpn && !wpn.stub && wpn.reset) wpn.reset();
    const inp = INP();
    if (inp) { if (inp.clear) inp.clear(); if (inp.setPaused) inp.setPaused(false); }
    setSuppressed(false);
    armAmbient(mode === 'campaign' ? wantAmbient : false);
    setState(prevState === 'dead' ? 'roam' : prevState, { respawn: true });
  }

  // ————————————————————————————————————————————————————————————
  // public controls (title buttons / debrief restart / tests)
  // ————————————————————————————————————————————————————————————
  function startCampaign() {
    mode = 'campaign';
    resetWorld();
    restartCount++;
    setState('intro', { reset: true });
    setupIntro();
  }
  function startEndless() {
    restartCount++;
    enterEndless();
  }
  function restart() {
    restartCount++;
    if (mode === 'endless') { enterEndless(); return; }
    resetWorld();
    setState('intro', { reset: true });
    setupIntro();
  }
  function skipIntro() {
    if (state !== 'intro') return false;
    introT = introLen;
    return true;
  }

  // ————————————————————————————————————————————————————————————
  // event subscriptions (tally stats / detect death)
  // ————————————————————————————————————————————————————————————
  G.events.on('enemy:killed', (p) => {
    kills++;
    const k = p && p.type;
    if (k && killsBy[k] !== undefined) killsBy[k]++;
  });
  G.events.on('player:dead', (p) => { if (state === 'roam' || state === 'extraction' || state === 'endless') enterDead(p && p.cause); });

  // ————————————————————————————————————————————————————————————
  // per-frame update
  // ————————————————————————————————————————————————————————————
  function update(dt) {
    if (benchMode) { stateT += dt; return; }
    const inp = INP() && INP().state ? INP().state : null;
    const paused = !!(inp && inp.paused);
    hud.state = state; hud.mode = mode; hud.paused = paused; hud.time = +missionT.toFixed(1); hud.elapsed = +G.time.t.toFixed(1);
    hud.wave.kills = kills; hud.wave.enemies = EN() && EN().countAlive ? EN().countAlive() : 0;
    hud.dead.active = state === 'dead'; hud.dead.cause = deathCause;

    if (paused && (state === 'roam' || state === 'extraction' || state === 'endless' || state === 'dead')) {
      // pause menu: freeze all FSM timers (input/player/weapon/enemies already freeze themselves)
      return;
    }
    if (paused) {
      // stale pause left from title/intro hide — resume cleanly
      const i2 = INP();
      if (i2 && i2.setPaused && i2.state.pauseReason !== 'hidden') i2.setPaused(false);
    }

    stateT += dt; tickT += dt;

    if (state === 'title') {
      titleT += dt;
      applyTitleCamera();
      hugoTitle();
      return;
    }
    if (state === 'intro') {
      introT += dt;
      hud.intro.active = true; hud.intro.t = +introT.toFixed(2); hud.intro.len = introLen;
      applyIntroCamera();
      if (introT >= introLen) { hud.intro.active = false; enterRoam(); }
      return;
    }
    hud.intro.active = false;

    if (state === 'debrief') return;

    if (state === 'dead') {
      deathT += dt;
      hud.dead.countdown = +Math.max(0, DEATH_RESPAWN - deathT).toFixed(2);
      if (deathT >= DEATH_RESPAWN) {
        if (mode === 'endless') { finish('overrun'); hud.dead.active = false; }
        else { respawn(); }
      }
      return;
    }

    // ——— active gameplay states: roam / extraction / endless ———
    const pl = PL();
    if (pl && pl.dead && !paused) { enterDead('hp'); return; }
    missionT += dt;
    updateWave(dt);

    if (state === 'roam') {
      updateHoldLogic(dt);
      // token budget back to ambient once the stage wave finished
      if (!wave || !wave.active) { if (mode === 'campaign') setTokenMax(1); }
    } else if (state === 'extraction') {
      hud.extraction.active = true; hud.extraction.arrived = extraction.arrived;
      if (!extraction.arrived) {
        extraction.t += dt;
        hud.extraction.eta = +Math.max(0, EXTRACT_ARRIVE - extraction.t).toFixed(1);
        if (extraction.t >= EXTRACT_ARRIVE) {
          extraction.arrived = true;
          G.events.emit('extraction:reached', { pos: EXTRACT_POS.slice() });
          radio('extraction_arrived');
        }
      } else hud.extraction.eta = 0;
      if (!wave || !wave.active) setTokenMax(3);
      updateHoldLogic(dt);
    } else if (state === 'endless' || mode === 'endless') {
      updateEndless(dt);
      hud.endless.wave = endless.wave; hud.endless.active = endless.waveActive; hud.endless.inter = +Math.max(0, endless.interT).toFixed(1);
    }

    // ——— HUD wave / extraction mirrors ———
    if (mode === 'endless') { hud.wave.label = 'ENDLESS 第 ' + Math.max(1, endless.wave) + ' 波'; hud.wave.index = endless.wave; }
    else if (state === 'extraction') { hud.wave.label = '撤离阶段'; hud.wave.index = 4; }
    else {
      const cur = currentObjectiveId();
      const idx = cur && ORDER.indexOf(cur) >= 0 ? ORDER.indexOf(cur) + 1 : 3;
      hud.wave.label = '节点 ' + Math.min(3, idx) + ' / 3';
      hud.wave.index = idx;
    }
    hud.wave.active = !!(wave && wave.active);
    if (state !== 'extraction') { hud.extraction.active = false; hud.extraction.arrived = false; }
    if (state === 'roam') { extraction.active = false; }
  }

  function hugoTitle() {
    // HUD hidden on title
    hud.objective.visible = false; hud.prompt.visible = false; hud.dead.active = false;
    hud.wave.active = false; hud.extraction.active = false; hud.endless.active = false;
  }

  // ————————————————————————————————————————————————————————————
  // boot-time initial state
  // ————————————————————————————————————————————————————————————
  function bootState() {
    if (benchMode) {
      state = 'roam'; mode = 'campaign'; stateT = 0;
      setSuppressed(true);
      armAmbient(false);
      return;
    }
    if (mode === 'endless') {
      state = 'boot';
      enterEndless(); // emits game:state {from:'boot', to:'endless', reset:true}
      return;
    }
    if (G.flags.autostart) {
      state = 'boot';
      const pl = PL();
      if (pl && !pl.stub) pl.reset(START);
      setSuppressed(false);
      R().clearFlyCamera && R().clearFlyCamera();
      armAmbient(wantAmbient);
      setTokenMax(1);
      setState('roam'); // boot → roam (telemetry shows state 'roam')
      radio('intro');
      return;
    }
    state = 'boot';
    setSuppressed(true);
    armAmbient(false);
    titleT = 0;
    setState('title');
    applyTitleCamera();
  }

  const api = {
    stub: false, implemented: true, phase: 7,
    update, restart, reset: restart, startCampaign, startEndless, skipIntro, finish, enterRoam,
    hud,
    get state() { return state; },
    get mode() { return mode; },
    get paused() { const i = INP(); return !!(i && i.state && i.state.paused); },
    get result() { return result; },
    get isBench() { return benchMode; },
    /** advance the FSM synchronously (tests): runs update(dt) n times without requiring rAF */
    debugAdvance(seconds, step = 0.05) { const n = Math.max(1, Math.round(seconds / step)); const inp = INP(); for (let i = 0; i < n; i++) { if (inp && inp.update) inp.update(step); update(step); } return state; },
    getDebug() {
      const cur = currentObjectiveId();
      return {
        state, prevState, mode, paused: this.paused, stateT: +stateT.toFixed(2), missionT: +missionT.toFixed(2), timeT: +tickT.toFixed(2),
        done: [...done], order: ORDER.slice(), locked: { relay_j: isLocked('relay_j') },
        current: cur, hold: { ...hold, t: +hold.t.toFixed(3) },
        wave: wave ? { stage: wave.stage, t: +wave.t.toFixed(2), active: wave.active, entries: wave.entries.map((e) => ({ t: e.t, type: e.type, count: e.count, emitted: e.emitted, at: e.at })) } : null,
        startedWaves: [...startedWaves],
        extraction: { ...extraction, t: +extraction.t.toFixed(2) },
        endless: { ...endless, waveT: +endless.waveT.toFixed(2) },
        deaths, deathT: +deathT.toFixed(2), deathCause, kills, killsBy: { ...killsBy },
        result, radioCount, lastRadio: lastRadio ? { id: lastRadio.id, speaker: lastRadio.speaker } : null,
        tokensMax: tokensNow, ambientArmed: ambientArmedNow, restartCount,
        intro: { t: +introT.toFixed(2), len: introLen }, titleT: +titleT.toFixed(2),
      };
    },
  };

  bootState();
  return api;
}
