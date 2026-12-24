// props.js — Phase 4: 30 real-scale industrial prop builders (DESIGN.md §3.2 PROP_SIZES) + ?show=props stage.
// Every builder returns a THREE.Group whose origin is the bottom-centre of the prop footprint:
//   group.userData.aabbs   -> world-axis-aligned collider boxes in LOCAL space: [[minx,miny,minz,maxx,maxy,maxz], ...]
//   group.userData.dynamic -> optional dynamic (noMerge) child specs [{mesh, kind}] created in local space
//   group.userData.ramp    -> optional stair ramp descriptor { z0, z1, halfW, baseY, topY } (local, rises along +Z)
// All meshes use mats.world() vertex-coloured materials (merged later by geo.mergeStatic) + baked vertex FX.

import { createGeoKit } from './geo.js';
import { PROP_SIZES } from '../core/tables/prop-sizes.js';
import { FLOW_CONFIG } from '../core/tables/flow-config.js';

export const implemented = true;
export const phase = 4;

export function create(G) { return createPropsModule(G); }
export function createPropsModule(G) {
  const T = G.THREE;
  const kit = createGeoKit(G);
  let seedCounter = 0;
  const M = () => G.modules.mats;
  const wmat = (name) => {
    const m = M();
    return m.world ? m.world(name) : m.get(name);
  };
  const emat = (name) => M().get(name);

  function add(group, matName, geo, opts = {}) {
    const {
      x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0,
      seed = ++seedCounter, castShadow = true, receiveShadow = true,
      noMerge = false, material = null, bake = null,
    } = opts;
    const useBake = bake !== null ? bake : material === null;
    if (useBake) kit.bakeVertexFX(geo, { seed });
    const m = new T.Mesh(geo, material || wmat(matName));
    m.position.set(x, y, z);
    m.rotation.set(rx, ry, rz);
    m.castShadow = castShadow;
    m.receiveShadow = receiveShadow;
    if (noMerge) m.userData.noMerge = true;
    group.add(m);
    return m;
  }
  function addDecal(group, labelId, w, h, x, y, z, ry = 0) {
    const geo = new T.PlaneGeometry(w, h);
    const uv = geo.attributes.uv;
    const col = new Float32Array(uv.count * 3).fill(1);
    geo.setAttribute('color', new T.BufferAttribute(col, 3));
    const m = new T.Mesh(geo, M().getLabelMaterial(labelId));
    m.position.set(x, y, z);
    m.rotation.y = ry;
    m.castShadow = false;
    m.receiveShadow = false;
    m.renderOrder = 2;
    m.userData.noMerge = true; // decals carry their own merged-at-place logic below (merged separately by material)
    m.userData.decalLocal = { labelId, w, h, x, y, z, ry };
    (group.userData.decalQuads || (group.userData.decalQuads = [])).push({ labelId, w, h, x, y, z, ry });
    group.add(m);
    return m;
  }
  const B = (w, h, d, bevel) => kit.chamferBox(w, h, d, bevel);
  const R = (w, h, d, r, segs) => kit.roundedBox(w, h, d, r, segs);

  let fenceDSMat = null;
  function fenceMaterial() {
    if (fenceDSMat) return fenceDSMat;
    const fm = M().create('mesh_fence', { vertexColors: true, wetness: 1 });
    fm.side = T.DoubleSide;
    fm.name = 'SL_mesh_fence_ds';
    fm.customProgramCacheKey = () => 'sl3|mesh_fence|ds|vc1';
    fenceDSMat = fm;
    return fm;
  }

  // material shortcuts
  const STEEL = 'steel_structural';
  const GALV = 'steel_galvanized';
  const DECK = 'steel_plate_deck';
  const GREY = 'paint_industrial_grey';
  const YEL = 'paint_safety_yellow';
  const NAVY = 'paint_navy_hull';
  const RED = 'paint_signal_red';
  const ORANGE = 'paint_hazard_orange';
  const BLUE = 'paint_container_blue';
  const TEAL = 'paint_container_teal';
  const MOSS = 'paint_moss_green';
  const WHITE = 'paint_white';

  // helper: corrugated wall panel ribbon lofted between y0..y1 along X (centred), wave in local Z
  // cheap=true (Phase 11d far-zone props): single-skin triangular wave (2 vertices per wave, no back skin, no caps)
  function corrugatedWall(len, y0, y1, ribs, depth, thick = 0.05, flip = 1, cheap = false) {
    const pts = [];
    if (cheap) {
      const n2 = ribs * 2;
      for (let i = 0; i <= n2; i++) pts.push([-len / 2 + (i / n2) * len, (i & 1) ? flip * depth : 0]);
      const back = [[len / 2, -flip * thick], [-len / 2, -flip * thick]];
      const ring = pts.concat(back);
      if (flip > 0) ring.reverse();
      return kit.loft([{ y: y0, pts: ring }, { y: y1, pts: ring }], { capStart: false, capEnd: false });
    }
    const n = ribs * 4;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const x = -len / 2 + t * len;
      const ph = i % 4;
      const wave = (ph === 1 || ph === 2) ? depth : 0;
      pts.push([x, flip * wave]);
    }
    const front = pts;
    const back = [];
    for (let i = pts.length - 1; i >= 0; i--) back.push([pts[i][0], -flip * thick]);
    const ring = front.concat(back);
    // loft() expects a CCW ring in the (x,z) plane when rings ascend +Y: flip>0 traces CW, so reverse it
    if (flip > 0) ring.reverse();
    // loft along Y: rings in XZ plane
    const rings = [
      { y: y0, pts: ring.map(([x, z]) => [x, z]) },
      { y: y1, pts: ring.map(([x, z]) => [x, z]) },
    ];
    return kit.loft(rings, { capStart: true, capEnd: true });
  }

  // ————————————————————————————————————————————————————————————
  // Builders — one per PROP_SIZES key
  // ————————————————————————————————————————————————————————————
  const BUILDERS = {
    // ——— 1/2: containers (20ft / 40ft) with corrugated walls, door gear, corner castings, atlas labels ———
    container20(g, opts = {}) { buildContainer(g, 6.06, opts.bodyMat || 'corr_teal', opts.label || 'serial_a'); },
    container40(g, opts = {}) { buildContainer(g, 12.19, opts.bodyMat || 'corr_red', opts.label || 'serial_b', !!opts.far); },

    jersey_barrier(g) {
      const s = new T.Shape();
      const prof = [[-0.30, 0], [0.30, 0], [0.24, 0.10], [0.11, 0.30], [0.085, 0.81], [-0.085, 0.81], [-0.11, 0.30], [-0.24, 0.10]];
      s.moveTo(prof[0][0], prof[0][1]);
      for (let i = 1; i < prof.length; i++) s.lineTo(prof[i][0], prof[i][1]);
      s.closePath();
      const geo = kit.extrude(s, 3.0, { curveSegments: 1 });
      add(g, 'concrete_quay', geo, { rx: 0, ry: Math.PI / 2, rz: 0, y: 0 });
      // wait: extruded along Z with depth 3.0 and profile in XY -> rotate so profile is (z,y) and length along X
      g.userData.aabbs = [[-1.5, 0, -0.3, 1.5, 0.81, 0.3]];
    },

    concrete_block(g) {
      add(g, 'concrete_block', B(1.5, 1.0, 1.0, 0.035), { y: 0.5 });
      // chamfered top edge band + lifting recesses (dark inset discs)
      add(g, 'steel_structural', kit.cylinder(0.07, 0.07, 0.012, 12), { y: 1.002, x: -0.4, z: 0, castShadow: false });
      add(g, 'steel_structural', kit.cylinder(0.07, 0.07, 0.012, 12), { y: 1.002, x: 0.4, z: 0, castShadow: false });
      g.userData.aabbs = [[-0.75, 0, -0.5, 0.75, 1.0, 0.5]];
    },

    pallet(g) {
      for (let i = 0; i < 5; i++) {
        const z = -0.43 + i * 0.215;
        add(g, 'wood_pallet', B(1.2, 0.022, 0.145, 0.006), { y: 0.133, z });
      }
      for (const z of [-0.43, 0, 0.43]) {
        for (const x of [-0.5, 0, 0.5]) add(g, 'wood_pallet', B(0.14, 0.10, 0.13, 0.01), { y: 0.072, x, z });
        add(g, 'wood_pallet', B(1.2, 0.022, 0.14, 0.006), { y: 0.011, z });
      }
      g.userData.aabbs = [[-0.6, 0, -0.5, 0.6, 0.144, 0.5]];
    },

    crate_steel_s(g) {
      add(g, MOSS, B(0.8, 0.76, 0.8, 0.028), { y: 0.4 });
      add(g, MOSS, B(0.82, 0.04, 0.82, 0.012), { y: 0.78 });           // lid
      add(g, STEEL, B(0.86, 0.05, 0.06, 0.008), { y: 0.32 });          // band
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(g, STEEL, B(0.07, 0.8, 0.07, 0.012), { x: sx * 0.375, y: 0.4, z: sz * 0.375 });
      add(g, STEEL, kit.strut([-0.1, 0.66, 0.425], [0.1, 0.66, 0.425], 0.016), { bake: false, material: wmat(STEEL) }); // handle
      add(g, STEEL, B(0.09, 0.12, 0.03, 0.006), { y: 0.80, z: 0.4 });   // latch
      addDecal(g, 'unit07', 0.3, 0.3, 0, 0.42, 0.412, 0);
      g.userData.aabbs = [[-0.4, 0, -0.4, 0.4, 0.8, 0.4]];
    },

    crate_steel_l(g) {
      add(g, NAVY, B(1.2, 0.92, 1.0, 0.03), { y: 0.5 });
      add(g, NAVY, B(1.22, 0.05, 1.02, 0.012), { y: 0.965 });
      for (const x of [-0.42, 0, 0.42]) add(g, STEEL, B(0.1, 0.06, 1.0, 0.012), { x, y: 0.03 }); // skids
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(g, STEEL, B(0.08, 0.98, 0.08, 0.012), { x: sx * 0.565, y: 0.5, z: sz * 0.465 });
      for (const sx of [-0.3, 0.3]) add(g, STEEL, B(0.08, 0.14, 0.03, 0.006), { x: sx, y: 0.82, z: 0.51 }); // latches
      add(g, STEEL, kit.strut([-0.14, 0.78, -0.515], [0.14, 0.78, -0.515], 0.016), { bake: false, material: wmat(STEEL) });
      addDecal(g, 'serial_b', 0.62, 0.13, 0, 0.58, 0.512, 0);
      g.userData.aabbs = [[-0.6, 0, -0.5, 0.6, 1.0, 0.5]];
    },

    barrel_drum(g) {
      // lathe with duplicate-point hard creases at the 2 rolling ribs + chimes; lid recessed with bung
      const prof = [
        [0.0, 0.0], [0.285, 0.0], [0.295, 0.02], [0.295, 0.02],
        [0.285, 0.05], [0.285, 0.27], [0.298, 0.30], [0.298, 0.30], [0.285, 0.33],
        [0.285, 0.55], [0.298, 0.58], [0.298, 0.58], [0.285, 0.61],
        [0.285, 0.84], [0.295, 0.86], [0.295, 0.86], [0.285, 0.88],
        [0.262, 0.88], [0.262, 0.88], [0.262, 0.862], [0.0, 0.862],
      ];
      add(g, RED, kit.lathe(prof, 24), { bake: true });
      add(g, STEEL, kit.cylinder(0.045, 0.045, 0.02, 12), { y: 0.875, x: 0.14, z: 0.06 });
      add(g, STEEL, kit.cylinder(0.028, 0.028, 0.016, 10), { y: 0.874, x: -0.12, z: -0.08 });
      g.userData.aabbs = [[-0.3, 0, -0.3, 0.3, 0.88, 0.3]];
    },

    gas_cylinder(g) {
      // body + rounded shoulder + neck + valve block + handwheel torus + base ring
      const prof = [
        [0.0, 0.0], [0.14, 0.0], [0.15, 0.02], [0.15, 0.02], [0.142, 0.05],
        [0.142, 0.92], [0.128, 1.02], [0.10, 1.09], [0.065, 1.13], [0.045, 1.15], [0.045, 1.15],
        [0.045, 1.24], [0.0, 1.24],
      ];
      add(g, GREY, kit.lathe(prof, 20), { bake: true });
      add(g, STEEL, B(0.09, 0.08, 0.07, 0.012), { y: 1.28 });
      add(g, STEEL, kit.torus(0.052, 0.011, 6, 16), { y: 1.345, rx: Math.PI / 2 });
      add(g, STEEL, kit.cylinder(0.02, 0.02, 0.06, 8), { y: 1.33 });
      add(g, 'copper_busbar', kit.cylinder(0.022, 0.022, 0.05, 8), { y: 1.30, x: 0.05, rz: Math.PI / 2 });
      g.userData.aabbs = [[-0.15, 0, -0.15, 0.15, 1.4, 0.15]];
    },

    cable_reel(g) {
      // standing reel (axis along Z): two flange discs + core + cable wraps + cleats + chocks
      for (const sz of [-1, 1]) {
        const z = sz * 0.415;
        add(g, 'wood_pallet', kit.cylinder(0.65, 0.65, 0.07, 28), { y: 0.65, z, rx: Math.PI / 2 });
        for (let i = 0; i < 4; i++) {
          const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
          add(g, 'wood_pallet', B(0.09, 1.18, 0.03, 0.008), { y: 0.65, z: sz * 0.465, rz: a });
        }
      }
      add(g, 'wood_pallet', kit.cylinder(0.28, 0.28, 0.76, 20), { y: 0.65, rx: Math.PI / 2 });
      // cable wraps: 3 stepped layers with grooves (lathe along Z -> build along Y then rotate x)
      const wrap = [[0.28, -0.32], [0.40, -0.32], [0.425, -0.30], [0.425, -0.11], [0.412, -0.10], [0.412, -0.09], [0.425, -0.08], [0.425, 0.08], [0.412, 0.09], [0.412, 0.10], [0.425, 0.11], [0.425, 0.30], [0.40, 0.32], [0.28, 0.32]];
      add(g, 'cable_sheath', kit.lathe(wrap, 22), { y: 0.65, rx: Math.PI / 2, bake: true });
      add(g, STEEL, kit.cylinder(0.06, 0.06, 1.0, 10), { y: 0.65, rx: Math.PI / 2 });
      // chocks both sides on ground
      for (const sz of [-1, 1]) add(g, 'wood_pallet', B(0.9, 0.09, 0.16, 0.02), { y: 0.045, z: sz * 0.5, rx: sz * 0.18 });
      g.userData.aabbs = [[-0.65, 0, -0.5, 0.65, 1.3, 0.5]];
    },

    relay_node(g) {
      // plinth + cabinet + slanted console with emissive screen + rear conduit pylon + conduits; dynamic pulse rings
      // each relay owns a fresh pulse_conduit material instance so the FSM can drive its cyan / red-lock / ember-off state
      const pc = M().create('pulse_conduit', { fresh: true });
      g.userData.relayMat = pc;
      add(g, 'concrete_block', B(1.6, 0.12, 1.6, 0.02), { y: 0.06 });
      add(g, GREY, B(1.18, 0.85, 0.95, 0.03), { y: 0.545 });
      add(g, GREY, B(0.96, 0.56, 0.12, 0.02), { y: 1.22, z: 0.42, rx: -0.32 }); // console
      // screen: emissive pulse plane on console
      const screen = new T.PlaneGeometry(0.62, 0.3);
      add(g, null, screen, { material: pc, bake: false, castShadow: false, y: 1.235, z: 0.489, rx: -0.32 });
      add(g, GREY, B(0.5, 2.25, 0.34, 0.03), { y: 1.245, z: -0.52 }); // rear pylon
      add(g, STEEL, B(0.56, 0.06, 0.4, 0.015), { y: 2.39, z: -0.52 });
      add(g, 'copper_busbar', kit.cylinder(0.06, 0.06, 0.12, 10), { y: 2.47, z: -0.52 });
      // Phase 11: status beacon is bolted to the tip of a steel antenna mast welded onto the cabinet roof (never floats)
      add(g, STEEL, kit.cylinder(0.07, 0.09, 0.08, 12), { x: 0.16, y: 2.46, z: -0.52 });
      add(g, STEEL, kit.cylinder(0.022, 0.028, 0.53, 10), { x: 0.16, y: 2.745, z: -0.52 });
      add(g, STEEL, B(0.12, 0.035, 0.12, 0.012), { x: 0.16, y: 2.995, z: -0.52 });
      // 4 vertical pulse conduits on pylon front
      for (const x of [-0.15, -0.05, 0.05, 0.15]) {
        add(g, null, kit.cylinder(0.022, 0.022, 1.7, 8), { material: pc, bake: false, castShadow: false, y: 1.45, z: -0.34, x });
      }
      // cables from cabinet into ground
      add(g, 'cable_sheath', kit.tube([[-0.45, 0.6, -0.3], [-0.62, 0.35, -0.45], [-0.7, 0.08, -0.55], [-0.72, 0.02, -0.85]], 0.035, { radial: 6 }), { bake: true });
      add(g, 'cable_sheath', kit.tube([[0.45, 0.6, -0.3], [0.6, 0.3, -0.48], [0.68, 0.06, -0.6], [0.7, 0.02, -0.9]], 0.03, { radial: 6 }), { bake: true });
      // vents
      for (let i = 0; i < 3; i++) add(g, STEEL, B(0.36, 0.015, 0.02, 0.004), { y: 0.35 + i * 0.05, z: 0.48, x: -0.3, castShadow: false });
      // dynamic: two rotating pulse rings around the pylon (world-animated by level)
      const dyn = [];
      for (const [yy, rr] of [[1.55, 0.38], [2.05, 0.3]]) {
        const ringGeo = kit.torus(rr, 0.024, 8, 28);
        const mesh = new T.Mesh(ringGeo, pc);
        mesh.position.set(0, yy, -0.45);
        mesh.rotation.x = Math.PI / 2;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        dyn.push({ mesh, kind: 'relayRing', phase: yy });
      }
      // top status beacon seated on the antenna-mast cap (bottom 3.005, mast cap top 3.012 → 7 mm mechanical seat)
      add(g, null, kit.roundedBox(0.09, 0.09, 0.09, 0.028), { material: emat('emissive_warn'), bake: false, castShadow: false, x: 0.16, y: 3.045, z: -0.52 });
      g.userData.statusLight = { local: { x: 0.16, y: 3.045, z: -0.52, half: 0.045 }, supportTopY: 3.012, mastBaseY: 2.42 };
      g.userData.dynamic = dyn;
      g.userData.aabbs = [[-0.8, 0, -0.8, 0.8, 0.12, 0.8], [-0.62, 0.12, -0.55, 0.62, 1.95, 0.5], [-0.3, 1.95, -0.72, 0.3, 3.1, -0.32]];
    },

    transformer_unit(g) {
      // skids + tank + radiator fin banks both sides + conservator + HV bushings + copper busbars + cabinet
      for (const z of [-0.55, 0.55]) add(g, STEEL, B(3.2, 0.16, 0.26, 0.02), { y: 0.08, z });
      add(g, ORANGE, B(2.5, 1.85, 1.7, 0.05), { y: 1.12 });
      // tank top cover & ribs
      add(g, ORANGE, B(2.56, 0.1, 1.76, 0.03), { y: 2.09 });
      // radiator fins on +-Z faces (vertical plates)
      for (const sz of [-1, 1]) {
        for (let i = 0; i < 9; i++) {
          const x = -0.8 + i * 0.2;
          add(g, ORANGE, B(0.05, 1.32, 0.34, 0.012), { x, y: 1.05, z: sz * 0.99 });
        }
        add(g, STEEL, kit.cylinder(0.05, 0.05, 2.0, 8), { y: 1.76, z: sz * 0.92, rz: Math.PI / 2 });
        add(g, STEEL, kit.cylinder(0.05, 0.05, 2.0, 8), { y: 0.36, z: sz * 0.92, rz: Math.PI / 2 });
      }
      // conservator tank on top (along X)
      add(g, ORANGE, kit.cylinder(0.27, 0.27, 1.5, 18), { y: 2.3, z: -0.42, rz: Math.PI / 2 });
      for (const x of [-0.6, 0.6]) add(g, STEEL, B(0.12, 0.18, 0.3, 0.02), { x, y: 2.2, z: -0.42 });
      // HV bushings (ceramic lathe sheds) x3
      const bushProf = [[0.0, 0.0], [0.1, 0.0], [0.1, 0.0], [0.095, 0.06], [0.13, 0.08], [0.13, 0.08], [0.075, 0.11], [0.115, 0.15], [0.115, 0.15], [0.07, 0.18], [0.105, 0.22], [0.105, 0.22], [0.065, 0.25], [0.095, 0.29], [0.095, 0.29], [0.045, 0.32], [0.045, 0.42], [0.0, 0.42]];
      for (const [bx, bz] of [[0.85, 0.35], [0.45, 0.35], [-0.95, 0.35]]) {
        add(g, 'ceramic_insulator', kit.lathe(bushProf, 16), { x: bx, y: 2.14, z: bz, bake: true });
        add(g, 'copper_busbar', kit.cylinder(0.03, 0.03, 0.16, 8), { x: bx, y: 2.6, z: bz });
      }
      // copper busbars linking bushings toward cabinet
      add(g, 'copper_busbar', B(0.035, 0.03, 0.6, 0.008), { x: 0.85, y: 2.62, z: 0.05 });
      add(g, 'copper_busbar', B(0.035, 0.03, 0.6, 0.008), { x: 0.45, y: 2.62, z: 0.05 });
      // cabinet at +X end
      add(g, GREY, B(0.34, 1.5, 0.8, 0.03), { x: 1.42, y: 1.15 });
      add(g, STEEL, B(0.02, 0.5, 0.5, 0.01), { x: 1.6, y: 1.3, castShadow: false });
      addDecal(g, 'hv_warn', 0.62, 0.17, 1.595, 1.65, 0, Math.PI / 2);
      g.userData.aabbs = [[-1.6, 0, -1.1, 1.6, 2.2, 1.1], [-0.9, 2.2, -0.75, 0.95, 2.6, 0.75]];
    },

    capacitor_rack(g) {
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(g, STEEL, B(0.07, 1.7, 0.07, 0.012), { x: sx * 1.13, y: 0.85, z: sz * 0.42 });
      for (const y of [0.16, 0.72, 1.28, 1.66]) {
        add(g, STEEL, B(2.3, 0.07, 0.06, 0.012), { y, z: 0.42 });
        add(g, STEEL, B(2.3, 0.07, 0.06, 0.012), { y, z: -0.42 });
      }
      add(g, STEEL, B(2.3, 0.05, 0.9, 0.012), { y: 1.685 });
      // 3 shelves × 4 capacitor cans (standing cylinders with ceramic top insulator)
      const canProf = [[0.0, 0.0], [0.1, 0.0], [0.11, 0.02], [0.11, 0.02], [0.11, 0.30], [0.11, 0.30], [0.09, 0.33], [0.0, 0.33]];
      for (let r = 0; r < 3; r++) {
        const y0 = 0.195 + r * 0.56;
        for (let i = 0; i < 4; i++) {
          const x = -0.84 + i * 0.56;
          add(g, BLUE, kit.lathe(canProf, 14), { x, y: y0, z: 0.08, bake: true });
          add(g, 'ceramic_insulator', kit.cylinder(0.03, 0.035, 0.07, 8), { x, y: y0 + 0.37, z: 0.08 });
          add(g, 'copper_busbar', B(0.03, 0.02, 0.05, 0.006), { x, y: y0 + 0.415, z: 0.08 });
        }
        add(g, 'copper_busbar', B(2.1, 0.025, 0.035, 0.008), { y: y0 + 0.44, z: 0.08 });
      }
      g.userData.aabbs = [[-1.2, 0, -0.5, 1.2, 1.7, 0.5]];
    },

    hv_insulator_post(g) {
      // steel base flange + ceramic shed column (hard creases at every shed rim) + top cap
      add(g, STEEL, kit.cylinder(0.225, 0.24, 0.1, 18), { y: 0.05, bake: true });
      const prof = [[0.0, 0.1], [0.12, 0.1], [0.12, 0.1], [0.12, 0.22]];
      for (let i = 0; i < 6; i++) {
        const y = 0.24 + i * 0.46;
        prof.push([0.20, y], [0.20, y], [0.105, y + 0.1], [0.105, y + 0.34], [0.105, y + 0.34]);
      }
      prof.push([0.13, 3.04], [0.13, 3.04], [0.13, 3.08], [0.0, 3.08]);
      add(g, 'ceramic_insulator', kit.lathe(prof, 18), { bake: true });
      add(g, STEEL, kit.cylinder(0.06, 0.075, 0.1, 12), { y: 3.13 });
      add(g, STEEL, kit.cylinder(0.025, 0.025, 0.08, 8), { y: 3.17 });
      g.userData.aabbs = [[-0.23, 0, -0.23, 0.23, 3.2, 0.23]];
    },

    pulse_pylon(g) {
      // Phase 8: 28 m giant lattice pulse tower (placed on the substation deck at y=3.2 -> local rise 24.8 m).
      // Thick tapering steel legs, dense X-bracing, central energy riser conduit, 4 animated rising pulse rings.
      add(g, 'concrete_block', B(3.6, 0.9, 3.6, 0.06), { y: 0.45 });
      add(g, 'paint_hazard_orange', B(3.8, 0.16, 3.8, 0.03), { y: 0.98 });
      const topY = 24.8;
      const b0 = 1.32, b1 = 0.26;
      const bot = [[-b0, 1.05, -b0], [b0, 1.05, -b0], [b0, 1.05, b0], [-b0, 1.05, b0]];
      const top = [[-b1, topY, -b1], [b1, topY, -b1], [b1, topY, b1], [-b1, topY, b1]];
      const legAt = (i, y) => {
        const t = (y - 1.05) / (topY - 1.05);
        return [bot[i][0] + (top[i][0] - bot[i][0]) * t, y, bot[i][2] + (top[i][2] - bot[i][2]) * t];
      };
      // 4 main legs + footings
      for (let i = 0; i < 4; i++) {
        add(g, STEEL, kit.beam(bot[i], top[i], 0.24, 0.24), { bake: true });
        add(g, GREY, B(0.55, 0.36, 0.55, 0.04), { x: bot[i][0], y: 1.24, z: bot[i][2] });
      }
      // central riser conduit + segmented pulse collar stack
      add(g, 'steel_galvanized', kit.cylinder(0.26, 0.30, topY - 1.2, 10), { y: 1.2 + (topY - 1.2) / 2 });
      for (let k = 0; k < 7; k++) add(g, 'copper_busbar', kit.cylinder(0.34, 0.34, 0.16, 10), { y: 3.0 + k * 3.1 });
      // horizontal ring girders + X-bracing bays
      const lv = 11;
      for (let l = 1; l <= lv; l++) {
        const y = 1.05 + (topY - 1.05) * (l / (lv + 1));
        for (let i = 0; i < 4; i++) add(g, STEEL, kit.beam(legAt(i, y), legAt((i + 1) % 4, y), 0.11, 0.13), { bake: true });
        const y2 = 1.05 + (topY - 1.05) * ((l + 1) / (lv + 1));
        for (let i = 0; i < 4; i++) {
          add(g, STEEL, kit.beam(legAt(i, y), legAt((i + 1) % 4, y2), 0.055, 0.065), { bake: true });
          if (l < lv) add(g, STEEL, kit.beam(legAt((i + 1) % 4, y), legAt(i, y2), 0.05, 0.06), { bake: true });
        }
      }
      // top cap: platform ring + lightning mast + beacon
      add(g, GREY, B(1.1, 0.18, 1.1, 0.03), { y: topY + 0.09 });
      add(g, STEEL, kit.beam([0, topY + 0.15, 0], [0, topY + 3.1, 0], 0.14, 0.14), { bake: true });
      add(g, STEEL, kit.beam([-0.5, topY + 1.5, 0], [0.5, topY + 1.5, 0], 0.08, 0.08), { bake: true });
      add(g, STEEL, kit.beam([0, topY + 1.5, -0.5], [0, topY + 1.5, 0.5], 0.08, 0.08), { bake: true });
      add(g, null, kit.roundedBox(0.22, 0.22, 0.22, 0.05), { material: emat('emissive_warn'), bake: false, castShadow: false, y: topY + 3.25 });
      // dynamic rising pulse rings (4 torus rings animated by level; radius shrinks with tower taper in level.update)
      const dyn = [];
      for (let i = 0; i < 4; i++) {
        const mesh = new T.Mesh(kit.torus(1.45, 0.05, 8, 30), emat('pulse_conduit'));
        mesh.rotation.x = Math.PI / 2;
        mesh.position.set(0, 3 + i * 4.6, 0);
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        dyn.push({ mesh, kind: 'pylonRing', index: i });
      }
      g.userData.dynamic = dyn;
      // player collision: heavy base pad + central riser column only (open lattice stays walkable / shoot-through)
      g.userData.aabbs = [[-1.9, 0, -1.9, 1.9, 1.1, 1.9], [-0.36, 1.1, -0.36, 0.36, topY, 0.36]];
    },
    equip_cabinet(g) {
      add(g, 'concrete_block', B(0.9, 0.08, 0.6, 0.02), { y: 0.04 });
      add(g, GREY, B(0.86, 1.68, 0.54, 0.025), { y: 0.92 });
      add(g, GREY, B(0.9, 0.05, 0.58, 0.012), { y: 1.76 });
      add(g, STEEL, B(0.02, 1.6, 0.04, 0.006), { y: 0.92, x: 0.12, z: 0.275 });      // door seam
      add(g, STEEL, kit.strut([0.38, 1.05, 0.29], [0.38, 1.25, 0.29], 0.016), { bake: false, material: wmat(STEEL) });
      for (let i = 0; i < 4; i++) add(g, STEEL, B(0.4, 0.02, 0.02, 0.004), { y: 0.35 + i * 0.06, x: -0.15, z: 0.275, castShadow: false });
      add(g, STEEL, kit.cylinder(0.05, 0.05, 0.02, 10), { y: 1.4, x: 0.3, z: 0.275, rx: Math.PI / 2 });
      addDecal(g, 'hv_warn', 0.42, 0.12, -0.18, 1.35, 0.276, 0);
      g.userData.aabbs = [[-0.45, 0, -0.3, 0.45, 1.8, 0.3]];
    },

    generator_unit(g) {
      for (const z of [-0.42, 0.42]) add(g, STEEL, B(2.2, 0.14, 0.16, 0.02), { y: 0.07, z });
      add(g, STEEL, B(0.16, 0.12, 1.0, 0.02), { y: 0.13, x: -0.9 });
      add(g, STEEL, B(0.16, 0.12, 1.0, 0.02), { y: 0.13, x: 0.9 });
      add(g, MOSS, B(1.5, 1.3, 0.95, 0.035), { y: 0.82, x: -0.28 });                    // enclosure
      add(g, MOSS, B(1.1, 0.22, 0.85, 0.02), { y: 1.56, x: -0.35 });                     // top cover
      for (let i = 0; i < 4; i++) add(g, STEEL, B(0.9, 0.025, 0.02, 0.004), { y: 0.55 + i * 0.1, x: -0.28, z: 0.475, castShadow: false });
      add(g, GREY, B(0.42, 1.15, 0.8, 0.03), { y: 0.76, x: 0.78 });                      // control end
      add(g, STEEL, B(0.02, 0.3, 0.4, 0.006), { x: 0.995, y: 1.02, castShadow: false });
      // exhaust: vertical pipe + elbow + rain cap
      add(g, 'rust_light', kit.tube([[-0.5, 1.65, -0.25], [-0.5, 1.78, -0.25], [-0.34, 1.78, -0.25]], 0.055, { radial: 8, tubular: 12 }), { bake: true });
      add(g, 'rust_light', kit.cylinder(0.09, 0.08, 0.035, 10), { y: 1.84, x: -0.29, z: -0.25 });
      add(g, STEEL, kit.torus(0.06, 0.012, 6, 12), { y: 1.76, x: -0.46, z: 0.12 });        // lifting eye
      g.userData.aabbs = [[-1.1, 0, -0.55, 1.1, 1.8, 0.55]];
    },

    pump_skid(g) {
      for (const z of [-0.42, 0.42]) add(g, STEEL, B(2.6, 0.16, 0.18, 0.02), { y: 0.08, z });
      for (const x of [-1.1, 0, 1.1]) add(g, STEEL, B(0.14, 0.12, 1.0, 0.02), { y: 0.2, x });
      // pump volute (lathe, axis vertical) + motor + pipes
      const vol = [[0.0, 0.0], [0.3, 0.0], [0.36, 0.05], [0.36, 0.05], [0.38, 0.14], [0.38, 0.14], [0.34, 0.26], [0.34, 0.26], [0.2, 0.34], [0.12, 0.36], [0.12, 0.36], [0.0, 0.36]];
      add(g, BLUE, kit.lathe(vol, 20), { x: -0.62, y: 0.36, bake: true });
      add(g, BLUE, kit.cylinder(0.24, 0.24, 0.85, 16), { x: 0.42, y: 0.62, rz: Math.PI / 2, bake: true }); // motor
      for (let i = 0; i < 5; i++) add(g, STEEL, kit.cylinder(0.27, 0.27, 0.02, 16), { x: 0.14 + i * 0.15, y: 0.62, rz: Math.PI / 2 }); // cooling fins
      add(g, STEEL, B(0.3, 0.34, 0.3, 0.03), { x: -0.12, y: 0.62 });                       // coupling guard
      add(g, STEEL, B(0.5, 0.08, 0.4, 0.02), { x: 0.42, y: 0.35 });                        // motor feet
      // ——— suction stub + full CLOSED discharge loop ———
      // Phase 11b: every pipe end now runs INTO its flange / valve body / neighbour pipe / pump casing (no open gaps);
      // the gate-valve stem is a solid steel shaft out of the bonnet and the red handwheel hub is welded coaxially on it.
      add(g, BLUE, kit.cylinder(0.12, 0.12, 0.52, 12), { x: -0.62, y: 0.62, z: 0.54, rx: Math.PI / 2, bake: true });
      add(g, STEEL, kit.cylinder(0.17, 0.17, 0.04, 14), { x: -0.62, y: 0.62, z: 0.80, rx: Math.PI / 2 });
      add(g, BLUE, kit.cylinder(0.1, 0.1, 0.54, 12), { x: -0.62, y: 0.93 });                 // riser 0.66..1.20 (in volute neck + flange)
      add(g, STEEL, kit.cylinder(0.16, 0.16, 0.04, 14), { x: -0.62, y: 1.22 });
      // riser elbow → top run: starts INSIDE the riser (y 1.16) and ends INSIDE the valve body (x 0.12)
      add(g, BLUE, kit.tube([[-0.62, 1.16, 0], [-0.62, 1.36, 0], [-0.5, 1.45, 0], [-0.30, 1.45, 0], [0.12, 1.45, 0]], 0.1, { radial: 12, tubular: 20 }), { bake: true });
      // inline gate valve (body x −0.04..0.36, both flanges seated on it) + bonnet + gland + steel stem + red handwheel
      const VX = 0.16, VY = 1.45;
      for (const fx of [-0.02, 0.34]) add(g, STEEL, kit.cylinder(0.155, 0.155, 0.045, 16), { x: fx, y: VY, rz: Math.PI / 2 });
      add(g, BLUE, kit.cylinder(0.135, 0.135, 0.40, 16), { x: VX, y: VY, rz: Math.PI / 2 }); // valve body x −0.04..0.36
      add(g, STEEL, kit.cylinder(0.115, 0.095, 0.15, 14), { x: VX, y: 1.60 });              // bonnet neck 1.525..1.675
      add(g, STEEL, kit.cylinder(0.13, 0.13, 0.035, 14), { x: VX, y: 1.6925 });             // bonnet flange 1.675..1.71
      add(g, STEEL, kit.cylinder(0.062, 0.058, 0.07, 12), { x: VX, y: 1.755 });             // packing gland 1.72..1.79
      // Phase 11d (round 7): coaxial gate-valve spindle stack — bonnet flange (top 1.71) → packing gland (1.72..1.79) →
      // solid steel spindle rising straight out of the gland through the hub and wheel centre (1.63..1.965) → hex nut.
      // The red handwheel (rim torus + 4 spokes + hub) is welded with its geometric centre EXACTLY on the spindle axis
      // (x = VX, z = 0) at y = 1.86: hub 1.81..1.91 clamped on the stem, 4 spokes radiate from the hub into the rim.
      const WY = 1.86;
      for (let b = 0; b < 4; b++) { const a = b * Math.PI / 2 + Math.PI / 4; add(g, STEEL, kit.cylinder(0.016, 0.016, 0.03, 6), { x: VX + Math.cos(a) * 0.108, y: 1.722, z: Math.sin(a) * 0.108 }); } // bonnet flange bolts
      add(g, STEEL, kit.cylinder(0.034, 0.034, 0.335, 12), { x: VX, y: 1.7975 });           // solid steel spindle 1.63..1.965 (inside bonnet → through gland, hub & wheel centre)
      add(g, STEEL, kit.cylinder(0.085, 0.095, 0.10, 16), { x: VX, y: WY });                // wheel hub 1.81..1.91, coaxial + centred on the wheel plane
      add(g, RED, kit.torus(0.16, 0.027, 8, 24), { x: VX, y: WY, rx: Math.PI / 2 });        // handwheel rim: horizontal, centre exactly (VX, WY, 0) on the spindle axis
      for (let k = 0; k < 4; k++) { const a = k * Math.PI / 2 + 0.4; add(g, RED, kit.cylinder(0.018, 0.018, 0.28, 8), { x: VX, y: WY, z: 0, rz: Math.PI / 2, ry: a }); } // 4 spokes hub → rim, welded at the wheel centre
      add(g, STEEL, kit.cylinder(0.045, 0.045, 0.035, 6), { x: VX, y: 1.9475 });            // hex stem retainer nut 1.93..1.965 on the hub top (clamps the wheel)
      // top run after valve: starts INSIDE the valve body (x 0.29) and runs past the right flange (to x 0.79)
      add(g, BLUE, kit.cylinder(0.1, 0.1, 0.50, 12), { x: 0.54, y: 1.45, rz: Math.PI / 2 });   // x 0.29..0.79
      add(g, STEEL, kit.cylinder(0.155, 0.155, 0.045, 16), { x: 0.76, y: 1.45, rz: Math.PI / 2 });
      // 90° elbow down: starts INSIDE the top run (x 0.72) and ends INSIDE the downcomer (y 1.14)
      add(g, BLUE, kit.tube([[0.72, 1.45, 0], [0.86, 1.45, 0], [0.96, 1.35, 0], [0.96, 1.14, 0]], 0.1, { radial: 12, tubular: 16 }), { bake: true });
      add(g, STEEL, kit.cylinder(0.155, 0.155, 0.045, 16), { x: 0.96, y: 1.18 });
      add(g, BLUE, kit.cylinder(0.093, 0.093, 0.80, 12), { x: 0.96, y: 0.78 });                // downcomer 0.38..1.18 (through both flanges)
      add(g, STEEL, kit.cylinder(0.155, 0.155, 0.045, 16), { x: 0.96, y: 0.44 });
      // bottom elbow: starts INSIDE the downcomer (y 0.42), passes the flange (x 0.76), ends INSIDE the return pipe (x 0.70)
      add(g, BLUE, kit.tube([[0.96, 0.42, 0], [0.96, 0.32, 0], [0.88, 0.25, 0], [0.78, 0.25, 0], [0.70, 0.25, 0]], 0.093, { radial: 12, tubular: 18 }), { bake: true });
      add(g, STEEL, kit.cylinder(0.15, 0.15, 0.045, 16), { x: 0.76, y: 0.25, rz: Math.PI / 2 });
      add(g, BLUE, kit.cylinder(0.088, 0.088, 0.72, 12), { x: 0.42, y: 0.25, rz: Math.PI / 2 }); // return pipe 0.06..0.78
      add(g, STEEL, kit.cylinder(0.14, 0.14, 0.045, 16), { x: 0.06, y: 0.25, rz: Math.PI / 2 });
      // return elbow into the volute casing: starts INSIDE the return pipe (x 0.20), passes the flange (0.06), ends INSIDE the casing (−0.28)
      add(g, BLUE, kit.tube([[0.20, 0.25, 0], [0.04, 0.25, 0], [-0.08, 0.25, 0], [-0.20, 0.34, 0], [-0.28, 0.48, 0]], 0.085, { radial: 12, tubular: 18 }), { bake: true });
      add(g, STEEL, kit.cylinder(0.135, 0.135, 0.05, 16), { x: -0.3, y: 0.5, rx: 0.95 });
      // saddle / A-frame supports anchored to the skid base (clamps ring the horizontal top run)
      for (const sx of [0.16, 0.96]) {
        add(g, STEEL, B(0.11, 0.22, 0.32, 0.015), { x: sx, y: 0.19, z: 0 });
        add(g, STEEL, B(0.075, 1.10, 0.075, 0.012), { x: sx, y: 0.66, z: 0.11 });
        add(g, STEEL, B(0.075, 1.10, 0.075, 0.012), { x: sx, y: 0.66, z: -0.11 });
        add(g, STEEL, kit.torus(0.115, 0.022, 6, 16), { x: sx, y: 1.42, z: 0, ry: Math.PI / 2 });
        add(g, STEEL, kit.strut([sx, 0.30, 0.13], [sx, 0.98, 0.10], 0.026, 6), { bake: false, material: wmat(STEEL) });
        add(g, STEEL, kit.strut([sx, 0.30, -0.13], [sx, 0.98, -0.10], 0.026, 6), { bake: false, material: wmat(STEEL) });
      }
      for (const sx of [-0.82, 0.35]) add(g, STEEL, B(0.08, 0.10, 0.20, 0.012), { x: sx, y: 0.21, z: 0 });
      // Phase 11b audit metadata: closed loop + concentric valve wheel + every pipe-joint overlap (metres, all > 0)
      g.userData.closedLoop = {
        riserX: -0.62, riserTopY: 1.45, valveX: VX, downX: 0.96, downBottomY: 0.25, returnY: 0.25, casingEntry: [-0.3, 0.5], flanges: 9, saddles: [0.16, 0.96], handwheelY: 1.86,
        valve: {
          bodyCenterX: VX, bodyCenterZ: 0, bodyMinX: -0.04, bodyMaxX: 0.36, bodyTopY: 1.585,
          wheelCenter: [VX, 1.86, 0], wheelRx: Math.PI / 2, wheelAxisY: true, wheelR: 0.16, wheelTube: 0.027,
          hubCenter: [VX, 1.86, 0], hubY: [1.81, 1.91], hubR: 0.095,
          stemX: VX, stemZ: 0, stemY: [1.63, 1.965], stemR: 0.034, stemTopY: 1.965,
          bonnetTopY: 1.71, glandY: [1.72, 1.79], nutY: [1.93, 1.965], nutTopY: 1.965,
          spokes: 4, spokeY: 1.86, spokeLen: 0.28, spokeR: 0.018, flangeBolts: 4,
          stemThroughWheel: true, coaxial: true,
        },
        joints: {
          inletIntoValve: +(0.12 - (-0.04)).toFixed(4), topRunIntoValve: +(0.36 - 0.29).toFixed(4),
          rightElbowIntoRun: +(0.79 - 0.72).toFixed(4), rightElbowIntoDowncomer: +(1.18 - 1.14).toFixed(4),
          downcomerThroughTopFlange: +(1.18 - 1.1575).toFixed(4), downcomerThroughBottomFlange: +(0.4625 - 0.38).toFixed(4),
          bottomElbowIntoDowncomer: +(0.42 - 0.38).toFixed(4), bottomElbowIntoReturn: +(0.78 - 0.70).toFixed(4),
          returnElbowIntoReturn: +(0.78 - 0.20).toFixed(4), returnElbowIntoFlange: +(0.0825 - 0.04).toFixed(4),
          returnElbowIntoCasing: +(0.04 - (-0.04)).toFixed(4),
        },
      };
      g.userData.aabbs = [[-1.3, 0, -0.6, 1.3, 2.0, 0.6]];
    },

    pipe_rack(g) {
      for (const x of [-1.6, 1.6]) {
        for (const z of [-0.24, 0.24]) add(g, STEEL, B(0.1, 2.2, 0.1, 0.015), { x, y: 1.1, z });
        add(g, STEEL, B(0.12, 0.1, 0.72, 0.015), { x, y: 2.15 });
        add(g, STEEL, kit.strut([x, 0.2, -0.24], [x, 1.9, 0.24], 0.028), { bake: true });
        add(g, STEEL, kit.strut([x, 0.2, 0.24], [x, 1.9, -0.24], 0.028), { bake: true });
      }
      // 3 pipe runs along X resting on cross beams
      add(g, 'cable_sheath', kit.cylinder(0.115, 0.115, 4.0, 16), { y: 1.28, z: -0.16, rz: Math.PI / 2, bake: true });
      add(g, 'rust_light', kit.cylinder(0.085, 0.085, 4.0, 14), { y: 1.52, z: 0.06, rz: Math.PI / 2, bake: true });
      add(g, GALV, kit.cylinder(0.06, 0.06, 4.0, 12), { y: 1.76, z: 0.17, rz: Math.PI / 2, bake: true });
      for (const x of [-1.6, 1.6]) {
        add(g, STEEL, kit.torus(0.125, 0.018, 6, 16), { x, y: 1.28, z: -0.16, ry: Math.PI / 2 });
        add(g, STEEL, kit.torus(0.095, 0.016, 6, 16), { x, y: 1.52, z: 0.06, ry: Math.PI / 2 });
      }
      g.userData.aabbs = [[-2.0, 0, -0.3, 2.0, 2.2, 0.3]];
    },

    sentry_mount(g) {
      add(g, 'concrete_block', B(0.9, 0.16, 0.9, 0.025), { y: 0.08 });
      add(g, STEEL, kit.cylinder(0.24, 0.3, 0.1, 16), { y: 0.21 });
      add(g, STEEL, kit.cylinder(0.17, 0.22, 0.85, 16), { y: 0.7 });
      add(g, STEEL, kit.cylinder(0.27, 0.27, 0.09, 18), { y: 1.17 });
      // Phase 11: continuous fluted support neck from flange-1 top (1.215) to top-flange bottom (1.495) — no hollow gap
      add(g, STEEL, kit.cylinder(0.20, 0.235, 0.28, 16), { y: 1.355 });
      add(g, STEEL, kit.cylinder(0.245, 0.245, 0.035, 18), { y: 1.245 });
      add(g, STEEL, kit.cylinder(0.26, 0.26, 0.035, 18), { y: 1.465 });
      for (let i = 0; i < 8; i++) { const a = i * Math.PI / 4; add(g, STEEL, B(0.03, 0.24, 0.022, 0.006), { x: Math.cos(a) * 0.215, y: 1.355, z: Math.sin(a) * 0.215, ry: -a }); }
      // Phase 10/11: top mounting flange (top face y = 1.565) + inner seat collar; the turret base seats 3 cm into it
      add(g, STEEL, kit.cylinder(0.3, 0.3, 0.07, 18), { y: 1.53 });
      add(g, STEEL, kit.cylinder(0.215, 0.235, 0.05, 16), { y: 1.58 });
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        add(g, STEEL, kit.cylinder(0.026, 0.026, 0.03, 6), { x: Math.cos(a) * 0.28, y: 1.58, z: Math.sin(a) * 0.28 });
      }
      add(g, STEEL, B(0.22, 0.3, 0.16, 0.02), { x: 0.3, y: 0.62, z: 0.05 });
      add(g, 'cable_sheath', kit.tube([[0.3, 0.5, 0.05], [0.36, 0.28, 0.02], [0.34, 0.18, 0.0]], 0.028, { radial: 6, tubular: 10 }), { bake: true });
      g.userData.aabbs = [[-0.45, 0, -0.45, 0.45, 1.605, 0.45]];
      g.userData.seat = { flangeTopY: 1.565, collarTopY: 1.605, embed: 0.03, mode: 'sentry-seat-measured-at-runtime', neck: [1.215, 1.495] };
    },

    drone_rack(g) {
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(g, STEEL, B(0.06, 2.0, 0.06, 0.012), { x: sx * 1.45, y: 1.0, z: sz * 0.4 });
      for (const y of [0.5, 1.42, 1.97]) add(g, STEEL, B(2.96, 0.05, 0.86, 0.012), { y });
      add(g, STEEL, kit.strut([-1.45, 0.2, -0.42], [1.45, 1.9, -0.42], 0.025), { bake: true });
      // simplified quadrotor shells on shelves
      const drone = (x, y, z, ry) => {
        const g2 = new T.Group();
        add(g, 'gunmetal_dark', R(0.5, 0.13, 0.3, 0.04, 2), { x, y: y + 0.1, z, ry, bake: true });
        add(g, 'polymer_black', B(0.16, 0.05, 0.2, 0.012), { x, y: y + 0.15, z, ry });
        for (const [dx, dz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
          const lx = dx * 0.24, lz = dz * 0.16;
          const c = Math.cos(ry), s = Math.sin(ry);
          const wx = x + lx * c + lz * s, wz = z - lx * s + lz * c;
          add(g, 'gunmetal_dark', kit.strut([x, y + 0.12, z], [wx, y + 0.14, wz], 0.016, 6), { bake: false, material: wmat('gunmetal_dark') });
          add(g, 'polymer_black', kit.cylinder(0.115, 0.115, 0.018, 14), { x: wx, y: y + 0.155, z: wz });
        }
      };
      drone(-0.9, 0.525, 0.05, 0.2);
      drone(0.05, 0.525, -0.05, -0.35);
      drone(0.95, 0.525, 0.08, 0.5);
      drone(-0.75, 1.445, 0.0, 2.4);
      drone(0.55, 1.445, 0.05, 0.9);
      // parts bins on top shelf
      add(g, BLUE, B(0.5, 0.28, 0.5, 0.03), { x: -1.0, y: 1.66 + 0.14, z: 0 });
      add(g, RED, B(0.4, 0.24, 0.45, 0.03), { x: -0.35, y: 1.66 + 0.12, z: 0 });
      add(g, 'polymer_black', B(0.42, 0.12, 0.3, 0.03), { x: 0.5, y: 1.72, z: 0 });
      g.userData.aabbs = [[-1.5, 0, -0.45, 1.5, 2.0, 0.45]];
    },

    workbench(g) {
      add(g, 'wood_weathered', B(2.0, 0.07, 0.8, 0.018), { y: 0.865 });
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(g, STEEL, B(0.06, 0.83, 0.06, 0.012), { x: sx * 0.94, y: 0.415, z: sz * 0.34 });
      add(g, 'wood_weathered', B(1.86, 0.03, 0.66, 0.008), { y: 0.26 });
      add(g, STEEL, B(1.86, 0.04, 0.04, 0.008), { y: 0.83, z: -0.36 });
      // vise, toolbox, scattered parts
      add(g, STEEL, B(0.18, 0.14, 0.14, 0.02), { x: -0.8, y: 0.97, z: 0.28 });
      add(g, STEEL, kit.cylinder(0.022, 0.022, 0.3, 8), { x: -0.8, y: 0.97, z: 0.4, rz: Math.PI / 2 });
      add(g, RED, B(0.46, 0.2, 0.2, 0.025), { x: 0.55, y: 1.0, z: -0.18 });
      add(g, STEEL, B(0.46, 0.02, 0.02, 0.006), { x: 0.55, y: 1.115, z: -0.18 });
      add(g, 'gunmetal_dark', kit.cylinder(0.05, 0.05, 0.16, 10), { x: 0.05, y: 0.98, z: 0.1, rx: Math.PI / 2 });
      add(g, 'gunmetal_dark', B(0.1, 0.08, 0.22, 0.02), { x: 0.22, y: 0.94, z: -0.05, ry: 0.4 });
      add(g, 'copper_busbar', kit.cylinder(0.03, 0.03, 0.24, 8), { x: -0.3, y: 0.95, z: -0.12, rz: Math.PI / 2 });
      g.userData.aabbs = [[-1.0, 0, -0.4, 1.0, 0.9, 0.4]];
    },

    light_mast(g) {
      add(g, 'concrete_quay', B(0.6, 0.42, 0.6, 0.03), { y: 0.21 });
      const prof = [[0.0, 0.4], [0.15, 0.4], [0.15, 0.4], [0.14, 0.5], [0.12, 4.2], [0.12, 4.2], [0.10, 8.2], [0.10, 8.2], [0.085, 11.9], [0.085, 11.9], [0.0, 12.5]];
      add(g, GALV, kit.lathe(prof, 14), { bake: true });
      // Phase 10: multi-head floodlight array — 4 lower sodium heads + 2 upper heads (6 total) on twin crossarms
      const head = (hx, hy, hz = 0) => {
        add(g, GREY, B(0.44, 0.11, 0.32, 0.025), { x: hx, y: hy, z: hz, rx: 0.24 });
        add(g, null, new T.PlaneGeometry(0.36, 0.23), { material: emat('lamp_sodium'), bake: false, castShadow: false, x: hx, y: hy - 0.068, z: hz + 0.005, rx: Math.PI / 2 + 0.24 });
        add(g, STEEL, kit.strut([hx, hy + 0.04, 0], [hx * 0.35, hy - 0.12, 0], 0.018, 6), { bake: false, material: wmat(STEEL) });
      };
      add(g, GALV, kit.beam([-1.72, 11.28, 0], [1.72, 11.28, 0], 0.075, 0.075), { bake: true });
      add(g, GALV, kit.beam([-0.92, 11.82, 0], [0.92, 11.82, 0], 0.065, 0.065), { bake: true });
      for (const sx of [-1.5, -0.52, 0.52, 1.5]) head(sx, 11.46);
      for (const sx of [-0.74, 0.74]) head(sx, 12.0);
      // junction box + climbing rungs
      add(g, GREY, B(0.26, 0.36, 0.17, 0.02), { y: 2.6, z: 0.13 });
      for (let i = 0; i < 12; i++) add(g, GALV, kit.strut([-0.13, 1.3 + i * 0.75, 0.11], [0.13, 1.3 + i * 0.75, 0.11], 0.014, 6), { bake: false, material: wmat(GALV) });
      g.userData.aabbs = [[-0.3, 0, -0.3, 0.3, 0.42, 0.3], [-0.24, 0.42, -0.24, 0.24, 11.15, 0.24], [-1.8, 11.15, -0.3, 1.8, 12.4, 0.3]];
      g.userData.floodHeads = 6;
    },

    quay_bollard(g) {
      const prof = [[0.0, 0.0], [0.17, 0.0], [0.17, 0.0], [0.17, 0.045], [0.17, 0.045], [0.1, 0.06], [0.085, 0.1], [0.085, 0.3], [0.085, 0.3], [0.13, 0.34], [0.14, 0.42], [0.1, 0.5], [0.0, 0.5]];
      add(g, STEEL, kit.lathe(prof, 16), { bake: true });
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * Math.PI * 2 + 0.5;
        add(g, 'rust_light', kit.cylinder(0.02, 0.02, 0.02, 6), { x: Math.cos(a) * 0.14, y: 0.052, z: Math.sin(a) * 0.14 });
      }
      g.userData.aabbs = [[-0.17, 0, -0.17, 0.17, 0.5, 0.17]];
    },

    handrail_unit(g) {
      for (const sx of [-1, 1]) {
        add(g, YEL, kit.cylinder(0.028, 0.03, 1.1, 8), { x: sx * 0.95, y: 0.55 });
        add(g, YEL, B(0.12, 0.02, 0.12, 0.006), { x: sx * 0.95, y: 0.01 });
      }
      add(g, YEL, kit.cylinder(0.03, 0.03, 2.0, 8), { y: 1.09, rz: Math.PI / 2 });
      add(g, YEL, kit.cylinder(0.024, 0.024, 1.9, 8), { y: 0.62, rz: Math.PI / 2 });
      for (const x of [-0.45, 0, 0.45]) add(g, YEL, kit.cylinder(0.02, 0.02, 0.47, 6), { x, y: 0.855 });
      g.userData.aabbs = [[-1.0, 0, -0.05, 1.0, 1.1, 0.05]];
    },

    fence_panel(g) {
      for (const sx of [-1, 1]) add(g, GALV, kit.cylinder(0.032, 0.036, 2.4, 8), { x: sx * 1.46, y: 1.2 });
      add(g, GALV, kit.cylinder(0.026, 0.026, 2.92, 8), { y: 2.36, rz: Math.PI / 2 });
      add(g, GALV, kit.cylinder(0.022, 0.022, 2.92, 8), { y: 0.14, rz: Math.PI / 2 });
      // chain-link mesh plane (alpha cutout, meters UV, double-sided material clone)
      const geo = new T.PlaneGeometry(2.9, 2.2);
      const uv = geo.attributes.uv;
      for (let i = 0; i < uv.count; i++) uv.setXY(i, (uv.getX(i) - 0.5) * 2.9, uv.getY(i) * 2.2 + 0.15);
      const col = new Float32Array(geo.attributes.position.count * 3).fill(1);
      geo.setAttribute('color', new T.BufferAttribute(col, 3));
      const mesh = new T.Mesh(geo, fenceMaterial());
      mesh.position.set(0, 1.25, 0);
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      g.add(mesh);
      g.userData.aabbs = [[-1.5, 0, -0.05, 1.5, 2.4, 0.05]];
    },

    stair_module(g) {
      // local: width X +-0.65, run along +Z 0..5.6, rise 0 -> 3.2 (8 steps: 0.7 run x 0.40 rise).
      // Treads are flat at top = (i+1)*0.4 and the physics stair height field matches each tread exactly (1:1).
      const steps = 8, run = 0.7, rise = 0.4;
      const treadTop = (i) => (i + 1) * rise;
      for (let i = 0; i < steps; i++) {
        const top = treadTop(i), z = i * run + run / 2;
        add(g, DECK, B(1.30, 0.045, run - 0.015, 0.012), { y: top - 0.0225, z });          // tread plate
        add(g, YEL, B(1.30, 0.012, 0.045, 0.004), { y: top + 0.004, z: z - run / 2 + 0.03 }); // anti-slip nosing strip
        add(g, STEEL, B(1.24, rise - 0.05, 0.032, 0.008), { y: top - 0.02 - (rise - 0.05) / 2, z: z - run / 2 + 0.018 }); // riser
      }
      // side stringers (parallel to the nosing line) + support legs under the treads
      for (const sx of [-1, 1]) {
        add(g, STEEL, kit.beam([sx * 0.655, 0.10, 0.04], [sx * 0.655, 3.10, 5.56], 0.07, 0.19), { bake: true });
        for (const z of [1.4, 2.8, 4.2]) {
          const i = Math.min(steps - 1, Math.floor(z / run));
          const h = treadTop(i) - 0.045;
          add(g, STEEL, B(0.07, h, 0.07, 0.012), { x: sx * 0.60, y: h / 2, z });
        }
        // handrail posts seated on the treads (vertical, step-true) + twin straight sloped rails
        for (const z of [0.35, 1.75, 3.15, 4.55, 5.38]) {
          const base = treadTop(Math.min(steps - 1, Math.floor(z / run)));
          const ph = 1.06;
          add(g, YEL, kit.cylinder(0.026, 0.03, ph, 8), { x: sx * 0.655, y: base + ph / 2, z });
          add(g, YEL, B(0.07, 0.03, 0.07, 0.004), { x: sx * 0.655, y: base + 0.015, z }); // base plate on tread
        }
        // straight rails parallel to the stair pitch (1.02 m above tread noses)
        const yAt = (z) => 0.40 + 1.02 + (z - 0.35) * ((3.2 - 0.4) / 5.25);
        add(g, YEL, kit.beam([sx * 0.655, yAt(0.35) + 0.06, 0.30], [sx * 0.655, yAt(5.42) + 0.06, 5.42], 0.05, 0.045), { bake: true });
        add(g, YEL, kit.beam([sx * 0.655, yAt(0.35) - 0.36, 0.30], [sx * 0.655, yAt(5.42) - 0.36, 5.42], 0.038, 0.038), { bake: true });
      }
      g.userData.ramp = { z0: 0, z1: 5.6, halfW: 0.66, baseY: 0, topY: 3.2, steps, run, rise };
      g.userData.aabbs = []; // stairs are driven by the step-exact ramp height field, never blocking AABBs
    },
    utility_truck(g) {
      // Phase 11c (round 6): rebuilt as one welded assembly — every part chains down to y = 0:
      //   tyres (r 0.42, centres y 0.42 → bottoms y = 0) → axles (y 0.42) → spring perches → ladder frame
      //   (rails y 0.485..0.645 sitting ON the axles) → cab / hood / bed floor / underbody deck nested 3 cm into the rail tops.
      const TYRE_R = 0.42, WY = 0.42, WX = 0.92, WZF = 1.78, WZR = -1.72;
      const FRAME_Y = 0.565, FRAME_BOT = 0.485, FRAME_TOP = 0.645;
      const BODY_BOT = FRAME_TOP - 0.03; // 0.615: cab, hood, bed floor and gap deck all nest 3 cm into the frame rails
      const axleTopF = WY + 0.065, axleTopR = WY + 0.085;
      // wheels (tyre lathe + steel hub + hub cap) — bottom of every tyre is exactly y = 0
      const tyre = [[0.22, -0.12], [0.36, -0.12], [0.42, -0.08], [0.42, -0.08], [0.42, 0.08], [0.42, 0.08], [0.36, 0.12], [0.22, 0.12], [0.22, 0.12], [0.22, -0.12]];
      for (const [sx, z] of [[-1, WZF], [1, WZF], [-1, WZR], [1, WZR]]) {
        add(g, 'rubber_tyre', kit.lathe(tyre, 18), { x: sx * WX, y: WY, z, rz: Math.PI / 2, bake: true });
        add(g, GALV, kit.cylinder(0.2, 0.2, 0.16, 12), { x: sx * WX * 1.06, y: WY, z, rz: Math.PI / 2 });
        add(g, STEEL, kit.cylinder(0.075, 0.075, 0.05, 10), { x: sx * (WX * 1.06 + 0.085), y: WY, z, rz: Math.PI / 2 }); // hub cap
      }
      // axles + rear differential housing + spring perches bridging axles up into the frame rails
      add(g, STEEL, kit.cylinder(0.065, 0.065, 1.84, 10), { y: WY, z: WZF, rz: Math.PI / 2 });
      add(g, STEEL, kit.cylinder(0.085, 0.085, 1.84, 10), { y: WY, z: WZR, rz: Math.PI / 2 });
      add(g, STEEL, kit.cylinder(0.17, 0.17, 0.30, 12), { y: WY, z: WZR, rz: Math.PI / 2 }); // differential on the rear axle
      for (const sx of [-1, 1]) for (const z of [WZF, WZR]) add(g, STEEL, B(0.17, 0.12, 0.20, 0.02), { x: sx * 0.48, y: 0.52, z }); // perches y 0.46..0.58
      // ladder frame: 2 longitudinal rails (y 0.485..0.645) resting ON the axles + 6 cross members
      for (const x of [-0.48, 0.48]) add(g, STEEL, B(0.10, 0.16, 5.58, 0.02), { x, y: FRAME_Y, z: -0.01 }); // z −2.80..2.78
      for (const z of [2.62, WZF, 0.55, -0.55, WZR, -2.62]) add(g, STEEL, B(1.06, 0.10, 0.12, 0.015), { y: FRAME_Y, z });
      // bumpers bolted onto the rail ends
      add(g, STEEL, B(1.96, 0.16, 0.14, 0.03), { y: 0.565, z: 2.84 });    // front z 2.77..2.91
      add(g, STEEL, B(1.96, 0.14, 0.13, 0.03), { y: 0.565, z: -2.855 });  // rear  z −2.92..−2.79
      // steel deck plate closing the cab-to-bed gap (same 0.615 underside plane)
      add(g, STEEL, B(1.84, 0.07, 1.02, 0.02), { y: 0.65, z: 0.60 });     // y 0.615..0.685, z 0.09..1.11
      // ——— cab (rounded shell) + hood, bottoms 0.615 nested 3 cm into the frame + glass + mirrors + wheel-arch flares ———
      add(g, NAVY, R(1.94, 1.33, 1.62, 0.075, 2), { y: BODY_BOT + 0.665, z: 1.86 }); // y 0.615..1.945, z 1.05..2.67
      add(g, NAVY, R(1.90, 0.62, 0.86, 0.05, 2), { y: BODY_BOT + 0.31, z: 2.43 });    // hood y 0.615..1.235, z 2.00..2.86
      add(g, 'glass_window', B(1.5, 0.50, 0.03, 0.01), { y: 1.73, z: 2.655, rx: -0.22 }); // windshield
      for (const sx of [-1, 1]) {
        add(g, 'glass_window', B(0.03, 0.44, 0.98, 0.01), { x: sx * 0.965, y: 1.70, z: 1.92 }); // side windows
        add(g, STEEL, kit.strut([sx * 0.94, 1.52, 2.42], [sx * 1.16, 1.56, 2.36], 0.016, 5), { bake: false, material: wmat(STEEL) });
        add(g, STEEL, B(0.10, 0.16, 0.04, 0.01), { x: sx * 1.18, y: 1.57, z: 2.35 }); // mirrors
        add(g, GREY, kit.cylinder(0.09, 0.09, 0.04, 12), { x: sx * 0.66, y: 1.10, z: 2.85, rx: Math.PI / 2 }); // headlight
        // front wheel-arch flare welded into the cab flank: top plate + raked front/rear lips wrapping the tyre
        add(g, NAVY, B(0.34, 0.07, 1.06, 0.02), { x: sx * 0.985, y: 1.00, z: WZF });          // y 0.965..1.035, z 1.25..2.31
        add(g, NAVY, B(0.34, 0.07, 0.46, 0.02), { x: sx * 0.985, y: 0.85, z: 2.47, rx: 0.77 });  // front lip down to bumper
        add(g, NAVY, B(0.34, 0.07, 0.34, 0.02), { x: sx * 0.985, y: 0.86, z: 1.12, rx: -0.72 }); // rear lip into cab lower flank
        // rear wheel-arch flare welded onto the bed side wall
        add(g, NAVY, B(0.34, 0.07, 1.06, 0.02), { x: sx * 1.02, y: 1.00, z: WZR });           // y 0.965..1.035, z −2.25..−1.19
        add(g, NAVY, B(0.34, 0.07, 0.40, 0.02), { x: sx * 1.02, y: 0.87, z: -1.08, rx: 0.72 });  // front lip
        add(g, NAVY, B(0.34, 0.07, 0.40, 0.02), { x: sx * 1.02, y: 0.87, z: -2.36, rx: -0.72 }); // rear lip
      }
      for (let i = 0; i < 4; i++) add(g, STEEL, B(0.9, 0.03, 0.02, 0.006), { y: 0.83 + i * 0.065, z: 2.862, castShadow: false }); // grille slats
      // ——— cargo bed: solid walls + headboard + tailgate + steel top caps; floor nested 3 cm into the frame ———
      add(g, NAVY, B(2.10, 0.10, 1.95, 0.025), { y: BODY_BOT + 0.05, z: -0.88 });            // floor y 0.615..0.715
      for (const sx of [-1, 1]) add(g, NAVY, B(0.09, 0.90, 1.95, 0.02), { x: sx * 1.005, y: 1.15, z: -0.88 }); // side walls y 0.70..1.60
      add(g, NAVY, B(2.10, 0.90, 0.09, 0.02), { y: 1.15, z: 0.05 });                         // headboard z 0.005..0.095
      add(g, NAVY, B(2.10, 0.90, 0.09, 0.02), { y: 1.15, z: -1.81 });                        // tailgate z −1.855..−1.765
      for (const sx of [-1, 1]) add(g, STEEL, B(0.11, 0.05, 1.97, 0.012), { x: sx * 1.005, y: 1.62, z: -0.88 }); // side top rails
      add(g, STEEL, B(2.12, 0.05, 0.11, 0.012), { y: 1.62, z: -1.81 });                      // tailgate cap
      add(g, STEEL, B(2.12, 0.05, 0.11, 0.012), { y: 1.62, z: 0.05 });                       // headboard cap
      // ——— sturdy roll hoop hugging the bed front top edge: square uprights welded to bed floor + side walls, thick
      //     top cross beam, and one gusset strut per side from the bed wall up into the upright (no thin floating tubes) ———
      add(g, STEEL, B(1.95, 0.11, 0.12, 0.025), { y: 1.69, z: -0.12 });                      // cross beam y 1.635..1.745
      for (const sx of [-1, 1]) {
        add(g, STEEL, B(0.10, 1.02, 0.11, 0.02), { x: sx * 0.925, y: 1.18, z: -0.12 });      // upright y 0.67..1.69 (seated 4.5 cm into floor, touching wall)
        add(g, STEEL, kit.strut([sx * 0.965, 1.18, -0.60], [sx * 0.965, 1.60, -0.17], 0.035, 8), { bake: true }); // gusset wall → upright
      }
      // amber warning light bar: foot embedded 3 cm into the hoop cross beam, light housing seated on the foot
      add(g, STEEL, B(0.5, 0.06, 0.2, 0.015), { y: 1.745, z: -0.12 });                       // base y 1.715..1.775
      add(g, null, kit.roundedBox(0.86, 0.11, 0.2, 0.05), { material: emat('emissive_warn'), bake: false, castShadow: false, y: 1.83, z: -0.12 }); // y 1.775..1.885
      // fuel tank slung under the bed floor (straps tie it into the floor underside) + exhaust run + muffler under the deck
      add(g, GALV, kit.cylinder(0.16, 0.16, 0.8, 12), { x: -0.86, y: 0.53, z: 0.45, rx: Math.PI / 2 });
      for (const z of [0.25, 0.65]) add(g, STEEL, B(0.34, 0.04, 0.05, 0.008), { x: -0.86, y: 0.695, z });
      add(g, STEEL, kit.cylinder(0.04, 0.04, 4.6, 8), { x: 0.62, y: 0.585, z: -0.10, rx: Math.PI / 2 });
      add(g, STEEL, kit.cylinder(0.085, 0.085, 0.50, 10), { x: 0.62, y: 0.56, z: -1.50, rx: Math.PI / 2 });
      // Phase 11b metadata (updated): light bar now rides the solid roll-hoop cross beam at z = −0.12, embedded 3 cm
      g.userData.roofLight = { x: 0, z: -0.12, strutZ: -0.12, strutY: 1.69, strutTopY: 1.745, baseBottomY: 1.715, baseTopY: 1.775, lightBottomY: 1.775, lightTopY: 1.885, overlap: 0.03 };
      // Phase 11c (round 6) assembly metadata — every contact measurable for the verify audit
      g.userData.assembly = {
        tyreR: TYRE_R, wheelY: WY, wheelBottomY: WY - TYRE_R, wheelX: WX, wheelZF: WZF, wheelZR: WZR,
        axleY: WY, axleRF: 0.065, axleRR: 0.085, axleTopF, axleTopR, axleLen: 1.84, axleZ: [WZF, WZR],
        frameY: FRAME_Y, frameBottomY: FRAME_BOT, frameTopY: FRAME_TOP, frameZ: [-2.80, 2.78], frameX: 0.48, crossMembers: 6,
        bodyBottomY: BODY_BOT, bodyNest: FRAME_TOP - BODY_BOT, cabBottomY: BODY_BOT, cabTopY: 1.945, cabZ: [1.05, 2.67], hoodBottomY: BODY_BOT, hoodTopY: 1.235,
        bedFloorBottomY: BODY_BOT, bedFloorTopY: 0.715, bedWallBottomY: 0.70, bedWallTopY: 1.60, bedCapTopY: 1.645, headboardZ: 0.05, tailgateZ: -1.81, gapDeckZ: [0.09, 1.11], gapDeckY: [0.615, 0.685],
        hoopZ: -0.12, hoopUprightBottomY: 0.67, hoopBeamY: [1.635, 1.745], hoopTopY: 1.745, hoopBraces: 2,
        lightZ: -0.12, lightBaseBottomY: 1.715, lightBaseTopY: 1.775, lightBottomY: 1.775, lightTopY: 1.885,
        gaps: { wheelToAxle: +(WY - 0.085 - TYRE_R * 0).toFixed(3), frameToBody: +(BODY_BOT - FRAME_TOP).toFixed(3) },
      };
      g.userData.aabbs = [[-1.08, 0, 0.95, 1.08, 1.945, 2.92], [-1.08, 0, -2.92, 1.08, 1.645, 0.95], [-0.5, 1.645, -0.26, 0.5, 1.89, 0.02]];
    },

    extraction_skiff(g) {
      // hull loft along Z (bow at +Z): rings defined as { y: -zStation, pts: [[x, height], ...] } then rotX(-90deg)
      const st = 9;
      const rings = [];
      for (let i = 0; i < st; i++) {
        const t = i / (st - 1);
        const zStation = -3.55 + t * 6.9;
        const bow = t > 0.72 ? 1 - ((t - 0.72) / 0.28) * 0.72 : 1;
        const w = 1.18 * bow;
        const flat = t > 0.72 ? 1 - ((t - 0.72) / 0.28) * 0.45 : 1;
        // pts: [x, height]; closed loop: keel -> chine -> gunwale -> deck edge -> across -> other side
        rings.push({
          y: -zStation,
          pts: [
            [0.0, 0.04], [w * 0.5, 0.1], [w, 0.4 * flat], [w, 0.58], [w * 0.8, 0.64],
            [-w * 0.8, 0.64], [-w, 0.58], [-w, 0.4 * flat], [-w * 0.5, 0.1],
          ],
        });
      }
      // rings run bow->stern in Y ascending (loft needs ascending rings; otherwise the hull would be inside-out)
      let hull = kit.loft(rings.slice().reverse(), { capStart: true, capEnd: true });
      hull.applyMatrix4(new T.Matrix4().makeRotationX(-Math.PI / 2));
      add(g, NAVY, hull, { bake: true });
      // inflatable collar (closed tube around outline at y ~0.62)
      const collarPts = [];
      const outline = 16;
      for (let i = 0; i < outline; i++) {
        const t = i / outline;
        const ang = t * Math.PI * 2;
        const z = Math.sin(ang) * 3.5;
        const bowF = Math.sin(ang) > 0.3 ? 1 - Math.pow((Math.sin(ang) - 0.3) / 0.7, 1.6) * 0.58 : 1;
        const x = Math.cos(ang) * 1.44 * bowF;
        collarPts.push([x, 0.66, z]);
      }
      add(g, ORANGE, kit.tube(collarPts, 0.21, { radial: 10, tubular: 56, closed: true }), { bake: true });
      // deck plate + console + windscreen + wheel + bench + bow rail
      add(g, DECK, B(1.9, 0.04, 5.6, 0.012), { y: 0.5, z: -0.25 });
      add(g, GREY, R(0.72, 0.56, 0.46, 0.05, 2), { y: 0.8, z: 0.75 });
      add(g, 'glass_window', B(0.66, 0.34, 0.025, 0.008), { y: 1.16, z: 0.95, rx: -0.4 });
      add(g, 'rubber_grip', kit.torus(0.15, 0.022, 6, 16), { y: 1.02, z: 0.62, rx: -0.5 });
      add(g, 'polymer_black', B(0.62, 0.3, 0.45, 0.06), { y: 0.68, z: -1.25 });
      add(g, 'polymer_black', B(0.62, 0.42, 0.1, 0.04), { y: 0.9, z: -1.47, rx: 0.15 });
      // bow rail
      add(g, GALV, kit.tube([[-0.7, 0.68, 2.2], [-0.55, 0.92, 2.9], [0, 1.0, 3.3], [0.55, 0.92, 2.9], [0.7, 0.68, 2.2]], 0.024, { radial: 6, tubular: 20 }), { bake: true });
      // twin outboards at stern
      for (const sx of [-0.34, 0.34]) {
        add(g, 'polymer_black', B(0.36, 0.5, 0.3, 0.04), { x: sx, y: 0.82, z: -3.72 });
        add(g, GREY, B(0.14, 0.5, 0.1, 0.02), { x: sx, y: 0.42, z: -3.78 });
        add(g, STEEL, kit.cylinder(0.11, 0.11, 0.05, 10), { x: sx, y: 0.14, z: -3.8, rx: Math.PI / 2 });
      }
      // stern arch + antenna
      add(g, GALV, kit.tube([[-0.8, 0.62, -2.6], [-0.75, 1.5, -2.75], [0, 1.78, -2.85], [0.75, 1.5, -2.75], [0.8, 0.62, -2.6]], 0.032, { radial: 6, tubular: 24 }), { bake: true });
      add(g, STEEL, kit.cylinder(0.012, 0.008, 0.9, 5), { y: 2.1, z: -2.85 });
      add(g, null, kit.cylinder(0.05, 0.05, 0.09, 8), { material: emat('emissive_warn'), bake: false, castShadow: false, y: 1.86, z: -2.85 });
      for (const sx of [-1, 1]) for (const z of [-1.6, 0.9]) add(g, STEEL, B(0.06, 0.08, 0.22, 0.015), { x: sx * 1.42, y: 0.56, z }); // side rails bits
      g.userData.aabbs = [[-1.65, 0, -3.95, 1.65, 1.1, 3.4]]; // elastic hull footprint (level skips collision)
    },

    tarp_stack(g) {
      // draped canvas over a pallet-mounted crate: the hem stays flat on the deck (never lifts), the crown sags
      // toward the edges, and straps are sampled from the SAME deformation so they hug the cloth surface.
      const W = 1.8, H = 0.9, D = 1.2, yBase = 0.0;
      const deform = (p) => {
        const t = Math.max(0, Math.min(1, (p[1] + H / 2) / H)); // 0 hem -> 1 crown
        const tx = Math.abs(p[0]) / (W / 2), tz = Math.abs(p[2]) / (D / 2);
        const taper = 1 - 0.14 * t * t;
        p[0] *= taper; p[2] *= taper;
        const edge = Math.min(1, Math.max(tx, tz));
        // crown sags toward the crate corners (t^2 -> exactly 0 at the hem)
        p[1] -= t * t * (0.07 + 0.07 * edge * edge);
        // soft cloth folds, fading out toward the hem
        p[1] += (0.028 * Math.sin(p[0] * 7.3 + p[2] * 2.1 + 1.1) + 0.034 * Math.sin(p[0] * 3.1 + 1.3) * Math.sin(p[2] * 4.2)) * t * t;
        // hem flare + tiny resting ruffle that only dips downward, so the skirt sits flush on the deck
        const hem = (1 - t) * (1 - t);
        p[0] += Math.sign(p[0]) * (0.012 + 0.018 * Math.sin(p[2] * 6.0 + 0.7)) * hem;
        p[2] += Math.sign(p[2]) * (0.012 + 0.018 * Math.sin(p[0] * 5.5 + 2.1)) * hem;
        p[1] += (Math.sin(p[0] * 9.0 + p[2] * 7.0) * 0.5 - 0.5) * 0.010 * hem;
      };
      const geo = kit.softBox(W, H, D, 8, deform);
      add(g, 'tarp_canvas', geo, { y: yBase + H / 2, bake: true });
      // straps: sampled on the deformed side walls + crown (+16 mm so they lie on the cloth, never through it)
      const surf = (x, y, z) => { const p = [x, y, z]; deform(p); return [p[0], p[1] + yBase + H / 2 + 0.016, p[2]]; };
      for (const x of [-0.45, 0.45]) {
        const pts = [];
        for (const y of [-H / 2 - 0.02, -0.28, -0.1, 0.1, 0.3, H / 2]) pts.push(surf(x, y, D / 2));
        for (const z of [0.34, 0.17, 0, -0.17, -0.34]) pts.push(surf(x, H / 2, z));
        for (const y of [H / 2, 0.3, 0.1, -0.1, -0.28, -H / 2 - 0.02]) pts.push(surf(x, y, -D / 2));
        add(g, NAVY, kit.tube(pts, 0.02, { radial: 5, tubular: 30 }), { bake: true });
      }
      // crate peeking under the tarp hem
      add(g, 'wood_pallet', B(1.52, 0.16, 0.94, 0.02), { y: 0.08 });
      g.userData.aabbs = [[-0.92, 0, -0.62, 0.92, 0.88, 0.62]];
    },

    // ——— Phase 9: yard density / cover kit ———
    container20_open(g, opts = {}) { buildOpenContainer(g, 6.06, opts.bodyMat || 'corr_blue', opts.label || 'serial_a'); },
    container40_open(g, opts = {}) { buildOpenContainer(g, 12.19, opts.bodyMat || 'corr_teal', opts.label || 'serial_b'); },

    forklift(g) {
      const YEL = 'paint_safety_yellow', DK = 'gunmetal_dark';
      add(g, DK, B(2.4, 0.38, 0.95, 0.05), { y: 0.55, x: -0.25 });
      add(g, YEL, B(1.35, 0.78, 1.12, 0.06), { y: 0.96, x: -0.35 });
      add(g, DK, R(0.62, 0.86, 1.14, 0.12, 3), { y: 0.92, x: -1.42 });
      add(g, YEL, B(0.5, 0.5, 1.0, 0.05), { y: 1.02, x: 0.5 });
      for (const sx of [-1.05, 0.42]) for (const sz of [-0.58, 0.58]) {
        add(g, 'polymer_black', kit.cylinder(0.29, 0.29, 0.22, 16), { x: sx, y: 0.29, z: sz, rx: Math.PI / 2 });
        add(g, STEEL, kit.cylinder(0.15, 0.15, 0.24, 12), { x: sx, y: 0.29, z: sz, rx: Math.PI / 2 });
      }
      for (const sx of [-0.92, 0.28]) for (const sz of [-0.5, 0.5]) add(g, DK, B(0.07, 1.0, 0.07, 0.015), { x: sx, y: 1.85, z: sz });
      for (const sz of [-0.5, 0.5]) add(g, DK, B(1.35, 0.07, 0.07, 0.015), { x: -0.32, y: 2.35, z: sz });
      for (const sx of [-0.92, -0.32, 0.28]) add(g, DK, B(0.06, 0.06, 1.04, 0.015), { x: sx, y: 2.35, z: 0 });
      add(g, 'polymer_black', R(0.46, 0.14, 0.46, 0.05, 2), { x: -0.52, y: 1.42, z: 0 });
      add(g, 'polymer_black', R(0.12, 0.46, 0.46, 0.04, 2), { x: -0.78, y: 1.66, z: 0 });
      add(g, DK, kit.cylinder(0.035, 0.04, 0.62, 8), { x: -0.08, y: 1.55, z: 0, rz: 0.5 });
      add(g, 'polymer_black', kit.torus(0.17, 0.028, 8, 18), { x: 0.08, y: 1.86, z: 0, rz: 0.5 + Math.PI / 2 });
      // mast twin channels + cross bars + lift cylinders + chains + carriage + forks
      for (const sz of [-0.4, 0.4]) add(g, DK, B(0.14, 2.3, 0.11, 0.02), { x: 0.82, y: 1.18, z: sz });
      for (const y of [0.25, 1.0, 1.8, 2.28]) add(g, DK, B(0.1, 0.1, 0.86, 0.02), { x: 0.82, y, z: 0 });
      for (const sz of [-0.2, 0.2]) add(g, GALV, kit.cylinder(0.045, 0.045, 1.9, 8), { x: 0.92, y: 1.15, z: sz });
      for (const sz of [-0.32, 0.32]) add(g, GALV, kit.cylinder(0.016, 0.016, 2.0, 6), { x: 0.75, y: 1.25, z: sz });
      add(g, DK, B(0.09, 0.72, 1.02, 0.02), { x: 1.0, y: 0.72 });
      for (const sz of [-0.3, 0.3]) {
        add(g, DK, B(0.16, 0.06, 0.12, 0.015), { x: 1.06, y: 0.42, z: sz });
        add(g, DK, B(1.05, 0.055, 0.12, 0.015), { x: 1.64, y: 0.10, z: sz });
      }
      add(g, null, kit.cylinder(0.05, 0.05, 0.07, 8), { material: emat('emissive_warn'), bake: false, castShadow: false, x: -0.6, y: 2.42, z: 0 });
      g.userData.aabbs = [[-1.78, 0, -0.64, 0.95, 2.4, 0.64], [0.95, 0.3, -0.46, 2.18, 0.5, 0.46]];
    },

    generator_trailer(g) {
      const DK = 'gunmetal_dark', GREY = 'paint_industrial_grey', RED = 'paint_signal_red';
      add(g, DK, B(3.1, 0.16, 0.78, 0.03), { y: 0.62, x: -0.15 });
      for (const sz of [-1, 1]) add(g, DK, B(1.45, 0.1, 0.08, 0.02), { x: 1.95, y: 0.6, z: sz * 0.26, ry: sz * 0.22 });
      add(g, DK, B(0.14, 0.12, 0.42, 0.02), { x: 2.62, y: 0.62 });
      add(g, GALV, kit.cylinder(0.035, 0.035, 0.6, 8), { x: 2.28, y: 0.34, z: 0.3 });
      add(g, 'polymer_black', kit.cylinder(0.09, 0.09, 0.06, 12), { x: 2.28, y: 0.1, z: 0.46, rx: Math.PI / 2 });
      add(g, DK, kit.cylinder(0.05, 0.05, 1.7, 8), { x: -0.25, y: 0.4, rz: Math.PI / 2 });
      for (const sz of [-0.9, 0.9]) {
        add(g, 'polymer_black', kit.cylinder(0.36, 0.36, 0.24, 18), { x: -0.25, y: 0.36, z: sz, rx: Math.PI / 2 });
        add(g, GALV, kit.cylinder(0.17, 0.17, 0.26, 12), { x: -0.25, y: 0.36, z: sz, rx: Math.PI / 2 });
        add(g, DK, B(0.95, 0.07, 0.32, 0.02), { x: -0.25, y: 0.8, z: sz * 0.98 });
      }
      add(g, GREY, R(2.35, 1.3, 1.4, 0.08, 3), { x: 0.0, y: 1.38, z: 0 });
      add(g, RED, B(2.38, 0.16, 1.43, 0.02), { x: 0, y: 1.12, z: 0 });
      for (const sz of [-1, 1]) for (let k = 0; k < 7; k++) add(g, DK, B(1.5, 0.045, 0.03, 0.008), { x: -0.25, y: 1.32 + k * 0.11, z: sz * 0.71 });
      add(g, GREY, B(0.42, 0.42, 0.05, 0.01), { x: 0.85, y: 1.42, z: 0.72 });
      add(g, DK, B(0.3, 0.16, 0.04, 0.01), { x: 0.85, y: 1.5, z: 0.755 });
      add(g, null, new T.BoxGeometry(0.18, 0.05, 0.012), { material: emat('lamp_cool'), bake: false, castShadow: false, x: 0.85, y: 1.58, z: 0.76 });
      add(g, DK, kit.cylinder(0.06, 0.06, 0.78, 10), { x: -0.85, y: 2.28, z: 0.32 });
      add(g, GALV, kit.cylinder(0.085, 0.085, 0.05, 10), { x: -0.85, y: 2.69, z: 0.32 });
      add(g, DK, kit.cylinder(0.05, 0.05, 0.05, 8), { x: 0.55, y: 2.05, z: -0.3 });
      add(g, DK, B(1.7, 0.06, 0.9, 0.02), { x: 0.0, y: 2.06, z: 0 });
      g.userData.aabbs = [[-1.2, 0, -1.02, 1.22, 2.15, 1.02], [1.2, 0.45, -0.5, 2.7, 0.85, 0.5]];
    },

    wood_crate_stack(g) {
      const W = 'wood_weathered', P = 'wood_pallet';
      add(g, P, B(1.5, 0.14, 1.2, 0.02), { y: 0.07 });
      const crate = (x, y, z, w, h, d, ry = 0) => {
        add(g, W, B(w, h, d, 0.03), { x, y: y + h / 2, z, ry });
        for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(g, P, B(0.06, h + 0.02, 0.06, 0.012), { x: x + sx * (w / 2 - 0.03), y: y + h / 2, z: z + sz * (d / 2 - 0.03), ry });
        for (const sz of [-1, 1]) add(g, P, B(w + 0.03, 0.07, 0.045, 0.012), { x, y: y + h - 0.055, z: z + sz * (d / 2 + 0.008), ry });
        for (const sz of [-1, 1]) add(g, P, B(w + 0.03, 0.07, 0.045, 0.012), { x, y: y + 0.055, z: z + sz * (d / 2 + 0.008), ry });
        add(g, P, B(w * 0.92, 0.028, 0.05, 0.01), { x, y: y + h + 0.014, z, ry });
      };
      crate(-0.34, 0.14, -0.25, 0.78, 0.62, 0.64, 0.05);
      crate(0.38, 0.14, -0.26, 0.72, 0.58, 0.62, -0.04);
      crate(0.0, 0.14, 0.36, 0.86, 0.54, 0.54, 0.02);
      crate(-0.22, 0.76, -0.2, 0.62, 0.48, 0.56, 0.12);
      crate(0.32, 0.72, 0.08, 0.52, 0.42, 0.5, -0.2);
      g.userData.aabbs = [[-0.82, 0, -0.66, 0.82, 1.26, 0.66]];
    },

    pallet_stack(g) {
      for (let k = 0; k < 3; k++) {
        const y = k * 0.145;
        for (const z of [-0.42, 0, 0.42]) {
          for (const x of [-0.48, 0, 0.48]) add(g, 'wood_pallet', B(0.14, 0.1, 0.13, 0.01), { x, y: y + 0.07, z });
          add(g, 'wood_pallet', B(1.18, 0.022, 0.14, 0.006), { y: y + 0.133, z });
        }
        for (const z of [-0.43, 0, 0.43]) add(g, 'wood_pallet', B(1.18, 0.022, 0.14, 0.006), { y: y + 0.011, z });
      }
      const y0 = 0.435;
      add(g, 'paint_white', R(1.0, 1.02, 0.86, 0.05, 2), { y: y0 + 0.52 });
      for (const x of [-0.27, 0.27]) {
        add(g, NAVY, B(0.05, 1.05, 0.9, 0.01), { x, y: y0 + 0.52 });
        add(g, NAVY, B(1.03, 0.05, 0.05, 0.01), { x: 0, y: y0 + 0.92, z: 0.435 });
      }
      add(g, 'paint_white', B(0.44, 0.26, 0.012, 0.004), { x: 0, y: y0 + 0.72, z: 0.44 }); // ship label card
      add(g, NAVY, B(0.34, 0.035, 0.016, 0.004), { x: 0, y: y0 + 0.77, z: 0.447 });
      add(g, NAVY, B(0.26, 0.028, 0.016, 0.004), { x: -0.03, y: y0 + 0.68, z: 0.447 });
      g.userData.aabbs = [[-0.61, 0, -0.52, 0.61, 1.48, 0.52]];
    },

    industrial_pipe_elbow(g) {
      const BLUE = 'paint_container_blue', DK = 'gunmetal_dark';
      for (const sz of [-0.72, 0.72]) add(g, DK, B(3.3, 0.16, 0.16, 0.02), { y: 0.08, z: sz });
      for (const x of [-1.35, -0.45, 0.45, 1.35]) add(g, DK, B(0.16, 0.12, 1.8, 0.02), { x, y: 0.16 });
      add(g, 'concrete_block', B(0.5, 0.5, 0.9, 0.03), { x: -1.05, y: 0.45 });
      add(g, 'concrete_block', B(0.5, 0.5, 0.9, 0.03), { x: -0.15, y: 0.45 });
      add(g, BLUE, kit.cylinder(0.31, 0.31, 1.75, 16), { x: -0.62, y: 0.98, rz: Math.PI / 2 });
      for (const x of [-1.47, -0.78, 0.12]) add(g, STEEL, kit.cylinder(0.38, 0.38, 0.07, 16), { x, y: 0.98, rz: Math.PI / 2 });
      add(g, BLUE, new T.SphereGeometry(0.37, 14, 10), { x: 0.42, y: 1.02, z: 0 });
      add(g, BLUE, kit.cylinder(0.33, 0.33, 1.05, 16), { x: 0.42, y: 1.38, z: 0 });
      add(g, STEEL, kit.cylinder(0.40, 0.40, 0.08, 16), { x: 0.42, y: 1.9, z: 0 });
      add(g, STEEL, kit.cylinder(0.39, 0.39, 0.06, 16), { x: 0.42, y: 1.36, z: 0 });
      add(g, BLUE, kit.cylinder(0.13, 0.13, 0.85, 10), { x: 0.42, y: 0.82, z: 0.62, rx: Math.PI / 2 });
      add(g, STEEL, kit.cylinder(0.18, 0.18, 0.05, 10), { x: 0.42, y: 0.82, z: 1.06, rx: Math.PI / 2 });
      add(g, RED, kit.torus(0.16, 0.025, 6, 16), { x: 0.42, y: 0.98, z: 1.1 });
      add(g, STEEL, B(0.12, 0.62, 0.12, 0.02), { x: 0.42, y: 0.47 });
      add(g, DK, B(0.9, 0.06, 0.5, 0.02), { x: -0.62, y: 0.71 }); // clamp saddles
      g.userData.aabbs = [[-1.72, 0, -0.84, 0.0, 0.24, 0.84], [-1.72, 0.35, -0.45, 0.0, 1.65, 0.45], [0.03, 0, -0.5, 0.82, 2.05, 0.5], [0.25, 0.62, 0.5, 0.6, 1.12, 1.28]];
    },

    culvert_stack(g) {
      const CON = 'concrete_block', DKC = 'polymer_black', LEN = 2.3, R = 0.52;
      const pipe = (y, z) => {
        add(g, CON, kit.cylinder(R, R - 0.02, LEN, 18), { y, z, rz: Math.PI / 2 });
        for (const sx of [-1, 1]) add(g, CON, kit.cylinder(R * 0.7, R * 0.7, 0.02, 16), { x: sx * (LEN / 2 + 0.004), y, z, rz: Math.PI / 2, bake: false }); // recessed bore cap reads as concrete
        for (const sx of [-1, 1]) add(g, 'concrete_quay', kit.cylinder(R + 0.03, R + 0.03, 0.07, 18), { x: sx * (LEN / 2 - 0.035), y, z, rz: Math.PI / 2 });
      };
      pipe(R, -1.02); pipe(R, 0); pipe(R, 1.02);
      pipe(R + 0.9, -0.51); pipe(R + 0.9, 0.51);
      for (const sx of [-0.85, 0.85]) for (const z of [-1.02, 0, 1.02]) add(g, 'wood_pallet', B(0.22, 0.14, 0.9, 0.02), { x: sx, y: 0.07, z });
      g.userData.aabbs = [[-LEN / 2, 0, -1.58, LEN / 2, 1.94, 1.58]];
    },

    mobile_light_tower(g) {
      const DK = 'gunmetal_dark', ORG = 'paint_hazard_orange';
      add(g, DK, B(1.7, 0.18, 1.05, 0.03), { y: 0.6, x: -0.1 });
      for (const sz of [-0.62, 0.62]) {
        add(g, 'polymer_black', kit.cylinder(0.34, 0.34, 0.22, 16), { x: -0.25, y: 0.34, z: sz, rx: Math.PI / 2 });
        add(g, GALV, kit.cylinder(0.15, 0.15, 0.24, 12), { x: -0.25, y: 0.34, z: sz, rx: Math.PI / 2 });
      }
      for (const sz of [-1, 1]) add(g, DK, B(1.05, 0.08, 0.07, 0.02), { x: 1.2, y: 0.62, z: sz * 0.26, ry: sz * 0.22 });
      add(g, DK, B(0.12, 0.1, 0.36, 0.02), { x: 1.68, y: 0.62 });
      add(g, GALV, kit.cylinder(0.03, 0.03, 0.58, 8), { x: 1.45, y: 0.33, z: 0.22 });
      add(g, 'polymer_black', kit.cylinder(0.08, 0.08, 0.05, 10), { x: 1.45, y: 0.08, z: 0.37, rx: Math.PI / 2 });
      add(g, ORG, R(0.78, 0.56, 0.72, 0.06, 2), { x: -0.52, y: 1.02 });
      add(g, DK, B(0.6, 0.3, 0.5, 0.04), { x: 0.12, y: 0.94 });
      for (const sx of [-0.7, 0.55]) for (const sz of [-1, 1]) {
        add(g, DK, kit.cylinder(0.045, 0.045, 0.62, 8), { x: sx, y: 0.33, z: sz * 0.82, rx: sz * 0.9 });
        add(g, DK, kit.cylinder(0.13, 0.15, 0.05, 10), { x: sx, y: 0.03, z: sz * 1.08 });
      }
      add(g, DK, kit.cylinder(0.11, 0.12, 2.6, 10), { x: 0.05, y: 1.95 });
      add(g, GALV, kit.cylinder(0.085, 0.095, 2.4, 10), { x: 0.05, y: 4.35 });
      add(g, GALV, kit.cylinder(0.065, 0.075, 2.2, 10), { x: 0.05, y: 6.55 });
      add(g, DK, B(1.9, 0.12, 0.14, 0.03), { x: 0.05, y: 7.75 });
      for (const lx of [-0.85, -0.3, 0.35, 0.9]) {
        add(g, DK, B(0.45, 0.34, 0.28, 0.04), { x: lx, y: 7.95, z: 0.06 });
        add(g, null, new T.BoxGeometry(0.36, 0.24, 0.02), { material: emat('lamp_cool'), bake: false, castShadow: false, x: lx, y: 7.93, z: 0.21 });
      }
      add(g, null, kit.cylinder(0.05, 0.05, 0.08, 8), { material: emat('emissive_warn'), bake: false, castShadow: false, x: 0.05, y: 8.22 });
      g.userData.aabbs = [[-1.1, 0, -0.95, 1.82, 1.5, 0.95], [-0.12, 1.5, -0.16, 0.22, 8.6, 0.16]];
    },

    // ——— Phase 10: reference-grade port clutter + outer-isolation-zone structures ———
    ibc_tote(g) {
      // Phase 11c (round 6): stray X-brace bars + floating top cylinders removed; cage closes cleanly on the 4 corner
      // posts and 4 flush hoops, and the single black filler cap is embedded into the tote top face.
      const GALV = 'steel_galvanized';
      add(g, 'wood_pallet', B(1.16, 0.13, 1.0, 0.02), { y: 0.065 });         // pallet 0..0.13
      add(g, 'paint_white', R(0.96, 0.07, 0.84, 0.03, 2), { y: 0.16 });      // base skid 0.125..0.195
      add(g, 'paint_white', R(0.94, 0.84, 0.82, 0.075, 3), { y: 0.55 });    // tote body 0.13..0.97 (sits on the pallet top)
      // galvanized tubular cage: 4 corner posts seated on the pallet (y 0.13..1.13) + 3 hoops + closed top frame
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(g, GALV, kit.cylinder(0.019, 0.019, 1.00, 6), { x: sx * 0.50, y: 0.63, z: sz * 0.43 });
      const hoopYs = [0.20, 0.61, 1.02, 1.115];
      for (const y of hoopYs) {
        for (const sz of [-1, 1]) add(g, GALV, B(1.038, 0.028, 0.028, 0.006), { y, z: sz * 0.43 }); // x ±0.519 = post outer tangent
        for (const sx of [-1, 1]) add(g, GALV, B(0.028, 0.028, 0.898, 0.006), { x: sx * 0.50, y }); // z ±0.449 = post outer tangent
      }
      // single filler cap: sunk 5.25 cm into the tote top (top 0.97) and standing 2.25 cm proud — no floating parts
      add(g, 'polymer_black', kit.cylinder(0.085, 0.09, 0.075, 14), { y: 0.955, x: 0.22, z: 0.14 }); // 0.9175..0.9925
      addDecal(g, 'hv_warn', 0.5, 0.2, 0, 0.72, 0.416, 0);
      addDecal(g, 'unit07', 0.22, 0.22, -0.22, 0.42, 0.416, 0);
      g.userData.ibc = {
        palletTopY: 0.13, toteBottomY: 0.13, toteTopY: 0.97, capBottomY: 0.9175, capTopY: 0.9925, capEmbed: 0.0525, capProud: 0.0225,
        postBottomY: 0.13, postTopY: 1.13, hoopYs, topFrameY: 1.115, hoopSpanX: [-0.519, 0.519], hoopSpanZ: [-0.449, 0.449], posts: 4, hoops: 4, uprightHoops: 16, strayBars: 0, strayBlocks: 0,
      };
      g.userData.aabbs = [[-0.60, 0, -0.52, 0.60, 1.13, 0.52]];
    },

    sandbag_wall(g) {
      // 5 staggered rows of olive canvas sandbags (4 / 4 / 4 / 4 / 3), soft rounded pillows
      const SB = 'tarp_canvas';
      const bag = (x, y, z, ry, w = 0.56, h = 0.165, d = 0.36) => {
        add(g, SB, R(w, h, d, 0.07, 2), { x, y, z, ry: ry || 0, rz: (x * 7.3 % 1 - 0.5) * 0.06 });
        add(g, 'polymer_black', B(0.07, 0.012, d * 0.82, 0.004), { x: x - w * 0.28, y: y + 0.075, z, ry: ry || 0, castShadow: false });
      };
      for (let row = 0; row < 5; row++) {
        const y = 0.085 + row * 0.165;
        const n = row === 4 ? 3 : 4;
        const off = (row % 2) * 0.14 - 0.21;
        for (let i = 0; i < n; i++) {
          const x = -0.90 + off + i * 0.57 + (row === 4 ? 0.285 : 0);
          const z = ((row + i) % 2 ? 0.035 : -0.035);
          bag(x, y, z, ((i * 37 + row * 53) % 9 - 4) * 0.025);
        }
      }
      g.userData.aabbs = [[-1.26, 0, -0.34, 1.26, 0.90, 0.34]];
    },

    traffic_cone(g) {
      add(g, 'polymer_black', R(0.38, 0.035, 0.38, 0.02, 2), { y: 0.0175 });
      add(g, 'paint_hazard_orange', kit.cylinder(0.045, 0.165, 0.70, 16), { y: 0.385 });
      add(g, 'polymer_black', kit.cylinder(0.036, 0.043, 0.045, 12), { y: 0.745 });
      // two white reflective collar bands hugging the taper
      add(g, 'paint_white', kit.cylinder(0.079, 0.098, 0.105, 16), { y: 0.305 });
      add(g, 'paint_white', kit.cylinder(0.052, 0.065, 0.075, 16), { y: 0.485 });
      g.userData.aabbs = [[-0.19, 0, -0.19, 0.19, 0.74, 0.19]];
    },

    warning_sign(g) {
      const YEL = 'paint_safety_yellow', DK = 'polymer_black';
      // tubular A-frame legs + cross bar
      for (const sx of [-1, 1]) {
        add(g, 'steel_galvanized', kit.strut([sx * 0.30, 0.02, -0.25], [sx * 0.08, 0.94, 0.0], 0.02, 6), { bake: false, material: wmat('steel_galvanized') });
        add(g, 'steel_galvanized', kit.strut([sx * 0.30, 0.02, 0.25], [sx * 0.08, 0.94, 0.0], 0.02, 6), { bake: false, material: wmat('steel_galvanized') });
      }
      add(g, 'steel_galvanized', B(0.62, 0.03, 0.03, 0.008), { y: 0.30, z: -0.13 });
      add(g, 'steel_galvanized', B(0.62, 0.03, 0.03, 0.008), { y: 0.30, z: 0.13 });
      // triangular yellow warning plates facing both directions (slightly leaned)
      const tri = new T.Shape();
      tri.moveTo(-0.34, -0.30); tri.lineTo(0.34, -0.30); tri.lineTo(0.0, 0.31); tri.closePath();
      const hole = new T.Path(); hole.moveTo(-0.23, -0.215); hole.lineTo(0.23, -0.215); hole.lineTo(0.0, 0.205); hole.closePath();
      tri.holes.push(hole);
      for (const sz of [-1, 1]) {
        add(g, YEL, kit.extrude(tri, 0.018, { curveSegments: 1 }), { y: 0.64, z: sz * 0.012, ry: sz > 0 ? 0 : Math.PI, rx: sz * -0.10 });
        add(g, DK, B(0.34, 0.30, 0.016, 0.02), { y: 0.62, z: sz * 0.010, rx: sz * -0.10 });
        // black exclamation mark
        add(g, YEL, B(0.052, 0.17, 0.012, 0.008), { y: 0.655, z: sz * 0.022, rx: sz * -0.10 });
        add(g, YEL, B(0.055, 0.055, 0.012, 0.012), { y: 0.535, z: sz * 0.030, rx: sz * -0.10 });
      }
      g.userData.aabbs = [[-0.36, 0, -0.30, 0.36, 0.98, 0.30]];
    },

    port_office(g) {
      const W = 6.0, H = 2.55, D = 2.45, Y0 = 0.16;
      for (const sx of [-2.2, 2.2]) add(g, STEEL, B(0.18, 0.16, 2.3, 0.02), { x: sx, y: 0.08 });
      add(g, 'corr_grey', R(W, H, D, 0.06, 2), { y: Y0 + H / 2 });
      add(g, 'paint_industrial_grey', B(W + 0.24, 0.12, D + 0.26, 0.03), { y: Y0 + H + 0.06 });
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(g, STEEL, B(0.12, H, 0.12, 0.02), { x: sx * (W / 2 - 0.02), y: Y0 + H / 2, z: sz * (D / 2 - 0.02) });
      // band of lit windows + door on both long sides; dark frames/mullions
      for (const sz of [-1, 1]) {
        const zf = sz * (D / 2 + 0.012);
        for (const wx of [-1.85, -0.2, 1.45]) {
          add(g, 'glass_window', B(1.32, 0.86, 0.035, 0.02), { x: wx, y: Y0 + 1.62, z: zf });
          add(g, null, new T.PlaneGeometry(1.08, 0.62), { material: emat(sz > 0 ? 'lamp_sodium' : 'lamp_cool'), bake: false, castShadow: false, x: wx, y: Y0 + 1.62, z: zf + sz * 0.022, ry: sz > 0 ? 0 : Math.PI });
          add(g, STEEL, B(1.40, 0.055, 0.05, 0.01), { x: wx, y: Y0 + 2.10, z: zf + sz * 0.01 });
          add(g, STEEL, B(1.40, 0.055, 0.05, 0.01), { x: wx, y: Y0 + 1.14, z: zf + sz * 0.01 });
          add(g, STEEL, B(0.045, 0.96, 0.05, 0.01), { x: wx, y: Y0 + 1.62, z: zf + sz * 0.012 });
        }
        add(g, STEEL, B(0.82, 1.95, 0.05, 0.02), { x: 2.55, y: Y0 + 1.02, z: zf + sz * 0.012 });
        add(g, 'paint_signal_red', B(0.62, 1.78, 0.035, 0.015), { x: 2.55, y: Y0 + 1.0, z: zf + sz * 0.03 });
      }
      // side windows
      for (const sx of [-1, 1]) for (const wz of [-0.55, 0.55]) {
        add(g, 'glass_window', B(0.035, 0.8, 0.78, 0.02), { x: sx * (W / 2 + 0.01), y: Y0 + 1.62, z: wz });
        add(g, null, new T.PlaneGeometry(0.6, 0.56), { material: emat('lamp_sodium'), bake: false, castShadow: false, x: sx * (W / 2 + 0.034), y: Y0 + 1.62, z: wz, ry: sx > 0 ? Math.PI / 2 : -Math.PI / 2 });
      }
      // roof AC condenser + vent + comms mast with amber beacon
      add(g, GREY, B(1.25, 0.62, 0.85, 0.04), { x: -1.3, y: Y0 + H + 0.43, z: -0.25 });
      add(g, 'polymer_black', kit.cylinder(0.26, 0.26, 0.04, 16), { x: -1.3, y: Y0 + H + 0.76, z: -0.25, rx: Math.PI / 2 });
      add(g, GALV, kit.cylinder(0.035, 0.045, 2.7, 8), { x: 2.1, y: Y0 + H + 1.4, z: -0.5 });
      add(g, GALV, kit.beam([2.1, Y0 + H + 2.35, -0.5], [2.1, Y0 + H + 2.35, 0.35], 0.04, 0.04));
      add(g, null, kit.roundedBox(0.16, 0.16, 0.16, 0.04), { material: emat('emissive_warn'), bake: false, castShadow: false, x: 2.1, y: Y0 + H + 2.86, z: -0.5 });
      g.userData.aabbs = [[-W / 2 - 0.12, 0, -D / 2 - 0.12, W / 2 + 0.12, Y0 + H + 0.86, D / 2 + 0.12]];
    },

    storage_tank(g, o = {}) {
      const far = !!(o && o.far); // Phase 11d: far-zone (beyond the fence) low-poly variant
      const sg = far ? 12 : 22;
      add(g, 'concrete_wall', kit.cylinder(1.90, 1.96, 0.38, sg), { y: 0.19 });
      add(g, 'paint_industrial_grey', kit.cylinder(1.70, 1.70, 5.0, sg), { y: 2.88 });
      const dome = new T.SphereGeometry(1.70, sg, far ? 5 : 8, 0, Math.PI * 2, 0, Math.PI / 2); dome.scale(1, 0.34, 1);
      add(g, 'paint_industrial_grey', dome, { y: 5.38 });
      if (far) {
        add(g, 'paint_hazard_orange', kit.torus(1.73, 0.075, 5, 14), { y: 3.98, rx: Math.PI / 2 });
        add(g, 'corr_rust', kit.cylinder(0.38, 0.44, 0.55, 8), { y: 6.10 });
        add(g, null, kit.roundedBox(0.2, 0.2, 0.2, 0.05), { material: emat('emissive_warn'), bake: false, castShadow: false, y: 6.52 });
        g.userData.aabbs = [[-1.8, 0, -1.8, 1.8, 6.1, 1.8]];
        return;
      }
      for (const by of [1.1, 3.0, 4.9]) add(g, STEEL, kit.torus(1.72, 0.055, 8, 26), { y: by, rx: Math.PI / 2 });
      add(g, 'paint_hazard_orange', kit.torus(1.73, 0.075, 8, 26), { y: 3.98, rx: Math.PI / 2 });
      add(g, 'corr_rust', kit.cylinder(0.38, 0.44, 0.55, 12), { y: 6.10 });
      add(g, null, kit.roundedBox(0.2, 0.2, 0.2, 0.05), { material: emat('emissive_warn'), bake: false, castShadow: false, y: 6.52 });
      // ladder + safety cage hints on the front side + top vent pipe
      for (const dx of [-0.22, 0.22]) add(g, 'paint_safety_yellow', kit.cylinder(0.03, 0.03, 5.6, 8), { x: dx, y: 3.0, z: 1.84 });
      for (let y = 0.5; y < 5.8; y += 0.42) add(g, GALV, kit.beam([-0.22, y, 1.84], [0.22, y, 1.84], 0.03, 0.03));
      add(g, 'paint_white', B(2.2, 0.65, 0.03, 0.02), { y: 2.2, z: 1.715 });
      addDecal(g, 'hv_warn', 1.4, 0.36, 0, 2.25, 1.735, 0);
      g.userData.aabbs = [[-1.8, 0, -1.8, 1.8, 6.1, 1.8]];
    },

    harbor_lighthouse(g, o = {}) {
      const far = !!(o && o.far); // Phase 11d: far-zone (beyond the fence) low-poly variant
      const sg = far ? 12 : 20;
      add(g, 'concrete_wall', kit.cylinder(1.35, 1.55, 0.6, sg), { y: 0.3 });
      const bands = [[1.05, 0.98, 2.0, 'paint_white'], [0.98, 0.90, 1.9, 'paint_signal_red'], [0.90, 0.83, 1.9, 'paint_white'], [0.83, 0.76, 1.9, 'paint_signal_red'], [0.76, 0.70, 1.6, 'paint_white']];
      let y = 0.6;
      for (const [rb, rt, h, mat] of bands) { add(g, mat, kit.cylinder(rt, rb, h, sg), { y: y + h / 2 }); y += h; }
      add(g, STEEL, kit.cylinder(1.02, 0.95, 0.14, far ? 14 : 24), { y: y + 0.07 });
      if (!far) {
        add(g, 'paint_safety_yellow', kit.torus(0.99, 0.035, 6, 26), { y: y + 1.02, rx: Math.PI / 2 });
        for (let k = 0; k < 10; k++) { const a = k * Math.PI / 5; add(g, 'paint_safety_yellow', kit.cylinder(0.025, 0.025, 1.0, 6), { x: Math.cos(a) * 0.95, y: y + 0.55, z: Math.sin(a) * 0.95 }); }
      }
      // lantern room: dark base ring, glass drum, emissive core, red cap + finial
      add(g, 'polymer_black', kit.cylinder(0.72, 0.76, 0.34, far ? 10 : 16), { y: y + 0.31 });
      add(g, 'glass_window', kit.cylinder(0.66, 0.66, 1.18, far ? 10 : 16), { y: y + 1.07 });
      add(g, null, kit.cylinder(0.34, 0.34, 0.88, far ? 8 : 12), { material: emat('lamp_cool'), bake: false, castShadow: false, y: y + 1.07 });
      if (!far) for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4; add(g, STEEL, B(0.05, 1.22, 0.05, 0.012), { x: Math.cos(a) * 0.69, y: y + 1.07, z: Math.sin(a) * 0.69 }); }
      add(g, 'paint_signal_red', kit.cylinder(0.12, 0.82, 0.62, far ? 10 : 16), { y: y + 1.97 });
      add(g, 'polymer_black', kit.cylinder(0.04, 0.05, 0.75, far ? 5 : 8), { y: y + 2.62 });
      add(g, null, kit.roundedBox(0.16, 0.16, 0.16, 0.04), { material: emat('emissive_warn'), bake: false, castShadow: false, y: y + 3.04 });
      g.userData.aabbs = [[-1.45, 0, -1.45, 1.45, y + 3.1, 1.45]];
    },

    // ——— Phase 11: assembly-hall interior + safe circulation kit ———
    tool_cart(g) {
      const DK = 'gunmetal_dark', REDB = 'paint_signal_red';
      // casters + forks + steel push handle
      for (const sx of [-0.40, 0.40]) for (const sz of [-0.20, 0.20]) {
        add(g, DK, B(0.08, 0.08, 0.05, 0.012), { x: sx, y: 0.14, z: sz * 1.18 });
        add(g, 'polymer_black', kit.cylinder(0.072, 0.072, 0.055, 14), { x: sx, y: 0.072, z: sz, rx: Math.PI / 2 });
        add(g, STEEL, kit.cylinder(0.025, 0.025, 0.06, 8), { x: sx, y: 0.072, z: sz, rx: Math.PI / 2 });
      }
      add(g, DK, B(0.06, 0.06, 0.44, 0.012), { x: -0.40, y: 0.10, z: 0 });
      // red roll-cab body + 5 drawers (steel fronts, recessed pulls) on both long sides
      add(g, REDB, R(0.94, 0.74, 0.48, 0.035, 2), { y: 0.56 });
      add(g, DK, B(0.98, 0.07, 0.52, 0.02), { y: 0.155 });
      add(g, STEEL, B(0.96, 0.05, 0.50, 0.015), { y: 0.935 });
      add(g, 'rubber_grip', B(0.88, 0.028, 0.40, 0.012), { y: 0.972 });
      for (let k = 0; k < 5; k++) {
        const y = 0.255 + k * 0.132;
        for (const sz of [-1, 1]) {
          add(g, DK, B(0.80, 0.105, 0.02, 0.008), { y, z: sz * 0.246 });
          add(g, STEEL, B(0.36, 0.022, 0.03, 0.008), { y: y + 0.022, z: sz * 0.268 });
        }
      }
      // push handle + hanging tools / aerosol can on the top tray
      add(g, GALV, kit.tube([[-0.47, 0.86, -0.20], [-0.60, 0.90, -0.20], [-0.60, 1.13, -0.20], [-0.47, 1.13, -0.20]], 0.022, { radial: 6, tubular: 12 }), { bake: true });
      add(g, GALV, kit.tube([[-0.47, 0.86, 0.20], [-0.60, 0.90, 0.20], [-0.60, 1.13, 0.20], [-0.47, 1.13, 0.20]], 0.022, { radial: 6, tubular: 12 }), { bake: true });
      add(g, 'polymer_black', kit.cylinder(0.024, 0.024, 0.44, 8), { x: -0.58, y: 1.13, z: 0, rx: Math.PI / 2 });
      add(g, 'paint_safety_yellow', B(0.26, 0.10, 0.16, 0.02), { x: 0.16, y: 1.035, z: 0.05 });
      add(g, STEEL, B(0.22, 0.02, 0.03, 0.006), { x: -0.18, y: 1.005, z: -0.04, ry: 0.25 });
      add(g, REDB, kit.cylinder(0.035, 0.035, 0.18, 10), { x: 0.32, y: 1.065, z: -0.10 });
      g.userData.aabbs = [[-0.62, 0, -0.29, 0.50, 1.16, 0.29]];
    },

    mech_assembly_jig(g) {
      const DK = 'gunmetal_dark', ORG = 'paint_hazard_orange', DK2 = 'polymer_black';
      // steel skid + 4 legs + cross-braced assembly table
      for (const sz of [-0.48, 0.48]) add(g, STEEL, B(2.4, 0.12, 0.12, 0.02), { y: 0.06, z: sz });
      for (const sx of [-1.04, 1.04]) for (const sz of [-0.44, 0.44]) {
        add(g, STEEL, B(0.09, 0.80, 0.09, 0.015), { x: sx, y: 0.46, z: sz });
        add(g, STEEL, kit.strut([sx, 0.2, sz], [sx * 0.72, 0.8, sz * 0.4], 0.022, 6), { bake: false, material: wmat(STEEL) });
      }
      add(g, DK, B(2.30, 0.085, 1.02, 0.02), { y: 0.90 });
      add(g, ORG, B(2.32, 0.035, 0.10, 0.01), { y: 0.955, z: 0.47 });
      // ——— half-assembled mechanical hound chassis on service clamps (pure machine frame) ———
      add(g, STEEL, B(0.14, 0.12, 0.82, 0.02), { x: -0.45, y: 1.01, z: 0 });
      add(g, STEEL, B(0.14, 0.12, 0.82, 0.02), { x: 0.25, y: 1.01, z: 0 });
      add(g, DK, R(1.16, 0.30, 0.46, 0.06, 2), { x: -0.12, y: 1.24, z: 0 });
      add(g, DK, B(0.74, 0.07, 0.30, 0.025), { x: -0.10, y: 1.43, z: 0 });
      add(g, 'copper_busbar', kit.cylinder(0.05, 0.05, 0.44, 10), { x: 0.12, y: 1.30, z: 0, rx: Math.PI / 2 });
      add(g, ORG, B(0.16, 0.05, 0.34, 0.012), { x: -0.46, y: 1.40, z: 0 });
      // neck + sensor turret (unmounted, clamped on a post)
      add(g, DK, B(0.24, 0.20, 0.28, 0.04), { x: 0.56, y: 1.30, z: 0, rz: -0.12 });
      add(g, DK, B(0.30, 0.25, 0.36, 0.045), { x: 0.76, y: 1.38, z: 0 });
      add(g, 'glass_window', B(0.035, 0.12, 0.20, 0.012), { x: 0.925, y: 1.40, z: 0 });
      add(g, DK2, kit.cylinder(0.045, 0.055, 0.34, 10), { x: 0.56, y: 1.08, z: 0.25 });
      add(g, 'copper_busbar', kit.cylinder(0.016, 0.016, 0.25, 6), { x: 0.50, y: 1.60, z: -0.1, rz: -0.2 });
      // four folded leg actuators (hips as discs, thighs horizontal, shins resting on the table)
      for (const sx of [-0.53, 0.22]) for (const sz of [-0.27, 0.27]) {
        add(g, STEEL, kit.cylinder(0.095, 0.095, 0.10, 14), { x: sx, y: 1.12, z: sz * 1.22, rx: Math.PI / 2 });
        add(g, ORG, kit.cylinder(0.062, 0.062, 0.105, 12), { x: sx, y: 1.12, z: sz * 1.23, rx: Math.PI / 2 });
        add(g, DK, kit.beam([sx, 1.10, sz * 1.45], [sx + (sx < 0 ? -0.24 : 0.24), 1.04, sz * 1.62], 0.08, 0.10), { bake: true });
        add(g, DK, kit.beam([sx + (sx < 0 ? -0.24 : 0.24), 1.04, sz * 1.62], [sx + (sx < 0 ? -0.12 : 0.12), 0.97, sz * 1.36], 0.06, 0.08), { bake: true });
        add(g, STEEL, kit.cylinder(0.028, 0.028, 0.17, 8), { x: sx + (sx < 0 ? -0.24 : 0.24), y: 1.04, z: sz * 1.62, rx: Math.PI / 2 });
      }
      // ——— drone airframe jig on the right half of the table (armature + 4 rotor motor cans) ———
      add(g, STEEL, kit.cylinder(0.05, 0.05, 0.42, 8), { x: 0.86, y: 1.15, z: 0.0 });
      add(g, ORG, kit.cylinder(0.11, 0.11, 0.035, 14), { x: 0.86, y: 1.36, z: 0 });
      add(g, DK2, R(0.26, 0.09, 0.24, 0.03, 2), { x: 0.86, y: 1.44, z: 0, ry: 0.35 });
      for (const [ax2, az2] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        const ex = 0.86 + ax2 * 0.34, ez = az2 * 0.30;
        add(g, DK, kit.beam([0.86, 1.44, 0], [ex, 1.45, ez], 0.032, 0.036), { bake: true });
        add(g, STEEL, kit.cylinder(0.065, 0.065, 0.055, 12), { x: ex, y: 1.47, z: ez });
        add(g, DK2, kit.cylinder(0.13, 0.13, 0.014, 16), { x: ex, y: 1.505, z: ez });
      }
      // tool board on arm + cable coil + warning strip
      add(g, STEEL, B(0.06, 1.35, 0.06, 0.012), { x: -1.04, y: 1.36, z: -0.36 });
      add(g, DK, B(0.06, 0.60, 0.44, 0.015), { x: -1.04, y: 1.96, z: -0.34 });
      add(g, 'paint_safety_yellow', B(0.09, 0.12, 0.30, 0.01), { x: -1.04, y: 2.0, z: -0.34 });
      g.userData.aabbs = [[-1.2, 0, -0.55, 1.22, 1.58, 0.55], [-1.28, 1.58, -0.62, -0.92, 2.30, -0.02]];
      g.userData.armature = { x: 0.86, y: 1.44, z: 0, hound: [-0.12, 1.24, 0] };
    },

    bollard_guard(g) {
      add(g, 'steel_structural', B(0.46, 0.06, 0.46, 0.02), { y: 0.03 });
      add(g, 'concrete_block', kit.cylinder(0.18, 0.215, 0.82, 16), { y: 0.47 });
      add(g, 'paint_safety_yellow', kit.cylinder(0.193, 0.202, 0.13, 16), { y: 0.66 });
      add(g, 'polymer_black', kit.cylinder(0.205, 0.205, 0.055, 16), { y: 0.885 });
      add(g, 'paint_safety_yellow', kit.cylinder(0.05, 0.05, 0.04, 10), { y: 0.93 });
      for (let k = 0; k < 4; k++) { const a = k * Math.PI / 2 + Math.PI / 4; add(g, 'steel_structural', kit.cylinder(0.028, 0.028, 0.035, 6), { x: Math.cos(a) * 0.18, y: 0.075, z: Math.sin(a) * 0.18 }); }
      g.userData.aabbs = [[-0.23, 0, -0.23, 0.23, 0.95, 0.23]];
    },
  };

  // ——— shared container builder ———
  function buildContainer(g, L, bodyMat, labelId, far = false) {
    const W = 2.44, H = 2.59;
    if (far) {
      // ——— Phase 11d: far-zone (beyond the fence) decorative container — same silhouette, painted material & atlas
      //     decals, but single-skin triangular-wave walls + slab ends instead of double-skin ribs, door gear &
      //     castings: ≈ 800 tris vs 4 910 (35 outer containers: 172k → ~28k tris). Never casts / never mirrored. ———
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(g, bodyMat, B(0.16, H, 0.16, 0.02), { x: sx * (L / 2 - 0.08), y: H / 2 + 0.01, z: sz * (W / 2 - 0.08) });
      for (const sz of [-1, 1]) {
        add(g, bodyMat, B(L, 0.12, 0.12, 0.02), { y: 0.06, z: sz * (W / 2 - 0.06), bake: false });   // bottom rail 0..0.12
        add(g, bodyMat, B(L, 0.12, 0.12, 0.02), { y: H - 0.06, z: sz * (W / 2 - 0.06) });          // top rail 2.47..2.59
      }
      for (const sx of [-1, 1]) for (const y of [0.06, H - 0.06]) add(g, bodyMat, B(0.12, 0.12, W, 0.02), { x: sx * (L / 2 - 0.06), y, bake: y > 1 });
      add(g, bodyMat, B(L - 0.02, 0.05, W - 0.02, 0.015), { y: H - 0.025 });
      add(g, bodyMat, B(L - 0.02, 0.08, W - 0.02, 0.02), { y: 0.055, bake: false });
      const ribs = Math.round((L - 0.3) / 0.28);
      for (const sz of [-1, 1]) add(g, bodyMat, corrugatedWall(L - 0.26, 0.11, H - 0.11, ribs, 0.05, 0.05, sz, true), { z: sz * (W / 2 - 0.065) });
      add(g, bodyMat, corrugatedWall(W - 0.26, 0.11, H - 0.11, Math.round((W - 0.3) / 0.28), 0.045, 0.05, 1, true), { x: -L / 2 + 0.065, ry: Math.PI / 2 });
      add(g, bodyMat, B(0.06, H - 0.22, W - 0.12, 0.012), { x: L / 2 - 0.045, y: H / 2 });
      for (const z of [-0.55, 0, 0.55]) add(g, GALV, kit.cylinder(0.02, 0.02, H - 0.3, 5), { x: L / 2 - 0.005, y: H / 2, z });
      const SIDE_W = 2.4, SIDE_H = 0.50, BRAND_W = 1.7, BRAND_H = 0.335;
      for (const sz of [-1, 1]) {
        addDecal(g, labelId, SIDE_W, SIDE_H, 0.55, 1.62, sz * (W / 2 + 0.005), sz > 0 ? 0 : Math.PI);
        addDecal(g, 'tidegate7', BRAND_W, BRAND_H, -L / 2 + 2.05, 0.90, sz * (W / 2 + 0.005), sz > 0 ? 0 : Math.PI);
      }
      addDecal(g, labelId, 1.5, 0.313, -L / 2 - 0.005, 1.56, 0.0, -Math.PI / 2);
      g.userData.aabbs = [[-L / 2, 0, -W / 2, L / 2, H, W / 2]];
      return;
    }
    // corner posts
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(g, bodyMat, B(0.14, H - 0.1, 0.14, 0.02), { x: sx * (L / 2 - 0.07), y: (H - 0.1) / 2 + 0.05, z: sz * (W / 2 - 0.07) });
    // top & bottom rails
    for (const y of [0.055, H - 0.055]) {
      // Phase 9: bottom rails are kept at full brightness (no dark ground-contact AO) so the container visibly sits on the slab
      const low = y < 0.1;
      for (const sz of [-1, 1]) add(g, bodyMat, B(L - 0.1, 0.11, 0.1, 0.02), { y, z: sz * (W / 2 - 0.06), bake: !low });
      for (const sx of [-1, 1]) add(g, bodyMat, B(0.1, 0.11, W - 0.1, 0.02), { x: sx * (L / 2 - 0.06), y, bake: !low });
    }
    // corrugated side walls (+-Z)
    const ribs = Math.round((L - 0.3) / 0.28);
    for (const sz of [-1, 1]) {
      const wall = corrugatedWall(L - 0.28, 0.1, H - 0.1, ribs, 0.05, 0.06, sz);
      add(g, bodyMat, wall, { y: 0, z: sz * (W / 2 - 0.065), bake: true });
    }
    // roof + floor
    add(g, bodyMat, B(L - 0.06, 0.05, W - 0.06, 0.015), { y: H - 0.03 });
    add(g, 'steel_structural', B(L - 0.2, 0.1, W - 0.2, 0.02), { y: 0.1 });
    // rear end (x = -L/2): corrugated panel across Z (rotate wall 90deg)
    const rear = corrugatedWall(W - 0.26, 0.1, H - 0.1, Math.round((W - 0.3) / 0.28), 0.045, 0.06, 1);
    add(g, bodyMat, rear, { x: -L / 2 + 0.065, ry: Math.PI / 2, bake: true });
    // front end (x = +L/2): double doors + lock rods + handles + hinges
    for (const sz of [-1, 1]) {
      add(g, bodyMat, B(0.06, H - 0.24, W / 2 - 0.1, 0.012), { x: L / 2 - 0.045, y: H / 2, z: sz * (W / 4 - 0.01) });
      for (const dz of [-0.42, 0.42]) {
        add(g, GALV, kit.cylinder(0.017, 0.017, H - 0.3, 6), { x: L / 2 - 0.005, y: H / 2, z: sz * (W / 4) + dz });
        add(g, GALV, B(0.05, 0.035, 0.3, 0.008), { x: L / 2 + 0.01, y: 0.95, z: sz * (W / 4) + dz });
        add(g, STEEL, B(0.05, 0.07, 0.09, 0.008), { x: L / 2 - 0.005, y: 0.72, z: sz * (W / 4) + dz });
        add(g, STEEL, B(0.05, 0.07, 0.09, 0.008), { x: L / 2 - 0.005, y: H - 0.5, z: sz * (W / 4) + dz });
      }
      for (const hy of [0.45, H / 2, H - 0.45]) add(g, STEEL, B(0.05, 0.12, 0.06, 0.01), { x: L / 2 - 0.02, y: hy, z: sz * (W / 2 - 0.1) });
    }
    // corner castings
    for (const sx of [-1, 1]) for (const sy of [0, 1]) for (const sz of [-1, 1]) {
      add(g, STEEL, B(0.2, 0.16, 0.18, 0.02), { x: sx * (L / 2 - 0.09), y: sy ? H - 0.08 : 0.08, z: sz * (W / 2 - 0.09), bake: !!sy });
    }
    // Phase 11: atlas decals strictly inset on the flat corrugated face — ≥ 0.25 m clear of corner posts and the top /
    // bottom rails, and the rear-wall decal fits inside the wall span (W − 0.26 = 2.18 m; 1.5 m + bleed ≤ 1.66 m safe).
    const SIDE_W = 2.4, SIDE_H = 0.50, BRAND_W = 1.7, BRAND_H = 0.335;
    for (const sz of [-1, 1]) {
      addDecal(g, labelId, SIDE_W, SIDE_H, 0.55, 1.62, sz * (W / 2 + 0.005), sz > 0 ? 0 : Math.PI);
      addDecal(g, 'tidegate7', BRAND_W, BRAND_H, -L / 2 + 2.05, 0.90, sz * (W / 2 + 0.005), sz > 0 ? 0 : Math.PI);
    }
    addDecal(g, labelId, 1.5, 0.313, -L / 2 - 0.005, 1.56, 0.0, -Math.PI / 2);
    g.userData.aabbs = [[-L / 2, 0, -W / 2, L / 2, H, W / 2]];
  }

  // ——— Phase 9: pass-through container (both ends open, walkable interior lane, tight wall/roof colliders) ———
  function buildOpenContainer(g, L, bodyMat, labelId) {
    const W = 2.44, H = 2.59;
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(g, bodyMat, B(0.14, H - 0.1, 0.14, 0.02), { x: sx * (L / 2 - 0.07), y: (H - 0.1) / 2 + 0.05, z: sz * (W / 2 - 0.07) });
    for (const y of [0.055, H - 0.055]) for (const sz of [-1, 1]) add(g, bodyMat, B(L - 0.1, 0.11, 0.1, 0.02), { y, z: sz * (W / 2 - 0.06), bake: y > 0.1 });
    const ribs = Math.round((L - 0.3) / 0.28);
    for (const sz of [-1, 1]) {
      const wall = corrugatedWall(L - 0.16, 0.05, H - 0.05, ribs, 0.05, 0.06, sz);
      add(g, bodyMat, wall, { z: sz * (W / 2 - 0.065), bake: true });
    }
    add(g, bodyMat, B(L - 0.06, 0.05, W - 0.06, 0.015), { y: H - 0.03 });
    add(g, 'steel_plate_deck', B(L - 0.14, 0.05, W - 0.24, 0.01), { y: 0.095 });
    add(g, 'steel_structural', B(L - 0.2, 0.09, W - 0.2, 0.02), { y: 0.045 });
    for (const sx of [-1, 1]) {
      add(g, 'steel_structural', B(0.08, 0.14, W - 0.2, 0.02), { x: sx * (L / 2 - 0.04), y: H - 0.1 });
      for (const k of [-1, 0, 1]) add(g, 'steel_structural', B(0.1, 0.1, 0.08, 0.02), { x: sx * (L / 2 - 0.05), y: H - 0.09, z: k * (W / 2 - 0.3) });
      for (const s of [-1, 1]) for (const y2 of [0.08, H - 0.08]) add(g, 'steel_structural', B(0.2, 0.16, 0.18, 0.02), { x: sx * (L / 2 - 0.09), y: y2, z: s * (W / 2 - 0.09) });
      add(g, 'paint_safety_yellow', B(0.07, 0.014, W - 0.32, 0.004), { x: sx * (L / 2 - 0.1), y: 0.126 });
      add(g, 'paint_safety_yellow', B(0.014, 1.95, 0.07, 0.004), { x: sx * (L / 2 - 0.01), y: 1.12, z: -W / 2 + 0.17 });
      add(g, 'paint_safety_yellow', B(0.014, 1.95, 0.07, 0.004), { x: sx * (L / 2 - 0.01), y: 1.12, z: W / 2 - 0.17 });
    }
    // Phase 11: strictly inset side decals (≥ 0.25 m from corner posts / wall top & bottom edges; same safe rects)
    for (const sz of [-1, 1]) {
      addDecal(g, labelId, 2.4, 0.50, 0.55, 1.62, sz * (W / 2 + 0.005), sz > 0 ? 0 : Math.PI);
      addDecal(g, 'tidegate7', 1.7, 0.335, -L / 2 + 2.05, 0.90, sz * (W / 2 + 0.005), sz > 0 ? 0 : Math.PI);
    }
    g.userData.aabbs = [ // disjoint tight boxes (side walls full height, inner roof strip & inner floor plate)
      [-L / 2, 0, -W / 2, L / 2, H, -W / 2 + 0.14],
      [-L / 2, 0, W / 2 - 0.14, L / 2, H, W / 2],
      [-L / 2, H - 0.07, -W / 2 + 0.14, L / 2, H, W / 2 - 0.14],
      [-L / 2 + 0.02, 0, -W / 2 + 0.14, L / 2 - 0.02, 0.12, W / 2 - 0.14],
    ];
  }

  // ————————————————————————————————————————————————————————————
  // Public build(name, opts)
  // ————————————————————————————————————————————————————————————
  function build(name, opts = {}) {
    const b = BUILDERS[name];
    if (!b) throw new Error(`[props] no builder for "${name}"`);
    const g = new T.Group();
    g.name = `Prop_${name}`;
    g.userData.aabbs = [];
    g.userData.propName = name;
    b(g, opts);
    return g;
  }

  // node-only usage guard for imported PROP_SIZES (keeps the table as the source of truth in tooling/verify)
  const names = Object.keys(PROP_SIZES);

  return { stub: false, implemented: true, kit, names, build, sizes: PROP_SIZES };
}

