// GPU bake shaders (Phase 3): shared seamless periodic noise library + 23 surf(uv) families +
// Pass-1 3-attachment MRT output + Pass-2 8-neighbour height -> normal derivation + copy pass.
// All bake passes are THREE.RawShaderMaterial + GLSL3 rendered on a fullscreen triangle (no CPU pixel baking).

import { MATERIAL_FAMILIES } from '../core/tables/material-recipes.js';

export const FAMILY_INDEX = Object.freeze(
  Object.fromEntries(MATERIAL_FAMILIES.map((name, i) => [name, i]))
);

export const FULLSCREEN_VS = /* glsl */`
precision highp float;
in vec3 position;
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// ————————————————————————————————————————————————————————————————
// Shared noise library — periodic via pcg3 + mod(cell, per); any integer frequency tiles 100% seamlessly.
// ————————————————————————————————————————————————————————————————
const NOISE_LIB = /* glsl */`
// PCG3 (Jarzynski & Olano 2020) integer hash -> 3 floats in [0,1)
vec3 slPcg3f(vec3 key) {
  uvec3 v = uvec3(ivec3(floor(key)));
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return vec3(v) * (1.0 / 4294967296.0);
}
float slHash1(vec2 cell, vec2 per, float seed) {
  vec2 c = mod(cell, per);
  return slPcg3f(vec3(c, seed + 11.0)).x;
}
vec2 slHash2(vec2 cell, vec2 per, float seed) {
  vec2 c = mod(cell, per);
  return slPcg3f(vec3(c, seed + 37.0)).yz;
}

// Periodic gradient noise gn(): uv in [0,1) tile, per = integer cells per tile (vec2 allows anisotropy).
float slGn(vec2 uv, vec2 per, float seed) {
  vec2 p = uv * per;
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 ga = slHash2(i, per, seed) * 2.0 - 1.0;
  vec2 gb = slHash2(i + vec2(1.0, 0.0), per, seed) * 2.0 - 1.0;
  vec2 gc = slHash2(i + vec2(0.0, 1.0), per, seed) * 2.0 - 1.0;
  vec2 gd = slHash2(i + vec2(1.0, 1.0), per, seed) * 2.0 - 1.0;
  float va = dot(ga, f);
  float vb = dot(gb, f - vec2(1.0, 0.0));
  float vc = dot(gc, f - vec2(0.0, 1.0));
  float vd = dot(gd, f - vec2(1.0, 1.0));
  return mix(mix(va, vb, u.x), mix(vc, vd, u.x), u.y) * 1.6;
}

// Periodic fbm — each octave doubles the integer frequency, staying seamless. Returns ~[-1,1].
float slFbm(vec2 uv, vec2 per, int oct, float seed, float gain) {
  float s = 0.0;
  float a = 1.0;
  float norm = 0.0;
  vec2 pr = per;
  for (int i = 0; i < 6; i++) {
    if (i >= oct) break;
    s += a * slGn(uv, pr, seed + float(i) * 13.0);
    norm += a;
    a *= gain;
    pr *= 2.0;
  }
  return s / max(norm, 1e-5);
}

// Periodic Voronoi: returns (F1, F2) in cell units.
vec2 slVor(vec2 uv, vec2 per, float seed) {
  vec2 p = uv * per;
  vec2 i = floor(p);
  vec2 f = fract(p);
  float f1 = 8.0;
  float f2 = 8.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 o = slHash2(i + g, per, seed + 3.0);
      vec2 d = g + o - f;
      float dist = dot(d, d);
      if (dist < f1) { f2 = f1; f1 = dist; } else if (dist < f2) { f2 = dist; }
    }
  }
  return sqrt(vec2(f1, f2));
}

// Periodic random straight scratches (one random segment per cell, 3x3 neighbourhood search) -> thin-line mask 0..1.
float slScr(vec2 uv, vec2 per, float seed) {
  vec2 p = uv * per;
  vec2 i = floor(p);
  vec2 f = fract(p);
  float best = 1e3;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 c = i + g;
      vec2 o = slHash2(c, per, seed + 1.0);
      vec2 o2 = slHash2(c, per, seed + 2.0);
      float ang = (o2.x - 0.5) * 3.14159;
      vec2 dir = vec2(cos(ang), sin(ang)) * (0.35 + o2.y * 0.45);
      vec2 mid = o * 0.6 + 0.2;
      vec2 pa = f - (g + mid - dir);
      vec2 ba = dir * 2.0;
      float hh = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
      best = min(best, length(pa - ba * hh));
    }
  }
  return clamp(1.0 - best / 0.035, 0.0, 1.0);
}

// linear-sRGB helper (0..255 sRGB-like values -> linear working space)
vec3 L(float r, float g, float b) {
  return pow(max(vec3(r, g, b) / 255.0, vec3(0.0)), vec3(2.2));
}

// Vertically stretched paint-flake field (cells wider in v -> flakes taller than wide). ~0..1.1
float slChipsF(vec2 uv, vec2 per, float seed) {
  return slFbm(uv, per, 3, seed, 0.52) * 0.5 + 0.5 + slFbm(uv, per * 2.0, 2, seed + 7.0, 0.5) * 0.12;
}

