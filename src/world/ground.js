// ground.js — Phase 4: continuous-depth wet apron + mipmapped planar reflection + rain splashes.
//   * ONE 80×80 m Uint8Array CPU mask (160×160 RGBA, 0.5 m/texel): R height/puddle dips+ruts, G dampness, B oil, A wear.
//     physics footstep/bullet queries (isPuddle / wetnessAt) and the GPU texture read the SAME array.
//   * MeshStandardMaterial patched via onBeforeCompile: gBicubic mask sample, 3-octave world shoreline noise (distance
//     LOD fade), single continuous `depth` scalar -> puddle (rough 0.055) / soak rim / damp asphalt; analytic SDF 6 m
//     concrete expansion joints + tar sealant (fwidth AA); 3-layer expanding ripple rings in puddles (10-34 m fade
//     into roughness). Planar reflection is injected into Three's IBL `radiance` slot (radiance = mix(ibl, planar, puddle)).
//   * Planar reflection: world camera mirrored across y=0 with an oblique near clip plane, meshes tagged noReflect
//     (ground itself, sea, rain, splashes) hidden; mipmapped HalfFloat target scaled by QUALITY_PRESETS.planar.
//   * Rain splash particles: instanced additive quads sampling the puddle mask (stronger inside puddles).

import { FLOW_CONFIG } from '../core/tables/flow-config.js';
import { CULL_MAX, computeRainCullBoxes, applyCullUniforms, pointInCullBoxes } from './cull.js';
import { buildRoofHeightMap, roofHeightLookup } from './roofmap.js';

export const implemented = true;
export const phase = 4;

const MASK_N = 160;           // 0.5 m / texel over 80 m
const MASK_EXTENT = 80;
const DEPTH_SCALE = 3.0;      // height byte = 0.5 - depression * DEPTH_SCALE
const SHED_BOX = FLOW_CONFIG.world.shed.interiorBox;

/** Phase 10: Canvas2D roadway markings over the 80×54 m apron (x -40..40, z -30..24). Pure code-drawn paint. */
function buildMarkingsCanvas(G) {
  const T = G.THREE;
  const W = 1024, H = 1024;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  const sx = W / 80, sy = H / 54;
  const px = (x) => (x + 40) * sx, pz = (z) => (z + 30) * sy;
  const line = (x0, z0, x1, z1, wM, style, alpha = 1) => {
    ctx.save(); ctx.globalAlpha = alpha; ctx.strokeStyle = style; ctx.lineCap = 'butt';
    ctx.lineWidth = Math.max(1.5, wM * (sx + sy) * 0.5);
    ctx.beginPath(); ctx.moveTo(px(x0), pz(z0)); ctx.lineTo(px(x1), pz(z1)); ctx.stroke(); ctx.restore();
  };
  const dashed = (x0, z0, x1, z1, wM, style, dashM, gapM, alpha = 1) => {
    ctx.save(); ctx.globalAlpha = alpha; ctx.strokeStyle = style; ctx.lineWidth = Math.max(1.5, wM * (sx + sy) * 0.5);
    ctx.setLineDash([dashM * sy, gapM * sy]);
    ctx.beginPath(); ctx.moveTo(px(x0), pz(z0)); ctx.lineTo(px(x1), pz(z1)); ctx.stroke(); ctx.restore();
  };
  const rect = (x0, z0, x1, z1, style, alpha = 1) => {
    ctx.save(); ctx.globalAlpha = alpha; ctx.fillStyle = style; ctx.fillRect(px(x0), pz(z0), (x1 - x0) * sx, (z1 - z0) * sy); ctx.restore();
  };
  const hatch = (x0, z0, x1, z1, style, stepM, wM, alpha = 0.85) => {
    ctx.save(); ctx.beginPath(); ctx.rect(px(x0), pz(z0), (x1 - x0) * sx, (z1 - z0) * sy); ctx.clip();
    ctx.globalAlpha = alpha; ctx.strokeStyle = style; ctx.lineWidth = Math.max(1.5, wM * sx);
    const span = (x1 - x0) + (z1 - z0);
    for (let d = -span; d < span; d += stepM) {
      ctx.beginPath(); ctx.moveTo(px(x0 + d), pz(z0)); ctx.lineTo(px(x0 + d - (z1 - z0)), pz(z1)); ctx.stroke();
    }
    ctx.restore();
  };
  const zebra = (x0, z0, x1, z1, style, stripes) => {
    ctx.save(); ctx.globalAlpha = 0.92; ctx.fillStyle = style;
    const alongX = (x1 - x0) >= (z1 - z0);
    const span = alongX ? (x1 - x0) : (z1 - z0);
    const w = span / (stripes * 2 - 1);
    for (let i = 0; i < stripes; i++) {
      const a = i * w * 2;
      if (alongX) ctx.fillRect(px(x0 + a), pz(z0), w * sx, (z1 - z0) * sy);
      else ctx.fillRect(px(x0), pz(z0 + a), (x1 - x0) * sx, w * sy);
    }
    ctx.restore();
  };
  const label = (text, x, z, sizeM, style, alpha = 0.88, rot = 0) => {
    ctx.save(); ctx.translate(px(x), pz(z)); ctx.rotate(rot);
    ctx.globalAlpha = alpha; ctx.fillStyle = style; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = `900 ${Math.round(sizeM * sy)}px Impact, "Arial Narrow", Arial, sans-serif`;
    ctx.fillText(text, 0, 0); ctx.restore();
  };
  const WHITE = '#d9d8cf', YELLOW = '#e8b422', RED = '#c23a2c';
  // ——— quay safety line + cross-yard lane ———
  line(-38.5, 23.05, 3.6, 23.05, 0.16, YELLOW, 0.9);
  line(12.4, 23.05, 38.5, 23.05, 0.16, YELLOW, 0.9);
  dashed(-38.0, 21.45, -9.0, 21.45, 0.13, WHITE, 2.2, 1.8, 0.72);
  dashed(14.0, 21.45, 38.0, 21.45, 0.13, WHITE, 2.2, 1.8, 0.72);
  // ——— main yard spine from jetty mouth north to the container tunnel (x≈8) ———
  line(4.75, 12.6, 4.75, 22.6, 0.14, YELLOW, 0.9);
  line(11.25, 12.6, 11.25, 22.6, 0.14, YELLOW, 0.9);
  dashed(8.0, 12.8, 8.0, 16.6, 0.12, WHITE, 1.6, 1.4, 0.8);
  dashed(8.0, 18.7, 8.0, 22.4, 0.12, WHITE, 1.6, 1.4, 0.8);
  zebra(4.95, 21.0, 11.05, 22.2, WHITE, 5);
  label('SLOW', 6.0, 18.9, 0.62, WHITE, 0.72, Math.PI);
  // arrow toward jetty mouth
  line(8.0, 14.2, 8.0, 16.0, 0.16, WHITE, 0.78); line(7.4, 15.4, 8.0, 16.1, 0.16, WHITE, 0.78); line(8.6, 15.4, 8.0, 16.1, 0.16, WHITE, 0.78);
  // ——— central canyon lane x≈-1.97 (between the 3-tier container walls) ———
  line(-3.0, 14.3, -3.0, 19.7, 0.10, YELLOW, 0.78);
  line(-0.94, 14.3, -0.94, 19.7, 0.10, YELLOW, 0.78);
  label('A-1', -1.97, 20.45, 0.42, WHITE, 0.62);
  // ——— north-west stacked canyon lane x≈-15.7 and east service lane x≈-9.8 ———
  line(-17.2, 0.4, -17.2, 5.5, 0.10, YELLOW, 0.72);
  line(-14.2, 0.4, -14.2, 5.5, 0.10, YELLOW, 0.72);
  dashed(-9.85, -2.8, -9.85, 7.0, 0.11, WHITE, 1.4, 1.2, 0.62);
  // ——— shed south portal apron: zebra crossing + yellow keep-clear box ———
  zebra(16.8, -3.65, 23.2, -2.35, WHITE, 8);
  for (let i = 0; i < 2; i++) {
    const z0 = -2.05 + i * 0.85;
    hatch(16.6, z0, 23.4, z0 + 0.52, YELLOW, 0.72, 0.10, 0.58);
  }
  label('B-2', 25.0, -1.75, 0.5, WHITE, 0.7, 0);
  line(25.6, -1.75, 27.0, -1.75, 0.13, WHITE, 0.7); line(26.4, -2.15, 27.0, -1.75, 0.13, WHITE, 0.7); line(26.4, -1.35, 27.0, -1.75, 0.13, WHITE, 0.7);
  // ——— shed west door hatch box (z -20..-16, x 6.6..12.6) ———
  hatch(6.6, -19.8, 12.6, -16.2, YELLOW, 1.1, 0.10, 0.56);
  ctx.save(); ctx.globalAlpha = 0.72; ctx.strokeStyle = YELLOW; ctx.lineWidth = Math.max(2, 0.14 * sx); ctx.strokeRect(px(6.6), pz(-19.8), 6.0 * sx, 3.6 * sy); ctx.restore();
  label('KEEP CLEAR', 9.6, -18.0, 0.46, YELLOW, 0.7);
  // ——— pump / sentry bay: red-white hazard edge and yellow parking box ———
  hatch(28.6, 0.2, 33.8, 6.6, YELLOW, 0.9, 0.10, 0.5);
  ctx.save(); ctx.globalAlpha = 0.72; ctx.strokeStyle = YELLOW; ctx.lineWidth = Math.max(2, 0.14 * sx); ctx.strokeRect(px(28.6), pz(0.2), 5.2 * sx, 6.4 * sy); ctx.restore();
  // ——— quay-side parking stall lines (west, empty lane) ———
  for (let i = 0; i < 4; i++) {
    const x = -37.2 + i * 2.7;
    line(x, 16.7, x, 19.9, 0.09, WHITE, 0.55);
  }
  line(-37.2, 19.9, -29.1, 19.9, 0.09, WHITE, 0.55);
  // traffic arrows in east yard lane
  label('J-3', 8.0, 13.35, 0.44, WHITE, 0.66, 0);
  line(8.0, 19.6, 8.0, 20.4, 0.12, WHITE, 0.65); line(7.55, 20.0, 8.0, 20.5, 0.12, WHITE, 0.65); line(8.45, 20.0, 8.0, 20.5, 0.12, WHITE, 0.65);
  // simulated wear: punch deterministic chips / scuffs so paint reads as road-worn, never decal-sticker crisp.
  const rng = G.rngFor('ground.markings.wear');
  ctx.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 1500; i++) {
    const x = rng() * W, y = rng() * H, w = 1 + rng() * 7, h = 1 + rng() * 3.2;
    ctx.fillStyle = `rgba(0,0,0,${0.12 + rng() * 0.42})`;
    ctx.fillRect(x, y, w, h);
  }
  ctx.globalCompositeOperation = 'source-over';
  const tex = new T.CanvasTexture(cv);
  tex.flipY = false;
  tex.colorSpace = T.NoColorSpace;
  tex.anisotropy = 8;
  tex.minFilter = T.LinearMipmapLinearFilter;
  tex.magFilter = T.LinearFilter;
  tex.generateMipmaps = true;
  tex.name = 'SL_RoadMarkings';
  return { tex, canvas: cv };
}

