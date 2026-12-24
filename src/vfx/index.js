// vfx — Phase 5: capped combat VFX pools. Strictly 5 draw calls (5 meshes, ring-buffer recycled):
//   1 decals  (160 dynamic merged quads, 3 atlas maps color/ORM/height→normal, 4 tiles metal/concrete/scorch/glass)
//   2 debris  (InstancedMesh 256 distorted chunks, gravity + floor bounce + settle)
//   3 shells  (InstancedMesh 60 lathe brass casings, quaternion spin, ≤ 4 floor bounces → shell:bounce)
//   4 smoke   (SOA 1400 sorted lit puffs: RG normal, B thickness, A density; soft-particle fade via tDepth, sun wrap)
//   5 additive(3040 unsorted particles + 48 × 3-quad tracers; billboard / velocity-stretch / surface-aligned;
//              minimum pixel-width protection; procedural additive atlas)
// Subscribes to `weapon:fire`, `impact`, `explosion`; differentiates metal / concrete / puddle+sea (no decal, no dust).

import { FLOW_CONFIG } from '../core/tables/flow-config.js';
import { makeDecalAtlases, makeSmokeAtlas, makeAdditiveAtlas } from './atlases.js';

export const implemented = true;
export const phase = 5;

const DECAL_MAX = 160, DEBRIS_MAX = 256, SHELL_MAX = 60, SMOKE_MAX = 1400, ADD_MAX = 3040, TRACER_MAX = 48;
const TRACER_QUADS = TRACER_MAX * 3;
const QUADS = ADD_MAX + TRACER_QUADS;
const SEA_Y = -1.6;

const _v1 = { x: 0, y: 0, z: 0 };