// Shared physical weathering: clustered damage (most of the panel stays clean), vertically stretched paint
// flakes exposing primer -> rust -> fresh steel, grime stains, and 4 downward rust runs (-V is down, so taps
// sample upward at uv + (0, i*0.034)).
void paintDmg(vec2 uv, float amt, out float chip, out float stain, out float run) {
  float cl = slFbm(uv, vec2(3.0, 2.0), 4, 21.0, 0.55) * 0.5 + 0.5;
  float cluster = smoothstep(0.58, 0.82, cl + (amt - 0.5) * 0.42);
  float fl = slChipsF(uv, vec2(20.0, 11.0), 5.0);
  float flake = smoothstep(0.56, 0.66, fl + (amt - 0.55) * 0.25);
  chip = clamp(cluster * flake * (0.45 + amt * 0.75), 0.0, 1.0);

  float streak = slFbm(uv, vec2(26.0, 2.0), 2, 41.0, 0.5) * 0.5 + 0.5;
  float rr = 0.0;
  for (int i = 1; i <= 4; i++) {
    float fi = float(i);
    float f2 = slChipsF(uv + vec2(0.0, fi * 0.034), vec2(20.0, 11.0), 5.0);
    rr += smoothstep(0.60, 0.70, f2) * (1.0 - fi * 0.18);
  }
  run = clamp(rr * (0.30 + 0.70 * streak) * (0.35 + amt), 0.0, 1.0);
  stain = clamp(smoothstep(0.35, 0.85, cluster) * (slFbm(uv, vec2(6.0, 3.0), 3, 31.0, 0.6) * 0.5 + 0.5) * 0.8, 0.0, 1.0);
}
`;

// ————————————————————————————————————————————————————————————————
// 22 baked surf families (+ emissive/water handled below). Surf = { alb(linear, pre-uBaseCol), tintA, ao, rough, metal, h }
// ————————————————————————————————————————————————————————————————
const FAMILIES = /* glsl */`
struct Surf { vec3 alb; float tintA; float ao; float rough; float metal; float h; };

Surf mkSurf(vec3 alb, float tintA, float ao, float rough, float metal, float h) {
  Surf s;
  s.alb = alb; s.tintA = tintA; s.ao = ao; s.rough = rough; s.metal = metal; s.h = h;
  return s;
}

// 03 paint — tintable paint layer (o0.a = intact paint coverage); under-layer = primer -> rust -> bright steel
Surf surf_paint(vec2 uv) {
  float chip, stain, run;
  paintDmg(uv, 0.56, chip, stain, run);
  float cl = smoothstep(0.58, 0.82, (slFbm(uv, vec2(3.0, 2.0), 4, 21.0, 0.55) * 0.5 + 0.5) + (0.56 - 0.5) * 0.42);
  float fl = slChipsF(uv, vec2(20.0, 11.0), 5.0);
  float primerM = smoothstep(0.50, 0.60, fl);
  float rustM = smoothstep(0.57, 0.66, fl);
  float steelM = smoothstep(0.67, 0.75, fl);
  float mask = cl * smoothstep(0.0, 0.4, primerM);

  vec3 primerCol = L(132.0, 128.0, 120.0);
  float rv = slFbm(uv, vec2(30.0, 16.0), 3, 51.0, 0.6) * 0.5 + 0.5;
  vec3 rustCol = mix(L(116.0, 60.0, 26.0), L(72.0, 34.0, 14.0), rv);
  rustCol *= 0.8 + 0.4 * (slFbm(uv, vec2(9.0, 5.0), 3, 55.0, 0.5) * 0.5 + 0.5);
  vec3 under = primerCol;
  under = mix(under, rustCol, clamp(cl * rustM, 0.0, 1.0) * 0.95);
  under = mix(under, L(178.0, 182.0, 188.0), clamp(cl * steelM, 0.0, 1.0) * 0.9);

  vec3 alb = under;
  alb = mix(alb, L(60.0, 52.0, 44.0), stain * 0.35);
  float rn = slFbm(uv, vec2(40.0, 6.0), 2, 61.0, 0.5) * 0.5 + 0.5;
  alb = mix(alb, mix(L(120.0, 56.0, 22.0), L(84.0, 40.0, 16.0), rn), run * 0.85);

  float cover = clamp(1.0 - (mask * max(primerM, max(rustM, steelM)) + stain * 0.22 + run * 0.9), 0.0, 1.0);
  // o0.rgb must carry ONLY the exposed under-material (primer/rust/steel/grime/runs): multiply by (1 - cover) so
  // intact paint contributes zero grey. Runtime albedo = o0.rgb^2 + tint * o0.a  ->  pure saturated tint on paint.
  float underW = 1.0 - cover;
  float peel = slFbm(uv, vec2(28.0, 28.0), 2, 71.0, 0.5) * 0.5 + 0.5;
  Surf s;
  s.alb = alb * underW;
  s.tintA = cover;
  s.ao = 1.0 - 0.30 * chip - 0.18 * stain - 0.12 * run;
  s.rough = mix(uRough, 0.88, clamp(clamp(cl * rustM, 0.0, 1.0) + run * 0.9, 0.0, 1.0));
  s.rough = mix(s.rough, 0.42, clamp(cl * steelM, 0.0, 1.0) * 0.8);
  s.metal = mix(uMetal, 0.85, clamp(cl * steelM, 0.0, 1.0) * 0.9);
  s.h = 0.68 + peel * 0.10 - mask * 0.28 - run * 0.10 + clamp(cl * rustM, 0.0, 1.0) * 0.06 * rv;
  return s;
}