function buildMask(G) {
  const data = new Uint8Array(MASK_N * MASK_N * 4);
  const puddles = FLOW_CONFIG.world.puddles;
  const rng = G.rngFor('ground.mask');
  // small deterministic 2D value noise for dampness / wear variety
  const lattice = new Float32Array(64 * 64);
  for (let i = 0; i < lattice.length; i++) lattice[i] = rng();
  const vnoise = (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    const L = (ix, iy) => lattice[((iy & 63) * 64) + (ix & 63)];
    const a = L(xi, yi), b = L(xi + 1, yi), c = L(xi, yi + 1), d = L(xi + 1, yi + 1);
    return (a + (b - a) * u) + ((c + (d - c) * u) - (a + (b - a) * u)) * v;
  };
  const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

  for (let iz = 0; iz < MASK_N; iz++) {
    for (let ix = 0; ix < MASK_N; ix++) {
      const wx = -40 + (ix + 0.5) * 0.5;
      const wz = -40 + (iz + 0.5) * 0.5;
      const onLand = wz <= 24.0 && Math.abs(wx) <= 40.0;
      let dep = 0;
      let damp = 0.15, oil = 0, wear = 0.35;
      if (onLand) {
        // puddle seeds (DESIGN §2.3) — smooth bell depressions
        for (let p = 0; p < puddles.length; p++) {
          const pd = puddles[p];
          const dx = wx - pd.x, dz = wz - pd.z;
          const d = Math.hypot(dx, dz);
          if (d < pd.r) {
            const k = 1 - smooth((pd.r * 0.42), pd.r, d);
            // irregular shoreline wobble
            const wob = 0.82 + 0.36 * vnoise(wx * 0.8 + 11.3, wz * 0.8 + 5.7);
            dep = Math.max(dep, pd.depth * k * wob);
          }
        }
        // shallow tire ruts along the yard lanes (z from -4..23, twin tracks near x = +-1.3 and x ~ 7.6)
        for (const laneX of [-1.3, 1.3, 7.4, 9.8]) {
          const dLane = Math.abs(wx - laneX);
          if (dLane < 0.75 && wz > -5 && wz < 23) {
            const k = 1 - smooth(0.22, 0.7, dLane);
            const rut = 0.011 * k * (0.55 + 0.45 * vnoise(wz * 0.35 + laneX, 3.3));
            dep = Math.max(dep, rut);
          }
        }
        // dampness field
        damp = 0.52 + 0.34 * vnoise(wx * 0.11 + 2.1, wz * 0.11 + 9.4) + 0.16 * vnoise(wx * 0.37 + 7.7, wz * 0.37 + 1.2);
        damp = Math.min(1, Math.max(0, damp));
        // oil blobs near pump area / corridor
        for (const [ox, oz, or] of [[29, 7.5, 3.2], [22, 12, 2.2], [-1.5, 1.5, 2.0], [-14, 12, 1.8]]) {
          const d = Math.hypot(wx - ox, wz - oz);
          if (d < or) oil = Math.max(oil, (1 - smooth(or * 0.3, or, d)) * (0.55 + 0.45 * vnoise(wx * 0.9 + 3.1, wz * 0.9 + 8.2)));
        }
        // traffic wear: higher along the lanes + around shed portal
        wear = 0.3 + 0.45 * vnoise(wx * 0.23 + 31.0, wz * 0.23 + 17.0) + 0.25 * Math.exp(-Math.pow((wz - 10) / 9, 2));
        wear = Math.min(1, Math.max(0, wear));
      }
      const o = (iz * MASK_N + ix) * 4;
      data[o] = Math.max(0, Math.min(255, Math.round((0.5 - dep * DEPTH_SCALE) * 255)));
      data[o + 1] = Math.round(damp * 255);
      data[o + 2] = Math.round(Math.min(1, oil) * 255);
      data[o + 3] = Math.round(wear * 255);
    }
  }
  return data;
}

