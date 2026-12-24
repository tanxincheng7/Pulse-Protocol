// vfx/atlases.js — fully procedural DataTexture atlases for the 5-DC combat VFX pools (zero external assets):
//   decals  : 3 × 512² (Color / ORM / Height→Normal), 2×2 tiles { metal, concrete, scorch, glass }
//   smoke   : 256² 4×4 soft puff shapes (alpha)
//   additive: 256² 4×4 glow / spark / star / ring / droplet / flame shapes

function hash2(x, y) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function vnoise(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y);
  let fx = x - ix, fy = y - iy;
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy), b = hash2(ix + 1, iy), c = hash2(ix, iy + 1), d = hash2(ix + 1, iy + 1);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}
function fbm(x, y, oct = 4) {
  let v = 0, a = 0.5, f = 1;
  for (let i = 0; i < oct; i++) { v += a * vnoise(x * f, y * f); f *= 2.03; a *= 0.5; }
  return v;
}
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const mix = (a, b, t) => a + (b - a) * t;

function makeTex(T, data, size, srgb) {
  const tex = new T.DataTexture(data, size, size, T.RGBAFormat, T.UnsignedByteType);
  tex.colorSpace = srgb ? T.SRGBColorSpace : T.NoColorSpace;
  tex.wrapS = T.ClampToEdgeWrapping; tex.wrapT = T.ClampToEdgeWrapping;
  tex.minFilter = T.LinearMipmapLinearFilter; tex.magFilter = T.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

// ————————————————————————————————————————————————————————————
// Decal atlas: tiles [metal, concrete, scorch, glass]
// ————————————————————————————————————————————————————————————
export function makeDecalAtlases(T) {
  const S = 256, W = S * 2;
  const color = new Uint8Array(W * W * 4);
  const orm = new Uint8Array(W * W * 4);
  const height = new Float32Array(W * W);
  const put = (arr, i, r, g, b, a) => { arr[i] = Math.max(0, Math.min(255, r)); arr[i + 1] = Math.max(0, Math.min(255, g)); arr[i + 2] = Math.max(0, Math.min(255, b)); arr[i + 3] = Math.max(0, Math.min(255, a)); };

  for (let ty = 0; ty < 2; ty++) for (let tx = 0; tx < 2; tx++) {
    const tile = ty * 2 + tx;
    for (let py = 0; py < S; py++) for (let px = 0; px < S; px++) {
      const u = (px + 0.5) / S * 2 - 1, v = (py + 0.5) / S * 2 - 1;
      const r = Math.hypot(u, v);
      const ang = Math.atan2(v, u);
      const n1 = fbm(u * 4 + tile * 7.3 + 2.1, v * 4 + tile * 3.7 + 5.2, 4);
      const n2 = fbm(u * 11 + tile * 1.9, v * 11 + tile * 9.1, 3);
      const idx = ((ty * S + py) * W + (tx * S + px));
      const ci = idx * 4;
      let cr = 0, cg = 0, cb = 0, ca = 0, ao = 1, ro = 0.8, me = 0, h = 0.5;

      if (tile === 0) {
        // ——— metal bullet impact: punched crater + bright torn rim + radial scratches ———
        const scratches = smooth(0.52, 0.86, vnoise(ang * 9.0 + 4.0, r * 3.2 + tile) * 0.6 + vnoise(ang * 23.0, r * 7.0) * 0.4) * smooth(0.86, 0.35, r) * smooth(0.07, 0.14, r);
        const rim = smooth(0.40, 0.24, r) * smooth(0.10, 0.24, r);
        const crater = smooth(0.24, 0.06, r);
        const mask = Math.max(smooth(0.60, 0.36, r + (n2 - 0.5) * 0.18), scratches * 0.9);
        const bright = 165 + 55 * n2;
        cr = mix(48, bright, rim * 0.95 + scratches * 0.75); cg = mix(50, bright + 2, rim * 0.95 + scratches * 0.75); cb = mix(54, bright + 8, rim * 0.95 + scratches * 0.75);
        cr = mix(cr, 12, crater); cg = mix(cg, 13, crater); cb = mix(cb, 15, crater);
        ca = clamp01(mask) * 255;
        ao = 1 - 0.7 * crater - 0.18 * scratches;
        ro = mix(0.62, 0.34, clamp01(rim + crater * 0.5)) + (n2 - 0.5) * 0.1;
        me = mix(0.55, 1.0, clamp01(smooth(0.44, 0.26, r)));
        h = 0.5 - 0.42 * smooth(0.24, 0.03, r) + 0.24 * smooth(0.32, 0.2, r) * smooth(0.08, 0.2, r) + (scratches - 0.3) * 0.14 + (n2 - 0.5) * 0.08;
      } else if (tile === 1) {
        // ——— concrete impact: pale crushed crater + spalled dust ring + radial fracture lines ———
        const edge = 0.74 + (n1 - 0.5) * 0.30;
        const chip = smooth(edge, edge - 0.09, r);
        const crater = smooth(0.30, 0.07, r + (n2 - 0.5) * 0.10);
        const crackMask = 0;
        // 6 radial cracks
        let cracks = 0;
        for (let k = 0; k < 6; k++) {
          const a0 = (k / 6) * Math.PI * 2 + hash2(k + 3, tile + 11) * 0.9;
          let da = ang - a0; while (da > Math.PI) da -= Math.PI * 2; while (da < -Math.PI) da += Math.PI * 2;
          const wob = (n2 - 0.5) * 0.22;
          const w = 0.028 * (1 - r * 0.7);
          cracks = Math.max(cracks, smooth(w, 0.0, Math.abs(da * r + wob * 0.25)) * smooth(0.08, 0.2, r) * smooth(0.98, 0.72, r) * smooth(0.45, 0.6, vnoise(k * 3.7 + r * 6.0, k + 2.0)));
        }
        const mask = Math.max(chip, cracks * 0.9);
        const grit = 0.78 + 0.34 * n2;
        cr = mix(156 * grit, 168 * grit, crater * 0.3);
        cg = mix(148 * grit, 160 * grit, crater * 0.3);
        cb = mix(136 * grit, 146 * grit, crater * 0.3);
        // spalled bright lip around the pit, jet-black pit core, dark fracture lines
        const lip = smooth(0.42, 0.3, r) * smooth(0.18, 0.3, r);
        cr = mix(cr, 200, lip * 0.35); cg = mix(cg, 192, lip * 0.35); cb = mix(cb, 176, lip * 0.35);
        cr = mix(cr, 34, crater * 0.92); cg = mix(cg, 32, crater * 0.92); cb = mix(cb, 29, crater * 0.92);
        cr = mix(cr, 30, cracks * 0.9); cg = mix(cg, 28, cracks * 0.9); cb = mix(cb, 26, cracks * 0.9);
        ca = clamp01(mask) * 255;
        ao = 1 - 0.55 * crater - 0.25 * cracks;
        ro = 0.9 - crater * 0.08;
        me = 0.0;
        h = 0.5 - 0.4 * smooth(0.26, 0.02, r) + 0.16 * smooth(edge, edge - 0.16, r) * smooth(0.1, 0.3, r) - 0.22 * cracks + (n2 - 0.5) * 0.16;
      } else if (tile === 2) {
        // ——— scorch: refined fine-grained blast soot — feathery fractal edge, radial streak fingers, soft
        // semi-transparent lid — reads as scorched paint, not a solid black blob ———
        const nEdge = vnoise(ang * 7.0 + tile * 3.1, r * 5.0 + 1.7) * 0.6 + vnoise(ang * 19.0, r * 11.0) * 0.4;
        const edge = 0.70 + (n1 - 0.5) * 0.30 + (nEdge - 0.5) * 0.16;
        const m = smooth(edge, edge - 0.42, r + (nEdge - 0.5) * 0.12);
        const core = smooth(0.30, 0.04, r + (n2 - 0.5) * 0.08);
        const streak = smooth(0.52, 0.86, vnoise(ang * 14.0 + 2.0, r * 3.2)) * smooth(0.82, 0.22, r) * 0.55;
        cr = mix(36, 15, core) + (n2 - 0.5) * 12 + streak * 14;
        cg = mix(30, 12, core) + (n2 - 0.5) * 10 + streak * 9;
        cb = mix(25, 10, core) + (n2 - 0.5) * 8 + streak * 5;
        const ember = smooth(0.62, 0.86, vnoise(ang * 11.0, r * 15.0)) * smooth(0.46, 0.68, r) * smooth(0.88, 0.66, r) * 0.32;
        cr = mix(cr, 104, ember); cg = mix(cg, 58, ember); cb = mix(cb, 30, ember);
        ca = m * (0.56 + 0.24 * n2 * (0.7 + 0.3 * streak) + 0.16 * core) * 255;
        ao = 1 - 0.28 * core - 0.10 * streak; ro = 0.95; me = 0.0; h = 0.5 + (n2 - 0.5) * 0.06 + streak * 0.04;
      } else {
        // ——— glass impact: central puncture + radial cracks + concentric arcs ———
        const hole = smooth(0.12, 0.05, r + (n2 - 0.5) * 0.05);
        let cracks = 0, arcs = 0;
        for (let k = 0; k < 9; k++) {
          const a0 = (k / 9) * Math.PI * 2 + hash2(k + 5, 21) * 0.6;
          let da = ang - a0; while (da > Math.PI) da -= Math.PI * 2; while (da < -Math.PI) da += Math.PI * 2;
          cracks = Math.max(cracks, smooth(0.02, 0.0, Math.abs(da) * Math.max(r, 0.06)) * smooth(0.04, 0.12, r) * smooth(0.92, 0.5, r) * (0.55 + 0.45 * smooth(0.4, 0.62, vnoise(k * 2.3 + r * 7.0, 2.0))));
        }
        for (const rr of [0.31, 0.52, 0.74]) arcs = Math.max(arcs, smooth(0.03, 0.0, Math.abs(r - rr - (n2 - 0.5) * 0.05)) * smooth(0.45, 0.75, vnoise(ang * 3.0 + rr * 9.0, rr * 4.0)) * 0.8);
        const mask = Math.max(hole, cracks * 0.9, arcs * 0.75);
        cr = mix(205, 238, hole); cg = mix(222, 244, hole); cb = mix(232, 250, hole);
        ca = clamp01(mask) * 255;
        ao = 1; ro = 0.16 + 0.2 * n2; me = 0.25;
        h = 0.5 - 0.5 * hole + 0.12 * cracks;
      }
      put(color, ci, cr, cg, cb, ca);
      put(orm, ci, ao * 255, ro * 255, me * 255, 255);
      height[idx] = clamp01(h);
    }
  }
  // height → tangent-space normal
  const normal = new Uint8Array(W * W * 4);
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
    const hl = height[y * W + Math.max(0, x - 1)], hr = height[y * W + Math.min(W - 1, x + 1)];
    const hu = height[Math.max(0, y - 1) * W + x], hd = height[Math.min(W - 1, y + 1) * W + x];
    const k = 3.6;
    let nx = (hl - hr) * k, ny = (hu - hd) * k, nz = 1;
    const l = Math.hypot(nx, ny, nz);
    const i = (y * W + x) * 4;
    normal[i] = (nx / l * 0.5 + 0.5) * 255; normal[i + 1] = (ny / l * 0.5 + 0.5) * 255; normal[i + 2] = (nz / l * 0.5 + 0.5) * 255; normal[i + 3] = 255;
  }
  return {
    color: makeTex(T, color, W, true),
    orm: makeTex(T, orm, W, false),
    normal: makeTex(T, normal, W, false),
    size: W,
  };
}