// 02 concrete — poured concrete: aggregate, pores, cracks, form seam, damp stains
Surf surf_concrete(vec2 uv) {
  float big = slFbm(uv, vec2(3.0, 3.0), 4, 101.0, 0.55);
  float mid = slFbm(uv, vec2(9.0, 9.0), 3, 102.0, 0.55);
  float fine = slFbm(uv, vec2(48.0, 48.0), 3, 103.0, 0.55);
  vec3 base = L(146.0, 146.0, 142.0) * (0.82 + 0.22 * (big * 0.5 + 0.5));
  base *= 0.9 + 0.2 * (mid * 0.5 + 0.5);
  vec2 v = slVor(uv, vec2(46.0, 46.0), 104.0);
  float pore = smoothstep(0.24, 0.05, v.x) * smoothstep(0.55, 0.35, slFbm(uv, vec2(8.0, 8.0), 2, 105.0, 0.5) * 0.5 + 0.5);
  base *= 1.0 - pore * 0.55;
  base += (slHash1(floor(uv * 120.0), vec2(120.0), 106.0) - 0.5) * 0.03;
  // hairline shrinkage cracks, revealed only in patches — subtle cast-concrete, never cracked-tile Voronoi webs
  vec2 v2 = slVor(uv, vec2(4.0, 4.0), 107.0);
  float crackMask = smoothstep(0.50, 0.82, slFbm(uv, vec2(2.0, 2.0), 3, 108.0, 0.5) * 0.5 + 0.5);
  float crack = smoothstep(0.016, 0.0, v2.y - v2.x) * crackMask;
  base *= 1.0 - crack * 0.30;
  float seam = smoothstep(0.012, 0.0, abs(fract(uv.y) - 0.5) - 0.488);
  base *= 1.0 - seam * 0.22;
  float stain = smoothstep(0.55, 0.85, slFbm(uv, vec2(2.0, 1.0), 3, 109.0, 0.55) * 0.5 + 0.5 + slFbm(uv, vec2(5.0, 2.0), 2, 110.0, 0.5) * 0.2) * 0.35;
  base *= 1.0 - stain;
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 1.0 - pore * 0.35 - crack * 0.13;
  s.rough = clamp(uRough + (mid * 0.5) * 0.12 + pore * 0.08 - stain * 0.1 + crack * 0.06, 0.03, 1.0);
  s.metal = 0.0;
  s.h = 0.55 + mid * 0.12 + fine * 0.06 - pore * 0.30 - crack * 0.12 - seam * 0.12;
  return s;
}

// 01 asphalt — dark bitumen with exposed aggregate, cracks, oil blotches
Surf surf_asphalt(vec2 uv) {
  float patchN = slFbm(uv, vec2(2.0, 2.0), 4, 121.0, 0.55);
  vec3 tar = L(38.0, 38.0, 42.0) * (0.8 + 0.35 * (patchN * 0.5 + 0.5));
  // finer, sparser exposed aggregate: reads as smooth damp asphalt, not pebble-studded gravel
  vec2 va = slVor(uv, vec2(46.0, 46.0), 122.0);
  float stone = smoothstep(0.27, 0.10, va.x);
  float stoneHue = slHash1(floor(uv * 46.0), vec2(46.0), 123.0);
  vec3 stoneCol = mix(L(56.0, 58.0, 62.0), L(88.0, 88.0, 86.0), stoneHue);
  vec3 alb = mix(tar, stoneCol, stone * 0.40);
  float fineN = slFbm(uv, vec2(64.0, 64.0), 2, 124.0, 0.5);
  alb *= 0.88 + 0.24 * (fineN * 0.5 + 0.5);
  vec2 vc = slVor(uv, vec2(3.0, 3.0), 125.0);
  float crack = smoothstep(0.026, 0.0, vc.y - vc.x) * smoothstep(0.3, 0.6, slFbm(uv, vec2(1.5, 1.5), 3, 126.0, 0.5) * 0.5 + 0.5);
  alb *= 1.0 - crack * 0.42;
  float oil = smoothstep(0.62, 0.8, slFbm(uv, vec2(2.0, 2.0), 3, 127.0, 0.55) * 0.5 + 0.5) * 0.5;
  alb *= 1.0 - oil * 0.35;
  Surf s;
  s.alb = alb; s.tintA = 0.0;
  s.ao = 1.0 - crack * 0.32;
  s.rough = clamp(uRough - stone * 0.06 + (patchN * 0.5) * 0.1 - oil * 0.22, 0.03, 1.0);
  s.metal = 0.0;
  s.h = 0.45 + stone * 0.16 + fineN * 0.05 + patchN * 0.05 - crack * 0.20;
  return s;
}

// 05 metal — brushed / galvanized steel: spangle, scratches, light rust bloom
Surf surf_metal(vec2 uv) {
  float brush = slFbm(uv, vec2(6.0, 90.0), 3, 141.0, 0.55);
  vec2 vs = slVor(uv, vec2(14.0, 14.0), 142.0);
  float spangle = vs.x * 0.8;
  float scr = slScr(uv, vec2(5.0, 5.0), 143.0);
  float blot = slFbm(uv, vec2(4.0, 4.0), 3, 144.0, 0.55);
  vec3 base = L(150.0, 155.0, 160.0) * (0.80 + 0.25 * (blot * 0.5 + 0.5));
  base *= 0.88 + 0.30 * spangle;
  base *= 1.0 + brush * 0.12;
  base = mix(base, L(188.0, 192.0, 196.0), scr * 0.55);
  float rust = smoothstep(0.62, 0.85, slFbm(uv, vec2(5.0, 5.0), 3, 145.0, 0.5) * 0.5 + 0.5) * 0.35;
  base = mix(base, L(112.0, 66.0, 34.0), rust);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 0.9 + 0.1 * (blot * 0.5 + 0.5);
  s.rough = clamp(uRough + (blot * 0.5) * 0.12 + rust * 0.4 - scr * 0.1, 0.03, 1.0);
  s.metal = mix(uMetal, 0.35, rust);
  s.h = 0.5 + brush * 0.07 + spangle * 0.10 - scr * 0.22 + rust * 0.04;
  return s;
}