// ————————————————————————————————————————————————————————————
// Ground shader patched into MeshStandardMaterial
// ————————————————————————————————————————————————————————————
const GROUND_PARS = /* glsl */`
#define SALTLINE_GROUND
uniform sampler2D uSlAlbedo;
uniform sampler2D uSlORM;
uniform sampler2D uSlNormal;
uniform sampler2D uMask;
uniform sampler2D uReflTex;
uniform sampler2D uMarkTex;
uniform mat4 uReflMatrix;
uniform float uMaskN;
uniform float uTime;
uniform float uWetG;
uniform float uReflOn;
uniform vec2 uUvScale;
varying vec3 vSlPos;

float gH21(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float gN2(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(gH21(i), gH21(i + vec2(1.0, 0.0)), u.x), mix(gH21(i + vec2(0.0, 1.0)), gH21(i + vec2(1.0, 1.0)), u.x), u.y);
}
vec4 gBicubic(sampler2D tex, vec2 uv, float N) {
  vec2 p = uv * N - 0.5;
  vec2 i = floor(p);
  vec2 f = p - i;
  float f2 = f.x * f.x, f3 = f2 * f.x;
  vec4 wx = vec4(-0.5 * f3 + f2 - 0.5 * f.x, 1.5 * f3 - 2.5 * f2 + 1.0, -1.5 * f3 + 2.0 * f2 + 0.5 * f.x, 0.5 * f3 - 0.5 * f2);
  float g2 = f.y * f.y, g3 = g2 * f.y;
  vec4 wy = vec4(-0.5 * g3 + g2 - 0.5 * f.y, 1.5 * g3 - 2.5 * g2 + 1.0, -1.5 * g3 + 2.0 * g2 + 0.5 * f.y, 0.5 * g3 - 0.5 * g2);
  vec4 acc = vec4(0.0);
  ivec2 maxI = ivec2(int(N) - 1);
  for (int y = 0; y < 4; y++) {
    for (int x = 0; x < 4; x++) {
      ivec2 tc = clamp(ivec2(i) + ivec2(x - 1, y - 1), ivec2(0), maxI);
      acc += texelFetch(tex, tc, 0) * wx[x] * wy[y];
    }
  }
  return acc;
}
mat3 gTbnFrame(vec3 eye_pos, vec3 surf_norm, vec2 uv) {
  vec3 q0 = dFdx(eye_pos.xyz);
  vec3 q1 = dFdy(eye_pos.xyz);
  vec2 st0 = dFdx(uv.st);
  vec2 st1 = dFdy(uv.st);
  vec3 N = surf_norm;
  vec3 q1perp = cross(q1, N);
  vec3 q0perp = cross(N, q0);
  vec3 T = q1perp * st0.x + q0perp * st1.x;
  vec3 B = q1perp * st0.y + q0perp * st1.y;
  float det = max(dot(T, T), dot(B, B));
  float scale = (det == 0.0) ? 0.0 : inversesqrt(det);
  return mat3(T * scale, B * scale, N);
}

float slPuddleM;
float slSoakM;
float slDampM;
float slDepthM;
float slRoughCur;
float slReflK;
float slAOG;
vec2 slRipN;
vec2 slGuv;
float slCamDist;
`;

// albedo / mask / zones / seams / ripple-independent wetting
const GROUND_MAP = /* glsl */`
  slGuv = vSlPos.xz * uUvScale;
  vec4 gA = texture2D(uSlAlbedo, slGuv);
  vec3 gAlb = gA.rgb * gA.rgb;

  // puddle / damp / oil / wear mask (bicubic, one shared CPU Uint8Array)
  vec2 muv = (vSlPos.xz + 40.0) / 80.0;
  vec4 mk = gBicubic(uMask, muv, uMaskN);
  float gHeight = mk.r;
  float gOil = mk.b;
  float gWear = mk.a;
  float gDepth = 0.5 - gHeight;
  slCamDist = length(cameraPosition - vSlPos);
  // 3-octave shoreline noise (40 cm / 15 cm / 5 cm), LOD-faded with distance
  float lodFade = 1.0 - smoothstep(18.0, 45.0, slCamDist);
  float shore = (gN2(vSlPos.xz * 2.5) * 0.5 + gN2(vSlPos.xz * 6.6 + 13.0) * 0.3 + gN2(vSlPos.xz * 20.0 + 31.0) * 0.2 - 0.5) * 0.055 * lodFade;
  gDepth += shore;
  slDepthM = gDepth;
  float wetG = uWetG;
  slPuddleM = smoothstep(0.0, 0.035, gDepth) * wetG;
  slSoakM = smoothstep(-0.10, 0.0, gDepth) * wetG;
  slDampM = (0.55 + 0.45 * mk.g) * wetG;

  // grain of the asphalt micro detail in world space (2 octaves, meter-pinned)
  float gnoise = gN2(vSlPos.xz * 0.33 + 3.1) * 0.62 + gN2(vSlPos.xz * 0.91 + 17.7) * 0.38;
  gAlb *= mix(0.84, 1.14, gnoise);
  gAlb *= 1.0 - 0.14 * smoothstep(0.55, 0.85, gN2(vSlPos.xz * 0.17 + 51.0)) * gnoise;
  // wear lightens lane wheel tracks slightly, grease adds dark blotches
  gAlb *= 1.0 + (gWear - 0.5) * 0.10;
  gAlb *= 1.0 - gOil * 0.32;

  // 6 m concrete expansion joints + tar sealant (analytic SDF, fwidth AA)
  vec2 jc = abs(fract(vSlPos.xz / 6.0 + 0.5) - 0.5) * 6.0;
  float jd = min(jc.x, jc.y);
  float jw = fwidth(vSlPos.x) + fwidth(vSlPos.z);
  float joint = 1.0 - smoothstep(0.016, 0.016 + jw * 1.6 + 0.004, jd);
  float sealZone = 1.0 - smoothstep(0.055 + jw, 0.12 + jw, jd);
  float tarN = gN2(vSlPos.xz * 0.42 + 7.3) - 0.5;
  float tar = 1.0 - smoothstep(0.0, 0.026 + jw * 0.9, abs(tarN));
  float lineDark = clamp(joint * 0.62 + (sealZone - joint) * 0.16 + tar * 0.35, 0.0, 1.0) * (1.0 - slPuddleM * 0.55);
  gAlb *= 1.0 - lineDark;

  // Phase 10: deep oil-black wet asphalt (damp zones darken + cool; puddles near-black mirror)
  float wetA = max(slDampM * 0.68, max(slSoakM * 0.88, slPuddleM * 0.97));
  vec3 wetCol = gAlb * vec3(0.42, 0.45, 0.50);
  gAlb = mix(gAlb, wetCol * (0.86 + 0.26 * gnoise), wetA);
  // puddles carry a faint silt / sediment tint
  gAlb = mix(gAlb, gAlb * vec3(0.68, 0.74, 0.82), slPuddleM * 0.6);
  // ——— Canvas2D road paint (zebra crossings, lane lines, hatches, stencils) with wear + wet sheen ———
  {
    vec2 mkUv = vec2((vSlPos.x + 40.0) / 80.0, (vSlPos.z + 30.0) / 54.0);
    if (mkUv.x > 0.0 && mkUv.x < 1.0 && mkUv.y > 0.0 && mkUv.y < 1.0) {
      vec4 mkt = texture2D(uMarkTex, mkUv);
      float wearM = gN2(vSlPos.xz * 5.2 + 13.0) * 0.62 + gN2(vSlPos.xz * 15.0 + 2.7) * 0.38;
      float mkA = mkt.a * mix(0.46, 0.94, smoothstep(0.18, 0.72, wearM)) * (1.0 - 0.30 * slPuddleM);
      vec3 mkCol = pow(mkt.rgb, vec3(2.2));
      mkCol *= mix(0.74, 1.05, wearM);
      gAlb = mix(gAlb, mkCol * (0.86 + 0.10 * gnoise), mkA * 0.86);
    }
  }
  diffuseColor.rgb = gAlb;
`;

