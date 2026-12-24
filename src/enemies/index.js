// enemies — Phase 6: pure mechanical enemy system.
//   3 rigid-skinned archetypes sharing per-archetype BufferGeometries (wasp quadrotor / hound quadruped /
//   sentry turret); bones are plain Object3Ds updated every frame in code (no AnimationMixer, no soft weights).
//   · Wasp  : PD flight + 2-axis stabilized gimbal + 3-bolt burst (7 dmg) + crash on kill (random rotor bone → 0.0001)
//   · Hound : procedural gait + analytic 3-DOF leg IK (cosine law), diagonal pairs, supportHeight grounding,
//             body pitch/roll terrain springs, antenna whip spring, lunge bite (18 dmg) / 4-bolt burst (5 dmg)
//   · Sentry: fixed pedestal, yaw/pitch servo tracking, 5-bolt burst (8 dmg, 34 m), thermal vent weak flank
//   · Analytic hit volumes from live bone matrices (never SkinnedMesh triangle raycasts): body vs high-multiplier weak.
//   · Attack-token director (maxTokens 2 / crowd 3, tokenGap 1.25 s, hold <= 3 s, 0.45–0.9 s telegraph LED before fire).
//   · Enemy bolts: physics occlusion (walls block), single damage application per bolt / per lunge bite.

import { FLOW_CONFIG } from '../core/tables/flow-config.js';
import { ENEMY_TUNE } from '../core/tables/enemy-tune.js';
import { RIG_BUILDERS, HOUND_LEGS, HOUND_IK } from './rig.js';

export const implemented = true;
export const phase = 6;

const PI = Math.PI;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth01 = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };
const TAU = Math.PI * 2;
function wrapAngle(a) { while (a > PI) a -= TAU; while (a < -PI) a += TAU; return a; }
function turnToward(cur, target, maxStep) { const d = wrapAngle(target - cur); return cur + clamp(d, -maxStep, maxStep); }
function stepSpring(s, target, dt) {
  const n = dt > 0.012 ? Math.ceil(dt / 0.008) : 1, h = dt / n;
  for (let i = 0; i < n; i++) { s.v += ((target - s.x) * s.k - s.v * s.c) * h; s.x += s.v * h; }
  return s.x;
}

