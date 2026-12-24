// enemies/rig.js — ~30-line rigid-skin rig builder (one bone per vertex, AO baked into vertex colour,
// merged per material slot into shared BufferGeometries) + the three mechanical archetype rigs:
//   wasp   — 0.9 m quadrotor: pod + 4 rotor arms/ducts, 2-axis gimbal, lens eye (weak), nav/telegraph LEDs
//   hound  — 1.35 m quadruped: ~22 bones (body/neck/head/turret/gun/antenna/beacon/core + 4×hip/thigh/shin)
//   sentry — 1.6 m fixed turret: pedestal base + yaw head + pitch gun + thermal vent window (weak)
// No AnimationMixer, no soft skin weights, no runtime geometry mutation: damaged parts just scale bones to ~0.0001.

export function createRig(T) {
  const bones = [];
  const byName = new Map();
  const parts = [];        // { slot, bone, g, color, ao }
  const emParts = [];      // emissive parts: plain meshes parented to a bone Object3D (bone-scale toggled)

  const rig = {
    bone(name, parent, x = 0, y = 0, z = 0) {
      const p = parent ? byName.get(parent) : null;
      const b = { name, parent: p ? p.i : -1, lx: x, ly: y, lz: z, wx: (p ? p.wx : 0) + x, wy: (p ? p.wy : 0) + y, wz: (p ? p.wz : 0) + z, i: bones.length };
      bones.push(b); byName.set(name, b);
      return b;
    },
    /** skinned part: geometry authored in bone-local rest coords → translated to rest position in character space */
    add(slot, boneName, geom, color = [1, 1, 1], ao = 1) {
      const b = byName.get(boneName);
      if (!b) throw new Error('[enemies/rig] unknown bone ' + boneName);
      const g = geom.index ? geom.toNonIndexed() : geom;
      g.translate(b.wx, b.wy, b.wz);
      parts.push({ slot, bone: b.i, g, color, ao });
      return rig;
    },
    /** emissive part: geometry authored around the bone origin; becomes a plain Mesh child of the bone Object3D */
    em(slot, boneName, geom) {
      const b = byName.get(boneName);
      if (!b) throw new Error('[enemies/rig] unknown bone ' + boneName);
      const g = geom.index ? geom.toNonIndexed() : geom;
      emParts.push({ slot, bone: b.i, g });
      return rig;
    },
    /**
     * Pack: merge skinned parts per material slot into shared BufferGeometries.
     * Each vertex: skinIndex = [bone.i, 0, 0, 0], skinWeight = [1, 0, 0, 0]; vertex colour = part colour ×
     * ao × hemisphere (0.70 + 0.30 · (n.y·0.5 + 0.5)).
     */
    pack() {
      const slots = new Map();
      for (const prt of parts) {
        if (!slots.has(prt.slot)) slots.set(prt.slot, []);
        slots.get(prt.slot).push(prt);
      }
      const geos = {};
      const stats = { bones: bones.length, slots: {}, tris: 0 };
      for (const [slot, list] of slots) {
        let n = 0;
        for (const prt of list) n += prt.g.attributes.position.count;
        const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Float32Array(n * 3), uv = new Float32Array(n * 2);
        const si = new Uint16Array(n * 4), sw = new Float32Array(n * 4);
        let o = 0;
        for (const prt of list) {
          const p = prt.g.attributes.position, nn = prt.g.attributes.normal, cnt = p.count;
          pos.set(p.array.subarray(0, cnt * 3), o * 3);
          nor.set(nn.array.subarray(0, cnt * 3), o * 3);
          const [cr, cg, cb] = prt.color;
          for (let i = 0; i < cnt; i++) {
            const ny = nn.getY(i);
            const k = prt.ao * (0.70 + 0.30 * (Math.max(-1, Math.min(1, ny)) * 0.5 + 0.5));
            col[(o + i) * 3] = cr * k; col[(o + i) * 3 + 1] = cg * k; col[(o + i) * 3 + 2] = cb * k;
            uv[(o + i) * 2] = p.getX(i) * 1.7; uv[(o + i) * 2 + 1] = p.getY(i) * 1.7;
            si[(o + i) * 4] = prt.bone; sw[(o + i) * 4] = 1.0;
          }
          o += cnt;
        }
        const g = new T.BufferGeometry();
        g.setAttribute('position', new T.BufferAttribute(pos, 3));
        g.setAttribute('normal', new T.BufferAttribute(nor, 3));
        g.setAttribute('color', new T.BufferAttribute(col, 3));
        g.setAttribute('uv', new T.BufferAttribute(uv, 2));
        g.setAttribute('skinIndex', new T.BufferAttribute(si, 4));
        g.setAttribute('skinWeight', new T.BufferAttribute(sw, 4));
        g.computeBoundingSphere();
        geos[slot] = g;
        stats.slots[slot] = n / 3;
        stats.tris += n / 3;
      }
      const em = {};
      for (const prt of emParts) {
        const g = prt.g;
        if (!g.attributes.uv) {
          const cnt = g.attributes.position.count; const uv = new Float32Array(cnt * 2);
          for (let i = 0; i < cnt; i++) { uv[i * 2] = g.attributes.position.getX(i) * 6; uv[i * 2 + 1] = g.attributes.position.getY(i) * 6; }
          g.setAttribute('uv', new T.BufferAttribute(uv, 2));
        }
        if (!em[prt.slot]) em[prt.slot] = [];
        em[prt.slot].push({ bone: prt.bone, g });
      }
      return { bones: bones.map((b) => ({ name: b.name, parent: b.parent, i: b.i, lx: b.lx, ly: b.ly, lz: b.lz })), geos, em, stats };
    },
  };
  return rig;
}