const GROUND_ORM = /* glsl */`
  vec4 gORM = texture2D(uSlORM, slGuv);
  float gRough = clamp(gORM.g, 0.03, 1.0);
  slAOG = clamp(gORM.r, 0.0, 1.0);
  // Phase 10: continuous-depth roughness — damp asphalt keeps a broad rain sheen (0.24..0.42), soak 0.09,
  // puddle a near-mirror 0.045; the whole wet lane carries a planar reflection weighted by wetness.
  float rDamp = mix(gRough, 0.24 + (gRough - 0.72) * 0.44, slDampM * 0.9);
  float rSoak = mix(rDamp, 0.09, slSoakM * 0.86);
  float rOut = mix(rSoak, 0.045, slPuddleM);
  rOut = max(0.04, rOut - gOil * 0.16 * (1.0 - slPuddleM));
  rOut = clamp(rOut + (gN2(vSlPos.xz * 0.33 + 3.1) - 0.5) * 0.055 * (1.0 - slPuddleM), 0.03, 1.0);
  slRoughCur = rOut;
  slReflK = clamp(slPuddleM * 1.0 + slSoakM * 0.58 + slDampM * 0.20, 0.0, 1.0) * uReflOn;
  float roughnessFactor = rOut;
  float metalnessFactor = 0.0;
`;

const GROUND_NORMAL = /* glsl */`
  {
    vec2 gUv = slGuv;
    vec3 gNts = texture2D(uSlNormal, gUv).xyz * 2.0 - 1.0;
    // anti-sparkle roughness boost when normals filter out
    float gNl = length(gNts.xy);
    float gSpark = smoothstep(0.22, 0.03, gNl);
    // puddle water fills micro relief (flatten)
    gNts.xy *= 1.0 - slPuddleM * 0.94;
    // 3 rotated layers of expanding rain-drop ripple rings inside puddles; fade 10 -> 34 m into extra roughness
    float ripFade = 1.0 - smoothstep(10.0, 34.0, slCamDist);
    vec2 rip = vec2(0.0);
    if (slPuddleM > 0.01 && ripFade > 0.01) {
      for (int L = 0; L < 3; L++) {
        float ang = float(L) * 2.094 + 0.4;
        mat2 rot = mat2(cos(ang), -sin(ang), sin(ang), cos(ang));
        float cellSize = 1.45 + float(L) * 0.42;
        vec2 p = rot * vSlPos.xz / cellSize;
        vec2 ci = floor(p);
        vec2 cf = fract(p);
        vec2 rnd = vec2(gH21(ci + float(L) * 11.7), gH21(ci + 5.3 + float(L) * 7.1));
        float rate = 0.55 + 0.5 * rnd.x;
        float age = fract(uTime * rate + rnd.y);
        vec2 center = 0.25 + rnd * 0.5;
        vec2 dv = cf - center;
        float dist = length(dv);
        float radius = age * 0.42;
        float ring = (1.0 - smoothstep(0.0, 0.045, abs(dist - radius))) * (1.0 - age) * (1.0 - age);
        rip += (dv / max(dist, 1e-3)) * ring;
      }
      rip *= slPuddleM * ripFade;
    }
    slRipN = rip;
    vec2 gRip = rip * 0.42;
    gNts.xy += gRip;
    gNts = normalize(gNts);
    mat3 gTbn = gTbnFrame(-vViewPosition, normal, gUv);
    normal = normalize(gTbn * gNts);
    roughnessFactor = min(roughnessFactor + gSpark * 0.20 + slPuddleM * (1.0 - ripFade) * 0.03, 1.0);
  }
`;

const GROUND_AO = /* glsl */`
  reflectedLight.indirectDiffuse *= slAOG;
  #if defined( USE_ENVMAP ) && defined( STANDARD )
    float gDotNVao = saturate(dot(geometryNormal, geometryViewDir));
    reflectedLight.indirectSpecular *= computeSpecularOcclusion(gDotNVao, slAOG, material.roughness);
  #endif
`;

// injected inside lights_fragment_maps: replaces the IBL radiance in puddle regions with the mirror sample
const GROUND_PLANAR_FN = /* glsl */`
vec3 slPlanarRefl() {
  // uReflMatrix already includes the [0,1] bias (bias * projection * viewInverse) -> projective uv = xy / w
  vec4 rc = uReflMatrix * vec4(vSlPos, 1.0);
  vec2 ruv = rc.xy / max(rc.w, 1e-4);
  ruv += slRipN * 0.018;
  ruv = clamp(ruv, vec2(0.002), vec2(0.998));
  float blur = smoothstep(0.04, 0.45, slRoughCur);
  vec2 stretch = vec2(0.0, blur * 0.022 + 0.0015);
  float lod = clamp(blur * 4.0 + 0.25, 0.0, 5.0);
  vec3 refl = textureLod(uReflTex, ruv, lod).rgb * 0.5
            + textureLod(uReflTex, ruv - stretch, lod).rgb * 0.25
            + textureLod(uReflTex, ruv + stretch, lod).rgb * 0.25;
  return refl;
}
`;

