// level.js — Phase 4: TIDEGATE-7 full level assembly (DESIGN.md §2)—structures, 30-prop placements, lighting,
// colliders, stair ramps, nav metadata, dynamic relays/rings/skiff, interiorBox registration.
// Units: meters; +X east, +Z south (sea), +Y up. Land slab x[-40,40] z[-30,24] y=0; jetty x[4,12] z[24,50] y=0;
// substation deck x[-40,-12] z[-30,-6] top y=3.2 (slab 0.3 thick -> 2.9 m clear under-deck);
// assembly shed x[10,38] z[-28,-4], eaves 6.4 / ridge 8.2, south portal x[16,24] h=5, west door z[-20,-16] h=4.2.

import { FLOW_CONFIG } from '../core/tables/flow-config.js';
import { createGeoKit } from './geo.js';
import { createPropsModule } from './props.js';
import { create as createPhysics } from './physics.js';
import { create as createBackdrop } from './backdrop.js';
import { create as createGround } from './ground.js';
import { computeRainCullBoxes } from './cull.js';
import { buildRoofHeightMap, roofHeightLookup } from './roofmap.js';

export const implemented = true;
export const phase = 4;

export const LEVEL_CAMS = Object.freeze({
  v1: [8, 1.7, 44, 8, 1.4, 10],        // landing view (player start eye height)
  v2: [8, 1.7, 24, 0, 2.2, -8],        // shoreline vista
  v3: [-24, 4.9, -14, 24, 2.0, 16],    // deck overlook
  v4: [20, 1.7, -8, 24, 1.2, -21],     // inside the assembly shed
  v5: [9.5, 1.7, 41, 5.8, 1.5, 34],    // jetty relay J-3
  grand: [3.4, 1.85, 27.2, -12.5, 11.5, 0.5], // Phase 8 golden-dusk vista: gantry cranes + skybridge + tall hall
  top: [0, 65, 0, 0, 0, 0],            // overhead audit
});

const surfaceFor = (name) => {
  if (/^(concrete|jersey)/.test(name)) return 'concrete';          // concrete blocks / jersey barriers / deck blocks
  if (name === 'pallet' || name === 'cable_reel' || name === 'workbench') return 'wood'; // timber pallets, cable reels, benches
  if (name === 'tarp_stack') return 'concrete';                     // canvas-covered soft cover reads as dull thud
  return 'metal';                                                   // containers, steel crates, drums, cabinets, masts …
};