// ————————————————————————————————————————————————————————————
// Smoke / dust atlas: 4×4 tiles (256²) — rgba white, alpha = puff silhouette
// ————————————————————————————————————————————————————————————
export function makeSmokeAtlas(T) {
  const S = 256, N = 4, C = S / N;
  const data = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const tx = Math.floor(x / C), ty = Math.floor(y / C);
    const tile = ty * N + tx;
    const u = ((x % C) + 0.5) / C * 2 - 1, v = ((y % C) + 0.5) / C * 2 - 1;
    const r = Math.hypot(u, v);
    const seed = tile * 13.7 + 3.3;
    const big = fbm(u * 2.2 + seed, v * 2.2 + seed * 0.7, 4);
    const det = fbm(u * 6.0 + seed * 1.3, v * 6.0 - seed, 3);
    // wispy billow: radial falloff displaced by fbm; denser toward the middle
    const rad = r + (big - 0.5) * 0.75 + (det - 0.5) * 0.25 + 0.08;
    let a = smooth(1.0, 0.12, rad);
    a = Math.pow(clamp01(a), 1.25);
    // wispy holes for variants 4..15
    if (tile >= 4) {
      const hole = smooth(0.52, 0.78, fbm(u * 3.1 + seed * 2.1, v * 3.1 + 4.0, 3));
      a *= 1 - hole * 0.55;
    }
    const shade = 0.78 + 0.22 * det;
    // 3px inner padding fade so mipmaps never bleed between tiles
    const ex = Math.min((x % C), C - 1 - (x % C)) / 3, ey = Math.min((y % C), C - 1 - (y % C)) / 3;
    a *= clamp01(Math.min(ex, ey));
    const i = (y * S + x) * 4;
    data[i] = 255 * shade; data[i + 1] = 255 * shade; data[i + 2] = 255 * shade; data[i + 3] = clamp01(a) * 255;
  }
  return makeTex(T, data, S, false);
}