export function create(G) {
  const T = G.THREE;
  const R = G.modules.render;
  const scene = R.scene;
  const M = G.modules.mats;
  const FC = FLOW_CONFIG;
  const DIR = ENEMY_TUNE.director;
  const TUNE = ENEMY_TUNE;
  const rng = G.rngFor('enemies');
  const rr = (a, b) => a + (b - a) * rng();
  const P = () => G.modules.physics;

  // ————————————————————————————————————————————————————————————
  // shared triplanar enemy materials (SL_TRIPLANAR: no UV seams on skinned parts) + emissive LEDs
  // ————————————————————————————————————————————————————————————
  const mats = {
    armor: M.world('steel_structural', { triplanar: true, wetness: 1 }),
    dark: M.world('gunmetal_dark', { triplanar: true, wetness: 1 }),
    steel: M.world('steel_galvanized', { triplanar: true, wetness: 1 }),
    accent: M.world('paint_hazard_orange', { triplanar: true, wetness: 1 }),
    copper: M.world('copper_busbar', { triplanar: true, wetness: 1 }),
    glass: M.world('glass_window', { triplanar: true, wetness: 1 }),
  };
  const emMats = {
    warn: M.get('emissive_warn'), cool: M.get('lamp_cool'), pulse: M.get('pulse_conduit'), sodium: M.get('lamp_sodium'),
  };
  for (const k of Object.keys(mats)) mats[k].name = 'ENEMY_' + k;

  // ————————————————————————————————————————————————————————————
  // instance factory: one SkinnedMesh per material slot over shared packed geometry + one Skeleton
  // ————————————————————————————————————————————————————————————
  const packs = {};
  function getPack(kind) { if (!packs[kind]) packs[kind] = RIG_BUILDERS[kind](T); return packs[kind]; }

  function buildInstance(kind) {
    const pack = getPack(kind);
    const group = new T.Group();
    group.name = 'Enemy_' + kind;
    const boneObjs = pack.bones.map((b) => { const o = new T.Object3D(); o.position.set(b.lx, b.ly, b.lz); o.name = kind + '_' + b.name; return o; });
    pack.bones.forEach((b, i) => { if (b.parent >= 0) boneObjs[b.parent].add(boneObjs[i]); });
    group.add(boneObjs[0]);
    group.updateMatrixWorld(true); // rest world matrices → Skeleton bind inverses
    const skeleton = new T.Skeleton(boneObjs);
    const meshes = [];
    for (const slot of Object.keys(pack.geos)) {
      const mesh = new T.SkinnedMesh(pack.geos[slot], mats[slot] || mats.armor);
      mesh.name = `Enemy_${kind}_${slot}`;
      mesh.castShadow = true; mesh.receiveShadow = true; mesh.frustumCulled = false;
      mesh.matrixAutoUpdate = false;
      group.add(mesh);
      mesh.updateMatrix();
      mesh.bind(skeleton);
      meshes.push(mesh);
    }
    for (const slot of Object.keys(pack.em)) {
      for (const part of pack.em[slot]) {
        const em = new T.Mesh(part.g, emMats[slot] || emMats.warn);
        em.castShadow = false; em.receiveShadow = false; em.frustumCulled = false;
        boneObjs[part.bone].add(em);
      }
    }
    const bones = {};
    pack.bones.forEach((b, i) => { bones[b.name] = boneObjs[i]; });
    return { kind, group, bones, boneObjs, skeleton, meshes, pack };
  }

  // ————————————————————————————————————————————————————————————
  // world helpers
  // ————————————————————————————————————————————————————————————
  const _v1 = new T.Vector3(), _v2 = new T.Vector3(), _v3 = new T.Vector3(), _q1 = new T.Quaternion(), _q2 = new T.Quaternion();
  let showcaseGroundFn = null;      // ?show=enemies stage platform height hook
  let focusOverride = null;         // showcase camera focus
  const time0 = { t: 0 };

  function groundYAt(x, z, hint = 0) {
    const ph = P();
    if (ph && ph.stub !== true && typeof ph.supportHeight === 'function') {
      const y = ph.supportHeight(x, z, hint + 0.25, 0.22, 0.55);
      return Number.isFinite(y) ? y : 0;
    }
    return showcaseGroundFn ? showcaseGroundFn(x, z) : 0;
  }
  function surfaceAt(x, z, yHint = 0) {
    const ph = P();
    if (ph && ph.stub !== true && typeof ph.raycast === 'function') {
      const h = ph.raycast([x, yHint + 1.0, z], [0, -1, 0], 2.6);
      if (h && h.surface) return h.surface;
    }
    return 'ground';
  }
  function focusPoint() {
    if (focusOverride) return focusOverride;
    const pl = G.modules.player;
    if (pl && pl.stub !== true && pl.eye) return [pl.eye[0], pl.eye[1], pl.eye[2]];
    const c = R.worldCamera.position;
    return [c.x, c.y, c.z];
  }
  function hasLOS(origin, target) {
    const ph = P();
    if (!(ph && ph.stub !== true && typeof ph.raycast === 'function')) return true;
    const dx = target[0] - origin[0], dy = target[1] - origin[1], dz = target[2] - origin[2];
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 0.5) return true;
    // Phase 11d: AI sight = lightweight static-obstacle AABB sweep over the physics 4 m spatial grid (no triangle BVH!).
    // The precise raycastBullet() BVH stays reserved for real player bullets.
    const dir = [dx / dist, dy / dist, dz / dist];
    const hit = typeof ph.raycastColliders === 'function' ? ph.raycastColliders(origin, dir, dist - 0.25) : (ph.raycastBullet || ph.raycast)(origin, dir, dist - 0.25);
    return !hit;
  }
  // Phase 11d: staggered LOS cache — each enemy re-evaluates line of sight at ~12 Hz (phase-offset by id), never per frame.
  function losCached(e, origin, target, dt) {
    if (e.losNext === undefined) { e.losNext = ((e.id || 0) % 6) * 0.014; e.losVal = true; }
    e.losNext -= dt;
    if (e.losNext <= 0) { e.losNext = 1 / 12; e.losVal = hasLOS(origin, target); }
    return e.losVal;
  }
  function boneWorld(bone, out) { bone.getWorldPosition(out); return [out.x, out.y, out.z]; }

  // ——— Phase 11: sentry seating measured at runtime from real geometry (never hardcoded heights) ———
  // mount top = rendered visBox.max.y of the matching sentry_mount placement; sentry bottom = lowest bind-pose local Y.
  const SENTRY_EMBED = 0.03;
  let _sentryLocalMinY = null;
  function sentryLocalMinY() {
    if (_sentryLocalMinY !== null) return _sentryLocalMinY;
    const pack = getPack('sentry');
    let minY = Infinity;
    for (const slot of Object.keys(pack.geos)) {
      const pa = pack.geos[slot].attributes.position;
      if (!pa) continue;
      for (let i = 0; i < pa.count; i++) { const y = pa.getY(i); if (y < minY) minY = y; }
    }
    _sentryLocalMinY = Number.isFinite(minY) ? minY : 0;
    return _sentryLocalMinY;
  }
  function measureSentryMount(x, z, yHint = 0) {
    const lv = G.modules.level;
    let best = null, bestD = Infinity;
    if (lv && Array.isArray(lv.placements)) {
      for (const pl of lv.placements) {
        if (pl.name !== 'sentry_mount' || !pl.visBox) continue;
        const cx = (pl.visBox.min[0] + pl.visBox.max[0]) * 0.5, cz = (pl.visBox.min[2] + pl.visBox.max[2]) * 0.5;
        const d = Math.hypot(pl.x - x, pl.z - z); // mounts are >8 m apart: horizontal match is unambiguous (y is the seat, not the mount base)
        if (d < 0.9 && d < bestD) { best = pl; bestD = d; }
      }
    }
    const localMin = sentryLocalMinY();
    if (!best) return { found: false, baseY: yHint, topY: yHint + 1.605, localMin, seatY: yHint + 1.605 - localMin - SENTRY_EMBED, embed: SENTRY_EMBED, source: 'fallback' };
    const topY = best.visBox.max[1], baseY = best.y || 0;
    return { found: true, baseY, topY, localMin, seatY: topY - localMin - SENTRY_EMBED, embed: SENTRY_EMBED, source: 'runtime', mountVisMin: best.visBox.min.slice() };
  }

  // ————————————————————————————————————————————————————————————
  // enemy registry, tokens, counters
  // ————————————————————————————————————————————————————————————
  let enemies = [];
  let nextId = 1;
  let time = 0;
  const counters = {
    spawned: 0, killed: 0, telegraphs: 0, fires: 0, boltsFired: 0, boltWallHits: 0, boltPlayerHits: 0, biteHits: 0,
    rayHits: 0, rayWeak: 0, explosions: 0, steps: 0, seaDestroyed: 0, sentryBlasts: 0,
  };
  const tokens = { max: DIR.maxTokens, holders: new Set(), lastGrant: -99, grants: [], peak: 0 };
  const byId = (id) => enemies.find((e) => e.id === id) || null;

  // ————————————————————————————————————————————————————————————
  // debrief freeze (Phase 11): ceaseFire() cancels every telegraph / burst / lunge coroutine and all live bolts;
  // poses keep animating but updateWasp / updateHound / updateSentry skip all AI + firing while fireFrozen.
  // ————————————————————————————————————————————————————————————
  let fireFrozen = false;
  const countersExtra = { waspBlocked: 0, waspSteers: 0, ceaseFires: 0 };
  function ceaseFire() {
    fireFrozen = true;
    countersExtra.ceaseFires++;
    for (const e of enemies) {
      if (!e.alive) continue;
      releaseToken(e);
      if (e.tg) { e.tg.active = false; e.tg.t = 0; }
      e.burstLeft = 0; e.burstT = 0; e.cooldown = 999;
      if (e.lunge) e.lunge.active = false;
    }
    for (const b of bolts) b.alive = false;
    boltActive = 0;
    for (let i = 0; i < bolts.length; i++) boltMesh.setMatrixAt(i, _mZ);
    boltMesh.instanceMatrix.needsUpdate = true;
  }

  function setTokenMax(n) { tokens.max = clamp(n | 0, 1, 8); }
  function tokensTick() {
    for (const id of [...tokens.holders]) {
      const e = byId(id);
      if (!e || !e.alive || e.state !== 'active') tokens.holders.delete(id);
      else if (e.tokenSince != null && time - e.tokenSince > DIR.tokenHoldMax && !e.burstLeft && !(e.lunge && e.lunge.active)) {
        if (e.tg && e.tg.active) e.tg.active = false;
        releaseToken(e);
      }
    }
  }
  function requestToken(e) {
    if (tokens.holders.has(e.id)) return true;
    if (e.tokenDeniedAt != null && time - e.tokenDeniedAt < 0.2) return false;
    if (tokens.holders.size >= tokens.max || time - tokens.lastGrant < DIR.tokenGap) { e.tokenDeniedAt = time; return false; }
    tokens.holders.add(e.id);
    tokens.lastGrant = time;
    tokens.grants.push({ t: +time.toFixed(3), id: e.id, kind: e.kind });
    tokens.peak = Math.max(tokens.peak, tokens.holders.size);
    e.tokenSince = time;
    e.tokenDeniedAt = null;
    return true;
  }
  function releaseToken(e) { if (tokens.holders.delete(e.id)) e.tokenSince = null; }

  // ——— charred wreck material cache (sentry death): per-instance material swap only — geometry is never touched ———
  const charredCache = new Map();
  function charredMatFor(mat) {
    let cm = charredCache.get(mat.uuid);
    if (!cm) {
      cm = mat.clone();
      cm.name = (mat.name || 'enemy') + '_charred';
      if (cm.color) cm.color.setRGB(0.055, 0.048, 0.043);
      cm.roughness = 0.95; cm.metalness = 0.08; cm.envMapIntensity = 0.12;
      if (cm.emissive) cm.emissive.setRGB(0, 0, 0);
      cm.needsUpdate = true;
      charredCache.set(mat.uuid, cm);
    }
    return cm;
  }
  function charWreck(e) {
    e.group.traverse((o) => {
      if (!o.isMesh) return;
      if (o.isSkinnedMesh) { if (o.material && o.material.isMeshStandardMaterial) { o.material = charredMatFor(o.material); o.castShadow = true; } }
      else o.visible = false; // emissive LEDs / optic glints off on a dead turret
    });
  }
  function footingOk(x, z, y, rad = 0.42) {
    const ph = P();
    if (ph && ph.stub !== true && typeof ph.footingAt === 'function') {
      const f = ph.footingAt(x, z, y, rad, 0.5);
      return f.supported && f.height >= -0.15;
    }
    return x > -40 && x < 40 && z > -30 && z < 50;
  }
  /** hound fell off / was knocked into the sea: immediate water blast + cleanup (never swims or walks on water) */
  function houndSeaDestroy(e) {
    if (!e.alive || e.state !== 'active') return;
    releaseToken(e);
    e.tg.active = false; e.tg.type = null; e.burstLeft = 0; e.lunge.active = false;
    counters.killed++; counters.explosions++; counters.seaDestroyed++;
    G.events.emit('enemy:killed', { enemy: e.id, type: 'hound', pos: e.pos.slice(), by: 'sea', tag: e.tag });
    G.events.emit('impact', { point: [e.pos[0], Math.max(e.pos[1], -1.55), e.pos[2]], normal: [0, 1, 0], surface: 'water', enemy: null, part: null, from: null, dir: [0, -1, 0], weapon: 'wasp' });
    G.events.emit('explosion', { pos: [e.pos[0], Math.max(e.pos[1], -1.35), e.pos[2]], radius: 2.2, source: 'hound_sea', groundY: -1.6, water: true });
    removeEnemy(e);
  }
  function startTelegraph(e, type, dur) {
    e.tg = { active: true, t: 0, dur, type };
    counters.telegraphs++;
    G.events.emit('enemy:telegraph', { enemy: e.id, type: type === 'lunge' ? 'hound_lunge' : e.kind, dur, kind: e.kind });
  }

  // ————————————————————————————————————————————————————————————
  // enemy bolts (pool ≤ maxBolts): physics-occluded pulse rounds
  // ————————————————————————————————————————————————————————————
  const bolts = [];
  const boltMesh = new T.InstancedMesh(new T.OctahedronGeometry(0.06, 0), new T.MeshBasicMaterial({ color: 0xffffff, name: 'ENEMY_Bolts' }), DIR.maxBolts);
  boltMesh.name = 'EnemyBolts'; boltMesh.frustumCulled = false; boltMesh.matrixAutoUpdate = false;
  {
    const m0 = new T.Matrix4().makeScale(0, 0, 0);
    const c0 = new T.Color(3.2, 1.1, 0.5);
    for (let i = 0; i < DIR.maxBolts; i++) { boltMesh.setMatrixAt(i, m0); boltMesh.setColorAt(i, c0); }
    boltMesh.instanceMatrix.needsUpdate = true; boltMesh.instanceColor.needsUpdate = true;
  }
  scene.add(boltMesh);
  for (let i = 0; i < DIR.maxBolts; i++) bolts.push({ alive: false, pos: [0, 0, 0], vel: [0, 0, 0], dmg: 7, kind: 'wasp', from: 0, life: 2.4, hitDone: false, color: [3.2, 1.1, 0.5] });
  const BOLT_COLORS = { wasp: [0.55, 2.0, 2.7], hound: [3.4, 1.0, 0.45], sentry: [3.6, 0.7, 0.35] };
  const _mI = new T.Matrix4(), _mZ = new T.Matrix4().makeScale(0, 0, 0), _qI = new T.Quaternion(), _sI = new T.Vector3(1, 1, 1), _vI = new T.Vector3(), _cI = new T.Color();

  function spawnBolt(origin, dir, speed, dmg, kind, fromId) {
    let b = null;
    for (const x of bolts) if (!x.alive) { b = x; break; }
    if (!b) { b = bolts.reduce((a, c) => (c.life < a.life ? c : a), bolts[0]); } // recycle oldest-expiring
    const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    b.alive = true; b.hitDone = false; b.life = 2.6; b.dmg = dmg; b.kind = kind; b.from = fromId;
    b.pos[0] = origin[0]; b.pos[1] = origin[1]; b.pos[2] = origin[2];
    b.vel[0] = dir[0] / dl * speed; b.vel[1] = dir[1] / dl * speed; b.vel[2] = dir[2] / dl * speed;
    b.color = BOLT_COLORS[kind] || BOLT_COLORS.sentry;
    counters.boltsFired++;
  }

  function pointSegDist2(px, py, pz, ax, ay, az, bx, by, bz) {
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const t = clamp(((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / (abx * abx + aby * aby + abz * abz || 1), 0, 1);
    const cx = ax + abx * t - px, cy = ay + aby * t - py, cz = az + abz * t - pz;
    return cx * cx + cy * cy + cz * cz;
  }

  function updateBolts(dt) {
    const dummies = [];
    // player capsule (guarded by stub)
    const pl = G.modules.player && G.modules.player.stub !== true ? G.modules.player : null;
    const pFeet = pl ? pl.pos : null;
    const pRad = pl ? pl.radius : 0.35;
    const pH = pl ? pl.height : 1.8;
    for (let i = 0; i < bolts.length; i++) {
      const b = bolts[i];
      if (!b.alive) continue;
      b.life -= dt;
      if (b.life <= 0) { b.alive = false; continue; }
      const p0 = [b.pos[0], b.pos[1], b.pos[2]];
      const p1 = [p0[0] + b.vel[0] * dt, p0[1] + b.vel[1] * dt, p0[2] + b.vel[2] * dt];
      const segLen = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
      let dead = false;
      // ——— player capsule test (single application per bolt) ———
      if (pl && !pl.dead && !b.hitDone) {
        const cy = clamp(p0[1], pFeet[1] + 0.25, pFeet[1] + pH - 0.25);
        const d2 = pointSegDist2(pFeet[0], cy, pFeet[2], p0[0], p0[1], p0[2], p1[0], p1[1], p1[2]);
        const hitR = pRad + 0.10;
        if (d2 <= hitR * hitR) {
          b.hitDone = true;
          counters.boltPlayerHits++;
          const dl = segLen || 1;
          pl.damage(b.dmg, 'bolt_' + b.kind, [b.vel[0] / (Math.hypot(b.vel[0], b.vel[1], b.vel[2]) || 1), b.vel[1] / (Math.hypot(b.vel[0], b.vel[1], b.vel[2]) || 1), b.vel[2] / (Math.hypot(b.vel[0], b.vel[1], b.vel[2]) || 1)]);
          dead = true;
        }
      }
      // ——— wall occlusion (physics raycast along the segment) ———
      if (!dead) {
        const ph = P();
        if (ph && ph.stub !== true && typeof ph.raycast === 'function' && segLen > 1e-4) {
          const dirN = [(p1[0] - p0[0]) / segLen, (p1[1] - p0[1]) / segLen, (p1[2] - p0[2]) / segLen];
          const wh = typeof ph.raycastColliders === 'function' ? ph.raycastColliders(p0, dirN, segLen + 0.05) : (ph.raycastBullet || ph.raycast)(p0, dirN, segLen + 0.05);
          if (wh && (wh.point || wh.dist !== undefined)) {
            if (!wh.point) wh.point = [p0[0] + dirN[0] * wh.dist, p0[1] + dirN[1] * wh.dist, p0[2] + dirN[2] * wh.dist];
            if (!wh.normal) wh.normal = [-dirN[0], -dirN[1], -dirN[2]];
            counters.boltWallHits++;
            G.events.emit('impact', { point: wh.point, normal: wh.normal, surface: wh.surface, enemy: null, part: null, from: p0, dir: dirN, bolt: true, weapon: 'bolt' });
            dead = true;
          }
        }
      }
      if (dead) { b.alive = false; continue; }
      b.pos[0] = p1[0]; b.pos[1] = p1[1]; b.pos[2] = p1[2];
      // instanced octahedron stretched along velocity
      const sp = Math.hypot(b.vel[0], b.vel[1], b.vel[2]) || 1;
      _vI.set(b.vel[0] / sp, b.vel[1] / sp, b.vel[2] / sp);
      _qI.setFromUnitVectors(_vU.set(0, 1, 0), _vI);
      _sI.set(0.9, 2.6, 0.9);
      _mI.compose(_vT.set(b.pos[0], b.pos[1], b.pos[2]), _qI, _sI);
      boltMesh.setMatrixAt(i, _mI);
    }
    let used = 0;
    for (let i = 0; i < bolts.length; i++) if (bolts[i].alive) { boltMesh.setColorAt(i, _cI.setRGB(bolts[i].color[0], bolts[i].color[1], bolts[i].color[2])); used++; }
    for (let i = 0; i < bolts.length; i++) if (!bolts[i].alive) boltMesh.setMatrixAt(i, _mZ);
    boltMesh.instanceMatrix.needsUpdate = true; boltMesh.instanceColor.needsUpdate = true;
    boltActive = used;
  }
  const _vU = new T.Vector3(0, 1, 0), _vT = new T.Vector3(), _vS = new T.Vector3();
  let boltActive = 0;

  // ————————————————————————————————————————————————————————————
  // spawn / remove
  // ————————————————————————————————————————————————————————————
  function spawn(kind, opts = {}) {
    const def = TUNE[kind];
    if (!def) throw new Error('[enemies] unknown kind ' + kind);
    if (enemies.filter((e) => e.alive).length >= DIR.maxAliveTotal) return null;
    const inst = buildInstance(kind);
    const e = {
      id: nextId++, kind, def, inst, group: inst.group, bones: inst.bones,
      hp: def.hp, maxHp: def.hp, alive: true, state: 'active', passive: !!opts.passive,
      alerted: false, tg: { active: false, t: 0, dur: 0, type: null }, tokenSince: null, tokenDeniedAt: null,
      burstLeft: 0, burstT: 0, cooldown: rr(0.6, 1.6), tag: opts.tag || null,
    };
    if (kind === 'wasp') {
      const p = opts.pos || [0, 6, -8];
      e.pos = [p[0], p[1], p[2]]; e.vel = [0, 0, 0];
      e.yaw = opts.yaw !== undefined ? opts.yaw : 0; e.phase = rr(0, TAU);
      e.orbitA = opts.orbitA !== undefined ? opts.orbitA : rr(0, TAU);
      e.orbitDir = opts.orbitDir || (rng() < 0.5 ? 1 : -1);
      e.hoverAnchor = opts.hoverAnchor || [p[0], p[1], p[2]];
      e.hoverY = rr(def.hoverHeight[0], def.hoverHeight[1]);
      e.tiltX = 0; e.tiltZ = 0; e.spin = 26; e.rotorDead = -1; e.dRot = [0, 0]; e.dYaw = 0; e.dyingT = 0; e.wreckT = 0;
    } else if (kind === 'hound') {
      const p = opts.pos || [0, 0, 0];
      const gy = groundYAt(p[0], p[2], p[1] || 0);
      e.pos = [p[0], gy, p[2]]; e.yaw = opts.yaw !== undefined ? opts.yaw : 0;
      e.speed = 0; e.distFocus = 99; e.los = true; e.patrol = opts.patrol || null;
      if (e.patrol) { e.patrol.i = 0; }
      e.lunge = { active: false, t: 0, dirX: 0, dirZ: 0, biteDone: false };
      e.biteCd = rr(0.3, 0.9); e.pitchS = { x: 0, v: 0, k: 60, c: 10 }; e.rollS = { x: 0, v: 0, k: 60, c: 10 };
      e.antX = { x: 0, v: 0, k: 52, c: 3.6 }; e.antZ = { x: 0, v: 0, k: 52, c: 3.6 };
      e.nav = null; e.navT = 0; e.gaitPhase = 0; e.lastSwingGroup = -1; e.dyingT = 0; e.wreckT = 0; e.dyingRoll = rng() < 0.5 ? 1 : -1;
      e.legs = HOUND_LEGS.map((L) => {
        const lx = L.sx * HOUND_IK.hipX, lz = L.sz < 0 ? HOUND_IK.hipZF : HOUND_IK.hipZR;
        const fx = p[0] + Math.cos(e.yaw) * lx + Math.sin(e.yaw) * lz;
        const fz = p[2] + (-Math.sin(e.yaw)) * lx + Math.cos(e.yaw) * lz;
        const fy = groundYAt(fx, fz, gy + 0.1);
        return { key: L.key, sx: L.sx, sz: L.sz, group: L.group, lx, lz, px: fx, py: fy, pz: fz, fx, fy, fz, swing: 0, dur: 0.34, from: [fx, fy, fz], to: [fx, fy, fz] };
      });
    } else {
      const p = opts.pos || [0, 0, 0];
      const seat = opts.seat || measureSentryMount(p[0], p[2], p[1] || 0);
      e.seat = seat;
      e.pos = [p[0], seat.found ? seat.seatY : p[1], p[2]]; e.yaw = opts.yaw !== undefined ? opts.yaw : 0; e.baseYaw = e.yaw;
      e.pitch = 0; e.pitchTarget = 0; e.demoT = 0; e.dyingT = 0; e.wreckT = 0;
    }
    e.group.position.set(e.pos[0], e.pos[1], e.pos[2]);
    e.group.rotation.y = e.yaw;
    if (kind === 'hound') { e.group.updateMatrixWorld(true); placeHoundLegs(e, 0); }
    scene.add(e.group);
    e.group.updateMatrixWorld(true);
    enemies.push(e);
    counters.spawned++;
    G.events.emit('enemy:spawn', { type: kind, pos: e.pos.slice(), id: e.id });
    return e;
  }

  function removeEnemy(e) {
    e.alive = false; e.state = 'removed';
    scene.remove(e.group);
  }
  function kill(e, by) {
    if (!e.alive || e.state !== 'active') return;
    releaseToken(e);
    e.tg.active = false;
    e.burstLeft = 0;
    e.lunge && (e.lunge.active = false);
    e.state = 'dying';
    e.dyingT = 0;
    counters.killed++;
    if (e.kind === 'wasp') {
      e.rotorDead = Math.floor(rng() * 4) % 4;
      const rb = e.bones[['rotor_fl', 'rotor_fr', 'rotor_rl', 'rotor_rr'][e.rotorDead]];
      rb.scale.setScalar(0.0001); // snapped rotor: bone scale only, geometry untouched
      e.dRot = [rr(-3.2, 3.2), rr(-2.6, 2.6)]; e.dYaw = rr(-1.6, 1.6);
    } else if (e.kind === 'hound') {
      e.dyingRoll = rng() < 0.5 ? 1 : -1;
    } else {
      e.bones.core.scale.setScalar(0.0001);
      // sentry: release AI token & kill the telegraph/firing coroutine immediately; 0.15 s fuse → large blast; charred wreck
      e.tg = { active: false, t: 0, dur: 0, type: null };
      e.boomT = 0; e.boomFired = false;
      charWreck(e);
    }
    e.bones.tele.scale.setScalar(0.0001);
    G.events.emit('enemy:killed', { enemy: e.id, type: e.kind, pos: e.pos.slice(), by: by || 'player', tag: e.tag });
  }

  // ————————————————————————————————————————————————————————————
  // WASP update — PD flight controller, stabilized gimbal, 3-bolt burst, crash
  // ————————————————————————————————————————————————————————————
  const ROTOR_NAMES = ['rotor_fl', 'rotor_fr', 'rotor_rl', 'rotor_rr'];
  const ROTOR_MULT = [1.0, -1.03, -0.98, 1.01]; // matched counter-rotating pairs with slight mismatch

  function waspFireBolt(e, focus) {
    const eye = boneWorld(e.bones.eye, _v1);
    const dx = focus[0] - eye[0], dy = focus[1] - eye[1], dz = focus[2] - eye[2];
    const dl = Math.hypot(dx, dy, dz) || 1;
    const sp = TUNE.wasp.boltSpreadDeg * PI / 180;
    const dir = [dx / dl + rr(-sp, sp), dy / dl + rr(-sp, sp), dz / dl + rr(-sp, sp)];
    counters.fires++;
    G.events.emit('enemy:fire', { enemy: e.id, type: 'wasp', origin: eye, dir });
    spawnBolt(eye, dir, TUNE.wasp.boltSpeed, TUNE.wasp.boltDamage, 'wasp', e.id);
  }

  // ——— Phase 11: wasp 3D static obstacle avoidance (never flies through shed walls / roof, containers or tanks) ———
  // Static expanded AABBs come from the real level colliders (tall/solid pieces only) + a shed roof/attic block +
  // the flight envelope. Steering (wider shell) slides the wasp along faces; the hard push-out (r = 0.65 m) guarantees
  // the body never ends a frame inside an obstacle.
  const WASP_R = 0.65;
  const WASP_AVOID_R = 0.98;
  const WASP_SKIP_TAGS = new Set(['rail', 'jetty_rail', 'parapet', 'boarding_stop', 'roof_stop', 'roof_edge', 'stair', 'stair_rail', 'stair_col', 'stair_module', 'boundary', 'seawall', 'quay', 'shed_floor', 'jetty', 'jetty_lamp', 'deck_light', 'fence_panel']);
  let _waspObs = null;
  function getWaspObstacles() {
    if (_waspObs) return _waspObs;
    const out = [];
    const lv = G.modules.level;
    if (lv && lv.stub !== true && Array.isArray(lv.colliders)) {
      for (const c of lv.colliders) {
        const t = c.tag || '';
        if (WASP_SKIP_TAGS.has(t)) continue;
        if (c.max[1] < 1.35 || c.max[1] <= -0.2) continue;   // low cover sits below the flight band
        out.push({ minx: c.min[0], miny: c.min[1], minz: c.min[2], maxx: c.max[0], maxy: c.max[1], maxz: c.max[2], tag: t });
      }
    }
    // shed gable roof + attic volume (not a player collider): wasps go around the hall or through the portal / west door
    out.push({ minx: 9.8, miny: 11.3, minz: -28.2, maxx: 38.2, maxy: 14.75, maxz: -3.8, tag: 'shed_roof' });
    // flight envelope: opaque yard fences, north seawall line, sea limit, and the yard slab itself (never dive through it)
    out.push({ minx: -50, miny: -2, minz: -40, maxx: -39.55, maxy: 40, maxz: 56, tag: 'bound' });
    out.push({ minx: 39.55, miny: -2, minz: -40, maxx: 50, maxy: 40, maxz: 56, tag: 'bound' });
    out.push({ minx: -50, miny: -2, minz: -40, maxx: 50, maxy: 40, maxz: -29.75, tag: 'bound' });
    out.push({ minx: -50, miny: -12, minz: -40, maxx: 50, maxy: -0.6, maxz: 56, tag: 'ground' });
    _waspObs = out;
    return out;
  }
  function faceNormalOf(o, x, y, z, pad) {
    const dl = x - (o.minx - pad), dr = (o.maxx + pad) - x;
    const db = y - (o.miny - pad), dtp = (o.maxy + pad) - y;
    const dn = z - (o.minz - pad), df = (o.maxz + pad) - z;
    let best = dtp, nx = 0, ny = 1, nz = 0;
    if (db < best) { best = db; nx = 0; ny = -1; nz = 0; }
    if (dl < best) { best = dl; nx = -1; ny = 0; nz = 0; }
    if (dr < best) { best = dr; nx = 1; ny = 0; nz = 0; }
    if (dn < best) { best = dn; nx = 0; ny = 0; nz = -1; }
    if (df < best) { best = df; nx = 0; ny = 0; nz = 1; }
    return [nx, ny, nz];
  }
  function waspAvoid(e, dt) {
    const obs = getWaspObstacles();
    const vx = e.vel[0], vy = e.vel[1], vz = e.vel[2];
    const sp = Math.hypot(vx, vy, vz);
    const look = 0.30 + sp * 0.26; // forward look-ahead (s): anticipation at hover → ~2.2 m at max speed
    const px = e.pos[0] + vx * look, py = e.pos[1] + vy * look, pz = e.pos[2] + vz * look;
    for (const o of obs) {
      const pad = WASP_AVOID_R;
      if (px > o.minx - pad && px < o.maxx + pad && py > o.miny - pad && py < o.maxy + pad && pz > o.minz - pad && pz < o.maxz + pad) {
        const n = faceNormalOf(o, px, py, pz, pad);
        const vn = vx * n[0] + vy * n[1] + vz * n[2];
        if (vn < 0) { e.vel[0] -= vn * n[0]; e.vel[1] -= vn * n[1]; e.vel[2] -= vn * n[2]; }
        e.vel[0] += n[0] * 6.0 * dt; e.vel[1] += n[1] * 6.0 * dt; e.vel[2] += n[2] * 6.0 * dt;
        countersExtra.waspSteers++;
        break;
      }
    }
  }
  function waspPushOut(e) {
    const obs = getWaspObstacles();
    const r = WASP_R;
    for (let pass = 0; pass < 3; pass++) {
      let hit = false;
      for (const o of obs) {
        if (e.pos[0] > o.minx - r && e.pos[0] < o.maxx + r && e.pos[1] > o.miny - r && e.pos[1] < o.maxy + r && e.pos[2] > o.minz - r && e.pos[2] < o.maxz + r) {
          const n = faceNormalOf(o, e.pos[0], e.pos[1], e.pos[2], r);
          const pen = n[0] !== 0 ? (n[0] > 0 ? (o.maxx + r) - e.pos[0] : e.pos[0] - (o.minx - r))
            : n[1] !== 0 ? (n[1] > 0 ? (o.maxy + r) - e.pos[1] : e.pos[1] - (o.miny - r))
              : (n[2] > 0 ? (o.maxz + r) - e.pos[2] : e.pos[2] - (o.minz - r));
          e.pos[0] += n[0] * pen; e.pos[1] += n[1] * pen; e.pos[2] += n[2] * pen;
          const vn = e.vel[0] * n[0] + e.vel[1] * n[1] + e.vel[2] * n[2];
          if (vn < 0) { e.vel[0] -= vn * n[0] * 1.02; e.vel[1] -= vn * n[1] * 1.02; e.vel[2] -= vn * n[2] * 1.02; }
          countersExtra.waspBlocked++;
          hit = true;
        }
      }
      if (!hit) break;
    }
    if (e.pos[1] < 1.15) { e.pos[1] = 1.15; if (e.vel[1] < 0) e.vel[1] = 0; }
  }

  function updateWasp(e, dt) {
    const def = TUNE.wasp;
    const focus = focusPoint();
    const g = e.group, bones = e.bones;
    if (e.state === 'active') {
      // ——— PD flight controller toward orbit / hover anchor ———
      let tx, ty, tz;
      if (e.passive || e.patrol || fireFrozen) {
        const a = e.hoverAnchor || e.pos;
        tx = a[0] + Math.sin(time * 0.7 + e.phase) * 0.25;
        ty = a[1] + Math.sin(time * 1.6 + e.phase) * 0.10;
        tz = a[2] + Math.cos(time * 0.9 + e.phase) * 0.25;
      } else {
        e.orbitA += def.orbitSpeed * e.orbitDir * dt;
        const Rr = def.orbitRadius;
        const fpx = focus[0], fpz = focus[2];
        const py = (G.modules.player && G.modules.player.stub !== true ? G.modules.player.pos[1] : 0);
        tx = fpx + Math.sin(e.orbitA) * Rr;
        tz = fpz + Math.cos(e.orbitA) * Rr;
        ty = py + clamp(e.hoverY, def.hoverHeight[0], def.hoverHeight[1]);
        // keep minimum range
        const ddx = e.pos[0] - fpx, ddz = e.pos[2] - fpz, dd = Math.hypot(ddx, ddz) || 1;
        if (dd < def.minRange) { tx = fpx + ddx / dd * def.minRange; tz = fpz + ddz / dd * def.minRange; }
      }
      let dvx = (tx - e.pos[0]) * 1.35, dvy = (ty - e.pos[1]) * 1.35, dvz = (tz - e.pos[2]) * 1.35;
      const dvl = Math.hypot(dvx, dvy, dvz);
      if (dvl > def.maxSpeed) { const k = def.maxSpeed / dvl; dvx *= k; dvy *= k; dvz *= k; }
      let ax = (dvx - e.vel[0]) * def.drag * 1.6, ay = (dvy - e.vel[1]) * def.drag * 1.6, az = (dvz - e.vel[2]) * def.drag * 1.6;
      const al = Math.hypot(ax, ay, az);
      if (al > def.accel) { const k = def.accel / al; ax *= k; ay *= k; az *= k; }
      e.vel[0] += ax * dt; e.vel[1] += ay * dt; e.vel[2] += az * dt;
      waspAvoid(e, dt);
      e.pos[0] += e.vel[0] * dt; e.pos[1] += e.vel[1] * dt; e.pos[2] += e.vel[2] * dt;
      waspPushOut(e);
      e.acc = [ax, ay, az];
      // face travel velocity when moving, else face focus
      const sp = Math.hypot(e.vel[0], e.vel[2]);
      const yawT = (e.passive || fireFrozen) ? Math.atan2(-(focus[0] - e.pos[0]), -(focus[2] - e.pos[2])) : (sp > 1.2 ? Math.atan2(-e.vel[0], -e.vel[2]) : Math.atan2(-(focus[0] - e.pos[0]), -(focus[2] - e.pos[2])));
      e.yaw = turnToward(e.yaw, yawT, 2.6 * dt);
      // tilt from horizontal acceleration (in heading frame)
      const fx = -Math.sin(e.yaw), fz = -Math.cos(e.yaw), rx = Math.cos(e.yaw), rz = -Math.sin(e.yaw);
      const aF = ax * fx + az * fz, aR = ax * rx + az * rz;
      const tiltMax = def.tiltMaxDeg * PI / 180;
      const tgtX = -clamp(aF / def.accel, -1, 1) * tiltMax, tgtZ = -clamp(aR / def.accel, -1, 1) * tiltMax;
      e.tiltX += (tgtX - e.tiltX) * Math.min(1, dt * 7);
      e.tiltZ += (tgtZ - e.tiltZ) * Math.min(1, dt * 7);
      e.spin += (26 - e.spin) * Math.min(1, dt * 5);
    } else if (e.state === 'dying') {
      // ——— dying: one rotor gone → tumble & fall (wreck state below only ages the timer) ———
      e.dyingT += dt;
      e.spin *= Math.max(0, 1 - 1.25 * dt);
      e.vel[1] -= def.crashGravity * dt;
      e.vel[0] *= Math.max(0, 1 - 0.5 * dt); e.vel[2] *= Math.max(0, 1 - 0.5 * dt);
      e.pos[0] += e.vel[0] * dt; e.pos[1] += e.vel[1] * dt; e.pos[2] += e.vel[2] * dt;
      e.yaw += e.dYaw * dt;
      e.dRot[0] += e.dRot[0] * dt * 0.4; e.dRot[1] += e.dRot[1] * dt * 0.4;
      const gy = groundYAt(e.pos[0], e.pos[2], e.pos[1]);
      if (e.pos[1] <= gy + 0.22) {
        e.pos[1] = gy + 0.18;
        e.state = 'wreck'; e.wreckT = 0;
        counters.explosions++;
        G.events.emit('explosion', { pos: [e.pos[0], gy + 0.15, e.pos[2]], radius: 2.6, source: 'wasp' });
        e.group.visible = false;
        return;
      }
    }
    // ——— root + body pose ———
    g.position.set(e.pos[0], e.pos[1], e.pos[2]);
    g.rotation.y = e.yaw;
    const body = bones.body;
    if (e.state === 'active') {
      body.position.y = Math.sin(time * 2.3 + e.phase) * 0.03;
      body.rotation.x = e.tiltX; body.rotation.z = e.tiltZ;
    } else if (e.state === 'dying') {
      body.position.y = 0; body.rotation.x += e.dRot[0] * dt; body.rotation.z += e.dRot[1] * dt;
    }
    // rotors (one snapped rotor kept at 0.0001)
    for (let i = 0; i < 4; i++) {
      const rb = bones[ROTOR_NAMES[i]];
      if (i !== e.rotorDead) rb.rotation.y += dt * e.spin * ROTOR_MULT[i];
    }
    g.updateMatrixWorld(true);
    // ——— 2-axis gimbal: aim world-space at focus, body tilt subtracted by transforming into body frame ———
    if (e.state === 'active') {
      bones.gimbal_yaw.getWorldPosition(_v1);
      _v2.set(focus[0] - _v1.x, focus[1] - _v1.y, focus[2] - _v1.z).normalize();
      body.getWorldQuaternion(_q1).invert();
      _v2.applyQuaternion(_q1);
      const yawG = Math.atan2(-_v2.x, -_v2.z);
      const pitchG = Math.atan2(_v2.y, Math.hypot(_v2.x, _v2.z));
      bones.gimbal_yaw.rotation.y = yawG;
      bones.gimbal_pitch.rotation.x = clamp(pitchG, -1.2, 0.5);
    }
    // ——— LEDs (bone scale toggles: geometry never rebuilt) ———
    const navOn = Math.sin(time * 4.6 + e.phase) > 0.15;
    bones.beacon.scale.setScalar((e.state === 'active' && navOn) ? 1 : 0.0001);
    const teleOn = e.tg.active && Math.sin(time * 52) > 0;
    bones.tele.scale.setScalar(teleOn ? 1 : 0.0001);
    if (e.state === 'wreck') {
      e.wreckT += dt;
      if (e.wreckT > 4.0) removeEnemy(e);
      return;
    }
    if (e.state !== 'active' || e.passive || fireFrozen) return;
    // ——— AI: sight, telegraph, burst ———
    const eye = boneWorld(bones.eye, _v3);
    const dx = focus[0] - eye[0], dy = focus[1] - eye[1], dz = focus[2] - eye[2];
    const dist = Math.hypot(dx, dy, dz);
    if (!e.alerted && dist < DIR.sightRange && losCached(e, eye, focus, dt)) { e.alerted = true; G.events.emit('enemy:alert', { enemy: e.id, pos: e.pos.slice() }); }
    e.cooldown = Math.max(0, e.cooldown - dt);
    if (e.tg.active) {
      e.tg.t += dt;
      if (e.tg.t >= e.tg.dur) {
        e.tg.active = false;
        e.burstLeft = def.fireBurst; e.burstT = 0; e.cooldown = def.fireIntervalSec;
      }
    }
    if (e.burstLeft > 0) {
      e.burstT -= dt;
      while (e.burstT <= 0 && e.burstLeft > 0) { waspFireBolt(e, focus); e.burstLeft--; e.burstT += def.burstGapSec; }
      if (e.burstLeft <= 0) releaseToken(e);
    } else if (!e.tg.active && e.alerted && e.cooldown <= 0 && dist < 32 && losCached(e, eye, focus, dt)) {
      if (requestToken(e)) startTelegraph(e, 'burst', def.telegraphSec);
    }
  }

  // ————————————————————————————————————————————————————————————
  // HOUND update — procedural gait, 3-DOF analytic IK, terrain posture, servo turret, lunge/burst
  // ————————————————————————————————————————————————————————————
  function houndFireBolt(e, focus) {
    const gun = boneWorld(e.bones.gun, _v1);
    e.bones.gun.getWorldQuaternion(_q1);
    _v2.set(0, 0, -0.29).applyQuaternion(_q1);
    const mz = [gun[0] + _v2.x, gun[1] + _v2.y, gun[2] + _v2.z];
    const dx = focus[0] - mz[0], dy = focus[1] - mz[1], dz = focus[2] - mz[2];
    const dl = Math.hypot(dx, dy, dz) || 1;
    const sp = TUNE.hound.rangedSpreadDeg * PI / 180;
    const dir = [dx / dl + rr(-sp, sp), dy / dl + rr(-sp, sp), dz / dl + rr(-sp, sp)];
    counters.fires++;
    G.events.emit('enemy:fire', { enemy: e.id, type: 'hound', origin: mz, dir });
    spawnBolt(mz, dir, TUNE.hound.boltSpeed, TUNE.hound.rangedDamage, 'hound', e.id);
  }

  function solveHoundLeg(e, leg, foot) {
    const hip = e.bones['hip_' + leg.key], thigh = e.bones['thigh_' + leg.key], shin = e.bones['shin_' + leg.key];
    hip.getWorldPosition(_v1);
    _v2.set(foot[0] - _v1.x, foot[1] - _v1.y, foot[2] - _v1.z);
    e.bones.body.getWorldQuaternion(_q1).invert();
    _v2.applyQuaternion(_q1);
    const tx = _v2.x, ty = _v2.y, tz = _v2.z;
    const L1 = HOUND_IK.L1, L2 = HOUND_IK.L2;
    const d = Math.max(1e-3, Math.hypot(tx, ty));
    const alpha = Math.atan2(tx, Math.max(0.02, -ty));
    const f = -tz; // forward (+ = ahead along -Z)
    const D = clamp(Math.hypot(d, f), 0.14, L1 + L2 - 0.004);
    const cosK = clamp((L1 * L1 + L2 * L2 - D * D) / (2 * L1 * L2), -1, 1);
    const knee = PI - Math.acos(cosK);
    const gamma = Math.atan2(f, d);
    const phi = gamma + Math.atan2(L2 * Math.sin(knee), L1 + L2 * Math.cos(knee));
    hip.rotation.set(0, 0, alpha);
    thigh.rotation.set(phi, 0, 0);
    shin.rotation.set(-knee, 0, 0);
  }

  function placeHoundLegs(e, dt) {
    // root/body transform already set & matrixWorld updated before calling
    for (const leg of e.legs) solveHoundLeg(e, leg, [leg.fx, leg.fy, leg.fz]);
  }

  function updateHound(e, dt) {
    const def = TUNE.hound;
    const focus = focusPoint();
    const g = e.group, bones = e.bones;
    if (e.state === 'dying' || e.state === 'wreck') {
      e.dyingT += dt;
      const k = smooth01(e.dyingT / 0.5);
      g.position.set(e.pos[0], e.pos[1], e.pos[2]);
      g.rotation.y = e.yaw;
      bones.body.position.y = lerp(HOUND_IK.bodyY, 0.24, k);
      bones.body.rotation.x = lerp(e.pitchS.x, -0.08, k);
      bones.body.rotation.z = lerp(e.rollS.x, 0.42 * e.dyingRoll, k);
      bones.beacon.scale.setScalar(0.0001); bones.tele.scale.setScalar(0.0001);
      if (e.dyingT > 2.2) bones.core.scale.setScalar(0.0001);
      g.updateMatrixWorld(true);
      for (const leg of e.legs) solveHoundLeg(e, leg, [leg.fx, leg.fy, leg.fz]);
      g.updateMatrixWorld(true);
      if (e.state === 'dying') { e.state = 'wreck'; e.wreckT = 0; }
      else { e.wreckT += dt; if (e.wreckT > def.wreckLifeSec) removeEnemy(e); }
      return;
    }
    // ——— steering ———
    let desiredSpeed = 0, dirX = 0, dirZ = 0;
    e.los = true;
    if (fireFrozen) {
      e.los = false; // debrief: hold position, no steering, no attacks
    } else if (e.passive) {
      if (e.patrol) {
        const pts = e.patrol.pts;
        let wp = pts[e.patrol.i % pts.length];
        let dx = wp[0] - e.pos[0], dz = wp[1] - e.pos[2];
        let dl = Math.hypot(dx, dz);
        if (dl < 0.5) { e.patrol.i = (e.patrol.i + 1) % pts.length; wp = pts[e.patrol.i % pts.length]; dx = wp[0] - e.pos[0]; dz = wp[1] - e.pos[2]; dl = Math.hypot(dx, dz) || 1; }
        dirX = dx / dl; dirZ = dz / dl; desiredSpeed = e.patrol.speed || def.walkSpeed;
      }
      e.los = false;
    } else {
      const dx = focus[0] - e.pos[0], dz = focus[2] - e.pos[2];
      const dist = Math.hypot(dx, dz);
      e.distFocus = dist;
      const headP = boneWorld(bones.head, _v1);
      e.los = losCached(e, [headP[0], headP[1] + 0.05, headP[2]], focus, dt);
      if (!e.alerted && (dist < DIR.hearRadius) && (e.los || dist < 11)) { e.alerted = true; G.events.emit('enemy:alert', { enemy: e.id, pos: e.pos.slice() }); }
      if (e.lunge.active) {
        // lunge in progress: advance timer, resolve the single bite check, then release the token + cooldown
        e.lunge.t += dt;
        if (!e.lunge.biteDone && e.lunge.t >= 0.08 && e.lunge.t <= 0.34) {
          const pd = Math.hypot(focus[0] - e.pos[0], focus[2] - e.pos[2]);
          if (pd < 1.9) {
            e.lunge.biteDone = true;
            counters.biteHits++;
            G.events.emit('enemy:melee', { enemy: e.id, dmg: def.biteDamage, type: 'hound' });
            const pl = G.modules.player;
            if (pl && pl.stub !== true && !pl.dead) pl.damage(def.biteDamage, 'hound_bite', [e.lunge.dirX, 0, e.lunge.dirZ]);
            e.antX.v += 4; e.pitchS.v -= 1.6;
          }
        }
        if (e.lunge.t >= 0.36) { e.lunge.active = false; releaseToken(e); e.biteCd = def.biteCooldownSec; }
        dirX = e.lunge.dirX; dirZ = e.lunge.dirZ; desiredSpeed = e.lunge.active ? def.lungeSpeed : 0;
      } else {
        let tx = focus[0], tz = focus[2];
        if (!e.los) {
          // physics.navGrid pathfinding to the player when line-of-sight is broken
          e.navT -= dt;
          const ph = P();
          if (ph && ph.stub !== true && typeof ph.findNavPath === 'function') {
            if (e.navT <= 0 || !e.nav || !e.nav.length) {
              e.navT = 0.6;
              const r = ph.findNavPath([e.pos[0], 0.1, e.pos[2]], [focus[0], 0.1, focus[2]]);
              e.nav = r.reachable && r.path && r.path.length > 1 ? r.path.slice(1) : null;
            }
            if (e.nav && e.nav.length) {
              const wp = e.nav[0];
              if (Math.hypot(wp.x - e.pos[0], wp.z - e.pos[2]) < 0.42) e.nav.shift();
              if (e.nav.length) { tx = e.nav[0].x; tz = e.nav[0].z; }
            }
          }
        } else e.nav = null;
        const ddx = tx - e.pos[0], ddz = tz - e.pos[2], dl = Math.hypot(ddx, ddz) || 1;
        dirX = ddx / dl; dirZ = ddz / dl;
        if (dist < 2.7 && e.los) desiredSpeed = 0;
        else desiredSpeed = (e.nav && e.nav.length) ? def.runSpeed : (dist < 11 ? def.runSpeed : def.sprintSpeed);
        if (dist > 30) desiredSpeed = def.runSpeed;
        // ——— attack state machine ———
        e.cooldown = Math.max(0, e.cooldown - dt); e.biteCd = Math.max(0, e.biteCd - dt);
        if (e.tg.active) {
          e.tg.t += dt;
          if (e.tg.t >= e.tg.dur) {
            e.tg.active = false;
            if (e.tg.type === 'lunge') {
              e.lunge = { active: true, t: 0, dirX: -Math.sin(e.yaw), dirZ: -Math.cos(e.yaw), biteDone: false };
            } else {
              e.burstLeft = def.rangedBurst; e.burstT = 0; e.cooldown = def.rangedIntervalSec;
            }
          }
        } else if (e.burstLeft > 0) {
          e.burstT -= dt;
          while (e.burstT <= 0 && e.burstLeft > 0) { houndFireBolt(e, focus); e.burstLeft--; e.burstT += def.rangedGapSec; }
          if (e.burstLeft <= 0) releaseToken(e);
        } else if (e.alerted) {
          // acquire token & telegraph (0.45 s) before either lunge or burst
          if (dist <= def.lungeRange && e.biteCd <= 0) {
            if (requestToken(e)) startTelegraph(e, 'lunge', def.telegraphSec);
          } else if (e.los && dist <= def.rangedRange && dist > 2.2 && e.cooldown <= 0) {
            if (requestToken(e)) startTelegraph(e, 'burst', def.telegraphSec);
          }
        }
      }
    }
    // ——— integrate motion ———
    const acc = def.accel;
    e.speed += clamp(desiredSpeed - e.speed, -acc * dt * 1.6, acc * dt);
    if (e.speed < 0.02) e.speed = 0;
    if (e.lunge.active) {
      const fx = e.lunge.dirX, fz = e.lunge.dirZ;
      let nx = e.pos[0] + fx * def.lungeSpeed * dt, nz = e.pos[2] + fz * def.lungeSpeed * dt;
      const ph = P();
      if (ph && ph.stub !== true && typeof ph.resolveHorizontal === 'function') {
        const r = ph.resolveHorizontal(e.pos, nx - e.pos[0], nz - e.pos[2], e.pos[1], 0.45, 1.0, 0.35);
        nx = r.x; nz = r.z;
      }
      if (footingOk(nx, nz, e.pos[1], 0.42)) { e.pos[0] = nx; e.pos[2] = nz; e.speed = def.lungeSpeed; }
      else {
        // lunge vetoed by rail / shoreline / air: abort the dash, release the token and cool down (never leaps into the sea)
        e.lunge.active = false; releaseToken(e); e.biteCd = def.biteCooldownSec; e.speed = 0;
      }
    } else if (e.speed > 0.02 && (dirX || dirZ)) {
      e.yaw = turnToward(e.yaw, Math.atan2(-dirX, -dirZ), def.turnRateDeg * PI / 180 * dt);
      const fx = -Math.sin(e.yaw), fz = -Math.cos(e.yaw);
      let nx = e.pos[0] + fx * e.speed * dt, nz = e.pos[2] + fz * e.speed * dt;
      const ph = P();
      if (ph && ph.stub !== true && typeof ph.resolveHorizontal === 'function') {
        const r = ph.resolveHorizontal(e.pos, nx - e.pos[0], nz - e.pos[2], e.pos[1], 0.45, 1.0, 0.35);
        nx = r.x; nz = r.z;
      }
      if (footingOk(nx, nz, e.pos[1], 0.42)) { e.pos[0] = nx; e.pos[2] = nz; e.nav = e.nav; }
      else if (e.nav && e.nav.length) { e.nav = null; e.navT = 0; } // blocked by rail / water edge → re-path
    } else if (!e.passive && !fireFrozen && e.distFocus < 8) {
      e.yaw = turnToward(e.yaw, Math.atan2(-(focus[0] - e.pos[0]), -(focus[2] - e.pos[2])), def.turnRateDeg * PI / 180 * dt);
    }
    { const gyC = groundYAt(e.pos[0], e.pos[2], e.pos[1]); e.pos[1] += (gyC - e.pos[1]) * Math.min(1, dt * 9); if (Math.abs(gyC - e.pos[1]) < 0.002) e.pos[1] = gyC; }
    // ——— sea / off-map guard: an active hound must always stand on a real supported surface (land, deck y=3.2, under-deck y=0, stairs, roof) ———
    if (e.pos[1] < -0.5 || !footingOk(e.pos[0], e.pos[2], e.pos[1], 0.42)) { houndSeaDestroy(e); return; }
    // ——— gait: procedural trot — diagonal pairs (FL+RR / FR+RL) strictly alternate; a pair swings when its planted feet lag ———
    const cy = Math.cos(e.yaw), sy = Math.sin(e.yaw);
    const lead = e.speed * 0.26;
    const stride = def.strideLength * (e.speed > 5 ? 1.15 : 0.95);
    const groupSwinging = [false, false];
    for (const leg of e.legs) if (leg.swing > 0) groupSwinging[leg.group] = true;
    const want = [false, false];
    for (const leg of e.legs) {
      if (leg.swing > 0) continue;
      leg.idealX = e.pos[0] + cy * leg.lx + sy * leg.lz + (-sy) * lead;
      leg.idealZ = e.pos[2] - sy * leg.lx + cy * leg.lz + (-cy) * lead;
      leg.err = Math.hypot(leg.px - leg.idealX, leg.pz - leg.idealZ);
      if (e.speed >= 0.15 && leg.err > stride * 0.46) want[leg.group] = true;
    }
    for (const leg of e.legs) {
      if (leg.swing > 0) {
        leg.swing += dt / leg.dur;
        const s = smooth01(leg.swing);
        leg.fx = lerp(leg.from[0], leg.to[0], s);
        leg.fy = lerp(leg.from[1], leg.to[1], s) + Math.sin(PI * clamp(leg.swing, 0, 1)) * (e.speed > 5 ? 0.16 : 0.10);
        leg.fz = lerp(leg.from[2], leg.to[2], s);
        if (leg.swing >= 1) {
          leg.swing = 0; leg.px = leg.to[0]; leg.py = leg.to[1]; leg.pz = leg.to[2];
          leg.fx = leg.px; leg.fy = leg.py; leg.fz = leg.pz;
          leg.justLanded = true;
        }
        continue;
      }
      // idle re-ground (snap planted foot to terrain height if the floor changed)
      const gyP = groundYAt(leg.px, leg.pz, leg.py + 0.2);
      if (e.speed < 0.15) {
        if (Math.abs(gyP - leg.py) > 0.025) { leg.py = gyP; leg.fy = gyP; }
      } else if (want[leg.group] && !groupSwinging[0] && !groupSwinging[1] && (want[1 - leg.group] ? e.lastSwingGroup !== leg.group : true)) {
        // start swing for this diagonal pair (when both pairs want to step, the pair that did not swing last goes first)
        leg.from = [leg.fx, leg.fy, leg.fz];
        const txw = leg.idealX + (-sy) * stride * 0.22, tzw = leg.idealZ + (-cy) * stride * 0.22;
        const tyw = groundYAt(txw, tzw, e.pos[1] + 0.2);
        leg.to = [txw, tyw, tzw];
        leg.dur = clamp((stride * 1.05) / Math.max(e.speed, 2.2), 0.16, 0.46);
        leg.swing = 0.0001;
        groupSwinging[leg.group] = true;
        e.lastSwingGroup = leg.group;
        // mirror partner leg in the same diagonal group starts too
        for (const o of e.legs) {
          if (o !== leg && o.group === leg.group && !(o.swing > 0)) {
            const oix = e.pos[0] + cy * o.lx + sy * o.lz + (-sy) * lead;
            const oiz = e.pos[2] - sy * o.lx + cy * o.lz + (-cy) * lead;
            o.from = [o.fx, o.fy, o.fz];
            o.to = [oix + (-sy) * stride * 0.22, groundYAt(oix + (-sy) * stride * 0.22, oiz + (-cy) * stride * 0.22, e.pos[1] + 0.2), oiz + (-cy) * stride * 0.22];
            o.dur = leg.dur; o.swing = 0.0001;
          }
        }
      }
      if (leg.swing === 0) { leg.fx = leg.px; leg.fy = leg.py; leg.fz = leg.pz; }
    }
    // emit enemy:step on each footfall (pair lands together with the diagonal gait)
    for (const leg of e.legs) {
      if (leg.justLanded) {
        leg.justLanded = false;
        counters.steps++;
        const px = leg.px, py = leg.py, pz = leg.pz;
        G.events.emit('enemy:step', { enemy: e.id, pos: [+px.toFixed(2), +py.toFixed(2), +pz.toFixed(2)], surface: surfaceAt(px, pz, py) });
      }
    }
    e.gaitPhase += dt * (e.speed > 0.2 ? clamp(e.speed / 2.2, 0.8, 3.2) : 0);
    // ——— terrain posture + springs (pitch/roll from foot-plane, antenna whip) ———
    const cw = Math.cos(e.yaw), sw = Math.sin(e.yaw);
    const gAt = (lx, lz) => groundYAt(e.pos[0] + cw * lx + sw * lz, e.pos[2] - sw * lx + cw * lz, e.pos[1] + 0.2);
    const gFL = gAt(-HOUND_IK.hipX, HOUND_IK.hipZF), gFR = gAt(HOUND_IK.hipX, HOUND_IK.hipZF);
    const gRL = gAt(-HOUND_IK.hipX, HOUND_IK.hipZR), gRR = gAt(HOUND_IK.hipX, HOUND_IK.hipZR);
    const tgtPitch = Math.atan2((gFL + gFR) * 0.5 - (gRL + gRR) * 0.5, 0.64);
    const tgtRoll = Math.atan2((gFR + gRR) * 0.5 - (gFL + gRL) * 0.5, 0.48);
    e.lungePitch = e.lunge.active ? -0.12 : 0;
    stepSpring(e.pitchS, tgtPitch + e.lungePitch, dt);
    stepSpring(e.rollS, tgtRoll, dt);
    stepSpring(e.antX, 0, dt); stepSpring(e.antZ, 0, dt);
    // antenna sway from lateral accel/turn
    e.antX.v += (-e.speed * 0.05 * Math.sin(e.yaw - (e.prevYaw || e.yaw))) * 0 + 0;
    e.prevYaw = e.yaw;
    // ——— root + body pose ———
    g.position.set(e.pos[0], e.pos[1], e.pos[2]);
    g.rotation.y = e.yaw;
    const bob = 0.016 * Math.sin(e.gaitPhase * TAU) * clamp(e.speed / 3, 0, 1);
    bones.body.position.set(0, HOUND_IK.bodyY + bob, 0);
    bones.body.rotation.set(e.pitchS.x, 0, e.rollS.x);
    g.updateMatrixWorld(true);
    // ——— 3-DOF leg IK ———
    placeHoundLegs(e, dt);
    // ——— neck/head/turret aim ———
    bones.neck.rotation.x = clamp(e.pitchS.x * 0.6, -0.4, 0.4) + Math.sin(time * 1.7 + e.id) * 0.03;
    bones.head.rotation.x = -clamp(e.pitchS.x * 0.4, -0.3, 0.3) + 0.04;
    bones.turret.getWorldPosition(_v1);
    _v2.set(focus[0] - _v1.x, focus[1] - _v1.y, focus[2] - _v1.z).normalize();
    bones.body.getWorldQuaternion(_q1).invert();
    _v2.applyQuaternion(_q1);
    const tyaw = Math.atan2(-_v2.x, -_v2.z), tpitch = Math.atan2(_v2.y, Math.hypot(_v2.x, _v2.z));
    bones.turret.rotation.y = clamp(wrapAngle(tyaw - bones.neck.rotation.y * 0), -1.15, 1.15);
    bones.gun.rotation.x = clamp(tpitch, -0.5, 0.6);
    bones.antenna.rotation.x = 0.10 + e.antX.x * 0.35;
    bones.antenna.rotation.z = e.antZ.x * 0.35;
    // ——— LEDs ———
    const navOn = Math.sin(time * 4.0 + e.id) > 0.2;
    bones.beacon.scale.setScalar(navOn ? 1 : 0.0001);
    bones.tele.scale.setScalar((e.tg.active && Math.sin(time * 52) > 0) ? 1 : 0.0001);
    g.updateMatrixWorld(true);
  }

  // ————————————————————————————————————————————————————————————
  // SENTRY update — slew yaw/pitch servos, telegraph, 5-bolt burst
  // ————————————————————————————————————————————————————————————
  function sentryFireBolt(e, focus) {
    e.bones.pitch.getWorldPosition(_v1);
    e.bones.pitch.getWorldQuaternion(_q1);
    _v2.set(0, 0, -0.90).applyQuaternion(_q1);
    const mz = [_v1.x + _v2.x, _v1.y + _v2.y, _v1.z + _v2.z];
    const dx = focus[0] - mz[0], dy = focus[1] - mz[1], dz = focus[2] - mz[2];
    const dl = Math.hypot(dx, dy, dz) || 1;
    const sp = TUNE.sentry.boltSpreadDeg * PI / 180;
    const dir = [dx / dl + rr(-sp, sp), dy / dl + rr(-sp, sp), dz / dl + rr(-sp, sp)];
    counters.fires++;
    G.events.emit('enemy:fire', { enemy: e.id, type: 'sentry', origin: mz, dir });
    spawnBolt(mz, dir, TUNE.sentry.boltSpeed, TUNE.sentry.boltDamage, 'sentry', e.id);
  }

  function updateSentry(e, dt) {
    const def = TUNE.sentry;
    const focus = focusPoint();
    const g = e.group, bones = e.bones;
    if (e.state === 'dying' || e.state === 'wreck') {
      e.dyingT += dt;
      if (!e.boomFired) {
        e.boomT = (e.boomT || 0) + dt;
        if (e.boomT >= 0.15) {
          e.boomFired = true; counters.explosions++; counters.sentryBlasts++;
          const gy = e.seat && e.seat.found ? e.seat.baseY : e.pos[1] - 1.545; // measured mount base floor/deck height for the scorch decal
          G.events.emit('explosion', { pos: [e.pos[0], e.pos[1] + 0.45, e.pos[2]], radius: 3.4, source: 'sentry', large: true, groundY: gy });
        }
      }
      const k = smooth01(e.dyingT / 0.7);
      bones.yaw.rotation.z = lerp(0, 0.24, k);
      bones.yaw.position.y = 0.86 - 0.10 * k;
      bones.pitch.rotation.x = lerp(e.pitch, -0.38, k);
      bones.tele.scale.setScalar(0.0001); bones.beacon.scale.setScalar(0.0001);
      g.updateMatrixWorld(true);
      if (e.state === 'dying' && e.dyingT >= 0.7) { e.state = 'wreck'; e.wreckT = 0; }
      else if (e.state === 'wreck') { e.wreckT += dt; if (e.wreckT > 28.0) removeEnemy(e); }
      return;
    }
    // aim vector from pitch pivot
    bones.pitch.getWorldPosition(_v1);
    _v2.set(focus[0] - _v1.x, focus[1] - _v1.y, focus[2] - _v1.z);
    const dist = _v2.length();
    const yawT = Math.atan2(-_v2.x, -_v2.z);
    const pitT = clamp(Math.atan2(_v2.y, Math.hypot(_v2.x, _v2.z)), def.pitchLimitDeg[0] * PI / 180, def.pitchLimitDeg[1] * PI / 180);
    if (e.passive || fireFrozen) {
      e.yaw = e.baseYaw + Math.sin(time * 0.65 + e.id) * 0.55;
      e.pitch += (Math.sin(time * 0.9 + e.id * 2.1) * 0.12 - e.pitch) * Math.min(1, dt * 3);
      e.demoT += dt;
      if (!fireFrozen && !e.tg.active && e.demoT > 3.3) { e.demoT = 0; e.tg = { active: true, t: 0, dur: def.telegraphSec, type: 'demo' }; }
      if (e.tg.active) { e.tg.t += dt; if (e.tg.t >= e.tg.dur) e.tg.active = false; }
    } else {
      e.yaw = turnToward(e.yaw, yawT, def.yawRateDeg * PI / 180 * dt);
      e.pitch += clamp(pitT - e.pitch, -1.4 * dt, 1.4 * dt);
      const aimErr = Math.abs(wrapAngle(yawT - e.yaw)) + Math.abs(pitT - e.pitch) * 0.6;
      e.distFocus = dist; e.aimErr = aimErr;
      e.cooldown = Math.max(0, e.cooldown - dt);
      const muzzleP = boneWorld(bones.pitch, _v1);
      if (!e.alerted && dist < def.engageRange && losCached(e, muzzleP, focus, dt)) { e.alerted = true; G.events.emit('enemy:alert', { enemy: e.id, pos: e.pos.slice() }); }
      if (e.tg.active) {
        e.tg.t += dt;
        if (e.tg.t >= e.tg.dur) { e.tg.active = false; e.burstLeft = def.burst; e.burstT = 0; e.cooldown = def.burstIntervalSec; }
      } else if (e.burstLeft > 0) {
        e.burstT -= dt;
        while (e.burstT <= 0 && e.burstLeft > 0) { sentryFireBolt(e, focus); e.burstLeft--; e.burstT += def.burstGapSec; }
        if (e.burstLeft <= 0) releaseToken(e);
      } else if (e.alerted && e.cooldown <= 0 && dist <= def.engageRange && losCached(e, muzzleP, focus, dt) && aimErr < 0.12) {
        if (requestToken(e)) startTelegraph(e, 'burst', def.telegraphSec);
      }
    }
    bones.yaw.rotation.y = e.yaw;
    bones.pitch.rotation.x = e.pitch;
    const navOn = Math.sin(time * 3.8 + e.id * 1.7) > 0.2;
    bones.beacon.scale.setScalar(navOn ? 1 : 0.0001);
    bones.tele.scale.setScalar((e.tg.active && Math.sin(time * 52) > 0) ? 1 : 0.0001);
    g.updateMatrixWorld(true);
  }

  // ————————————————————————————————————————————————————————————
  // damage + analytic hit volumes (ray vs bone-tracked spheres; no SkinnedMesh raycasts)
  // ————————————————————————————————————————————————————————————
  function enemySpheres(e) {
    const out = [];
    const v = _v1, q = _q1, d = _v3;
    if (e.kind === 'wasp') {
      e.bones.body.getWorldPosition(v);
      out.push({ part: 'body', c: [v.x, v.y, v.z], r: TUNE.wasp.radius * 0.93 });
      e.bones.eye.getWorldPosition(v);
      e.bones.gimbal_pitch.getWorldQuaternion(q);
      d.set(0, 0, -1).applyQuaternion(q); // lens looks along the gimbal bore — only shots arriving from the front crit
      out.push({ part: 'weak', c: [v.x, v.y, v.z], r: TUNE.wasp.weakRadius, dir: [d.x, d.y, d.z], minDot: -0.30 });
    } else if (e.kind === 'hound') {
      e.bones.body.getWorldPosition(v); e.bones.body.getWorldQuaternion(q);
      _v2.set(0, -0.02, -0.26).applyQuaternion(q); out.push({ part: 'body', c: [v.x + _v2.x, v.y + _v2.y, v.z + _v2.z], r: 0.36 });
      _v2.set(0, -0.02, 0.26).applyQuaternion(q); out.push({ part: 'body', c: [v.x + _v2.x, v.y + _v2.y, v.z + _v2.z], r: 0.36 });
      e.bones.head.getWorldPosition(v);
      out.push({ part: 'body', c: [v.x, v.y, v.z], r: 0.24 });
      e.bones.core.getWorldPosition(v);
      d.set(0, 1, 0).applyQuaternion(q); // exposed dorsal energy core: crits from above / high angles
      out.push({ part: 'weak', c: [v.x, v.y, v.z], r: TUNE.hound.weakRadius, dir: [d.x, d.y, d.z], minDot: -0.15 });
    } else {
      e.bones.yaw.getWorldPosition(v);
      out.push({ part: 'body', c: [v.x, v.y + 0.06, v.z], r: 0.44 });
      e.bones.base.getWorldPosition(v);
      out.push({ part: 'body', c: [v.x, v.y + 0.34, v.z], r: 0.42 });
      e.bones.core.getWorldPosition(v);
      e.bones.yaw.getWorldQuaternion(q);
      d.set(1, 0, 0).applyQuaternion(q); // thermal vent window on the turret flank (+X in the yaw frame)
      out.push({ part: 'weak', c: [v.x, v.y, v.z], r: TUNE.sentry.weakRadius, dir: [d.x, d.y, d.z], minDot: -0.30 });
    }
    return out;
  }
  function raySphereT(o, d, c, r) {
    const ocx = c[0] - o[0], ocy = c[1] - o[1], ocz = c[2] - o[2];
    const b = ocx * d[0] + ocy * d[1] + ocz * d[2];
    const c2 = ocx * ocx + ocy * ocy + ocz * ocz - r * r;
    const disc = b * b - c2;
    if (disc < 0) return -1;
    const s = Math.sqrt(disc);
    const t0 = b - s, t1 = b + s;
    if (t0 > 0.05) return t0;
    if (t1 > 0.05) return t1;
    return -1;
  }

  const WEAK_BIAS = { wasp: 0.55, hound: 0.52, sentry: 0.62 }; // weak cores sit inside the body shell: ray within this margin = weak hit
  /** Analytic raycast over live bone-tracked volumes. Occluded enemies (wall / container in between) return null. */
  function raycast(origin, dir, maxDist = 200) {
    const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    const d = [dir[0] / dl, dir[1] / dl, dir[2] / dl];
    const cands = [];
    for (const e of enemies) {
      if (!e.alive || e.state !== 'active') continue;
      if (e.group.parent) e.group.updateMatrixWorld(true);
      let bestBody = null, bestWeak = null;
      for (const s of enemySpheres(e)) {
        const t = raySphereT(origin, d, s.c, s.r);
        if (t <= 0 || t > maxDist) continue;
        if (s.part === 'weak') {
          // exposure gate: the ray must arrive from the weak zone's open side (dot(rayDir, exposeDir) <= minDot)
          const arrival = d[0] * (s.dir ? s.dir[0] : 0) + d[1] * (s.dir ? s.dir[1] : 1) + d[2] * (s.dir ? s.dir[2] : 0);
          if (arrival > (s.minDot !== undefined ? s.minDot : -0.2)) continue;
          if (!bestWeak || t < bestWeak.t) bestWeak = { t, e, part: 'weak', c: s.c, r: s.r };
        } else if (!bestBody || t < bestBody.t) bestBody = { t, e, part: 'body', c: s.c, r: s.r };
      }
      // weak-zone preference: a ray passing through the weak sphere wins even if the body shell is hit up to bias earlier
      if (bestWeak && (!bestBody || bestWeak.t <= bestBody.t + (WEAK_BIAS[e.kind] || 0.5))) cands.push(bestWeak);
      else if (bestBody) cands.push(bestBody);
    }
    if (!cands.length) return null;
    cands.sort((a, b) => a.t - b.t);
    const ph = P();
    for (const c of cands) {
      // solid walls / containers occlude: physics.raycast returns null when the path is clear to the enemy sphere
      if (ph && ph.stub !== true && typeof ph.raycast === 'function') {
        const wall = (ph.raycastBullet || ph.raycast)(origin, d, c.t);
        if (wall && wall.dist < c.t - 0.04) continue;
      }
      const point = [origin[0] + d[0] * c.t, origin[1] + d[1] * c.t, origin[2] + d[2] * c.t];
      const normal = [(point[0] - c.c[0]) / c.r, (point[1] - c.c[1]) / c.r, (point[2] - c.c[2]) / c.r];
      counters.rayHits++;
      if (c.part === 'weak') counters.rayWeak++;
      return { dist: c.t, point, normal, enemy: c.e, part: c.part, crit: c.part === 'weak', kind: c.e.kind };
    }
    return null;
  }

  /** Apply one player hit to an enemy (weak part × archetype weakMul). Returns { killed, dmg, crit, hp }. */
  function applyHit(e, part, baseDmg, dir, point) {
    if (!e || !e.alive || e.state !== 'active') return { killed: false, dmg: 0, crit: false, hp: 0 };
    const crit = part === 'weak';
    const mul = crit ? e.def.weakMul : 1;
    const dmg = Math.round(baseDmg * mul * 10) / 10;
    e.hp = Math.max(0, e.hp - dmg);
    if (crit) e.hitWeak = true;
    // body-reaction impulses
    if (e.kind === 'hound') { e.pitchS.v -= 2.2; e.rollS.v += (rng() < 0.5 ? -1 : 1) * 1.8; e.antX.v += 3.2; }
    else if (e.kind === 'wasp') { e.vel[0] += (dir ? dir[0] : 0) * 0.7; e.vel[1] += 0.25; e.vel[2] += (dir ? dir[2] : 0) * 0.7; }
    G.events.emit('enemy:hit', { enemy: e.id, part: part || 'body', dmg, crit, point: point ? point.slice() : null, kind: e.kind });
    let killed = false;
    if (e.hp <= 0) { kill(e, 'player'); killed = true; }
    return { killed, dmg, crit, hp: e.hp };
  }

  // ————————————————————————————————————————————————————————————
  // update loop
  // ————————————————————————————————————————————————————————————
  function update(dt) {
    // pause menu / FSM-owned screens freeze the director, AI & bolts (input.js zeroes gameplay inputs while paused)
    const inp = G.modules.input;
    if (inp && inp.state && inp.state.paused) return;
    time += dt; time0.t = time;
    if (!fireFrozen) { tokensTick(); ambientTick(dt); }
    for (const e of enemies) {
      if (!e.alive) continue;
      if (e.kind === 'wasp') updateWasp(e, dt);
      else if (e.kind === 'hound') updateHound(e, dt);
      else updateSentry(e, dt);
    }
    // reap removed / dead-by-recycle
    if (enemies.some((e) => !e.alive)) enemies = enemies.filter((e) => e.alive);
    if (!fireFrozen) updateBolts(dt);
    // wreck cap (maxWreck 5): retire oldest wrecks
    const wrecks = enemies.filter((e) => e.state === 'wreck');
    if (wrecks.length > DIR.poolWreck) { for (const w of wrecks.slice(0, wrecks.length - DIR.poolWreck)) removeEnemy(w); }
  }

  // ————————————————————————————————————————————————————————————
  // spawn helpers: air / ground / sentry positions from FLOW_CONFIG with director scoring
  // ————————————————————————————————————————————————————————————
  function spawnPointCandidates(type) {
    const w = FC.world.spawns;
    if (type === 'wasp') return Object.entries(w.air).map(([id, p]) => ({ id, pos: p.slice() }));
    if (type === 'hound') return Object.entries(w.ground).map(([id, p]) => ({ id, pos: p.slice() }));
    return Object.entries(w.sentries).map(([id, p]) => ({ id, pos: p.slice() }));
  }
  function pickSpawn(type, focusOverridePos) {
    const cands = spawnPointCandidates(type);
    const focus = focusOverridePos || focusPoint();
    const ph = P();
    const lastUse = pickSpawn.last || (pickSpawn.last = {});
    let best = null, bestScore = -1e9;
    for (const c of cands) {
      const p = c.pos;
      const dist = Math.hypot(p[0] - focus[0], p[2] - focus[2]);
      if (type !== 'sentry' && dist < DIR.spawnMinDist) continue;
      let score = dist * 0.12;
      // +2.5 bonus when the spawn point is outside the player's line of sight
      if (ph && ph.stub !== true && ph.raycast) {
        const dir = [p[0] - focus[0], p[1] + (type === 'wasp' ? 0 : 0.8) - focus[1], p[2] - focus[2]];
        const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1;
        const blocked = typeof ph.raycastColliders === 'function' ? ph.raycastColliders(focus, [dir[0] / dl, dir[1] / dl, dir[2] / dl], dl - 0.4) : (ph.raycastBullet || ph.raycast)(focus, [dir[0] / dl, dir[1] / dl, dir[2] / dl], dl - 0.4);
        if (blocked) score += DIR.spawnLosBonus;
      }
      const tPrev = lastUse[c.id] !== undefined ? time - lastUse[c.id] : 99;
      if (tPrev < DIR.spawnCooldownSec) score -= 6;
      score += rr(0, 0.4);
      if (score > bestScore) { bestScore = score; best = c; }
    }
    if (best) lastUse[best.id] = time;
    return best;
  }

  // ambient life in normal play (never in ?shot=1 / ?show= captures)
  let ambientT = 0, ambientArmed = false;
  function ambientTick(dt) {
    if (!ambientArmed) return;
    ambientT -= dt;
    if (ambientT > 0) return;
    ambientT = DIR.spawnCooldownSec * 2;
    const alive = enemies.filter((e) => e.alive && e.state === 'active');
    if (alive.length >= (FC.waves.ambient.maxAlive || 4)) return;
    // pre-placed sentries always stand guard (SE-1 / C-3 / D-4)
    for (const [id, pos] of Object.entries(FC.world.spawns.sentries)) {
      if (!enemies.some((e) => e.tag === 'sentry_' + id)) spawn('sentry', { pos: pos.slice(), tag: 'sentry_' + id, yaw: 0.4 });
    }
    const wantWasp = alive.filter((e) => e.kind === 'wasp').length < 2;
    const wantHound = alive.filter((e) => e.kind === 'hound').length < 1;
    if (wantWasp) { const c = pickSpawn('wasp'); if (c) spawn('wasp', { pos: c.pos, tag: c.id }); }
    if (wantHound) { const c = pickSpawn('hound'); if (c) spawn('hound', { pos: c.pos, tag: c.id, yaw: rr(-PI, PI) }); }
  }

  // ————————————————————————————————————————————————————————————
  // public API
  // ————————————————————————————————————————————————————————————
  function reset() {
    for (const e of enemies) removeEnemy(e);
    enemies = [];
    for (const b of bolts) b.alive = false;
    tokens.holders.clear(); tokens.lastGrant = -99; tokens.grants.length = 0; tokens.peak = 0;
    ambientT = 2.0; ambientArmed = false; fireFrozen = false;
    showcaseGroundFn = null; focusOverride = null;
  }
  function armAmbient(on = true) { ambientArmed = !!on; if (on) ambientT = 2.0; }

  function getDebug() {
    const list = enemies.filter((e) => e.alive).map((e) => {
      const o = { id: e.id, kind: e.kind, state: e.state, hp: +e.hp.toFixed(1), maxHp: e.maxHp, pos: e.pos.map((v) => +v.toFixed(2)), yaw: +e.yaw.toFixed(2), tg: e.tg.active ? { type: e.tg.type, t: +e.tg.t.toFixed(2), dur: e.tg.dur } : null, passive: e.passive, alerted: e.alerted, tag: e.tag, burstLeft: e.burstLeft, token: tokens.holders.has(e.id) };
      if (e.kind === 'wasp') { o.rotorScales = ROTOR_NAMES.map((n) => +e.bones[n].scale.x.toFixed(4)); o.vel = e.vel.map((v) => +v.toFixed(2)); const eye = boneWorld(e.bones.eye, _v1); o.weakPos = eye.map((v) => +v.toFixed(3)); o.tilt = [+e.tiltX.toFixed(3), +e.tiltZ.toFixed(3)]; }
      else if (e.kind === 'hound') {
        o.feet = e.legs.map((l) => ({ k: l.key, x: +l.fx.toFixed(3), y: +l.fy.toFixed(3), z: +l.fz.toFixed(3), swing: +clamp(l.swing, 0, 1).toFixed(2), ground: +groundYAt(l.px, l.pz, l.py + 0.2).toFixed(3) }));
        const core = boneWorld(e.bones.core, _v1); o.weakPos = core.map((v) => +v.toFixed(3));
        const bp = boneWorld(e.bones.body, _v1); o.bodyPos = bp.map((v) => +v.toFixed(3));
        o.speed = +e.speed.toFixed(2); o.pitch = +e.pitchS.x.toFixed(3); o.roll = +e.rollS.x.toFixed(3); o.lunge = e.lunge.active;
      } else {
        const core = boneWorld(e.bones.core, _v1); o.weakPos = core.map((v) => +v.toFixed(3));
        o.pitch = +e.pitch.toFixed(3); o.aimErr = e.aimErr !== undefined ? +e.aimErr.toFixed(3) : null;
        if (e.seat) o.seat = { baseY: e.seat.baseY, topY: e.seat.topY, localMin: +e.seat.localMin.toFixed(4), seatY: +e.seat.seatY.toFixed(4), embed: e.seat.embed, source: e.seat.source, found: !!e.seat.found };
      }
      return o;
    });
    return {
      time: +time.toFixed(2), count: list.length, enemies: list,
      tokens: { max: tokens.max, holders: [...tokens.holders], count: tokens.holders.size, peak: tokens.peak, lastGrant: +tokens.lastGrant.toFixed(2), gap: DIR.tokenGap, grants: tokens.grants.slice(-24) },
      bolts: { active: boltActive, fired: counters.boltsFired, wallHits: counters.boltWallHits, playerHits: counters.boltPlayerHits },
      counters: { ...counters, ...countersExtra },
      fireFrozen, waspObstacles: getWaspObstacles().length, waspRadius: WASP_R, waspAvoidRadius: WASP_AVOID_R,
      packs: Object.fromEntries(Object.keys(packs).map((k) => [k, { bones: packs[k].bones.length, tris: packs[k].stats.tris, slots: packs[k].stats.slots }])),
      maxTokens: DIR.maxTokens, maxTokensCrowd: DIR.maxTokensCrowd, ambientArmed,
    };
  }

  const api = {
    stub: false, implemented: true, phase: 6,
    update, spawn, kill, applyHit, raycast, reset, armAmbient, setTokenMax, pickSpawn, ceaseFire,
    get fireFrozen() { return fireFrozen; },
    getDebug, countAlive: () => enemies.filter((e) => e.alive && e.state === 'active').length,
    focusPos: focusPoint,
    get list() { return enemies; },
    _hooks(fns) { if (fns && fns.ground) showcaseGroundFn = fns.ground; if (fns && fns.focus) focusOverride = fns.focus; },
    _showSetup: setupShowcase,
    debugTick(dt, n = 1) { for (let i = 0; i < n; i++) update(dt); },
    debugBolt(origin, dir, speed, dmg, kind) { spawnBolt(origin, dir, speed, dmg, kind || 'sentry', 0); },
  };

  // ————————————————————————————————————————————————————————————
  // ?show=enemies showcase — wasp hovering + gimbal tracking, hound patrolling over a raised steel step (IK),
  // sentry scanning + periodic telegraph pulse. Stage adds the low platform + two practical lights.
  // ————————————————————————————————————————————————————————————
  function setupShowcase() {
    const stage = new T.Group(); stage.name = 'EnemiesShowcaseStage';
    const deckMat = M.get('steel_plate_deck');
    const frameMat = M.get('paint_hazard_orange');
    const plat = new T.Mesh(new T.BoxGeometry(1.9, 0.16, 1.5), deckMat);
    plat.position.set(1.75, 0.08, -0.55); plat.castShadow = true; plat.receiveShadow = true; stage.add(plat);
    const rim = new T.Mesh(new T.BoxGeometry(1.94, 0.03, 1.54), frameMat);
    rim.position.set(1.75, 0.155, -0.55); rim.castShadow = false; rim.receiveShadow = true; stage.add(rim);
    const padDark = new T.Mesh(new T.BoxGeometry(1.7, 0.02, 1.3), M.get('asphalt_patch'));
    padDark.position.set(1.75, 0.175, -0.55); padDark.receiveShadow = true; stage.add(padDark);
    const k1 = new T.PointLight(0x9fc4e8, 18, 12, 2); k1.position.set(-1.2, 2.5, 1.6); stage.add(k1);
    const k2 = new T.PointLight(0xffc58a, 13, 10, 2); k2.position.set(2.0, 1.6, 1.2); stage.add(k2);
    const k3 = new T.PointLight(0x9fc4e8, 15, 12, 2); k3.position.set(-2.35, 2.35, -3.1); stage.add(k3);
    scene.add(stage);
    const inPlat = (x, z) => (x > 0.80 && x < 2.70 && z > -1.30 && z < 0.20) ? 0.185 : 0;
    api._hooks({ ground: inPlat, focus: [0.45, 1.65, 7.6] });
    // demo actors
    const wasp = spawn('wasp', { pos: [-1.00, 1.90, -0.55], hoverAnchor: [-1.00, 1.90, -0.55], passive: true, yaw: 0.25, tag: 'demo_wasp' });
    const hound = spawn('hound', {
      pos: [2.60, 0, 0.70], yaw: PI / 2, passive: true, tag: 'demo_hound',
      patrol: { pts: [[0.25, 0.95], [0.25, -0.55], [2.95, -0.55], [3.05, 0.95]], speed: 2.6 },
    });
    const sentry = spawn('sentry', { pos: [-1.78, 0, -1.35], passive: true, yaw: 0.46, tag: 'demo_sentry' });
    api.showcase = { waspId: wasp.id, houndId: hound.id, sentryId: sentry.id, ground: inPlat };
    return { wasp, hound, sentry };
  }

  G.events.on('game:state', (p) => {
    if (!p) return;
    if (p.to === 'debrief') ceaseFire();
    else if (p.reset === true) fireFrozen = false;
  });
  reset();
  if (G.flags && G.flags.show === 'enemies') {
    // showcase mounting: actors are created in showcase() (camera-aware), not here
  }
  return api;
}

// ————————————————————————————————————————————————————————————
// ?show=enemies showcase (mounts stage + actors, home camera)
// ————————————————————————————————————————————————————————————
export function showcase(G, inst) {
  const R = G.modules.render;
  const cam = [0.42, 1.50, 3.72, 0.20, 1.0, -0.62];
  if (typeof inst._showSetup === 'function') inst._showSetup();
  const camPresets = {
    overview: cam,
    hound: [1.02, 0.98, 1.85, 1.72, 0.52, -0.50],
    wasp: [0.02, 1.96, 0.62, -1.00, 1.86, -0.55],
    sentry: [-1.35, 1.08, -4.25, -1.78, 0.92, -1.35],
  };
  inst.camPresets = camPresets;
  R.setHomeCamera(cam);
  return { cam, camPresets };
}