// ————————————————————————————————————————————————————————————
// geometry helpers (authoring in bone-local rest coordinates)
// ————————————————————————————————————————————————————————————
function makeH(T) {
  const xf = (geo, p = [0, 0, 0], r = [0, 0, 0], s = [1, 1, 1]) => {
    const m = new T.Matrix4().compose(new T.Vector3(p[0], p[1], p[2]), new T.Quaternion().setFromEuler(new T.Euler(r[0], r[1], r[2], 'XYZ')), new T.Vector3(s[0], s[1], s[2]));
    geo.applyMatrix4(m); return geo;
  };
  return {
    xf,
    box: (w, h, d) => new T.BoxGeometry(w, h, d),
    cyl: (rt, rb, h, seg = 10) => new T.CylinderGeometry(rt, rb, h, seg),
    sph: (r, w = 10, h = 8) => new T.SphereGeometry(r, w, h),
    torus: (R, r, rs = 8, ts = 18) => new T.TorusGeometry(R, r, rs, ts),
    oct: (r) => new T.OctahedronGeometry(r, 0),
    cone: (r, h, seg = 8) => new T.ConeGeometry(r, h, seg),
  };
}

// ————————————————————————————————————————————————————————————
// WASP — 0.9 m quadrotor (forward = -Z, up = +Y)
// ————————————————————————————————————————————————————————————
export function buildWaspRig(T) {
  const rig = createRig(T);
  const H = makeH(T);
  const { xf, box, cyl, sph, torus, oct } = H;
  rig.bone('root', null, 0, 0, 0);
  rig.bone('body', 'root', 0, 0, 0);
  // 4 rotor booms: FL/FR/RL/RR at ±0.36 / ±0.36, y +0.085
  const RD = [['rotor_fl', -1, -1], ['rotor_fr', 1, -1], ['rotor_rl', -1, 1], ['rotor_rr', 1, 1]];
  for (const [name, sx, sz] of RD) rig.bone(name, 'body', sx * 0.38, 0.085, sz * 0.38);
  rig.bone('gimbal_yaw', 'body', 0, -0.095, -0.02);
  rig.bone('gimbal_pitch', 'gimbal_yaw', 0, -0.065, 0);
  rig.bone('eye', 'gimbal_pitch', 0, 0, -0.055);      // optical lens ball = weak point (×2.5)
  rig.bone('beacon', 'body', 0, 0.145, 0.16);         // nav LED (warn blink)
  rig.bone('tele', 'body', 0, 0.10, -0.19);           // telegraph LED (hidden unless locking)

  const ARMOR = [0.62, 0.66, 0.72], DARK = [0.42, 0.45, 0.50], ORANGE = [1.0, 0.62, 0.34], STEEL = [0.72, 0.76, 0.82], COPPER = [1.0, 0.72, 0.45];

  // ——— body: central pod + top shell + battery + skid ———
  rig.add('armor', 'body', xf(box(0.34, 0.13, 0.46), [0, 0, 0]), ARMOR);
  rig.add('armor', 'body', xf(oct(0.255), [0, 0.045, 0.02], [0, 0.4, 0], [1.0, 0.62, 1.45]), ARMOR, 0.95);
  rig.add('dark', 'body', xf(box(0.22, 0.07, 0.30), [0, 0.125, 0.06]), DARK);              // battery pack
  rig.add('accent', 'body', xf(box(0.35, 0.035, 0.20), [0, 0.0, -0.14]), ORANGE);           // hazard nose band
  rig.add('dark', 'body', xf(box(0.05, 0.05, 0.52), [0, -0.09, 0.02]), DARK);               // keel
  for (const sx of [-1, 1]) {
    rig.add('steel', 'body', xf(cyl(0.012, 0.012, 0.56, 6), [sx * 0.16, -0.115, 0.0], [Math.PI / 2, 0, 0]), STEEL); // skids
    rig.add('steel', 'body', xf(box(0.03, 0.06, 0.03), [sx * 0.16, -0.09, -0.2]), STEEL);
    rig.add('steel', 'body', xf(box(0.03, 0.06, 0.03), [sx * 0.16, -0.09, 0.2]), STEEL);
  }
  // ——— rotor booms + motor pods + ducts + props (per rotor bone) ———
  let i = 0;
  for (const [name, sx, sz] of RD) {
    const bx = sx * 0.38, bz = sz * 0.38;
    const yaw = Math.atan2(sx, sz); // boom direction
    rig.add('dark', 'body', xf(box(0.055, 0.045, 0.36), [sx * 0.19, 0.055, sz * 0.19], [0, yaw, 0]), DARK, 0.92);
    rig.add('steel', name, xf(cyl(0.048, 0.056, 0.085, 10), [0, -0.005, 0]), STEEL);
    rig.add('steel', name, xf(cyl(0.016, 0.016, 0.06, 6), [0, 0.055, 0]), STEEL);
    rig.add('accent', name, xf(cyl(0.052, 0.052, 0.022, 10), [0, 0.028, 0]), ORANGE);
    // duct ring (spins with the rotor — keeps the ring crisp at any blade angle)
    rig.add('dark', name, xf(torus(0.215, 0.014, 6, 20), [0, 0.058, 0], [Math.PI / 2, 0, 0]), DARK, 0.9);
    // 3-blade prop laid flat inside the duct: span radial in the horizontal disc, 12° pitch about each blade's own span axis
    for (let k = 0; k < 3; k++) {
      const bg = new T.BoxGeometry(0.36, 0.0055, 0.042);
      bg.rotateX(0.21);                              // 12° collective pitch (angle of attack)
      bg.rotateY(k * Math.PI * 2 / 3);               // splay 3 blades radially about the rotor axis (stays in the blade plane)
      bg.translate(0, 0.060, 0);
      rig.add('steel', name, bg, [0.42, 0.45, 0.5], 0.9);
    }
    i++;
  }
  // ——— gimbal: yaw drum, pitch yoke, camera pod ———
  rig.add('steel', 'gimbal_yaw', xf(cyl(0.06, 0.07, 0.045, 12), [0, 0.012, 0]), STEEL);
  rig.add('copper', 'gimbal_yaw', xf(torus(0.062, 0.012, 6, 16), [0, 0.012, 0], [Math.PI / 2, 0, 0]), COPPER);
  for (const sx of [-1, 1]) rig.add('dark', 'gimbal_pitch', xf(box(0.022, 0.075, 0.05), [sx * 0.078, 0.005, 0.02]), DARK);
  rig.add('armor', 'gimbal_pitch', xf(box(0.14, 0.10, 0.13), [0, 0.0, 0.0]), [0.5, 0.52, 0.58]);
  rig.add('steel', 'gimbal_pitch', xf(cyl(0.073, 0.073, 0.02, 14), [0, 0.0, -0.045], [Math.PI / 2, 0, 0]), STEEL);
  // lens ball = weak point: dark glass frame + bright eye core (emissive handled as em slot)
  rig.add('glass', 'eye', sph(0.082, 14, 10), [0.72, 0.85, 1.0], 1.0);
  rig.add('steel', 'eye', xf(cyl(0.02, 0.02, 0.03, 10), [0, 0, -0.075], [Math.PI / 2, 0, 0]), STEEL);
  rig.em('cool', 'eye', sph(0.052, 12, 8));
  rig.em('warn', 'beacon', sph(0.03, 8, 6));
  rig.em('warn', 'tele', sph(0.052, 10, 8));
  return rig.pack();
}