// ————————————————————————————————————————————————————————————
// Additive atlas: 4×4 tiles (256²) — rgb = intensity shape, alpha = shape
//   0 soft glow · 1 spark streak · 2 four-point star · 3 ring · 4 droplet · 5 flame wisp
//   6 halo · 7 ember · 8 hot core · 9 splash burst · 10 ripple ring · 11 soft disc · 12 cross flare · 13 spray · 14 sparkle · 15 mist
// ————————————————————————————————————————————————————————————
export function makeAdditiveAtlas(T) {
  const S = 256, N = 4, C = S / N;
  const data = new Uint8Array(S * S * 4);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const tx = Math.floor(x / C), ty = Math.floor(y / C);
    const tile = ty * N + tx;
    const u = ((x % C) + 0.5) / C * 2 - 1, v = ((y % C) + 0.5) / C * 2 - 1;
    const r = Math.hypot(u, v);
    const ang = Math.atan2(v, u);
    const n = fbm(u * 5.0 + tile * 3.1, v * 5.0 + tile * 1.7, 3);
    let a = 0;
    if (tile === 0) a = Math.exp(-r * r * 3.6);
    else if (tile === 1) { // velocity sprite: bright head near v=+0.4 tapering down to -0.8
      const w = mix(0.42, 0.08, clamp01((v + 1) * 0.5));
      a = Math.exp(-(u * u) / (w * w * 0.55)) * smooth(-1.0, 0.35, v) * smooth(1.0, 0.55, v) * (0.55 + 0.45 * Math.exp(-Math.max(0, v - 0.2) * 6.0));
      a = Math.max(a, Math.exp(-(u * u + (v - 0.28) * (v - 0.28)) * 26.0));
    } else if (tile === 2) { // 4-point star
      const sp = Math.pow(Math.abs(Math.cos(ang * 2.0)), 14.0) * smooth(1.0, 0.0, r);
      a = Math.exp(-r * r * 9.0) * 1.2 + sp * 0.9 + Math.exp(-r * 4.4) * 0.35;
    } else if (tile === 3) { // ripple ring with soft noise
      const rr = 0.66 + (n - 0.5) * 0.05;
      a = Math.exp(-Math.pow((r - rr) / 0.085, 2)) * 0.95 + Math.exp(-Math.pow((r - 0.40) / 0.07, 2)) * 0.28;
      a *= smooth(0.98, 0.86, r);
    } else if (tile === 4) { // droplet: teardrop (tail up)
      const tx0 = u, ty0 = v + 0.22;
      const head = Math.exp(-(tx0 * tx0 + ty0 * ty0) * 13.0);
      const tail = Math.exp(-(u * u) / (0.02 * (1.2 - v * 0.6))) * smooth(-0.1, 0.35, v) * smooth(0.92, 0.4, v) * 0.75;
      a = Math.max(head, tail);
    } else if (tile === 5) { // flame tongue pointing up (+v)
      const t = clamp01((v + 1) * 0.5);
      const width = (0.42 * Math.pow(1 - t, 0.7) + 0.04) * (0.7 + 0.5 * n);
      a = (1 - smooth(width * 0.45, width, Math.abs(u))) * smooth(-0.98, -0.72, v) * smooth(1.0, 0.55, v);
      a *= 0.55 + 0.6 * n;
    } else if (tile === 6) { // soft halo ring
      a = Math.exp(-Math.pow((r - 0.5) / 0.3, 2)) * 0.8 + Math.exp(-r * r * 2.2) * 0.35;
      a *= smooth(1.0, 0.86, r);
    } else if (tile === 7) { // ember dot + tiny tail
      const tail = Math.exp(-(u * u * 34.0)) * smooth(0.35, 0.0, v) * smooth(-0.85, -0.1, v) * 0.5;
      a = Math.exp(-(u * u + v * v) * 22.0) + tail;
    } else if (tile === 8) { // hot core
      a = Math.exp(-r * r * 9.0) * 1.3 + Math.exp(-r * r * 2.2) * 0.4;
    } else if (tile === 9) { // splash burst: irregular spikes
      let sp = 0;
      for (let k = 0; k < 7; k++) {
        const a0 = (k / 7) * Math.PI * 2 + hash2(k, 31) * 0.7;
        let da = ang - a0; while (da > Math.PI) da -= Math.PI * 2; while (da < -Math.PI) da += Math.PI * 2;
        sp += Math.pow(Math.max(0, 1 - Math.abs(da) * 3.2), 6) * Math.pow(Math.max(0, 1 - r * (0.75 + hash2(k, 5) * 0.5)), 1.4);
      }
      a = clamp01(sp * 0.6 + Math.exp(-r * r * 14.0) * 0.7);
    } else if (tile === 10) { // water ripple ring: thin crisp ring
      a = Math.exp(-Math.pow((r - 0.74) / 0.05, 2)) * 0.95 + Math.exp(-Math.pow((r - 0.52) / 0.045, 2)) * 0.25;
      a *= smooth(0.99, 0.9, r);
    } else if (tile === 11) { // soft disc with noisy edge
      a = smooth(0.92, 0.35, r + (n - 0.5) * 0.3) * 0.75;
    } else if (tile === 12) { // thin cross flare
      const h = Math.exp(-(v * v) * 90.0) * Math.exp(-u * u * 2.6);
      const vv = Math.exp(-(u * u) * 90.0) * Math.exp(-v * v * 2.6);
      a = Math.max(h, vv) * 0.9 + Math.exp(-r * r * 24.0) * 0.8;
    } else if (tile === 13) { // spray of droplets
      let s = 0;
      for (let k = 0; k < 9; k++) {
        const a0 = hash2(k, 71 + tile) * Math.PI * 2, rr = 0.25 + hash2(k, 33) * 0.62;
        const cx = Math.cos(a0) * rr, cy = Math.sin(a0) * rr;
        s += Math.exp(-((u - cx) * (u - cx) + (v - cy) * (v - cy)) * 60.0) * (0.6 + hash2(k, 9) * 0.4);
      }
      a = clamp01(s);
    } else if (tile === 14) { // sparkle 8-point
      const sp = Math.pow(Math.abs(Math.cos(ang * 4.0)), 18.0) * smooth(0.95, 0.0, r);
      a = Math.exp(-r * r * 16.0) * 1.1 + sp * 0.8;
    } else { // mist / soft irregular cloud
      a = smooth(0.95, 0.2, r + (n - 0.5) * 0.55) * 0.55;
    }
    // 3px inner padding fade
    const ex = Math.min((x % C), C - 1 - (x % C)) / 3, ey = Math.min((y % C), C - 1 - (y % C)) / 3;
    a = clamp01(a) * clamp01(Math.min(ex, ey, 1));
    const i = (y * S + x) * 4;
    // hot shapes (0..3, 5, 7..10, 12, 14) lean warm-white in rgb; sample multiplies particle tint
    data[i] = 255; data[i + 1] = 255; data[i + 2] = 255; data[i + 3] = a * 255;
  }
  return makeTex(T, data, S, false);
}
