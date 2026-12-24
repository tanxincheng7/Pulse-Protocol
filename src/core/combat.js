// combat — Phase 5: hitscan resolution for weapon:fire. The shot ray always leaves the render camera's screen
// centre (0, 0) — derived from the player's eye + yaw/pitch (identical to the camera pose applied this frame).
// Nearest valid hit wins across enemies.raycast (Phase 6, optional) and physics.raycast (walls / props / floors /
// water): walls can never be shot through. Emits `impact` ONLY on a hit; a shot into open air emits nothing
// (no decal, no splash, no hitmarker). Also routes `player:hitEnemy` for enemy hits.

export const implemented = true;
export const phase = 5;

const MAX_RANGE = 200;

export function create(G) {
  const T = G.THREE;
  let shots = 0, hits = 0, misses = 0;
  let last = null;
  let lastMiss = null;

  /** Camera-centre ray: origin = eye, dir from yaw/pitch (YXZ) — screen centre (0, 0). */
  function eyeRay() {
    const pl = G.modules.player;
    if (pl && pl.stub !== true && pl.eye) {
      const cy = Math.cos(pl.pitch), sy = Math.sin(pl.pitch);
      const yaw = pl.yaw;
      return {
        origin: [pl.eye[0], pl.eye[1], pl.eye[2]],
        dir: [-Math.sin(yaw) * cy, sy, -Math.cos(yaw) * cy],
      };
    }
    const R = G.modules.render;
    const c = R && R.worldCamera;
    if (c) {
      c.updateMatrixWorld(true);
      const o = new T.Vector3().setFromMatrixPosition(c.matrixWorld);
      const d = new T.Vector3(0, 0, -1).transformDirection(c.matrixWorld);
      return { origin: [o.x, o.y, o.z], dir: [d.x, d.y, d.z] };
    }
    return { origin: [0, 1.7, 0], dir: [0, 0, -1] };
  }

  function onFire(payload) {
    shots++;
    const ray = eyeRay();
    const origin = ray.origin, dir = ray.dir;
    const muzzle = payload && Array.isArray(payload.muzzle) ? payload.muzzle.slice() : origin.slice();
    const t = G.time.t;

    // ——— 1) enemies (Phase 6 analytic hit volumes — optional) ———
    let enemyHit = null;
    const en = G.modules.enemies;
    if (en && en.stub !== true && typeof en.raycast === 'function') {
      try {
        const e = en.raycast(origin, dir, MAX_RANGE);
        if (e && Number.isFinite(e.dist) && e.dist > 0 && e.dist <= MAX_RANGE) {
          enemyHit = {
            dist: e.dist,
            point: e.point || [origin[0] + dir[0] * e.dist, origin[1] + dir[1] * e.dist, origin[2] + dir[2] * e.dist],
            normal: e.normal || [-dir[0], -dir[1], -dir[2]],
            enemy: e.enemy || null, part: e.part || 'body', crit: !!e.crit,
          };
        }
      } catch (err) { /* enemy raycast must never break firing */ }
    }

    // ——— 2) world: nearest surface along the ray (physics handles planes + every collider slab) ———
    let worldHit = null;
    const ph = G.modules.physics;
    if (ph && ph.stub !== true && typeof ph.raycast === 'function') {
      const h = (typeof ph.raycastBullet === 'function' ? ph.raycastBullet : ph.raycast)(origin, dir, MAX_RANGE);
      if (h && h.point) {
        worldHit = {
          dist: h.dist,
          point: [h.point[0], h.point[1], h.point[2]],
          normal: [h.normal[0], h.normal[1], h.normal[2]],
          surface: h.surface || 'concrete',
          tag: h.tag || 'struct',
        };
      }
    }
    // optional enemy occlusion: an enemy behind a closer wall is NOT hit
    if (enemyHit && worldHit && worldHit.dist < enemyHit.dist - 1e-4) enemyHit = null;

    if (enemyHit) {
      hits++;
      // player weapon base damage 24: weak-zone hits are multiplied by the archetype weakMul inside enemies.applyHit
      const BASE_DMG = 24;
      const res = en.applyHit ? en.applyHit(enemyHit.enemy, enemyHit.part, BASE_DMG, dir, enemyHit.point) : { killed: false, dmg: BASE_DMG, crit: !!enemyHit.crit };
      const crit = !!res.crit;
      const surf = crit ? 'crit' : 'armor';
      last = { t, kind: 'enemy', point: enemyHit.point.map((v) => +v.toFixed(3)), surface: surf, tag: enemyHit.part, dist: +enemyHit.dist.toFixed(3), crit, dmg: res.dmg, killed: !!res.killed };
      G.events.emit('impact', {
        point: enemyHit.point, normal: enemyHit.normal, surface: surf,
        enemy: enemyHit.enemy, part: enemyHit.part, crit,
        from: muzzle, dir: dir.slice(), weapon: 'PR-9',
      });
      G.events.emit('player:hitEnemy', { enemy: enemyHit.enemy, part: enemyHit.part, crit, killed: !!res.killed, dmg: res.dmg });
      return;
    }

    if (worldHit) {
      hits++;
      last = { t, kind: 'world', point: worldHit.point.map((v) => +v.toFixed(3)), surface: worldHit.surface, tag: worldHit.tag, dist: +worldHit.dist.toFixed(3) };
      G.events.emit('impact', {
        point: worldHit.point, normal: worldHit.normal, surface: worldHit.surface, tag: worldHit.tag,
        enemy: null, part: null, from: muzzle, dir: dir.slice(), weapon: 'PR-9',
      });
      return;
    }

    // ——— 3) open air: NO impact event (tracer + muzzle flash only, handled by weapon / VFX) ———
    misses++;
    lastMiss = { t, point: [origin[0] + dir[0] * MAX_RANGE, origin[1] + dir[1] * MAX_RANGE, origin[2] + dir[2] * MAX_RANGE].map((v) => +v.toFixed(2)), dist: MAX_RANGE };
  }

  G.events.on('weapon:fire', onFire);

  function update() { /* event-driven; nothing per-frame */ }

  function resetStats() { shots = 0; hits = 0; misses = 0; last = null; lastMiss = null; }

  return {
    stub: false,
    implemented: true,
    phase: 5,
    update,
    eyeRay,
    resetStats,
    getDebug() {
      return { shots, hits, misses, last, lastMiss };
    },
  };
}