// 06 treadplate — diamond plate: alternating lug orientation per cell, worn lug tops, dirty valleys
Surf surf_treadplate(vec2 uv) {
  vec2 c1 = uv * 16.0;
  vec2 a = fract(c1) - 0.5;
  float cell2 = mod(floor(c1.x) + floor(c1.y), 2.0);
  float lug = (cell2 < 0.5)
    ? smoothstep(0.55, 0.20, length(vec2(a.x * 2.2, a.y * 0.62)))
    : smoothstep(0.55, 0.20, length(vec2(a.y * 2.2, a.x * 0.62)));
  float wav = slFbm(uv, vec2(6.0, 6.0), 3, 151.0, 0.5) * 0.5 + 0.5;
  float grime = (1.0 - lug) * smoothstep(0.4, 0.8, slFbm(uv, vec2(8.0, 8.0), 3, 152.0, 0.55) * 0.5 + 0.5);
  vec3 base = L(140.0, 145.0, 150.0) * (0.82 + 0.2 * wav);
  base = mix(base * 0.72, L(178.0, 182.0, 188.0), lug);
  base = mix(base, L(60.0, 54.0, 46.0), grime * 0.55);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 1.0 - grime * 0.35;
  s.rough = clamp(mix(uRough + 0.2, uRough - 0.08, lug) + grime * 0.25, 0.03, 1.0);
  s.metal = mix(uMetal * 0.6, uMetal, lug);
  s.h = 0.30 + lug * 0.6 + wav * 0.06;
  return s;
}

// 13 corrugated — ribbed sheet: 10 ribs across u in height (normal map shows ribs), paint + rust in valleys
Surf surf_corrugated(vec2 uv) {
  float wave = sin(uv.x * 6.2831853 * 10.0);
  float rib = wave * 0.5 + 0.5;
  float chip, stain, run;
  paintDmg(uv, 0.5, chip, stain, run);
  float valley = 1.0 - smoothstep(0.25, 0.85, rib);
  float rv = slFbm(uv, vec2(7.0, 4.0), 3, 24.0, 0.55) * 0.5 + 0.5;
  float rustM = clamp(smoothstep(0.42, 0.72, rv) * (0.35 + 0.65 * valley) + chip * 0.5 + run * 0.8, 0.0, 1.0);
  vec3 rustCol = mix(L(112.0, 58.0, 26.0), L(70.0, 32.0, 14.0), slFbm(uv, vec2(26.0, 14.0), 3, 26.0, 0.55) * 0.5 + 0.5);
  vec3 primer = L(126.0, 122.0, 114.0);
  vec3 alb = mix(primer, rustCol, smoothstep(0.35, 0.8, rustM));
  alb = mix(alb, L(58.0, 50.0, 42.0), stain * 0.3);
  float cover = clamp(1.0 - rustM * 0.9 - stain * 0.2, 0.0, 1.0);
  float micro = slFbm(uv, vec2(30.0, 30.0), 2, 27.0, 0.5) * 0.5 + 0.5;
  Surf s;
  s.alb = alb * (1.0 - cover);   // untinted albedo only where paint is missing (zero on intact paint)
  s.tintA = cover;
  s.ao = 1.0 - valley * 0.30 - stain * 0.12;
  s.rough = mix(clamp(uRough + 0.03 * (1.0 - valley), 0.03, 1.0), 0.88, smoothstep(0.3, 0.8, rustM));
  s.metal = mix(uMetal, 0.25, smoothstep(0.3, 0.8, rustM));
  s.h = 0.18 + rib * 0.62 + micro * 0.05 - rustM * 0.08;
  return s;
}

// 04 rust — heavy layered rust: color bands, flaking plates, pitting
Surf surf_rust(vec2 uv) {
  float a = slFbm(uv, vec2(5.0, 5.0), 4, 161.0, 0.6);
  float b = slFbm(uv, vec2(14.0, 14.0), 3, 162.0, 0.55);
  float big = a * 0.5 + 0.5;
  vec3 dark = L(52.0, 26.0, 12.0);
  vec3 mid  = L(118.0, 56.0, 22.0);
  vec3 lite = L(164.0, 92.0, 38.0);
  vec3 alb = mix(dark, mid, smoothstep(0.25, 0.65, big + b * 0.3));
  alb = mix(alb, lite, smoothstep(0.62, 0.9, big - b * 0.25) * 0.7);
  vec2 vf = slVor(uv, vec2(22.0, 22.0), 163.0);
  float plate = step(0.55, slHash1(floor(uv * 22.0), vec2(22.0), 164.0));
  float scaleEdge = smoothstep(0.12, 0.0, vf.y - vf.x);
  alb *= 0.82 + 0.30 * plate * smoothstep(0.5, 0.2, vf.x);
  alb *= 0.85 + 0.3 * (slFbm(uv, vec2(60.0, 60.0), 2, 165.0, 0.5) * 0.5 + 0.5);
  vec2 vp = slVor(uv, vec2(48.0, 48.0), 166.0);
  float pit = smoothstep(0.16, 0.04, vp.x) * step(0.6, slHash1(floor(uv * 48.0), vec2(48.0), 167.0));
  alb *= 1.0 - pit * 0.5;
  Surf s;
  s.alb = alb; s.tintA = 0.0;
  s.ao = 1.0 - pit * 0.4 - scaleEdge * 0.15;
  s.rough = clamp(uRough + b * 0.06, 0.03, 1.0);
  s.metal = max(uMetal, 0.04) * (1.0 - 0.5 * (b * 0.5 + 0.5));
  s.h = 0.45 + (a * 0.5 + 0.5) * 0.25 + plate * 0.15 + b * 0.1 - pit * 0.35 - scaleEdge * 0.15;
  return s;
}