// ————————————————————————————————————————————————————————————
// ?show=props showcase — grouped prop display on the 80×80 test pad + 1.8 m human scale reference
// ————————————————————————————————————————————————————————————
export function showcase(G, inst) {
  const T = G.THREE;
  const R = G.modules.render;
  const scene = R.scene;
  const K = inst.kit;
  const props = inst;
  const stage = new T.Group();
  stage.name = 'PropsShowcase';
  const mat = (n) => G.modules.mats.world(n);

  // 1.8 m human scale reference (stylised mannequin: legs + torso + head)
  const man = new T.Group();
  man.name = 'HumanRef_1.8m';
  const mParts = [
    [K.chamferBox(0.36, 0.5, 0.2, 0.05), 0.25],
    [K.chamferBox(0.42, 1.05, 0.24, 0.08), 0.83],
    [K.roundedBox(0.21, 0.25, 0.22, 0.09, 2), 1.62],
  ];
  mParts.forEach(([geo, y], i) => {
    K.bakeVertexFX(geo, { seed: 900 + i });
    const m = new T.Mesh(geo, mat('paint_white'));
    m.position.y = y;
    m.castShadow = true;
    m.receiveShadow = true;
    man.add(m);
  });
  stage.add(man);

  const order = [
    'container20', 'container40', 'pulse_pylon', 'light_mast', 'utility_truck', 'extraction_skiff', 'transformer_unit',
    'relay_node', 'stair_module', 'generator_unit', 'drone_rack', 'pump_skid', 'pipe_rack', 'capacitor_rack', 'workbench',
    'hv_insulator_post', 'sentry_mount', 'equip_cabinet', 'fence_panel', 'handrail_unit', 'tarp_stack', 'cable_reel',
    'crate_steel_l', 'crate_steel_s', 'jersey_barrier', 'concrete_block', 'barrel_drum', 'gas_cylinder', 'quay_bollard', 'pallet',
  ].sort((a, b) => inst.sizes[b].size[2] - inst.sizes[a].size[2] || inst.sizes[b].size[0] - inst.sizes[a].size[0]);

  const placed = [];
  const dynSpecs = [];
  let cursorX = -16.0;
  let rowZ = -7.0;
  let rowMaxD = 0;
  const ROW_LIMIT = 16.5;
  for (const name of order) {
    const sz = inst.sizes[name].size;
    const w = sz[0], d = sz[2];
    if (cursorX + w > ROW_LIMIT && cursorX > -16.0) {
      cursorX = -16.0;
      rowZ += rowMaxD + 2.6;
      rowMaxD = 0;
    }
    const pg = props.build(name);
    const cx = cursorX + w / 2;
    const cz = rowZ + d / 2;
    pg.position.set(cx, 0, cz);
    stage.add(pg);
    placed.push({ name, x: cx, z: cz });
    const dyn = pg.userData.dynamic || [];
    for (const dsp of dyn) {
      const mesh = dsp.mesh;
      mesh.position.x += cx;
      mesh.position.z += cz;
      mesh.userData.dynKind = dsp.kind;
      scene.add(mesh);
      dynSpecs.push({ mesh, kind: dsp.kind, phase: dsp.phase, index: dsp.index, baseY: mesh.position.y });
    }
    cursorX += w + 1.4;
    rowMaxD = Math.max(rowMaxD, d);
  }
  const lastRowZ = rowZ;
  const midZ = (-7.0 + rowZ + rowMaxD) / 2;
  // human reference beside the front row (left end) — kept as its own named subtree (not merged)
  man.position.set(-13.6, 0, lastRowZ + 0.9);
  placed.push({ name: 'HumanRef_1.8m', x: -13.6, z: man.position.z });
  stage.remove(man);
  scene.add(man);

  // decals (noMerge) are merged by their shared atlas materials -> clear the flag for the merge pass
  stage.traverse((o) => {
    if (o.isMesh && o.material && o.material.userData && o.material.userData.decal) o.userData.noMerge = false;
  });
  const stat = K.mergeStatic(stage, scene);

  const overview = [0.5, 12.5, rowZ + rowMaxD + 7.5, 0.5, 1.2, midZ + 1.0];
  R.setHomeCamera(overview);
  const camPresets = {
    overview,
    front: [-2.0, 2.4, lastRowZ + 6.5, -2.0, 1.0, lastRowZ],
    back: [0.5, 5.0, -15.5, 0.5, 1.4, 0.5],
    side: [21.5, 5.0, midZ, 0.0, 1.2, midZ],
  };
  inst.camPresets = camPresets;
  return {
    cam: overview,
    camPresets,
    placement: placed,
    mergeStats: stat,
    dynamics: dynSpecs,
  };
}