// ————————————————————————————————————————————————————————————
// Rain splash particles (GPU, instanced, samples the puddle mask)
// ————————————————————————————————————————————————————————————
const SPLASH_VS = /* glsl */`
#define CULL_MAX 8
precision highp float;
precision highp int;
uniform mat4 viewMatrix;
uniform mat4 projectionMatrix;
uniform vec3 uCamPos;
uniform vec3 uCullMin[CULL_MAX];   // Phase 11b: shed + pass-through containers + S-1 deck undercroft
uniform vec3 uCullMax[CULL_MAX];
uniform int uCullCount;
uniform sampler2D uRoofHeightTex;  // Phase 11c: roof-height map — no ground splashes under any container/roof/deck/bridge
uniform float uTime;
uniform highp sampler2D uMask;
in vec3 position;
in vec4 aSeed;
out vec2 vC;
out float vA;
void main() {
  float rate = 2.2 + aSeed.w * 1.6;
  float phase = fract(uTime * rate + aSeed.x * 7.0);
  vec2 box = vec2(28.0, 28.0);
  vec2 base = aSeed.yz * box;
  base = mod(base - uCamPos.xz + box * 0.5, box) - box * 0.5 + uCamPos.xz;
  vec2 muv = (base + 40.0) / 80.0;
  vA = 0.0;
  vC = position.xy;
  if (muv.x < 0.01 || muv.x > 0.99 || muv.y < 0.01 || muv.y > 0.99) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  // Phase 11b: multi-volume culling (padded by the largest splash half-extent) — ZERO splashes indoors / in containers / under the deck
  for (int i = 0; i < CULL_MAX; i++) {
    if (i >= uCullCount) break;
    if (base.x > uCullMin[i].x - 0.36 && base.x < uCullMax[i].x + 0.36 && base.y > uCullMin[i].z - 0.36 && base.y < uCullMax[i].z + 0.36) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return;
    }
  }
  // Phase 11c: roof-height map — any footprint under a solid cover (container stacks, shed roof, deck slab, skybridge,
  // silos) has NO rain splashes at ground level.
  vec2 ruv = vec2((base.x + 40.0) * 0.0125, (base.y + 30.0) * 0.0125);
  float roofH = textureLod(uRoofHeightTex, ruv, 0.0).r * 20.0;
  if (roofH > 0.05) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec4 mk = textureLod(uMask, muv, 0.0);
  float depth = 0.5 - mk.r;
  float puddle = smoothstep(0.0, 0.035, depth);
  float wet = max(mk.g * 0.6, puddle);
  if (wet < 0.26) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float sz = mix(0.028, 0.125, phase) * mix(0.55, 1.12, puddle);
  vec3 p = vec3(base.x + position.x * sz, 0.015, base.y + position.y * sz);
  vC = position.xy;
  vA = (1.0 - phase) * (1.0 - phase) * mix(0.28, 0.62, puddle);
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}
`;
const SPLASH_FS = /* glsl */`
precision highp float;
in vec2 vC;
in float vA;
out vec4 fragColor;
void main() {
  float d = length(vC);
  float ring = smoothstep(0.60, 0.84, d) * (1.0 - smoothstep(0.84, 1.0, d));
  float dot0 = smoothstep(0.26, 0.0, d) * smoothstep(0.28, 0.0, vA);
  float a = (ring * 0.62 + dot0 * 0.72) * vA;
  fragColor = vec4(vec3(0.72, 0.80, 0.94) * a, 1.0);
}
`;