// 07 gunmetal — dark parkerized weapon steel: machining lines, wear highlights, dust
Surf surf_gunmetal(vec2 uv) {
  float lathe = slFbm(uv, vec2(3.0, 70.0), 2, 171.0, 0.5);
  float wear = slFbm(uv, vec2(6.0, 6.0), 3, 172.0, 0.55);
  float scr = slScr(uv, vec2(6.0, 6.0), 173.0);
  vec3 base = L(54.0, 56.0, 62.0) * (0.85 + 0.3 * (wear * 0.5 + 0.5) + lathe * 0.15);
  base = mix(base, L(152.0, 155.0, 162.0), scr * 0.42 + smoothstep(0.55, 0.85, wear * 0.5 + 0.5) * 0.20);
  float dust = smoothstep(0.55, 0.85, slFbm(uv, vec2(10.0, 10.0), 3, 174.0, 0.5) * 0.5 + 0.5) * 0.25;
  base = mix(base, L(96.0, 94.0, 88.0), dust);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 1.0 - dust * 0.15;
  s.rough = clamp(uRough + lathe * 0.05 + dust * 0.3 - scr * 0.1, 0.03, 1.0);
  s.metal = clamp(uMetal * (1.0 - dust * 0.5), 0.0, 1.0);
  s.h = 0.5 + lathe * 0.12 + scr * 0.2 - dust * 0.05;
  return s;
}

// 08 polymer — stippled weapon polymer (hue from uBaseCol)
Surf surf_polymer(vec2 uv) {
  vec2 v = slVor(uv, vec2(60.0, 60.0), 181.0);
  float stip = smoothstep(0.5, 0.15, v.x);
  float wav = slFbm(uv, vec2(5.0, 5.0), 3, 182.0, 0.5);
  float scr = slScr(uv, vec2(4.0, 4.0), 183.0);
  vec3 base = uBaseCol * (0.82 + 0.28 * (wav * 0.5 + 0.5));
  base += vec3(0.012) * stip;
  base = mix(base, uBaseCol * 1.6 + 0.02, scr * 0.35);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 0.88 + 0.12 * stip;
  s.rough = clamp(uRough + (wav * 0.5) * 0.08 - scr * 0.1, 0.03, 1.0);
  s.metal = 0.0;
  s.h = 0.45 + stip * 0.4 + wav * 0.05;
  return s;
}

// 09 rubber — matte dark rubber with pebbles and dust film
Surf surf_rubber(vec2 uv) {
  float wav = slFbm(uv, vec2(4.0, 4.0), 3, 191.0, 0.5);
  float fine = slFbm(uv, vec2(40.0, 40.0), 3, 192.0, 0.55);
  vec2 v = slVor(uv, vec2(30.0, 30.0), 193.0);
  float peb = smoothstep(0.55, 0.2, v.x);
  vec3 base = L(34.0, 34.0, 36.0) * (0.8 + 0.35 * (wav * 0.5 + 0.5)) + vec3(0.006) * peb;
  float dust = smoothstep(0.5, 0.85, slFbm(uv, vec2(6.0, 6.0), 3, 194.0, 0.5) * 0.5 + 0.5) * 0.35;
  base = mix(base, L(86.0, 82.0, 74.0), dust);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 0.9 + 0.1 * peb;
  s.rough = clamp(uRough + dust * 0.1 + (fine * 0.5) * 0.06, 0.03, 1.0);
  s.metal = 0.0;
  s.h = 0.4 + peb * 0.35 + fine * 0.12;
  return s;
}

// 10 fabric — woven glove fabric with twill and seams (hue from uBaseCol)
Surf surf_fabric(vec2 uv) {
  float wu = sin(uv.x * 6.2831853 * 44.0 + sin(uv.y * 6.2831853 * 12.0) * 0.7);
  float wv = sin(uv.y * 6.2831853 * 44.0 + sin(uv.x * 6.2831853 * 12.0) * 0.7);
  float weave = 0.5 + 0.25 * wu + 0.25 * wv;
  float tw = sin((uv.x + uv.y) * 6.2831853 * 30.0) * 0.5 + 0.5;
  float stitch = smoothstep(0.05, 0.0, abs(fract(uv.x * 4.0) - 0.5) - 0.44);
  float wav = slFbm(uv, vec2(3.0, 3.0), 3, 201.0, 0.5);
  vec3 base = uBaseCol * (0.7 + 0.5 * weave * (0.7 + 0.3 * tw)) * (0.85 + 0.25 * (wav * 0.5 + 0.5));
  base *= 1.0 - stitch * 0.45;
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 0.82 + 0.18 * weave - stitch * 0.15;
  s.rough = clamp(uRough + (1.0 - weave) * 0.08, 0.03, 1.0);
  s.metal = 0.0;
  s.h = 0.35 + weave * 0.35 + tw * 0.1 - stitch * 0.3;
  return s;
}

// 11 wood — weathered planks with grain rings, knots, seams
Surf surf_wood(vec2 uv) {
  float g1 = slFbm(uv, vec2(3.0, 22.0), 4, 211.0, 0.55);
  float rings = sin((uv.y * 18.0 + g1 * 1.8) * 6.2831853) * 0.5 + 0.5;
  float plank = floor(uv.x * 4.0);
  float seam = smoothstep(0.035, 0.0, abs(fract(uv.x * 4.0) - 0.5) - 0.465);
  float pv = slHash1(vec2(plank, 3.0), vec2(4.0, 4.0), 212.0);
  vec3 base = mix(L(88.0, 62.0, 40.0), L(128.0, 96.0, 62.0), rings * 0.7 + pv * 0.3);
  base *= 0.8 + 0.3 * (slFbm(uv, vec2(8.0, 8.0), 3, 213.0, 0.5) * 0.5 + 0.5);
  float knots = smoothstep(0.16, 0.03, length(fract(uv * vec2(4.0, 3.0) + 0.3) - 0.5));
  base *= 1.0 - knots * 0.4;
  base = mix(base, L(60.0, 52.0, 44.0), seam * 0.8);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 1.0 - seam * 0.35 - knots * 0.2;
  s.rough = clamp(uRough + (g1 * 0.5) * 0.1, 0.03, 1.0);
  s.metal = 0.0;
  s.h = 0.5 + rings * 0.18 + g1 * 0.12 - seam * 0.4 - knots * 0.08;
  return s;
}