// ————————————————————————————————————————————————————————————
// HOUND — 1.35 m quadruped (forward = -Z). ~22 bones.
// ————————————————————————————————————————————————————————————
export const HOUND_LEGS = [
  { key: 'fl', sx: -1, sz: -1, group: 0 },
  { key: 'fr', sx: 1, sz: -1, group: 1 },
  { key: 'rl', sx: -1, sz: 1, group: 1 },
  { key: 'rr', sx: 1, sz: 1, group: 0 },
];
export const HOUND_IK = { L1: 0.30, L2: 0.347, bodyY: 0.645, hipY: -0.02, hipX: 0.24, hipZF: -0.34, hipZR: 0.30 };

export function buildHoundRig(T) {
  const rig = createRig(T);
  const H = makeH(T);
  const { xf, box, cyl, sph, torus, oct, cone } = H;
  rig.bone('root', null, 0, 0, 0);
  rig.bone('body', 'root', 0, HOUND_IK.bodyY, 0);
  rig.bone('neck', 'body', 0, 0.06, -0.42);
  rig.bone('head', 'neck', 0, 0.02, -0.20);
  rig.bone('turret', 'head', 0, 0.095, -0.06);
  rig.bone('gun', 'turret', 0, 0.005, -0.06);
  rig.bone('antenna', 'body', 0.11, 0.13, 0.34);
  rig.bone('beacon', 'body', -0.10, 0.155, 0.36);
  rig.bone('tele', 'body', 0, 0.185, -0.12);
  rig.bone('core', 'body', 0, 0.165, 0.06);        // back energy core = weak point (×2.0)
  for (const leg of HOUND_LEGS) {
    const lx = leg.sx * HOUND_IK.hipX, lz = leg.sz < 0 ? HOUND_IK.hipZF : HOUND_IK.hipZR;
    rig.bone('hip_' + leg.key, 'body', lx, HOUND_IK.hipY, lz);
    rig.bone('thigh_' + leg.key, 'hip_' + leg.key, 0, 0, 0);
    rig.bone('shin_' + leg.key, 'thigh_' + leg.key, 0, -HOUND_IK.L1, 0);
  }

  const ARMOR = [0.60, 0.64, 0.70], DARK = [0.40, 0.43, 0.48], ORANGE = [1.0, 0.62, 0.34], STEEL = [0.74, 0.78, 0.84], COPPER = [1.0, 0.72, 0.45];

  // ——— body chassis (rest y = 0.66 → geometry local to body bone) ———
  rig.add('armor', 'body', xf(box(0.44, 0.20, 0.86), [0, 0.0, 0.02]), ARMOR);
  rig.add('armor', 'body', xf(box(0.36, 0.09, 0.42), [0, 0.125, -0.14], [0.10, 0, 0]), ARMOR, 0.95);
  rig.add('dark', 'body', xf(box(0.34, 0.16, 0.30), [0, -0.01, 0.42]), DARK);            // rear pack
  rig.add('accent', 'body', xf(box(0.46, 0.055, 0.34), [0, 0.015, -0.24]), ORANGE);       // shoulder stripe
  rig.add('dark', 'body', xf(oct(0.20), [0, -0.06, -0.42], [0, 0.3, 0], [1.0, 0.6, 0.8]), DARK); // chest keel
  for (const sx of [-1, 1]) {
    rig.add('steel', 'body', xf(cyl(0.03, 0.03, 0.86, 8), [sx * 0.235, -0.02, 0.02], [Math.PI / 2, 0, 0]), STEEL); // side rails
    rig.add('steel', 'body', xf(cyl(0.045, 0.045, 0.03, 10), [sx * 0.25, -0.02, -0.30], [0, 0, Math.PI / 2]), STEEL);
    rig.add('steel', 'body', xf(cyl(0.045, 0.045, 0.03, 10), [sx * 0.25, -0.02, 0.30], [0, 0, Math.PI / 2]), STEEL);
  }
  // ——— neck + head ———
  rig.add('dark', 'neck', xf(box(0.20, 0.15, 0.26), [0, 0.0, -0.04], [0.3, 0, 0]), DARK);
  rig.add('copper', 'neck', xf(cyl(0.05, 0.05, 0.16, 8), [0, 0.075, -0.02], [0.3, 0, Math.PI / 2]), COPPER);
  rig.add('armor', 'head', xf(box(0.26, 0.16, 0.32), [0, 0, 0.0]), [0.55, 0.58, 0.64]);
  rig.add('accent', 'head', xf(box(0.27, 0.035, 0.20), [0, 0.055, -0.03]), ORANGE);
  rig.add('dark', 'head', xf(box(0.20, 0.045, 0.24), [0, -0.095, -0.05], [-0.22, 0, 0]), DARK);    // jaw
  for (const sx of [-1, 1]) {
    rig.add('steel', 'head', xf(box(0.03, 0.08, 0.05), [sx * 0.14, 0.03, 0.08], [0.3, 0, sx * -0.25]), STEEL); // ears
    rig.add('steel', 'head', xf(cone(0.02, 0.10, 6), [sx * 0.075, -0.12, -0.20], [-1.2, 0, 0]), STEEL);       // fang prongs
  }
  rig.em('cool', 'head', xf(box(0.16, 0.03, 0.015), [0, 0.01, -0.165])); // visor sensor strip
  // ——— turret + gun ———
  rig.add('armor', 'turret', xf(box(0.15, 0.10, 0.19), [0, 0, 0.015]), [0.48, 0.5, 0.56]);
  rig.add('steel', 'gun', xf(cyl(0.024, 0.028, 0.26, 8), [0, 0, -0.12], [Math.PI / 2, 0, 0]), STEEL);
  rig.add('steel', 'gun', xf(cyl(0.034, 0.034, 0.06, 8), [0, 0, -0.245], [Math.PI / 2, 0, 0]), [0.5, 0.52, 0.58]);
  // ——— whip antenna (spring driven) ———
  rig.add('steel', 'antenna', xf(cyl(0.010, 0.014, 0.46, 6), [0, 0.23, 0.0], [0.10, 0, 0]), STEEL);
  rig.add('armor', 'antenna', xf(oct(0.035), [0, 0.47, 0.026], [0, 0, 0], [1, 1.6, 1]), ORANGE);
  // ——— energy core (weak point): copper yoke + glass dome + emissive heart ———
  rig.add('copper', 'core', xf(torus(0.155, 0.035, 8, 18), [0, -0.04, 0], [Math.PI / 2, 0, 0]), COPPER);
  rig.add('copper', 'core', xf(cyl(0.07, 0.10, 0.10, 10), [0, -0.075, 0]), COPPER);
  rig.add('glass', 'core', sph(0.115, 12, 9), [0.8, 0.92, 1.0], 1.0);
  rig.em('pulse', 'core', sph(0.085, 12, 8));
  rig.em('warn', 'beacon', sph(0.03, 8, 6));
  rig.em('warn', 'tele', sph(0.056, 10, 8));
  // ——— legs: hip housing + piston thigh + knee + shin + claw foot ———
  for (const leg of HOUND_LEGS) {
    const hip = 'hip_' + leg.key, thigh = 'thigh_' + leg.key, shin = 'shin_' + leg.key;
    rig.add('steel', hip, xf(cyl(0.085, 0.085, 0.10, 12), [0, 0, 0], [0, 0, Math.PI / 2]), STEEL);
    rig.add('accent', hip, xf(cyl(0.09, 0.09, 0.03, 12), [leg.sx * 0.055, 0, 0], [0, 0, Math.PI / 2]), ORANGE);
    // thigh: twin-bar piston + armour sleeve
    rig.add('armor', thigh, xf(box(0.075, 0.24, 0.10), [0, -0.115, 0]), leg.sz < 0 ? ARMOR : [0.52, 0.55, 0.60]);
    rig.add('steel', thigh, xf(cyl(0.028, 0.028, 0.30, 8), [0, -0.155, 0]), STEEL);
    rig.add('copper', thigh, xf(cyl(0.036, 0.036, 0.05, 8), [0, -0.26, 0]), COPPER);
    // shin: slender strut + knee servo + ankle + claw pad
    rig.add('steel', shin, xf(sph(0.062, 10, 8), [0, 0, 0]), STEEL);
    rig.add('armor', shin, xf(box(0.056, 0.24, 0.07), [0, -0.17, 0.012], [0.16, 0, 0]), [0.46, 0.49, 0.54]);
    rig.add('steel', shin, xf(cyl(0.03, 0.024, 0.10, 8), [0, -0.285, 0.02], [0.16, 0, 0]), STEEL);
    rig.add('dark', shin, xf(cyl(0.075, 0.088, 0.05, 10), [0, -0.322, 0.028]), DARK);       // foot pad
    rig.add('steel', shin, xf(cone(0.026, 0.08, 6), [0, -0.335, -0.055], [-1.25, 0, 0]), STEEL); // front claw
    rig.add('steel', shin, xf(cone(0.024, 0.07, 6), [0, -0.335, 0.105], [1.25, 0, 0]), STEEL);   // rear spur
  }
  return rig.pack();
}