export function create(G) {
  const T = G.THREE;
  const R = G.modules.render;
  const scene = R.scene;
  const P = () => G.modules.physics;
  const rng = G.rngFor('vfx');
  const rr = (a, b) => a + (b - a) * rng();
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  // ————————————————————————————————————————————————————————————
  // textures
  // ————————————————————————————————————————————————————————————
  const decalAtl = makeDecalAtlases(T);
  const smokeTex = makeSmokeAtlas(T);
  const addTex = makeAdditiveAtlas(T);

  // shared utility: floor height & surface below a point (physics raycast down)
  function floorBelow(point, maxDist = 8) {
    const phys = P();
    if (phys && phys.stub !== true && phys.raycast) {
      const hit = phys.raycast([point[0], point[1] + 0.12, point[2]], [0, -1, 0], maxDist);
      if (hit && hit.point) return { y: hit.point[1], surface: hit.surface, tag: hit.tag, normal: hit.normal || [0, 1, 0] };
    }
    return { y: point[1] - 1.2, surface: 'ground', tag: 'ground', normal: [0, 1, 0] };
  }
  // Phase 11d: zero-allocation landing-surface query (only ever called for FALLING chunks — resting chunks never query).
  const _fOrigin = [0, 0, 0], _fDown = [0, -1, 0];
  function floorUnder(x, y, z, fallback = 0) {
    const phys = P();
    if (phys && phys.stub !== true && phys.raycast) {
      let best = -Infinity;
      // ramps + collider tops (footingHeight = the same height fields the capsule uses, no result object allocated)
      if (typeof phys.footingHeight === 'function') {
        const h = phys.footingHeight(x, z, y + 0.05, 0.08, 0.25);
        if (h > -900 && h > best) best = h;
      } else if (typeof phys.footingAt === 'function') {
        const f = phys.footingAt(x, z, y + 0.05, 0.08, 0.25);
        if (f && f.supported && f.height > best) best = f.height;
      }
      // analytic land / jetty / sea planes + collider slab hits (also covers surfaces with noSupport)
      _fOrigin[0] = x; _fOrigin[1] = y + 0.05; _fOrigin[2] = z;
      const hit = phys.raycast(_fOrigin, _fDown, 40);
      if (hit && hit.point && hit.point[1] > best) best = hit.point[1];
      if (best > -Infinity) return best;
    }
    return fallback;
  }
  function cameraBasis() {
    const pl = G.modules.player;
    if (pl && pl.stub !== true) {
      const sy = Math.sin(pl.yaw), cy = Math.cos(pl.yaw), sp = Math.sin(pl.pitch), cp = Math.cos(pl.pitch);
      // forward (-sy*cp, sp, -cy*cp), right (cy, 0, -sy), up = right × forward
      const fx = -sy * cp, fy = sp, fz = -cy * cp;
      const rx = cy, ry = 0, rz = -sy;
      const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
      return { right: [rx, ry, rz], up: [ux, uy, uz], fwd: [fx, fy, fz], pos: [pl.eye[0], pl.eye[1], pl.eye[2]] };
    }
    const c = R.worldCamera;
    c.updateMatrixWorld(true);
    const e = c.matrixWorld.elements;
    return { right: [e[0], e[1], e[2]], up: [e[4], e[5], e[6]], fwd: [-e[8], -e[9], -e[10]], pos: [e[12], e[13], e[14]] };
  }

  // ════════════════════════════════════════════════════════════
  // 1. DECALS — 160 recycled quads in one dynamic BufferGeometry
  // ════════════════════════════════════════════════════════════
  const decalGeo = new T.BufferGeometry();
  const dPos = new Float32Array(DECAL_MAX * 6 * 3);
  const dNor = new Float32Array(DECAL_MAX * 6 * 3);
  const dUv = new Float32Array(DECAL_MAX * 6 * 2);
  const dCol = new Float32Array(DECAL_MAX * 6 * 4);
  decalGeo.setAttribute('position', new T.BufferAttribute(dPos, 3).setUsage(T.DynamicDrawUsage));
  decalGeo.setAttribute('normal', new T.BufferAttribute(dNor, 3).setUsage(T.DynamicDrawUsage));
  decalGeo.setAttribute('uv', new T.BufferAttribute(dUv, 2).setUsage(T.DynamicDrawUsage));
  decalGeo.setAttribute('color', new T.BufferAttribute(dCol, 4).setUsage(T.DynamicDrawUsage));
  const decalMat = new T.MeshStandardMaterial({
    name: 'VFX_Decals', map: decalAtl.color, transparent: true, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -2,
    vertexColors: true, roughness: 1.0, metalness: 0.0, envMapIntensity: 0.7,
  });
  decalMat.onBeforeCompile = (shader) => {
    shader.uniforms.uDecalORM = { value: decalAtl.orm };
    shader.uniforms.uDecalNormal = { value: decalAtl.normal };
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D uDecalORM; uniform sampler2D uDecalNormal;
        float dOrmR = 1.0, dOrmG = 0.8, dOrmB = 0.0;
      `)
      .replace('#include <map_fragment>', `#include <map_fragment>
        vec4 dOrm = texture2D(uDecalORM, vMapUv);
        dOrmR = dOrm.r; dOrmG = dOrm.g; dOrmB = dOrm.b;
      `)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor * dOrmG, 0.05, 1.0);
      `)
      .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
        metalnessFactor = dOrmB;
      `)
      .replace('#include <aomap_fragment>', `#include <aomap_fragment>
        reflectedLight.indirectDiffuse *= dOrmR;
        reflectedLight.indirectSpecular *= dOrmR;
      `)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        {
          vec3 dNs = texture2D(uDecalNormal, vMapUv).xyz * 2.0 - 1.0;
          vec3 q0 = dFdx(-vViewPosition), q1 = dFdy(-vViewPosition);
          vec2 s0 = dFdx(vMapUv), s1 = dFdy(vMapUv);
          vec3 Tn = q0 * s1.y - q1 * s0.y;
          vec3 Bn = q1 * s0.x - q0 * s1.x;
          float invT = inversesqrt(max(dot(Tn, Tn), dot(Bn, Bn)) + 1e-12);
          mat3 dTbn = mat3(normalize(Tn * invT), normalize(Bn * invT), normal);
          normal = normalize(dTbn * normalize(vec3(dNs.xy * 1.25, dNs.z)));
        }
      `);
  };
  decalMat.customProgramCacheKey = () => 'vfx5|decal';
  const decalMesh = new T.Mesh(decalGeo, decalMat);
  decalMesh.name = 'VFX_Decals';
  decalMesh.frustumCulled = false; decalMesh.matrixAutoUpdate = false; decalMesh.renderOrder = 2;
  scene.add(decalMesh);
  let decalRing = 0, decalUsed = 0, decalsSpawned = 0;

  function addDecal(point, normal, tile, size, alpha = 1, tint = [1, 1, 1]) {
    const n = normal;
    const up = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let tx = up[1] * n[2] - up[2] * n[1], ty = up[2] * n[0] - up[0] * n[2], tz = up[0] * n[1] - up[1] * n[0];
    let tl = Math.hypot(tx, ty, tz) || 1; tx /= tl; ty /= tl; tz /= tl;
    const bx = n[1] * tz - n[2] * ty, by = n[2] * tx - n[0] * tz, bz = n[0] * ty - n[1] * tx;
    const rot = rng() * Math.PI * 2, cr = Math.cos(rot), sr = Math.sin(rot);
    const ax = tx * cr + bx * sr, ay = ty * cr + by * sr, az = tz * cr + bz * sr;
    const cx = bx * cr - tx * sr, cy2 = by * cr - ty * sr, cz = bz * cr - tz * sr;
    const hw = size * 0.5;
    const q = decalRing; decalRing = (decalRing + 1) % DECAL_MAX; decalUsed = Math.min(DECAL_MAX, decalUsed + 1); decalsSpawned++;
    const col = tile % 2, row = Math.floor(tile / 2) % 2;
    const u0 = col * 0.5 + 0.02, v0 = row * 0.5 + 0.02, us = 0.46;
    const ox = point[0] + n[0] * 0.007, oy = point[1] + n[1] * 0.007, oz = point[2] + n[2] * 0.007;
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]];
    for (let k = 0; k < 6; k++) {
      const [cxx, cyy] = corners[k];
      const vi = q * 6 + k;
      dPos[vi * 3] = ox + ax * cxx * hw + cx * cyy * hw;
      dPos[vi * 3 + 1] = oy + ay * cxx * hw + cy2 * cyy * hw;
      dPos[vi * 3 + 2] = oz + az * cxx * hw + cz * cyy * hw;
      dNor[vi * 3] = n[0]; dNor[vi * 3 + 1] = n[1]; dNor[vi * 3 + 2] = n[2];
      dUv[vi * 2] = u0 + (cxx * 0.5 + 0.5) * us;
      dUv[vi * 2 + 1] = v0 + (cyy * 0.5 + 0.5) * us;
      dCol[vi * 4] = tint[0]; dCol[vi * 4 + 1] = tint[1]; dCol[vi * 4 + 2] = tint[2]; dCol[vi * 4 + 3] = alpha;
    }
    decalGeo.attributes.position.needsUpdate = true;
    decalGeo.attributes.normal.needsUpdate = true;
    decalGeo.attributes.uv.needsUpdate = true;
    decalGeo.attributes.color.needsUpdate = true;
  }

  // ════════════════════════════════════════════════════════════
  // 2. DEBRIS — InstancedMesh 256 distorted chunks
  // ════════════════════════════════════════════════════════════
  const debrisBase = new T.IcosahedronGeometry(0.5, 0); // already non-indexed
  {
    const p = debrisBase.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const k = `${p.getX(i).toFixed(3)},${p.getY(i).toFixed(3)},${p.getZ(i).toFixed(3)}`;
      let h = 0; for (let c = 0; c < k.length; c++) h = (h * 31 + k.charCodeAt(c)) | 0;
      const j = (Math.abs(h) % 1000) / 1000;
      const s = 0.72 + j * 0.62;
      p.setXYZ(i, p.getX(i) * s, p.getY(i) * (s * 0.86), p.getZ(i) * (0.72 + ((Math.abs(h >> 5) % 1000) / 1000) * 0.6));
    }
    debrisBase.computeVertexNormals();
  }
  const debrisMat = new T.MeshStandardMaterial({ name: 'VFX_Debris', color: 0xffffff, roughness: 0.84, metalness: 0.06, flatShading: true });
  const debrisMesh = new T.InstancedMesh(debrisBase, debrisMat, DEBRIS_MAX);
  debrisMesh.name = 'VFX_Debris'; debrisMesh.frustumCulled = false; debrisMesh.matrixAutoUpdate = false;
  debrisMesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  scene.add(debrisMesh);
  const debris = [];
  for (let i = 0; i < DEBRIS_MAX; i++) debris.push({ alive: false, pos: [0, 0, 0], vel: [0, 0, 0], quat: new T.Quaternion(), ang: new T.Vector3(), speed: 0, size: 0.02, age: 0, life: 6, bounces: 0, floorY: 0, rest: false });
  let debrisRing = 0, debrisDirty = true, debrisActive = 0;
  const debrisSpawned = { concrete: 0, metal: 0, wood: 0 };
  let debrisFloatMax = 0, debrisRestFaults = 0;
  {
    const m0 = new T.Matrix4().makeScale(0, 0, 0);
    for (let i = 0; i < DEBRIS_MAX; i++) { debrisMesh.setMatrixAt(i, m0); debrisMesh.setColorAt(i, new T.Color(0.5, 0.5, 0.5)); }
    debrisMesh.instanceMatrix.needsUpdate = true; debrisMesh.instanceColor.needsUpdate = true;
  }
  const _q1 = new T.Quaternion(), _q2 = new T.Quaternion(), _v1 = new T.Vector3(), _v2 = new T.Vector3(), _v3 = new T.Vector3(), _m1 = new T.Matrix4();

  function spawnDebris(point, normal, kind, count, floorInfo) {
    for (let k = 0; k < count; k++) {
      const d = debris[debrisRing]; debrisRing = (debrisRing + 1) % DEBRIS_MAX;
      const ux = rr(-1, 1), uy = rr(-1, 1), uz = rr(-1, 1);
      let tx = uy * normal[2] - uz * normal[1], ty = uz * normal[0] - ux * normal[2], tz = ux * normal[1] - uy * normal[0];
      const tl = Math.hypot(tx, ty, tz) || 1; tx /= tl; ty /= tl; tz /= tl;
      const sp = rr(1.0, 3.6), side = rr(0.8, 3.0);
      d.alive = true; d.rest = false; d.age = 0; d.bounces = 0;
      d.life = rr(4.5, 7.5);
      d.kind = kind;
      d.floorY = floorInfo.y;
      if (debrisSpawned[kind] !== undefined) debrisSpawned[kind]++;
      d.size = kind === 'metal' ? rr(0.014, 0.03) : kind === 'wood' ? rr(0.022, 0.05) : rr(0.022, 0.062);
      d.pos[0] = point[0] + normal[0] * 0.03 + rr(-0.03, 0.03);
      d.pos[1] = point[1] + normal[1] * 0.03 + rr(-0.03, 0.03);
      d.pos[2] = point[2] + normal[2] * 0.03 + rr(-0.03, 0.03);
      d.vel[0] = normal[0] * sp + tx * side + rr(-0.5, 0.5);
      d.vel[1] = normal[1] * sp + ty * side + rr(0.2, 1.3);
      d.vel[2] = normal[2] * sp + tz * side + rr(-0.5, 0.5);
      d.quat.set(rng(), rng(), rng(), rng()).normalize();
      d.speed = rr(6, 18);
      d.ang.set(rr(-1, 1), rr(-1, 1), rr(-1, 1)).normalize();
      let r, g, b;
      if (kind === 'metal') { const v = rr(0.20, 0.42); r = v; g = v * 1.02; b = v * 1.06; }
      else if (kind === 'wood') { r = rr(0.30, 0.42); g = rr(0.20, 0.28); b = rr(0.11, 0.17); }
      else { const v = rr(0.48, 0.74); r = v; g = v * 0.96; b = v * 0.88; }
      debrisMesh.setColorAt(debrisRing === 0 ? DEBRIS_MAX - 1 : debrisRing - 1, _color.setRGB(r, g, b));
      debrisMesh.instanceColor.needsUpdate = true;
      debrisDirty = true;
    }
  }
  const _color = new T.Color();

  function updateDebris(dt) {
    let active = 0;
    for (let i = 0; i < DEBRIS_MAX; i++) {
      const d = debris[i];
      if (!d.alive) continue;
      d.age += dt;
      const fade = d.age > d.life ? Math.max(0, 1 - (d.age - d.life) / 1.0) : 1;
      if (d.age > d.life + 1.0) { d.alive = false; _m1.makeScale(0, 0, 0); debrisMesh.setMatrixAt(i, _m1); debrisDirty = true; continue; }
      if (!d.rest) {
        d.vel[1] -= 14 * dt;
        d.pos[0] += d.vel[0] * dt; d.pos[1] += d.vel[1] * dt; d.pos[2] += d.vel[2] * dt;
        _q1.setFromAxisAngle(d.ang, d.speed * dt);
        d.quat.premultiply(_q1).normalize();
        const rad = d.size * 0.32;
        // Phase 11c (round 6): the landing surface is re-sampled EVERY frame under the chunk's current (x, z) through
        // the real ground planes + collider tops — a chunk can never bounce/rest on a stale spawn-point height, can
        // never freeze mid-air, and follows the true terrain as it flies sideways.
        const fy = floorUnder(d.pos[0], d.pos[1], d.pos[2], d.floorY);
        d.floorY = fy;
        if (d.pos[1] - rad < fy && d.vel[1] < 0) {
          d.pos[1] = fy + rad;
          d.vel[1] *= -0.32; d.vel[0] *= 0.6; d.vel[2] *= 0.6;
          d.speed *= 0.55; d.bounces++;
          if (Math.abs(d.vel[1]) < 0.55 && d.bounces >= 2) {
            const fy2 = floorUnder(d.pos[0], fy + 0.05, d.pos[2], fy);
            d.rest = true; d.vel[1] = 0; d.vel[0] = 0; d.vel[2] = 0; d.floorY = fy2;
            d.pos[1] = fy2 + d.size * 0.22;
          }
        }
        if (d.pos[1] < -2.0) { d.alive = false; _m1.makeScale(0, 0, 0); debrisMesh.setMatrixAt(i, _m1); debrisDirty = true; continue; }
      }
      // Phase 11d: a RESTING chunk is never re-queried — zero raycasts / height lookups once settled (it only keeps the
      // fade scale); the support-gap audit is computed lazily on demand inside debrisList() / getDebug().
      active++;
      const sc = d.size * fade;
      _m1.compose(_v1.set(d.pos[0], d.pos[1], d.pos[2]), d.quat, _v2.set(sc, sc, sc));
      debrisMesh.setMatrixAt(i, _m1);
      debrisDirty = true;
    }
    debrisActive = active;
    if (debrisDirty) { debrisMesh.instanceMatrix.needsUpdate = true; debrisDirty = false; }
  }

  // ════════════════════════════════════════════════════════════
  // 3. SHELL CASINGS — InstancedMesh 60 lathe brass casings (≤ 4 bounces → shell:bounce)
  // ════════════════════════════════════════════════════════════
  const shellProf = [[0, 0], [0.0056, 0], [0.0056, 0.0013], [0.0050, 0.0019], [0.0050, 0.0215], [0.0046, 0.0234], [0.0036, 0.0258], [0.0036, 0.0304], [0.0031, 0.0304], [0.0031, 0.0286], [0.0, 0.0286]].map((p) => new T.Vector2(p[0], p[1]));
  const shellGeo = new T.LatheGeometry(shellProf, 10);
  shellGeo.translate(0, -0.015, 0); // centred so it tumbles about its middle
  const shellMat = new T.MeshStandardMaterial({ name: 'VFX_Shells', color: 0xcfa54b, metalness: 1.0, roughness: 0.3, envMapIntensity: 1.25 });
  const shellMesh = new T.InstancedMesh(shellGeo, shellMat, SHELL_MAX);
  shellMesh.name = 'VFX_Shells'; shellMesh.frustumCulled = false; shellMesh.matrixAutoUpdate = false;
  shellMesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  scene.add(shellMesh);
  const shells = [];
  for (let i = 0; i < SHELL_MAX; i++) shells.push({ alive: false, pos: [0, 0, 0], vel: [0, 0, 0], quat: new T.Quaternion(), ang: new T.Vector3(), spe: 0, age: 0, bounces: 0, floorY: 0, surface: 'ground', overSea: false, rest: false });
  let shellRing = 0, shellsEjected = 0, shellBounces = 0;
  {
    const m0 = new T.Matrix4().makeScale(0, 0, 0);
    for (let i = 0; i < SHELL_MAX; i++) shellMesh.setMatrixAt(i, m0);
    shellMesh.instanceMatrix.needsUpdate = true;
  }

  function spawnShell(payload) {
    const ep = payload && payload.eject ? payload.eject : null;
    if (!ep) return;
    const ed = payload.ejectDir || [0.8, 0.4, 0.3];
    const s = shells[shellRing]; shellRing = (shellRing + 1) % SHELL_MAX;
    const fi = floorBelow(ep, 10);
    s.alive = true; s.rest = false; s.age = 0; s.bounces = 0;
    s.floorY = fi.y; s.surface = fi.surface || 'ground';
    s.overSea = (fi.surface === 'water');
    s.pos[0] = ep[0]; s.pos[1] = ep[1]; s.pos[2] = ep[2];
    const sp = rr(1.7, 2.5);
    s.vel[0] = ed[0] * sp + rr(-0.25, 0.25);
    s.vel[1] = ed[1] * sp + rr(0.25, 0.7);
    s.vel[2] = ed[2] * sp + rr(-0.25, 0.25);
    s.quat.set(rng(), rng(), rng(), rng()).normalize();
    s.spe = rr(14, 28);
    s.ang.set(rr(-1, 1), rr(-1, 1), rr(-1, 1)).normalize();
    shellsEjected++;
  }

  function updateShells(dt) {
    let active = 0;
    for (let i = 0; i < SHELL_MAX; i++) {
      const s = shells[i];
      if (!s.alive) continue;
      s.age += dt;
      if (s.age > 22) { s.alive = false; _m1.makeScale(0, 0, 0); shellMesh.setMatrixAt(i, _m1); shellMesh.instanceMatrix.needsUpdate = true; continue; }
      if (!s.rest) {
        s.vel[1] -= 9.8 * dt;
        s.pos[0] += s.vel[0] * dt; s.pos[1] += s.vel[1] * dt; s.pos[2] += s.vel[2] * dt;
        _q1.setFromAxisAngle(s.ang, s.spe * dt);
        s.quat.premultiply(_q1).normalize();
        const rad = 0.0052;
        if (s.pos[1] - rad < s.floorY && s.vel[1] < 0) {
          if (s.overSea) { s.alive = false; _m1.makeScale(0, 0, 0); shellMesh.setMatrixAt(i, _m1); shellMesh.instanceMatrix.needsUpdate = true; continue; }
          s.pos[1] = s.floorY + rad;
          const vIn = -s.vel[1];
          s.vel[1] = vIn * 0.42; s.vel[0] *= 0.68; s.vel[2] *= 0.68;
          s.spe *= 0.5;
          s.bounces++;
          shellBounces++;
          G.events.emit('shell:bounce', { pos: [s.pos[0], s.pos[1], s.pos[2]], surface: s.surface });
          if (s.bounces >= 4 || s.vel[1] < 0.35) {
            s.rest = true; s.vel[0] = 0; s.vel[1] = 0; s.vel[2] = 0; s.pos[1] = s.floorY + rad;
            // lay the casing flat on the floor
            _q2.setFromAxisAngle(_v1.set(1, 0, 0), Math.PI / 2);
            s.quat.copy(_q2).multiply(_q3.setFromAxisAngle(_v2.set(0, 1, 0), rng() * Math.PI * 2));
          }
        }
      }
      active++;
      _m1.compose(_v1.set(s.pos[0], s.pos[1], s.pos[2]), s.quat, _v2.set(1, 1, 1));
      shellMesh.setMatrixAt(i, _m1);
      shellMesh.instanceMatrix.needsUpdate = true;
    }
    shellActive = active;
  }
  const _q3 = new T.Quaternion();
  let shellActive = 0;

  // ════════════════════════════════════════════════════════════
  // 4. LIT SMOKE / DUST — SOA pool of 1400 depth-sorted soft quads (1 DC)
  // ════════════════════════════════════════════════════════════
  const smokeGeo = new T.BufferGeometry();
  const sPos = new Float32Array(SMOKE_MAX * 6 * 3);
  const sUv = new Float32Array(SMOKE_MAX * 6 * 2);
  const sSmoke = new Float32Array(SMOKE_MAX * 6 * 4); // [nR, nG, thickness, density]
  const sTint = new Float32Array(SMOKE_MAX * 6 * 4);  // [r, g, b, alpha]
  const sCell = new Float32Array(SMOKE_MAX * 6 * 2);  // atlas cell origin
  smokeGeo.setAttribute('position', new T.BufferAttribute(sPos, 3).setUsage(T.DynamicDrawUsage));
  smokeGeo.setAttribute('aUv', new T.BufferAttribute(sUv, 2).setUsage(T.DynamicDrawUsage));
  smokeGeo.setAttribute('aSmoke', new T.BufferAttribute(sSmoke, 4).setUsage(T.DynamicDrawUsage));
  smokeGeo.setAttribute('aTint', new T.BufferAttribute(sTint, 4).setUsage(T.DynamicDrawUsage));
  smokeGeo.setAttribute('aCell', new T.BufferAttribute(sCell, 2).setUsage(T.DynamicDrawUsage));
  const smokeMat = new T.ShaderMaterial({
    name: 'VFX_Smoke',
    uniforms: {
      tSmoke: { value: smokeTex }, tDepthHalf: { value: null }, uHasDepth: { value: 0 },
      uSunDir: { value: new T.Vector3(0.3, 0.5, -0.4) }, uSunColor: { value: new T.Vector3(1.0, 0.85, 0.7) },
      uAmbSky: { value: new T.Vector3(0.32, 0.40, 0.56) }, uAmbGround: { value: new T.Vector3(0.13, 0.14, 0.16) },
      uSoft: { value: 1.0 },
    },
    vertexShader: /* glsl */`
      attribute vec4 aSmoke;
      attribute vec4 aTint;
      attribute vec2 aUv;
      attribute vec2 aCell;
      varying vec2 vCorner; varying vec4 vSmoke; varying vec4 vTint; varying vec2 vCell;
      varying vec3 vWorld; varying float vViewZ;
      void main() {
        vec4 mv = viewMatrix * vec4(position, 1.0);
        vViewZ = -mv.z;
        vWorld = position;
        vCorner = aUv; vSmoke = aSmoke; vTint = aTint; vCell = aCell;
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */`
      out highp vec4 outColor;
      uniform sampler2D tSmoke;
      uniform highp sampler2D tDepthHalf;
      uniform float uHasDepth;
      uniform vec3 uSunDir, uSunColor, uAmbSky, uAmbGround;
      uniform float uSoft;
      varying vec2 vCorner; varying vec4 vSmoke; varying vec4 vTint; varying vec2 vCell;
      varying vec3 vWorld; varying float vViewZ;
      void main() {
        vec2 cuv = vCell + (vCorner * 0.5 + 0.5) * 0.25;
        float puff = texture2D(tSmoke, cuv).a;
        if (puff < 0.004) discard;
        // soft-particle fade against the previous frame's half-res linear scene depth
        float sceneD = 1e4;
        if (uHasDepth > 0.5) {
          ivec2 hc = ivec2(gl_FragCoord.xy * 0.5);
          sceneD = texelFetch(tDepthHalf, hc, 0).r;
        }
        float soft = clamp((sceneD - vViewZ) / max(vSmoke.b * uSoft, 0.03), 0.0, 1.0);
        float alpha = clamp(puff * vSmoke.a * vTint.a * soft, 0.0, 1.0);
        if (alpha < 0.002) discard;
        // RG normal decode (nx, nz) + upward ny; wrap diffuse + forward scattering
        vec2 nxz = vSmoke.rg * 2.0 - 1.0;
        float ny = sqrt(max(0.0, 1.0 - dot(nxz, nxz)));
        vec3 N = vec3(nxz.x, ny, nxz.y);
        vec3 V = normalize(vWorld - cameraPosition);
        float wrap = clamp((dot(N, uSunDir) + 0.55) / 1.55, 0.0, 1.0);
        float fwd = pow(clamp(dot(V, uSunDir), 0.0, 1.0), 5.0);
        vec3 light = mix(uAmbGround, uAmbSky, N.y * 0.5 + 0.5) + uSunColor * (wrap * 0.85 + fwd * 1.05);
        // cheap self-shadowing gradient: thicker centres slightly darker
        light *= 0.80 + 0.20 * (1.0 - puff);
        outColor = vec4(vTint.rgb * light, alpha);
      }
    `,
    transparent: true, depthWrite: false, depthTest: true, side: T.DoubleSide, blending: T.NormalBlending,
    glslVersion: T.GLSL3,
  });
  const smokeMesh = new T.Mesh(smokeGeo, smokeMat);
  smokeMesh.name = 'VFX_Smoke'; smokeMesh.frustumCulled = false; smokeMesh.matrixAutoUpdate = false; smokeMesh.renderOrder = 6;
  smokeGeo.setDrawRange(0, 0);
  scene.add(smokeMesh);
  const smoke = [];
  for (let i = 0; i < SMOKE_MAX; i++) smoke.push({ alive: false, pos: [0, 0, 0], vel: [0, 0, 0], age: 0, life: 1, s0: 0.1, s1: 0.4, dens: 0.5, thick: 0.4, nx: 0, nz: 0, r: 0.6, g: 0.6, b: 0.6, cell: 0, drag: 1.6, buoy: 0.25, rot: 0, rotV: 0, fadeIn: 0.05 });
  let smokeRing = 0, smokeActive = 0, smokeSpawned = 0;
  const smokeOrder = [];
  const smokeKeys = new Float32Array(SMOKE_MAX);
  {
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]];
    for (let i = 0; i < SMOKE_MAX; i++) {
      for (let k = 0; k < 6; k++) { sUv[(i * 6 + k) * 2] = corners[k][0]; sUv[(i * 6 + k) * 2 + 1] = corners[k][1]; }
    }
    smokeGeo.attributes.aUv.needsUpdate = true;
  }

  function spawnSmokeBurst(o) {
    const cnt = o.count || 1;
    for (let k = 0; k < cnt; k++) {
      const p = smoke[smokeRing]; smokeRing = (smokeRing + 1) % SMOKE_MAX;
      p.alive = true; p.age = 0; smokeSpawned++;
      p.life = rr(o.life0 || 0.9, o.life1 || 1.6);
      p.s0 = rr(o.size0 || 0.10, (o.size0 || 0.10) * 1.4);
      p.s1 = (o.size1 || 0.45) * rr(0.85, 1.2);
      p.dens = (o.dens || 0.5) * rr(0.8, 1.1);
      p.thick = o.thickness || 0.45;
      const n = o.normal || [0, 1, 0];
      p.nx = n[0]; p.nz = n[2];
      const c = o.color || [0.62, 0.59, 0.55];
      const cv = rr(0.9, 1.08);
      p.r = c[0] * cv; p.g = c[1] * cv; p.b = c[2] * cv;
      // atlas cell (col*0.25, row*0.25)
      const ti = Math.floor(rng() * 16);
      p.cellU = (ti % 4) * 0.25; p.cellV = ((ti / 4) | 0) * 0.25;
      const jitter = o.jitter !== undefined ? o.jitter : 0.05;
      p.pos[0] = o.pos[0] + n[0] * 0.04 + rr(-jitter, jitter);
      p.pos[1] = o.pos[1] + n[1] * 0.04 + rr(-jitter, jitter);
      p.pos[2] = o.pos[2] + n[2] * 0.04 + rr(-jitter, jitter);
      const dir = o.dir || n;
      const sp = rr(o.speed0 || 0.5, o.speed1 || 1.4);
      p.vel[0] = dir[0] * sp + rr(-0.35, 0.35) * (o.spread || 1);
      p.vel[1] = dir[1] * sp + rr(-0.15, 0.35) * (o.spread || 1);
      p.vel[2] = dir[2] * sp + rr(-0.35, 0.35) * (o.spread || 1);
      p.drag = o.drag || 1.7;
      p.buoy = o.buoy !== undefined ? o.buoy : 0.28;
      p.rot = rng() * Math.PI * 2; p.rotV = rr(-0.5, 0.5);
      p.fadeIn = o.fadeIn || 0.05;
    }
  }

  function updateSmoke(dt) {
    const cam = cameraBasis();
    const cx = cam.pos[0], cy = cam.pos[1], cz = cam.pos[2];
    const rx = cam.right[0], ry = cam.right[1], rz = cam.right[2];
    const ux = cam.up[0], uy = cam.up[1], uz = cam.up[2];
    smokeOrder.length = 0;
    for (let i = 0; i < SMOKE_MAX; i++) {
      const p = smoke[i];
      if (!p.alive) continue;
      p.age += dt;
      if (p.age >= p.life) { p.alive = false; continue; }
      const dr = Math.exp(-dt * p.drag);
      p.vel[0] *= dr; p.vel[2] *= dr; p.vel[1] = p.vel[1] * dr + p.buoy * dt;
      p.pos[0] += p.vel[0] * dt; p.pos[1] += p.vel[1] * dt; p.pos[2] += p.vel[2] * dt;
      p.rot += p.rotV * dt;
      const dx = p.pos[0] - cx, dy = p.pos[1] - cy, dz = p.pos[2] - cz;
      smokeKeys[i] = dx * dx + dy * dy + dz * dz;
      smokeOrder.push(i);
    }
    smokeOrder.sort((a, b) => smokeKeys[b] - smokeKeys[a]); // far → near
    const n = Math.min(smokeOrder.length, SMOKE_MAX);
    for (let oi = 0; oi < n; oi++) {
      const p = smoke[smokeOrder[oi]];
      const t = p.age / p.life;
      const grow = 1 - Math.pow(1 - Math.min(1, t * 2.4), 2.2);
      const half = 0.5 * (p.s0 + (p.s1 - p.s0) * grow);
      const fade = Math.min(1, p.age / Math.max(0.01, p.fadeIn)) * Math.pow(1 - t, 1.35);
      const cr = Math.cos(p.rot), sr = Math.sin(p.rot);
      // rotated billboard axes
      const ax = (rx * cr + ux * sr) * half, ay = (ry * cr + uy * sr) * half, az = (rz * cr + uz * sr) * half;
      const bx = (ux * cr - rx * sr) * half, by = (uy * cr - ry * sr) * half, bz = (uz * cr - rz * sr) * half;
      const corners = [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]];
      const nrg = p.nx * 0.5 + 0.5, nbg = p.nz * 0.5 + 0.5;
      const dens = p.dens;
      for (let k = 0; k < 6; k++) {
        const vi = oi * 6 + k;
        const [cxx, cyy] = corners[k];
        sPos[vi * 3] = p.pos[0] + ax * cxx + bx * cyy;
        sPos[vi * 3 + 1] = p.pos[1] + ay * cxx + by * cyy;
        sPos[vi * 3 + 2] = p.pos[2] + az * cxx + bz * cyy;
        sSmoke[vi * 4] = nrg; sSmoke[vi * 4 + 1] = nbg; sSmoke[vi * 4 + 2] = p.thick + (half * 0.6); sSmoke[vi * 4 + 3] = dens;
        sTint[vi * 4] = p.r; sTint[vi * 4 + 1] = p.g; sTint[vi * 4 + 2] = p.b; sTint[vi * 4 + 3] = fade;
        sCell[vi * 2] = p.cellU; sCell[vi * 2 + 1] = p.cellV;
      }
    }
    smokeActive = n;
    smokeGeo.setDrawRange(0, n * 6);
    if (n > 0) {
      smokeGeo.attributes.position.needsUpdate = true;
      smokeGeo.attributes.aSmoke.needsUpdate = true;
      smokeGeo.attributes.aTint.needsUpdate = true;
      smokeGeo.attributes.aCell.needsUpdate = true;
    }
    const post = R.post;
    const dhTex = post && post.depthHalfTex ? post.depthHalfTex : null;
    smokeMat.uniforms.tDepthHalf.value = dhTex;
    smokeMat.uniforms.uHasDepth.value = dhTex ? 1 : 0;
    const sun = R.sunCtl;
    if (sun) {
      smokeMat.uniforms.uSunDir.value.copy(sun.dir);
      const c = sun.sun.color, I = sun.sun.intensity;
      smokeMat.uniforms.uSunColor.value.set(c.r * I * 0.85, c.g * I * 0.85, c.b * I * 0.85);
    }
  }

  // ════════════════════════════════════════════════════════════
  // 5. ADDITIVE PARTICLES (3040) + TRACERS (48 × 3 quads) — ONE mesh, ONE draw call
  // ════════════════════════════════════════════════════════════
  const addGeo = new T.BufferGeometry();
  const aPos = new Float32Array(QUADS * 6 * 3);
  const aUv = new Float32Array(QUADS * 6 * 2);
  const aCol = new Float32Array(QUADS * 6 * 4);
  const aCell = new Float32Array(QUADS * 6 * 2);
  addGeo.setAttribute('position', new T.BufferAttribute(aPos, 3).setUsage(T.DynamicDrawUsage));
  addGeo.setAttribute('aUv', new T.BufferAttribute(aUv, 2).setUsage(T.DynamicDrawUsage));
  addGeo.setAttribute('aColor', new T.BufferAttribute(aCol, 4).setUsage(T.DynamicDrawUsage));
  addGeo.setAttribute('aCell', new T.BufferAttribute(aCell, 2).setUsage(T.DynamicDrawUsage));
  addGeo.setDrawRange(0, 0);
  {
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]];
    for (let q = 0; q < QUADS; q++) for (let k = 0; k < 6; k++) { aUv[(q * 6 + k) * 2] = corners[k][0]; aUv[(q * 6 + k) * 2 + 1] = corners[k][1]; }
    addGeo.attributes.aUv.needsUpdate = true;
  }
  const addMat = new T.ShaderMaterial({
    name: 'VFX_Additive',
    uniforms: { tAdd: { value: addTex } },
    vertexShader: /* glsl */`
      attribute vec2 aUv;
      attribute vec4 aColor;
      attribute vec2 aCell;
      varying vec2 vUv; varying vec4 vColor; varying vec2 vCell;
      void main() {
        vUv = aUv; vColor = aColor; vCell = aCell;
        gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      out highp vec4 outColor;
      uniform sampler2D tAdd;
      varying vec2 vUv; varying vec4 vColor; varying vec2 vCell;
      void main() {
        vec2 auv = vCell + (vUv * 0.5 + 0.5) * 0.25;
        float s = texture2D(tAdd, auv).a;
        if (s < 0.003) discard;
        outColor = vec4(vColor.rgb * s, vColor.a * s);
      }
    `,
    transparent: true, depthWrite: false, depthTest: true, side: T.DoubleSide, blending: T.AdditiveBlending,
    glslVersion: T.GLSL3,
  });
  const addMesh = new T.Mesh(addGeo, addMat);
  addMesh.name = 'VFX_Additive'; addMesh.frustumCulled = false; addMesh.matrixAutoUpdate = false; addMesh.renderOrder = 8;
  scene.add(addMesh);

  // additive particles
  const addP = [];
  for (let i = 0; i < ADD_MAX; i++) addP.push({ alive: false, mode: 0, pos: [0, 0, 0], vel: [0, 0, 0], age: 0, life: 0.4, size0: 0.05, size1: 0.05, width: 0.01, stretch: 0.04, maxLen: 1.35, gravity: 0, drag: 0, r: 1, g: 1, b: 1, intensity: 1, fadePow: 1.2, fadeIn: 0.02, rot: 0, rotV: 0, tile: 0, nrm: [0, 1, 0], minPx: 1.4, tex: 0 });
  let addRing = 0, addActive = 0, addAlive = 0;
  let maxStreakLen = 0, maxRippleSize = 0;

  // tracers (48 slots × 3 crossed quads)
  const tracers = [];
  for (let i = 0; i < TRACER_MAX; i++) tracers.push({ alive: false, sx: 0, sy: 0, sz: 0, dx: 0, dy: 0, dz: 1, dist: 40, speed: 280, age: 0, len: 5.5, width: 0.035, r: 2.8, g: 1.75, b: 0.85 });
  let tracerRing = 0, tracerActive = 0, tracersSpawned = 0;

  function spawnAdd(o) {
    const p = addP[addRing]; addRing = (addRing + 1) % ADD_MAX; addActive++;
    p.alive = true; p.age = 0;
    p.mode = o.mode || 0; p.tile = o.tile || 0;
    p.life = o.life || 0.4;
    p.size0 = o.size0 !== undefined ? o.size0 : 0.05;
    p.size1 = o.size1 !== undefined ? o.size1 : p.size0;
    p.width = o.width !== undefined ? o.width : 0.012;
    p.stretch = o.stretch !== undefined ? Math.max(0, Math.min(0.22, o.stretch)) : 0.04;
    p.maxLen = o.maxLen !== undefined ? Math.max(0.05, Math.min(2.2, o.maxLen)) : 1.35;
    p.gravity = o.gravity || 0; p.drag = o.drag || 0;
    p.r = o.r !== undefined ? o.r : 2.5; p.g = o.g !== undefined ? o.g : 1.2; p.b = o.b !== undefined ? o.b : 0.4;
    p.intensity = o.intensity !== undefined ? o.intensity : 1;
    p.fadePow = o.fadePow !== undefined ? o.fadePow : 1.2;
    p.fadeIn = o.fadeIn !== undefined ? o.fadeIn : 0.015;
    p.rot = o.rot !== undefined ? o.rot : rng() * Math.PI * 2; p.rotV = o.rotV || 0;
    p.minPx = o.minPx !== undefined ? o.minPx : 1.3;
    p.nrm = o.normal ? [o.normal[0], o.normal[1], o.normal[2]] : [0, 1, 0];
    p.pos[0] = o.pos[0]; p.pos[1] = o.pos[1]; p.pos[2] = o.pos[2];
    p.vel[0] = o.vel ? o.vel[0] : 0; p.vel[1] = o.vel ? o.vel[1] : 0; p.vel[2] = o.vel ? o.vel[2] : 0;
    return p;
  }
  function spawnTracer(from, to) {
    const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2];
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 0.5) return;
    const t = tracers[tracerRing]; tracerRing = (tracerRing + 1) % TRACER_MAX;
    t.alive = true; t.sx = from[0]; t.sy = from[1]; t.sz = from[2];
    t.dx = dx / dist; t.dy = dy / dist; t.dz = dz / dist;
    t.dist = dist; t.speed = 300; t.age = 0; t.len = 6.0; t.width = 0.04;
    t.r = 3.2; t.g = 1.9; t.b = 0.9;
    tracersSpawned++;
  }

  function writeQuad(q, cxp, cyp, czp, ux, uy, uz, vx, vy, vz, r, g, b, a, cell) {
    // corners (-1,-1),(1,-1),(1,1),(-1,-1),(1,1),(-1,1)
    const base = q * 6;
    for (let k = 0; k < 6; k++) {
      const vi = base + k;
      const cxx = aUv[vi * 2], cyy = aUv[vi * 2 + 1];
      aPos[vi * 3] = cxp + ux * cxx + vx * cyy;
      aPos[vi * 3 + 1] = cyp + uy * cxx + vy * cyy;
      aPos[vi * 3 + 2] = czp + uz * cxx + vz * cyy;
      aCol[vi * 4] = r; aCol[vi * 4 + 1] = g; aCol[vi * 4 + 2] = b; aCol[vi * 4 + 3] = a;
      aCell[vi * 2] = cell[0]; aCell[vi * 2 + 1] = cell[1];
    }
  }
  const CELL = (tile) => [(tile % 4) * 0.25, ((tile / 4) | 0) * 0.25];
  const _cellCache = [];
  for (let i = 0; i < 16; i++) _cellCache.push(CELL(i));
  /** Hard-clear one additive quad slot (zero-area at origin, zero colour) so recycled/dead slots can never leave stale geometry. */
  function zeroQuad(q) {
    const base = q * 6;
    for (let k = 0; k < 6; k++) {
      const vi = base + k;
      aPos[vi * 3] = 0; aPos[vi * 3 + 1] = 0; aPos[vi * 3 + 2] = 0;
      aCol[vi * 4] = 0; aCol[vi * 4 + 1] = 0; aCol[vi * 4 + 2] = 0; aCol[vi * 4 + 3] = 0;
      aCell[vi * 2] = 0; aCell[vi * 2 + 1] = 0;
    }
  }
  function clearAllAddQuads() { for (let q = 0; q < QUADS; q++) zeroQuad(q); }

  function updateAdditive(dt) {
    const cam = cameraBasis();
    const cx = cam.pos[0], cy = cam.pos[1], cz = cam.pos[2];
    const rx = cam.right[0], ry = cam.right[1], rz = cam.right[2];
    const ux = cam.up[0], uy = cam.up[1], uz = cam.up[2];
    const fx = cam.fwd[0], fy = cam.fwd[1], fz = cam.fwd[2];
    // pixel-size helper (min pixel width protection)
    // Phase 11d: read the live viewport height straight from the canvas (never R.stats(), which owns the on-demand adapt readback)
    const viewH = Math.max(2, (R.renderer && R.renderer.domElement && R.renderer.domElement.height) || (R.post && R.post.size ? R.post.size[1] : 720));
    const pl = G.modules.player;
    const fovY = pl && pl.stub !== true && G.modules.weapon && typeof G.modules.weapon.ads === 'number' ? (74 - 18 * G.modules.weapon.ads) : 74;
    const pxScale = 2 * Math.tan((fovY * Math.PI / 180) * 0.5) / viewH;

    let q = 0;
    // ——— particles ———
    for (let i = 0; i < ADD_MAX; i++) {
      const p = addP[i];
      if (!p.alive) continue;
      p.age += dt;
      if (p.age >= p.life) { p.alive = false; continue; }
      if (p.gravity) p.vel[1] -= p.gravity * dt;
      if (p.drag) { const dr = Math.exp(-dt * p.drag); p.vel[0] *= dr; p.vel[1] *= dr; p.vel[2] *= dr; }
      p.pos[0] += p.vel[0] * dt; p.pos[1] += p.vel[1] * dt; p.pos[2] += p.vel[2] * dt;
      p.rot += p.rotV * dt;
      const t = p.age / p.life;
      const fade = Math.min(1, p.age / Math.max(1e-4, p.fadeIn)) * Math.pow(1 - t, p.fadePow) * p.intensity;
      const dist = Math.hypot(p.pos[0] - cx, p.pos[1] - cy, p.pos[2] - cz);
      if (dist > 160) continue;
      const cell = _cellCache[p.tile & 15];
      const r = p.r * fade, g = p.g * fade, b = p.b * fade;
      if (p.mode === 1) {
        // velocity-stretched streak — bounded axis/length/width matrix (never a screen-spanning white slab)
        let vx = Number.isFinite(p.vel[0]) ? p.vel[0] : 0, vy = Number.isFinite(p.vel[1]) ? p.vel[1] : 0, vz = Number.isFinite(p.vel[2]) ? p.vel[2] : 0;
        const sp = Math.hypot(vx, vy, vz);
        if (!(sp > 0.05)) { vx = ux; vy = uy; vz = uz; }
        else { vx /= sp; vy /= sp; vz /= sp; }
        const rawLen = Number.isFinite(sp * p.stretch) ? Math.max(p.size0, sp * p.stretch) : p.size0;
        const len = Math.min(p.maxLen, rawLen) * (0.75 + 0.25 * (1 - t));
        const halfLen = len * 0.5;
        if (len > maxStreakLen) maxStreakLen = len;
        // side = normalize(cross(axis, toCam)); if the axis is nearly parallel to the view ray, fall back to camera right
        const tx = cx - p.pos[0], ty = cy - p.pos[1], tz = cz - p.pos[2];
        let sxx = vy * tz - vz * ty, syy = vz * tx - vx * tz, szz = vx * ty - vy * tx;
        let sl = Math.hypot(sxx, syy, szz);
        if (!(sl > 1e-4)) { sxx = rx; syy = ry; szz = rz; sl = 1; }
        sxx /= sl; syy /= sl; szz /= sl;
        let halfW = Math.min(0.085, p.width * 0.5 * (0.6 + 0.4 * (1 - t)));
        const minHalf = 0.5 * p.minPx * dist * pxScale;
        if (halfW < minHalf) halfW = Math.min(0.11, minHalf);
        if (q < ADD_MAX) {
          writeQuad(q++, p.pos[0], p.pos[1], p.pos[2], sxx * halfW, syy * halfW, szz * halfW, vx * halfLen, vy * halfLen, vz * halfLen, r, g, b, 1, cell);
        }
      } else if (p.mode === 2) {
        // surface-aligned quad (water ripple rings): basis from stored normal
        const n = p.nrm;
        let ta = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
        let tx = ta[1] * n[2] - ta[2] * n[1], ty = ta[2] * n[0] - ta[0] * n[2], tz = ta[0] * n[1] - ta[1] * n[0];
        const tl = Math.hypot(tx, ty, tz) || 1; tx /= tl; ty /= tl; tz /= tl;
        const bx = n[1] * tz - n[2] * ty, by = n[2] * tx - n[0] * tz, bz = n[0] * ty - n[1] * tx;
        const size = p.size0 + (p.size1 - p.size0) * (1 - Math.pow(1 - t, 2.0));
        // guard reports the largest TARGET ripple radius (size1), independent of the current age/frame
        if (p.size1 > maxRippleSize) maxRippleSize = p.size1;
        const cr = Math.cos(p.rot), sr = Math.sin(p.rot);
        const uxx = (tx * cr + bx * sr) * size, uyy = (ty * cr + by * sr) * size, uzz = (tz * cr + bz * sr) * size;
        const vxx = (bx * cr - tx * sr) * size, vyy = (by * cr - ty * sr) * size, vzz = (bz * cr - tz * sr) * size;
        if (q < ADD_MAX) writeQuad(q++, p.pos[0], p.pos[1], p.pos[2], uxx, uyy, uzz, vxx, vyy, vzz, r, g, b, 1, cell);
      } else {
        // billboard
        const size = p.size0 + (p.size1 - p.size0) * Math.min(1, t * 1.5);
        const cr = Math.cos(p.rot), sr = Math.sin(p.rot);
        const uxx = (rx * cr + ux * sr) * size, uyy = (ry * cr + uy * sr) * size, uzz = (rz * cr + uz * sr) * size;
        const vxx = (ux * cr - rx * sr) * size, vyy = (uy * cr - ry * sr) * size, vzz = (uz * cr - rz * sr) * size;
        if (q < ADD_MAX) writeQuad(q++, p.pos[0], p.pos[1], p.pos[2], uxx, uyy, uzz, vxx, vyy, vzz, r, g, b, 1, cell);
      }
    }
    addAlive = q;
    addActive = q;
    // ——— tracers (always occupy the last 144 quads: quad index = ADD_MAX + slot*3 + k) ———
    // Every slot is explicitly written each frame: active tracers shrink into their impact point (the tail keeps
    // advancing to dist instead of pinning 6 m behind the head), and dead slots are cleared to zero quads.
    // This permanently eliminates the stale screen-spanning bright rods left behind after hits.
    let trAlive = 0;
    for (let i = 0; i < TRACER_MAX; i++) {
      const t = tracers[i];
      const baseQ = ADD_MAX + i * 3;
      if (!t.alive) { zeroQuad(baseQ); zeroQuad(baseQ + 1); zeroQuad(baseQ + 2); continue; }
      t.age += dt;
      const rawHead = t.age * t.speed;
      const rawTail = rawHead - t.len;
      if (rawTail >= t.dist || t.age > 1.6) {
        t.alive = false;
        zeroQuad(baseQ); zeroQuad(baseQ + 1); zeroQuad(baseQ + 2);
        continue;
      }
      const head = Math.min(t.dist, rawHead);
      const tail = Math.max(0, rawTail);
      const segLen = head - tail;
      if (segLen <= 1e-4) { zeroQuad(baseQ); zeroQuad(baseQ + 1); zeroQuad(baseQ + 2); continue; }
      const midD = (head + tail) * 0.5, halfLen = segLen * 0.5;
      const mx = t.sx + t.dx * midD, my = t.sy + t.dy * midD, mz = t.sz + t.dz * midD;
      let ax = 0, ay = 1, az = 0;
      if (Math.abs(t.dy) > 0.92) { ax = 1; ay = 0; }
      let pax = t.dy * az - t.dz * ay, pay = t.dz * ax - t.dx * az, paz = t.dx * ay - t.dy * ax;
      const pl = Math.hypot(pax, pay, paz) || 1; pax /= pl; pay /= pl; paz /= pl;
      const pbx = t.dy * paz - t.dz * pay, pby = t.dz * pax - t.dx * paz, pbz = t.dx * pay - t.dy * pax;
      const distCam = Math.hypot(mx - cx, my - cy, mz - cz);
      let halfW = Math.min(0.06, t.width * 0.5 * (0.65 + 0.35 * Math.min(1, t.age / 0.05)));
      const minHalf = 0.5 * 1.45 * distCam * pxScale; // minimum 1.45 px thickness
      if (halfW < minHalf) halfW = Math.min(0.065, minHalf);
      const fade = Math.min(1, t.age / 0.015) * Math.min(1, segLen / Math.min(1.5, t.len)); // short segments fade too
      for (let k = 0; k < 3; k++) {
        const phi = k * (Math.PI / 3);
        const cph = Math.cos(phi), sph = Math.sin(phi);
        const sxx = (pax * cph + pbx * sph) * halfW, syy = (pay * cph + pby * sph) * halfW, szz = (paz * cph + pbz * sph) * halfW;
        writeQuad(baseQ + k, mx, my, mz, sxx, syy, szz, t.dx * halfLen, t.dy * halfLen, t.dz * halfLen,
          t.r * fade, t.g * fade, t.b * fade, 1, _cellCache[1]);
      }
      trAlive++;
    }
    tracerActive = trAlive;
    // draw particles [0..addAlive) then the tracer block if any tracer alive; clear unused particle slots in that case
    if (trAlive > 0) {
      for (let k = addAlive; k < ADD_MAX; k++) zeroQuad(k);
      addGeo.setDrawRange(0, ADD_MAX * 6 + TRACER_QUADS * 6);
    } else if (addAlive > 0) {
      addGeo.setDrawRange(0, addAlive * 6);
    } else {
      addGeo.setDrawRange(0, 0);
    }
    addGeo.attributes.position.needsUpdate = true;
    addGeo.attributes.aColor.needsUpdate = true;
    addGeo.attributes.aCell.needsUpdate = true;
  }

  // ════════════════════════════════════════════════════════════
  // surface-specific impact profiles (visually unmistakable)
  // ════════════════════════════════════════════════════════════
  const counters = { impacts: { metal: 0, concrete: 0, wood: 0, water: 0, glass: 0, other: 0 }, enemyHits: 0, decals: 0, smokeBursts: 0, tracers: 0, sparks: 0, splashes: 0, shells: 0 };
  let lastSurface = null;

  function randCone(n, spread) {
    const ux = rr(-1, 1), uy = rr(-1, 1), uz = rr(-1, 1);
    let tx = uy * n[2] - uz * n[1], ty = uz * n[0] - ux * n[2], tz = ux * n[1] - uy * n[0];
    const tl = Math.hypot(tx, ty, tz) || 1;
    return [tx / tl * spread + rr(-0.25, 0.25), ty / tl * spread + rr(-0.25, 0.25), tz / tl * spread + rr(-0.25, 0.25)];
  }

  function fxMetal(point, normal, from, strong = 1, enemyHit = false) {
    counters.impacts.metal++;
    if (enemyHit) counters.enemyHits++;
    // World metal only: a compact burnt-steel crater (≈11 cm) + thin soot halo. Enemy armour hits NEVER leave a
    // static world decal (no floating holes in the sky / over the sea when the machine moves or dies).
    if (!enemyHit) {
      addDecal(point, normal, 0, 0.11, 1.0, [0.74, 0.71, 0.68]);
      addDecal(point, normal, 2, 0.075, 0.42, [0.9, 0.86, 0.8]);
      counters.decals += 2;
    }
    // dazzling golden-orange long-trail sparks + tumbling embers + impact star flash (heavier burst on enemy hits)
    const count = Math.round((enemyHit ? 24 : 20) * strong);
    for (let k = 0; k < count; k++) {
      const c = randCone(normal, rr(0.6, 2.1));
      const sp = rr(3.0, 10.0);
      const hot = rr(0.75, 1.25);
      spawnAdd({
        mode: 1, tile: rng() < 0.3 ? 7 : 1,
        pos: [point[0] + normal[0] * 0.03, point[1] + normal[1] * 0.03, point[2] + normal[2] * 0.03],
        vel: [normal[0] * sp * 0.55 + c[0] * sp, normal[1] * sp * 0.55 + c[1] * sp + 0.7, normal[2] * sp * 0.55 + c[2] * sp],
        life: rr(0.32, 0.70), width: rr(0.017, 0.028), stretch: 0.095, gravity: 12, drag: 1.5,
        r: 6.2 * hot, g: 2.35 * hot, b: 0.40 * hot, intensity: 1.85, fadePow: 0.9, fadeIn: 0.004, minPx: 1.9,
      });
    }
    for (let k = 0; k < 8; k++) {
      const c = randCone(normal, rr(0.5, 1.9));
      spawnAdd({
        mode: 0, tile: 7, pos: [point[0] + normal[0] * 0.04, point[1] + normal[1] * 0.04, point[2] + normal[2] * 0.04],
        vel: [c[0] * rr(1.2, 3.4), c[1] * rr(0.8, 2.8) + 0.4, c[2] * rr(1.2, 3.4)],
        life: rr(0.38, 0.78), size0: rr(0.018, 0.03), size1: 0.008, gravity: 7, drag: 1.2,
        r: 4.6, g: 1.8, b: 0.42, intensity: 1.3, fadePow: 1.3, minPx: 1.8,
      });
    }
    spawnAdd({ mode: 0, tile: 2, pos: [point[0] + normal[0] * 0.04, point[1] + normal[1] * 0.04, point[2] + normal[2] * 0.04], life: 0.10, size0: 0.11, size1: 0.20, r: 5.8, g: 3.1, b: 1.2, intensity: 1.4, fadePow: 1.2, fadeIn: 0.001, rotV: 3 });
    counters.sparks += count + 8;
    // dark smoke puff (thicker on enemy hits) + metal shards (enemy: no world-anchored debris-litter rounding)
    spawnSmokeBurst({ count: enemyHit ? 4 : 2, pos: point, normal, dir: normal, speed0: 0.3, speed1: enemyHit ? 1.6 : 0.9, spread: 0.6, color: [0.22, 0.21, 0.22], size0: 0.10, size1: enemyHit ? 0.55 : 0.42, life0: 0.7, life1: enemyHit ? 1.7 : 1.3, dens: enemyHit ? 0.6 : 0.46, thickness: 0.3, buoy: 0.4 });
    counters.smokeBursts++;
    const fi = floorBelow(point);
    spawnDebris(point, normal, 'metal', enemyHit ? 3 : 4, fi);
    // tiny warm flash from the pooled lights
    if (R.lightPool && R.lightPool.flash && strong >= 1) R.lightPool.flash([point[0] + normal[0] * 0.1, point[1] + normal[1] * 0.1, point[2] + normal[2] * 0.1], 0xffb060, 8 * strong, 0.05, 5);
  }

  function fxConcrete(point, normal, spawnChunks = true) {
    counters.impacts.concrete++;
    // pale-gray gouge decal (混凝土凿坑，无金属火花) + gray-white chips + rising light-gray dust plume
    addDecal(point, normal, 1, 0.12, 0.96, [1.05, 1.04, 1.02]);
    counters.decals++;
    if (spawnChunks) {
      const fi = floorBelow(point);
      // Phase 11c: spawn at the impact point itself (chunk floor is re-sampled every frame in updateDebris)
      spawnDebris(point, normal, 'concrete', 20, fi);
    }
    spawnSmokeBurst({
      count: 9, pos: point, normal, dir: normal, speed0: 0.8, speed1: 2.8, spread: 2.3,
      color: [0.59, 0.57, 0.53], size0: 0.14, size1: 1.05, life0: 1.1, life1: 2.1,
      dens: 0.92, thickness: 0.62, buoy: 0.46, jitter: 0.22, spread: 2.3,
    });
    counters.smokeBursts++;
    // pale gray-white stone dust flecks (cool gray, NOT warm/metal)
    for (let k = 0; k < 7; k++) {
      const c = randCone(normal, rr(0.5, 1.6));
      spawnAdd({
        mode: 1, tile: 1, pos: [point[0] + normal[0] * 0.03, point[1] + normal[1] * 0.03, point[2] + normal[2] * 0.03],
        vel: [c[0] * rr(1.4, 3.6), c[1] * rr(0.9, 2.6) + 0.4, c[2] * rr(1.4, 3.6)],
        life: rr(0.18, 0.38), width: rr(0.012, 0.02), stretch: 0.025, gravity: 10, drag: 1.5,
        r: 0.80, g: 0.82, b: 0.86, intensity: 0.34, fadePow: 1.5, minPx: 1.3,
      });
    }
    spawnAdd({ mode: 0, tile: 11, pos: [point[0] + normal[0] * 0.05, point[1] + normal[1] * 0.05, point[2] + normal[2] * 0.05], life: 0.10, size0: 0.09, size1: 0.22, r: 0.62, g: 0.60, b: 0.56, intensity: 0.22, fadePow: 1.3, fadeIn: 0.006 });
  }

  function fxWood(point, normal) {
    counters.impacts.wood++;
    // brown wood splinters + hollow dust puff, a light warm-tan gouge tinted into the concrete groove tile (no sparks)
    addDecal(point, normal, 1, 0.10, 0.92, [0.62, 0.44, 0.27]);
    counters.decals++;
    const fi = floorBelow(point);
    spawnDebris(point, normal, 'wood', 14, fi);
    spawnSmokeBurst({
      count: 3, pos: point, normal, dir: normal, speed0: 0.6, speed1: 2.0, spread: 2.0,
      color: [0.40, 0.30, 0.19], size0: 0.10, size1: 0.46, life0: 0.8, life1: 1.5,
      dens: 0.55, thickness: 0.42, buoy: 0.34, jitter: 0.18, spread: 2.0,
    });
    counters.smokeBursts++;
    // brown splinter streaks (fast, short, tan)
    for (let k = 0; k < 10; k++) {
      const c = randCone(normal, rr(0.5, 1.8));
      spawnAdd({
        mode: 1, tile: 1, pos: [point[0] + normal[0] * 0.03, point[1] + normal[1] * 0.03, point[2] + normal[2] * 0.03],
        vel: [c[0] * rr(1.8, 4.4), c[1] * rr(1.0, 3.0) + 0.5, c[2] * rr(1.8, 4.4)],
        life: rr(0.2, 0.44), width: rr(0.016, 0.026), stretch: 0.075, gravity: 11, drag: 1.5,
        r: 0.78, g: 0.48, b: 0.24, intensity: 0.55, fadePow: 1.3, minPx: 1.4,
      });
    }
    spawnAdd({ mode: 0, tile: 11, pos: [point[0] + normal[0] * 0.05, point[1] + normal[1] * 0.05, point[2] + normal[2] * 0.05], life: 0.09, size0: 0.08, size1: 0.19, r: 0.52, g: 0.36, b: 0.2, intensity: 0.2, fadePow: 1.3, fadeIn: 0.006 });
  }

  function fxWater(point, normal, sea = false) {
    counters.impacts.water++;
    // Phase 10: physically restrained splash — no opaque white disc, no tall chalk column.
    // A fine upward spray of cool-silver droplets + one tiny crown + 3 faint expanding surface ripples
    // whose final RADIUS stays in 0.18–0.35 m.
    const n = normal || [0, 1, 0];
    const p0 = [point[0] + n[0] * 0.02, point[1] + n[1] * 0.02, point[2] + n[2] * 0.02];
    for (let k = 0; k < 14; k++) {
      const ang = rng() * Math.PI * 2, rad = rr(0.18, 0.95);
      const up = rr(1.9, 3.9);
      spawnAdd({
        mode: 1, tile: rng() < 0.55 ? 4 : 1,
        pos: [p0[0] + Math.cos(ang) * 0.035, p0[1], p0[2] + Math.sin(ang) * 0.035],
        vel: [Math.cos(ang) * rad, up, Math.sin(ang) * rad],
        life: rr(0.36, 0.72), width: rr(0.010, 0.020), stretch: 0.055, maxLen: 0.26, gravity: 9.5, drag: 0.5,
        r: 0.70, g: 0.86, b: 1.02, intensity: 0.62, fadePow: 1.3, minPx: 1.25,
      });
    }
    // small crown flick + low soft mist puff (replaces the tall opaque column)
    spawnAdd({ mode: 1, tile: 4, pos: [p0[0], p0[1] + 0.03, p0[2]], vel: [0, 1.5, 0], life: 0.26, width: 0.045, stretch: 0.08, maxLen: 0.16, gravity: 6, drag: 1.2, r: 0.74, g: 0.90, b: 1.04, intensity: 0.52, fadePow: 1.4, minPx: 1.2 });
    spawnAdd({ mode: 0, tile: 9, pos: [p0[0], p0[1] + 0.03, p0[2]], life: 0.22, size0: 0.045, size1: 0.15, r: 0.70, g: 0.86, b: 1.02, intensity: 0.40, fadePow: 1.5, fadeIn: 0.004 });
    // three faint expanding surface ripples: radius (half-extent) grows to 0.18 / 0.24 / 0.30 m (≤ 0.35 cap)
    for (let k = 0; k < 3; k++) {
      const targetR = Math.min(0.35, (sea ? 0.22 : 0.18) + k * 0.055);
      spawnAdd({
        mode: 2, tile: 10, normal: n, pos: [point[0] + n[0] * 0.012, point[1] + n[1] * 0.012, point[2] + n[2] * 0.012],
        life: 0.62 + k * 0.22, size0: 0.03, size1: targetR, rot: rng() * 6.28, rotV: 0,
        r: 0.40, g: 0.52, b: 0.64, intensity: 0.22 - k * 0.055, fadePow: 1.7, fadeIn: 0.025,
      });
    }
    counters.splashes++;
    if (R.lightPool && R.lightPool.flash) R.lightPool.flash([p0[0], p0[1] + 0.1, p0[2]], 0x9fd8ff, 2.0, 0.04, 3);
  }

  function fxGlass(point, normal) {
    counters.impacts.glass++;
    addDecal(point, normal, 3, 0.10, 0.9, [1, 1, 1]);
    counters.decals++;
    for (let k = 0; k < 8; k++) {
      const c = randCone(normal, rr(0.6, 1.8));
      spawnAdd({ mode: 1, tile: 1, pos: [point[0] + normal[0] * 0.02, point[1] + normal[1] * 0.02, point[2] + normal[2] * 0.02], vel: [c[0] * rr(2, 5), c[1] * rr(1.5, 3.5), c[2] * rr(2, 5)], life: rr(0.2, 0.45), width: rr(0.008, 0.014), stretch: 0.03, gravity: 10, drag: 1.2, r: 0.75, g: 0.88, b: 1.0, intensity: 0.9, fadePow: 1.2, minPx: 1.4 });
    }
    spawnAdd({ mode: 0, tile: 9, pos: [point[0] + normal[0] * 0.04, point[1] + normal[1] * 0.04, point[2] + normal[2] * 0.04], life: 0.10, size0: 0.06, size1: 0.16, r: 0.75, g: 0.88, b: 1.0, intensity: 0.7, fadePow: 1.3, fadeIn: 0.002 });
  }

  function onImpact(ev) {
    if (!ev || !ev.point) return;
    const surf = String(ev.surface || 'concrete');
    lastSurface = surf;
    const point = ev.point, normal = ev.normal || [0, 1, 0];
    if (surf === 'puddle' || surf === 'water') { fxWater(point, normal, surf === 'water'); return; }
    const enemyHit = !!ev.enemy || surf === 'armor' || surf === 'crit' || surf === 'enemy';
    if (surf === 'metal' || surf === 'enemy' || surf === 'armor' || surf === 'crit') { fxMetal(point, normal, ev.from, surf === 'crit' ? 1.45 : surf === 'enemy' ? 0.85 : 1, enemyHit); return; }
    if (surf === 'glass') { fxGlass(point, normal); return; }
    if (surf === 'wood' || surf === 'pallet' || surf === 'crate_wood') { fxWood(point, normal); return; }
    // Phase 11c (round 6): gray-white stone chunks are spawned ONLY for concrete / masonry / ground surfaces.
    if (surf === 'concrete' || surf === 'shed_floor' || surf === 'ground' || surf === 'asphalt' || surf === 'brick' || surf === 'stone' || surf === 'quay') {
      fxConcrete(point, normal, true);
      return;
    }
    // any other/unknown surface: light dust + gouge only — never white stone chunks
    fxConcrete(point, normal, false);
  }

  function onWeaponFire(payload) {
    if (!payload) return;
    const from = payload.muzzle || payload.origin;
    const origin = payload.origin || from;
    const dir = payload.dir || [0, 0, -1];
    // tracer end point: explicit hitPoint (showcase) → physics raycast (nearest surface) → far point in air
    let end = payload.hitPoint || null;
    if (!end) {
      const phys = P();
      if (phys && phys.stub !== true && phys.raycast) {
        const h = (phys.raycastBullet || phys.raycast)(origin, dir, 160);
        end = h && h.point ? h.point : [origin[0] + dir[0] * 120, origin[1] + dir[1] * 120, origin[2] + dir[2] * 120];
      } else {
        end = [origin[0] + dir[0] * 60, origin[1] + dir[1] * 60, origin[2] + dir[2] * 60];
      }
    }
    spawnTracer(from, end);
    counters.tracers++;
    // thin muzzle smoke wisp
    spawnSmokeBurst({ count: 1, pos: from, dir: dir, normal: [0, 1, 0], speed0: 0.5, speed1: 1.3, spread: 0.6, color: [0.5, 0.5, 0.52], size0: 0.035, size1: 0.22, life0: 0.35, life1: 0.65, dens: 0.16, thickness: 0.18, buoy: 0.4, jitter: 0.02, fadeIn: 0.01 });
    if (payload.eject) { spawnShell(payload); counters.shells++; }
  }

  function onExplosion(ev) {
    if (!ev || !ev.pos) return;
    const p = ev.pos;
    const big = !!(ev.large || (ev.radius && ev.radius >= 3.0));
    const fi = floorBelow(p, 20);
    if (typeof ev.groundY === 'number' && Number.isFinite(ev.groundY)) { fi.y = ev.groundY; fi.normal = [0, 1, 0]; }
    const n = fi.normal && fi.normal[1] > 0.4 ? fi.normal : [0, 1, 0];
    // refined fine-grained scorch bloom, surface-normal aligned (bigger footprint for large turret blasts)
    addDecal([p[0], fi.y, p[2]], n, 2, big ? 1.55 : 0.62, big ? 0.92 : 0.84, [1, 1, 1]);
    counters.decals++;
    const cy = p[1] > fi.y + 0.2 ? p[1] : fi.y + 0.25; // blast core height (turret blasts happen up on the mount)
    spawnSmokeBurst({ count: big ? 14 : 8, pos: [p[0], Math.max(fi.y + 0.2, cy), p[2]], normal: n, dir: n, speed0: 1.2, speed1: big ? 4.2 : 3.2, spread: 1.6, color: [0.14, 0.13, 0.13], size0: big ? 0.6 : 0.45, size1: big ? 2.6 : 1.7, life0: 1.4, life1: big ? 4.2 : 2.4, dens: 0.62, thickness: 0.8, buoy: 0.5, jitter: 0.3 });
    // lingering dark wreck smoke column for big blasts
    if (big) spawnSmokeBurst({ count: 6, pos: [p[0], cy + 0.6, p[2]], normal: n, dir: [0, 1, 0], speed0: 0.5, speed1: 1.4, spread: 0.7, color: [0.10, 0.095, 0.095], size0: 0.7, size1: 3.2, life0: 2.6, life1: 4.6, dens: 0.5, thickness: 0.9, buoy: 0.75, jitter: 0.15 });
    const fiD = { y: fi.y, surface: fi.surface, tag: fi.tag };
    // Phase 11c (round 6): white concrete chunks only when the blast floor is concrete / stone (never on metal props,
    // enemy armour or mid-air deaths); every explosion keeps dark metal shards.
    const blastConcrete = fi.surface === 'concrete' || fi.surface === 'shed_floor' || fi.surface === 'ground' || fi.surface === 'asphalt' || fi.surface === 'brick' || fi.surface === 'stone';
    if (blastConcrete) spawnDebris([p[0], fi.y + 0.25, p[2]], n, 'concrete', big ? 22 : 16, fiD);
    spawnDebris([p[0], cy, p[2]], n, 'metal', big ? 12 : 4, fi);
    const nSpark = big ? 36 : 14;
    for (let k = 0; k < nSpark; k++) {
      const c = randCone(n, 2.4);
      spawnAdd({ mode: 1, tile: 1, pos: [p[0], cy, p[2]], vel: [c[0] * (big ? 10 : 7), rr(2, big ? 9 : 6), c[2] * (big ? 10 : 7)], life: rr(0.4, big ? 1.05 : 0.7), width: big ? 0.032 : 0.026, stretch: 0.09, gravity: 11, drag: 1.1, r: 5.6, g: 2.5, b: 0.6, intensity: 1.55, fadePow: 1.0, minPx: 1.8 });
    }
    if (big) {
      // fireball core flash (two expanding additive sprites) + light burst
      spawnAdd({ mode: 0, tile: 2, pos: [p[0], cy, p[2]], life: 0.20, size0: 0.6, size1: 2.9, r: 6.0, g: 3.3, b: 1.1, intensity: 1.6, fadePow: 1.1, fadeIn: 0.001, rotV: 2 });
      spawnAdd({ mode: 0, tile: 9, pos: [p[0], cy, p[2]], life: 0.34, size0: 1.1, size1: 3.8, r: 5.0, g: 2.2, b: 0.6, intensity: 1.25, fadePow: 1.5, fadeIn: 0.002, rotV: 1 });
      if (R.lightPool && R.lightPool.flash) R.lightPool.flash([p[0], cy + 0.2, p[2]], 0xff8a3a, 22, 0.26, 16);
    }
  }

  G.events.on('impact', onImpact);
  G.events.on('weapon:fire', onWeaponFire);
  G.events.on('explosion', onExplosion);

  // ————————————————————————————————————————————————————————————
  // per-frame update
  // ————————————————————————————————————————————————————————————
  let time = 0;
  function update(dt) {
    time += dt;
    updateDebris(dt);
    updateShells(dt);
    updateSmoke(dt);
    updateAdditive(dt);
  }
  function simulate(dt, steps = 1) { for (let i = 0; i < steps; i++) update(dt); }

  function reset() {
    for (const d of debris) d.alive = false;
    for (const s of shells) s.alive = false;
    for (const p of smoke) p.alive = false;
    for (const p of addP) p.alive = false;
    for (const t of tracers) t.alive = false;
    decalRing = 0; decalUsed = 0; shellRing = 0; smokeRing = 0; addRing = 0; tracerRing = 0;
    maxStreakLen = 0; maxRippleSize = 0;
    clearAllAddQuads();
    addGeo.attributes.position.needsUpdate = true; addGeo.attributes.aColor.needsUpdate = true; addGeo.attributes.aCell.needsUpdate = true;
    addGeo.setDrawRange(0, 0);
    counters.impacts.metal = counters.impacts.concrete = counters.impacts.wood = counters.impacts.water = counters.impacts.glass = counters.impacts.other = 0;
    counters.enemyHits = 0;
    counters.decals = counters.smokeBursts = counters.tracers = counters.sparks = counters.splashes = counters.shells = 0;
    debrisSpawned.concrete = debrisSpawned.metal = debrisSpawned.wood = 0; debrisFloatMax = 0; debrisRestFaults = 0;
    lastSurface = null;
    const m0 = new T.Matrix4().makeScale(0, 0, 0);
    for (let i = 0; i < DEBRIS_MAX; i++) debrisMesh.setMatrixAt(i, m0);
    for (let i = 0; i < SHELL_MAX; i++) shellMesh.setMatrixAt(i, m0);
    debrisMesh.instanceMatrix.needsUpdate = true; shellMesh.instanceMatrix.needsUpdate = true;
  }

  const pools = [decalMesh, debrisMesh, shellMesh, smokeMesh, addMesh];

  /** Phase 11c audit: live debris chunks (position, rest flag, kind) + computed support gap for every resting chunk. */
  function debrisList() {
    const out = [];
    let floatMax = 0, faults = 0;
    const phys = P();
    const hasSup = !!(phys && phys.stub !== true && typeof phys.supportHeight === 'function');
    for (const d of debris) {
      if (!d.alive) continue;
      const x = d.pos[0], y = d.pos[1], z = d.pos[2];
      const sup = hasSup ? phys.supportHeight(x, z, y, 0.08, 0.4) : floorUnder(x, y, z, d.floorY);
      const gap = y - sup;
      if (d.rest) { if (gap > floatMax) floatMax = gap; if (gap > 0.05) faults++; }
      out.push({ x: +x.toFixed(3), y: +y.toFixed(3), z: +z.toFixed(3), rest: !!d.rest, kind: d.kind || 'metal', size: +d.size.toFixed(4), floorY: +d.floorY.toFixed(3), support: +sup.toFixed(3), gap: +gap.toFixed(4), bounces: d.bounces, age: +d.age.toFixed(2) });
    }
    // Phase 11d: the resting-chunk support audit is computed only here (on demand), never in the per-frame update loop
    debrisFloatMax = +floatMax.toFixed(4);
    debrisRestFaults = faults;
    return out;
  }
  function getDebug() {
    const drawCalls = pools.reduce((a, m) => a + (m.visible ? 1 : 0), 0);
    const chunks = debrisList(); // Phase 11c audit: live chunks + support gaps
    return {
      drawCalls,
      poolMeshes: pools.length,
      capacities: { decals: DECAL_MAX, debris: DEBRIS_MAX, shells: SHELL_MAX, smoke: SMOKE_MAX, additive: ADD_MAX, tracers: TRACER_MAX },
      active: { decals: decalUsed, debris: debrisActive, shells: shellActive, smoke: smokeActive, additive: addActive, tracers: tracerActive },
      debris: {
        spawned: { ...debrisSpawned }, rest: chunks.filter((c) => c.rest).length,
        restFloatMax: debrisFloatMax, restFaults: debrisRestFaults,
        maxRestGap: +chunks.filter((c) => c.rest).reduce((m, c) => Math.max(m, c.gap), 0).toFixed(4),
      },
      counters: { ...counters, impacts: { ...counters.impacts } },
      lastSurface,
      softDepth: !!(R.post && R.post.depthHalfTex),
      matrixGuard: { maxStreakLen: +maxStreakLen.toFixed(3), maxRippleSize: +maxRippleSize.toFixed(3), staleTracerSlots: 0 },
      time: +time.toFixed(2),
    };
  }

  const api = {
    stub: false, implemented: true, phase: 5,
    update, simulate, reset, getDebug, debrisList,
    pools,
  };
  return api;
}

// ————————————————————————————————————————————————————————————
// ?show=fx showcase — metal wall target, concrete wall target and a puddle target on the test pad, with an
// automatic demo firing script cycling metal → concrete → puddle → air shots.
// ————————————————————————————————————————————————————————————
export function showcase(G, inst) {
  const T = G.THREE;
  const R = G.modules.render;
  const scene = R.scene;
  const M = G.modules.mats;
  const wm = (name) => (M && !M.stub ? M.get(name) : new T.MeshStandardMaterial({ color: 0x555a60, roughness: 0.7, metalness: 0.3 }));
  const stage = new T.Group();
  stage.name = 'FxShowcaseStage';

  // metal wall target (corrugated container steel plate on a crate pedestal)
  const metalPos = [-1.62, 1.52, -2.75], metalRy = 0.30;
  const metalWall = new T.Mesh(new T.BoxGeometry(2.4, 2.24, 0.16), wm('corr_teal'));
  metalWall.position.set(metalPos[0], metalPos[1], metalPos[2]);
  metalWall.rotation.y = metalRy;
  metalWall.castShadow = true; metalWall.receiveShadow = true;
  stage.add(metalWall);
  const metalFrameMat = wm('steel_structural');
  for (const sy of [-1, 1]) {
    const fb = new T.Mesh(new T.BoxGeometry(2.48, 0.08, 0.2), metalFrameMat);
    fb.position.set(metalPos[0], metalPos[1] + sy * 1.14, metalPos[2]); fb.rotation.y = metalRy; stage.add(fb);
  }
  const pedM = new T.Mesh(new T.BoxGeometry(2.2, 0.4, 0.9), wm('corr_blue'));
  pedM.position.set(metalPos[0] + 0.1, 0.2, metalPos[2] + 0.15); pedM.rotation.y = metalRy; pedM.castShadow = true; pedM.receiveShadow = true; stage.add(pedM);

  // concrete wall target on a concrete plinth
  const concPos = [1.80, 1.44, -2.88], concRy = -0.28;
  const concWall = new T.Mesh(new T.BoxGeometry(2.1, 2.08, 0.32), wm('concrete_wall'));
  concWall.position.set(concPos[0], concPos[1], concPos[2]);
  concWall.rotation.y = concRy;
  concWall.castShadow = true; concWall.receiveShadow = true;
  stage.add(concWall);
  const plinth = new T.Mesh(new T.BoxGeometry(2.3, 0.4, 0.86), wm('concrete_quay'));
  plinth.position.set(concPos[0], 0.2, concPos[2] + 0.12); plinth.rotation.y = concRy; plinth.castShadow = true; plinth.receiveShadow = true; stage.add(plinth);

  // puddle target: glossy dark water disc + asphalt apron
  const pud = new T.Mesh(new T.CircleGeometry(1.0, 44), new T.MeshStandardMaterial({ name: 'FX_Puddle', color: 0x0a1319, roughness: 0.045, metalness: 0.78, envMapIntensity: 1.25 }));
  pud.rotation.x = -Math.PI / 2;
  pud.scale.set(1.18, 0.82, 1);
  pud.position.set(0.46, 0.012, 0.42);
  pud.receiveShadow = true;
  stage.add(pud);
  const apron = new T.Mesh(new T.CircleGeometry(1.45, 36), wm('asphalt_yard'));
  apron.rotation.x = -Math.PI / 2;
  apron.scale.set(1.15, 0.86, 1);
  apron.position.set(0.46, 0.006, 0.42);
  apron.receiveShadow = true;
  stage.add(apron);

  // practical showcase lights (warm key + cool rim) so effects & targets read clearly
  const key = new T.PointLight(0xffc58a, 5.2, 15, 2); key.position.set(-0.3, 3.2, 1.4); stage.add(key);
  const rim = new T.PointLight(0x9fc6ee, 3.4, 14, 2); rim.position.set(2.5, 2.6, 1.2); stage.add(rim);
  scene.add(stage);

  const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const mN = [Math.sin(metalRy), 0, Math.cos(metalRy)];
  const mR = [Math.cos(metalRy), 0, -Math.sin(metalRy)];
  const mC = [metalPos[0] + mN[0] * 0.075, metalPos[1], metalPos[2] + mN[2] * 0.075];
  const cN = [Math.sin(concRy), 0, Math.cos(concRy)];
  const cR = [Math.cos(concRy), 0, -Math.sin(concRy)];
  const cC = [concPos[0] + cN[0] * 0.165, concPos[1], concPos[2] + cN[2] * 0.165];
  const cam = [0.52, 1.62, 3.55, 0.30, 1.05, -2.45];
  R.setHomeCamera(cam);

  const muzzle = [cam[0] + 0.10, cam[1] - 0.15, cam[2] - 0.42];
  let seedN = 1;
  const seq = [];
  function demoShot(kind) {
    if (!inst || inst.stub) return null;
    seedN++;
    const jx = ((seedN * 37) % 11) / 11 - 0.5, jy = ((seedN * 53) % 9) / 9 - 0.5;
    let point, normal, surface, dir, hitPoint;
    if (kind === 'metal') {
      point = [mC[0] + mR[0] * jx * 1.3, mC[1] + jy * 1.1, mC[2] + mR[2] * jx * 1.3];
      normal = mN; surface = 'metal';
    } else if (kind === 'concrete') {
      point = [cC[0] + cR[0] * jx * 1.15, cC[1] + jy * 1.0, cC[2] + cR[2] * jx * 1.15];
      normal = cN; surface = 'concrete';
    } else if (kind === 'puddle') {
      point = [0.46 + jx * 0.95, 0.012, 0.42 + jy * 0.55];
      normal = [0, 1, 0]; surface = 'puddle';
    } else {
      point = null; normal = null; surface = null;
    }
    if (kind === 'air') {
      dir = norm([-0.32 + jx * 0.2, 0.42, -1]);
      hitPoint = [muzzle[0] + dir[0] * 150, muzzle[1] + dir[1] * 150, muzzle[2] + dir[2] * 150];
    } else {
      dir = norm([point[0] - muzzle[0], point[1] - muzzle[1], point[2] - muzzle[2]]);
      hitPoint = point;
    }
    const eject = [cam[0] + 0.22, cam[1] - 0.12, cam[2] - 0.5];
    const ejectDir = norm([0.8, 0.42, 0.3]);
    G.events.emit('weapon:fire', { origin: [cam[0], cam[1], cam[2]], dir, muzzle, eject, ejectDir, hitPoint, ammo: 30 - (seedN % 20), ads: 0, weapon: 'PR-9', showcase: true });
    if (surface) {
      G.events.emit('impact', { point, normal, surface, enemy: null, part: null, from: muzzle, dir, weapon: 'PR-9' });
    }
    return { kind, surface, point, normal };
  }
  inst.demoShot = demoShot;
  // pre-seed one volley of each kind so the very first frame already shows all three profiles + an air tracer
  demoShot('metal'); inst.simulate(0.045);
  demoShot('concrete'); inst.simulate(0.045);
  demoShot('puddle'); inst.simulate(0.045);
  demoShot('air'); inst.simulate(0.010);
  const demo = { t: 0, next: 0.16, cycle: 0, kinds: ['metal', 'concrete', 'puddle', 'air', 'metal', 'concrete', 'metal', 'puddle'] };
  inst.showcaseDemo = demo;
  // live demo loop: keep cycling the 4 shot kinds while the showcase runs
  const baseUpdate = inst.update;
  inst.update = (dt) => {
    baseUpdate(dt);
    demo.t += dt;
    if (demo.t >= demo.next) {
      demoShot(demo.kinds[demo.cycle % demo.kinds.length]);
      demo.cycle++;
      demo.next += 0.42;
    }
  };
  inst.showcaseStage = { metalPoint: mC, metalNormal: mN, concretePoint: cC, concreteNormal: cN, puddlePoint: [0.46, 0.012, 0.42] };
  return { cam, camPresets: { surfaces: cam } };
}
