// geo.js — meter-UV procedural geometry toolkit (Phase 4).
// Every primitive emits REAL-WORLD METER UVs (vertical faces strictly V = world Y so rust/rain always run downward
// and texel density stays uniform after global merging).
//   chamferBox  : 24 verts / 44 tris chamfered box — shared bevel normals catch crisp edge highlights
//   roundedBox  : subdivided box projected onto a corner radius
//   loft        : sweep profile rings (corrugated container walls, hulls)
//   lathe       : analytic tangent normals, duplicate-point hard creases (barrels, tyres, insulators, bollards)
//   extrude     : THREE.Shape + Shape.holes (2D holes — never 3D CSG)
//   tube/strut  : Catmull-Rom pipes & point-to-point struts
//   softBox     : deformable box with 0.5 mm quantized normal welding (tarps)
//   bakeVertexFX: per-part tonal jitter +-10%, hemisphere & 20 cm ground-contact AO, zero-bake bevel edge wear
//                (non-axis normals: max(|nx|,|ny|,|nz|) < 0.92)
//   mergeStatic : global static merge grouped by (material.uuid, castShadow, receiveShadow, layer); skips
//                 userData.noMerge subtrees (dynamic parts)

import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const _m4 = new Float32Array(16);

export function createGeoKit(G) {
  const T = G.THREE;

  // ————————————————————————————————————————————————————————————
  // Meter UV projection from final normals: horizontal faces (x,z); vertical faces V = world Y
  // ————————————————————————————————————————————————————————————
  function meterUV(geo) {
    const pos = geo.attributes.position;
    const nor = geo.attributes.normal;
    const uv = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const nx = Math.abs(nor.getX(i)), ny = Math.abs(nor.getY(i)), nz = Math.abs(nor.getZ(i));
      let u, v;
      if (ny >= nx && ny >= nz) { u = x; v = z; }
      else if (nx >= nz) { u = z; v = y; }
      else { u = x; v = y; }
      uv[i * 2] = u;
      uv[i * 2 + 1] = v;
    }
    geo.setAttribute('uv', new T.BufferAttribute(uv, 2));
    return geo;
  }

  // ————————————————————————————————————————————————————————————
  // chamferBox — 24 vertices / 44 triangles, shared bevel normals. Centered at origin.
  // ————————————————————————————————————————————————————————————
  function chamferBox(w, h, d, bevel = 0.02) {
    const hx = w / 2, hy = h / 2, hz = d / 2;
    const b = Math.max(1e-4, Math.min(bevel, Math.min(w, h, d) * 0.24));
    // 24 verts: for each cube corner (sx,sy,sz): Vx (on +-X face), Vy, Vz
    const verts = [];
    const idxOf = new Map(); // key `${sx}${sy}${sz}${axis}` -> vertex index
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
      const vx = [sx * hx, sy * (hy - b), sz * (hz - b)];
      const vy = [sx * (hx - b), sy * hy, sz * (hz - b)];
      const vz = [sx * (hx - b), sy * (hy - b), sz * hz];
      idxOf.set(`${sx}${sy}${sz}x`, verts.length); verts.push(vx);
      idxOf.set(`${sx}${sy}${sz}y`, verts.length); verts.push(vy);
      idxOf.set(`${sx}${sy}${sz}z`, verts.length); verts.push(vz);
    }
    const tris = [];
    const I = (sx, sy, sz, ax) => idxOf.get(`${sx}${sy}${sz}${ax}`);
    // geometric normal of (a, b, c) from the vertex table
    const gn = (a, b2, c) => {
      const A = verts[a], B = verts[b2], C = verts[c];
      const e1x = B[0] - A[0], e1y = B[1] - A[1], e1z = B[2] - A[2];
      const e2x = C[0] - A[0], e2y = C[1] - A[1], e2z = C[2] - A[2];
      return [e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x];
    };
    // every face is emitted CCW seen from outside: winding auto-checked against the expected outward direction
    const quad = (a, b2, c, d2, ox, oy, oz) => {
      const n = gn(a, b2, c);
      if (n[0] * ox + n[1] * oy + n[2] * oz >= 0) tris.push(a, b2, c, a, c, d2);
      else tris.push(a, c, b2, a, d2, c);
    };
    const tri = (a, b2, c, ox, oy, oz) => {
      const n = gn(a, b2, c);
      if (n[0] * ox + n[1] * oy + n[2] * oz >= 0) tris.push(a, b2, c);
      else tris.push(a, c, b2);
    };
    // 6 main faces (cyclic corner order around each face)
    for (const sy of [-1, 1]) quad(I(-1, sy, -1, 'y'), I(-1, sy, 1, 'y'), I(1, sy, 1, 'y'), I(1, sy, -1, 'y'), 0, sy, 0);
    for (const sx of [-1, 1]) quad(I(sx, -1, 1, 'x'), I(sx, 1, 1, 'x'), I(sx, 1, -1, 'x'), I(sx, -1, -1, 'x'), sx, 0, 0);
    for (const sz of [-1, 1]) quad(I(-1, -1, sz, 'z'), I(1, -1, sz, 'z'), I(1, 1, sz, 'z'), I(-1, 1, sz, 'z'), 0, 0, sz);
    // 12 edge bevel quads (outward = sum of the two adjacent face normals)
    for (const sy of [-1, 1]) for (const sz of [-1, 1]) quad(I(-1, sy, sz, 'y'), I(1, sy, sz, 'y'), I(1, sy, sz, 'z'), I(-1, sy, sz, 'z'), 0, sy, sz);
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) quad(I(sx, -1, sz, 'z'), I(sx, 1, sz, 'z'), I(sx, 1, sz, 'x'), I(sx, -1, sz, 'x'), sx, 0, sz);
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) quad(I(sx, sy, -1, 'x'), I(sx, sy, 1, 'x'), I(sx, sy, 1, 'y'), I(sx, sy, -1, 'y'), sx, sy, 0);
    // 8 corner triangles
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
      tri(I(sx, sy, sz, 'x'), I(sx, sy, sz, 'y'), I(sx, sy, sz, 'z'), sx, sy, sz);
    }
    const geo = new T.BufferGeometry();
    const pos = new Float32Array(verts.length * 3);
    verts.forEach((v, i) => { pos[i * 3] = v[0]; pos[i * 3 + 1] = v[1]; pos[i * 3 + 2] = v[2]; });
    geo.setAttribute('position', new T.BufferAttribute(pos, 3));
    geo.setIndex(tris);
    geo.computeVertexNormals();
    return meterUV(geo);
  }

  // ————————————————————————————————————————————————————————————
  // roundedBox — subdivided cube projected onto a corner radius (default 3x3x3 -> 48 tris)
  // ————————————————————————————————————————————————————————————
  function roundedBox(w, h, d, r = 0.04, segs = 2) {
    const T_ = T;
    const half = [w / 2, h / 2, d / 2];
    const rr = Math.max(1e-4, Math.min(r, Math.min(w, h, d) * 0.49));
    const n = segs + 2; // grid points per axis on each face (segs=2 -> 3x3)
    const coords = (halfLen) => {
      const arr = [];
      for (let i = 0; i < n; i++) {
        if (i === 0) arr.push(-halfLen);
        else if (i === n - 1) arr.push(halfLen);
        else arr.push(-(halfLen - rr) + ((i - 1) / (n - 2)) * 2 * (halfLen - rr) * (n === 2 ? 0 : 1));
      }
      return arr;
    };
    const cx = coords(half[0]), cy = coords(half[1]), cz = coords(half[2]);
    const positions = [];
    const normals = [];
    const indices = [];
    const inner = [half[0] - rr, half[1] - rr, half[2] - rr];
    // 6 faces: axis, sign
    const faces = [[0, 1], [0, -1], [1, 1], [1, -1], [2, 1], [2, -1]];
    for (const [axis, sign] of faces) {
      const uA = (axis + 1) % 3, vA = (axis + 2) % 3;
      const gridU = uA === 0 ? cx : uA === 1 ? cy : cz;
      const gridV = vA === 0 ? cx : vA === 1 ? cy : cz;
      const base = positions.length / 3;
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const p = [0, 0, 0];
        p[axis] = sign * half[axis];
        p[uA] = gridU[i];
        p[vA] = gridV[j];
        const q = [Math.max(-inner[0], Math.min(inner[0], p[0])), Math.max(-inner[1], Math.min(inner[1], p[1])), Math.max(-inner[2], Math.min(inner[2], p[2]))];
        let dx = p[0] - q[0], dy = p[1] - q[1], dz = p[2] - q[2];
        const len = Math.hypot(dx, dy, dz) || 1;
        dx /= len; dy /= len; dz /= len;
        positions.push(q[0] + dx * rr, q[1] + dy * rr, q[2] + dz * rr);
        normals.push(dx, dy, dz);
      }
      for (let j = 0; j < n - 1; j++) for (let i = 0; i < n - 1; i++) {
        const a = base + j * n + i, b2 = a + 1, c = a + n, d2 = c + 1;
        const flip = sign * (axis === 1 ? -1 : 1) * (axis === 0 ? -1 : 1) * (axis === 2 ? 1 : 1);
        // decide winding by checking the intended outward normal direction
        const outward = axis === 0 ? [sign, 0, 0] : axis === 1 ? [0, sign, 0] : [0, 0, sign];
        // compare with geometric normal of triangle (a,b,c)
        const A = [positions[a * 3], positions[a * 3 + 1], positions[a * 3 + 2]];
        const B = [positions[b2 * 3], positions[b2 * 3 + 1], positions[b2 * 3 + 2]];
        const C = [positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2]];
        const e1 = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
        const e2 = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
        const gn = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
        if (gn[0] * outward[0] + gn[1] * outward[1] + gn[2] * outward[2] >= 0) indices.push(a, b2, c, b2, d2, c);
        else indices.push(a, c, b2, b2, c, d2);
      }
    }
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.BufferAttribute(new Float32Array(positions), 3));
    geo.setAttribute('normal', new T.BufferAttribute(new Float32Array(normals), 3));
    geo.setIndex(indices);
    return meterUV(geo);
  }

  // ————————————————————————————————————————————————————————————
  // loft — sweep rings [{y, pts:[[x,z],...]}] (all rings same point count). Smooth normals; optional caps.
  // ————————————————————————————————————————————————————————————
  function loft(rings, { capStart = false, capEnd = false } = {}) {
    const R = rings.length;
    const P = rings[0].pts.length;
    const positions = [];
    const indices = [];
    for (let r = 0; r < R; r++) {
      const ring = rings[r];
      for (let p = 0; p < P; p++) {
        const [x, z] = ring.pts[p];
        positions.push(x, ring.y, z);
      }
    }
    for (let r = 0; r < R - 1; r++) {
      for (let p = 0; p < P; p++) {
        const p2 = (p + 1) % P;
        const a = r * P + p, b2 = r * P + p2, c = (r + 1) * P + p, d2 = (r + 1) * P + p2;
        indices.push(a, c, b2, b2, c, d2);
      }
    }
    // caps: ear-clipped (handles non-convex / corrugated rings — a centroid fan would fold on zigzag profiles).
    // ShapeUtils.triangulateShape returns CCW-in-(x,z) triangles -> geometric normal -Y (outward for the start cap).
    const addCap = (r, endCap) => {
      const ring = rings[r];
      const contour = ring.pts.map(([x, z]) => new T.Vector2(x, z));
      const faces = T.ShapeUtils.triangulateShape(contour, []);
      const base = r * P;
      for (const [i0, i1, i2] of faces) {
        if (endCap) indices.push(base + i0, base + i2, base + i1);
        else indices.push(base + i0, base + i1, base + i2);
      }
    };
    if (capStart) addCap(0, false);
    if (capEnd) addCap(R - 1, true);
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.BufferAttribute(new Float32Array(positions), 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return meterUV(geo);
  }

  // ————————————————————————————————————————————————————————————
  // lathe — analytic tangent normals; repeat a profile point ([r,y] twice in a row) for a crisp hard crease.
  // u = arc around (meters at max radius), v = y (meters).
  // ————————————————————————————————————————————————————————————
  function lathe(profile, segs = 24) {
    const rows = profile.length;
    const positions = [];
    const normals = [];
    const uvs = [];
    const indices = [];
    let rMax = 0;
    for (const [r] of profile) rMax = Math.max(rMax, r);
    // per-row outward 2D normal from neighbouring distinct points
    const rowNormal = [];
    for (let i = 0; i < rows; i++) {
      // find previous distinct & next distinct
      let pi = i - 1;
      while (pi >= 0 && profile[pi][0] === profile[i][0] && profile[pi][1] === profile[i][1]) pi--;
      let ni = i + 1;
      while (ni < rows && profile[ni][0] === profile[i][0] && profile[ni][1] === profile[i][1]) ni++;
      const a = pi >= 0 ? profile[pi] : profile[i];
      const b2 = ni < rows ? profile[ni] : profile[i];
      let dr = b2[0] - a[0], dy = b2[1] - a[1];
      if (dr === 0 && dy === 0) { dr = 1; dy = 0; }
      // tangent (dr,dy); outward normal in (r,y) plane: (dy, -dr)
      const len = Math.hypot(dr, dy) || 1;
      rowNormal.push([dy / len, -dr / len]);
    }
    const vertAt = (r, y, i, j) => {
      const th = (j / segs) * Math.PI * 2;
      const c = Math.cos(th), s = Math.sin(th);
      positions.push(r * c, y, r * s);
      const [nr, ny] = rowNormal[i];
      let nx = nr * c, nz = nr * s;
      const nl = Math.hypot(nx, ny, nz) || 1;
      normals.push(nx / nl, ny / nl, nz / nl);
      uvs.push((j / segs) * Math.PI * 2 * rMax, y);
    };
    for (let i = 0; i < rows; i++) {
      const [r, y] = profile[i];
      for (let j = 0; j <= segs; j++) vertAt(r, y, i, j);
    }
    const W = segs + 1;
    for (let i = 0; i < rows - 1; i++) {
      const [r0, y0] = profile[i];
      const [r1, y1] = profile[i + 1];
      if (r0 === r1 && y0 === y1) continue; // duplicate row = hard crease marker, no face
      for (let j = 0; j < segs; j++) {
        const a = i * W + j, b2 = a + 1, c = (i + 1) * W + j, d2 = c + 1;
        // profile goes bottom->top with outward normal; winding so front faces outward (+r)
        indices.push(a, c, b2, b2, c, d2);
      }
    }
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.BufferAttribute(new Float32Array(positions), 3));
    geo.setAttribute('normal', new T.BufferAttribute(new Float32Array(normals), 3));
    geo.setAttribute('uv', new T.BufferAttribute(new Float32Array(uvs), 2));
    geo.setIndex(indices);
    return geo;
  }

  // ————————————————————————————————————————————————————————————
  // extrude — THREE.Shape (+ Shape.holes) 2D extrusion centred on Z; meter UVs. NEVER 3D CSG.
  // ————————————————————————————————————————————————————————————
  function extrude(shape, depth, { curveSegments = 8, steps = 1 } = {}) {
    const geo = new T.ExtrudeGeometry(shape, { depth, bevelEnabled: false, curveSegments, steps });
    geo.translate(0, 0, -depth / 2);
    geo.computeVertexNormals();
    return meterUV(geo);
  }

  // ————————————————————————————————————————————————————————————
  // tube — Catmull-Rom pipe with metre UVs (u = arc length, v = around circumference)
  // ————————————————————————————————————————————————————————————
  function tube(points, radius = 0.03, { radial = 8, tubular = null, closed = false, tension = 0.5 } = {}) {
    const curve = new T.CatmullRomCurve3(points.map((p) => new T.Vector3(p[0], p[1], p[2])), closed, 'catmullrom', tension);
    const len = curve.getLength();
    const segs = tubular || Math.max(8, Math.round(len * 3));
    const geo = new T.TubeGeometry(curve, segs, radius, radial, closed);
    const uv = geo.attributes.uv;
    const out = new Float32Array(uv.count * 2);
    for (let i = 0; i < uv.count; i++) {
      out[i * 2] = uv.getX(i) * len;
      out[i * 2 + 1] = uv.getY(i) * Math.PI * 2 * radius;
    }
    geo.setAttribute('uv', new T.BufferAttribute(out, 2));
    return geo;
  }

  // point-to-point strut (cylinder along p1->p2)
  function strut(p1, p2, radius = 0.03, radial = 6) {
    const a = new T.Vector3(p1[0], p1[1], p1[2]);
    const b2 = new T.Vector3(p2[0], p2[1], p2[2]);
    const dir = b2.clone().sub(a);
    const len = dir.length();
    const geo = new T.CylinderGeometry(radius, radius, len, radial, 1, false);
    geo.translate(0, len / 2, 0);
    const q = new T.Quaternion().setFromUnitVectors(new T.Vector3(0, 1, 0), dir.clone().normalize());
    geo.applyQuaternion(q);
    geo.translate(a.x, a.y, a.z);
    geo.computeVertexNormals();
    return meterUV(geo);
  }

  // box strut (axis-aligned box between two points, for beams & braces)
  function beam(p1, p2, thickness = 0.08, depth = thickness) {
    const a = new T.Vector3(p1[0], p1[1], p1[2]);
    const b2 = new T.Vector3(p2[0], p2[1], p2[2]);
    const len = a.distanceTo(b2);
    const geo = chamferBox(thickness, len, depth, Math.min(thickness, depth) * 0.2);
    geo.translate(0, len / 2, 0);
    const dir = b2.clone().sub(a).normalize();
    const q = new T.Quaternion().setFromUnitVectors(new T.Vector3(0, 1, 0), dir);
    geo.applyQuaternion(q);
    geo.translate(a.x, a.y, a.z);
    return geo;
  }

  // ————————————————————————————————————————————————————————————
  // softBox — subdivided box deformed by fn(x,y,z) then 0.5 mm quantized normal welding (tarps, cushions)
  // ————————————————————————————————————————————————————————————
  function softBox(w, h, d, segs = 6, deform = null) {
    const sx = Math.max(1, Math.round(segs)), sy = Math.max(1, Math.round(segs * h / Math.max(w, d))), sz = Math.max(1, Math.round(segs));
    const positions = [];
    const indices = [];
    const pushFace = (nu, nv, fn, out) => {
      const base = positions.length / 3;
      // winding is decided on the undeformed face (outward = `out`), so deform() keeps every face outward
      const p00 = fn(0, 0), p10 = fn(1 / nu, 0), p01 = fn(0, 1 / nv);
      const e1 = [p10[0] - p00[0], p10[1] - p00[1], p10[2] - p00[2]];
      const e2 = [p01[0] - p00[0], p01[1] - p00[1], p01[2] - p00[2]];
      const gnx = e1[1] * e2[2] - e1[2] * e2[1], gny = e1[2] * e2[0] - e1[0] * e2[2], gnz = e1[0] * e2[1] - e1[1] * e2[0];
      const flipped = (gnx * out[0] + gny * out[1] + gnz * out[2]) >= 0;
      for (let v = 0; v <= nv; v++) for (let u = 0; u <= nu; u++) {
        const p = fn(u / nu, v / nv);
        if (deform) deform(p);
        positions.push(p[0], p[1], p[2]);
      }
      for (let v = 0; v < nv; v++) for (let u = 0; u < nu; u++) {
        const a = base + v * (nu + 1) + u, b2 = a + 1, c = a + nu + 1, d2 = c + 1;
        if (flipped) indices.push(a, b2, c, b2, d2, c); else indices.push(a, c, b2, b2, c, d2);
      }
    };
    // 6 faces: opposite-corner parametrisations with explicit outward normals (auto-oriented above)
    pushFace(sx, sy, (u, v) => [-w / 2 + u * w, -h / 2 + v * h, d / 2], [0, 0, 1]);            // +Z
    pushFace(sx, sy, (u, v) => [w / 2 - u * w, -h / 2 + v * h, -d / 2], [0, 0, -1]);           // -Z
    pushFace(sz, sy, (u, v) => [-w / 2, -h / 2 + v * h, -d / 2 + u * d], [-1, 0, 0]);          // -X
    pushFace(sz, sy, (u, v) => [w / 2, -h / 2 + v * h, d / 2 - u * d], [1, 0, 0]);             // +X
    pushFace(sx, sz, (u, v) => [-w / 2 + u * w, h / 2, -d / 2 + v * d], [0, 1, 0]);            // +Y
    pushFace(sx, sz, (u, v) => [-w / 2 + u * w, -h / 2, d / 2 - v * d], [0, -1, 0]);           // -Y

    // 0.5 mm quantized weld -> smooth normals across seams, then restore per-vertex data
    const q = (v) => Math.round(v * 2000) / 2000;
    const remap = new Map();
    const inPos = [];
    for (let i = 0; i < positions.length; i += 3) {
      const key = `${q(positions[i])}|${q(positions[i + 1])}|${q(positions[i + 2])}`;
      let idx = remap.get(key);
      if (idx === undefined) {
        idx = inPos.length / 3;
        remap.set(key, idx);
        inPos.push(positions[i], positions[i + 1], positions[i + 2]);
      }
    }
    // welded geometry for normals only
    const weldPos = new Float32Array(positions.length);
    for (let i = 0; i < positions.length; i += 3) {
      const key = `${q(positions[i])}|${q(positions[i + 1])}|${q(positions[i + 2])}`;
      const idx = remap.get(key);
      weldPos[i] = inPos[idx * 3]; weldPos[i + 1] = inPos[idx * 3 + 1]; weldPos[i + 2] = inPos[idx * 3 + 2];
    }
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.BufferAttribute(new Float32Array(positions), 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    // average normals across welded duplicates
    const nor = geo.attributes.normal;
    const acc = new Map();
    for (let i = 0; i < positions.length; i += 3) {
      const key = `${q(positions[i])}|${q(positions[i + 1])}|${q(positions[i + 2])}`;
      const a = acc.get(key) || [0, 0, 0];
      a[0] += nor.getX(i / 3); a[1] += nor.getY(i / 3); a[2] += nor.getZ(i / 3);
      acc.set(key, a);
    }
    for (let i = 0; i < positions.length; i += 3) {
      const key = `${q(positions[i])}|${q(positions[i + 1])}|${q(positions[i + 2])}`;
      const a = acc.get(key);
      const l = Math.hypot(a[0], a[1], a[2]) || 1;
      nor.setXYZ(i / 3, a[0] / l, a[1] / l, a[2] / l);
    }
    return meterUV(geo);
  }

  // ————————————————————————————————————————————————————————————
  // torus — helpers
  // ————————————————————————————————————————————————————————————
  function torus(R, r, radial = 8, tubular = 24) {
    const geo = new T.TorusGeometry(R, r, radial, tubular);
    geo.computeVertexNormals();
    return meterUV(geo);
  }

  function cylinder(rTop, rBot, height, segs = 16, open = false, radialUv = true) {
    const geo = new T.CylinderGeometry(rTop, rBot, height, segs, 1, open);
    geo.computeVertexNormals();
    return radialUv ? meterUV(geo) : geo;
  }

  // ————————————————————————————————————————————————————————————
  // bakeVertexFX — "free second texture" in vertex colors (multiplied via material.vertexColors)
  //   * per-part tonal jitter +-10%
  //   * hemispherical AO 0.76 + 0.24*clamp(ny*0.6+0.62) + 20 cm ground-contact darkening (slightly brown)
  //   * zero-bake bevel edge wear: non-axis normals (max(|nx|,|ny|,|nz|) < 0.92) brightened (may exceed 1)
  //   opts: { seed, groundY = 0, contact = 0.2, wear = 0.26, ao = 1.0 }
  // ————————————————————————————————————————————————————————————
  function hash1(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }
  function bakeVertexFX(geo, opts = {}) {
    const { seed = 1, groundY = 0, contact = 0.2, wear = 0.26, ao = 1.0 } = opts;
    const pos = geo.attributes.position;
    const nor = geo.attributes.normal;
    if (!nor) { geo.computeVertexNormals(); }
    const nAttr = geo.attributes.normal;
    const col = new Float32Array(pos.count * 3);
    const jitter = 1.0 + (hash1(seed * 7.31 + 1.7) * 2 - 1) * 0.10;
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      const ny = nAttr.getY(i);
      const nx = Math.abs(nAttr.getX(i)), nz = Math.abs(nAttr.getZ(i));
      const maxc = Math.max(nx, Math.abs(ny), nz);
      const hemi = 0.76 + 0.24 * Math.min(1, Math.max(0, ny * 0.6 + 0.62));
      const m = contact > 0 ? Math.min(1, Math.max(0, 1 - (y - groundY) / contact)) : 0;
      let r = jitter * hemi;
      let g = r;
      let b2 = r;
      const aoMix = 1 + (Math.min(1, Math.max(0, ao)) - 1); // 1 -> unchanged
      // ground contact: darken + slightly brown
      const dark = 1 - 0.26 * m;
      r *= dark; g *= dark; b2 *= dark;
      r = r * 1 + g * 0 + 0; // no-op keep
      g *= 1 - 0.05 * m;
      b2 *= 1 - 0.11 * m;
      // bevel wear: non-axis normals
      const w = Math.min(1, Math.max(0, (0.97 - maxc) / 0.17));
      const mult = 1 + wear * w;
      r *= mult; g *= mult; b2 *= mult;
      const k = 1 + (aoMix - 1) * 0; // reserved
      col[i * 3] = r * k;
      col[i * 3 + 1] = g * k;
      col[i * 3 + 2] = b2 * k;
    }
    geo.setAttribute('color', new T.BufferAttribute(col, 3));
    return geo;
  }

  // ————————————————————————————————————————————————————————————
  // Transform helper: clone geometry and apply position/rotation/scale (returns new geometry)
  // ————————————————————————————————————————————————————————————
  function xform(geo, { pos = [0, 0, 0], rot = [0, 0, 0], scl = [1, 1, 1] } = {}) {
    const m = new T.Matrix4().compose(
      new T.Vector3(pos[0], pos[1], pos[2]),
      new T.Quaternion().setFromEuler(new T.Euler(rot[0], rot[1], rot[2], 'YXZ')),
      new T.Vector3(scl[0], scl[1], scl[2])
    );
    const g = geo.clone();
    g.applyMatrix4(m);
    return g;
  }

  // ————————————————————————————————————————————————————————————
  // mergeStatic — global static merge grouped by (material.uuid, castShadow, receiveShadow, layer).
  // Stages meshes from `root` (a staging Group with identity world transform) into merged meshes on `scene`.
  // Subtrees flagged userData.noMerge are left untouched (caller keeps them as dynamic objects).
  // Returns { meshes, tris, buckets }.
  // ————————————————————————————————————————————————————————————
  function mergeStatic(root, scene) {
    root.updateMatrixWorld(true);
    const buckets = new Map();
    const skipMeshes = new Set();
    const walk = (obj, inNoMerge) => {
      const nm = inNoMerge || obj.userData.noMerge === true;
      if (obj.isMesh) {
        if (nm) { skipMeshes.add(obj); }
        else {
          const mat = obj.material;
          const nr = obj.userData.noReflect === true ? 1 : 0; // Phase 11d: outer-zone kit merged into its own (no-mirror) bucket
          const key = `${mat.uuid}|${obj.castShadow ? 1 : 0}|${obj.receiveShadow ? 1 : 0}|${obj.layers.mask}|${nr}`;
          let b = buckets.get(key);
          if (!b) { b = { mat, cast: obj.castShadow, recv: obj.receiveShadow, layer: obj.layers.mask, noReflect: nr === 1, list: [] }; buckets.set(key, b); }
          let g = obj.geometry.index ? obj.geometry.toNonIndexed() : obj.geometry.clone();
          g.applyMatrix4(obj.matrixWorld);
          if (!g.attributes.uv) meterUV(g);
          if (!g.attributes.color) {
            const c = new Float32Array(g.attributes.position.count * 3).fill(1);
            g.setAttribute('color', new T.BufferAttribute(c, 3));
          }
          if (!g.attributes.normal) g.computeVertexNormals();
          // strip any extra attributes that break merge
          for (const name of Object.keys(g.attributes)) if (!['position', 'normal', 'uv', 'color'].includes(name)) g.deleteAttribute(name);
          b.list.push(g);
        }
      }
      for (const ch of obj.children) walk(ch, nm);
    };
    walk(root, false);

    let tris = 0;
    const noReflectMeshes = [];
    for (const b of buckets.values()) {
      const merged = b.list.length === 1 ? b.list[0] : mergeGeometries(b.list, false);
      for (const g of b.list) if (g !== merged) g.dispose();
      const mesh = new T.Mesh(merged, b.mat);
      mesh.castShadow = b.cast;
      mesh.receiveShadow = b.recv;
      mesh.layers.mask = b.layer;
      if (b.mat.userData && b.mat.userData.decal) { mesh.renderOrder = 2; mesh.castShadow = false; }
      if (b.noReflect) { mesh.userData.noReflect = true; noReflectMeshes.push(mesh); }
      mesh.name = `Merged:${b.mat.name || 'mat'}${b.noReflect ? ':outer' : ''}`;
      mesh.matrixAutoUpdate = false;
      scene.add(mesh);
      tris += merged.attributes.position.count / 3;
    }
    return { meshes: buckets.size, tris, buckets: buckets.size, skipped: skipMeshes.size, noReflectMeshes };
  }

  return {
    meterUV, chamferBox, roundedBox, loft, lathe, extrude, tube, strut, beam, softBox, torus, cylinder,
    bakeVertexFX, xform, mergeStatic,
  };
}
