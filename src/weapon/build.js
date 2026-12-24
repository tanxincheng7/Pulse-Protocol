// weapon/build.js — PR-9 "Undertow" pulse carbine procedural model (millimetre-scale industrial geometry)
// + lofted gloved hands. Weapon space: bore axis along -Z (muzzle at -Z), +Y up, +X right, metres.
// Static geometry is merged into 4 material buckets (anodized / steel / polymer / marks-atlas decals).
// 3 independent moving sub-meshes: bolt, magazine (group + marks), chambered round.
// Hands: anatomical knuckle/finger splines lofted with bisecting ring planes at every joint (no skinning);
// the right trigger finger is a separate mesh with baked idle/fire poses blended in the vertex shader.

export function buildWeapon(T, mats, marks) {
  const v3 = (a) => new T.Vector3(a[0], a[1], a[2]);
  const nrm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

  // ————————————————————————————————————————————————————————————
  // geometry helpers
  // ————————————————————————————————————————————————————————————
  function xf(geo, { p = [0, 0, 0], r = [0, 0, 0], s = [1, 1, 1] } = {}) {
    const m = new T.Matrix4().compose(
      new T.Vector3(p[0], p[1], p[2]),
      new T.Quaternion().setFromEuler(new T.Euler(r[0], r[1], r[2], 'XYZ')),
      new T.Vector3(s[0], s[1], s[2])
    );
    geo.applyMatrix4(m);
    return geo;
  }
  function merge(list, withUv = false) {
    const prepped = [];
    let total = 0;
    for (const geo of list) {
      const g = geo.index ? geo.toNonIndexed() : geo;
      if (!g.attributes.normal) g.computeVertexNormals();
      prepped.push(g);
      total += g.attributes.position.count;
    }
    const pos = new Float32Array(total * 3), nor = new Float32Array(total * 3);
    const uv = withUv ? new Float32Array(total * 2) : null;
    let o = 0;
    for (const g of prepped) {
      const n = g.attributes.position.count;
      pos.set(g.attributes.position.array.subarray(0, n * 3), o * 3);
      nor.set(g.attributes.normal.array.subarray(0, n * 3), o * 3);
      if (uv) {
        if (g.attributes.uv) uv.set(g.attributes.uv.array.subarray(0, n * 2), o * 2);
      }
      o += n;
    }
    const out = new T.BufferGeometry();
    out.setAttribute('position', new T.BufferAttribute(pos, 3));
    out.setAttribute('normal', new T.BufferAttribute(nor, 3));
    if (uv) out.setAttribute('uv', new T.BufferAttribute(uv, 2));
    return out;
  }
  function rrect(z0, y0, z1, y1, r) {
    const s = new T.Shape();
    const rr = Math.min(r, (z1 - z0) * 0.5, (y1 - y0) * 0.5);
    s.moveTo(z0 + rr, y0);
    s.lineTo(z1 - rr, y0); s.quadraticCurveTo(z1, y0, z1, y0 + rr);
    s.lineTo(z1, y1 - rr); s.quadraticCurveTo(z1, y1, z1 - rr, y1);
    s.lineTo(z0 + rr, y1); s.quadraticCurveTo(z0, y1, z0, y1 - rr);
    s.lineTo(z0, y0 + rr); s.quadraticCurveTo(z0, y0, z0 + rr, y0);
    return s;
  }
  function stadium(cx, cy, len, wid) {
    const r = wid * 0.5, h = Math.max(1e-5, len * 0.5 - r);
    const p = new T.Path();
    p.absarc(cx + h, cy, r, -Math.PI / 2, Math.PI / 2, false);
    p.absarc(cx - h, cy, r, Math.PI / 2, Math.PI * 1.5, false);
    p.closePath();
    return p;
  }
  function circleHole(cx, cy, r) {
    const p = new T.Path();
    p.absarc(cx, cy, r, 0, Math.PI * 2, false);
    return p;
  }
  function plate(shape, thick, ex, ey, ez, pos, curveSegments = 10, bevel = 0) {
    const geo = bevel > 0
      ? new T.ExtrudeGeometry(shape, { depth: thick, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel * 0.85, bevelSegments: 2, curveSegments })
      : new T.ExtrudeGeometry(shape, { depth: thick, bevelEnabled: false, curveSegments });
    geo.translate(0, 0, -thick / 2);
    const m = new T.Matrix4().makeBasis(new T.Vector3(...ex), new T.Vector3(...ey), new T.Vector3(...ez));
    geo.applyMatrix4(m);
    if (pos) geo.translate(pos[0], pos[1], pos[2]);
    return geo;
  }
  const B = (w, h, d, p, r) => xf(new T.BoxGeometry(w, h, d), { p, r });
  const CYL = (r, len, seg = 12) => new T.CylinderGeometry(r, r, len, seg);
  const alignY = (geo, dir) => { geo.applyQuaternion(new T.Quaternion().setFromUnitVectors(new T.Vector3(0, 1, 0), new T.Vector3(...nrm(dir)))); return geo; };

  // buckets
  const bk = { anod: [], steel: [], polymer: [], marks: [] };
  const rubberParts = []; // ribbed recoil rubber (butt / cheek pad) — its own matte rubber material, outside the 4 static buckets
  const markQuad = (id, w, h, p, r) => {
    const uv = marks.uvOf(id);
    const g = new T.PlaneGeometry(w, h);
    const a = g.attributes.uv;
    for (let i = 0; i < a.count; i++) a.setXY(i, uv.u0 + a.getX(i) * (uv.u1 - uv.u0), uv.v0 + a.getY(i) * (uv.v1 - uv.v0));
    return xf(g, { p, r });
  };

  // ————————————————————————————————————————————————————————————
  // 1. Receiver group (anodized upper/lower, magwell, trigger guard)
  // ————————————————————————————————————————————————————————————
  // upper receiver: z -0.078..0.168, y -0.020..0.030, width 34 mm
  bk.anod.push(plate(rrect(-0.078, -0.020, 0.168, 0.030, 0.006), 0.034, [0, 0, 1], [0, 1, 0], [-1, 0, 0], [0, 0, 0]));
  // lower receiver: z -0.030..0.168, y -0.078..-0.020, width 30 mm
  bk.anod.push(plate(rrect(-0.030, -0.078, 0.168, -0.019, 0.005), 0.030, [0, 0, 1], [0, 1, 0], [-1, 0, 0], [0, 0, 0]));
  // magwell: z -0.038..0.048, y -0.118..-0.070, width 36 mm, flared lip
  bk.anod.push(plate(rrect(-0.038, -0.118, 0.048, -0.070, 0.008), 0.036, [0, 0, 1], [0, 1, 0], [-1, 0, 0], [0, 0, 0]));
  bk.anod.push(plate(rrect(-0.041, -0.122, 0.051, -0.114, 0.004), 0.040, [0, 0, 1], [0, 1, 0], [-1, 0, 0], [0, 0, 0]));
  // trigger guard (bar + front post) + trigger blade (steel)
  bk.anod.push(B(0.014, 0.004, 0.094, [0, -0.098, 0.086]));
  bk.anod.push(B(0.014, 0.024, 0.005, [0, -0.088, 0.041]));
  bk.steel.push(xf(B(0.005, 0.027, 0.005), { p: [0, -0.066, 0.094], r: [-0.28, 0, 0] }));
  // takedown pins + selector (steel discs + lever on the left)
  for (const pz of [-0.012, 0.128]) bk.steel.push(xf(CYL(0.0055, 0.031, 12), { p: [0, -0.034, pz], r: [0, 0, Math.PI / 2] }));
  bk.steel.push(xf(CYL(0.0062, 0.004, 14), { p: [-0.0165, -0.048, 0.072], r: [0, 0, Math.PI / 2] }));
  bk.steel.push(B(0.004, 0.007, 0.022, [-0.018, -0.048, 0.081]));
  bk.steel.push(xf(CYL(0.0055, 0.004, 12), { p: [0.0165, -0.048, 0.072], r: [0, 0, Math.PI / 2] }));
  // bolt catch + mag release (right/left small controls)
  bk.steel.push(B(0.004, 0.016, 0.008, [-0.0162, -0.040, 0.052]));
  bk.steel.push(B(0.004, 0.014, 0.010, [0.0162, -0.052, 0.050]));
  // Phase 9: T-shaped charging handle at the receiver rear-left (guide block + stem + knurled T-latch)
  bk.anod.push(B(0.016, 0.018, 0.022, [-0.020, 0.0225, 0.153]));
  bk.steel.push(B(0.026, 0.007, 0.010, [-0.026, 0.0225, 0.153]));
  bk.steel.push(B(0.010, 0.032, 0.013, [-0.042, 0.0225, 0.153]));
  bk.steel.push(B(0.012, 0.006, 0.016, [-0.042, 0.0225, 0.153]));
  for (const sy of [-1, 1]) bk.anod.push(B(0.011, 0.003, 0.014, [-0.042, 0.0225 + sy * 0.0105, 0.153]));
  // hinged ejection-port dust cover (slightly open) + angled brass deflector behind the port
  bk.steel.push(xf(CYL(0.0024, 0.062, 8), { p: [0.0196, 0.0215, 0.022], r: [Math.PI / 2, 0, 0] }));
  bk.steel.push(xf(B(0.0035, 0.022, 0.060), { p: [0.0232, 0.0115, 0.022], r: [0, 0, 0.38] }));
  bk.steel.push(xf(B(0.0020, 0.004, 0.050), { p: [0.0268, 0.0100, 0.022], r: [0, 0, 0.38] }));
  bk.anod.push(B(0.006, 0.026, 0.030, [0.0190, 0.006, -0.004]));
  bk.anod.push(xf(B(0.008, 0.024, 0.014), { p: [0.0198, 0.006, -0.014], r: [0, -0.42, 0] }));

  // ————————————————————————————————————————————————————————————
  // 2. M-LOK handguard: 4 extruded plates with 32×7 mm stadium cut-outs (2D Shape.holes, no CSG)
  // ————————————————————————————————————————————————————————————
  const HG = { z0: -0.300, z1: -0.060, sideY: 0.024, halfW: 0.019, plateT: 0.004 };
  let mlokSlots = 0;
  const slotZs = [-0.270, -0.220, -0.170, -0.120];
  // side plates (±X): shape in (z, y)
  for (const sx of [-1, 1]) {
    const sh = rrect(HG.z0, -HG.sideY, HG.z1, HG.sideY, 0.011);
    for (const sz of slotZs) { sh.holes.push(stadium(sz, 0.001, 0.032, 0.007)); mlokSlots++; }
    bk.anod.push(plate(sh, HG.plateT, [0, 0, 1], [0, 1, 0], [-1, 0, 0], [sx * 0.021, 0, 0], 8));
    // 1–2 mm recessed screw blanks beside each slot (dark discs)
    for (const sz of slotZs) {
      for (const dz of [-0.0205, 0.0205]) {
        bk.polymer.push(xf(CYL(0.0018, 0.0012, 8), { p: [sx * 0.0228, 0.001, sz + dz], r: [0, 0, Math.PI / 2] }));
      }
    }
  }
  // bottom plate: shape in (z, x), 3 slots
  {
    const sh = rrect(HG.z0, -HG.halfW, HG.z1, HG.halfW, 0.008);
    for (const sz of [-0.250, -0.180, -0.110]) { sh.holes.push(stadium(sz, 0, 0.032, 0.007)); mlokSlots++; }
    bk.anod.push(plate(sh, HG.plateT, [0, 0, 1], [1, 0, 0], [0, 1, 0], [0, -0.025, 0], 8));
    for (const sz of [-0.250, -0.180, -0.110]) for (const dx of [-0.0135, 0.0135]) {
      bk.polymer.push(xf(CYL(0.0018, 0.0012, 8), { p: [dx, -0.0268, sz], r: [Math.PI, 0, 0] }));
    }
  }
  // top plate (solid, under rail)
  bk.anod.push(plate(rrect(HG.z0, -HG.halfW, HG.z1, HG.halfW, 0.008), HG.plateT, [0, 0, 1], [1, 0, 0], [0, 1, 0], [0, 0.025, 0], 8));
  // 4 diagonal corner chamfer bars → octagonal silhouette
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
    bk.anod.push(xf(new T.BoxGeometry(0.009, 0.009, 0.24), { p: [sx * 0.0172, sy * 0.0208, -0.18], r: [0, 0, sx * sy * Math.PI / 4] }));
  }
  // front cap ring (barrel hole) + rear barrel-nut collar ring
  {
    const cap = rrect(-0.024, -0.028, 0.024, 0.028, 0.010); cap.holes.push(circleHole(0, 0, 0.0105));
    bk.anod.push(plate(cap, 0.012, [1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -0.306], 10));
    const nut = rrect(-0.022, -0.026, 0.022, 0.026, 0.009); nut.holes.push(circleHole(0, 0, 0.014));
    bk.anod.push(plate(nut, 0.012, [1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -0.053], 10));
  }

  // ————————————————————————————————————————————————————————————
  // 3. MIL-STD-1913 Picatinny top rail: 21.2 mm wide base, 10.0 mm pitch, 4.9 mm teeth (5.1 mm slots)
  // ————————————————————————————————————————————————————————————
  const RAIL = { width: 0.0212, pitch: 0.0100, toothLen: 0.0049, slot: 0.0051, z0: -0.298, z1: 0.215, teeth: 49 };
  const RAIL_BASE_Z1 = 0.196; // base plate ends just behind the last tooth; the stock collar sits behind the castle nut
  bk.anod.push(B(RAIL.width, 0.004, RAIL_BASE_Z1 - RAIL.z0, [0, 0.029, (RAIL.z0 + RAIL_BASE_Z1) / 2]));
  {
    // Phase 10 precision Picatinny tooth: chamfered dovetail shoulders + central longitudinal relief groove
    const ts = new T.Shape();
    ts.moveTo(-0.0106, 0.0); ts.lineTo(0.0106, 0.0);
    ts.lineTo(0.0097, 0.0020); ts.lineTo(0.0060, 0.0031); ts.lineTo(0.0044, 0.0040);
    ts.lineTo(0.0016, 0.0040); ts.lineTo(0.0010, 0.0028); ts.lineTo(-0.0010, 0.0028);
    ts.lineTo(-0.0016, 0.0040); ts.lineTo(-0.0044, 0.0040);
    ts.lineTo(-0.0060, 0.0031); ts.lineTo(-0.0097, 0.0020); ts.closePath();
    const toothGeo = new T.ExtrudeGeometry(ts, { depth: RAIL.toothLen, bevelEnabled: true, bevelThickness: 0.00035, bevelSize: 0.00035, bevelSegments: 1 });
    toothGeo.translate(0, 0, -RAIL.toothLen / 2);
    for (let i = 0; i < RAIL.teeth; i++) {
      const zc = RAIL.z0 + 0.005 + i * RAIL.pitch;
      if (zc > RAIL.z1 - 0.004) break;
      const g = toothGeo.clone();
      g.translate(0, 0.031, zc);
      bk.anod.push(g);
    }
    toothGeo.dispose();
    // side relief rails + undercut strips along both flanks → machined layered rail silhouette
    for (const sx of [-1, 1]) {
      bk.anod.push(B(0.0016, 0.0032, 0.468, [sx * 0.0105, 0.0328, (RAIL.z0 + RAIL_BASE_Z1) / 2]));
      bk.polymer.push(B(0.0012, 0.0013, 0.440, [sx * 0.0101, 0.0294, (RAIL.z0 + RAIL_BASE_Z1) / 2]));
    }
  }

  // ————————————————————————————————————————————————————————————
  // 4. Optic (Phase 10): heavy octagonal chamfered hood, side turrets, battery cap, rail clamp + locking screws
  // ————————————————————————————————————————————————————————————
  const OPT = { cx: 0, cy: 0.072, cz: -0.045, frameT: 0.024, outerHW: 0.0235, outerHH: 0.0235, inHW: 0.0150, inHH: 0.0150, chamfer: 0.0078 };
  const octShape = (hw, hh, ch, hole = false) => {
    const pts = [
      [-hw + ch, -hh], [hw - ch, -hh], [hw, -hh + ch], [hw, hh - ch],
      [hw - ch, hh], [-hw + ch, hh], [-hw, hh - ch], [-hw, -hh + ch],
    ];
    if (hole) pts.reverse(); // opposite winding for hole
    if (hole) { const p = new T.Path(); p.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) p.lineTo(pts[i][0], pts[i][1]); p.closePath(); return p; }
    const s = new T.Shape(); s.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) s.lineTo(pts[i][0], pts[i][1]); s.closePath(); return s;
  };
  bk.anod.push(B(0.034, 0.018, 0.058, [0, 0.0445, -0.045]));                              // mount base on the rail
  {
    const frame = octShape(OPT.outerHW, OPT.outerHH, OPT.chamfer);
    frame.holes.push(octShape(OPT.inHW, OPT.inHH, 0.0062, true));
    bk.anod.push(plate(frame, OPT.frameT, [1, 0, 0], [0, 1, 0], [0, 0, 1], [0, OPT.cy, OPT.cz], 8));
    // stepped rear hood lip + top/side armor
    const hood = octShape(0.0252, 0.0252, 0.0084); hood.holes.push(octShape(0.0176, 0.0176, 0.0070, true));
    bk.anod.push(plate(hood, 0.006, [1, 0, 0], [0, 1, 0], [0, 0, 1], [0, OPT.cy, OPT.cz + 0.011], 8));
    bk.anod.push(B(0.016, 0.007, 0.030, [0, OPT.cy + OPT.outerHH + 0.0020, OPT.cz]));        // top protective rib
    for (const sx of [-1, 1]) {
      bk.anod.push(B(0.006, 0.022, 0.028, [sx * (OPT.outerHW + 0.002), OPT.cy - 0.001, OPT.cz])); // side armor lug
      bk.steel.push(xf(CYL(0.0034, 0.006, 10), { p: [sx * 0.0215, 0.0395, -0.026], r: [0, 0, Math.PI / 2] })); // base clamp screw
      bk.steel.push(xf(CYL(0.0034, 0.006, 10), { p: [sx * 0.0215, 0.0395, -0.061], r: [0, 0, Math.PI / 2] }));
    }
    bk.anod.push(B(0.038, 0.008, 0.016, [0, 0.0375, -0.0435]));                              // clamp jaw under mount
  }
  bk.anod.push(B(0.030, 0.006, 0.016, [0, 0.0535, -0.045]));                                 // saddle bridge under hood
  // side adjustment turrets: right windage + brightness, top elevation turret, left battery cap (knurled rims)
  bk.steel.push(xf(CYL(0.0078, 0.009, 16), { p: [OPT.outerHW + 0.0075, OPT.cy + 0.001, OPT.cz], r: [0, 0, Math.PI / 2] }));
  bk.polymer.push(xf(CYL(0.0062, 0.004, 12), { p: [OPT.outerHW + 0.0120, OPT.cy + 0.001, OPT.cz], r: [0, 0, Math.PI / 2] }));
  bk.steel.push(xf(CYL(0.0068, 0.008, 16), { p: [OPT.outerHW + 0.0070, OPT.cy - 0.0145, OPT.cz + 0.004], r: [0, 0, Math.PI / 2] }));
  bk.steel.push(xf(CYL(0.0076, 0.009, 16), { p: [0, OPT.cy + OPT.outerHH + 0.0065, OPT.cz], r: [0, 0, 0] }));
  bk.polymer.push(xf(CYL(0.0060, 0.004, 12), { p: [0, OPT.cy + OPT.outerHH + 0.0115, OPT.cz], r: [0, 0, 0] }));
  bk.steel.push(xf(CYL(0.0088, 0.008, 16), { p: [-OPT.outerHW - 0.0065, OPT.cy + 0.001, OPT.cz], r: [0, 0, Math.PI / 2] }));
  bk.steel.push(B(0.007, 0.006, 0.004, [-0.012, 0.0595, -0.052]));                           // LED emitter block inside hood
  // folding front sight (rail clamp base, hinge pin, folded leaf, protective ears)
  bk.anod.push(B(0.024, 0.010, 0.032, [0, 0.0395, -0.276]));
  bk.steel.push(xf(CYL(0.0030, 0.026, 8), { p: [0, 0.0465, -0.287], r: [0, 0, Math.PI / 2] }));
  bk.steel.push(xf(B(0.004, 0.022, 0.024), { p: [0, 0.0505, -0.289], r: [-1.22, 0, 0] }));
  for (const sx of [-1, 1]) bk.anod.push(B(0.004, 0.017, 0.018, [sx * 0.0115, 0.0495, -0.273]));
  // side-rail tactical laser module (PEQ box: clamp, anod housing, 4 steel screws, front emitter lens) — right-front, clear of the support hand
  bk.anod.push(B(0.008, 0.026, 0.074, [0.0255, 0.006, -0.258]));
  bk.anod.push(B(0.024, 0.036, 0.070, [0.0370, 0.006, -0.258]));
  bk.anod.push(B(0.020, 0.012, 0.030, [0.0380, 0.028, -0.258]));
  for (const sy of [-1, 1]) for (const sz of [-0.030, 0.030]) bk.steel.push(xf(CYL(0.0032, 0.006, 8), { p: [0.0495, 0.006 + sy * 0.011, -0.258 + sz], r: [0, 0, Math.PI / 2] }));
  bk.steel.push(xf(CYL(0.0080, 0.008, 14), { p: [0.0375, 0.015, -0.2955], r: [Math.PI / 2, 0, 0] }));
  bk.steel.push(xf(CYL(0.0052, 0.004, 12), { p: [0.0375, 0.015, -0.2995], r: [Math.PI / 2, 0, 0] }));
  bk.steel.push(xf(CYL(0.0046, 0.006, 10), { p: [0.0375, -0.003, -0.2955], r: [Math.PI / 2, 0, 0] }));
  bk.steel.push(xf(CYL(0.0055, 0.007, 12), { p: [0.0375, 0.016, -0.224], r: [Math.PI / 2, 0, 0] }));
  bk.polymer.push(xf(B(0.010, 0.012, 0.010), { p: [0.040, 0.0245, -0.232] })); // mode knob

  // Phase 10: cylindrical tactical weapon light on the LEFT M-LOK rail (weapon space -X), forward of the support hand
  const FLASH = { x: -0.0325, y: 0.0045, z: -0.250, r: 0.0125, len: 0.094, lensZ: -0.3095 };
  {
    // M-LOK clamp block + two steel cross bolts
    bk.anod.push(B(0.010, 0.028, 0.040, [-0.0238, 0.005, FLASH.z + 0.012]));
    bk.anod.push(B(0.014, 0.011, 0.046, [-0.0272, 0.005, FLASH.z + 0.012]));
    for (const dz of [-0.012, 0.012]) bk.steel.push(xf(CYL(0.0034, 0.014, 8), { p: [-0.0250, 0.005, FLASH.z + 0.012 + dz], r: [0, 0, Math.PI / 2] }));
    // main tube (anodized) + knurled grip bands + steel tail cap
    bk.anod.push(xf(CYL(FLASH.r, FLASH.r, FLASH.len, 18), { p: [FLASH.x, FLASH.y, FLASH.z], r: [Math.PI / 2, 0, 0] }));
    for (let i = 0; i < 4; i++) bk.polymer.push(xf(CYL(FLASH.r + 0.0011, FLASH.r + 0.0011, 0.0045, 18), { p: [FLASH.x, FLASH.y, FLASH.z + 0.030 - i * 0.011], r: [Math.PI / 2, 0, 0] }));
    bk.steel.push(xf(CYL(0.0132, 0.0132, 0.014, 18), { p: [FLASH.x, FLASH.y, FLASH.z + 0.052], r: [Math.PI / 2, 0, 0] }));
    bk.polymer.push(xf(CYL(0.0082, 0.0082, 0.005, 14), { p: [FLASH.x, FLASH.y, FLASH.z + 0.0595], r: [Math.PI / 2, 0, 0] }));
    // strike bezel (steel crenellated ring) + recessed glass lens (cool tinted polymer + steel retaining ring)
    bk.steel.push(xf(CYL(0.0152, 0.0142, 0.016, 20), { p: [FLASH.x, FLASH.y, FLASH.lensZ + 0.010], r: [Math.PI / 2, 0, 0] }));
    bk.steel.push(xf(new T.TorusGeometry(0.0138, 0.0018, 8, 20), { p: [FLASH.x, FLASH.y, FLASH.lensZ + 0.0022], r: [0, 0, 0] }));
    bk.polymer.push(xf(CYL(0.0118, 0.0118, 0.004, 20), { p: [FLASH.x, FLASH.y, FLASH.lensZ + 0.0060], r: [Math.PI / 2, 0, 0] }));
    // tail switch ring
    bk.polymer.push(xf(CYL(0.0115, 0.0115, 0.006, 16), { p: [FLASH.x, FLASH.y, FLASH.z - 0.049], r: [Math.PI / 2, 0, 0] }));
  }

  // ————————————————————————————————————————————————————————————
  // 5. Barrel, gas block, muzzle brake (steel, lathe turning rings in shader)
  // ————————————————————————————————————————————————————————————
  bk.steel.push(xf(CYL(0.0085, 0.25, 16), { p: [0, 0, -0.175], r: [Math.PI / 2, 0, 0] }));
  bk.steel.push(xf(CYL(0.0072, 0.11, 14), { p: [0, 0, -0.355], r: [Math.PI / 2, 0, 0] }));
  bk.steel.push(B(0.017, 0.017, 0.022, [0, -0.004, -0.345]));                                // gas block
  bk.steel.push(xf(CYL(0.003, 0.14, 8), { p: [0, 0.010, -0.25], r: [Math.PI / 2, 0, 0] }));  // gas tube
  // chiselled 4-prong slotted flash hider / brake: wrench collar + octagonal body + open prongs + recessed bore
  bk.steel.push(xf(CYL(0.0136, 0.012, 16), { p: [0, 0, -0.404], r: [Math.PI / 2, 0, 0] }));
  bk.steel.push(xf(CYL(0.0152, 0.012, 8), { p: [0, 0, -0.414], r: [Math.PI / 2, Math.PI / 8, 0] }));
  bk.steel.push(xf(CYL(0.0128, 0.006, 16), { p: [0, 0, -0.441], r: [Math.PI / 2, 0, 0] }));
  for (const [a, rad] of [[0, 0.0112], [Math.PI / 2, 0.0112], [Math.PI, 0.0112], [-Math.PI / 2, 0.0112]]) {
    const cx2 = Math.cos(a) * rad, cy2 = Math.sin(a) * rad;
    bk.steel.push(B(0.0065, 0.0065, 0.034, [cx2, cy2, -0.459], [0, 0, a]));
    bk.steel.push(B(0.0095, 0.0045, 0.012, [cx2 * 1.15, cy2 * 1.15, -0.470], [0, 0, a]));
  }
  bk.polymer.push(xf(CYL(0.0058, 0.044, 10), { p: [0, 0, -0.448], r: [Math.PI / 2, 0, 0] })); // dark recessed bore
  for (const sx of [-1, 1]) for (const pz of [-0.424, -0.432]) bk.polymer.push(B(0.003, 0.004, 0.005, [sx * 0.0140, 0.0, pz]));

  // ————————————————————————————————————————————————————————————
  // 6. Polymer furniture: pistol grip (in the tilted grip frame), stock, butt pad, cheek riser
  // ————————————————————————————————————————————————————————————
  const Gc = [0, -0.122, 0.160];
  const gDown = [0, -0.962, 0.273], gFront = [0, -0.273, -0.962], gRight = [1, 0, 0];
  {
    // grip body in the tilted grip frame: shape x → gDown (long axis), shape y → gFront (thickness), extrusion → ±X
    const gripShape = rrect(-0.064, -0.026, 0.066, 0.026, 0.011);
    bk.polymer.push(plate(gripShape, 0.030, gDown, gFront, [1, 0, 0], [Gc[0], Gc[1], Gc[2]], 8));
    // grip base cap (polymer plug at the bottom of the grip)
    const baseC = add(Gc, mul(gDown, 0.070));
    bk.polymer.push(plate(rrect(-0.027, -0.004, 0.027, 0.004, 0.003), 0.032, gFront, gDown, [-1, 0, 0], baseC, 6));
  }
  // stock: buffer tube (only between receiver plate and the stock collar) + castle nut / end plate (steel) +
  // streamlined extruded polymer stock shifted BEHIND the castle nut (front face z = 0.212, bevel 0.2088 > ring 0.207).
  // The tube is fully enclosed by the top cheek spine; the skeleton lightening windows sit ONLY in the solid lower web
  // (top edge y <= -0.016, > 8 mm below the tube bottom -0.0075) so nothing crosses the windows.
  bk.steel.push(xf(CYL(0.0155, 0.086, 14), { p: [0, 0.008, 0.207], r: [Math.PI / 2, 0, 0] }));
  {
    // receiver end plate + castle-nut collar (tight receiver → buffer-tube transition)
    bk.anod.push(xf(B(0.040, 0.050, 0.007), { p: [0, 0.002, 0.1715] }));
    bk.steel.push(xf(CYL(0.0228, 0.024, 12), { p: [0, 0.008, 0.188], r: [Math.PI / 2, 0, 0] }));
    bk.steel.push(xf(CYL(0.0242, 0.007, 12), { p: [0, 0.008, 0.2035], r: [Math.PI / 2, 0, 0] }));
    // stock body: compact, shortened polymer stock shifted rearward (+Z) — front collar z = 0.238 (tube exposed
    // between the castle nut 0.207 and the collar), rounded closed heel at z = 0.430, smooth rising lower brace.
    // No rear-bottom acute toe / protruding spike and no floating lever block: the lower strut is one continuous
    // curve and the adjusting paddle is embedded flush into the underside.
    const st = new T.Shape();
    st.moveTo(0.238, 0.028);                            // front collar top (behind the castle nut)
    st.quadraticCurveTo(0.248, 0.040, 0.266, 0.044);   // rise into the cheek spine
    st.quadraticCurveTo(0.278, 0.045, 0.294, 0.0445);  // cheek crest
    st.lineTo(0.344, 0.040);                            // sloped cheek rest
    st.quadraticCurveTo(0.386, 0.032, 0.408, 0.028);   // butt top
    st.quadraticCurveTo(0.420, 0.026, 0.430, 0.023);
    st.lineTo(0.430, -0.062);                           // butt rear
    st.quadraticCurveTo(0.430, -0.076, 0.414, -0.082);  // rounded heel (no sharp toe)
    st.lineTo(0.376, -0.082);
    st.quadraticCurveTo(0.340, -0.074, 0.302, -0.052);  // smooth rising lower brace
    st.quadraticCurveTo(0.278, -0.040, 0.256, -0.034);
    st.quadraticCurveTo(0.244, -0.031, 0.238, -0.027);
    st.closePath();
    // one skeletonized lightening window, fully inside the solid lower web (> 16 mm web all round, below the tube)
    const t1 = new T.Path(); t1.moveTo(0.270, -0.013); t1.lineTo(0.398, -0.017); t1.lineTo(0.350, -0.050); t1.closePath(); st.holes.push(t1);
    bk.polymer.push(plate(st, 0.032, [0, 0, 1], [0, 1, 0], [-1, 0, 0], [0, 0, 0], 10, 0.0032));
    // adjustment paddle embedded flush into the underside + hinge pin seated against the stock belly
    bk.polymer.push(xf(B(0.016, 0.007, 0.044), { p: [0, -0.0325, 0.270], r: [-0.16, 0, 0] }));
    bk.steel.push(xf(CYL(0.0040, 0.022, 8), { p: [0, -0.0285, 0.252], r: [0, 0, Math.PI / 2] }));
    // Phase 9 stock detail: diagonal strengthening/anti-slip ribs on both flanks, lower-brace rib, vertical butt ribs
    for (const sx of [-1, 1]) {
      const xs = sx * 0.0170;
      bk.polymer.push(xf(B(0.0024, 0.0055, 0.105), { p: [xs, 0.0315, 0.330], r: [-0.115, 0, 0] }));
      bk.polymer.push(xf(B(0.0022, 0.0048, 0.072), { p: [xs, -0.0605, 0.322], r: [-0.52, 0, 0] }));
      bk.polymer.push(B(0.0024, 0.046, 0.0065, [xs, -0.012, 0.253]));
      bk.polymer.push(B(0.0024, 0.058, 0.0065, [xs, -0.022, 0.412]));
      // QD sling socket cup + swivel ring on the butt flank
      bk.steel.push(xf(CYL(0.0082, 0.006, 14), { p: [sx * 0.0182, 0.008, 0.396], r: [0, 0, Math.PI / 2] }));
      bk.steel.push(xf(new T.TorusGeometry(0.0095, 0.0024, 8, 18), { p: [sx * 0.0245, 0.006, 0.396], r: [0, Math.PI / 2, 0] }));
    }
    // cheek-riser split seam + adjustment dial
    bk.polymer.push(B(0.0335, 0.0018, 0.0045, [0, 0.0438, 0.287]));
    bk.steel.push(xf(CYL(0.0062, 0.007, 14), { p: [0.0188, 0.020, 0.262], r: [0, 0, Math.PI / 2] }));
    bk.steel.push(xf(CYL(0.0062, 0.007, 14), { p: [-0.0188, 0.020, 0.262], r: [0, 0, Math.PI / 2] }));
  }
  {
    // ribbed rubber butt pad (proud of the stock rear at z = 0.420) + sloped cheek pad on the cheek rest
    rubberParts.push(plate(rrect(0.426, -0.087, 0.442, 0.026, 0.009), 0.034, [0, 0, 1], [0, 1, 0], [-1, 0, 0], [0, 0, 0], 8, 0.0045));
    const cp = new T.Shape();
    cp.moveTo(0.284, 0.0425); cp.lineTo(0.344, 0.0375); cp.lineTo(0.386, 0.0295);
    cp.lineTo(0.386, 0.0395); cp.lineTo(0.344, 0.0485); cp.lineTo(0.284, 0.0545);
    cp.closePath();
    rubberParts.push(plate(cp, 0.030, [0, 0, 1], [0, 1, 0], [-1, 0, 0], [0, 0, 0], 4, 0.003));
  }
  // angled tactical foregrip under the handguard (saddle clamp + sculpted slanted grip + anti-slip ribs + steel bolts)
  {
    bk.polymer.push(B(0.038, 0.014, 0.108, [0, -0.0345, -0.148]));
    const gs = new T.Shape();
    gs.moveTo(-0.170, -0.040);
    gs.lineTo(-0.132, -0.040);
    gs.quadraticCurveTo(-0.126, -0.060, -0.126, -0.082);
    gs.quadraticCurveTo(-0.120, -0.112, -0.128, -0.128);
    gs.quadraticCurveTo(-0.146, -0.134, -0.160, -0.130);
    gs.quadraticCurveTo(-0.176, -0.112, -0.174, -0.084);
    gs.quadraticCurveTo(-0.176, -0.058, -0.170, -0.040);
    gs.closePath();
    bk.polymer.push(plate(gs, 0.030, [0, 0, 1], [0, 1, 0], [-1, 0, 0], [0, 0, 0], 8, 0.0042));
    // Phase 10: 7 deep horizontal anti-slip ribs wrapping front, back AND both flanks of the grip (dark recessed slots)
    const GRV = [[0, 0.0], [-0.014, 0.0004], [-0.028, 0.0008], [-0.042, 0.0012], [-0.056, 0.0016], [-0.070, 0.0021], [-0.084, 0.0027]];
    for (const [ry, rz2] of GRV) {
      const yy = -0.047 + ry, zcF = -0.173 + rz2, zcR = -0.124 + rz2;
      bk.polymer.push(B(0.0340, 0.0078, 0.0110, [0, yy, zcF]));
      bk.polymer.push(B(0.0340, 0.0078, 0.0110, [0, yy, zcR]));
      for (const sx of [-1, 1]) bk.polymer.push(B(0.0022, 0.0072, 0.038, [sx * 0.0162, yy, (zcF + zcR) / 2 + 0.002]));
    }
    bk.polymer.push(B(0.032, 0.009, 0.042, [0, -0.1335, -0.143])); // grip bottom cap
    bk.steel.push(xf(new T.TorusGeometry(0.0075, 0.0018, 6, 14), { p: [0, -0.128, -0.166], r: [0, Math.PI / 2, 0] })); // lanyard loop
    for (const bz of [-0.186, -0.110]) bk.steel.push(xf(CYL(0.0042, 0.040, 8), { p: [0, -0.0345, bz], r: [0, 0, Math.PI / 2] }));
  }

  // ————————————————————————————————————————————————————————————
  // 7. Canvas2D micro-markings (marks atlas bucket)
  // ————————————————————————————————————————————————————————————
  bk.marks.push(markQuad('port', 0.058, 0.021, [0.0172, 0.006, 0.022], [0, Math.PI / 2, 0]));      // ejection port recess
  bk.marks.push(markQuad('serial', 0.070, 0.029, [0.0172, 0.008, 0.102], [0, Math.PI / 2, 0]));   // receiver right: PR-9 / TG7-07
  bk.marks.push(markQuad('armory', 0.074, 0.028, [-0.0172, 0.013, 0.100], [0, -Math.PI / 2, 0])); // receiver left
  bk.marks.push(markQuad('selector', 0.046, 0.023, [-0.0153, -0.046, 0.112], [0, -Math.PI / 2, 0])); // S / 1 / A
  bk.marks.push(markQuad('optic', 0.040, 0.018, [-0.0241, 0.072, -0.045], [0, -Math.PI / 2, 0])); // optic left etching
  bk.marks.push(markQuad('opticTop', 0.036, 0.012, [0.0241, 0.072, -0.045], [0, Math.PI / 2, 0])); // optic right
  bk.marks.push(markQuad('railT1', 0.026, 0.010, [-0.0234, 0.0180, -0.246], [0, -Math.PI / 2, 0]));
  bk.marks.push(markQuad('railT2', 0.026, 0.010, [-0.0234, 0.0180, -0.096], [0, -Math.PI / 2, 0]));
  bk.marks.push(markQuad('railT1', 0.026, 0.010, [0.0234, 0.0180, -0.246], [0, Math.PI / 2, 0]));
  bk.marks.push(markQuad('railT2', 0.026, 0.010, [0.0234, 0.0180, -0.096], [0, Math.PI / 2, 0]));
  bk.marks.push(markQuad('lightMark', 0.036, 0.008, [-0.0451, 0.0045, -0.246], [0, -Math.PI / 2, 0]));

  // ————————————————————————————————————————————————————————————
  // 8. Moving sub-mesh: bolt (+ chambered round, magazine group built here, parented in index.js)
  // ————————————————————————————————————————————————————————————
  const boltMesh = new T.Mesh(merge([B(0.0035, 0.011, 0.034, [0.0182, 0.006, 0.022])]), mats.steel);
  boltMesh.name = 'PR9_Bolt';
  const chamberAngle = -0.16; // slight camber so the brass reads as a cartridge, not a rod
  const chamberMesh = new T.Mesh(merge([
    xf(new T.CylinderGeometry(0.0046, 0.0042, 0.030, 10), { p: [0, 0, 0], r: [Math.PI / 2, 0, 0] }),
    xf(new T.CylinderGeometry(0.0047, 0.0047, 0.004, 10), { p: [0, 0, -0.017], r: [Math.PI / 2, 0, 0] }),
  ]), mats.brass);
  chamberMesh.name = 'PR9_ChamberedRound';
  chamberMesh.position.set(0.0202, 0.0065, 0.030);
  chamberMesh.rotation.z = chamberAngle;

  // magazine group (polymer body + brass rounds peeking + marks)
  const magGroup = new T.Group();
  magGroup.name = 'PR9_Magazine';
  const magBodyGeo = merge([
    plate(rrect(-0.028, -0.075, 0.028, 0.075, 0.007), 0.024, [0, 0, 1], [0, 1, 0], [-1, 0, 0], [0, 0, 0], 6),
    B(0.028, 0.009, 0.061, [0, -0.079, 0]),                 // base plate
    B(0.010, 0.006, 0.030, [0, 0.077, 0.002]),              // follower / feed lips
    xf(new T.CylinderGeometry(0.0046, 0.0046, 0.024, 8), { p: [0, 0.079, -0.010], r: [0, 0, Math.PI / 2] }),
  ]);
  const magBody = new T.Mesh(magBodyGeo, mats.polymer);
  const magMarks = new T.Mesh(merge([markQuad('mag', 0.042, 0.024, [0.0123, 0.006, 0.0], [0, Math.PI / 2, 0])], true), marks.mat);
  magMarks.renderOrder = 2;
  magGroup.add(magBody, magMarks);
  const MAG_HOME = { pos: [0, -0.190, -0.002], rx: 0.100 };
  magGroup.position.set(...MAG_HOME.pos);
  magGroup.rotation.x = MAG_HOME.rx;

  // ————————————————————————————————————————————————————————————
  // 9. Lofted gloved hands (anatomical spline rings, bisecting planes at every joint)
  // ————————————————————————————————————————————————————————————
  // parallel-transported ring loft along a joint chain
  function buildLimb(joints, radii, sides = 8, opts = {}) {
    const n = joints.length;
    const dirs = [];
    for (let i = 0; i < n - 1; i++) dirs.push(nrm(sub(joints[i + 1], joints[i])));
    const stations = [];
    const hingeNormals = [];
    for (let i = 0; i < n; i++) {
      let nn;
      if (i === 0) nn = dirs[0];
      else if (i === n - 1) nn = dirs[n - 2];
      else {
        // bisecting plane between adjacent segments (slerp 50 %): no self-intersection on bend
        nn = nrm(add(dirs[i - 1], dirs[i]));
      }
      hingeNormals.push(nn);
    }
    // cap before first joint (rounded base tucked into the knuckle ridge — no bulge ring)
    {
      const c = sub(joints[0], mul(dirs[0], radii[0] * 0.40));
      stations.push({ c, n: dirs[0], r: radii[0] * 0.58 });
    }
    for (let i = 0; i < n; i++) {
      stations.push({ c: joints[i], n: hingeNormals[i], r: radii[i] });
      if (i < n - 1) {
        const mid = lerp(joints[i], joints[i + 1], 0.5);
        const rm = (radii[i] + radii[i + 1]) * 0.5 * 0.995; // smooth taper, no sausage swelling at joints
        stations.push({ c: mid, n: dirs[i], r: rm });
      }
    }
    // rounded fingertip
    {
      const c = add(joints[n - 1], mul(dirs[n - 2], radii[n - 1] * 0.38));
      stations.push({ c, n: dirs[n - 2], r: radii[n - 1] * 0.58 });
    }
    return loftStations(stations, sides, opts);
  }

  function loftStations(stations, sides, opts = {}) {
    const S = stations.length;
    const pos = new Float32Array(S * sides * 3);
    // parallel transport frames
    let u = null;
    const hint = opts.hint ? nrm(opts.hint) : [0, 0, 1];
    for (let s = 0; s < S; s++) {
      const st = stations[s];
      const n = nrm(st.n);
      if (!u) {
        u = sub(hint, mul(n, dot(hint, n)));
        if (Math.hypot(u[0], u[1], u[2]) < 1e-4) u = cross(n, [1, 0, 0]);
        u = nrm(u);
      } else {
        u = sub(u, mul(n, dot(u, n)));
        if (Math.hypot(u[0], u[1], u[2]) < 1e-4) u = nrm(cross(n, [0, 1, 0]));
        u = nrm(u);
      }
      const v = nrm(cross(n, u));
      const rx = st.rx !== undefined ? st.rx : st.r, ry = st.ry !== undefined ? st.ry : st.r * 0.9;
      const p = opts.squarish ? 0.78 : 1.0;
      for (let k = 0; k < sides; k++) {
        const th = (k / sides) * Math.PI * 2;
        let cu = Math.cos(th), sv = Math.sin(th);
        if (p !== 1.0) { cu = Math.sign(cu) * Math.pow(Math.abs(cu), p); sv = Math.sign(sv) * Math.pow(Math.abs(sv), p); }
        const px = st.c[0] + u[0] * rx * cu + v[0] * ry * sv;
        const py = st.c[1] + u[1] * rx * cu + v[1] * ry * sv;
        const pz = st.c[2] + u[2] * rx * cu + v[2] * ry * sv;
        const o = (s * sides + k) * 3;
        pos[o] = px; pos[o + 1] = py; pos[o + 2] = pz;
      }
    }
    const idx = [];
    for (let s = 0; s < S - 1; s++) {
      for (let k = 0; k < sides; k++) {
        const k2 = (k + 1) % sides;
        const a = s * sides + k, b = s * sides + k2, c = (s + 1) * sides + k, d = (s + 1) * sides + k2;
        idx.push(a, b, c, b, d, c);
      }
    }
    // caps (fan to centers)
    const centers = [];
    const cIdx = [];
    const baseV = pos.length / 3;
    for (const s of [0, S - 1]) {
      const st = stations[s];
      cIdx.push(baseV + centers.length / 3); // each cap fan gets its OWN centre vertex (end cap was stretching to the start centre)
      centers.push(st.c[0], st.c[1], st.c[2]);
    }
    const posArr = Array.from(pos).concat(centers);
    for (let k = 0; k < sides; k++) {
      const k2 = (k + 1) % sides;
      idx.push(cIdx[0], k2, k);                                    // start cap (outward −n)
      idx.push(cIdx[1], (S - 1) * sides + k, (S - 1) * sides + k2); // end cap (outward +n)
    }
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.BufferAttribute(new Float32Array(posArr), 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    return geo;
  }

  function padEllipsoid(center, dir, rx, ry, rz) {
    const g = new T.SphereGeometry(1, 10, 7);
    g.scale(rx, ry, rz);
    g.applyQuaternion(new T.Quaternion().setFromUnitVectors(new T.Vector3(0, 1, 0), new T.Vector3(...nrm(dir))));
    g.translate(center[0], center[1], center[2]);
    return g;
  }
  function nearestOnAxis(p, A, D) {
    const t = dot(sub(p, A), D);
    return add(A, mul(D, t));
  }
  /** Phase 10: flat segmented rubberized armor strip hugging the glove back (rounded capsule plan, thin beveled slab). */
  function armorStrip(center, normal, longDir, w, l, t) {
    const n = nrm(normal);
    let L = sub(longDir, mul(n, dot(longDir, n)));
    if (Math.hypot(L[0], L[1], L[2]) < 1e-4) L = cross(n, [1, 0, 0]);
    L = nrm(L);
    const S = cross(n, L);
    const shape = rrect(-l / 2, -w / 2, l / 2, w / 2, Math.min(w * 0.42, l * 0.22));
    return plate(shape, t, L, S, n, center, 6, Math.min(0.0017, t * 0.28));
  }

  // ——— hand assembly (shared for both hands) ———
  function ellipsoid(center, r, rot) {
    const g = new T.SphereGeometry(1, 14, 10);
    g.scale(r[0], r[1], r[2]);
    if (rot && (rot[0] || rot[1] || rot[2])) g.applyMatrix4(new T.Matrix4().makeRotationFromEuler(new T.Euler(rot[0], rot[1], rot[2], 'XYZ')));
    g.translate(center[0], center[1], center[2]);
    return g;
  }
  function assembleHand(spec) {
    const gloveParts = [], padParts = [], sleeveParts = [];
    const digitsParts = [], digitsAltParts = [], digitsPadParts = [], digitsPadAltParts = [];
    const limbTarget = spec.morph ? digitsParts : gloveParts;
    for (const f of spec.fingers) {
      if (f.skipGlove) continue;
      limbTarget.push(buildLimb(f.joints, f.radii, 8, { hint: f.hint }));
      if (spec.morph) digitsAltParts.push(buildLimb(f.altJoints || f.joints, f.radii, 8, { hint: f.hint }));
    }
    limbTarget.push(buildLimb(spec.thumb.joints, spec.thumb.radii, 8, { hint: spec.thumb.hint }));
    if (spec.morph) digitsAltParts.push(buildLimb(spec.thumb.altJoints || spec.thumb.joints, spec.thumb.radii, 8, { hint: spec.thumb.hint }));
    // palm loft (squarish superellipse rings)
    {
      const sp = spec.palm.spine, hs = spec.palm.half;
      const st = [];
      for (let i = 0; i < sp.length; i++) {
        const p = sp[i];
        const prev = sp[Math.max(0, i - 1)], next = sp[Math.min(sp.length - 1, i + 1)];
        const d = nrm(sub(next, prev));
        st.push({ c: p, n: d, rx: hs[i][0], ry: hs[i][1] });
      }
      gloveParts.push(loftStations(st, 12, { hint: spec.palm.hint, squarish: true }));
    }
    // fleshy palm bolsters (thenar / hypothenar / side wrap) fused into the glove silhouette
    for (const b of spec.blobs || []) gloveParts.push(ellipsoid(b.c, b.r, b.rot));
    // arm: glove wrist band → rubber strap + buckle → matte tactical sleeve cuff (separate cloth material)
    {
      const P0 = spec.arm.p0, dir = nrm(spec.arm.dir);
      const ring = ([s, rx, ry]) => ({ c: add(P0, mul(dir, s)), n: dir, rx, ry });
      gloveParts.push(loftStations(spec.arm.band.map(ring), 14, { hint: spec.arm.hint, squarish: true }));
      if (spec.arm.strap) {
        padParts.push(loftStations(spec.arm.strap.map(ring), 14, { hint: spec.arm.hint, squarish: true }));
        const sm = spec.arm.strap[Math.floor(spec.arm.strap.length / 2)];
        const sc = add(P0, mul(dir, sm[0]));
        const buckN = nrm(spec.arm.buckle || spec.arm.hint);
        // Phase 9: flat strap keeper plate (no spherical wrist buckle)
      }
      if (spec.arm.sleeve) sleeveParts.push(loftStations(spec.arm.sleeve.map(ring), 16, { hint: spec.arm.hint, squarish: true }));
    }
    for (const p of spec.pads) {
      const makePad = (c, dir, longDir) => (p.strip
        ? armorStrip(c, dir, longDir || p.longDir || [0, 1, 0], p.w, p.l, p.t)
        : padEllipsoid(c, dir, p.rx, p.ry, p.rz));
      if (spec.morph && p.digit) {
        digitsPadParts.push(makePad(p.c, p.dir, p.longDir));
        digitsPadAltParts.push(makePad(p.altC, p.altDir, p.altLongDir || p.longDir));
      } else padParts.push(makePad(p.c, p.dir, p.longDir));
    }
    const out = { gloveGeo: merge(gloveParts), padGeo: merge(padParts), sleeveGeo: merge(sleeveParts) };
    if (spec.morph) {
      const attachAlt = (home, alt, label) => {
        if (home.attributes.position.count !== alt.attributes.position.count) throw new Error('[weapon] digit morph topology mismatch: ' + label);
        home.setAttribute('aPosAlt', new T.BufferAttribute(new Float32Array(alt.attributes.position.array), 3));
        home.setAttribute('aNorAlt', new T.BufferAttribute(new Float32Array(alt.attributes.normal.array), 3));
        return home;
      };
      out.digitsGeo = attachAlt(merge(digitsParts), merge(digitsAltParts), 'digits');
      out.digitsPadGeo = attachAlt(merge(digitsPadParts), merge(digitsPadAltParts), 'digitPads');
    }
    return out;
  }

  // ——— RIGHT HAND: wrapped around the pistol grip (grip frame Gc / gFront / gRight / gDown) ———
  const gLocal = (a, b, c) => [
    Gc[0] + gFront[0] * a + gRight[0] * b + gDown[0] * c,
    Gc[1] + gFront[1] * a + gRight[1] * b + gDown[1] * c,
    Gc[2] + gFront[2] * a + gRight[2] * b + gDown[2] * c,
  ];
  const rightSpec = { fingers: [], thumb: {}, palm: {}, pads: [], blobs: [] };
  {
    const fingerDefs = [
      { key: 'middle', c: -0.009, s: 1.00 },
      { key: 'ring', c: 0.012, s: 0.94 },
      { key: 'pinky', c: 0.031, s: 0.84 },
    ];
    for (const f of fingerDefs) {
      const mcp = gLocal(0.006, 0.0245, f.c);            // knuckles sit on the grip's right face (x = +15 mm + finger radius)
      let pip = gLocal(0.032, 0.0235, f.c + 0.002);
      let dip = gLocal(0.037, -0.002, f.c + 0.004);
      let tip = gLocal(0.028, -0.023, f.c + 0.006);
      pip = lerp(mcp, pip, f.s); dip = lerp(mcp, dip, f.s); tip = lerp(mcp, tip, f.s);
      rightSpec.fingers.push({ key: f.key, joints: [mcp, pip, dip, tip], radii: [0.0089, 0.0083, 0.0073, 0.0065], hint: gDown });
    }
    // thumb wraps around the grip's back strap from the right-rear to the left flank (slimmed)
    rightSpec.thumb = {
      joints: [gLocal(-0.036, 0.042, -0.004), gLocal(-0.041, 0.023, 0.004), gLocal(-0.039, -0.004, 0.010), gLocal(-0.027, -0.025, 0.002)],
      radii: [0.0109, 0.0099, 0.0088, 0.0076], hint: gDown,
    };
    // palm spine hugs the grip's right flank (inner face pressed flat on x = +15 mm face), heel low-rear, web at the top
    rightSpec.palm = {
      spine: [gLocal(-0.076, 0.052, 0.078), gLocal(-0.056, 0.045, 0.058), gLocal(-0.030, 0.035, 0.030), gLocal(-0.004, 0.031, 0.008), gLocal(0.014, 0.026, -0.012)],
      half: [[0.021, 0.0155], [0.032, 0.021], [0.040, 0.0215], [0.042, 0.0185], [0.034, 0.0145]],
      hint: gDown,
    };
    rightSpec.blobs = [
      // knuckle ridge: flattened continuous band along the MCP row (overlapping strongly in z) so the palm-back
      // flows into the finger roots and adjacent fingers never pinch into an inward waist
      { c: gLocal(0.0075, 0.0235, -0.030), r: [0.0102, 0.0100, 0.0144] },
      { c: gLocal(0.0075, 0.0235, -0.009), r: [0.0102, 0.0100, 0.0146] },
      { c: gLocal(0.0075, 0.0235, 0.012), r: [0.0102, 0.0100, 0.0146] },
      { c: gLocal(0.0075, 0.0235, 0.031), r: [0.0098, 0.0096, 0.0140] },
    ];
    rightSpec.arm = {
      p0: gLocal(-0.076, 0.052, 0.078), dir: [0.34, -0.60, 0.72], hint: gDown, buckle: [0.78, -0.10, 0.62],
      band: [[0.0, 0.024, 0.017], [0.030, 0.0308, 0.0212], [0.062, 0.032, 0.022], [0.090, 0.0312, 0.0215], [0.120, 0.030, 0.0206], [0.146, 0.0288, 0.0198]],
      strap: [[0.088, 0.0335, 0.0235], [0.098, 0.0348, 0.0246], [0.108, 0.0336, 0.0236]],
      sleeve: [[0.112, 0.0342, 0.0240], [0.118, 0.0400, 0.0305], [0.125, 0.0446, 0.0350], [0.138, 0.0440, 0.0342], [0.162, 0.0434, 0.0336], [0.205, 0.0460, 0.0360], [0.268, 0.0520, 0.0414], [0.330, 0.0580, 0.0462]],
    };
    // pads
    for (const f of rightSpec.fingers) {
      const mcp = f.joints[0], pip = f.joints[1];
      const d1 = nrm(sub(mcp, nearestOnAxis(mcp, Gc, gDown)));
      const d2 = nrm(sub(pip, nearestOnAxis(pip, Gc, gDown)));
      // flush thin armored knuckle plating + dark rubberized fingertip caps (outside the thicker glove shell)
      const r0 = f.radii[0];
      rightSpec.pads.push({ c: add(mcp, mul(d1, r0 + 0.0007)), dir: d1, rx: 0.0094, ry: 0.0022, rz: 0.0092 });
      const ftip = f.joints[3], fdip = f.joints[2];
      const ftd = nrm(sub(ftip, fdip));
      const r3 = f.radii[3];
      rightSpec.pads.push({ c: add(ftip, mul(ftd, r3 * 0.32)), dir: ftd, rx: r3 * 1.03, ry: r3 * 0.92, rz: r3 * 0.94 });
    }
    // index MCP pad (belongs to the glove even though the finger is its own trigger mesh)
    const idxMcp = gLocal(0.006, 0.0245, -0.030);
    const idxD = nrm(sub(idxMcp, nearestOnAxis(idxMcp, Gc, gDown)));
    rightSpec.pads.push({ c: add(idxMcp, mul(idxD, 0.0096)), dir: idxD, rx: 0.0092, ry: 0.0022, rz: 0.0090 });
    // back-of-hand segmented rubberized armor strips: four lifted capsule bars running wrist → knuckles over
    // the khaki glove shell (reference two-tone tactical glove), plus a heel-side bolster strip.
    const backDir = nrm([0.80, -0.12, 0.58]);
    for (const c of [-0.027, -0.006, 0.015, 0.034]) {
      const ctr = add(gLocal(-0.036, 0.049, c), mul(backDir, 0.0078));
      const longD = sub(gLocal(0.006, 0.031, c), gLocal(-0.072, 0.053, c));
      rightSpec.pads.push({ strip: true, c: ctr, dir: backDir, longDir: longD, w: 0.0118, l: 0.041, t: 0.0062 });
    }
    rightSpec.pads.push({ strip: true, c: add(gLocal(-0.058, 0.050, 0.060), mul(backDir, 0.0068)), dir: backDir, longDir: gLocal(-0.046, 0.049, 0.060), w: 0.016, l: 0.048, t: 0.0055 });
    rightSpec.pads.push({ c: add(gLocal(-0.024, 0.043, -0.041), mul(gDown, 0.006)), dir: gDown, rx: 0.012, ry: 0.0032, rz: 0.022 }); // index-side palm bolster
  }
  const rightHand = assembleHand(rightSpec);
  // trigger finger: two baked poses, same topology → vertex-shader blend (uTrig)
  const trigMCP = gLocal(0.006, 0.0245, -0.030);
  const trigRadii = [0.0089, 0.0083, 0.0073, 0.0065];
  const trigFireJoints = [trigMCP, [0.026, -0.086, 0.114], [0.014, -0.068, 0.096], [0.003, -0.057, 0.097]];
  const trigIdleJoints = [trigMCP, [0.027, -0.090, 0.118], [0.026, -0.086, 0.092], [0.025, -0.083, 0.068]];
  const trigFireGeo = buildLimb(trigFireJoints, trigRadii, 8, { hint: [1, 0, 0] });
  const trigIdleGeo = buildLimb(trigIdleJoints, trigRadii, 8, { hint: [1, 0, 0] });
  {
    const idle = trigIdleGeo.attributes.position.array;
    // both lofts share identical topology; copy idle positions into aPosIdle on the fire-pose geometry
    trigFireGeo.setAttribute('aPosIdle', new T.BufferAttribute(new Float32Array(idle), 3));
    trigIdleGeo.dispose();
  }

  // ——— LEFT HAND: cupped c-clamp support grip around the M-LOK handguard ———
  // Palm slab (55 mm wrist → 88 mm wide / 28 mm thick) presses the handguard's underside and lower-left flank;
  // the four fingers (index→pinky, front→rear) wrap from the right-bottom knuckle row up the right flank onto the
  // top-right ridge; the thumb runs forward along the left rail; thenar / hypothenar bolsters close the left corner.
  const leftSpec = { fingers: [], thumb: {}, palm: {}, pads: [], blobs: [], morph: true };
  // Phase 9: support hand now grips the angled tactical foregrip (no ellipsoid wrist/palm blobs at all).
  // Grip axis: top (0,-0.036,-0.152) → bottom (0,-0.132,-0.141); palm hugs the left flank; fingers wrap front→right,
  // stacked down the grip axis; thumb wraps the rear. Old CL → new CL differs by DELTA; reload alt-pose finger
  // coordinates are shifted by the same DELTA so the magazine grip lands exactly where it did before.
  const CL_OLD = [0.002, -0.036, -0.166];
  const CL = [0.000, -0.084, -0.148];
  const L_DELTA = [CL[0] - CL_OLD[0], CL[1] - CL_OLD[1], CL[2] - CL_OLD[2]];
  const GRIP_A = [0, -0.036, -0.152], GRIP_D = nrm([0, -0.993, 0.115]);
  const gripZ = (y) => -0.152 - 0.115 * (y + 0.036);
  {
    const ys = [-0.058, -0.076, -0.094, -0.110];
    const sc = [1.0, 0.99, 0.94, 0.86];
    const names = ['index', 'middle', 'ring', 'pinky'];
    const altYs = [-0.058, -0.079, -0.100, -0.118];
    for (let i = 0; i < 4; i++) {
      const y = ys[i], az = gripZ(y);
      const mcp = [-0.030, y, az - 0.004];
      const pip = [-0.012, y + 0.001, az - 0.027];
      const dip = [0.012, y + 0.002, az - 0.024];
      const tip = [i === 3 ? 0.022 : 0.026, y + 0.003, az - 0.004];
      const ay = altYs[i];
      const altJoints = [
        [0.023 - 0.002, ay - 0.048, -0.150 + 0.018],
        [0.023 - 0.002, ay - 0.048, -0.184 + 0.018],
        [0.002 - 0.002, ay + 0.001 - 0.048, -0.201 + 0.018],
        [-0.016 - 0.002, ay + 0.002 - 0.048, -0.192 + 0.018],
      ];
      leftSpec.fingers.push({ key: names[i], joints: [mcp, pip, dip, tip], altJoints, radii: [0.0089 * sc[i], 0.0083 * sc[i], 0.0075 * sc[i], 0.0068 * sc[i]], hint: [0, 1, 0] });
    }
    leftSpec.thumb = {
      joints: [[-0.030, -0.066, -0.128], [-0.010, -0.056, -0.116], [0.014, -0.054, -0.117], [0.030, -0.058, -0.129]],
      altJoints: [[-0.046 - 0.002, -0.044 - 0.048, -0.194 + 0.018], [-0.032 - 0.002, -0.032 - 0.048, -0.180 + 0.018], [-0.023 - 0.002, -0.022 - 0.048, -0.160 + 0.018], [-0.017 - 0.002, -0.014 - 0.048, -0.140 + 0.018]],
      radii: [0.0112, 0.0101, 0.0090, 0.0079], hint: [0, 1, 0],
    };
    // continuous palm slab on the left flank of the foregrip (heel → knuckles, flat back, thicker wrap, no separate blobs)
    leftSpec.palm = {
      spine: [[-0.036, -0.112, -0.146], [-0.032, -0.094, -0.148], [-0.029, -0.074, -0.150], [-0.027, -0.056, -0.152]],
      half: [[0.021, 0.0165], [0.032, 0.0190], [0.037, 0.0190], [0.037, 0.0170]],
      hint: [0, 0, 1],
    };
    leftSpec.blobs = [];
    leftSpec.arm = {
      p0: [-0.034, -0.106, -0.146], dir: [-0.39, -0.72, 0.57], hint: [0.25, 0.10, 0.96], buckle: [0.55, 0.70, 0.45],
      band: [[0.0, 0.026, 0.0185], [0.026, 0.0305, 0.0210], [0.052, 0.0315, 0.0218], [0.078, 0.0312, 0.0216], [0.108, 0.0300, 0.0208], [0.132, 0.0288, 0.0198]],
      strap: [[0.054, 0.0332, 0.0232], [0.064, 0.0346, 0.0244], [0.074, 0.0334, 0.0234]],
      sleeve: [[0.078, 0.0342, 0.0240], [0.084, 0.0400, 0.0305], [0.091, 0.0446, 0.0350], [0.104, 0.0440, 0.0342], [0.128, 0.0432, 0.0334], [0.170, 0.0455, 0.0356], [0.235, 0.0520, 0.0414], [0.300, 0.0585, 0.0466]],
    };
    const magC = [-0.002, 0, -0.166];
    for (const f of leftSpec.fingers) {
      const mcp = f.joints[0];
      const d1 = nrm(sub(mcp, nearestOnAxis(mcp, GRIP_A, GRIP_D)));
      const amcp = f.altJoints[0];
      const ad1 = nrm(sub(amcp, [magC[0], amcp[1], magC[2]]));
      // flush thin knuckle plates + Phase 10 anatomical finger-back armor strips (morph between foregrip grip & mag grip)
      const r0l = f.radii[0];
      leftSpec.pads.push({ digit: true, c: add(mcp, mul(d1, r0l + 0.0008)), dir: d1, rx: 0.0094, ry: 0.0022, rz: 0.0092, altC: add(amcp, mul(ad1, r0l + 0.0008)), altDir: ad1 });
      {
        const p0 = f.joints[0], p1 = f.joints[1];
        const homeC = add(lerp(p0, p1, 0.56), mul(d1, f.radii[0] + 0.0010));
        const homeL = sub(p1, p0);
        const a0 = f.altJoints[0], a1 = f.altJoints[1];
        const altC = add(lerp(a0, a1, 0.56), mul(ad1, f.radii[0] + 0.0016));
        leftSpec.pads.push({ digit: true, strip: true, c: homeC, dir: d1, longDir: homeL, w: 0.0115, l: Math.min(0.032, Math.hypot(homeL[0], homeL[1], homeL[2]) * 0.82), t: 0.0056, altC, altDir: ad1, altLongDir: sub(a1, a0) });
        // dark rubberized fingertip cap (morphs to the magazine-grip tip)
        const hTip = f.joints[3], hPrev = f.joints[2], htd = nrm(sub(hTip, hPrev));
        const aTip = f.altJoints[3], aPrev = f.altJoints[2], atd = nrm(sub(aTip, aPrev));
        const r3 = f.radii[3];
        leftSpec.pads.push({ digit: true, c: add(hTip, mul(htd, r3 * 0.30)), dir: htd, rx: r3 * 1.03, ry: r3 * 0.92, rz: r3 * 0.94, altC: add(aTip, mul(atd, r3 * 0.30)), altDir: atd });
      }
    }
    // three segmented dark rubberized armor bars across the outer palm / back of the support glove
    const backDir = nrm([-1.0, -0.12, 0.15]);
    for (const [px, pz, l] of [[-0.0462, -0.132, 0.034], [-0.0478, -0.150, 0.036], [-0.0462, -0.168, 0.032]]) {
      leftSpec.pads.push({ strip: true, c: [px, -0.084, pz], dir: backDir, longDir: [0.13, 1.0, -0.10], w: 0.0128, l, t: 0.0060 });
    }
    // hypothenar / palm-edge bolster pad low on the heel
    leftSpec.pads.push({ c: add([-0.031, -0.102, -0.146], mul(backDir, 0.0105)), dir: backDir, rx: 0.0155, ry: 0.0042, rz: 0.0220 });
    // thumb-back strip (static on the palm mesh, follows the thumb web into the wrap)
    leftSpec.pads.push({ strip: true, c: [-0.020, -0.060, -0.120], dir: nrm([-0.55, 0.80, 0.12]), longDir: [0.78, 0.42, 0.36], w: 0.012, l: 0.032, t: 0.0055 });
  }
  const leftHand = assembleHand(leftSpec);

  // ——— meshes ———
  const mkMesh = (geo, mat, name) => {
    const m = new T.Mesh(geo, mat);
    m.name = name;
    return m;
  };
  const stats = {
    railTeeth: RAIL.teeth, railWidth: RAIL.width, railPitch: RAIL.pitch, railSlot: RAIL.slot,
    mlokSlots, mlokSize: [0.032, 0.007],
    staticBuckets: { anod: bk.anod.length, steel: bk.steel.length, polymer: bk.polymer.length, marks: bk.marks.length },
    moving: ['bolt', 'magazine', 'chamberedRound'],
    fingersPerHand: 5,
    CL,
  };
  {
    const cnt = (arr, withUv) => { const g = merge(arr, withUv); const n = g.attributes.position.count / 3; return n; };
    stats.tris = { anod: cnt(bk.anod), steel: cnt(bk.steel), polymer: cnt(bk.polymer), marks: cnt(bk.marks, true) };
    stats.handTris = {
      right: rightHand.gloveGeo.attributes.position.count / 3 + rightHand.padGeo.attributes.position.count / 3 + rightHand.sleeveGeo.attributes.position.count / 3 + trigFireGeo.attributes.position.count / 3,
      left: leftHand.gloveGeo.attributes.position.count / 3 + leftHand.padGeo.attributes.position.count / 3 + leftHand.sleeveGeo.attributes.position.count / 3 + leftHand.digitsGeo.attributes.position.count / 3 + leftHand.digitsPadGeo.attributes.position.count / 3,
    };
    stats.rubberTris = cnt(rubberParts);
    stats.rubberParts = rubberParts.length;
    stats.handBlobs = { left: leftSpec.blobs.length, right: rightSpec.blobs.length, ballPads: 0 };
    stats.details = {
      chargingHandle: 'T', dustCover: true, deflector: true, foregrip: 'angled', foregripGrooves: 7, frontSight: 'folding',
      laserModule: 'PEQ', slottedBrake: true, stockRibs: 8, qdSling: 2, cheekSeam: true,
      flashlight: 'cylindrical_left_mlok', flashlightBody: FLASH, railPrecision: { chamfer: true, centerGroove: true, marks: ['T1', 'T2'] },
      optic: 'octagonal_heavy', opticTurrets: 3, opticLockScrews: 4, opticClearGlass: true,
      rainBeads: true, gloveTone: 'khaki_charcoal', gloveArmorStrips: { left: 8, right: 5 }, sleeveCuff: 'deep_navy',
    };
    stats.grip = { axisA: GRIP_A, axisD: GRIP_D, CL };
  }

  return {
    buckets: {
      anod: mkMesh(merge(bk.anod), mats.anod, 'PR9_Anodized'),
      steel: mkMesh(merge(bk.steel), mats.steel, 'PR9_Steel'),
      polymer: mkMesh(merge(bk.polymer), mats.polymer, 'PR9_Polymer'),
      marks: mkMesh(merge(bk.marks, true), marks.mat, 'PR9_Marks'),
    },
    rubberMesh: mkMesh(merge(rubberParts), mats.rubber, 'PR9_Rubber'),
    boltMesh, chamberMesh, magGroup, magBody, magMarks, MAG_HOME,
    hands: {
      right: {
        glove: mkMesh(rightHand.gloveGeo, mats.glove, 'Glove_R'),
        pads: mkMesh(rightHand.padGeo, mats.pad, 'Glove_Pads_R'),
        trigger: mkMesh(trigFireGeo, mats.gloveTrigger, 'Glove_Trigger_R'),
        sleeve: mkMesh(rightHand.sleeveGeo, mats.sleeve, 'Sleeve_R'),
      },
      left: {
        glove: mkMesh(leftHand.gloveGeo, mats.glove, 'Glove_L'),
        pads: mkMesh(leftHand.padGeo, mats.pad, 'Glove_Pads_L'),
        sleeve: mkMesh(leftHand.sleeveGeo, mats.sleeve, 'Sleeve_L'),
        digits: mkMesh(leftHand.digitsGeo, mats.gloveMorph, 'Glove_Digits_L'),
        digitsPads: mkMesh(leftHand.digitsPadGeo, mats.padMorph, 'Glove_DigitPads_L'),
      },
    },
    stats,
    muzzleLocal: [0, 0, -0.462],
    ejectLocal: [0.021, 0.010, 0.026],
    lensLocal: [0, OPT.cy, -0.0405],
    lensSize: 0.030,
    opticCenter: [0, OPT.cy, OPT.cz],
    gripCenter: Gc,
  };
}