// 12 epoxy — shed floor coating: scuffs, oil stains (glossier), dust
Surf surf_epoxy(vec2 uv) {
  float wav = slFbm(uv, vec2(3.0, 3.0), 3, 221.0, 0.55);
  vec3 base = L(96.0, 106.0, 100.0) * (0.86 + 0.22 * (wav * 0.5 + 0.5));
  float scuff = smoothstep(0.35, 0.05, abs(slFbm(uv, vec2(5.0, 2.0), 3, 222.0, 0.6))) * smoothstep(0.45, 0.7, slFbm(uv, vec2(2.0, 3.0), 2, 223.0, 0.5) * 0.5 + 0.5);
  base *= 1.0 - scuff * 0.4;
  float oil = smoothstep(0.6, 0.78, slFbm(uv, vec2(3.0, 3.0), 4, 224.0, 0.55) * 0.5 + 0.5);
  base *= 1.0 - oil * 0.35;
  float dust = smoothstep(0.55, 0.85, slFbm(uv, vec2(24.0, 24.0), 3, 225.0, 0.5) * 0.5 + 0.5) * 0.25;
  base = mix(base, L(110.0, 106.0, 98.0), dust);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 1.0 - scuff * 0.12 - oil * 0.1;
  s.rough = clamp(uRough + dust * 0.3 - oil * 0.22 + scuff * 0.18, 0.03, 1.0);
  s.metal = 0.0;
  s.h = 0.5 + wav * 0.05 + dust * 0.04 - scuff * 0.05;
  return s;
}

// 14 grating — alpha-cutout steel bar grating (o0.a = coverage; 8x4 cells per tile)
Surf surf_grating(vec2 uv) {
  vec2 g = uv * vec2(8.0, 4.0);
  vec2 f = fract(g);
  float du = min(f.x, 1.0 - f.x);
  float ddv = min(f.y, 1.0 - f.y);
  float barA = smoothstep(0.16, 0.10, du);
  float barB = smoothstep(0.09, 0.045, ddv);
  float cover = max(barA, barB);
  float wav = slFbm(uv, vec2(6.0, 6.0), 3, 231.0, 0.5);
  float rust = smoothstep(0.5, 0.8, slFbm(uv, vec2(5.0, 5.0), 3, 232.0, 0.55) * 0.5 + 0.5);
  vec3 base = mix(L(126.0, 130.0, 136.0), L(132.0, 78.0, 40.0), rust * 0.85) * (0.82 + 0.3 * (wav * 0.5 + 0.5));
  Surf s;
  s.alb = base; s.tintA = cover;
  s.ao = mix(0.85, 1.0, cover);
  s.rough = clamp(mix(uRough, 0.86, rust), 0.03, 1.0);
  s.metal = mix(uMetal, 0.2, rust);
  s.h = 0.25 + cover * 0.6 + wav * 0.05;
  return s;
}

// 15 mesh — alpha-cutout chain-link diamonds (o0.a = coverage; 10x10 cells per tile)
Surf surf_mesh(vec2 uv) {
  vec2 q = uv * vec2(10.0, 10.0);
  float a = fract(q.x + q.y);
  float b = fract(q.x - q.y + 0.5);
  float wa = min(a, 1.0 - a);
  float wb = min(b, 1.0 - b);
  float wireA = smoothstep(0.10, 0.045, wa);
  float wireB = smoothstep(0.10, 0.045, wb);
  float cover = max(wireA, wireB);
  float wav = slFbm(uv, vec2(8.0, 8.0), 3, 241.0, 0.5);
  float rust = smoothstep(0.55, 0.85, slFbm(uv, vec2(4.0, 4.0), 3, 242.0, 0.5) * 0.5 + 0.5) * 0.6;
  vec3 base = mix(L(146.0, 150.0, 154.0), L(120.0, 74.0, 44.0), rust) * (0.85 + 0.25 * (wav * 0.5 + 0.5));
  Surf s;
  s.alb = base; s.tintA = cover;
  s.ao = mix(0.8, 1.0, cover);
  s.rough = clamp(mix(uRough, 0.85, rust), 0.03, 1.0);
  s.metal = mix(uMetal, 0.3, rust);
  s.h = 0.2 + cover * 0.65;
  return s;
}

// 16 ceramic — glazed brown-red porcelain insulator
Surf surf_ceramic(vec2 uv) {
  float wav = slFbm(uv, vec2(3.0, 3.0), 3, 251.0, 0.55);
  float wav2 = slFbm(uv, vec2(14.0, 14.0), 2, 252.0, 0.5);
  vec3 base = mix(L(88.0, 46.0, 32.0), L(112.0, 60.0, 40.0), wav * 0.5 + 0.5);
  base *= 0.9 + 0.2 * (wav2 * 0.5 + 0.5);
  float speck = smoothstep(0.8, 0.95, slHash1(floor(uv * 90.0), vec2(90.0), 253.0));
  base = mix(base, L(150.0, 100.0, 70.0), speck * 0.5);
  float smudge = smoothstep(0.6, 0.85, slFbm(uv, vec2(5.0, 5.0), 3, 254.0, 0.5) * 0.5 + 0.5) * 0.25;
  base = mix(base, L(120.0, 110.0, 100.0), smudge);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 1.0 - smudge * 0.1;
  s.rough = clamp(uRough + smudge * 0.5 + speck * 0.2, 0.03, 1.0);
  s.metal = 0.0;
  s.h = 0.5 + wav * 0.10 + wav2 * 0.03;
  return s;
}