// ————————————————————————————————————————————————————————————
// SENTRY — 1.6 m fixed turret (forward = -Z at rest)
// ————————————————————————————————————————————————————————————
export function buildSentryRig(T) {
  const rig = createRig(T);
  const H = makeH(T);
  const { xf, box, cyl, sph, torus, oct } = H;
  rig.bone('root', null, 0, 0, 0);
  rig.bone('base', 'root', 0, 0, 0);
  rig.bone('yaw', 'base', 0, 0.86, 0);
  rig.bone('pitch', 'yaw', 0, 0.10, -0.02);
  rig.bone('core', 'yaw', 0.255, 0.02, 0.06);      // thermal vent window on the turret's right flank = weak (×2.2)
  rig.bone('tele', 'yaw', 0, 0.26, 0.10);
  rig.bone('beacon', 'yaw', -0.19, 0.24, 0.08);

  const ARMOR = [0.58, 0.62, 0.68], DARK = [0.40, 0.43, 0.48], ORANGE = [1.0, 0.62, 0.34], STEEL = [0.72, 0.76, 0.82], COPPER = [1.0, 0.72, 0.45];

  // ——— pedestal base (fixed) ———
  rig.add('armor', 'base', xf(cyl(0.34, 0.40, 0.24, 14), [0, 0.12, 0]), DARK);
  rig.add('armor', 'base', xf(cyl(0.26, 0.30, 0.46, 12), [0, 0.47, 0]), ARMOR);
  rig.add('steel', 'base', xf(cyl(0.30, 0.30, 0.05, 14), [0, 0.72, 0]), STEEL);
  for (let k = 0; k < 4; k++) {
    const a = k * Math.PI / 2 + Math.PI / 4;
    rig.add('steel', 'base', xf(cyl(0.035, 0.035, 0.08, 6), [Math.cos(a) * 0.33, 0.04, Math.sin(a) * 0.33]), STEEL);
  }
  rig.add('accent', 'base', xf(cyl(0.305, 0.305, 0.045, 12), [0, 0.60, 0]), ORANGE);
  rig.add('dark', 'base', xf(box(0.26, 0.34, 0.20), [0.36, 0.34, 0.12]), DARK);       // ammo / power box
  rig.add('copper', 'base', xf(cyl(0.04, 0.04, 0.34, 8), [0.24, 0.52, 0.10]), COPPER);
  // ——— yaw head (turret housing, rotates around Y) ———
  rig.add('armor', 'yaw', xf(box(0.50, 0.34, 0.52), [0, 0.06, 0.04]), ARMOR);
  rig.add('armor', 'yaw', xf(oct(0.24), [0, 0.16, 0.08], [0, 0.5, 0], [1.1, 0.62, 1.30]), ARMOR, 0.95);
  rig.add('accent', 'yaw', xf(box(0.52, 0.05, 0.30), [0, 0.035, 0.12]), ORANGE);
  rig.add('dark', 'yaw', xf(box(0.36, 0.26, 0.22), [0, 0.04, 0.36]), DARK);           // counterweight bustle
  for (const sx of [-1, 1]) rig.add('steel', 'yaw', xf(box(0.045, 0.30, 0.14), [sx * 0.275, 0.07, -0.06]), STEEL); // yoke arms
  rig.add('steel', 'yaw', xf(cyl(0.20, 0.22, 0.06, 12), [0, -0.075, 0.04]), STEEL);   // slew ring
  // thermal vent window on +X flank (weak spot): copper heat-sink grid in a dark recess
  rig.add('dark', 'core', xf(box(0.045, 0.20, 0.28), [0.0, 0.0, -0.0]), DARK, 0.8);
  for (let k = 0; k < 5; k++) rig.add('copper', 'core', xf(box(0.035, 0.026, 0.24), [0.02, -0.072 + k * 0.036, 0]), COPPER);
  rig.em('warn', 'core', xf(box(0.012, 0.11, 0.04), [0.035, 0.0, 0])); // glowing heat core strip
  // ——— pitch gun (elevation cradle + twin pulse barrels) ———
  rig.add('armor', 'pitch', xf(box(0.30, 0.26, 0.54), [0, 0, -0.10]), [0.5, 0.53, 0.58]);
  rig.add('dark', 'pitch', xf(box(0.22, 0.12, 0.28), [0, -0.13, -0.16]), DARK);
  for (const sx of [-1, 1]) {
    rig.add('steel', 'pitch', xf(cyl(0.032, 0.036, 0.56, 10), [sx * 0.085, -0.01, -0.56], [Math.PI / 2, 0, 0]), STEEL);
    rig.add('steel', 'pitch', xf(cyl(0.045, 0.045, 0.08, 10), [sx * 0.085, -0.01, -0.84], [Math.PI / 2, 0, 0]), [0.46, 0.48, 0.54]);
  }
  rig.add('accent', 'pitch', xf(box(0.24, 0.06, 0.16), [0, 0.145, -0.12]), ORANGE);
  rig.add('glass', 'pitch', xf(sph(0.072, 10, 8), [0.10, 0.125, -0.30]), [0.75, 0.9, 1.0], 1.0); // targeting optic
  rig.em('cool', 'pitch', xf(sph(0.038, 8, 6), [0.10, 0.125, -0.34]));
  rig.em('warn', 'beacon', sph(0.032, 8, 6));
  rig.em('warn', 'tele', sph(0.062, 10, 8));
  return rig.pack();
}

export const RIG_BUILDERS = { wasp: buildWaspRig, hound: buildHoundRig, sentry: buildSentryRig };