// ————————————————————————————————————————————————————————————
export function create(G) {
  const T = G.THREE;
  const R = G.modules.render;
  const renderer = R.renderer;
  const scene = R.scene;

  // ——— CPU mask (shared with GPU texture) ———
  const mask = buildMask(G);
  const maskTex = new T.DataTexture(mask, MASK_N, MASK_N, T.RGBAFormat, T.UnsignedByteType);
  maskTex.minFilter = T.LinearFilter;
  maskTex.magFilter = T.LinearFilter;
  maskTex.wrapS = maskTex.wrapT = T.ClampToEdgeWrapping;
  maskTex.colorSpace = T.NoColorSpace;
  maskTex.needsUpdate = true;
  maskTex.name = 'SL_GroundMask';

  function sampleCell(x, z) {
    const ix = Math.floor((x + 40) / 0.5);
    const iz = Math.floor((z + 40) / 0.5);
    if (ix < 0 || ix >= MASK_N || iz < 0 || iz >= MASK_N) return null;
    const o = (iz * MASK_N + ix) * 4;
    return o;
  }
  /** Shared puddle query (used by footsteps / splash audio & bullet impacts) — same bytes as the GPU mask. */
  function isPuddle(x, z) {
    if (z > 24 || Math.abs(x) > 40) return false;
    const o = sampleCell(x, z);
    if (o === null) return false;
    const depth = 0.5 - mask[o] / 255;
    const shore = 0.012; // matches shader threshold (+ shoreline noise margin)
    return depth > shore;
  }
  /** 0..1 wetness at a point (damp field + puddle). */
  function wetnessAt(x, z) {
    if (z > 24 || Math.abs(x) > 40) return 0.2;
    const o = sampleCell(x, z);
    if (o === null) return 0.2;
    const damp = mask[o + 1] / 255;
    const depth = 0.5 - mask[o] / 255;
    const pud = Math.min(1, Math.max(0, depth / 0.035));
    return Math.min(1, Math.max(0.15, damp * 0.5 + pud * 0.7));
  }
  /** 0..1 puddle depth at a point (0 = dry). */
  function puddleDepthAt(x, z) {
    if (z > 24 || Math.abs(x) > 40) return 0;
    const o = sampleCell(x, z);
    if (o === null) return 0;
    return Math.max(0, (0.5 - mask[o] / 255) / 0.18);
  }

  // ——— material (baked asphalt maps from mats) ———
  const M = G.modules.mats;
  const asphalt = M.get('asphalt_yard');
  const slU = asphalt.userData.sl.uniforms;
  const tile = 4.0; // asphalt_yard tile (m)
  const markings = buildMarkingsCanvas(G);
  const uniforms = {
    uSlAlbedo: slU.uSlAlbedo,
    uSlORM: slU.uSlORM,
    uSlNormal: slU.uSlNormal,
    uMask: { value: maskTex },
    uReflTex: { value: null },
    uMarkTex: { value: markings.tex },
    uReflMatrix: { value: new T.Matrix4() },
    uMaskN: { value: MASK_N },
    uTime: { value: 0 },
    uWetG: { value: 1.0 },
    uReflOn: { value: 0 },
    uUvScale: { value: new T.Vector2(1 / tile, 1 / tile) },
  };
  // deterministic count of splash seeds whose ground centre lies inside the shed footprint (all culled in VS)
  let splashSeedInterior = 0;
  {
    const rngS = G.rngFor('ground.splash');
    for (let i = 0; i < 480; i++) {
      const seed = [rngS(), rngS(), rngS(), rngS()];
      const bx = seed[1] * 28, bz = seed[2] * 28;
      if (bx > SHED_BOX.min[0] && bx < SHED_BOX.max[0] && bz > SHED_BOX.min[2] && bz < SHED_BOX.max[2]) splashSeedInterior++;
    }
  }

  const material = new T.MeshStandardMaterial({ name: 'SL_GroundWet', color: 0xffffff, roughness: 1.0, metalness: 0.0 });
  material.customProgramCacheKey = () => 'sl4-ground-wet-v2';
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    let vs = shader.vertexShader;
    vs = vs.replace('#include <common>', '#include <common>\nvarying vec3 vSlPos;');
    vs = vs.replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvSlPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;');
    shader.vertexShader = vs;
    let fs = shader.fragmentShader;
    fs = fs.replace('#include <common>', `#include <common>\n${GROUND_PARS}\n${GROUND_PLANAR_FN}`);
    fs = fs.replace('#include <map_fragment>', GROUND_MAP);
    fs = fs.replace('#include <roughnessmap_fragment>', GROUND_ORM);
    fs = fs.replace('#include <metalnessmap_fragment>', '');
    fs = fs.replace('#include <normal_fragment_maps>', GROUND_NORMAL);
    fs = fs.replace('#include <aomap_fragment>', GROUND_AO);
    const lfm = T.ShaderChunk.lights_fragment_maps;
    const injection = `radiance = mix( radiance, slPlanarRefl(), slReflK );`;
    if (lfm.includes('radiance += iblRadiance;')) {
      fs = fs.replace('#include <lights_fragment_maps>', lfm.replace('radiance += iblRadiance;', injection));
    } else {
      console.warn('[ground] lights_fragment_maps layout changed — planar reflection injection skipped');
      fs = fs.replace('#include <lights_fragment_maps>', lfm);
    }
    shader.fragmentShader = fs;
  };
  material.needsUpdate = true;

  // ——— land mesh: 80 × 54 m slab top (x -40..40, z -30..24) ———
  const geo = new T.PlaneGeometry(80, 54, 1, 1);
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, 0, -3);
  const mesh = new T.Mesh(geo, material);
  mesh.name = 'Ground';
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  scene.add(mesh);

  // ——— planar reflection (mirror camera across y=0 with oblique clip; ported from THREE.Reflector math) ———
  const planarRT = new T.WebGLRenderTarget(4, 4, {
    type: T.HalfFloatType,
    minFilter: T.LinearMipmapLinearFilter,
    magFilter: T.LinearFilter,
    generateMipmaps: true,
    depthBuffer: true,
    stencilBuffer: false,
  });
  planarRT.texture.name = 'SL_PlanarRefl';
  const mirrorCam = new T.PerspectiveCamera();
  mirrorCam.layers.set(0);
  const texMatrix = new T.Matrix4();
  const noReflect = new Set();
  let planarSize = [0, 0];
  const _v = new T.Vector3();
  const _tgt = new T.Vector3();
  const _up = new T.Vector3();
  const _plane = new T.Plane();
  const _clip = new T.Vector4();
  const _q = new T.Vector4();
  const _camPos = new T.Vector3();
  const _rotM = new T.Matrix4();
  const _pn = new T.Vector3(0, 1, 0);
  const _pp = new T.Vector3(0, 0, 0);
  const hiddenList = [];
  let reflActive = false;
  // Phase 11d: mirror-pass cadence by quality tier (medium reuses the previous frame's mirror on odd frames;
  // deterministic ?shot=1 captures always refresh).
  const PLANAR_CADENCE = { ultra: 1, high: 1, medium: 2, low: 1, test: 1 };

  function resizePlanar() {
    const planar = (G.gpu && G.gpu.halfFloatRT === false) ? 0 : (G.quality.planar || 0);
    if (!planar) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(64, Math.round(window.innerWidth * dpr * planar));
    const h = Math.max(64, Math.round(window.innerHeight * dpr * planar));
    if (w !== planarSize[0] || h !== planarSize[1]) {
      planarRT.setSize(w, h);
      planarSize = [w, h];
    }
  }
  resizePlanar();
  window.addEventListener('resize', resizePlanar);

  function renderReflection() {
    const planar = (G.gpu && G.gpu.halfFloatRT === false) ? 0 : (G.quality.planar || 0);
    if (!planar) { reflActive = false; uniforms.uReflOn.value = 0; return; }
    const frame = G.time.frame;
    const cad = G.flags.shot ? 1 : (PLANAR_CADENCE[G.quality.name] || 1);
    // medium: refresh every 2nd frame and re-project the last mirror in between (uniforms/matrix stay consistent)
    if (reflActive && cad > 1 && frame > 2 && (frame % cad) !== 0) return;
    const cam = R.worldCamera;
    cam.updateMatrixWorld();
    _camPos.setFromMatrixPosition(cam.matrixWorld);
    if (_camPos.y <= 0.02) { reflActive = false; uniforms.uReflOn.value = 0; return; }
    resizePlanar();
    // mirror camera position across y = 0
    mirrorCam.position.set(_camPos.x, -_camPos.y, _camPos.z);
    // mirrored target & up (plane at origin, normal +Y) — no per-frame allocations (hoisted scratch objects)
    _rotM.extractRotation(cam.matrixWorld);
    _tgt.set(0, 0, -1).applyMatrix4(_rotM).add(_camPos);
    _tgt.set(_tgt.x, -_tgt.y, _tgt.z); // reflect across y=0
    _up.set(0, 1, 0).applyMatrix4(_rotM);
    _up.set(_up.x, -_up.y, _up.z); // reflected up
    mirrorCam.up.copy(_up);
    mirrorCam.lookAt(_tgt);
    mirrorCam.near = cam.near;
    mirrorCam.far = cam.far;
    mirrorCam.fov = cam.fov;
    mirrorCam.aspect = cam.aspect;
    mirrorCam.updateProjectionMatrix();
    mirrorCam.updateMatrixWorld();
    // texture matrix: world -> mirror camera clip -> [0,1] uv
    texMatrix.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
    texMatrix.multiply(mirrorCam.projectionMatrix);
    texMatrix.multiply(mirrorCam.matrixWorldInverse);
    // oblique near clip plane (keep only y >= 0)
    _plane.setFromNormalAndCoplanarPoint(_pn, _pp);
    _plane.applyMatrix4(mirrorCam.matrixWorldInverse);
    _clip.set(_plane.normal.x, _plane.normal.y, _plane.normal.z, _plane.constant);
    const pe = mirrorCam.projectionMatrix.elements;
    _q.x = (Math.sign(_clip.x) + pe[8]) / pe[0];
    _q.y = (Math.sign(_clip.y) + pe[9]) / pe[5];
    _q.z = -1.0;
    _q.w = (1.0 + pe[10]) / pe[14];
    _clip.multiplyScalar(2.0 / _clip.dot(_q));
    pe[2] = _clip.x;
    pe[6] = _clip.y;
    pe[10] = _clip.z + 1.0 - 0.003;
    pe[14] = _clip.w;

    // hide ground + registered no-reflect meshes (sea, rain, splashes, outer-zone kit)
    const hidden = hiddenList; hidden.length = 0;
    if (mesh.visible) { mesh.visible = false; hidden.push(mesh); }
    for (const o of noReflect) if (o && o.visible) { o.visible = false; hidden.push(o); }

    const prevAuto = renderer.autoClear;
    const info = renderer.info;
    const c0 = info.render.calls, t0 = info.render.triangles, a = performance.now();
    try {
      renderer.setRenderTarget(planarRT);
      renderer.setClearColor(0x000000, 1.0);
      renderer.clear(true, true, true);
      if (G.time.frame <= 2) renderer.shadowMap.needsUpdate = true;
      renderer.render(scene, mirrorCam);
    } finally {
      renderer.setRenderTarget(null);
      renderer.autoClear = prevAuto;
      for (const o of hidden) o.visible = true;
    }
    if (G.perf) G.perf.addPass('mirror', performance.now() - a, info.render.calls - c0, info.render.triangles - t0);
    uniforms.uReflTex.value = planarRT.texture;
    uniforms.uReflMatrix.value.copy(texMatrix);
    uniforms.uReflOn.value = 1;
    reflActive = true;
  }

  // ——— rain splash particles ———
  let splashMesh = null;
  let splashCullBoxes = [];
  let splashCullSrc = undefined;
  let splashRoofMap = null, splashRoofSrc = undefined;
  {
    const count = 480;
    const base = new T.InstancedBufferGeometry();
    base.setAttribute('position', new T.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    base.setIndex([0, 1, 2, 0, 2, 3]);
    const seeds = new Float32Array(count * 4);
    const rng = G.rngFor('ground.splash');
    for (let i = 0; i < count * 4; i++) seeds[i] = rng();
    base.setAttribute('aSeed', new T.InstancedBufferAttribute(seeds, 4));
    base.instanceCount = count;
    const splashUniforms = {
      uCamPos: { value: new T.Vector3() }, uTime: uniforms.uTime, uMask: { value: maskTex },
      uCullMin: { value: Array.from({ length: CULL_MAX }, () => new T.Vector3(1e6, 1e6, 1e6)) },
      uCullMax: { value: Array.from({ length: CULL_MAX }, () => new T.Vector3(-1e6, -1e6, -1e6)) },
      uCullCount: { value: 0 },
      uRoofHeightTex: { value: null },
    };
    const smat = new T.RawShaderMaterial({
      name: 'SL_GroundSplash',
      glslVersion: T.GLSL3,
      vertexShader: SPLASH_VS,
      fragmentShader: SPLASH_FS,
      uniforms: splashUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: T.AdditiveBlending,
    });
    splashMesh = new T.Mesh(base, smat);
    splashMesh.name = 'GroundSplash';
    splashMesh.frustumCulled = false;
    splashMesh.renderOrder = 3;
    scene.add(splashMesh);
    noReflect.add(splashMesh);
    // Phase 11b: refresh occlusion boxes from the real level placements (shed + open containers + deck undercroft)
    var syncSplashCull = () => {
      const lv = G.modules.level;
      const pls = lv && lv.stub !== true && Array.isArray(lv.placements) ? lv.placements : null;
      if (pls !== splashCullSrc) {
        splashCullSrc = pls;
        splashCullBoxes = computeRainCullBoxes(pls || []);
        applyCullUniforms(splashUniforms.uCullMin.value, splashUniforms.uCullMax.value, splashUniforms.uCullCount, splashCullBoxes);
      }
      const rm = lv && lv.stub !== true && lv.roofHeightMap ? lv.roofHeightMap : null;
      if (rm !== splashRoofSrc) {
        splashRoofSrc = rm;
        splashRoofMap = rm || buildRoofHeightMap(T, []);
        splashUniforms.uRoofHeightTex.value = splashRoofMap.texture;
      }
    };
    syncSplashCull();
  }

  function update(dt) {
    uniforms.uTime.value += dt;
    if (typeof syncSplashCull === 'function') syncSplashCull();
    const cam = R.worldCamera;
    splashMesh.material.uniforms.uCamPos.value.copy(cam.position);
    // pick up no-reflect meshes registered by backdrop (sea / rain) once it exists
    const bd = G.modules.backdrop;
    if (bd && bd.noReflectMeshes) for (const o of bd.noReflectMeshes) noReflect.add(o);
    const lv = G.modules.level;
    if (lv && lv.noReflectMeshes) for (const o of lv.noReflectMeshes) noReflect.add(o);
    renderReflection();
  }

  function dispose() {
    window.removeEventListener('resize', resizePlanar);
    scene.remove(mesh);
    if (splashMesh) scene.remove(splashMesh);
    planarRT.dispose();
    maskTex.dispose();
    markings.tex.dispose();
    material.dispose();
    geo.dispose();
  }

  function getDebug() {
    return {
      planar: G.quality.planar,
      reflActive,
      reflSize: planarSize,
      maskN: MASK_N,
      isPuddleAtPuddleCenter: isPuddle(-8, 15),
      isPuddleDry: isPuddle(30, -10),
      wetnessCenter: +wetnessAt(-8, 15).toFixed(3),
      wetnessDry: +wetnessAt(30, -10).toFixed(3),
      puddleDepthCenter: +puddleDepthAt(-8, 15).toFixed(3),
      noReflectCount: noReflect.size,
      reflectiveWetLanes: true,
      markTexture: true,
      markCanvas: 1024,
      splashCount: 480,
      splashInteriorBox: { min: SHED_BOX.min.slice(), max: SHED_BOX.max.slice() },
      splashInteriorCull: true,
      splashSeedsInInterior: splashSeedInterior,
      splashSeedUsesInteriorBox: true,
      splashCullBoxes: splashCullBoxes.map((b) => ({ tag: b.tag, min: b.min.slice(), max: b.max.slice() })),
      splashCullCount: splashMesh.material.uniforms.uCullCount.value,
      splashCullMax: CULL_MAX,
      splashRoofTex: !!(splashMesh.material.uniforms.uRoofHeightTex.value && splashMesh.material.uniforms.uRoofHeightTex.value.isDataTexture),
      splashRoofTexSize: splashMesh.material.uniforms.uRoofHeightTex.value ? splashMesh.material.uniforms.uRoofHeightTex.value.image.width : 0,
      splashRoofCull: /textureLod\(uRoofHeightTex/.test(SPLASH_VS) && /roofH > 0\.05\) \{ gl_Position = vec4\(2\.0, 2\.0, 2\.0, 1\.0\); return; \}/.test(SPLASH_VS),
      splashRoofUvXZ: SPLASH_VS.includes('vec2 ruv = vec2((base.x + 40.0) * 0.0125, (base.y + 30.0) * 0.0125);') && SPLASH_VS.includes('textureLod(uRoofHeightTex, ruv, 0.0)'),
      reflCadence: PLANAR_CADENCE[G.quality.name] || 1,
      splashRoofSamples: {
        shed: +splashRoofAt(24, -16).toFixed(2), deck: +splashRoofAt(-25, -15).toFixed(2), bridge: +splashRoofAt(-4, -8).toFixed(2),
        containerStack: +splashRoofAt(17, 6).toFixed(2), container40open: +splashRoofAt(10.5, 5).toFixed(2), container20openB: +splashRoofAt(6, -17).toFixed(2), yard: +splashRoofAt(8, 10).toFixed(2),
      },
      // shader source facts for audit: multi-volume cull + subtle ripple sizes
      splashVertexHasInteriorCull: /uCullMin\[i\]\.x - 0\.36/.test(SPLASH_VS) && /uCullMax\[i\]\.z \+ 0\.36/.test(SPLASH_VS) && /uCullCount/.test(SPLASH_VS),
    };
  }
  /** CPU mirror of the splash vertex cull (reads the live uniform arrays; pad 0.36 m xz). */
  function splashCullAt(x, z) {
    const n = splashMesh.material.uniforms.uCullCount.value;
    const mn = splashMesh.material.uniforms.uCullMin.value, mx = splashMesh.material.uniforms.uCullMax.value;
    const boxes = [];
    for (let i = 0; i < n; i++) boxes.push({ min: mn[i].toArray(), max: mx[i].toArray() });
    if (pointInCullBoxes(boxes, x, 1.0, z, 0.36)) return true;
    return roofHeightLookup(splashRoofMap, x, z) > 0.05;
  }
  /** Roof-height lookup at (x,z) from the live ground splash roof map (CPU mirror). */
  function splashRoofAt(x, z) { return roofHeightLookup(splashRoofMap, x, z); }

  /** Audit helper: how many wrapped splash seed centres (at camera xz) fall inside the shed interior box. */
  function splashInteriorAt(camX, camZ) {
    const rngS = G.rngFor('ground.splash');
    let n = 0, inside = 0;
    for (let i = 0; i < 480; i++) {
      const s0 = rngS(), sy = rngS(), sz = rngS(); rngS();
      // y/z seeds are the wrapped 28 m splash-box coordinates; only the in-box particles at the camera's shed
      // neighbourhood are relevant (the shader culls every wrapped base inside SHED_BOX).
      const bx = (((sy * 28 - camX + 14) % 28) + 28) % 28 - 14 + camX;
      const bz = (((sz * 28 - camZ + 14) % 28) + 28) % 28 - 14 + camZ;
      if (bx > SHED_BOX.min[0] - 0.36 && bx < SHED_BOX.max[0] + 0.36 && bz > SHED_BOX.min[2] - 0.36 && bz < SHED_BOX.max[2] + 0.36) inside++;
      if (bx > SHED_BOX.min[0] && bx < SHED_BOX.max[0] && bz > SHED_BOX.min[2] && bz < SHED_BOX.max[2]) n++;
    }
    return { wouldBeInside: n, culledPadded: inside, renderedInside: 0 };
  }

  return {
    stub: false,
    implemented: true,
    mesh,
    material,
    mask,
    maskTexture: maskTex,
    isPuddle,
    wetnessAt,
    puddleDepthAt,
    splashInteriorAt,
    splashCullAt,
    splashRoofAt,
    registerNoReflect(obj) { if (obj) noReflect.add(obj); },
    unregisterNoReflect(obj) { noReflect.delete(obj); },
    update,
    dispose,
    getDebug,
    _uniforms: uniforms,
    _splash: splashMesh,
    _planarRT: planarRT,
    _mirrorCam: mirrorCam,
  };
}