// 17 copper — brushed copper busbar with verdigris hints
Surf surf_copper(vec2 uv) {
  float brush = slFbm(uv, vec2(4.0, 70.0), 3, 261.0, 0.55);
  float wav = slFbm(uv, vec2(4.0, 4.0), 3, 262.0, 0.55);
  vec3 base = mix(L(176.0, 96.0, 56.0), L(204.0, 124.0, 76.0), wav * 0.5 + 0.5);
  base *= 0.86 + 0.24 * (brush * 0.5 + 0.5);
  float patina = smoothstep(0.62, 0.85, slFbm(uv, vec2(6.0, 6.0), 3, 263.0, 0.55) * 0.5 + 0.5);
  base = mix(base, L(74.0, 116.0, 96.0), patina * 0.7);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 1.0 - patina * 0.15;
  s.rough = clamp(uRough + patina * 0.35 + (brush * 0.5) * 0.08, 0.03, 1.0);
  s.metal = mix(1.0, 0.25, patina);
  s.h = 0.5 + brush * 0.1 + wav * 0.05;
  return s;
}

// 18 glass — dirty industrial glass: dust streaks, smudges, scratches (hue from uBaseCol)
Surf surf_glass(vec2 uv) {
  float wav = slFbm(uv, vec2(3.0, 3.0), 3, 271.0, 0.55);
  float streak = slFbm(uv, vec2(22.0, 2.0), 3, 272.0, 0.55) * 0.5 + 0.5;
  float dust = smoothstep(0.35, 0.85, streak * (wav * 0.5 + 0.5) * 1.4);
  float scr = slScr(uv, vec2(4.0, 4.0), 273.0);
  float spots = smoothstep(0.75, 0.95, slFbm(uv, vec2(30.0, 30.0), 2, 274.0, 0.5) * 0.5 + 0.5);
  vec3 base = uBaseCol * (0.55 + 0.7 * dust) + vec3(0.03, 0.035, 0.04) * spots;
  base = mix(base, vec3(0.35, 0.37, 0.40), scr * 0.4);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 1.0;
  s.rough = clamp(uRough + dust * 0.45 + spots * 0.4 + scr * 0.3, 0.03, 1.0);
  s.metal = 0.0;
  s.h = 0.5 + wav * 0.04 + scr * 0.05 + dust * 0.03;
  return s;
}

// 19 tarp — wrinkled canvas tarp (hue from uBaseCol)
Surf surf_tarp(vec2 uv) {
  float folds = slFbm(uv, vec2(2.0, 5.0), 4, 281.0, 0.55);
  float crease = smoothstep(0.35, 0.05, abs(slFbm(uv, vec2(3.0, 3.0), 3, 282.0, 0.6)));
  float weave = 0.5 + 0.5 * sin(uv.x * 6.2831853 * 60.0) * sin(uv.y * 6.2831853 * 60.0) * 0.3;
  vec3 base = uBaseCol * (0.75 + 0.45 * (folds * 0.5 + 0.5)) * (0.9 + 0.2 * weave);
  base = mix(base, base * 0.55, crease * 0.5);
  float dust = smoothstep(0.6, 0.9, slFbm(uv, vec2(5.0, 5.0), 3, 283.0, 0.5) * 0.5 + 0.5) * 0.3;
  base = mix(base, L(120.0, 114.0, 100.0), dust);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 1.0 - crease * 0.25;
  s.rough = clamp(uRough + dust * 0.15, 0.03, 1.0);
  s.metal = 0.0;
  s.h = 0.45 + folds * 0.30 + crease * 0.25 + weave * 0.05;
  return s;
}

// 20 cable — braided rubber sheath (hue from uBaseCol)
Surf surf_cable(vec2 uv) {
  vec2 q = uv * vec2(10.0, 10.0);
  float br = sin((q.x + q.y) * 6.2831853) * 0.5 + 0.5;
  float br2 = sin((q.x - q.y) * 6.2831853) * 0.5 + 0.5;
  float braid = max(br, br2);
  float wav = slFbm(uv, vec2(4.0, 4.0), 3, 291.0, 0.5);
  vec3 base = uBaseCol * (0.7 + 0.5 * braid) * (0.85 + 0.3 * (wav * 0.5 + 0.5));
  float dust = smoothstep(0.55, 0.85, slFbm(uv, vec2(6.0, 6.0), 3, 292.0, 0.5) * 0.5 + 0.5) * 0.3;
  base = mix(base, L(96.0, 92.0, 84.0), dust);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 0.78 + 0.22 * braid;
  s.rough = clamp(uRough + (1.0 - braid) * 0.15 + dust * 0.15, 0.03, 1.0);
  s.metal = 0.0;
  s.h = 0.4 + braid * 0.4;
  return s;
}