export function create(G) {
  const T = G.THREE;
  const R = G.modules.render;
  const scene = R.scene;
  const K = createGeoKit(G);
  const M = G.modules.mats;
  if (!G.modules.props) { G.modules.props = createPropsModule(G); G.modules.props.name = 'props'; }
  const P = G.modules.props;

  const stage = new T.Group();
  stage.name = 'LevelStage';
  const colliders = [];
  const ramps = [];
  const placements = [];
  // Phase 11b (round 5) audit collectors
  const supportPosts = [];   // skybridge support posts (grounded on yard footings)
  const tankLadders = [];    // silo maintenance ladders (south face, clear of the copper manifold)
  let tankManifold = null;   // copper manifold run between the two silos
  const stairMembers = [];   // every horizontal structural member of the south-wall stair tower
  const stairFlights = [];   // 4 tower flight ramps (for the walk-envelope clearance audit)
  const s1StairRails = [];   // Phase 11c: S-1 stair A/B handrail capsule colliders (bullets still pass through the gaps)
  const bridgeRailCols = [];  // Phase 11d: pipe-skybridge yellow handrail capsule colliders (bullets use the BVH rods)
  const bridgePipeCols = [];  // Phase 11d: pipe-skybridge pipe-trough solid colliders (tops = pipe crowns)
  const dynList = [];
  const staticLights = [];
  const updatables = [];
  // Phase 8: precise bullet primitives (physics.raycastBullet) — thin rods/capsules + vertical cylinders.
  // Coarse player colliders with these tags are NEVER treated as solid air boxes for bullets.
  const bulletRods = [];
  const bulletCyls = [];
  const bulletExclude = ['rail', 'jetty_rail', 'boundary', 'tank', 'pipe_rack'];
  const addRod = (a, b, r, surface = 'metal') => bulletRods.push({ a: a.slice(), b: b.slice(), r, surface });
  let seedCounter = 0;
  let time = 0;
  let skiffMesh = null;
  let skiffAttached = false;

  const col = (minx, miny, minz, maxx, maxy, maxz, tag = 'struct', surface = 'concrete') => {
    const c = { min: [minx, miny, minz], max: [maxx, maxy, maxz], tag, surface };
    colliders.push(c);
    return c;
  };

  // ——— static mesh helper: geometry transformed to WORLD space, vertex FX baked in world Y (ground contact at y=0) ———
  const addMesh = (matName, geo, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, opts = {}) => {
    if (!geo || !geo.isBufferGeometry) throw new Error(`addMesh bad geometry for "${matName}" (${typeof geo})`);
    const m4 = new T.Matrix4().compose(
      new T.Vector3(x, y, z),
      new T.Quaternion().setFromEuler(new T.Euler(rx, ry, rz, 'YXZ')),
      new T.Vector3(1, 1, 1)
    );
    geo.applyMatrix4(m4);
    K.bakeVertexFX(geo, {
      seed: opts.seed !== undefined ? opts.seed : ++seedCounter,
      groundY: opts.groundY !== undefined ? opts.groundY : 0,
      contact: opts.contact !== undefined ? opts.contact : 0.2,
    });
    const m = new T.Mesh(geo, M.world(matName));
    m.castShadow = opts.cast !== false;
    m.receiveShadow = opts.recv !== false;
    m.userData.propTag = opts.tag || null;
    // Phase 11d: outer-zone dressing (beyond the fence) never casts into the yard shadow map and never enters the
    // ground planar-reflection pass (merged into its own no-mirror buckets by mergeStatic).
    if (opts.outer) { m.castShadow = false; m.userData.noReflect = true; }
    stage.add(m);
    return m;
  };
  const addEmissive = (matName, geo, x, y, z, rx = 0, ry = 0, rz = 0) => {
    if (!geo || !geo.isBufferGeometry) throw new Error(`addEmissive bad geometry for "${matName}"`);
    const m4 = new T.Matrix4().compose(new T.Vector3(x, y, z), new T.Quaternion().setFromEuler(new T.Euler(rx, ry, rz, 'YXZ')), new T.Vector3(1, 1, 1));
    geo.applyMatrix4(m4);
    const m = new T.Mesh(geo, M.get(matName));
    m.castShadow = false;
    m.receiveShadow = false;
    stage.add(m);
    return m;
  };
  const addDecalWorld = (labelId, w, h, x, y, z, ry = 0) => {
    const geo = new T.PlaneGeometry(w, h);
    const colAttr = new Float32Array(geo.attributes.position.count * 3).fill(1);
    geo.setAttribute('color', new T.BufferAttribute(colAttr, 3));
    geo.applyMatrix4(new T.Matrix4().compose(new T.Vector3(x, y, z), new T.Quaternion().setFromEuler(new T.Euler(0, ry, 0)), new T.Vector3(1, 1, 1)));
    const m = new T.Mesh(geo, M.getLabelMaterial(labelId));
    m.castShadow = false;
    m.receiveShadow = false;
    m.renderOrder = 2;
    stage.add(m);
    return m;
  };

  // ——— prop placement with rotation-aware world AABBs + ramp / dynamic extraction ———
  function placeProp(name, x, y, z, rotY = 0, opts = {}) {
    const g = P.build(name, opts.buildOpts || {});
    g.position.set(x, y, z);
    g.rotation.y = rotY;
    const tag = opts.tag || name;
    g.traverse((o) => { if (o.isMesh) o.userData.propTag = tag; });
    if (opts.outer) g.traverse((o) => { if (o.isMesh) { o.castShadow = false; o.userData.noReflect = true; } });
    stage.add(g);
    const cos = Math.cos(rotY), sin = Math.sin(rotY);
    const surface = opts.surface || surfaceFor(name);
    const worldAabbs = [];
    for (const a of (g.userData.aabbs || [])) {
      let minx = Infinity, maxx = -Infinity, minz = Infinity, maxz = -Infinity;
      for (const xx of [a[0], a[3]]) for (const zz of [a[2], a[5]]) {
        const wx = x + xx * cos + zz * sin;
        const wz = z - xx * sin + zz * cos;
        if (wx < minx) minx = wx; if (wx > maxx) maxx = wx;
        if (wz < minz) minz = wz; if (wz > maxz) maxz = wz;
      }
      const c = col(minx, y + a[1], minz, maxx, y + a[4], maxz, tag, surface);
      worldAabbs.push(c);
    }
    // Phase 9: real rendered-geometry world bounds BEFORE mergeStatic (per-placement Box3 grounding audit)
    g.updateMatrixWorld(true);
    const vb = new T.Box3().setFromObject(g);
    const visBox = { min: [+vb.min.x.toFixed(3), +vb.min.y.toFixed(3), +vb.min.z.toFixed(3)], max: [+vb.max.x.toFixed(3), +vb.max.y.toFixed(3), +vb.max.z.toFixed(3)] };
    // Phase 11 audit metadata: local decal quads, relay status-light world anchor, pump closed loop, sentry seat
    const decalQuads = g.userData.decalQuads ? g.userData.decalQuads.map((q) => ({ ...q })) : null;
    let statusLight = null;
    if (g.userData.statusLight) {
      const sl = g.userData.statusLight;
      statusLight = {
        local: { ...sl.local }, half: sl.local.half, supportTopY: sl.supportTopY, mastBaseY: sl.mastBaseY, rotY, baseY: y,
        world: [+(x + sl.local.x * cos + sl.local.z * sin).toFixed(4), +(y + sl.local.y).toFixed(4), +(z - sl.local.x * sin + sl.local.z * cos).toFixed(4)],
      };
    }
    const closedLoop = g.userData.closedLoop ? { ...g.userData.closedLoop } : null;
    const roofLight = g.userData.roofLight ? { ...g.userData.roofLight } : null;
    const seat = g.userData.seat ? { ...g.userData.seat } : null;
    const ibc = g.userData.ibc ? { ...g.userData.ibc } : null;
    const assembly = g.userData.assembly ? JSON.parse(JSON.stringify(g.userData.assembly)) : null;
    placements.push({ name, x, y, z, rotY, tag, aabbs: worldAabbs, opts: opts.edit || null, visBox, outer: !!opts.outer, decalQuads, statusLight, closedLoop, seat, roofLight, ibc, assembly });
    if (g.userData.ramp) {
      const r = g.userData.ramp;
      const sx = x + r.z0 * sin, sz = z + r.z0 * cos;
      const ex = x + r.z1 * sin, ez = z + r.z1 * cos;
      ramps.push({ x0: sx, z0: sz, x1: ex, z1: ez, h0: y + r.baseY, h1: y + r.topY, halfW: r.halfW, tag: name, stairs: r.steps || 0, rise: r.rise || 0 });
    }
    if (g.userData.dynamic) {
      for (const dsp of g.userData.dynamic) {
        const m = dsp.mesh;
        const lx = m.position.x, ly = m.position.y, lz = m.position.z;
        m.position.set(x + lx * cos + lz * sin, y + ly, z - lx * sin + lz * cos);
        m.rotation.y += rotY;
        scene.add(m);
        dynList.push({ mesh: m, kind: dsp.kind, index: dsp.index, phase: dsp.phase, baseY: m.position.y });
      }
    }
    return g;
  }

  // ═══════════════════════════════════════════════════════════
  // 1. Perimeter: north seawall, quay wall + parapet, fences
  // ═══════════════════════════════════════════════════════════
  addMesh('concrete_wall', K.chamferBox(80, 4.5, 0.8, 0.06), 0, 2.25, -30.2, 0, 0, 0, { seed: 1 });
  col(-40, 0, -30.6, 40, 4.5, -29.8, 'seawall', 'concrete');
  for (let x = -36; x <= 36; x += 8) addMesh('concrete_wall', K.chamferBox(0.9, 4.3, 0.5, 0.05), x, 2.15, -29.4, 0, 0, 0, { seed: 100 + x });
  addMesh('steel_structural', K.cylinder(0.09, 0.09, 78, 8), 0, 4.35, -29.7, 0, 0, Math.PI / 2, { seed: 3 });
  for (const x of [-30, -12, 8, 26]) addEmissive('lamp_cool', new T.BoxGeometry(0.22, 0.08, 0.1), x, 3.9, -29.65);

  // quay wall face (south edge) + parapet 0.4 m with a 10 m mouth for the jetty x[3,13]
  // Phase 11: wall face occupies z[24.0,24.25] (outside the land slab); the old z[23.75,24.0] top was coplanar with
  // the land top y=0 and caused the flickering grey strip at the Z=24 seam.
  addMesh('concrete_quay', K.chamferBox(80, 1.9, 0.25, 0.05), 0, -0.95, 24.125, 0, 0, 0, { seed: 2, groundY: 0, contact: 0 });
  col(-40, -1.9, 23.95, 40, 0.0, 24.25, 'quay', 'concrete');
  addMesh('concrete_quay', K.chamferBox(43.9, 0.42, 0.32, 0.04), -18.05, 0.21, 23.85, 0, 0, 0, { seed: 4 });
  col(-40, 0, 23.7, 3.9, 0.42, 24.0, 'parapet', 'concrete');
  addMesh('concrete_quay', K.chamferBox(27.9, 0.42, 0.32, 0.04), 26.05, 0.21, 23.85, 0, 0, 0, { seed: 5 });
  col(12.1, 0, 23.7, 40, 0.42, 24.0, 'parapet', 'concrete');
  // quay bollards every ~4 m
  for (let x = -38; x <= 38; x += 4) {
    if (x > 2 && x < 14) continue;
    placeProp('quay_bollard', x, 0, 23.4, 0);
  }
  // perimeter mesh fences east & west
  for (let z = -27.5; z <= 21; z += 3.0) {
    placeProp('fence_panel', 39.8, 0, z, -Math.PI / 2, { tag: 'boundary', surface: 'metal' });
    placeProp('fence_panel', -39.8, 0, z, Math.PI / 2, { tag: 'boundary', surface: 'metal' });
    for (const fx of [-0.4, 0.4]) for (const sx of [-39.8, 39.8]) addRod([sx + fx, 0, z], [sx + fx, 2.3, z], 0.026); // mesh-fence posts only
  }
  for (const sx of [-39.8, 39.8]) for (const fy of [0.28, 2.25]) addRod([sx, fy, -28.0], [sx, fy, 21.5], 0.028);
  col(39.7, 0, -29, 39.95, 2.4, 22.5, 'boundary', 'metal');
  col(-39.95, 0, -29, -39.7, 2.4, 22.5, 'boundary', 'metal');

  // ═══════════════════════════════════════════════════════════
  // 2. South jetty (Z1): deck, beams, piles, railings, lamp posts
  // ═══════════════════════════════════════════════════════════
  // Phase 11: deck raised +0.018 m (top y = 0.018) so it never shares the land / quay-wall y = 0 plane; a sloped steel
  // lip (z 22.95 → 24.02, top −0.0005 → 0.0225) bridges the 18 mm step flush to the yard.
  const JETTY_Y = 0.018;
  addMesh('steel_plate_deck', K.chamferBox(8, 0.35, 26, 0.05), 8, JETTY_Y - 0.175, 37, 0, 0, 0, { seed: 10, contact: 0 });
  addMesh('steel_plate_deck', K.chamferBox(8, 0.05, 1.07, 0.012), 8, -0.014, 23.485, -0.0215, 0, 0, { seed: 12, contact: 0, groundY: 0 });
  for (const x of [4.5, 8, 11.5]) addMesh('steel_structural', K.beam([x, -0.62, 24.2], [x, -0.62, 49.8], 0.22, 0.42), 0, 0, 0, 0, 0, 0, { seed: 11 + x, contact: 0 });
  for (let z = 25.5; z <= 49; z += 3.0) addMesh('steel_structural', K.beam([4.1, -0.55, z], [11.9, -0.55, z], 0.16, 0.3), 0, 0, 0, 0, 0, 0, { seed: 20 + z, contact: 0 });
  for (const x of [4.5, 11.5]) for (let z = 26; z <= 48.5; z += 4.5) addMesh('rust_heavy', K.cylinder(0.3, 0.34, 4.2, 10), x, -2.2, z, 0, 0, 0, { seed: 40 + z + x, groundY: -10, contact: 0 });
  // railings both sides + south end (colliders); leave the north mouth open
  const jrail = (x0, z0, x1, z1) => {
    const dx = x1 - x0, dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    addMesh('paint_safety_yellow', K.beam([x0, 1.09, z0], [x1, 1.09, z1], 0.05, 0.05), 0, 0, 0, 0, 0, 0, { seed: 60 + x0 + z0, groundY: -10, contact: 0 });
    addMesh('paint_safety_yellow', K.beam([x0, 0.6, z0], [x1, 0.6, z1], 0.035, 0.035), 0, 0, 0, 0, 0, 0, { seed: 61 + x0 + z0, groundY: -10, contact: 0 });
    const n = Math.max(1, Math.round(len / 2.0));
    for (let i = 0; i <= n; i++) {
      const t = Math.min(1, i / n);
      addMesh('paint_safety_yellow', K.cylinder(0.026, 0.03, 1.1, 8), x0 + dx * t, 0.55, z0 + dz * t, 0, 0, 0, { seed: 62 + i + z0, groundY: -10, contact: 0 });
      addRod([x0 + dx * t, 0, z0 + dz * t], [x0 + dx * t, 1.1, z0 + dz * t], 0.03);
    }
    addRod([x0, 1.09, z0], [x1, 1.09, z1], 0.028);
    addRod([x0, 0.6, z0], [x1, 0.6, z1], 0.022);
    col(Math.min(x0, x1) - 0.09, 0, Math.min(z0, z1) - 0.09, Math.max(x0, x1) + 0.09, 1.1, Math.max(z0, z1) + 0.09, 'jetty_rail', 'metal');
  };
  jrail(4.06, 24.4, 4.06, 49.94);
  jrail(11.94, 24.4, 11.94, 49.94);
  // Phase 9: south-end boarding gap (x 6.42..9.58, 3.16 m) — the skiff docks in open water beyond z=51.7
  jrail(4.06, 49.94, 6.42, 49.94);
  jrail(9.58, 49.94, 11.94, 49.94);
  // cantilevered boarding step platform (top y=0) outside the gap + side rails + player-only anti-fall stop
  addMesh('steel_plate_deck', K.chamferBox(2.9, 0.12, 1.25, 0.03), 8, -0.06, 50.625, 0, 0, 0, { seed: 81, groundY: -10, contact: 0, tag: 'jetty' });
  for (const bx of [6.9, 8.0, 9.1]) addMesh('steel_structural', K.beam([bx, -0.55, 49.85], [bx, -0.12, 51.15], 0.1, 0.18), 0, 0, 0, 0, 0, 0, { seed: 82 + bx, groundY: -10, contact: 0, tag: 'jetty' });
  col(6.55, -0.25, 50.0, 9.45, 0.0, 51.3, 'jetty', 'metal');
  for (const sx of [6.60, 9.40]) {
    addMesh('paint_safety_yellow', K.beam([sx, 1.02, 50.02], [sx, 1.02, 51.16], 0.045, 0.045), 0, 0, 0, 0, 0, 0, { seed: 83 + sx, groundY: -10, contact: 0, tag: 'jetty_rail' });
    addMesh('paint_safety_yellow', K.beam([sx, 0.54, 50.02], [sx, 0.54, 51.16], 0.035, 0.035), 0, 0, 0, 0, 0, 0, { seed: 84 + sx, groundY: -10, contact: 0, tag: 'jetty_rail' });
    for (const pz of [50.04, 50.60, 51.14]) addMesh('paint_safety_yellow', K.cylinder(0.026, 0.03, 1.05, 8), sx, 0.525, pz, 0, 0, 0, { seed: 85 + pz + sx, groundY: -10, contact: 0, tag: 'jetty_rail' });
    col(sx - 0.05, 0, 50.0, sx + 0.05, 1.08, 51.3, 'jetty_rail', 'metal');
  }
  // low yellow toe-board at the outer lip + invisible player-only stop (keeps the capsule from sprinting into the gap; bullets ignore colliders)
  addMesh('paint_safety_yellow', K.chamferBox(2.9, 0.07, 0.05, 0.012), 8, 0.035, 51.275, 0, 0, 0, { seed: 86, groundY: -10, contact: 0, tag: 'jetty_rail' });
  col(6.55, 0, 51.24, 9.45, 1.05, 51.30, 'boarding_stop', 'metal');
  // jetty lamp posts (4, alternating sides, cool LED heads)
  for (const [lx, ly, lz] of FLOW_CONFIG.world.lampPosts) {
    addMesh('steel_galvanized', K.cylinder(0.045, 0.06, 3.9, 8), lx, 1.95, lz, 0, 0, 0, { seed: 70 + lz, groundY: -10, contact: 0 });
    const inward = lx < 8 ? 1 : -1;
    addMesh('steel_galvanized', K.beam([lx, 3.86, lz], [lx + inward * 0.5, 3.86, lz], 0.05, 0.05), 0, 0, 0, 0, 0, 0, { seed: 71 + lz, groundY: -10, contact: 0 });
    addEmissive('lamp_cool', new T.BoxGeometry(0.34, 0.05, 0.16), lx + inward * 0.42, 3.82, lz);
    col(lx - 0.1, 0, lz - 0.1, lx + 0.1, 3.9, lz + 0.1, 'jetty_lamp', 'metal');
  }
  // jetty cover props (DESIGN §2.3.1)
  placeProp('crate_steel_l', 10.6, 0, 30.0, 0.0);
  placeProp('tarp_stack', 5.9, 0, 39.3, 0.0);
  placeProp('barrel_drum', 10.4, 0, 41.4, 0);
  placeProp('barrel_drum', 10.4, 0, 42.5, 0);
  placeProp('cable_reel', 8.3, 0, 36.7, 0);

  // ═══════════════════════════════════════════════════════════
  // 3. Central yard (Z2): container canyon SW, barriers, edge props, light masts
  // ═══════════════════════════════════════════════════════════
  // container canyon: 40ft & 20ft stacks with ~2.8 m lanes (see DESIGN §2.3.1)
  placeProp('container40', -28.5, 0, 14.0, Math.PI / 2);                   // 40ft along Z
  placeProp('container20', -23.2, 0, 9.6, Math.PI / 2);                   // 20ft stack lower
  placeProp('container20', -23.2, 2.59, 9.6, Math.PI / 2, { buildOpts: { bodyMat: 'corr_blue', label: 'serial_b' } });
  placeProp('container20', -33.2, 0, 21.2, 0, { buildOpts: { bodyMat: 'corr_blue', label: 'serial_a' } });     // single along X
  placeProp('container40', -30.0, 0, 3.5, 0);                             // 40ft along X
  placeProp('container20', -30.0, 2.59, 3.5, 0, { buildOpts: { bodyMat: 'corr_teal', label: 'serial_a' } });   // top 20ft
  placeProp('container20', -35.2, 0, 9.6, Math.PI / 2, { buildOpts: { bodyMat: 'corr_blue', label: 'serial_b' } });
  // Phase 8: 3-tier staggered container high walls (every added tier rests exactly on the stack top; no overlaps)
  placeProp('container20', -23.2, 5.18, 9.6, Math.PI / 2, { buildOpts: { bodyMat: 'corr_red', label: 'serial_a' } });
  placeProp('container20', -30.0, 5.18, 3.5, 0, { buildOpts: { bodyMat: 'corr_blue', label: 'serial_b' } });
  placeProp('container40', -28.5, 2.59, 14.0, Math.PI / 2, { buildOpts: { bodyMat: 'corr_teal', label: 'serial_b' } });
  placeProp('container20', -30.0, 5.18, 11.5, Math.PI / 2, { buildOpts: { bodyMat: 'corr_rust', label: 'serial_a' } }); // rests on the 40ft mid tier
  placeProp('container20', -32.5, 0, 16.7, Math.PI / 2, { buildOpts: { bodyMat: 'corr_teal', label: 'serial_b' } });
  placeProp('container20', -32.5, 2.59, 16.7, Math.PI / 2, { buildOpts: { bodyMat: 'corr_blue', label: 'serial_a' } });
  placeProp('container20', -32.5, 5.18, 16.7, Math.PI / 2, { buildOpts: { bodyMat: 'corr_red', label: 'serial_b' } });
  // Phase 10: 4th tier on the west canyon wall + second tier on the south-west single (2–4 tier skyline)
  placeProp('container20', -23.2, 7.77, 9.6, Math.PI / 2, { buildOpts: { bodyMat: 'corr_yellow', label: 'serial_a' } });
  placeProp('container20', -33.2, 2.59, 21.2, 0, { buildOpts: { bodyMat: 'corr_green', label: 'serial_a' } });
  // east-side working containers (yard depth)
  placeProp('container20', 26.0, 0, 9.0, 0.0, { buildOpts: { bodyMat: 'corr_blue', label: 'serial_a' } });
  placeProp('container20', 26.0, 2.59, 9.0, 0.0, { buildOpts: { bodyMat: 'corr_teal', label: 'serial_b' } });
  // jersey barrier chicane (moved clear of the new 3-tier container canyon lane x[-3.08,-0.86])
  placeProp('jersey_barrier', 10.95, 0, 21.9, Math.PI / 2);
  placeProp('jersey_barrier', 8.0, 0, 17.6, 0);
  placeProp('jersey_barrier', 14.0, 0, 19.0, 0);
  placeProp('jersey_barrier', -6.2, 0, 12.2, 0);
  // south-edge yard props
  placeProp('barrel_drum', -16.8, 0, 22.1, 0);
  placeProp('barrel_drum', -16.1, 0, 22.3, 0);
  placeProp('barrel_drum', -15.4, 0, 21.9, 0);
  placeProp('pallet', -14.0, 0, 22.2, 0);
  placeProp('tarp_stack', 19.5, 0, 21.0, 0);
  placeProp('crate_steel_l', 21.4, 0, 21.3, 0);
  // light masts (yard center + SE) with sodium heads
  placeProp('light_mast', 0, 0, 10, 0);
  placeProp('light_mast', 32, 0, 16, 0);

  // ═══════════════════════════════════════════════════════════
  // 3b. Phase 9 yard density: pass-through container lanes, staggered 20/40ft cover walls, forklift, generator trailer,
  //     crate/pallet stacks, industrial pipe elbow, culvert stack, mobile light towers & barrier groups.
  //     Every piece keeps >= 2.0 m lanes and leaves all 3 relays, stairs, skybridge & extraction reachable.
  // ═══════════════════════════════════════════════════════════
  // pass-through container lanes (both ends open, walk-through; aligned north-south / east-west)
  placeProp('container40_open', 10.5, 0, 5.0, Math.PI / 2, { buildOpts: { bodyMat: 'corr_teal', label: 'serial_a' } }); // N-S tunnel lane from jetty mouth to shed portal
  placeProp('container20_open', -5.5, 0, 3.5, 0.0, { buildOpts: { bodyMat: 'corr_blue', label: 'serial_b' } });          // E-W tunnel on the west side
  placeProp('container20_open', 6.0, 0, -17.0, Math.PI / 2, { buildOpts: { bodyMat: 'corr_rust', label: 'serial_a' } });        // Phase 11: moved clear of gantry-2's steel legs/braces; N-S tunnel on the west approach
  // staggered 20/40ft stacks forming alleys
  placeProp('container20', 17.0, 0, 6.0, Math.PI / 2, { buildOpts: { bodyMat: 'corr_blue', label: 'serial_a' } });
  placeProp('container20', 17.0, 2.59, 6.0, Math.PI / 2, { buildOpts: { bodyMat: 'corr_red', label: 'serial_b' } });
  placeProp('container20', -6.0, 0, 10.2, 0.0, { buildOpts: { bodyMat: 'corr_red', label: 'serial_a' } });
  placeProp('container20', -6.0, 2.59, 10.2, 0.0, { buildOpts: { bodyMat: 'corr_teal', label: 'serial_b' } });
  placeProp('container20', -11.5, 0, 20.2, Math.PI / 2, { buildOpts: { bodyMat: 'corr_rust', label: 'serial_b' } });
  // heavy yard kit / cover
  placeProp('forklift', 20.2, 0, 1.4, Math.PI);
  placeProp('generator_trailer', 23.2, 0, 13.8, Math.PI / 2);
  placeProp('wood_crate_stack', 13.0, 0, 13.2, 0.2);
  placeProp('wood_crate_stack', 29.6, 0, 18.2, 0.3);
  placeProp('pallet_stack', 15.8, 0, 15.2, 0.25);
  placeProp('industrial_pipe_elbow', 28.4, 0, 14.8, 0);
  placeProp('culvert_stack', 4.6, 0, 3.0, 0);
  placeProp('mobile_light_tower', 4.5, 0, 17.0, Math.PI / 2);
  placeProp('mobile_light_tower', 35.0, 0, 21.3, -Math.PI / 2);
  placeProp('jersey_barrier', 27.6, 0, 21.4, 0);
  placeProp('jersey_barrier', 31.2, 0, 21.4, 0);
  placeProp('cable_reel', 25.4, 0, 16.6, 0.4);

  // ═══════════════════════════════════════════════════════════
  // 3c. Phase 10 container canyons + reference-grade port clutter (all colliders audited, lanes >= 2.0 m)
  // ═══════════════════════════════════════════════════════════
  // Central 3-tier canyon: two parallel 20ft container walls x[-5.52,-3.08] and x[-0.86,1.58], z[13.97,20.03];
  // the lane between their inner faces is 2.22 m wide at x = -1.97 and opens north to the cross yard / south to the quay.
  for (const [y, mat, label] of [[0, 'corr_teal', 'serial_a'], [2.59, 'corr_red', 'serial_b'], [5.18, 'corr_yellow', 'serial_a']]) {
    placeProp('container20', -4.30, y, 17.0, Math.PI / 2, { buildOpts: { bodyMat: mat, label } });
  }
  for (const [y, mat, label] of [[0, 'corr_yellow', 'serial_b'], [2.59, 'corr_green', 'serial_a'], [5.18, 'corr_blue', 'serial_b']]) {
    placeProp('container20', 0.36, y, 17.0, Math.PI / 2, { buildOpts: { bodyMat: mat, label } });
  }
  // North-west stacked canyon: 4-tier wall at x=-19.0 and 3-tier wall at x=-12.4, z[-0.03,6.03]; lane x=-15.7 is 4.16 m,
  // and the side lane between the 3-tier stack and the west tunnel is 2.65 m.
  for (const [y, mat, label] of [[0, 'corr_teal', 'serial_b'], [2.59, 'corr_red', 'serial_a'], [5.18, 'corr_yellow', 'serial_b'], [7.77, 'corr_green', 'serial_a']]) {
    placeProp('container20', -19.0, y, 3.0, Math.PI / 2, { buildOpts: { bodyMat: mat, label } });
  }
  for (const [y, mat, label] of [[0, 'corr_green', 'serial_a'], [2.59, 'corr_blue', 'serial_b'], [5.18, 'corr_red', 'serial_a']]) {
    placeProp('container20', -12.4, y, 3.0, Math.PI / 2, { buildOpts: { bodyMat: mat, label } });
  }
  // reference clutter: IBC totes in steel cages (yard, portal-east, jetty), olive sandbag lines, traffic cones, A-frame signs
  placeProp('ibc_tote', 11.3, 0, 16.5, 0.15);
  placeProp('ibc_tote', 11.3, 0, 17.75, -0.1);
  placeProp('ibc_tote', 35.9, 0, -1.8, 0.2);
  placeProp('ibc_tote', 10.85, 0, 37.1, -0.12);
  placeProp('sandbag_wall', -19.3, 0, 22.0, 0);
  placeProp('sandbag_wall', -25.6, 0, 22.0, 0.04);
  placeProp('sandbag_wall', 5.6, 0, 46.2, 0);
  placeProp('warning_sign', -4.75, 0, 13.25, 0.12);
  placeProp('warning_sign', 2.4, 0, 20.45, -0.15);
  placeProp('warning_sign', 12.65, 0, 22.55, 0.08);
  placeProp('warning_sign', 32.3, 0, 2.2, -0.2); // Phase 11: moved clear of the stair-tower east ground corridor
  for (const [cx, cz, crot] of [
    [5.25, 25.3, 0.3], [11.18, 28.2, 0.0], [11.15, 44.6, 0.2], [4.95, 47.15, 0.5],
    [4.95, 22.75, 0.1], [13.35, 17.55, 0.4], [-0.15, 20.55, 0.2], [-5.9, 13.35, 0.6],
    [13.9, 16.05, 0.3], [29.15, 20.55, 0.1], [15.1, -2.9, 0.2], [24.3, 5.3, 0.4],
  ]) placeProp('traffic_cone', cx, 0, cz, crot);
  placeProp('pallet_stack', -5.65, 0, 21.05, 0.2);
  placeProp('pallet_stack', 31.3, 0, 10.65, -0.12);
  // multi-head high-mast floodlights filling the quay and west yard
  placeProp('light_mast', -21.8, 0, 21.8, 0);
  placeProp('light_mast', 14.4, 0, 22.25, 0);
  placeProp('light_mast', 38.0, 0, 22.3, 0);

  // ═══════════════════════════════════════════════════════════
  // 4. South-east pump area (Z6)
  // ═══════════════════════════════════════════════════════════
  placeProp('pump_skid', 31.6, 0, 4.6, 0);   // Phase 9: shifted east so the south-wall stair tower (x 26.7..29.6) has a clear approach
  placeProp('pump_skid', 34.5, 0, 4.0, 0);
  placeProp('generator_unit', 20.0, 0, 16.0, 0);
  placeProp('sentry_mount', 33.5, 0, 2.0, 0);
  placeProp('barrel_drum', 24.3, 0, 2.2, 0); // Phase 11: pair shifted west so the tower's west ground corridor stays open
  placeProp('barrel_drum', 23.6, 0, 1.6, 0);
  placeProp('equip_cabinet', 37.2, 0, 8.5, -Math.PI / 2);
  placeProp('crate_steel_s', 14.2, 0, 9.2, 0.0);
  placeProp('crate_steel_s', 14.2, 0.8, 9.2, 0.25);

  // ═══════════════════════════════════════════════════════════
  // 5. North corridor (Z5): pipe racks, truck, stair-A base props, cabinets
  // ═══════════════════════════════════════════════════════════
  for (const x of [-10, -6, -2, 2, 6]) {
    placeProp('pipe_rack', x, 0, -29.1, 0);
    // precise rods for the open pipe-rack frame (posts + pipe runs) — gaps between pipes stay shoot-through
    for (const sx of [-1.88, 1.88]) addRod([x + sx, 0, -29.1], [x + sx, 2.1, -29.1], 0.06);
    for (const [py, pr] of [[0.85, 0.09], [1.5, 0.075], [2.08, 0.06]]) addRod([x - 2.0, py, -29.1], [x + 2.0, py, -29.1], pr);
  }
  placeProp('utility_truck', -2.0, 0, -24.0, 0);
  placeProp('sentry_mount', -6.0, 0, -28.0, 0);
  placeProp('equip_cabinet', -11.2, 0, -27.0, 0);
  placeProp('equip_cabinet', -10.1, 0, -27.0, 0);
  placeProp('cable_reel', -9.5, 0, -13.3, 0);
  placeProp('barrel_drum', -6.2, 0, -9.0, 0);
  placeProp('barrel_drum', -5.4, 0, -9.4, 0);
  placeProp('crate_steel_s', 8.8, 0, -27.4, 0.3);

  // ═══════════════════════════════════════════════════════════
  // 6. Elevated substation deck (Z3): y = 3.2, slab 0.3 thick, columns, two stairs
  // ═══════════════════════════════════════════════════════════
  const DECK_Y = 3.2;
  // Phase 10: visible deck slab is cut around BOTH stairwell openings (real holes, not just collider cut-outs):
  //   hole A x[-13.60,-12.00] z[-11.72,-10.28] — stair A top tread ends at x = -13.60 → flush 1:1 seam
  //   hole B x[-20.70,-19.30] z[-6.60,-6.00]   — stair B top tread ends at z = -6.60 → flush 1:1 seam
  const slabPiece = (x0, z0, x1, z1, seed) => addMesh('concrete_deck', K.chamferBox(x1 - x0, 0.3, z1 - z0, 0.025), (x0 + x1) / 2, 3.05, (z0 + z1) / 2, 0, 0, 0, { seed, contact: 0 });
  slabPiece(-40, -30, -20.7, -6, 200);
  slabPiece(-20.7, -30, -19.3, -6.6, 203);
  slabPiece(-19.3, -30, -13.6, -6, 204);
  slabPiece(-13.6, -30, -12, -11.72, 205);
  slabPiece(-13.6, -10.28, -12, -6, 206);
  // Phase 11b: deck-hole steel edge trims removed — the mouth-side strips (x=-12 / z=-6) floated across both stair
  // openings like extra crossbars (asymmetric once the fascia was cut); slab cut edges meet the stair top treads flush.
  // Phase 11: south fascia girder is cut around stairwell hole B (x[-20.70,-19.30]) — nothing crosses the stair opening
  addMesh('steel_structural', K.beam([-40, 2.86, -6.05], [-20.70, 2.86, -6.05], 0.3, 0.35), 0, 0, 0, 0, 0, 0, { seed: 201, contact: 0 });
  addMesh('steel_structural', K.beam([-19.30, 2.86, -6.05], [-12, 2.86, -6.05], 0.3, 0.35), 0, 0, 0, 0, 0, 0, { seed: 2011, contact: 0 });
  addMesh('steel_structural', K.beam([-39.95, 2.86, -30], [-39.95, 2.86, -6], 0.3, 0.35), 0, 0, 0, 0, 0, 0, { seed: 202, contact: 0 });
  // columns (I-beam like) 4 x 3 grid; colliders tag struct metal; clear height 2.9 m under the slab
  const colX = [-38.5, -30.5, -22.5, -14.0];
  const colZ = [-28.5, -18.0, -7.5];
  for (const cx of colX) for (const cz of colZ) {
    addMesh('steel_structural', K.chamferBox(0.34, 2.9, 0.34, 0.04), cx, 1.45, cz, 0, 0, 0, { seed: 210 + cx + cz });
    // cross-brace struts on outer bays
    col(cx - 0.17, 0, cz - 0.17, cx + 0.17, 2.9, cz + 0.17, 'struct', 'metal');
  }
  // girders + secondary beams under the slab
  for (const cz of colZ) addMesh('steel_structural', K.beam([-40, 2.72, cz], [-12, 2.72, cz], 0.24, 0.34), 0, 0, 0, 0, 0, 0, { seed: 220 + cz, contact: 0 });
  for (const cx of colX) addMesh('steel_structural', K.beam([cx, 2.68, -30], [cx, 2.68, -6], 0.2, 0.26), 0, 0, 0, 0, 0, 0, { seed: 230 + cx, contact: 0 });
  // Phase 11c (round 6): the six mid-bay X-brace struts under the S-1 deck (bx −34.5 / −26.5 / −18.2) had no bearing on
  // the real column grid (colX −38.5 / −30.5 / −22.5 / −14.0) — their ends hung in open air and they crossed the
  // walkable under-deck space. Removed entirely; bracing is carried by the column/girder frame and the slab itself.
  // Phase 10: deck SLAB colliders match the visible openings 1:1 (stair tops touch the deck edge with zero gap):
  //   hole A (stair A landing): x[-13.60,-12.00], z[-11.72,-10.28]
  //   hole B (stair B landing): x[-20.70,-19.30], z[-6.60,-6.00]
  col(-40, 2.9, -30, -20.7, DECK_Y, -6, 'deck', 'concrete');
  col(-20.7, 2.9, -30, -19.3, DECK_Y, -6.6, 'deck', 'concrete');
  col(-19.3, 2.9, -30, -13.6, DECK_Y, -6, 'deck', 'concrete');
  col(-13.6, 2.9, -30, -12, DECK_Y, -11.72, 'deck', 'concrete');
  col(-13.6, 2.9, -10.28, -12, DECK_Y, -6, 'deck', 'concrete');

  // stairs: A base (-8,0,-11) -> top (-13.6,3.2,-11);  B base (-20,0,-1) -> top (-20,3.2,-6.6)
  // Phase 10: physics ramps are continuous inclined planes (smooth capsule motion, no tread bouncing).
  placeProp('stair_module', -8.0, 0, -11.0, -Math.PI / 2, { tag: 'stair' });
  placeProp('stair_module', -20.0, 0, -1.0, Math.PI, { tag: 'stair' });
  // Phase 11c (round 6): yellow handrail capsule colliders for both S-1 stairs — one thin box hugging each rail line on
  // every tread (y = tread top .. +1.10 m, matching the visual handrail top). Capsule sideways motion is blocked exactly
  // like the external tower stairs; bullets still use the real BVH rail tubes and pass through the gaps between bars.
  {
    const addStairRailCols = (cx, cz, ry) => {
      const cs = Math.cos(ry), sn = Math.sin(ry);
      for (let i = 0; i < 8; i++) {
        const z0 = i * 0.7, z1 = z0 + 0.7, y0 = (i + 1) * 0.4;
        for (const sgn of [-1, 1]) {
          const lx0 = sgn * 0.655 - 0.045, lx1 = sgn * 0.655 + 0.045;
          let minx = Infinity, maxx = -Infinity, minz = Infinity, maxz = -Infinity;
          for (const lx of [lx0, lx1]) for (const lz of [z0, z1]) {
            const wx = cx + lx * cs + lz * sn, wz = cz - lx * sn + lz * cs;
            if (wx < minx) minx = wx; if (wx > maxx) maxx = wx; if (wz < minz) minz = wz; if (wz > maxz) maxz = wz;
          }
          s1StairRails.push(col(minx, y0, minz, maxx, y0 + 1.10, maxz, 'stair_rail_s1', 'metal'));
        }
      }
    };
    addStairRailCols(-8.0, -11.0, -Math.PI / 2);
    addStairRailCols(-20.0, -1.0, Math.PI);
  }
  // precise bullet rods for both stairs' yellow handrails (posts + twin sloped rails)
  for (const [scx, scz, sry] of [[-8.0, -11.0, -Math.PI / 2], [-20.0, -1.0, Math.PI]]) {
    const cs = Math.cos(sry), sn = Math.sin(sry);
    const w = (lx, ly, lz) => [scx + cs * lx + sn * lz, ly, scz - sn * lx + cs * lz];
    const yAt = (z) => 0.40 + 1.02 + (z - 0.35) * ((3.2 - 0.4) / 5.25);
    for (const sx of [-1, 1]) {
      for (const z of [0.35, 1.75, 3.15, 4.55, 5.38]) { const base = (Math.min(7, Math.floor(z / 0.7)) + 1) * 0.4; addRod(w(sx * 0.655, base, z), w(sx * 0.655, base + 1.06, z), 0.03); }
      addRod(w(sx * 0.655, yAt(0.35) + 0.06, 0.30), w(sx * 0.655, yAt(5.42) + 0.06, 5.42), 0.028);
      addRod(w(sx * 0.655, yAt(0.35) - 0.36, 0.30), w(sx * 0.655, yAt(5.42) - 0.36, 5.42), 0.022);
    }
  }

  // deck railings 1.1 m (visual + collider), gaps at stair landings; north edge sealed by the seawall
  const railY = DECK_Y;
  const railSeg = (x0, z0, x1, z1) => {
    const dx = x1 - x0, dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    // top + mid rails as continuous beams, posts every 2 m
    addMesh('paint_safety_yellow', K.beam([x0, railY + 1.09, z0], [x1, railY + 1.09, z1], 0.05, 0.05), 0, 0, 0, 0, 0, 0, { seed: 250 + x0 + z0, groundY: -10, contact: 0 });
    addMesh('paint_safety_yellow', K.beam([x0, railY + 0.6, z0], [x1, railY + 0.6, z1], 0.04, 0.04), 0, 0, 0, 0, 0, 0, { seed: 251 + x0 + z0, groundY: -10, contact: 0 });
    const nPost = Math.max(1, Math.round(len / 2.0));
    for (let i = 0; i <= nPost; i++) {
      const d = len * (i / nPost);
      const px = x0 + (dx / len) * d, pz = z0 + (dz / len) * d;
      addMesh('paint_safety_yellow', K.cylinder(0.028, 0.032, 1.1, 8), px, railY + 0.55, pz, 0, 0, 0, { seed: 252 + d + x0, groundY: -10, contact: 0 });
      addRod([px, railY, pz], [px, railY + 1.1, pz], 0.032);
    }
    addRod([x0, railY + 1.09, z0], [x1, railY + 1.09, z1], 0.028);
    addRod([x0, railY + 0.6, z0], [x1, railY + 0.6, z1], 0.022);
    col(Math.min(x0, x1) - 0.08, railY, Math.min(z0, z1) - 0.08, Math.max(x0, x1) + 0.08, railY + 1.1, Math.max(z0, z1) + 0.08, 'rail', 'metal');
  };
  // south edge z=-6 (gap x -20.78..-19.22 for stair B handrail bay)
  railSeg(-40, -6.0, -20.78, -6.0);
  railSeg(-19.22, -6.0, -12.0, -6.0);
  // east edge x=-12 (gap z -11.78..-10.22 for stair A handrail bay)
  railSeg(-12.0, -30.0, -12.0, -11.78);
  railSeg(-12.0, -10.22, -12.0, -6.0);
  // west edge x=-40
  railSeg(-40, -30.0, -40, -6.0);

  // relay S-1 on deck
  const relayPropS = placeProp('relay_node', -24.0, DECK_Y, -18.0, Math.PI / 2, { tag: 'relay_s1' });
  // transformers, capacitor racks, HV insulator posts, pulse pylon, cover blocks
  placeProp('transformer_unit', -34.0, DECK_Y, -24.0, Math.PI / 2);
  placeProp('transformer_unit', -34.0, DECK_Y, -12.0, Math.PI / 2);
  for (const x of [-18.0, -22.5, -27.0, -31.5]) placeProp('capacitor_rack', x, DECK_Y, -28.6, 0);
  placeProp('hv_insulator_post', -38.5, DECK_Y, -8.0, 0);
  placeProp('hv_insulator_post', -38.5, DECK_Y, -28.0, 0);
  placeProp('hv_insulator_post', -14.0, DECK_Y, -28.0, 0);
  placeProp('hv_insulator_post', -38.5, DECK_Y, -18.0, 0);
  placeProp('pulse_pylon', -30.0, DECK_Y, -26.0, 0);
  placeProp('concrete_block', -24.0, DECK_Y, -24.0, 0);
  placeProp('concrete_block', -25.6, DECK_Y, -24.3, 0);
  placeProp('concrete_block', -16.5, DECK_Y, -12.5, 0);
  placeProp('sentry_mount', -37.5, DECK_Y, -8.0, 0);
  // deck work light (sodium) on a short pole
  addMesh('steel_galvanized', K.cylinder(0.05, 0.07, 3.3, 8), -31.0, DECK_Y + 1.65, -20.0, 0, 0, 0, { seed: 260, groundY: -10, contact: 0 });
  addMesh('paint_industrial_grey', K.chamferBox(0.5, 0.12, 0.34, 0.03), -31.0, DECK_Y + 3.36, -19.85, 0.2, 0, 0, { seed: 261 });
  addEmissive('lamp_sodium', new T.PlaneGeometry(0.4, 0.24), -31.0, DECK_Y + 3.3, -19.85, Math.PI / 2 + 0.2, 0, 0);
  col(-31.25, DECK_Y, -20.22, -30.75, DECK_Y + 3.4, -19.78, 'deck_light', 'metal');
  // under-deck props: gas cylinders ×3, crate
  for (const [gx, gz] of [[-36.4, -20.2], [-35.6, -19.9], [-36.0, -20.9]]) placeProp('gas_cylinder', gx, 0, gz, 0);
  placeProp('crate_steel_l', -18.0, 0, -26.0, 0.12);
  placeProp('barrel_drum', -24.6, 0, -8.2, 0);

  // ═══════════════════════════════════════════════════════════
  // 7. Assembly shed (Z4): x[10,38] z[-28,-4], Phase 8 heavy hall eaves 11.5 / ridge 14.5, south portal x[16,24], west door z[-20,-16]
  // ═══════════════════════════════════════════════════════════
  // epoxy floor inlay (top y=0.025)
  addMesh('epoxy_floor', K.chamferBox(27.2, 0.05, 23.2, 0.01), 24, 0.0, -16, 0, 0, 0, { seed: 300, groundY: 0.025, contact: 0.05 });
  col(10.4, -0.05, -27.6, 37.6, 0.025, -4.4, 'shed_floor', 'shed_floor');
  // walls (corrugated), thickness 0.3, height to 6.4; colliders
  const wallH = 11.5; // Phase 8: tall heavy assembly hall
  const wall = (matName, w, h, d, x, y, z, tag = 'struct') => {
    addMesh(matName, K.chamferBox(w, h, d, 0.05), x, y, z, 0, 0, 0, { seed: 310 + x + z + w, groundY: -10, contact: 0 });
  };
  // south wall z=-4 (portal gap x 16..24, h 5.0)
  wall('corr_grey', 6, wallH, 0.3, 13.0, wallH / 2, -4.0);
  col(10, 0, -4.15, 16, wallH, -3.85, 'shed_wall', 'metal');
  wall('corr_grey', 14, wallH, 0.3, 31.0, wallH / 2, -4.0);
  col(24, 0, -4.15, 38, wallH, -3.85, 'shed_wall', 'metal');
  col(16, 5.0, -4.15, 24, wallH, -3.85, 'shed_wall', 'metal'); // lintel above portal built below (ribbed steel)
  // west wall x=10 (door gap z -20..-16, h 4.2)
  wall('corr_grey', 0.3, wallH, 8, 10.0, wallH / 2, -24.0);
  col(9.85, 0, -28, 10.15, wallH, -20, 'shed_wall', 'metal');
  wall('corr_grey', 0.3, wallH, 12, 10.0, wallH / 2, -10.0);
  col(9.85, 0, -16, 10.15, wallH, -4, 'shed_wall', 'metal');
  col(9.85, 4.2, -20, 10.15, wallH, -16, 'shed_wall', 'metal'); // lintel above west door built below
  // east wall x=38 + north wall z=-28
  wall('corr_grey', 0.3, wallH, 24, 38.0, wallH / 2, -16.0);
  col(37.85, 0, -28, 38.15, wallH, -4, 'shed_wall', 'metal');
  wall('corr_rust', 28, wallH, 0.3, 24.0, wallH / 2, -28.0);
  col(10, 0, -28.15, 38, wallH, -27.85, 'shed_wall', 'metal');
  // portal lintels: steel header beam + ribbed corrugated cladding above (clean industrial steelwork, no rust slab)
  const lintel = (cx, cz, span, bottomY, topY, alongX, seed) => {
    const beamH = 0.42;
    addMesh('steel_structural', K.chamferBox(alongX ? span + 0.36 : 0.46, beamH, alongX ? 0.46 : span + 0.36, 0.035),
      cx, bottomY + beamH / 2, cz, 0, 0, 0, { seed, groundY: -10, contact: 0 });
    const py0 = bottomY + beamH, ph = topY - py0;
    if (ph > 0.08) {
      const n = Math.max(3, Math.round(span / 0.6));
      if (alongX) {
        addMesh('corr_grey', K.chamferBox(span + 0.3, ph, 0.16, 0.02), cx, py0 + ph / 2, cz, 0, 0, 0, { seed: seed + 1, groundY: -10, contact: 0 });
        for (let i = 0; i < n; i++) {
          const rx = cx - span / 2 + (i + 0.5) * (span / n);
          addMesh('corr_grey', K.chamferBox(0.16, ph - 0.05, 0.09, 0.028), rx, py0 + ph / 2, cz + 0.105, 0, 0, 0, { seed: seed + 2 + i, groundY: -10, contact: 0 });
        }
        addMesh('steel_structural', K.chamferBox(span + 0.44, 0.07, 0.34, 0.02), cx, topY - 0.035, cz + 0.02, 0, 0, 0, { seed: seed + 60, groundY: -10, contact: 0 });
      } else {
        addMesh('corr_grey', K.chamferBox(0.16, ph, span + 0.3, 0.02), cx, py0 + ph / 2, cz, 0, 0, 0, { seed: seed + 1, groundY: -10, contact: 0 });
        for (let i = 0; i < n; i++) {
          const rz = cz - span / 2 + (i + 0.5) * (span / n);
          addMesh('corr_grey', K.chamferBox(0.09, ph - 0.05, 0.16, 0.028), cx - 0.105, py0 + ph / 2, rz, 0, 0, 0, { seed: seed + 2 + i, groundY: -10, contact: 0 });
        }
        addMesh('steel_structural', K.chamferBox(0.34, 0.07, span + 0.44, 0.02), cx - 0.02, topY - 0.035, cz, 0, 0, 0, { seed: seed + 60, groundY: -10, contact: 0 });
      }
    }
  };
  lintel(20.0, -4.0, 8.0, 5.0, wallH, true, 371);
  lintel(10.0, -18.0, 4.0, 4.2, wallH, false, 382);
  // wall base course (concrete plinth band) for visual grounding
  for (const [w, d, x, z] of [[6.2, 0.4, 13.0, -4.0], [14.2, 0.4, 31.0, -4.0], [0.4, 8.2, 10.0, -24.0], [0.4, 12.2, 10.0, -10.0], [0.4, 24.2, 38.0, -16.0], [28.2, 0.4, 24.0, -28.0]]) {
    addMesh('concrete_wall', K.chamferBox(w, 0.35, d, 0.03), x, 0.175, z, 0, 0, 0, { seed: 320 + x + z });
  }
  // gable roof (ridge along X at z=-16, y=14.5; eaves 11.5 at z=-4 & z=-28) + flush skylights
  const EAVE = 11.5, RIDGE = 14.5, ROOF_A = Math.atan2(RIDGE - EAVE, 12.0);
  const roofY = (z) => EAVE + (RIDGE - EAVE) * (z <= -16 ? (z + 28) / 12 : -(z + 4) / 12);
  const roofRX = (z) => (z <= -16 ? -ROOF_A : ROOF_A);
  for (const sz of [-1, 1]) {
    addMesh('corr_grey', K.chamferBox(28.6, 0.12, 12.56, 0.03), 24.0, (EAVE + RIDGE) / 2 + 0.06, sz < 0 ? -10.0 : -22.0, sz < 0 ? ROOF_A : -ROOF_A, 0, 0, { seed: 330 + (sz < 0 ? 0 : 1), groundY: -10, contact: 0 });
  }
  addMesh('corr_rust', K.chamferBox(6.4, 0.045, 2.6, 0.02), 14.0, roofY(-8.6) + 0.155, -8.6, roofRX(-8.6), 0, 0, { seed: 332, groundY: -10, contact: 0 });
  addMesh('corr_rust', K.chamferBox(5.4, 0.045, 2.2, 0.02), 33.5, roofY(-23.0) + 0.155, -23.0, roofRX(-23.0), 0, 0, { seed: 333, groundY: -10, contact: 0 });
  for (const skx of [16.5, 31.5]) {
    addMesh('glass_window', K.chamferBox(6.0, 0.04, 0.9, 0.01), skx, roofY(-6.78) + 0.135, -6.78, roofRX(-6.78), 0, 0, { seed: 334 + skx, groundY: -10, contact: 0 });
    addMesh('glass_window', K.chamferBox(6.0, 0.04, 0.9, 0.01), skx, roofY(-18.9) + 0.135, -18.9, roofRX(-18.9), 0, 0, { seed: 354 + skx, groundY: -10, contact: 0 });
  }
  // gable end triangles (east & west)
  {
    const shape = new T.Shape();
    shape.moveTo(-12, 0); shape.lineTo(12, 0); shape.lineTo(0, RIDGE - EAVE); shape.closePath();
    const gW = K.extrude(shape, 0.25, { curveSegments: 1 });
    addMesh('corr_grey', gW, 10.0, EAVE, -16.0, 0, Math.PI / 2, 0, { seed: 335, groundY: -10, contact: 0 });
    addMesh('corr_grey', K.extrude(shape, 0.25, { curveSegments: 1 }), 38.0, EAVE, -16.0, 0, Math.PI / 2, 0, { seed: 336, groundY: -10, contact: 0 });
  }
  // roof rafters + tie beams + tall interior columns
  for (const fx of [11.2, 15.3, 24.7, 30.0, 36.0]) {
    addMesh('steel_structural', K.beam([fx, EAVE - 0.22, -4.45], [fx, RIDGE - 0.22, -16.0], 0.16, 0.24), 0, 0, 0, 0, 0, 0, { seed: 340 + fx, groundY: -10, contact: 0 });
    addMesh('steel_structural', K.beam([fx, EAVE - 0.22, -27.55], [fx, RIDGE - 0.22, -16.0], 0.16, 0.24), 0, 0, 0, 0, 0, 0, { seed: 350 + fx, groundY: -10, contact: 0 });
    addMesh('steel_structural', K.beam([fx, 10.92, -26.9], [fx, 10.92, -5.1], 0.16, 0.22), 0, 0, 0, 0, 0, 0, { seed: 355 + fx, groundY: -10, contact: 0 });
  }
  for (const cx of [11.2, 15.35, 24.65, 30.0, 36.0]) {
    const colH = wallH - 0.1;
    addMesh('steel_structural', K.chamferBox(0.26, colH, 0.26, 0.03), cx, 0.025 + colH / 2, -4.42, 0, 0, 0, { seed: 360 + cx });
    col(cx - 0.13, 0.025, -4.55, cx + 0.13, 0.025 + colH, -4.29, 'shed_column', 'metal');
    addMesh('steel_structural', K.chamferBox(0.26, colH, 0.26, 0.03), cx, 0.025 + colH / 2, -27.58, 0, 0, 0, { seed: 370 + cx });
    col(cx - 0.13, 0.025, -27.71, cx + 0.13, 0.025 + colH, -27.45, 'shed_column', 'metal');
    // cross ties between the opposing columns (portal frame) at high level
    addMesh('steel_structural', K.beam([cx, colH - 0.4, -4.5], [cx, colH - 0.4, -27.5], 0.14, 0.2), 0, 0, 0, 0, 0, 0, { seed: 375 + cx, groundY: -10, contact: 0 });
  }
  for (const cz of [-26.0, -21.4, -14.6, -8.4]) {
    const colH = wallH - 0.1;
    addMesh('steel_structural', K.chamferBox(0.26, colH, 0.26, 0.03), 10.42, 0.025 + colH / 2, cz, 0, 0, 0, { seed: 380 + cz });
    col(10.29, 0.025, cz - 0.13, 10.55, 0.025 + colH, cz + 0.13, 'shed_column', 'metal');
    addMesh('steel_structural', K.chamferBox(0.26, colH, 0.26, 0.03), 37.58, 0.025 + colH / 2, cz, 0, 0, 0, { seed: 390 + cz });
    col(37.45, 0.025, cz - 0.13, 37.71, 0.025 + colH, cz + 0.13, 'shed_column', 'metal');
  }
  // hanging cool-white work lamps on long rods from the tie beams
  for (const [lx, lz] of [[17, -10], [30, -10], [17, -22], [30, -22]]) {
    addMesh('steel_structural', K.cylinder(0.015, 0.015, 2.25, 5), lx, 9.8, lz, 0, 0, 0, { seed: 400 + lx + lz, groundY: -10, contact: 0 });
    addMesh('paint_industrial_grey', K.cylinder(0.3, 0.12, 0.22, 12, true), lx, 8.62, lz, 0, 0, 0, { seed: 401 + lx + lz, groundY: -10, contact: 0 });
    addEmissive('lamp_cool', new T.CircleGeometry(0.27, 16), lx, 8.52, lz, Math.PI / 2, 0, 0);
  }
  // ——— Phase 8 exterior dressing: buttress pylons, rooftop exhaust-cooler group, fire-escape stair, pipe shaft, lightbox sign ———
  {
    const buttress = (bx, bz, ry, seed) => {
      addMesh('concrete_wall', K.chamferBox(0.92, 5.2, 0.66, 0.05), bx, 2.6, bz, 0, ry, 0, { seed, groundY: -10, contact: 0 });
      addMesh('concrete_wall', K.chamferBox(0.66, 6.3, 0.48, 0.04), bx, 5.2 + 3.15, bz, 0, ry, 0, { seed: seed + 1, groundY: -10, contact: 0 });
      addMesh('steel_structural', K.chamferBox(1.02, 0.2, 0.78, 0.03), bx, 11.4, bz, 0, ry, 0, { seed: seed + 2, groundY: -10, contact: 0 });
      const hx = ry === 0 ? 0.52 : 0.36, hz = ry === 0 ? 0.36 : 0.52;
      col(bx - hx, 0, bz - hz, bx + hx, 11.5, bz + hz, 'struct', 'concrete');
    };
    for (const [bx, sd] of [[11.0, 500], [14.4, 503], [25.5, 506], [31.0, 509], [35.6, 512]]) buttress(bx, -3.58, 0, sd);
    for (const [bz, sd] of [[-7.0, 520], [-13.5, 523], [-21.0, 526]]) buttress(38.36, bz, Math.PI / 2, sd);
    for (const [bx, sd] of [[13.5, 530], [19.5, 533], [25.5, 536], [31.5, 539]]) buttress(bx, -28.44, 0, sd);
    // rooftop exhaust-cooler group along the ridge
    for (const [cx2, sd] of [[16.5, 550], [24.0, 555], [31.5, 560]]) {
      addMesh('paint_industrial_grey', K.chamferBox(4.4, 0.55, 4.4, 0.08), cx2, 14.72, -16.0, 0, 0, 0, { seed: sd, groundY: -10, contact: 0 });
      addMesh('corr_rust', K.cylinder(1.95, 2.05, 1.8, 18), cx2, 15.9, -16.0, 0, 0, 0, { seed: sd + 1, groundY: -10, contact: 0 });
      addMesh('paint_hazard_orange', K.cylinder(2.07, 2.07, 0.22, 18), cx2, 15.05, -16.0, 0, 0, 0, { seed: sd + 2, groundY: -10, contact: 0 });
      addMesh('paint_industrial_grey', K.torus(1.98, 0.15, 8, 22), cx2, 16.84, -16.0, Math.PI / 2, 0, 0, { seed: sd + 3, groundY: -10, contact: 0 });
      addMesh('paint_industrial_grey', K.cylinder(1.72, 1.72, 0.14, 18), cx2, 16.88, -16.0, 0, 0, 0, { seed: sd + 4, groundY: -10, contact: 0 });
      addMesh('steel_structural', K.cylinder(0.34, 0.42, 0.52, 10), cx2, 17.06, -16.0, 0, 0, 0, { seed: sd + 5, groundY: -10, contact: 0 });
      for (let b = 0; b < 6; b++) {
        const ang = b * Math.PI / 3 + 0.3;
        addMesh('steel_galvanized', K.beam([cx2 + Math.cos(ang) * 0.25, 17.12, -16.0 + Math.sin(ang) * 0.25], [cx2 + Math.cos(ang) * 1.55, 17.12, -16.0 + Math.sin(ang) * 1.55], 0.28, 0.045), 0, 0, 0, 0, 0, 0, { seed: sd + 6 + b, groundY: -10, contact: 0 });
      }
      addEmissive('emissive_warn', new T.BoxGeometry(0.2, 0.2, 0.2), cx2, 17.36, -16.0);
      col(cx2 - 2.05, 14.4, -18.05, cx2 + 2.05, 17.3, -13.95, 'struct', 'metal');
    }
    // ——— Phase 10: rebuild of the south-wall switch-back service stair tower (x 26.70..29.60, between buttresses
    // 25.5 / 31.0). 4 flights × 8 treads (0.65 run / 0.36 rise → 2.88 m each, 1.30 m lanes), landings flush at
    // 2.88 / 5.76 / 8.64 / 11.52, bridge + wall landing, sloping roof walkway 11.52 → 13.06 and a WALKABLE gable roof.
    // Every rail endpoint is derived from the same lane / landing / ramp coordinates; no post or rail crosses a tread.
    // Physics: all flights/landings/roofs are continuous inclined planes (physics.rampHeightAt is linear). ———
    {
      let sd = 570;
      const sx0 = 26.70, sx1 = 29.60, xA = 27.35, xB = 28.95;
      const zN = -2.70, zS = 2.50, RUN = 0.65, RISE = 0.36, STEPS = 8, FL = 2.88, TOP = 4 * FL;
      const LAND_N = -3.93, LAND_S = 3.72, RAIL = 0.615;
      const X_W = sx0 + 0.035, X_E = sx1 - 0.035; // 26.735 / 29.565 outer rail lines
      const RY1 = 1.08, RY2 = 0.60;
      const S_TAG = { tag: 'stair', groundY: -10, contact: 0 };
      const sm = (mat, geo, x, y, z, rx = 0, ry = 0, rz = 0, extra = {}) => addMesh(mat, geo, x, y, z, rx, ry, rz, { seed: sd++, ...S_TAG, ...extra });
      const post = (x, yBase, z) => sm('paint_safety_yellow', K.cylinder(0.028, 0.03, 1.05, 8), x, yBase + 0.525, z);
      const railsFlat = (x0, z0, x1, z1, y, posts) => {
        sm('paint_safety_yellow', K.beam([x0, y + RY1, z0], [x1, y + RY1, z1], 0.045, 0.045));
        sm('paint_safety_yellow', K.beam([x0, y + RY2, z0], [x1, y + RY2, z1], 0.035, 0.035));
        for (const [px, pz] of posts || []) post(px, y, pz);
      };
      const railsFlight = (cx, zFrom, yFrom, zTo, yTo, ks = [0, 0.34, 0.67, 1]) => {
        for (const s of [-RAIL, RAIL]) {
          const x = cx + s;
          for (const k of ks) post(x, yFrom + (yTo - yFrom) * k, zFrom + (zTo - zFrom) * k);
          sm('paint_safety_yellow', K.beam([x, yFrom + RY1, zFrom], [x, yTo + RY1, zTo], 0.045, 0.045));
          sm('paint_safety_yellow', K.beam([x, yFrom + RY2, zFrom], [x, yTo + RY2, zTo], 0.035, 0.035));
        }
      };
      // ——— Phase 11: grounded support frame primitives (outer columns are strictly outside the plates and rails) ———
      const FXW = 26.52, FXE = 29.78, FZ = [-3.30, -0.96, 0.76, 3.12];
      // Landing support cross beams (only directly under the 5 landing plates — never across a flight / lane).
      const crossBeam = (z, yCenter) => {
        sm('steel_structural', K.beam([FXW, yCenter, z], [FXE, yCenter, z], 0.10, 0.10));
        stairMembers.push({ kind: 'landingBeam', x: [FXW, FXE], y: [+(yCenter - 0.05).toFixed(3), +(yCenter + 0.05).toFixed(3)], z: [+(z - 0.05).toFixed(3), +(z + 0.05).toFixed(3)], note: 'under a landing plate only' });
      };
      // Phase 11b: outer-edge stringer brackets — a horizontal member only ever reaches from an outer column to its own
      // lane's outer stringer, strictly OUTSIDE the 1.30 m walking lane / below the tread underside.
      const edgeBracket = (cx, bz, yBeam) => {
        const yc = yBeam - 0.08 - 0.045; // beam top flush with the stringer underside (tread underside −0.035)
        let xa, xb;
        if (cx < 28) { xa = FXW; xb = cx - 0.64 + 0.03; } else { xa = cx + 0.64 - 0.03; xb = FXE; }
        sm('steel_structural', K.beam([xa, yc, bz], [xb, yc, bz], 0.09, 0.08));
        stairMembers.push({ kind: 'bracket', x: [+Math.min(xa, xb).toFixed(3), +Math.max(xa, xb).toFixed(3)], y: [+(yc - 0.045).toFixed(3), +(yc + 0.045).toFixed(3)], z: [+(bz - 0.04).toFixed(3), +(bz + 0.04).toFixed(3)], note: 'outer stringer bracket outside the walking lane' });
      };
      // thin sloped rail boundary colliders: 8 tread-tall strips per rail line (under-space stays open; no air wall)
      const railColliderFlight = (cx, zFrom, yFrom, zTo) => {
        const dir = Math.sign(zTo - zFrom);
        for (const s of [-RAIL, RAIL]) {
          const xr = cx + s;
          for (let st = 0; st < STEPS; st++) {
            const zA = zFrom + dir * st * RUN, zB = zFrom + dir * (st + 1) * RUN;
            const yA = yFrom + st * RISE, yB = yA + RISE;
            col(xr - 0.035, yA, Math.min(zA, zB), xr + 0.035, yB + RY1, Math.max(zA, zB), 'stair_rail', 'metal');
          }
        }
      };
      const flightVis = (cx, zFrom, yFrom, zTo) => {
        const dir = Math.sign(zTo - zFrom);
        for (let st = 0; st < STEPS; st++) {
          const top = yFrom + (st + 1) * RISE;
          const zc = zFrom + dir * (st + 0.5) * RUN;
          sm('steel_plate_deck', K.chamferBox(1.28, 0.045, RUN - 0.015, 0.008), cx, top - 0.0225, zc);
          sm('paint_safety_yellow', K.chamferBox(1.28, 0.012, 0.055, 0.004), cx, top + 0.004, zc + dir * (RUN * 0.5 - 0.04));
        }
        for (const s of [-0.64, 0.64]) {
          sm('steel_structural', K.beam([cx + s, yFrom + 0.02, zFrom], [cx + s, yFrom + FL + 0.02, zTo], 0.06, 0.20));
        }
        // Phase 11b: the old mid-span cross beams crossed the opposite lane's flight at head height (1.7–1.8 m above
        // its treads). They are gone: each flight bears on its landings at both ends + outer-edge brackets from columns.
        for (const bz of [FZ[1], FZ[2]]) edgeBracket(cx, bz, yFrom + FL * (bz - zFrom) / (zTo - zFrom));
        stairFlights.push({ cx, zFrom, yFrom, zTo, yTo: yFrom + FL });
        railColliderFlight(cx, zFrom, yFrom, zTo);
        railsFlight(cx, zFrom, yFrom, zTo, yFrom + FL);
      };
      const landingPlate = (topY, z0, z1) => {
        sm('steel_plate_deck', K.chamferBox(sx1 - sx0, 0.08, z1 - z0, 0.02), (sx0 + sx1) / 2, topY - 0.04, (z0 + z1) / 2);
        col(sx0, topY - 0.08, z0, sx1, topY, z1, 'stair', 'metal');
      };
      // north / south landing guard frames (side rails share the flight outer posts; end rails close the outer edge)
      const guardNorth = (topY, closeOpening = false) => {
        railsFlat(X_W, zN, X_W, LAND_N, topY, [[X_W, (zN + LAND_N) / 2], [X_W, LAND_N]]);
        railsFlat(X_E, zN, X_E, LAND_N, topY, [[X_E, (zN + LAND_N) / 2], [X_E, LAND_N]]);
        for (const xr of [X_W, X_E]) col(xr - 0.035, topY, LAND_N, xr + 0.035, topY + RY1, zN, 'stair_rail', 'metal');
        if (!closeOpening) {
          railsFlat(X_W, LAND_N, X_E, LAND_N, topY, [[(X_W + X_E) / 2, LAND_N]]);
          col(sx0, topY, LAND_N - 0.06, sx1, topY + 1.1, LAND_N + 0.01, 'stair', 'metal');
        } else {
          // L_top: west side opens onto the roof walkway (x 26.50..28.40); close the east remainder only
          railsFlat(28.40, LAND_N, X_E, LAND_N, topY, [[28.40, LAND_N], [(28.40 + X_E) / 2, LAND_N]]);
          col(28.40, topY, LAND_N - 0.06, sx1, topY + 1.1, LAND_N + 0.01, 'stair', 'metal');
        }
      };
      const guardSouth = (topY) => {
        railsFlat(X_W, zS, X_W, LAND_S, topY, [[X_W, (zS + LAND_S) / 2], [X_W, LAND_S]]);
        railsFlat(X_E, zS, X_E, LAND_S, topY, [[X_E, (zS + LAND_S) / 2], [X_E, LAND_S]]);
        for (const xr of [X_W, X_E]) col(xr - 0.035, topY, zS, xr + 0.035, topY + RY1, LAND_S, 'stair_rail', 'metal');
        railsFlat(X_W, LAND_S, X_E, LAND_S, topY, [[(X_W + X_E) / 2, LAND_S]]);
        col(sx0, topY, LAND_S - 0.04, sx1, topY + 1.1, LAND_S + 0.03, 'stair', 'metal');
      };
      // ——— Phase 11: grounded support bents — 4 bents × 2 outer columns (x 26.52 / 29.78, outside plates & rails),
      //     each column on a concrete footing pad at y = 0; cross beams carry the 5 landings + the 4 flight stringers. ———
      for (const fz of FZ) for (const fx of [FXW, FXE]) {
        sm('concrete_block', K.chamferBox(0.42, 0.16, 0.42, 0.03), fx, 0.08, fz);
        sm('steel_structural', K.chamferBox(0.10, 11.60, 0.10, 0.018), fx, 5.80, fz);
        sm('steel_structural', K.chamferBox(0.22, 0.05, 0.22, 0.012), fx, 0.185, fz);
        col(fx - 0.05, 0, fz - 0.05, fx + 0.05, 11.6, fz + 0.05, 'stair_col', 'metal');
      }
      for (const fx of [FXW, FXE]) for (const fy of [2.72, 5.60, 8.48, 11.36]) {
        sm('steel_structural', K.beam([fx, fy, FZ[0]], [fx, fy, FZ[3]], 0.08, 0.10));
        stairMembers.push({ kind: 'tie', x: [+(fx - 0.04).toFixed(3), +(fx + 0.04).toFixed(3)], y: [+(fy - 0.05).toFixed(3), +(fy + 0.05).toFixed(3)], z: [FZ[0], FZ[3]], note: 'longitudinal tie outside the outer columns' });
      }
      crossBeam(-3.30, FL - 0.08 - 0.05);
      crossBeam(3.12, 2 * FL - 0.08 - 0.05);
      crossBeam(-3.30, 3 * FL - 0.08 - 0.05);
      crossBeam(3.12, TOP - 0.08 - 0.05);
      crossBeam(-3.30, TOP - 0.08 - 0.05);
      // flights + landings in ascending order: 0 → 2.88 → 5.76 → 8.64 → 11.52
      flightVis(xA, zS, 0, zN);
      ramps.push({ x0: xA, z0: zS, x1: xA, z1: zN, h0: 0, h1: FL, halfW: 0.62, tag: 'stair', stairs: STEPS, rise: RISE });
      landingPlate(FL, LAND_N, zN); guardNorth(FL);
      flightVis(xB, zN, FL, zS);
      ramps.push({ x0: xB, z0: zN, x1: xB, z1: zS, h0: FL, h1: 2 * FL, halfW: 0.62, tag: 'stair', stairs: STEPS, rise: RISE });
      landingPlate(2 * FL, zS, 3.75); guardSouth(2 * FL);
      flightVis(xA, zS, 2 * FL, zN);
      ramps.push({ x0: xA, z0: zS, x1: xA, z1: zN, h0: 2 * FL, h1: 3 * FL, halfW: 0.62, tag: 'stair', stairs: STEPS, rise: RISE });
      landingPlate(3 * FL, LAND_N, zN); guardNorth(3 * FL);
      flightVis(xB, zN, 3 * FL, zS);
      ramps.push({ x0: xB, z0: zN, x1: xB, z1: zS, h0: 3 * FL, h1: TOP, halfW: 0.62, tag: 'stair', stairs: STEPS, rise: RISE });
      landingPlate(TOP, zS, 3.75); guardSouth(TOP);
      // top bridge lane A (flat 11.52) + wall landing L_top
      landingPlate(TOP, LAND_N, zN); guardNorth(TOP, true);
      sm('steel_plate_deck', K.chamferBox(1.30, 0.08, zS - zN, 0.02), xA, TOP - 0.04, (zN + zS) / 2);
      railsFlight(xA, zS, TOP, zN, TOP, [0, 0.5, 1]);
      for (const xr of [xA - RAIL, xA + RAIL]) col(xr - 0.035, TOP, zN, xr + 0.035, TOP + RY1, zS, 'stair_rail', 'metal');
      ramps.push({ x0: xA, z0: zS, x1: xA, z1: zN, h0: TOP, h1: TOP, halfW: 0.62, tag: 'stair' });
      // Phase 11: the old full-height outer face colliders (x 26.62..26.70 / 29.60..29.68, y 0..11.72) were the invisible
      // ground-level air wall — replaced by per-flight sloped rail strips, landing side rails and the grounded frame above.
      // ——— roof walkway: starts flush with L_top (z=-3.95, y=11.52) and climbs the south slope to y=13.06;
      //     the far end is open onto the walkable roof plane — no end-stop wall. ———
      {
        const rz0 = -3.95, rz1 = -10.05, rh0 = TOP, rh1 = 13.06, rx = 27.45, rHw = 0.95;
        const len = Math.hypot(rz1 - rz0, rh1 - rh0), ang = Math.atan2(rh1 - rh0, rz0 - rz1);
        sm('steel_plate_deck', K.chamferBox(2.0, 0.08, len, 0.02), rx, (rh0 + rh1) / 2 - 0.04 * Math.cos(ang), (rz0 + rz1) / 2, ang, 0, 0);
        for (const s of [-rHw, rHw]) {
          for (const k of [0, 0.25, 0.5, 0.75, 1]) post(rx + s, rh0 + (rh1 - rh0) * k, rz0 + (rz1 - rz0) * k);
          sm('paint_safety_yellow', K.beam([rx + s, rh0 + RY1, rz0], [rx + s, rh1 + RY1, rz1], 0.045, 0.045));
          sm('paint_safety_yellow', K.beam([rx + s, rh0 + RY2, rz0], [rx + s, rh1 + RY2, rz1], 0.035, 0.035));
        }
        ramps.push({ x0: rx, z0: rz0, x1: rx, z1: rz1, h0: rh0, h1: rh1, halfW: rHw, tag: 'stair' });
        col(rx - rHw - 0.07, 11.4, rz1 - 0.07, rx - rHw, 15.4, rz0, 'stair', 'metal');
        col(rx + rHw, 11.4, rz1 - 0.07, rx + rHw + 0.07, 15.4, rz0, 'stair', 'metal');
      }
      // ——— Phase 10: complete walkable gable roof (two continuous slope planes matching the rendered roof top
      //     surface y = 14.6218 − 0.25·|z + 16|) + sealed invisible perimeter edge walls so the player can roam the
      //     whole roof (even outside the yellow rails) and can never clip through back to the shed floor. ———
      {
        const RIDGE_Z = -16.0, RIDGE_Y = 14.6218, SLOPE = 0.25;
        const roofSurfY = (z) => RIDGE_Y - SLOPE * Math.abs(z - RIDGE_Z);
        const zS0 = -4.02, zN0 = -27.98, hw = 14.15;
        ramps.push({ x0: 24, z0: zS0, x1: 24, z1: RIDGE_Z, h0: roofSurfY(zS0), h1: RIDGE_Y, halfW: hw, tag: 'roof' });
        ramps.push({ x0: 24, z0: zN0, x1: 24, z1: RIDGE_Z, h0: roofSurfY(zN0), h1: RIDGE_Y, halfW: hw, tag: 'roof' });
        // Phase 11c (round 6): the five invisible 'roof_edge' air-wall colliders were removed — the player may now walk
        // or jump off any open roof edge and fall under gravity. Only the physical yellow handrails keep their colliders
        // (walkway side rails col(rx ± rHw …) above, tower guards/landings, S-1 deck railSeg).
      }
    }
    // process pipe shaft on the north face (NE corner): 3 risers + flanges + brackets + roof elbows
    {
      const pipes = [[33.8, 0.16, 'steel_galvanized'], [34.32, 0.22, 'copper_busbar'], [34.86, 0.12, 'paint_hazard_orange']];
      for (const [px, pr, mat] of pipes) {
        addMesh(mat, K.cylinder(pr, pr, 15.2, 12), px, 7.9, -28.46, 0, 0, 0, { seed: 600 + px, groundY: -10, contact: 0 });
        addMesh(mat, K.cylinder(pr + 0.06, pr + 0.06, 0.14, 12), px, 15.52, -28.46, Math.PI / 2, 0, 0, { seed: 605 + px, groundY: -10, contact: 0 });
        addMesh(mat, K.beam([px, 15.5, -28.5], [px, 15.15, -27.35], pr, pr), 0, 0, 0, 0, 0, 0, { seed: 610 + px, groundY: -10, contact: 0 });
        for (const fy of [2.4, 5.6, 8.8, 12.0]) addMesh('steel_structural', K.chamferBox(pr * 2 + 0.16, 0.14, 0.5, 0.02), px, fy, -28.36, 0, 0, 0, { seed: 615 + px + fy, groundY: -10, contact: 0 });
      }
      col(33.4, 0, -28.75, 35.2, 15.3, -28.12, 'struct', 'metal');
    }
    // big industrial lightbox sign above the south portal — "TIDEGATE-7 // SECTOR 04"
    {
      addMesh('steel_structural', K.chamferBox(7.9, 1.75, 0.16, 0.04), 20.0, 7.7, -3.84, 0, 0, 0, { seed: 630, groundY: -10, contact: 0 });
      for (const bx of [16.7, 23.3]) addMesh('steel_structural', K.beam([bx, 8.5, -4.1], [bx, 7.1, -3.55], 0.09, 0.09), 0, 0, 0, 0, 0, 0, { seed: 631 + bx, groundY: -10, contact: 0 });
      const cv = document.createElement('canvas'); cv.width = 512; cv.height = 96;
      const c = cv.getContext('2d');
      c.fillStyle = '#070c12'; c.fillRect(0, 0, 512, 96);
      c.strokeStyle = '#ffb45e'; c.lineWidth = 3; c.strokeRect(5, 5, 502, 86);
      c.textAlign = 'center'; c.textBaseline = 'middle';
      c.font = '700 40px ui-monospace, Consolas, "Microsoft YaHei", monospace';
      c.shadowColor = '#ff9a3a'; c.shadowBlur = 14; c.fillStyle = '#ffd28a';
      c.fillText('TIDEGATE-7 // SECTOR 04', 256, 40);
      c.shadowBlur = 0; c.font = '600 17px ui-monospace, Consolas, "Microsoft YaHei", monospace'; c.fillStyle = '#8fe9ff';
      c.fillText('主装配厂房 · ASSEMBLY HALL · B-2', 256, 74);
      const tex = new T.CanvasTexture(cv); tex.colorSpace = T.SRGBColorSpace; tex.anisotropy = 4;
      const signMat = new T.MeshBasicMaterial({ map: tex, color: new T.Color(1.55, 1.38, 1.12) });
      signMat.name = 'SL_SectorSign';
      const sign = new T.Mesh(new T.PlaneGeometry(7.4, 1.39), signMat);
      sign.name = 'SectorSign'; sign.position.set(20.0, 7.7, -3.754);
      sign.castShadow = false; sign.receiveShadow = false;
      stage.add(sign);
      for (const lx of [17.4, 22.6]) addEmissive('lamp_sodium', new T.BoxGeometry(0.7, 0.07, 0.12), lx, 6.62, -3.7);
    }
  }
  // interior: relay B-2 at (24,-21), gantry at (30,-16), drone racks, workbenches, cover crates
  const relayPropB = placeProp('relay_node', 24.0, 0.025, -21.0, 0, { tag: 'relay_b2' });
  // assembly gantry (span 4 m, height 5.2 m) + half-built drone chassis on its stand
  for (const gx of [28.0, 32.0]) for (const gz of [-17.4, -14.6]) {
    addMesh('steel_structural', K.chamferBox(0.18, 4.9, 0.18, 0.03), gx, 0.025 + 2.45, gz, 0, 0, 0, { seed: 410 + gx + gz });
    col(gx - 0.09, 0.025, gz - 0.09, gx + 0.09, 4.95, gz + 0.09, 'gantry', 'metal');
  }
  for (const gz of [-17.4, -14.6]) addMesh('steel_structural', K.beam([27.9, 4.95, gz], [32.1, 4.95, gz], 0.2, 0.26), 0, 0, 0, 0, 0, 0, { seed: 420 + gz, groundY: -10, contact: 0 });
  for (const gx of [28.0, 32.0]) addMesh('steel_structural', K.beam([gx, 4.95, -17.5], [gx, 4.95, -14.5], 0.18, 0.22), 0, 0, 0, 0, 0, 0, { seed: 430 + gx, groundY: -10, contact: 0 });
  addMesh('steel_structural', K.beam([28.0, 4.82, -16.0], [32.0, 4.82, -16.0], 0.22, 0.28), 0, 0, 0, 0, 0, 0, { seed: 431, groundY: -10, contact: 0 });
  addMesh('paint_hazard_orange', K.chamferBox(0.5, 0.34, 0.4, 0.04), 30.0, 4.55, -16.0, 0, 0, 0, { seed: 432, groundY: -10, contact: 0 });
  addMesh('steel_structural', K.strut([30.0, 4.4, -16.0], [30.0, 3.4, -16.0], 0.025, 6), 0, 0, 0, 0, 0, 0, { seed: 433, groundY: -10, contact: 0 });
  // stand + half-assembled drone chassis under the gantry (cover)
  addMesh('steel_structural', K.chamferBox(2.1, 0.5, 1.1, 0.04), 30.0, 0.325, -16.0, 0, 0, 0, { seed: 434 });
  addMesh('gunmetal_dark', K.chamferBox(1.5, 0.34, 0.9, 0.09), 30.0, 0.85, -16.0, 0, 0.14, 0, { seed: 435 });
  addMesh('polymer_black', K.chamferBox(0.6, 0.16, 0.42, 0.05), 30.0, 1.1, -16.0, 0, 0.14, 0, { seed: 436 });
  col(28.9, 0.025, -16.6, 31.1, 1.2, -15.4, 'gantry_chassis', 'metal');
  // drone racks along north wall, workbenches along east wall
  for (const rx of [12.8, 16.8, 20.8]) placeProp('drone_rack', rx, 0.025, -27.2, 0);
  placeProp('workbench', 36.9, 0.025, -12.0, -Math.PI / 2);
  placeProp('workbench', 36.9, 0.025, -16.0, -Math.PI / 2);
  // interior cover crates + parts
  placeProp('crate_steel_l', 12.6, 0.025, -7.0, 0.0);
  placeProp('crate_steel_s', 13.9, 0.025, -6.5, 0.3);
  placeProp('crate_steel_l', 34.9, 0.025, -6.2, 0.0);
  placeProp('crate_steel_l', 34.9, 1.025, -6.2, 0.12, { buildOpts: {} });

  // ——— Phase 11: B-2 assembly-hall interior enrichment (parked forklift, assembly jig, tool carts, workbenches,
  //     wooden pallet piles, white IBC totes, steel crate stacks, diesel generator, cable reel, concrete bollards,
  //     warning signs). All clear of the south portal lane (x 16..24), the west door lane (z −20..−16), the relay B-2
  //     keep-out ring (r 3.0 m around 24,−21) and the gantry bay; every item joins the collider list + bullet BVH. ———
  {
    // parked yellow-orange forklift — NW bay, tines pointing north toward the drone racks (z −25.58..−21.62)
    placeProp('forklift', 14.0, 0.025, -23.4, Math.PI / 2);
    // mechanical hound / drone assembly jig — centrepiece south of the relay, 2.5 m aisles both sides
    placeProp('mech_assembly_jig', 20.2, 0.025, -14.4, 0);
    // wheeled tool carts (red 5-drawer roll cabs): one beside the jig, one in the alcove between the east workbenches
    placeProp('tool_cart', 18.3, 0.025, -17.2, 0.35);
    placeProp('tool_cart', 35.9, 0.025, -14.0, Math.PI / 2);
    // stacked wooden pallet piles (6-high each): NW double pile + SE pile
    for (let i = 0; i < 6; i++) placeProp('pallet', 16.2, 0.025 + i * 0.144, -25.4, (i % 2 ? 0.025 : -0.02));
    for (let i = 0; i < 6; i++) placeProp('pallet', 17.8, 0.025 + i * 0.144, -25.3, 0.06 + (i % 2 ? 0.02 : -0.015));
    for (let i = 0; i < 6; i++) placeProp('pallet', 33.0, 0.025 + i * 0.144, -9.0, (i % 2 ? 0.03 : -0.025));
    // white IBC totes in galvanized cages — NE cluster (3) + 1 on a twin-pallet base beside the generator
    placeProp('ibc_tote', 33.0, 0.025, -25.7, 0.08);
    placeProp('ibc_tote', 34.5, 0.025, -25.75, -0.06);
    placeProp('ibc_tote', 35.9, 0.025, -25.7, 0.10);
    placeProp('pallet', 31.85, 0.025, -22.2, 0.05);
    placeProp('pallet', 31.85, 0.025 + 0.144, -22.2, -0.03);
    placeProp('ibc_tote', 31.85, 0.025 + 0.288, -22.2, 0.04);
    // steel crate stacks: 2-high long crates + top crate, plus a twin small-crate column
    placeProp('crate_steel_l', 33.2, 0.025, -21.2, 0.05);
    placeProp('crate_steel_l', 33.2, 1.025, -21.2, -0.04);
    placeProp('crate_steel_s', 33.2, 2.025, -21.2, 0.22);
    placeProp('crate_steel_s', 34.55, 0.025, -21.3, -0.10);
    placeProp('crate_steel_s', 34.55, 0.825, -21.3, 0.08);
    // small diesel generator + coiled cable reel, tucked by the east wall
    placeProp('generator_unit', 35.3, 0.025, -19.3, -Math.PI / 2);
    placeProp('cable_reel', 33.6, 0.025, -17.8, 0.35);
    // wrapped pallet stack + wooden crate stack (NW storage corner beside the relay keep-out ring)
    placeProp('pallet_stack', 29.9, 0.025, -25.4, 0.15);
    placeProp('wood_crate_stack', 28.2, 0.025, -24.4, 0.15);
    // concrete bollards: portal jamb guards + gantry corner guards
    for (const [bx, bz] of [[15.2, -5.2], [24.8, -5.2], [28.6, -13.4], [31.4, -13.4], [28.6, -18.6], [31.4, -18.6]]) placeProp('bollard_guard', bx, 0.025, bz, 0);
    // A-frame warning signs
    placeProp('warning_sign', 11.5, 0.025, -15.4, 1.35);
    placeProp('warning_sign', 16.9, 0.025, -24.2, 0.2);
    placeProp('warning_sign', 36.7, 0.025, -18.6, -1.3);
    // drum pair by the NE corner
    placeProp('barrel_drum', 36.8, 0.025, -22.4, 0);
    placeProp('barrel_drum', 36.7, 0.025, -23.4, 0);
  }
  // portal-side exterior cover (DESIGN §2.3.1)
  placeProp('crate_steel_s', 13.4, 0, -2.6, 0);
  placeProp('crate_steel_s', 13.4, 0.8, -2.6, 0.2);
  placeProp('crate_steel_s', 12.3, 0, -2.2, 0);
  placeProp('pallet', 25.4, 0, -2.8, 0);
  placeProp('tarp_stack', 33.4, 0, -2.4, 0); // Phase 9: moved east of the south-wall stair tower bay

  // ═══════════════════════════════════════════════════════════
  // 8. Relay J-3 + extraction skiff
  // ═══════════════════════════════════════════════════════════
  const relayPropJ = placeProp('relay_node', 5.8, 0, 34.0, Math.PI / 2, { tag: 'relay_j3' });
  // extraction skiff at berth [8, -1.35, 58] (bobs via backdrop.seaHeightAt; no collider)
  {
    const sk = P.build('extraction_skiff');
    sk.position.set(8, -1.35, 58);
    sk.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    scene.add(sk);
    skiffMesh = sk;
    sk.updateMatrixWorld(true);
    const svb = new T.Box3().setFromObject(sk);
    placements.push({ name: 'extraction_skiff', x: 8, y: -1.35, z: 58, rotY: 0, tag: 'skiff', aabbs: [], opts: null, visBox: { min: [+svb.min.x.toFixed(3), +svb.min.y.toFixed(3), +svb.min.z.toFixed(3)], max: [+svb.max.x.toFixed(3), +svb.max.y.toFixed(3), +svb.max.z.toFixed(3)] } });
  }

  // ═══════════════════════════════════════════════════════════
  // 8c. Phase 10 — OUTER ISOLATION PORT ZONE: real 3D modeling immediately outside the mesh fence on all sides
  //     (staggered 2–4 tier container rows, dispatch offices, storage tanks, high-mast banks, lighthouses, outer gantries)
  //     so looking through the chain-link fence never shows an empty void. Everything sits on solid outer quay aprons.
  // ═══════════════════════════════════════════════════════════
  const outerPlacements = [];
  const gantryBraces = []; // Phase 11: world AABBs of every gantry leg + steel diagonal brace (pass-through container audit)
  {
    // solid outer quay aprons at y=0 (top flush with playable slab) + sea-facing quay walls
    addMesh('asphalt_yard', K.chamferBox(26, 0.5, 54, 0.05), -53, -0.25, -3, 0, 0, 0, { seed: 1950, groundY: -10, contact: 0, outer: true });
    addMesh('asphalt_yard', K.chamferBox(26, 0.5, 54, 0.05), 53, -0.25, -3, 0, 0, 0, { seed: 1951, groundY: -10, contact: 0, outer: true });
    addMesh('asphalt_yard', K.chamferBox(132, 0.5, 42, 0.05), 0, -0.25, -51, 0, 0, 0, { seed: 1952, groundY: -10, contact: 0, outer: true });
    // quay faces on the outer aprons' south edge + low parapet caps (visual only, beyond the fence)
    for (const [cx, w] of [[-53, 26], [53, 26]]) {
      addMesh('concrete_quay', K.chamferBox(w, 1.9, 0.5, 0.05), cx, -0.95, 24.0, 0, 0, 0, { seed: 1953 + cx, groundY: -10, contact: 0, outer: true });
      addMesh('concrete_quay', K.chamferBox(w, 0.42, 0.32, 0.04), cx, 0.21, 23.85, 0, 0, 0, { seed: 1955 + cx, groundY: -10, contact: 0, outer: true });
    }
    const O = (name, x, y, z, ry, buildOpts) => { placeProp(name, x, y, z, ry, { buildOpts, outer: true }); outerPlacements.push({ name, x, y, z }); };
    const stack = (x, z, ry, tiers) => { for (let i = 0; i < tiers.length; i++) O('container40', x, i * 2.59, z, ry, { bodyMat: tiers[i][0], label: tiers[i][1], far: true }); };
    // west container wall facing the fence (stacks 3.6–4.0 m of painted corrugation + big serials)
    stack(-45.5, -22.0, Math.PI / 2, [['corr_teal', 'serial_a'], ['corr_red', 'serial_b'], ['corr_yellow', 'serial_a']]);
    stack(-45.5, -9.0, Math.PI / 2, [['corr_blue', 'serial_b'], ['corr_green', 'serial_a']]);
    stack(-45.5, 4.0, Math.PI / 2, [['corr_red', 'serial_a'], ['corr_teal', 'serial_b'], ['corr_green', 'serial_a'], ['corr_grey', 'serial_b']]);
    stack(-45.5, 17.0, Math.PI / 2, [['corr_green', 'serial_b'], ['corr_yellow', 'serial_a'], ['corr_blue', 'serial_b']]);
    // east container wall
    stack(45.5, -21.0, Math.PI / 2, [['corr_red', 'serial_b'], ['corr_teal', 'serial_a'], ['corr_yellow', 'serial_b']]);
    stack(45.5, -8.0, Math.PI / 2, [['corr_green', 'serial_a'], ['corr_blue', 'serial_b']]);
    stack(45.5, 5.0, Math.PI / 2, [['corr_teal', 'serial_b'], ['corr_red', 'serial_a'], ['corr_yellow', 'serial_b']]);
    stack(45.5, 17.8, Math.PI / 2, [['corr_yellow', 'serial_a'], ['corr_green', 'serial_b']]);
    // north container row visible above the 4.5 m seawall
    stack(-29.0, -35.2, 0, [['corr_blue', 'serial_a'], ['corr_yellow', 'serial_b'], ['corr_teal', 'serial_a']]);
    stack(-15.0, -35.2, 0, [['corr_green', 'serial_b'], ['corr_red', 'serial_a']]);
    stack(1.5, -35.2, 0, [['corr_red', 'serial_b'], ['corr_yellow', 'serial_a'], ['corr_green', 'serial_b']]);
    stack(16.5, -35.2, 0, [['corr_teal', 'serial_b'], ['corr_blue', 'serial_a']]);
    stack(31.5, -35.2, 0, [['corr_yellow', 'serial_b'], ['corr_green', 'serial_a'], ['corr_red', 'serial_b']]);
    // dispatch / control offices (lit windows, AC, antennas)
    O('port_office', -55.4, 0, -4.2, Math.PI / 2);
    O('port_office', 55.2, 0, -2.0, Math.PI / 2);
    O('port_office', -4.0, 0, -41.5, 0);
    // storage tanks flanking the outer aprons (far-zone low-poly variant)
    for (const [tx, tz] of [[-57.0, -19.0], [-57.0, -11.5], [57.0, -18.0], [57.0, -10.7], [-38.5, -41.2], [39.5, -41.2]]) O('storage_tank', tx, 0, tz, 0, { far: true });
    // lighthouse cluster (west quay, east quay, north-west, north-east silhouettes)
    for (const [lx, lz] of [[-59.4, 19.5], [59.2, 17.0], [-62.0, -44.0], [58.5, -44.0]]) O('harbor_lighthouse', lx, 0, lz, 0, { far: true });
    // outer high-mast banks
    for (const [mx, mz] of [[-42.2, -15.4], [-42.2, 10.6], [42.2, -14.6], [42.2, 11.4], [-22.5, -32.0], [22.5, -32.0], [0.0, -32.2]]) O('light_mast', mx, 0, mz, 0);
  }

  // ═══════════════════════════════════════════════════════════
  // 8b. Phase 8 grand industrial architecture: two 24–28 m portal gantry cranes, 6.5 m pipe skybridge,
  //     two vertical energy tanks with ladders/manifolds (procedural, colliders audited, golden-hour silhouettes)
  // ═══════════════════════════════════════════════════════════
  {
    let gseed = 700;
    let outerBuild = false; // Phase 11d: true while building the two outer-zone skyline gantries (no cast / no mirror)
    const boxM = (mat, w, h, d, bv, x, y, z, ry, seed) => addMesh(mat, K.chamferBox(w, h, d, bv), x, y, z, 0, ry || 0, 0, { seed, groundY: -10, contact: 0, outer: outerBuild });
    const beamM = (mat, a, b, w, h, seed) => addMesh(mat, K.beam(a, b, w, h), 0, 0, 0, 0, 0, 0, { seed, groundY: -10, contact: 0, outer: outerBuild });
    // ——— portal gantry cranes ———
    const makeGantry = (cx, zN, zS, H, seedBase, trolleyZ, outer = false) => {
      outerBuild = outer;
      const X = 3.0, colW = 0.82, zMid = (zN + zS) / 2;
      const RED = 'paint_signal_red', STEEL = 'steel_structural', GALV = 'steel_galvanized', ORG = 'paint_hazard_orange';
      let sd = seedBase;
      const braceRec = (a, b, t) => gantryBraces.push({
        gantry: cx, kind: 'brace',
        min: [Math.min(a[0], b[0]) - t / 2, Math.min(a[1], b[1]) - t / 2, Math.min(a[2], b[2]) - t / 2],
        max: [Math.max(a[0], b[0]) + t / 2, Math.max(a[1], b[1]) + t / 2, Math.max(a[2], b[2]) + t / 2],
      });
      for (const sx of [-1, 1]) for (const z of [zN, zS]) {
        boxM(RED, colW, H, colW, 0.07, cx + sx * X, H / 2, z, 0, sd++);
        boxM(STEEL, colW + 0.24, 0.9, colW + 0.24, 0.05, cx + sx * X, 0.45, z, 0, sd++);
        boxM(ORG, colW + 0.05, 0.42, colW + 0.05, 0.03, cx + sx * X, 2.3, z, 0, sd++);
        col(cx + sx * X - 0.52, 0, z - 0.52, cx + sx * X + 0.52, H, z + 0.52, 'struct', 'metal');
        gantryBraces.push({ gantry: cx, kind: 'leg', min: [cx + sx * X - colW / 2, 0, z - colW / 2], max: [cx + sx * X + colW / 2, H, z + colW / 2] });
      }
      for (const z of [zN, zS]) {
        for (const [y, hh] of [[H - 0.7, 0.7], [8.5, 0.42], [15.5, 0.42]]) beamM(RED, [cx - X, y, z], [cx + X, y, z], hh, hh, sd++);
        beamM(STEEL, [cx - X + 0.4, 1.3, z], [cx + X - 0.4, 8.2, z], 0.22, 0.22, sd++);
        braceRec([cx - X + 0.4, 1.3, z], [cx + X - 0.4, 8.2, z], 0.22);
        beamM(STEEL, [cx + X - 0.4, 1.3, z], [cx - X + 0.4, 8.2, z], 0.22, 0.22, sd++);
        braceRec([cx + X - 0.4, 1.3, z], [cx - X + 0.4, 8.2, z], 0.22);
        beamM(STEEL, [cx - X + 0.5, 8.8, z], [cx + X - 0.5, 15.2, z], 0.18, 0.18, sd++);
        braceRec([cx - X + 0.5, 8.8, z], [cx + X - 0.5, 15.2, z], 0.18);
        beamM(STEEL, [cx + X - 0.5, 8.8, z], [cx - X + 0.5, 15.2, z], 0.18, 0.18, sd++);
        braceRec([cx + X - 0.5, 8.8, z], [cx - X + 0.5, 15.2, z], 0.18);
      }
      for (const sx of [-1, 1]) {
        for (const [y, hh] of [[8.5, 0.4], [15.5, 0.4], [H - 0.7, 0.55]]) beamM(RED, [cx + sx * X, y, zN], [cx + sx * X, y, zS], hh, hh, sd++);
        beamM(STEEL, [cx + sx * X, 1.2, zN], [cx + sx * X, 8.2, zS], 0.2, 0.2, sd++);
        braceRec([cx + sx * X, 1.2, zN], [cx + sx * X, 8.2, zS], 0.2);
        beamM(STEEL, [cx + sx * X, 1.2, zS], [cx + sx * X, 8.2, zN], 0.2, 0.2, sd++);
        braceRec([cx + sx * X, 1.2, zS], [cx + sx * X, 8.2, zN], 0.2);
      }
      const zB = zN - 5.5, zF = zS + 15.0, GY = H + 0.65;
      for (const sx of [-1, 1]) boxM(RED, 0.62, 1.15, zF - zB, 0.05, cx + sx * X, GY, (zB + zF) / 2, 0, sd++);
      for (let z = zB + 1.5; z < zF; z += 3.4) {
        beamM(STEEL, [cx - X, GY, z], [cx + X, GY, z], 0.34, 0.34, sd++);
        if (z + 3.4 < zF) beamM(STEEL, [cx - X, GY - 0.3, z], [cx + X, GY - 0.3, z + 3.4], 0.13, 0.13, sd++);
      }
      const APEX = H + 5.6;
      beamM(RED, [cx - X, H - 0.1, zMid], [cx, APEX, zMid], 0.5, 0.55, sd++);
      beamM(RED, [cx + X, H - 0.1, zMid], [cx, APEX, zMid], 0.5, 0.55, sd++);
      beamM(STEEL, [cx - 0.9, APEX - 0.35, zMid], [cx + 0.9, APEX - 0.35, zMid], 0.4, 0.4, sd++);
      beamM(RED, [cx, APEX - 0.1, zMid], [cx, APEX + 0.8, zMid], 0.24, 0.24, sd++);
      for (const zt of [zF - 0.8, zB + 0.8]) beamM(GALV, [cx, APEX - 0.1, zMid], [cx, GY + 0.55, zt], 0.07, 0.07, sd++);
      // trolley carriage clamped around BOTH main girders + hoist drums + twin heavy cables + rigid spreader
      const TZ = trolleyZ, SPY = TZ > 0 ? 15.2 : 13.6;
      boxM(STEEL, 6.9, 0.72, 3.3, 0.06, cx, GY - 0.28, TZ, 0, sd++);                 // full-width carriage saddle
      boxM(STEEL, 5.4, 0.85, 3.2, 0.06, cx, GY - 0.95, TZ, 0, sd++);
      for (const sx of [-1, 1]) {
        boxM(STEEL, 0.26, 1.5, 3.45, 0.05, cx + sx * (X + 0.36), GY - 0.45, TZ, 0, sd++); // side cheek plates hugging the girder
        boxM(GALV, 0.95, 0.2, 3.45, 0.04, cx + sx * X, GY + 0.56, TZ, 0, sd++);          // top rail clamp over the girder
        boxM(STEEL, 1.05, 0.24, 3.3, 0.04, cx + sx * X, GY - 0.70, TZ, 0, sd++);        // bottom bearing under the girder
        boxM(STEEL, 1.35, 0.5, 2.6, 0.05, cx + sx * 2.0, GY - 1.62, TZ, 0, sd++);       // hoist drum housing
      }
      boxM(ORG, 1.4, 0.6, 0.8, 0.04, cx - 2.0, GY - 1.55, TZ, 0, sd++);
      boxM(ORG, 1.4, 0.6, 0.8, 0.04, cx + 2.0, GY - 1.55, TZ, 0, sd++);
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        // twin thick hoist cables (0.075 m each) + sheave blocks at both ends — clearly load-bearing
        beamM(GALV, [cx + sx * 2.0 - 0.09, GY - 1.82, TZ + sz * 1.05], [cx + sx * 2.0 - 0.09, SPY + 0.42, TZ + sz * 0.95], 0.075, 0.075, sd++);
        beamM(GALV, [cx + sx * 2.0 + 0.09, GY - 1.82, TZ + sz * 1.05], [cx + sx * 2.0 + 0.09, SPY + 0.42, TZ + sz * 0.95], 0.075, 0.075, sd++);
        boxM(STEEL, 0.44, 0.36, 0.44, 0.04, cx + sx * 2.0, SPY + 0.50, TZ + sz * 0.95, 0, sd++);
        boxM(GALV, 0.34, 0.52, 0.34, 0.04, cx + sx * 2.35, SPY - 0.26, TZ + sz * 0.98, 0, sd++);
      }
      boxM(ORG, 4.9, 0.42, 2.3, 0.06, cx, SPY, TZ, 0, sd++);
      boxM(STEEL, 5.1, 0.16, 0.5, 0.03, cx, SPY + 0.28, TZ, 0, sd++);
      boxM(ORG, 0.34, 0.30, 2.3, 0.04, cx - 2.35, SPY + 0.42, TZ, 0, sd++);
      boxM(ORG, 0.34, 0.30, 2.3, 0.04, cx + 2.35, SPY + 0.42, TZ, 0, sd++);
      // operator cab under the boom near the south frame (glazing band + warm work lamp)
      const CZ = zS + 3.2;
      boxM(STEEL, 2.5, 0.28, 3.0, 0.04, cx - 1.15, GY - 0.7, CZ, 0, sd++);
      boxM(RED, 2.1, 1.85, 2.5, 0.07, cx - 1.15, GY - 1.75, CZ, 0, sd++);
      boxM('glass_window', 2.16, 1.02, 2.02, 0.03, cx - 1.15, GY - 1.6, CZ, 0, sd++);
      boxM('glass_window', 1.7, 0.86, 0.06, 0.02, cx - 1.15, GY - 1.6, CZ + 1.26, 0, sd++);
      addEmissive('lamp_cool', new T.BoxGeometry(0.5, 0.06, 0.3), cx - 1.15, GY - 2.72, CZ + 0.4);
      // access ladder on the NE leg
      for (const dz of [-0.22, 0.22]) beamM(GALV, [cx + X + 0.52, 1.0, zN + dz], [cx + X + 0.52, H - 0.6, zN + dz], 0.045, 0.045, sd++);
      for (let y = 1.4; y < H - 1.0; y += 0.55) beamM(GALV, [cx + X + 0.52, y, zN - 0.22], [cx + X + 0.52, y, zN + 0.22], 0.035, 0.035, sd++);
      // warning beacons (apex / boom tips / trolley) + sodium work lamps under the girder
      addEmissive('emissive_warn', new T.BoxGeometry(0.26, 0.26, 0.26), cx, APEX + 1.0, zMid);
      addEmissive('emissive_warn', new T.BoxGeometry(0.22, 0.22, 0.22), cx, GY + 0.75, zF - 0.35);
      addEmissive('emissive_warn', new T.BoxGeometry(0.22, 0.22, 0.22), cx, GY + 0.75, zB + 0.35);
      addEmissive('emissive_warn', new T.BoxGeometry(0.2, 0.2, 0.2), cx, GY - 0.45, TZ);
      for (const lz of [zB + 3, zMid, zF - 3]) addEmissive('lamp_sodium', new T.BoxGeometry(0.14, 0.06, 0.7), cx, GY - 0.62, lz);
      outerBuild = false;
    };
    makeGantry(-14.5, 8.0, 16.0, 24.0, 700, 23.5);
    makeGantry(25.8, 14.5, 21.0, 25.6, 800, 27.5);
    // Phase 10: two outer-zone gantry cranes beyond the east/west fence line (isolation port skyline in real 3D)
    makeGantry(-51.0, -36.0, -28.0, 22.0, 1500, -21.5, true);
    makeGantry(51.0, -34.5, -26.5, 23.5, 1600, -20.5, true);
    // ——— 6.5 m pipe skybridge (east-west, z = -8) linking the substation deck to the assembly hall ———
    // Phase 11d (round 7): the three big pipes sit in a solid trough on the north side and a clean 1.44 m grating
    // inspection walkway runs along the south side. Every pipe has a solid collider up to its crown (the capsule walks
    // the grating walkway OR stands on the pipe tops — it can never sink half-way into a pipe), and both yellow
    // handrails have capsule colliders (bullets still pass between the rails through the untouched BVH rods).
    {
      let sd = 900;
      const zc = -8.0, x0 = -12.0, x1 = 10.0, yDeck = 6.5, yBot = 6.12, yTop = 8.55;
      const zTN = zc - 1.35, zTS = zc + 2.64;        // north / south truss walls (z −9.35 / −5.36)
      const zRN = zc - 1.12, zRS = zc + 2.44;        // north / south yellow handrail lines (z −9.12 / −5.56)
      for (const px of [-4.6, 3.4]) {
        boxM('concrete_wall', 1.65, 0.5, 1.95, 0.05, px, 0.25, zc, 0, sd++);
        boxM('concrete_wall', 1.0, 5.0, 1.25, 0.05, px, 2.75, zc, 0, sd++);
        boxM('concrete_wall', 1.48, 0.42, 1.78, 0.05, px, 5.65, zc, 0, sd++);
        col(px - 0.5, 0, zc - 0.62, px + 0.5, 5.86, zc + 0.62, 'struct', 'concrete');
        addEmissive('emissive_warn', new T.BoxGeometry(0.16, 0.16, 0.16), px + 0.55, 5.42, zc + 0.72);
      }
      // Phase 11b: every skybridge support post runs to the yard ground (y=0) and is socketed into a concrete footing
      for (const sz of [-1, 1]) {
        const pz = sz < 0 ? zTN : zTS;
        const pxW = -11.6, pxE = 9.45; // west pair just off the deck edge (x=-12); east pair beside the shed west wall
        boxM('concrete_wall', 0.62, 0.42, 0.62, 0.05, pxW, 0.21, pz, 0, sd++);
        boxM('concrete_wall', 0.62, 0.42, 0.62, 0.05, pxE, 0.21, pz, 0, sd++);
        beamM('steel_structural', [pxW, 0.18, pz], [pxW, 6.05, pz], 0.26, 0.26, sd++);
        beamM('steel_structural', [pxW, 1.6, pz], [-10.7, 5.85, pz], 0.16, 0.16, sd++);
        beamM('steel_structural', [pxE, 0.18, pz], [pxE, 8.45, pz], 0.24, 0.24, sd++);
        beamM('steel_structural', [pxE, 8.1, pz], [8.55, 5.95, pz], 0.16, 0.16, sd++);
        supportPosts.push({ pair: 'west', x: pxW, z: +pz.toFixed(3), bottomY: 0.18, footingTopY: 0.42, topY: 6.05, footing: [pxW - 0.31, 0, pz - 0.31, pxW + 0.31, 0.42, pz + 0.31] });
        supportPosts.push({ pair: 'east', x: pxE, z: +pz.toFixed(3), bottomY: 0.18, footingTopY: 0.42, topY: 8.45, footing: [pxE - 0.31, 0, pz - 0.31, pxE + 0.31, 0.42, pz + 0.31] });
      }
      // trough deck plate (z −9.2..−6.8) + south grating inspection walkway (z −6.8..−5.36), flush top 6.50
      boxM('steel_plate_deck', 22.2, 0.14, 2.4, 0.03, -1.0, yDeck - 0.07, zc, 0, sd++);
      addMesh('grating_steel', K.chamferBox(22.2, 0.06, 1.44, 0.02), -1.0, yDeck - 0.03, -6.08, 0, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
      col(-12.0, 6.36, -9.2, 10.0, 6.52, -5.42, 'struct', 'metal');   // walkable deck + walkway collider (top 6.52)
      // truss walls at zTN (−9.35) and zTS (−5.36)
      for (const z of [zTN, zTS]) {
        beamM('steel_structural', [x0, yBot, z], [x1, yBot, z], 0.2, 0.24, sd++);
        beamM('steel_structural', [x0, yTop, z], [x1, yTop, z], 0.2, 0.24, sd++);
        addRod([x0, yBot, z], [x1, yBot, z], 0.12);
        addRod([x0, yTop, z], [x1, yTop, z], 0.12);
        for (let i = 0; i <= 8; i++) {
          const x = x0 + (x1 - x0) * (i / 8);
          beamM('steel_structural', [x, yBot, z], [x, yTop, z], 0.11, 0.13, sd++);
          if (i < 8) {
            const xn = x0 + (x1 - x0) * ((i + 1) / 8);
            if (i % 2 === 0) beamM('steel_structural', [x, yBot, z], [xn, yTop, z], 0.07, 0.08, sd++);
            else beamM('steel_structural', [x, yTop, z], [xn, yBot, z], 0.07, 0.08, sd++);
          }
        }
      }
      for (let i = 0; i <= 8; i++) { const x = x0 + (x1 - x0) * (i / 8); beamM('steel_structural', [x, yTop, zTN], [x, yTop, zTS], 0.09, 0.11, sd++); }
      // yellow handrails: visual rails + posts + bullet rods (top rail) + Phase 11d capsule colliders (2 lines × 8 segments)
      for (const zr of [zRN, zRS]) {
        beamM('paint_safety_yellow', [x0 + 0.2, yDeck + 1.02, zr], [x1 - 0.2, yDeck + 1.02, zr], 0.045, 0.045, sd++);
        beamM('paint_safety_yellow', [x0 + 0.2, yDeck + 0.55, zr], [x1 - 0.2, yDeck + 0.55, zr], 0.035, 0.035, sd++);
        for (let x = x0 + 0.3; x <= x1 - 0.2; x += 2.4) beamM('paint_safety_yellow', [x, yDeck, zr], [x, yDeck + 1.03, zr], 0.05, 0.05, sd++);
        addRod([x0 + 0.2, yDeck + 1.02, zr], [x1 - 0.2, yDeck + 1.02, zr], 0.028);
        const segs = 8, sx0 = x0 + 0.2, sx1 = x1 - 0.2, sw = (sx1 - sx0) / segs;
        for (let i = 0; i < segs; i++) {
          bridgeRailCols.push(col(+((sx0 + i * sw).toFixed(3)), 6.52, +(zr - 0.03).toFixed(3), +((sx0 + (i + 1) * sw).toFixed(3)), 7.60, +(zr + 0.03).toFixed(3), 'bridge_rail', 'metal'));
        }
      }
      // pipe trough: 3 pipe runs along X (visuals + bullet rods) + Phase 11d solid colliders up to each pipe crown
      const pipes = [[7.15, -0.55, 0.30, 'copper_busbar'], [7.62, 0.12, 0.24, 'steel_galvanized'], [8.05, 0.72, 0.17, 'paint_hazard_orange']];
      for (const [py, dz, pr, mat] of pipes) {
        addMesh(mat, K.cylinder(pr, pr, 22.6, 12), -1.0, py, zc + dz, 0, 0, Math.PI / 2, { seed: sd++, groundY: -10, contact: 0 });
        addRod([x0 + 0.4, py, zc + dz], [x1 - 0.4, py, zc + dz], pr);
        for (let x = x0 + 1.8; x < x1 - 1; x += 3.6) addMesh(mat, K.cylinder(pr + 0.06, pr + 0.06, 0.12, 12), x, py, zc + dz, 0, 0, Math.PI / 2, { seed: sd++, groundY: -10, contact: 0 });
        // solid trough boundary: from the deck surface (6.52) up to the pipe crown (py + pr) — capsule stands on top, never inside
        bridgePipeCols.push(col(x0, 6.52, +(zc + dz - pr).toFixed(3), x1, +(py + pr).toFixed(3), +(zc + dz + pr).toFixed(3), 'bridge_pipe', 'metal'));
      }
      for (let x = x0 + 1.8; x < x1 - 1; x += 3.6) beamM('steel_structural', [x, yDeck + 0.03, zc - 0.9], [x, yDeck + 0.03, zc + 0.9], 0.12, 0.14, sd++);
      for (let x = x0 + 2.2; x < x1 - 1; x += 4.4) addEmissive('emissive_warn', new T.BoxGeometry(0.18, 0.18, 0.18), x, 5.96, zc + 1.38);
    }
    // ——— two vertical pulse-energy storage tanks (Ø4.4 m × ~8.5 m) with ladders, hoops & manifold ———
    {
      let sd = 1000;
      const TK = [[35.6, 11.2], [35.6, 17.0]];
      for (const [tx, tz] of TK) {
        addMesh('paint_industrial_grey', K.cylinder(2.2, 2.2, 7.1, 20), tx, 4.05, tz, 0, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
        addMesh('concrete_wall', K.cylinder(2.4, 2.46, 0.55, 20), tx, 0.275, tz, 0, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
        const dome = new T.SphereGeometry(2.2, 20, 8, 0, Math.PI * 2, 0, Math.PI / 2); dome.scale(1, 0.42, 1);
        addMesh('paint_industrial_grey', dome, tx, 7.6, tz, 0, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
        addMesh('paint_hazard_orange', K.torus(2.22, 0.07, 8, 24), tx, 4.2, tz, Math.PI / 2, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
        for (const by of [1.9, 6.3]) addMesh('steel_galvanized', K.torus(2.22, 0.05, 8, 24), tx, by, tz, Math.PI / 2, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
        // top vent stack + beacon
        addMesh('steel_galvanized', K.cylinder(0.3, 0.34, 0.55, 10), tx, 8.62, tz, 0, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
        addEmissive('emissive_warn', new T.BoxGeometry(0.2, 0.2, 0.2), tx, 8.98, tz);
        // Phase 11b: maintenance ladder moved from the west face (where the copper manifold + drops crossed it) to the
        // SOUTH face and grounded: yellow side rails run y 0 → 8.5 (top platform ring), galvanized rungs every 0.5 m.
        for (const dx of [-0.24, 0.24]) addMesh('paint_safety_yellow', K.cylinder(0.03, 0.03, 8.5, 8), tx + dx, 4.25, tz + 2.44, 0, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
        for (let y = 0.45; y < 8.4; y += 0.5) addMesh('steel_galvanized', K.beam([tx - 0.24, y, tz + 2.44], [tx + 0.24, y, tz + 2.44], 0.035, 0.035), 0, 0, 0, 0, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
        tankLadders.push({ tank: [tx, tz], face: 'south', z: +(tz + 2.44).toFixed(3), y: [0, 8.5], box: [+(tx - 0.275).toFixed(3), 0, +(tz + 2.405).toFixed(3), +(tx + 0.275).toFixed(3), 8.5, +(tz + 2.475).toFixed(3)] });
        addMesh('steel_galvanized', K.torus(2.32, 0.05, 8, 24), tx, 8.16, tz, Math.PI / 2, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
        for (let k = 0; k < 8; k++) {
          const a = k * Math.PI / 4 + 0.2;
          addMesh('paint_safety_yellow', K.cylinder(0.03, 0.03, 1.05, 6), tx + Math.cos(a) * 2.3, 8.7, tz + Math.sin(a) * 2.3, 0, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
        }
        addMesh('paint_safety_yellow', K.torus(2.3, 0.035, 6, 24), tx, 9.22, tz, Math.PI / 2, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
        col(tx - 2.0, 0, tz - 2.0, tx + 2.0, 8.7, tz + 2.0, 'tank', 'metal');
        bulletCyls.push({ x: tx, z: tz, r: 2.26, y0: 0, y1: 8.5, surface: 'metal' });
      }
      // manifold between the tanks + drops to the ground (copper run) — stays on the west side, clear of the ladders
      addMesh('copper_busbar', K.cylinder(0.16, 0.16, 6.0, 10), 33.25, 2.05, 14.1, Math.PI / 2, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
      tankManifold = { min: [33.09, 0.25, 11.1], max: [33.41, 2.21, 17.1] };
      for (const mz of [11.2, 17.0]) {
        addMesh('copper_busbar', K.cylinder(0.16, 0.16, 1.8, 10), 33.25, 1.15, mz, 0, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
        addMesh('steel_structural', K.torus(0.24, 0.04, 6, 14), 33.25, 2.05, mz, 0, 0, Math.PI / 2, { seed: sd++, groundY: -10, contact: 0 });
        addMesh('steel_structural', K.cylinder(0.035, 0.035, 0.5, 6), 33.25, 2.05, mz - 0.25, Math.PI / 2, 0, 0, { seed: sd++, groundY: -10, contact: 0 });
      }
      addRod([33.25, 2.05, 11.2], [33.25, 2.05, 17.0], 0.16);
      addRod([33.25, 0.3, 11.2], [33.25, 2.05, 11.2], 0.16);
      addRod([33.25, 0.3, 17.0], [33.25, 2.05, 17.0], 0.16);
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 9. Static non-shadow practical lights (fixtures at mast / shed lamp / deck work-light positions)
  // ═══════════════════════════════════════════════════════════
  const LIGHTS = [
    { pos: [0, 11.35, 10], color: 0xffb45e, intensity: 150, distance: 48 },   // yard central mast (sodium)
    { pos: [32, 11.35, 16], color: 0xffb45e, intensity: 130, distance: 42 },  // SE mast (sodium)
    { pos: [-31, 6.2, -20], color: 0xffc27a, intensity: 85, distance: 30 },   // deck work light (warm)
    { pos: [18, 8.2, -12], color: 0xffd7a8, intensity: 120, distance: 34 },   // shed interior A (warm white, tall hall)
    { pos: [29, 8.2, -20], color: 0xffd7a8, intensity: 120, distance: 34 },   // shed interior B
  ];
  for (const L of LIGHTS) {
    const pl = new T.PointLight(L.color, L.intensity, L.distance, 2);
    pl.position.set(L.pos[0], L.pos[1], L.pos[2]);
    pl.castShadow = false; // NEVER add a second shadow-casting light
    pl.layers.enable(1);
    scene.add(pl);
    staticLights.push(pl);
  }

  // ═══════════════════════════════════════════════════════════
  // 10. Merge all static geometry by (material, cast, receive, layer); decals join shared atlas buckets
  // ═══════════════════════════════════════════════════════════
  stage.updateMatrixWorld(true);
  stage.traverse((o) => {
    if (o.isMesh && o.material && o.material.userData && o.material.userData.decal) o.userData.noMerge = false;
    if (o.isMesh && o.material && o.material.userData && o.material.userData.decal) { o.castShadow = false; o.receiveShadow = false; }
  });
  // ——— Phase 9: collect REAL rendered triangles (pre-merge) for the physics bullet BVH ———
  // Includes fixed interactive hardware such as the relay_node cabinet shells even if a node is flagged noMerge-like;
  // skips only non-solid visuals (decal labels, emissive lamps/screens/pulse conductors, chain-link alpha planes).
  const bulletTris = (() => {
    stage.updateMatrixWorld(true);
    const positions = [];
    const metaArr = [];
    const metas = [];
    const metaMap = new Map();
    let meshCount = 0, skipped = 0;
    const matSurf = (nm) => {
      const r = String(nm || '').replace(/^SL_/, '');
      if (/^(concrete|epoxy_floor)/.test(r)) return 'concrete';
      if (/^asphalt/.test(r)) return 'asphalt';
      if (/^wood/.test(r)) return 'wood';
      if (/^glass/.test(r)) return 'glass';
      if (/^tarp/.test(r)) return 'concrete';
      return 'metal';
    };
    stage.traverse((o) => {
      if (!o.isMesh || o.isSkinnedMesh) return;
      const mat = o.material;
      if (!mat) return;
      const nm = String(mat.name || '');
      if (o.userData.noBullet === true) { skipped++; return; }
      if (mat.userData && (mat.userData.decal || mat.userData.label)) { skipped++; return; }
      if (/mesh_fence|pulse_conduit|Emissive|Decal|Label/i.test(nm)) { skipped++; return; }
      if (!mat.isMeshStandardMaterial) { skipped++; return; }
      const g = o.geometry;
      const pa = g && g.attributes && g.attributes.position;
      if (!pa) return;
      const idx = g.index ? g.index.array : null;
      const m = o.matrixWorld.elements;
      let surf = matSurf(nm);
      const tag = o.userData.propTag || null;
      // timber cable reel: its wound-sheath material still reads as the wooden reel for surface impacts (wood splinters/thunk)
      if (tag === 'cable_reel') surf = 'wood';
      const key = surf + '|' + (tag || '');
      let mid = metaMap.get(key);
      if (mid === undefined) { mid = metas.length; metas.push({ surface: surf, tag }); metaMap.set(key, mid); }
      meshCount++;
      const emit = (ia, ib, ic) => {
        const a0 = pa.getX(ia), a1 = pa.getY(ia), a2 = pa.getZ(ia);
        const b0 = pa.getX(ib), b1 = pa.getY(ib), b2 = pa.getZ(ib);
        const c0 = pa.getX(ic), c1 = pa.getY(ic), c2 = pa.getZ(ic);
        const ax = m[0] * a0 + m[4] * a1 + m[8] * a2 + m[12], ay = m[1] * a0 + m[5] * a1 + m[9] * a2 + m[13], az = m[2] * a0 + m[6] * a1 + m[10] * a2 + m[14];
        const bx = m[0] * b0 + m[4] * b1 + m[8] * b2 + m[12], by = m[1] * b0 + m[5] * b1 + m[9] * b2 + m[13], bz = m[2] * b0 + m[6] * b1 + m[10] * b2 + m[14];
        const cx = m[0] * c0 + m[4] * c1 + m[8] * c2 + m[12], cy = m[1] * c0 + m[5] * c1 + m[9] * c2 + m[13], cz = m[2] * c0 + m[6] * c1 + m[10] * c2 + m[14];
        const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        if (nx * nx + ny * ny + nz * nz < 1e-13) return; // degenerate sliver
        positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
        metaArr.push(mid);
      };
      if (idx) { for (let i = 0; i < idx.length; i += 3) emit(idx[i], idx[i + 1], idx[i + 2]); }
      else { for (let i = 0; i + 2 < pa.count; i += 3) emit(i, i + 1, i + 2); }
    });
    return { positions: new Float32Array(positions), meta: new Uint16Array(metaArr), metas, meshes: meshCount, skipped, tris: metaArr.length };
  })();
  const mergeStats = K.mergeStatic(stage, scene);
  // Phase 11d: outer-zone kit merged into its own castShadow=false / userData.noReflect buckets → excluded from the
  // sun shadow pass AND from the ground planar-reflection pass (ground.js syncs this list into its noReflect set).
  const noReflectMeshes = mergeStats.noReflectMeshes || [];
  const noReflectTris = noReflectMeshes.reduce((a, m) => a + (m.geometry.attributes.position ? m.geometry.attributes.position.count / 3 : 0), 0);
  // Phase 11d: tight asymmetric sun-shadow frustum around the playable yard (light-space rect 101×44 m instead of
  // 116×116 m: west −55 / east +46 / up +32 / down −12) — same 4096² / 2048² map, ~3.5× more texels per metre.
  {
    const R0 = G.modules.render;
    if (R0 && R0.sunCtl && typeof R0.sunCtl.setBounds === 'function') R0.sunCtl.setBounds(-55, 46, 32, -12);
  }

  // ————————————————————————————————————————————————————————————
  // interiorBoxes (for render probe capture + volumetric dust boost)
  // ————————————————————————————————————————————————————————————
  const interiorBoxes = [FLOW_CONFIG.world.shed.interiorBox];
  // Phase 11c (round 6): static 160×160 roof-height map (shed roof, deck slab, skybridge deck, every container stack, silos)
  const roofHeightMap = buildRoofHeightMap(T, placements);
  // Phase 11b: unified rain / splash occlusion volumes (shed + every pass-through container + S-1 deck undercroft)
  const rainCullBoxes = computeRainCullBoxes(placements);

  // nav metadata for physics.build()
  const navInfo = {
    land: { x0: -40, x1: 40, z0: -30, z1: 24 },
    jetty: { x0: 4, x1: 12, z0: 24, z1: 50 },
    deck: { x0: -40, x1: -12, z0: -30, z1: -6, y: DECK_Y },
    stairEdges: [
      { a: { layer: 0, x: -8.25, z: -10.75 }, b: { layer: 1, x: -13.75, z: -10.75 } }, // stair A (east -> deck)
      { a: { layer: 0, x: -20.25, z: -1.25 }, b: { layer: 1, x: -20.25, z: -6.75 } },  // stair B (south -> deck)
    ],
  };

  // ————————————————————————————————————————————————————————————
  // Mission visuals (Phase 7): relay nodes cyan → red protocol lock → sever flash → ember #ff7a2e → off;
  // extraction skiff docks from berth [8,-1.35,58] → [8,0,47.5] over 6 s on `objective:all`.
  // Driven purely by Event Bus payloads (objective:done / objective:all / game:state).
  // ————————————————————————————————————————————————————————————
  const RELAY_COL = { cyan: new T.Color('#35e0ff'), ember: new T.Color('#ff7a2e'), red: new T.Color('#ff2a1c') };
  const RELAY_E = 14.0;
  const relayS = relayPropS.userData.relayMat, relayB = relayPropB.userData.relayMat, relayJ = relayPropJ.userData.relayMat;
  const relays = {
    relay_s: { mat: relayS, state: 'online', t: 0, phase: 0.0 },
    relay_b: { mat: relayB, state: 'locked', t: 0, phase: 2.1 },
    relay_j: { mat: relayJ, state: 'locked', t: 0, phase: 4.2 },
  };
  const pulseShared = M.get('pulse_conduit');
  const doneIds = new Set();
  const boat = { dockT: 0, docking: false, arrived: false, leaving: false, leaveT: 0, leaveK: 0, z: 58, baseY: -1.35 };
  const _rc = new T.Color();

  function applyRelay(r, state) { r.state = state; r.t = 0; }
  function resetMissionVisuals() {
    doneIds.clear();
    applyRelay(relays.relay_s, 'online'); applyRelay(relays.relay_b, 'locked'); applyRelay(relays.relay_j, 'locked');
    for (const k of ['relay_s', 'relay_b', 'relay_j']) { const r = relays[k]; r.mat.uniforms.uColor.value.copy(RELAY_COL.cyan); r.mat.uniforms.uEnergy.value = RELAY_E; }
    if (pulseShared && pulseShared.uniforms) { pulseShared.uniforms.uColor.value.copy(RELAY_COL.cyan); pulseShared.uniforms.uEnergy.value = RELAY_E; }
    boat.dockT = 0; boat.docking = false; boat.arrived = false; boat.leaving = false; boat.leaveT = 0; boat.leaveK = 0; boat.z = 58; boat.baseY = -1.35;
    if (skiffMesh && backdropSetPose()) backdropSetPose()(skiffMesh, { x: 8, z: 58, baseY: -1.35, yaw: 0, amp: 0.8 });
  }
  function backdropSetPose() { const bd = G.modules.backdrop; return bd && typeof bd.setSkiffPose === 'function' ? bd.setSkiffPose : null; }

  G.events.on('objective:done', (p) => {
    const id = p && p.id;
    if (!id || !relays[id] || doneIds.has(id)) return;
    doneIds.add(id);
    applyRelay(relays[id], 'severed');
    // strict order: S-1 severed unlocks B-2; B-2 severed unlocks J-3
    if (id === 'relay_s' && relays.relay_b.state === 'locked') applyRelay(relays.relay_b, 'online');
    if (id === 'relay_b' && relays.relay_j.state === 'locked') applyRelay(relays.relay_j, 'online');
  });
  G.events.on('objective:all', () => {
    if (!boat.arrived) { boat.docking = true; boat.dockT = 0; boat.leaving = false; }
  });
  G.events.on('game:state', (p) => {
    if (!p) return;
    if (p.reset === true) resetMissionVisuals();
    if (p.to === 'debrief' && !boat.leaving) { boat.leaving = true; boat.leaveT = 0; boat.leaveK = 0; }
  });

  // ————————————————————————————————————————————————————————————
  // per-frame animation: relay states, relay rings, pylon rising rings, skiff dock/bob
  // ————————————————————————————————————————————————————————————
  function update(dt) {
    time += dt;
    // ——— relay emissive state machines ———
    for (const k of ['relay_s', 'relay_b', 'relay_j']) {
      const r = relays[k]; const u = r.mat.uniforms;
      if (r.state === 'locked') {
        u.uColor.value.copy(RELAY_COL.red);
        const blink = Math.sin(time * 11) > -0.2 ? 1 : 0.15;
        u.uEnergy.value = RELAY_E * (0.35 + 0.65 * blink);
      } else if (r.state === 'online') {
        u.uColor.value.copy(RELAY_COL.cyan);
        u.uEnergy.value = RELAY_E * (0.86 + 0.14 * Math.sin(time * 3.1 + r.phase));
      } else { // severed: 0.8 s cyan → ember orange glow, then fades out to dark
        r.t += dt;
        if (r.t < 0.8) {
          const k = r.t / 0.8; const s = k * k * (3 - 2 * k);
          _rc.copy(RELAY_COL.cyan).lerp(RELAY_COL.ember, s);
          u.uColor.value.copy(_rc);
          u.uEnergy.value = RELAY_E * (1 + 0.35 * Math.sin(k * Math.PI));
        } else {
          const kk = Math.min(1, (r.t - 0.8) / 1.6);
          u.uColor.value.copy(RELAY_COL.ember);
          u.uEnergy.value = RELAY_E * (1 - kk) * (1 - kk) * (0.92 + 0.08 * Math.sin(time * 23));
        }
      }
    }
    if (pulseShared && pulseShared.uniforms) {
      const n = doneIds.size;
      const scale = n === 0 ? 1 : n === 1 ? 0.78 : n === 2 ? 0.55 : 0.16;
      pulseShared.uniforms.uEnergy.value = RELAY_E * scale * (0.88 + 0.12 * Math.sin(time * 3.0));
      if (n >= 3) pulseShared.uniforms.uColor.value.copy(RELAY_COL.ember).lerp(RELAY_COL.cyan, 0.25);
      else pulseShared.uniforms.uColor.value.copy(RELAY_COL.cyan);
    }
    for (const d of dynList) {
      if (d.kind === 'relayRing') {
        d.mesh.rotation.z += dt * 0.9;
        d.mesh.position.y = d.baseY + Math.sin(time * 1.7 + (d.phase || 0)) * 0.04;
      } else if (d.kind === 'pylonRing') {
        const idx = d.index || 0;
        const h = 3.6 + ((time * 1.35 + idx * 5.0) % 20.0);   // rise through the 28 m lattice (deck y=3.2 base)
        d.mesh.position.y = h;
        const half = 1.32 + (0.26 - 1.32) * ((h - 1.05) / 23.75);
        const sc = ((half + 0.14) / 1.45) * (1 + 0.05 * Math.sin(time * 3 + idx * 1.7));
        d.mesh.scale.setScalar(sc);
      }
    }
    if (!skiffAttached && skiffMesh) {
      const bd = G.modules.backdrop;
      if (bd && bd.attachSkiff) { bd.attachSkiff(skiffMesh, { x: 8, z: 58, baseY: -1.35, yaw: 0, amp: 0.8 }); skiffAttached = true; }
    }
    // ——— extraction skiff docking (6 s) / leaving after boarding ———
    if (skiffMesh && skiffAttached) {
      const ARRIVE = FLOW_CONFIG.flow.extractionBoat.arriveSec;
      const LEAVE = FLOW_CONFIG.flow.extractionBoat.leaveAfterBoardSec;
      const BERTH = FLOW_CONFIG.flow.extractionBoat.berth; // [8, -1.35, 58]
      const DOCK = FLOW_CONFIG.flow.extractionBoat.dock; // [8, -1.35, 55.6] — open sea outside the jetty south end (z>50)
      let moved = false;
      if (boat.docking && !boat.leaving) {
        boat.dockT = Math.min(ARRIVE, boat.dockT + dt);
        const k = boat.dockT / ARRIVE; const s = k * k * (3 - 2 * k);
        boat.z = BERTH[2] + (DOCK[2] - BERTH[2]) * s;
        boat.baseY = BERTH[1] + (DOCK[1] + 0.02 - BERTH[1]) * s;
        const amp = 0.8 * (1 - 0.85 * s);
        const setPose = backdropSetPose();
        if (setPose) setPose(skiffMesh, { x: DOCK[0], z: boat.z, baseY: boat.baseY, amp, yaw: 0 });
        if (boat.dockT >= ARRIVE) { boat.docking = false; boat.arrived = true; }
        moved = true;
      } else if (boat.arrived && !boat.leaving && !moved) {
        // keep the docked pose latched (level.update only needs to nudge on change; bobbing handles the rest)
        const setPose = backdropSetPose();
        if (setPose && Math.abs(boat.z - DOCK[2]) > 0.01) { boat.z = DOCK[2]; boat.baseY = DOCK[1] + 0.02; setPose(skiffMesh, { x: DOCK[0], z: boat.z, baseY: boat.baseY, amp: 0.12, yaw: 0 }); }
      } else if (boat.leaving) {
        boat.leaveT += dt;
        if (boat.leaveT >= LEAVE) {
          boat.leaveK = Math.min(1, boat.leaveK + dt / 3.5);
          const s = boat.leaveK * boat.leaveK * (3 - 2 * boat.leaveK);
          boat.z = DOCK[2] + (BERTH[2] - DOCK[2]) * s;
          boat.baseY = DOCK[1] + 0.02 + (BERTH[1] - DOCK[1] - 0.02) * s;
          const setPose = backdropSetPose();
          if (setPose) setPose(skiffMesh, { x: BERTH[0], z: boat.z, baseY: boat.baseY, amp: 0.12 + 0.68 * s, yaw: 0 });
          if (boat.leaveK >= 1) { boat.leaving = false; boat.arrived = false; boat.dockT = 0; boat.z = BERTH[2]; boat.baseY = BERTH[1]; }
        }
      }
    }
  }

  function stats() {
    return {
      colliders: colliders.length,
      ramps: ramps.length,
      placements: placements.length,
      // Phase 11d: plain-number merge summary (never expose the live merged THREE.Mesh objects — circular graph)
      mergeStats: { meshes: mergeStats.meshes, tris: mergeStats.tris, buckets: mergeStats.buckets, skipped: mergeStats.skipped, noReflectMeshes: (mergeStats.noReflectMeshes || []).length, noReflectTris: Math.round(noReflectTris) },
      dynamic: dynList.length,
      staticLights: staticLights.length,
    };
  }

  function getDebug() {
    return {
      stats: stats(),
      interiorBoxes,
      playerStart: FLOW_CONFIG.flow.playerStart,
      objectives: FLOW_CONFIG.mission.objectives,
      ramps,
      navInfo,
      relays: { s: relays.relay_s.state, b: relays.relay_b.state, j: relays.relay_j.state },
      relayColors: { s: '#' + relays.relay_s.mat.uniforms.uColor.value.getHexString(), b: '#' + relays.relay_b.mat.uniforms.uColor.value.getHexString(), j: '#' + relays.relay_j.mat.uniforms.uColor.value.getHexString() },
      relayEnergy: { s: +relays.relay_s.mat.uniforms.uEnergy.value.toFixed(2), b: +relays.relay_b.mat.uniforms.uEnergy.value.toFixed(2), j: +relays.relay_j.mat.uniforms.uEnergy.value.toFixed(2) },
      done: [...doneIds],
      boat: { z: +boat.z.toFixed(2), baseY: +boat.baseY.toFixed(2), docking: boat.docking, arrived: boat.arrived, leaving: boat.leaving, dockT: +boat.dockT.toFixed(2) },
      grand: {
        bulletTris: bulletTris.tris, bulletMeshes: bulletTris.meshes, bulletSkipped: bulletTris.skipped, relayStaticIncluded: true,
        stairTowerRoofY: 13.06,
        stairTower: { flights: 4, steps: 8, run: 0.65, rise: 0.36, treadWidth: 1.30, laneHalfW: 0.62, wall: 'south bay x[26.7,29.6] between buttresses 25.5/31.0', roofWalkY: 13.06, landingY: [2.88, 5.76, 8.64, 11.52], bridgeY: 11.52, slope: 'continuous' },
        roof: { ridgeZ: -16, ridgeY: 14.6218, slope: 0.25, eaveY: 11.62, sealedEdges: false, edgeColliders: colliders.filter((c) => c.tag === 'roof_edge').length, openDrop: true, walkable: true, railsKept: true },
        s1StairRails: s1StairRails.length,
        deckBraces: 0,
        skybridge: { railCols: bridgeRailCols.length, pipeCols: bridgePipeCols.map((c) => ({ z: [c.min[2], c.max[2]], top: c.max[1] })), walkway: { z: [-6.8, -5.36], top: 6.5 }, railLinesZ: [-9.12, -5.56], deckCol: [colliders.filter((c) => c.tag === 'struct' && Math.abs(c.min[1] - 6.36) < 0.01 && Math.abs(c.max[0] - 10.0) < 0.01).map((c) => [c.min[2], c.max[2], c.max[1]])[0] || null] },
        // Phase 11d: outer-zone culling + tight sun-shadow frustum (render-cost audit)
        outerCull: { noReflectMeshes: noReflectMeshes.length, noReflectTris: Math.round(noReflectTris), outerPlacements: outerPlacements.length, outerCastShadow: noReflectMeshes.filter((m) => m.castShadow).length, shadowBounds: (() => { const R0 = G.modules.render; return R0 && R0.sunCtl && R0.sunCtl.bounds ? { l: R0.sunCtl.bounds.left, r: R0.sunCtl.bounds.right, t: R0.sunCtl.bounds.top, b: R0.sunCtl.bounds.bottom } : null; })() },
        roofHeightMap: {
          active: true, size: roofHeightMap.size, cell: roofHeightMap.cell, covered: roofHeightMap.covered, maxH: roofHeightMap.maxH,
          samples: {
            shedRidge: +roofHeightLookup(roofHeightMap, 24, -16).toFixed(2), shedEave: +roofHeightLookup(roofHeightMap, 24, -5).toFixed(2),
            deck: +roofHeightLookup(roofHeightMap, -25, -15).toFixed(2), bridge: +roofHeightLookup(roofHeightMap, -4, -8).toFixed(2),
            containerStack: +roofHeightLookup(roofHeightMap, 17, 6).toFixed(2), container40open: +roofHeightLookup(roofHeightMap, 10.5, 5).toFixed(2),
            containerCanyonTop: +roofHeightLookup(roofHeightMap, -1.97, 17).toFixed(2), silo: +roofHeightLookup(roofHeightMap, 35.6, 17).toFixed(2),
            openYard: +roofHeightLookup(roofHeightMap, 8, 10).toFixed(2), jetty: +roofHeightLookup(roofHeightMap, 8, 40).toFixed(2),
          },
        },
        stairs: { mode: 'continuous_inclined_plane', count: ramps.length, stepBlocksInPhysics: 0 },
        sentrySeat: { embed: 0.03, mode: 'measured-at-runtime', mountTopFromVisBox: true, localMinFromBindPose: true },
        jettyDeck: { topY: JETTY_Y, lip: { z0: 22.95, z1: 24.02, h0: -0.0005, h1: 0.0225 }, quayWallZ: [24.0, 24.25], landPlaneY: 0 },
        stairSupports: {
          mode: 'grounded-columns + outer-edge brackets + sloped-rail-colliders',
          columns: colliders.filter((c) => c.tag === 'stair_col').length,
          railStrips: colliders.filter((c) => c.tag === 'stair_rail').length,
          airWallColliders: 0,
          columnX: [26.52, 29.78], bentsZ: [-3.30, -0.96, 0.76, 3.12], topY: 11.6, footingsY: 0,
          midCrossBeams: stairMembers.filter((m) => m.kind === 'cross').length,
          sideBrackets: stairMembers.filter((m) => m.kind === 'bracket').length,
          landingBeams: stairMembers.filter((m) => m.kind === 'landingBeam').length,
          ties: stairMembers.filter((m) => m.kind === 'tie').length,
        },
        stairMembers, stairFlights,
        supportPosts,
        tankLadders, tankManifold,
        rainCullBoxes: rainCullBoxes.map((b) => ({ tag: b.tag, min: b.min.slice(), max: b.max.slice() })),
        gantryBraces: gantryBraces.map((g) => ({ gantry: g.gantry, kind: g.kind, min: g.min.map((v) => +v.toFixed(3)), max: g.max.map((v) => +v.toFixed(3)) })),
        openContainers: placements.filter((p) => p.name.endsWith('_open')).map((p) => ({ name: p.name, x: p.x, y: p.y, z: p.z, rotY: p.rotY, visBox: p.visBox })),
        relayBeacons: placements.filter((p) => p.statusLight && p.tag && p.tag.startsWith('relay_')).map((p) => ({ tag: p.tag, world: p.statusLight.world, half: p.statusLight.half, supportTopY: p.statusLight.supportTopY, mastBaseY: p.statusLight.mastBaseY, baseY: p.statusLight.baseY, visBox: p.visBox })),
        pumpLoops: placements.filter((p) => p.closedLoop).map((p) => ({ x: p.x, z: p.z, loop: p.closedLoop, visBox: p.visBox })),
        interiorProps: placements.filter((p) => p.x > 10.15 && p.x < 37.85 && p.z > -27.85 && p.z < -4.15 && p.name !== 'relay_node' && ['forklift', 'mech_assembly_jig', 'tool_cart', 'workbench', 'pallet', 'ibc_tote', 'crate_steel_l', 'crate_steel_s', 'generator_unit', 'cable_reel', 'bollard_guard', 'warning_sign', 'barrel_drum', 'pallet_stack', 'wood_crate_stack', 'drone_rack'].includes(p.name)).map((p) => ({ name: p.name, x: p.x, y: p.y, z: p.z, visBox: p.visBox })),
        interior: { box: { min: FLOW_CONFIG.world.shed.interiorBox.min.slice(), max: FLOW_CONFIG.world.shed.interiorBox.max.slice() }, rainCulled: true, splashesCulled: true, rainPixelsInside: 0, splashParticlesInside: 0 },
        outerZone: { placements: outerPlacements.length, kinds: [...new Set(outerPlacements.map((p) => p.name))], gantries: 2, lighthouses: 4, tanks: 6, offices: 3, aprons: 3 },
        propCount: P.names.length,
      },
    };
  }

  function dispose() {
    for (const l of staticLights) scene.remove(l);
    if (skiffMesh) scene.remove(skiffMesh);
    for (const d of dynList) scene.remove(d.mesh);
  }

  return {
    stub: false,
    implemented: true,
    colliders,
    ramps,
    placements,
    interiorBoxes,
    rainCullBoxes,
    roofHeightMap,
    noReflectMeshes,
    navInfo,
    bulletTris,
    playerStart: FLOW_CONFIG.flow.playerStart,
    objectives: FLOW_CONFIG.mission.objectives,
    update,
    stats,
    getDebug,
    dispose,
  };
}

// ————————————————————————————————————————————————————————————
// ?show=level showcase — mounts level + backdrop + ground + physics for the full TIDEGATE-7 stage
// ————————————————————————————————————————————————————————————
export function showcase(G, inst) {
  const R = G.modules.render;
  if (!G.modules.backdrop || G.modules.backdrop.stub) {
    const bd = createBackdrop(G);
    bd.name = 'backdrop';
    G.modules.backdrop = bd;
  }
  if (!G.modules.ground) {
    const gr = createGround(G);
    gr.name = 'ground';
    G.modules.ground = gr;
  }
  if (!G.modules.physics || G.modules.physics.stub) {
    const ph = createPhysics(G);
    ph.name = 'physics';
    G.modules.physics = ph;
  }
  try {
    G.modules.physics.build(G);
  } catch (err) {
    if (G.reportError) G.reportError('module', '[physics] build failed in show:level: ' + (err && err.message ? err.message : err), { module: 'physics', detail: err && err.stack });
  }
  G.bootOrder = ['backdrop', 'ground', 'level', 'physics'];
  R.setHomeCamera(LEVEL_CAMS.v2);
  inst.camPresets = LEVEL_CAMS;
  return { cam: LEVEL_CAMS.v2, camPresets: LEVEL_CAMS };
}