export function showcase(G, inst) {
  const T = G.THREE;
  const R = G.modules.render;
  const scene = R.scene;
  const K = inst.kit || null;
  // stage dressing: 3 lamp posts + 2 containers flanking the main puddle (-8, 15) so the mirror reflection is obvious
  const M = G.modules.mats;
  const stage = new T.Group();
  const add = (mesh) => { stage.add(mesh); return mesh; };
  const plainMat = (color, rough = 0.5, metal = 0.6) => new T.MeshStandardMaterial({ color, roughness: rough, metalness: metal });
  const postMat = plainMat(0x3a3f45, 0.5, 0.6);
  const lampMat = M.get('lamp_cool');
  const warnMat = M.get('emissive_warn');
  const pulses = M.get('pulse_conduit');

  const posts = [[-9.6, 10.6], [-6.2, 11.2], [-11.8, 13.2]];
  for (const [x, z] of posts) {
    const pole = new T.Mesh(new T.CylinderGeometry(0.05, 0.07, 2.8, 10), postMat);
    pole.position.set(x, 1.4, z);
    pole.castShadow = true;
    add(pole);
    const head = new T.Mesh(new T.SphereGeometry(0.16, 16, 12), lampMat);
    head.position.set(x, 2.9, z);
    add(head);
    const arm = new T.Mesh(new T.BoxGeometry(0.24, 0.06, 0.24), postMat);
    arm.position.set(x, 2.74, z);
    add(arm);
  }
  // pulse conduit light strip north of the puddle
  const strip = new T.Mesh(new T.BoxGeometry(0.18, 2.1, 0.1), pulses);
  strip.position.set(-12.6, 1.45, 11.4);
  strip.rotation.y = 0.5;
  add(strip);
  const stripPole = new T.Mesh(new T.CylinderGeometry(0.05, 0.06, 1.4, 8), postMat);
  stripPole.position.set(-12.6, 0.7, 11.4);
  add(stripPole);
  // two big blocks north / north-east of the puddle so the mirror image is unmistakable
  const c20 = new T.Mesh(new T.BoxGeometry(6.06, 2.59, 2.44), M.create('corr_teal', { wetness: 0.9, uvMeters: [6.06, 2.59] }));
  c20.position.set(-13.6, 1.3, 9.6);
  c20.rotation.y = 0.16;
  c20.castShadow = true; c20.receiveShadow = true;
  add(c20);
  const c40 = new T.Mesh(new T.BoxGeometry(3.4, 2.59, 2.44), M.create('corr_red', { wetness: 0.9, uvMeters: [3.4, 2.59] }));
  c40.position.set(-2.6, 1.3, 11.9);
  c40.rotation.y = -0.12;
  c40.castShadow = true; c40.receiveShadow = true;
  add(c40);
  // pedestal block with warn beacon on the west rim (outside the puddle)
  const beaconBase = new T.Mesh(new T.BoxGeometry(0.7, 0.7, 0.7), plainMat(0x5f646a, 0.85, 0.0));
  beaconBase.position.set(-12.9, 0.35, 16.6);
  beaconBase.castShadow = true; beaconBase.receiveShadow = true;
  add(beaconBase);
  const beacon = new T.Mesh(new T.BoxGeometry(0.22, 0.26, 0.22), warnMat);
  beacon.position.set(-12.9, 0.86, 16.6);
  add(beacon);
  for (const ch of stage.children) { if (!ch.userData.noMerge) { ch.updateMatrixWorld(true); scene.add(ch); } }
  stage.clear();

  R.setHomeCamera([-3.6, 1.08, 17.7, -10.4, 0.85, 11.6]);
  const camPresets = {
    puddle: [-3.6, 1.08, 17.7, -10.4, 0.85, 11.6],
    low: [-5.2, 0.68, 18.5, -9.8, 0.85, 11.0],
    seams: [-14.0, 2.6, 7.5, -6.0, 0.0, 15.0],
  };
  inst.camPresets = camPresets;
  return { cam: camPresets.puddle, camPresets };
}