// 21 riprap — shoreline armour rock: Voronoi blocks, crevices, damp patches
Surf surf_riprap(vec2 uv) {
  vec2 v = slVor(uv, vec2(5.0, 5.0), 301.0);
  float edgeId = slHash1(floor(uv * 5.0), vec2(5.0), 302.0);
  float facet = smoothstep(0.0, 0.5, v.x);
  float cre = smoothstep(0.09, 0.0, v.y - v.x);
  float wav = slFbm(uv, vec2(9.0, 9.0), 3, 303.0, 0.55);
  vec3 rockA = L(96.0, 92.0, 86.0);
  vec3 rockB = L(72.0, 70.0, 68.0);
  vec3 rockC = L(118.0, 108.0, 92.0);
  vec3 base = mix(rockB, rockA, edgeId);
  base = mix(base, rockC, smoothstep(0.55, 0.9, wav * 0.5 + 0.5) * 0.6);
  base *= 0.75 + 0.45 * facet;
  base *= 1.0 - cre * 0.6;
  base *= 0.8 + 0.2 * (slFbm(uv, vec2(3.0, 3.0), 3, 304.0, 0.5) * 0.5 + 0.5);
  Surf s;
  s.alb = base; s.tintA = 0.0;
  s.ao = 1.0 - cre * 0.45;
  s.rough = clamp(uRough + wav * 0.06, 0.03, 1.0);
  s.metal = 0.0;
  s.h = 0.25 + facet * 0.45 + wav * 0.16 - cre * 0.35;
  return s;
}

// 23 water — helper foam / wet-mask family (used by Phase 4 ground & sea masks; no recipe uses it directly)
Surf surf_water(vec2 uv) {
  float w = slFbm(uv, vec2(8.0, 8.0), 4, 311.0, 0.55) * 0.5 + 0.5;
  float foam = smoothstep(0.55, 0.85, w);
  vec2 v = slVor(uv, vec2(14.0, 14.0), 312.0);
  float bub = smoothstep(0.35, 0.05, v.x) * foam;
  Surf s;
  s.alb = vec3(0.9, 0.95, 1.0) * (0.7 + 0.3 * w);
  s.tintA = clamp(foam * 0.8 + bub * 0.3, 0.0, 1.0);
  s.ao = 1.0; s.rough = 0.08; s.metal = 0.0;
  s.h = 0.5 + w * 0.3 + foam * 0.2;
  return s;
}
`;

const DISPATCH = MATERIAL_FAMILIES
  .map((f, i) => (f === 'emissive' ? '' : `  if (uFamily == ${i}) return surf_${f}(uv);`))
  .filter(Boolean)
  .join('\n');

// ————————————————————————————————————————————————————————————————
// Pass 1 — 3-attachment MRT: o0 sqrt(albedo)+tintAlpha | o1 AO,rough,metal,1 | o2 16-bit height (R hi, G lo)
// ————————————————————————————————————————————————————————————————
export const BAKE_FRAG = /* glsl */`
#define SALTLINE_BAKE
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 vUv;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
layout(location = 2) out vec4 o2;

uniform int uFamily;
uniform float uRough;
uniform float uMetal;
uniform vec3 uBaseCol;

${NOISE_LIB}
${FAMILIES}

Surf slSurf(vec2 uv) {
${DISPATCH}
  return surf_concrete(uv);
}

void main() {
  Surf s = slSurf(vUv);
  vec3 alb = clamp(s.alb * uBaseCol, 0.0, 1.0);
  o0 = vec4(sqrt(alb), clamp(s.tintA, 0.0, 1.0));
  o1 = vec4(clamp(s.ao, 0.0, 1.0), clamp(s.rough, 0.03, 1.0), clamp(s.metal, 0.0, 1.0), 1.0);
  float h = clamp(s.h, 0.0, 1.0);
  float h16 = floor(h * 65535.0 + 0.5);
  o2 = vec4(floor(h16 / 256.0) / 255.0, mod(h16, 256.0) / 255.0, 0.0, 1.0);
}
`;

// ————————————————————————————————————————————————————————————————
// Pass 2 — 8-neighbour 16-bit height -> tangent-space normal map
// H(uv) = t.r + t.g / 255.0 ; gradient scaled by uK = bumpMm / (tileMeters * 1000) (physically consistent)
// ————————————————————————————————————————————————————————————————
export const NORMAL_FRAG = /* glsl */`
#define SALTLINE_BAKE
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D tHeight;
uniform float uSize;
uniform float uK;

float Hh(vec2 uv) {
  vec4 t = textureLod(tHeight, uv, 0.0);
  return t.r + t.g / 255.0;
}

void main() {
  vec2 e = vec2(1.0 / uSize);
  float hL = Hh(vUv + vec2(-e.x, 0.0));
  float hR = Hh(vUv + vec2(e.x, 0.0));
  float hD = Hh(vUv + vec2(0.0, -e.y));
  float hU = Hh(vUv + vec2(0.0, e.y));
  float hTL = Hh(vUv + vec2(-e.x, e.y));
  float hTR = Hh(vUv + vec2(e.x, e.y));
  float hBL = Hh(vUv + vec2(-e.x, -e.y));
  float hBR = Hh(vUv + vec2(e.x, -e.y));

  // Sobel gradients per UV unit
  float dHdu = ((hTR + 2.0 * hR + hBR) - (hTL + 2.0 * hL + hBL)) / (8.0 * e.x);
  float dHdv = ((hTL + 2.0 * hU + hTR) - (hBL + 2.0 * hD + hBR)) / (8.0 * e.y);

  vec3 n = normalize(vec3(-dHdu * uK, -dHdv * uK, 1.0));
  fragColor = vec4(n * 0.5 + 0.5, 1.0);
}
`;

// ————————————————————————————————————————————————————————————————
// Copy pass — final mipmapped, anisotropic textures
// ————————————————————————————————————————————————————————————————
export const COPY_FRAG = /* glsl */`
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D tSrc;
void main() {
  fragColor = textureLod(tSrc, vUv, 0.0);
}
`;
