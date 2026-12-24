// backdrop.js — Phase 4: Gerstner sea (y = -1.6) + CPU-mirrored seaHeightAt, zero-CPU GPU rain (≈9000 instanced
// streaks wrapped around the camera, interior-shed culled), far port skyline (hero prop LOD reuse with minSize 2.6 m
// filter + fog-baked vertex colours), 1 merged vertex-shader blink-beacon mesh, 1 vertex-shader gull flock mesh.

import { createGeoKit } from './geo.js';
import { createPropsModule } from './props.js';
import { FLOW_CONFIG } from '../core/tables/flow-config.js';
import { CULL_MAX, computeRainCullBoxes, applyCullUniforms, pointInCullBoxes } from './cull.js';
import { buildRoofHeightMap, roofHeightLookup } from './roofmap.js';

export const implemented = true;
export const phase = 4;

export const SEA_LEVEL = -1.6;

// 4 Gerstner waves (direction xz, wavelength m, amplitude m, steepness Q, speed factor) — mirrored on CPU.
const SEA_WAVES = [
  { dir: [0.32, -0.947], L: 22.0, A: 0.24, Q: 0.52, spd: 0.55 },
  { dir: [-0.42, -0.907], L: 13.5, A: 0.15, Q: 0.48, spd: 0.62 },
  { dir: [0.77, -0.638], L: 8.2, A: 0.085, Q: 0.42, spd: 0.70 },
  { dir: [-0.68, -0.733], L: 5.1, A: 0.05, Q: 0.38, spd: 0.78 },
];
// 6 fragment detail waves (normals only)
const SEA_DETAIL = [
  { dir: [0.51, -0.86], L: 3.6, A: 0.028, spd: 0.9 },
  { dir: [-0.62, -0.78], L: 2.7, A: 0.022, spd: 1.0 },
  { dir: [0.93, -0.37], L: 1.9, A: 0.016, spd: 1.1 },
  { dir: [-0.21, -0.98], L: 1.3, A: 0.011, spd: 1.2 },
  { dir: [0.15, -0.99], L: 0.95, A: 0.007, spd: 1.35 },
  { dir: [-0.88, -0.47], L: 0.7, A: 0.005, spd: 1.5 },
];
const GRAV = 9.8;
const waveOmega = (L, spd) => Math.sqrt(GRAV * (2 * Math.PI) / L) * spd;
for (const w of SEA_WAVES) { w.k = 2 * Math.PI / w.L; w.omega = waveOmega(w.L, w.spd); }
for (const w of SEA_DETAIL) { w.k = 2 * Math.PI / w.L; w.omega = waveOmega(w.L, w.spd); }

/** CPU mirror of the 4 Gerstner vertical components — used by floating boats (extraction skiff bob). */
export function seaHeightAt(x, z, t) {
  let y = 0;
  for (const w of SEA_WAVES) {
    y += w.A * Math.sin(w.k * (w.dir[0] * x + w.dir[1] * z) - w.omega * t);
  }
  return y;
}

const f = (n) => { const s = Number(n).toFixed(5); return s.includes('.') ? s : s + '.0'; };
const SEA_WAVE_GLSL = `
const vec2 SW_DIR[4] = vec2[4](${SEA_WAVES.map((w) => `vec2(${f(w.dir[0])}, ${f(w.dir[1])})`).join(', ')});
const float SW_K[4] = float[4](${SEA_WAVES.map((w) => f(w.k)).join(', ')});
const float SW_A[4] = float[4](${SEA_WAVES.map((w) => f(w.A)).join(', ')});
const float SW_Q[4] = float[4](${SEA_WAVES.map((w) => f(w.Q)).join(', ')});
const float SW_W[4] = float[4](${SEA_WAVES.map((w) => f(w.omega)).join(', ')});
const vec2 SD_DIR[6] = vec2[6](${SEA_DETAIL.map((w) => `vec2(${f(w.dir[0])}, ${f(w.dir[1])})`).join(', ')});
const float SD_K[6] = float[6](${SEA_DETAIL.map((w) => f(w.k)).join(', ')});
const float SD_A[6] = float[6](${SEA_DETAIL.map((w) => f(w.A)).join(', ')});
const float SD_W[6] = float[6](${SEA_DETAIL.map((w) => f(w.omega)).join(', ')});
`;

const SEA_VS = /* glsl */`
precision highp float;
uniform mat4 viewMatrix;
uniform mat4 projectionMatrix;
uniform float uTime;
in vec3 position;
out vec3 vWorld;
${SEA_WAVE_GLSL}
void main() {
  vec2 p = position.xz;
  vec3 pos = vec3(p.x, ${f(SEA_LEVEL)}, p.y);
  for (int i = 0; i < 4; i++) {
    float th = SW_K[i] * dot(SW_DIR[i], p) - SW_W[i] * uTime;
    float c = cos(th);
    pos.x += SW_Q[i] * SW_A[i] * SW_DIR[i].x * c;
    pos.z += SW_Q[i] * SW_A[i] * SW_DIR[i].y * c;
    pos.y += SW_A[i] * sin(th);
  }
  vWorld = pos;
  gl_Position = projectionMatrix * viewMatrix * vec4(pos, 1.0);
}
`;

const SEA_FS = /* glsl */`
precision highp float;
precision highp int;
uniform vec3 uCamPos;
uniform vec3 uSunDir;
uniform float uTime;
uniform vec4 uHull;       // xz = hull centre, z radius, w foam strength
uniform float uSunInt;
in vec3 vWorld;
out vec4 fragColor;
${SEA_WAVE_GLSL}

float h21(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float vn2(vec2 p) {
  vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), u.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), u.x), u.y);
}
float sdRect(vec2 p, vec2 c, vec2 hs) { vec2 d = abs(p - c) - hs; return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0); }

void main() {
  vec2 p = vWorld.xz;
  // analytic normal from 4 Gerstner + 6 detail waves (heights mirrored; horizontal displacement ignored for slope)
  vec2 grad = vec2(0.0);
  for (int i = 0; i < 4; i++) {
    float th = SW_K[i] * dot(SW_DIR[i], p) - SW_W[i] * uTime;
    // Gerstner crest steepening slightly increases slope via Q
    grad += SW_DIR[i] * (SW_K[i] * SW_A[i] * cos(th) * (1.0 + SW_Q[i] * 0.35));
  }
  for (int i = 0; i < 6; i++) {
    float th = SD_K[i] * dot(SD_DIR[i], p) - SD_W[i] * uTime;
    grad += SD_DIR[i] * (SD_K[i] * SD_A[i] * cos(th));
  }
  vec3 n = normalize(vec3(-grad.x, 1.0, -grad.y));
  vec3 V = normalize(uCamPos - vWorld);
  float NdV = max(dot(n, V), 0.0);
  float F = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);
  vec3 R = reflect(-V, n);
  // procedural storm-dusk sea reflection: dark blue-slate zenith, a thin warm ember line at the horizon, and a
  // tight, glittering sunset path (no broad bright mirror sheet)
  vec3 sky = mix(vec3(0.52, 0.25, 0.10), vec3(0.036, 0.055, 0.086), clamp(pow(max(R.y, 0.0), 0.62) * 1.45, 0.0, 1.0));
  float sdot = max(dot(R, uSunDir), 0.0);
  sky += vec3(1.28, 0.76, 0.33) * (pow(sdot, 8.0) * 0.16 + pow(sdot, 60.0) * 0.46 + pow(sdot, 420.0) * 2.1);
  vec3 deep = vec3(0.008, 0.016, 0.022) + vec3(0.014, 0.024, 0.030) * clamp(n.y, 0.0, 1.0);
  vec3 col = mix(deep, sky, 0.26 + 0.66 * F);
  // tight broken-sunset specular glints on the wave facets
  vec3 Hh = normalize(V + uSunDir);
  float ndh = max(dot(n, Hh), 0.0);
  float spec = pow(ndh, 520.0) * 3.4 + pow(ndh, 90.0) * 0.38 + pow(ndh, 16.0) * 0.055;
  col += vec3(1.28, 0.78, 0.34) * spec * uSunInt;
  // foam: shoreline / land + jetty footprint SDF, hull ring, wave-driven wobble
  float sd = sdRect(p, vec2(0.0, -3.0), vec2(40.0, 27.0));
  sd = min(sd, sdRect(p, vec2(8.0, 37.0), vec2(4.0, 13.0)));
  float wob = (vn2(p * 0.35 + uTime * 0.15) - 0.5) * 2.2 + (vn2(p * 1.1 - uTime * 0.3) - 0.5) * 0.9;
  float swell = 0.5 + 0.5 * sin(uTime * 0.7 + p.x * 0.12 + vn2(p * 0.08) * 5.0);
  float foamTex = vn2(p * 3.1 + 4.0) * 0.6 + vn2(p * 7.3 - 2.0) * 0.4;
  float foam = smoothstep(2.4 + swell * 1.2, 0.05, sd + wob) * (0.35 + 0.65 * foamTex);
  float sdHull = length(p - uHull.xy) - uHull.z;
  // broken ring of foam hugging the hull (modulated by noise so it never reads as a solid disc)
  float hullFoam = smoothstep(0.95, 0.0, sdHull + wob * 0.9) * smoothstep(0.35, 0.8, foamTex) * uHull.w;
  foam = max(foam, hullFoam * 0.75);
  // crest streaks (sparse)
  float crest = smoothstep(0.10, 0.26, length(grad)) * smoothstep(0.55, 0.85, vn2(p * 0.9 + uTime * 0.22));
  foam = clamp(foam + crest * 0.30 * foamTex, 0.0, 1.0);
  col = mix(col, vec3(0.66, 0.68, 0.72) * (0.42 + 0.40 * foamTex), foam * 0.46);
  // distance haze — cool blue-slate, light (storm marine haze, not orange fog)
  float dist = length(uCamPos - vWorld);
  float fogK = 1.0 - exp(-dist * 0.0034);
  col = mix(col, vec3(0.075, 0.095, 0.125), fogK);
  fragColor = vec4(col, 1.0);
}
`;

const RAIN_VS = /* glsl */`
#define CULL_MAX 8
precision highp float;
precision highp int;
uniform mat4 viewMatrix;
uniform mat4 projectionMatrix;
uniform vec3 uCamPos;
uniform vec3 uSunDir;
uniform float uTime;
uniform vec3 uRainVel;
uniform vec3 uBox;
uniform float uStreak;
uniform float uWidth;
uniform float uPxScale;   // world units per screen pixel at 1 m (2*tan(fov/2)/bufferHeight)
uniform vec3 uCullMin[CULL_MAX];   // Phase 11b: shed + pass-through containers + S-1 deck undercroft
uniform vec3 uCullMax[CULL_MAX];
uniform int uCullCount;
uniform sampler2D uRoofHeightTex;  // Phase 11c: static 160×160 roof-height map (shed roof, deck, skybridge, container stacks, silos)
in vec3 position;    // x: along (0..1), y: side (-1..1)
in vec4 aSeed;
out float vSide;
out float vAlong;
out float vBack;
out float vFade;
out float vShade;
out vec3 vWorld;
bool slInBox(vec3 p, vec3 mn, vec3 mx) {
  return p.x > mn.x && p.x < mx.x && p.y > mn.y && p.y < mx.y && p.z > mn.z && p.z < mx.z;
}
void main() {
  vec3 vel = uRainVel * (0.72 + 0.56 * aSeed.w);
  vec3 center = aSeed.xyz * uBox + vel * uTime;
  center = mod(center - uCamPos + uBox * 0.5, uBox) - uBox * 0.5 + uCamPos;
  vec3 dir = normalize(vel);
  float len = uStreak * (0.74 + 0.52 * aSeed.w);   // Phase 10: 0.32–0.52 m fine silver drizzle threads
  // streak ends: dir points DOWN (rain falls), so pTail is the upper end and pHead the lower end
  vec3 pTail = center - dir * len * 0.5;
  vec3 pHead = center + dir * len * 0.5;
  vec3 head = center + dir * len * (position.x - 0.5);
  vec3 vh = (viewMatrix * vec4(head, 1.0)).xyz;
  vec3 vt = (viewMatrix * vec4(head - dir * len, 1.0)).xyz;
  vec3 sd = normalize(vt - vh);
  float distV = max(length(vh), 0.2);
  // ~1 px hairline: world half-width or minimum screen footprint 0.46 px → ~0.92 px total (never a thick white bar)
  float halfW = min(0.02, max(uWidth * (0.78 + 0.44 * aSeed.x), distV * uPxScale * 0.46));
  vec3 side = normalize(cross(sd, normalize(vh))) * halfW;
  vec3 wp = vh + side * position.y;
  gl_Position = projectionMatrix * vec4(wp, 1.0);
  vWorld = head;
  // ——— Phase 11d: ONE occlusion decision per streak (identical for both quad vertices → no torn / stretched quads) ———
  // Roof-height map: sampled at the streak's lower end (x,z) + midpoint; sample uv = ((x+40)/80, (z+30)/80) with texel
  // row 0 = z −30 (DataTexture flipY=false — same mapping as roofmap.js / the CPU mirror). A streak dies the moment its
  // lower tip dips below ANY solid cover top (shed roof, S-1 deck slab, skybridge deck, every container stack,
  // pass-through containers, silos); drops inside containers / under roofs are removed right here in the vertex shader.
  float roofH = textureLod(uRoofHeightTex, vec2((pHead.x + 40.0) * 0.0125, (pHead.z + 30.0) * 0.0125), 0.0).r * 20.0;
  float roofMid = textureLod(uRoofHeightTex, vec2((center.x + 40.0) * 0.0125, (center.z + 30.0) * 0.0125), 0.0).r * 20.0;
  float roofMax = max(roofH, roofMid);
  bool dead = roofMax > 0.05 && pHead.y < roofMax;
  // Multi-volume cull (shed interior, pass-through container boxes, S-1 deck undercroft): either end or the midpoint inside
  if (!dead) {
    for (int i = 0; i < CULL_MAX; i++) {
      if (i >= uCullCount) break;
      if (slInBox(pTail, uCullMin[i], uCullMax[i]) || slInBox(pHead, uCullMin[i], uCullMax[i]) || slInBox(center, uCullMin[i], uCullMax[i])) { dead = true; break; }
    }
  }
  if (dead) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  // Brightness gate: full golden threads only in open sun-facing air; hard-dimmed in the 3 m sheltered band above any
  // roof / obstacle top and near the ground clutter (lowDim), so backlit shadow sides and near-ground rain stay subtle.
  float roofDim = roofMax > 0.05 ? mix(0.16, 1.0, smoothstep(roofMax, roofMax + 3.0, pHead.y)) : 1.0;
  float lowDim = mix(0.32, 1.0, smoothstep(0.6, 4.2, pHead.y - max(roofMax, 0.0)));
  vShade = roofDim * lowDim;
  vSide = position.y;
  vAlong = position.x;
  // golden backlight factor: thin threads catch warm ember light only when looking toward the low sun
  vec3 viewDirW = normalize(center - uCamPos);
  vBack = pow(max(dot(viewDirW, uSunDir), 0.0), 1.6);
  float dcam = length(center - uCamPos);
  vFade = 1.0 - smoothstep(23.0, 30.0, dcam);
  vFade *= 0.40 + 0.60 * smoothstep(0.8, 5.5, dcam);
}
`;
const RAIN_FS = /* glsl */`
#define CULL_MAX 8
precision highp float;
precision highp int;
uniform vec3 uCullMin[CULL_MAX];
uniform vec3 uCullMax[CULL_MAX];
uniform int uCullCount;
uniform sampler2D uRoofHeightTex;
in float vSide;
in float vAlong;
in float vBack;
in float vFade;
in float vShade;
in vec3 vWorld;
out vec4 fragColor;
void main() {
  // second, fragment-exact kill over all occlusion volumes (triangle edges can never leak a streak inside)
  for (int i = 0; i < CULL_MAX; i++) {
    if (i >= uCullCount) break;
    if (vWorld.x > uCullMin[i].x && vWorld.x < uCullMax[i].x && vWorld.y > uCullMin[i].y && vWorld.y < uCullMax[i].y && vWorld.z > uCullMin[i].z && vWorld.z < uCullMax[i].z) discard;
  }
  // Phase 11c: fragment-exact roof-height kill (no streak may leak under a container/roof top along its length)
  vec2 ruv = vec2((vWorld.x + 40.0) * 0.0125, (vWorld.z + 30.0) * 0.0125);
  float roofH = textureLod(uRoofHeightTex, ruv, 0.0).r * 20.0;
  if (roofH > 0.05 && vWorld.y < roofH) discard;
  float side = 1.0 - abs(vSide);
  float sideA = smoothstep(0.0, 0.62, side);
  float along = smoothstep(0.0, 0.16, vAlong) * (1.0 - smoothstep(0.70, 1.0, vAlong));
  // Phase 10: translucent silver-gray micro-rain, barely-there off-axis and faint warm glints only toward the sun
  float a = sideA * along * (0.012 + 0.20 * vBack) * vFade * vShade;
  vec3 rc = mix(vec3(0.50, 0.58, 0.70), vec3(1.22, 0.86, 0.48), vBack) * (0.80 + 0.25 * vBack);
  fragColor = vec4(rc * min(a, 0.72), 1.0);
}
`;

const BEACON_VS = /* glsl */`
precision highp float;
uniform mat4 viewMatrix;
uniform mat4 projectionMatrix;
uniform mat4 modelMatrix;
uniform float uTime;
in vec3 position;
in vec3 color;
in vec3 aBlink;   // period, phase, duty
out vec3 vCol;
void main() {
  float on = step(fract(uTime / aBlink.x + aBlink.y), aBlink.z);
  vCol = color * (0.10 + 4.2 * on);
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0);
}
`;
const BEACON_FS = /* glsl */`
precision highp float;
in vec3 vCol;
out vec4 fragColor;
void main() { fragColor = vec4(vCol, 1.0); }
`;

const BIRD_VS = /* glsl */`
precision highp float;
uniform mat4 viewMatrix;
uniform mat4 projectionMatrix;
uniform float uTime;
uniform vec3 uCenter;
in vec3 position;    // local wing: x = span (-1..1), z = sweep (0..1 tip)
in vec3 aBird;       // phase, radiusVar, heightVar
void main() {
  vec3 p = position;
  float ph = aBird.x * 6.2831853;
  float R = 16.0 + aBird.y * 14.0;
  float a = uTime * (0.17 + 0.05 * aBird.y) * (mod(aBird.x * 7.0, 2.0) < 1.0 ? 1.0 : -1.0) + ph;
  vec3 center = uCenter + vec3(cos(a) * R, 0.0, sin(a) * R);
  center.y = 22.0 + aBird.z * 12.0 + sin(a * 2.0 + ph) * 2.0;
  vec3 tangent = normalize(vec3(-sin(a), 0.0, cos(a))) * sign(mod(aBird.x * 7.0, 2.0) < 1.0 ? 1.0 : -1.0);
  vec3 right = normalize(cross(tangent, vec3(0.0, 1.0, 0.0)));
  float s = abs(p.x);
  float flap = sin(uTime * (6.5 + aBird.y * 3.0) + ph * 3.0);
  vec3 wing = tangent * p.z * 0.6 + right * p.x * 0.95 + vec3(0.0, 1.0, 0.0) * (s * flap * 0.6);
  vec3 wp = center + wing;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;
const BIRD_FS = /* glsl */`
precision highp float;
out vec4 fragColor;
void main() { fragColor = vec4(0.018, 0.022, 0.028, 1.0); }
`;

// ————————————————————————————————————————————————————————————
export function create(G) {
  const T = G.THREE;
  const R = G.modules.render;
  const scene = R.scene;
  const renderer = R.renderer;
  const K = createGeoKit(G);
  const noReflectMeshes = [];
  const uniforms = {
    uTime: { value: 0 },
    uCamPos: { value: new T.Vector3() },
    uSunDir: { value: new T.Vector3().fromArray(FLOW_CONFIG.world.sunDir).normalize() },
    uHull: { value: new T.Vector4(8, 58, 3.4, 1.0) },
    uSunInt: { value: 1.0 },
  };

  // ——————————————————— Gerstner sea (non-uniform grid: dense near shore, coarse far) ———————————————————
  const seaGeo = new T.BufferGeometry();
  {
    const NX = 110, NZ = 96;
    const pos = new Float32Array((NX + 1) * (NZ + 1) * 3);
    let o = 0;
    for (let iz = 0; iz <= NZ; iz++) {
      const t = iz / NZ;
      const z = -60 + Math.pow(t, 2.1) * 470; // -60 .. 410, dense near shore z~24..70
      for (let ix = 0; ix <= NX; ix++) {
        const u = ix / NX;
        const x = -260 + u * 520;
        pos[o++] = x; pos[o++] = SEA_LEVEL; pos[o++] = z;
      }
    }
    const idx = [];
    for (let iz = 0; iz < NZ; iz++) {
      for (let ix = 0; ix < NX; ix++) {
        const a = iz * (NX + 1) + ix, b = a + 1, c = a + NX + 1, d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
    }
    seaGeo.setAttribute('position', new T.BufferAttribute(pos, 3));
    seaGeo.setIndex(idx);
  }
  const seaMat = new T.RawShaderMaterial({
    name: 'SL_SeaGerstner',
    glslVersion: T.GLSL3,
    vertexShader: SEA_VS,
    fragmentShader: SEA_FS,
    uniforms,
    side: T.DoubleSide,
  });
  const seaMesh = new T.Mesh(seaGeo, seaMat);
  seaMesh.name = 'Sea';
  seaMesh.frustumCulled = false;
  scene.add(seaMesh);
  noReflectMeshes.push(seaMesh);

  // ——————————————————— rain: 18000 dense instanced streaks (0.46–0.78 m, >=1.6 px), vertex-shader wrapped around camera ———————————————————
  const rainUniforms = {
    uTime: uniforms.uTime,
    uCamPos: uniforms.uCamPos,
    uSunDir: uniforms.uSunDir,
    uRainVel: { value: new T.Vector3(0.55 * 10.2, -1.0 * 10.2, -0.42 * 10.2) },
    uBox: { value: new T.Vector3(28, 18, 28) },
    uStreak: { value: 0.42 },   // Phase 10: 0.31–0.53 m hairline drizzle (subtle silver silhouette)
    uWidth: { value: 0.0022 },
    uPxScale: { value: 0.0014 },
    uCullMin: { value: Array.from({ length: CULL_MAX }, () => new T.Vector3(1e6, 1e6, 1e6)) },
    uCullMax: { value: Array.from({ length: CULL_MAX }, () => new T.Vector3(-1e6, -1e6, -1e6)) },
    uCullCount: { value: 0 },
    uRoofHeightTex: { value: null },
  };
  // Phase 11b: occlusion volumes are derived from the real level placements (shed + open containers + deck undercroft)
  let rainCullBoxes = [];
  let rainCullSrc = undefined;
  let rainRoofMap = null, rainRoofSrc = undefined;
  function syncRainCull() {
    const lv = G.modules.level;
    const pls = lv && lv.stub !== true && Array.isArray(lv.placements) ? lv.placements : null;
    if (pls !== rainCullSrc) {
      rainCullSrc = pls;
      rainCullBoxes = computeRainCullBoxes(pls || []);
      applyCullUniforms(rainUniforms.uCullMin.value, rainUniforms.uCullMax.value, rainUniforms.uCullCount, rainCullBoxes);
    }
    // Phase 11c: roof-height map texture comes straight from the level (or an empty 160×160 fallback without a level)
    const rm = lv && lv.stub !== true && lv.roofHeightMap ? lv.roofHeightMap : null;
    if (rm !== rainRoofSrc) {
      rainRoofSrc = rm;
      rainRoofMap = rm || buildRoofHeightMap(T, []);
      rainUniforms.uRoofHeightTex.value = rainRoofMap.texture;
    }
  }
  syncRainCull();
  const RAIN_BASE_COUNT = 18000;
  const rainMesh = (() => {
    const COUNT = RAIN_BASE_COUNT;
    const g = new T.InstancedBufferGeometry();
    // base quad: x = along (0..1), y = side (-1..1)
    g.setAttribute('position', new T.BufferAttribute(new Float32Array([
      0, -1, 0, 1, -1, 0, 1, 1, 0, 0, 1, 0,
    ]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const seeds = new Float32Array(COUNT * 4);
    const rng = G.rngFor('backdrop.rain');
    for (let i = 0; i < seeds.length; i++) seeds[i] = rng();
    g.setAttribute('aSeed', new T.InstancedBufferAttribute(seeds, 4));
    g.instanceCount = COUNT;
    const m = new T.RawShaderMaterial({
      name: 'SL_Rain',
      glslVersion: T.GLSL3,
      vertexShader: RAIN_VS,
      fragmentShader: RAIN_FS,
      uniforms: rainUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      // streaks are camera-facing ribbons whose winding follows the view ray — draw both sides so no streak is culled
      side: T.DoubleSide,
      blending: T.AdditiveBlending,
    });
    const mesh = new T.Mesh(g, m);
    mesh.name = 'Rain';
    mesh.frustumCulled = false;
    mesh.renderOrder = 4;
    mesh.visible = true;
    scene.add(mesh);
    noReflectMeshes.push(mesh);
    return mesh;
  })();

  // ——————————————————— far port skyline (prop builders LOD reuse, minSize 2.6 m, fog-baked vertex colors) ———————————————————
  // Aviation beacons are registered HERE at exact structure tips ([x,y,z, period, phase, duty, r,g,b]): boom tips,
  // roof masts, ship masts & high-mast lamps — every beacon is physically attached to a silhouette member.
  const beaconPositions = [];
  const cBeaconRed = [3.2, 0.25, 0.16];
  const cBeaconAmb = [3.4, 0.55, 0.16];
  const addBeacon = (x, y, z, period, phase, col) => beaconPositions.push([x, y, z, period, phase, 0.2, col[0], col[1], col[2]]);
  const skyGeo = (() => {
    const parts = [];
    const fogTint = (d, c) => {
      const t = Math.min(1, Math.max(0, (d - 40) / 300));
      return [c[0] * (1 - t) + 0.060 * t, c[1] * (1 - t) + 0.078 * t, c[2] * (1 - t) + 0.104 * t];
    };
    const pushGeo = (geo, x, y, z, baseCol, ry = 0) => {
      const g = geo.index ? geo.toNonIndexed() : geo;
      const m4 = new T.Matrix4().makeRotationY(ry).setPosition(x, y, z);
      g.applyMatrix4(m4);
      const d = Math.hypot(x, z);
      const c = fogTint(d, baseCol);
      const n = g.attributes.position.count;
      const col = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) { col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2]; }
      g.setAttribute('color', new T.BufferAttribute(col, 3));
      g.deleteAttribute('uv');
      if (g.attributes.normal) g.deleteAttribute('normal');
      parts.push(g);
    };
    const silBox = (w, h, d, x, y, z, col, ry = 0) => pushGeo(new T.BoxGeometry(w, h, d), x, y, z, col, ry);
    // hero container builder reuse with minSize 2.6 m LOD filter
    const P = createPropsModule(G);
    const lodProp = (name, x, y, z, ry, colTint) => {
      const grp = P.build(name);
      grp.position.set(x, y, z);
      grp.rotation.y = ry;
      grp.updateMatrixWorld(true);
      const meshes = [];
      grp.traverse((o) => { if (o.isMesh && !o.userData.noMerge) meshes.push(o); });
      for (const m of meshes) {
        const geo = m.geometry;
        if (!geo.boundingSphere) geo.computeBoundingSphere();
        if (geo.boundingSphere.radius * 2 < 2.6) continue; // LOD filter
        const g = geo.index ? geo.toNonIndexed() : geo.clone();
        g.applyMatrix4(m.matrixWorld);
        const d = Math.hypot(x, z);
        const c = fogTint(d, colTint);
        const n = g.attributes.position.count;
        const col = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) { col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2]; }
        g.setAttribute('color', new T.BufferAttribute(col, 3));
        for (const name2 of Object.keys(g.attributes)) if (!['position', 'color'].includes(name2)) g.deleteAttribute(name2);
        parts.push(g);
      }
    };
    const cStack = [0.085, 0.060, 0.050];
    const cCrane = [0.070, 0.052, 0.046];
    const cShip = [0.060, 0.045, 0.042];
    // container port skyline rows (north, beyond the seawall)
    const rows = [
      [-118, -92, 6, 2], [-96, -116, 7, 3], [36, -86, 5, 2], [70, -104, 6, 3], [118, -88, 6, 2], [-30, -110, 6, 2], [170, -130, 6, 2],
    ];
    for (const [bx, bz, n, layers] of rows) {
      for (let i = 0; i < n; i++) {
        for (let l = 0; l < layers; l++) {
          silBox(12.19, 2.59, 2.5, bx + i * 12.6, 1.3 + l * 2.59, bz + (l % 2) * 0.4, cStack, 0);
        }
      }
    }
    lodProp('container40', -60, 0, -78, 0.1, cStack);
    lodProp('container40', -47, 2.59, -78.3, 0.1, cStack);
    lodProp('container20', 96, 0, -70, -0.2, cStack);
    lodProp('container20', 96, 2.59, -70.2, 0.05, cStack);
    lodProp('transformer_unit', 130, 0, -76, 0.3, cCrane);
    // gantry cranes (lattice legs + boom built from chamfer beams)
    const crane = (cx, cz, h, col, ph) => {
      for (const sx of [-6, 6]) for (const sz of [-4, 4]) {
        pushGeo(K.beam([cx + sx, 0, cz + sz], [cx + sx * 0.5, h, cz + sz * 0.5], 1.4, 1.4), 0, 0, 0, col);
      }
      pushGeo(K.beam([cx - 8, h, cz], [cx + 46, h + 6, cz], 2.0, 2.2), 0, 0, 0, col);
      pushGeo(K.beam([cx - 4, h + 2.2, cz - 2], [cx + 40, h + 8, cz - 2], 1.1, 1.2), 0, 0, 0, col);
      pushGeo(K.beam([cx + 18, h + 4, cz - 1.9], [cx + 18, h - 12, cz - 1.9], 0.5, 0.5), 0, 0, 0, col);
      for (let k = 0; k < 5; k++) {
        // trolley loads hang directly under the sloping main boom (top flush with the boom underside — never floating)
        const x = cx - 6 + k * 11;
        const yb = h + 6 * ((x - (cx - 8)) / 54);
        silBox(3.6, 2.2, 2.4, x, yb - 1.0 - 1.1, cz, col);
      }
      pushGeo(K.beam([cx - 3, h + 3, cz], [cx + 44, h + 3, cz], 1.0, 1.0), 0, 0, 0, col);
      // beacons seated on the two boom tips (octahedra half-embedded into the steel)
      addBeacon(cx + 46, h + 6 + 1.2, cz, 2.2, ph, cBeaconRed);
      addBeacon(cx + 40, h + 8 + 0.75, cz - 2, 2.4, (ph + 0.35) % 1, cBeaconRed);
    };
    crane(-86, -150, 40, cCrane, 0.10);
    crane(22, -170, 44, cCrane, 0.20);
    crane(120, -140, 40, cCrane, 0.30);
    // warehouses + roof signal masts (beacons on the mast tops)
    silBox(46, 14, 26, -30, 7, -128, cStack);
    silBox(1.0, 5.0, 1.0, -12, 14 + 2.5, -124, cCrane);
    addBeacon(-12, 19.32, -124, 3.0, 0.2, cBeaconAmb);
    silBox(30, 11, 20, 84, 5.5, -122, cStack);
    silBox(0.9, 4.4, 0.9, 96, 11 + 2.2, -118, cCrane);
    addBeacon(96, 15.72, -118, 3.2, 0.55, cBeaconAmb);
    // ——— harbor panorama (Phase 8): towering far freighter + heavy shipyard silhouettes across the water ———
    // large moored cargo ship (east, angled): 150 m hull, 8-high deck containers, bridge block, funnel & masts
    silBox(150, 12, 24, 205, SEA_LEVEL + 6, 218, cShip, 0.42);
    silBox(34, 9, 21, 122, SEA_LEVEL + 16.5, 192, cShip, 0.42);                   // forecastle / bow raise
    silBox(24, 20, 20, 262, SEA_LEVEL + 22, 236, cShip, 0.42);                    // bridge superstructure
    silBox(8, 26, 8, 256, SEA_LEVEL + 25, 234, cShip, 0.42);                      // funnel
    for (let k = 0; k < 7; k++) {
      for (let l = 0; l < 3; l++) silBox(14, 2.7, 2.6, 128 + k * 16 + l * 0.5, SEA_LEVEL + 13.4 + l * 2.7, 196 + k * 5.4, cStack, 0.42);
    }
    silBox(0.6, 7.0, 0.6, 262, SEA_LEVEL + 20 + 10 + 3.5, 236, cCrane, 0.42);      // bridge mast
    addBeacon(262, SEA_LEVEL + 37.4, 236, 2.0, 0.15, cBeaconAmb);
    silBox(0.5, 4.6, 0.5, 122, SEA_LEVEL + 16.5 + 4.5 + 2.3, 192, cCrane, 0.42);  // bow jackstaff
    addBeacon(122, SEA_LEVEL + 25.7, 192, 2.2, 0.45, cBeaconRed);
    // opposite-shore heavy shipyard: graving dock walls, docked hull, towering shipyard gantry + hammerhead cranes
    silBox(170, 3, 26, -150, 1.5, -34, cShip);                                    // yard apron quay (west across the basin)
    silBox(150, 14, 20, -168, 10.5, -58, cShip);                                  // dry-dock hull under construction
    silBox(26, 24, 18, -104, 12, -62, cShip);                                     // shipyard fabrication hall
    silBox(30, 34, 22, -210, 17, -74, cShip);                                     // plate mill / assembly tower
    const yardCrane = (cx, cz, h, span, ph) => {
      for (const sx of [-span, span]) {
        pushGeo(K.beam([cx + sx, 0, cz - 4], [cx + sx * 0.55, h, cz], 2.4, 2.4), 0, 0, 0, cCrane);
        pushGeo(K.beam([cx + sx, 0, cz + 4], [cx + sx * 0.55, h, cz], 2.4, 2.4), 0, 0, 0, cCrane);
      }
      pushGeo(K.beam([cx - span * 1.1, h, cz], [cx + span * 1.1, h, cz], 3.0, 3.2), 0, 0, 0, cCrane);
      pushGeo(K.beam([cx - 2, h + 2.4, cz], [cx - 2, h + 14, cz], 2.0, 2.0), 0, 0, 0, cCrane);
      pushGeo(K.beam([cx - 2, h + 14, cz], [cx + span * 0.9, h + 14, cz], 1.0, 1.0), 0, 0, 0, cCrane); // hammerhead tie
      pushGeo(K.beam([cx + span * 0.8, h + 14, cz], [cx + span * 0.8, h - 14, cz], 0.6, 0.6), 0, 0, 0, cCrane);
      addBeacon(cx - 2, h + 14 + 1.0, cz, 2.4, ph, cBeaconRed);
      addBeacon(cx + span * 1.1, h + 1.6, cz, 2.6, (ph + 0.4) % 1, cBeaconRed);
    };
    yardCrane(-132, -58, 52, 22, 0.12);
    yardCrane(-176, -66, 46, 18, 0.55);
    silBox(58, 20, 26, -96, 10, -104, cStack);                                    // far warehouse block
    silBox(1.0, 8.0, 1.0, -80, 20 + 4, -100, cCrane);
    addBeacon(-80, 28.6, -100, 3.0, 0.7, cBeaconAmb);
    // high-mast floodlight towers over the container rows
    const highMast = (x, z, h, ph) => {
      pushGeo(K.beam([x, 0, z], [x, h, z], 0.8, 0.8), 0, 0, 0, cCrane);
      pushGeo(K.beam([x - 3.2, h - 0.4, z], [x + 3.2, h - 0.4, z], 0.5, 0.5), 0, 0, 0, cCrane);
      for (const sx of [-3.2, 0, 3.2]) silBox(1.1, 0.5, 0.9, x + sx, h + 0.1, z, cCrane);
      addBeacon(x, h + 0.82, z, 3.0, ph, cBeaconAmb);
    };
    highMast(-118, -92, 21, 0.35);
    highMast(118, -88, 21, 0.8);
    const merged = parts.length > 1 ? mergeGeometriesSimple(T, parts) : parts[0];
    return merged;
  })();
  const skyMat = new T.MeshBasicMaterial({ name: 'SL_Skyline', vertexColors: true });
  const skyMesh = new T.Mesh(skyGeo, skyMat);
  skyMesh.name = 'Skyline';
  skyMesh.frustumCulled = false;
  scene.add(skyMesh);

  // ——————————————————— merged blink beacons (1 draw call, vertex-shader blink; positions registered by the skyline) ———————————————————
  const beaconMesh = (() => {
    const oct = new T.OctahedronGeometry(0.45, 0); // small aviation lamp — sits on the structure tips above
    const base = oct.toNonIndexed ? oct : oct;
    const nV = base.attributes.position.count;
    const total = nV * beaconPositions.length;
    const pos = new Float32Array(total * 3);
    const col = new Float32Array(total * 3);
    const blink = new Float32Array(total * 3);
    let o = 0;
    beaconPositions.forEach((b) => {
      for (let i = 0; i < nV; i++) {
        pos[o * 3] = base.attributes.position.getX(i) + b[0];
        pos[o * 3 + 1] = base.attributes.position.getY(i) + b[1];
        pos[o * 3 + 2] = base.attributes.position.getZ(i) + b[2];
        col[o * 3] = b[6]; col[o * 3 + 1] = b[7]; col[o * 3 + 2] = b[8];
        blink[o * 3] = b[3]; blink[o * 3 + 1] = b[4]; blink[o * 3 + 2] = b[5];
        o++;
      }
    });
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.BufferAttribute(pos, 3));
    geo.setAttribute('color', new T.BufferAttribute(col, 3));
    geo.setAttribute('aBlink', new T.BufferAttribute(blink, 3));
    const mat = new T.RawShaderMaterial({
      name: 'SL_Beacons',
      glslVersion: T.GLSL3,
      vertexShader: BEACON_VS,
      fragmentShader: BEACON_FS,
      uniforms: { uTime: uniforms.uTime },
    });
    const m = new T.Mesh(geo, mat);
    m.name = 'SkyBeacons';
    m.frustumCulled = false;
    scene.add(m);
    return m;
  })();

  // ——————————————————— gull flock: 12 birds, 1 mesh, all animation in the vertex shader ———————————————————
  const birdMesh = (() => {
    const BIRDS = 12;
    const verts = [];
    const bAttrs = [];
    const rng = G.rngFor('backdrop.birds');
    for (let b = 0; b < BIRDS; b++) {
      const ph = rng();
      const rv = rng();
      const hv = rng();
      for (const side of [-1, 1]) {
        // wing quad: inner (x=side*0.06) → outer tip (x=side*1), sweep z 0 → 0.35
        const inner = [side * 0.07, 0, 0.05];
        const tip = [side * 1.0, 0, 0.42];
        const l0 = [inner[0], inner[1], inner[2] - 0.16];
        const l1 = [inner[0], inner[1], inner[2] + 0.16];
        const l2 = [tip[0], tip[1], tip[2] + 0.1];
        const l3 = [tip[0], tip[1], tip[2] - 0.1];
        const tri = side > 0 ? [l0, l1, l2, l0, l2, l3] : [l0, l2, l1, l0, l3, l2];
        for (const v of tri) { verts.push(v[0], v[1], v[2]); bAttrs.push(ph, rv, hv); }
      }
    }
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.BufferAttribute(new Float32Array(verts), 3));
    geo.setAttribute('aBird', new T.BufferAttribute(new Float32Array(bAttrs), 3));
    const mat = new T.RawShaderMaterial({
      name: 'SL_Birds',
      glslVersion: T.GLSL3,
      vertexShader: BIRD_VS,
      fragmentShader: BIRD_FS,
      uniforms: { uTime: uniforms.uTime, uCenter: { value: new T.Vector3(4, 0, 8) } },
    });
    const m = new T.Mesh(geo, mat);
    m.name = 'Birds';
    m.frustumCulled = false;
    scene.add(m);
    return m;
  })();

  // ——————————————————— skiff bobbing (CPU mirror of the Gerstner vertical sum) ———————————————————
  const floaters = [];
  function attachSkiff(mesh, spec) {
    floaters.push({ mesh, x: spec.x, z: spec.z, baseY: spec.baseY, yaw: spec.yaw || 0, amp: spec.amp !== undefined ? spec.amp : 0.85 });
  }
  /** Reposition a floating skiff (extraction docking tween): updates x/z/baseY/amp of its floater entry. */
  function setSkiffPose(mesh, spec = {}) {
    for (const fl of floaters) {
      if (fl.mesh !== mesh) continue;
      if (spec.x !== undefined) fl.x = spec.x;
      if (spec.z !== undefined) fl.z = spec.z;
      if (spec.baseY !== undefined) fl.baseY = spec.baseY;
      if (spec.amp !== undefined) fl.amp = spec.amp;
      if (spec.yaw !== undefined) fl.yaw = spec.yaw;
      return true;
    }
    return false;
  }

  function update(dt) {
    uniforms.uTime.value += dt;
    syncRainCull();
    // Phase 11d: quality-scaled rain instance count — low 0.5 → 9000, medium 0.8 → 14400, high/ultra 18000, test 0.4 → 7200
    const rainQ = G.quality && typeof G.quality.rain === 'number' ? G.quality.rain : 1;
    const wantRain = Math.max(1, Math.floor(RAIN_BASE_COUNT * rainQ));
    if (rainMesh.geometry.instanceCount !== wantRain) rainMesh.geometry.instanceCount = wantRain;
    const cam = R.worldCamera.position;
    uniforms.uCamPos.value.copy(cam);
    const dbH = Math.max(1, (R.renderer && R.renderer.domElement && R.renderer.domElement.height) || 720);
    rainUniforms.uPxScale.value = 2 * Math.tan(((R.worldCamera && R.worldCamera.fov) || 74) * Math.PI / 360) / dbH;
    // keep rain box centred on the camera (vertex shader wraps around uCamPos; nothing per-particle on CPU)
    const t = uniforms.uTime.value;
    for (const fl of floaters) {
      const h = seaHeightAt(fl.x, fl.z, t);
      const hx = seaHeightAt(fl.x + 0.7, fl.z, t) - seaHeightAt(fl.x - 0.7, fl.z, t);
      const hz = seaHeightAt(fl.x, fl.z + 0.7, t) - seaHeightAt(fl.x, fl.z - 0.7, t);
      fl.mesh.position.set(fl.x, fl.baseY + h * fl.amp, fl.z);
      fl.mesh.rotation.set(fl.yaw || 0, 0, 0);
      fl.mesh.rotation.z = -hx * 0.35;
      fl.mesh.rotation.x = hz * 0.35;
      // keep upright axis along Z length: mesh local length is Z; lean around X/Z axes as computed
      uniforms.uHull.value.set(fl.x, fl.z, 3.6, 1.0);
    }
  }

  function dispose() {
    scene.remove(seaMesh); scene.remove(rainMesh); scene.remove(skyMesh); scene.remove(beaconMesh); scene.remove(birdMesh);
    seaGeo.dispose(); seaMat.dispose();
  }

  /** CPU mirror of the rain streak cull (reads the live uniform arrays — proves the upload, not just constants). */
  function rainCullAt(x, y, z) {
    const n = rainUniforms.uCullCount.value, mn = rainUniforms.uCullMin.value, mx = rainUniforms.uCullMax.value;
    const boxes = [];
    for (let i = 0; i < n; i++) boxes.push({ min: mn[i].toArray(), max: mx[i].toArray() });
    if (pointInCullBoxes(boxes, x, y, z)) return true;
    const rh = roofHeightLookup(rainRoofMap, x, z);
    return rh > 0.05 && y < rh;
  }
  /** Roof-height lookup at (x,z) from the live roof-height map (CPU mirror). */
  function rainRoofAt(x, z) { return roofHeightLookup(rainRoofMap, x, z); }
  function getDebug() {
    const activeBoxes = rainCullBoxes.map((b) => ({ tag: b.tag, min: b.min.slice(), max: b.max.slice() }));
    return {
      waves: SEA_WAVES.length, detailWaves: SEA_DETAIL.length, rainCount: rainMesh.geometry.instanceCount, rainStreak: rainUniforms.uStreak.value, rainWidth: rainUniforms.uWidth.value, rainBox: rainUniforms.uBox.value.toArray(), rainMinPx: 0.92, rainDoubleSided: rainMesh.material.side === T.DoubleSide,
      rainInteriorBox: { min: FLOW_CONFIG.world.shed.interiorBox.min.slice(), max: FLOW_CONFIG.world.shed.interiorBox.max.slice() },
      rainFragmentInteriorCull: /discard/.test(RAIN_FS) && /uCullMin\[i\]\.x/.test(RAIN_FS) && /uCullCount/.test(RAIN_FS),
      rainVertexInteriorCull: /slInBox\(pTail, uCullMin\[i\], uCullMax\[i\]\)/.test(RAIN_VS) && /uCullCount/.test(RAIN_VS),
      rainCullBoxes: activeBoxes, rainCullCount: rainUniforms.uCullCount.value, rainCullMax: CULL_MAX,
      rainRoofTex: !!(rainUniforms.uRoofHeightTex.value && rainUniforms.uRoofHeightTex.value.isDataTexture),
      rainRoofTexSize: rainUniforms.uRoofHeightTex.value ? rainUniforms.uRoofHeightTex.value.image.width : 0,
      rainRoofShade: /roofDim = roofMax > 0\.05 \? mix\(0\.16, 1\.0/.test(RAIN_VS) && /lowDim = mix\(0\.32, 1\.0/.test(RAIN_VS) && /vShade = roofDim \* lowDim;/.test(RAIN_VS) && /\* vShade;/.test(RAIN_FS),
      rainRoofCullVertex: /textureLod\(uRoofHeightTex/.test(RAIN_VS) && /bool dead = roofMax > 0\.05 && pHead\.y < roofMax/.test(RAIN_VS),
      rainPerInstanceCull: /if \(dead\) gl_Position = vec4\(2\.0, 2\.0, 2\.0, 1\.0\);/.test(RAIN_VS) && /slInBox\(pTail/.test(RAIN_VS) && /slInBox\(center/.test(RAIN_VS),
      rainRoofUvXZ: /\(pHead\.x \+ 40\.0\) \* 0\.0125/.test(RAIN_VS) && /\(pHead\.z \+ 30\.0\) \* 0\.0125/.test(RAIN_VS) && /\(center\.z \+ 30\.0\) \* 0\.0125/.test(RAIN_VS),
      rainInstances: rainMesh.geometry.instanceCount, rainMax: RAIN_BASE_COUNT, rainQualityFactor: G.quality && G.quality.rain,
      rainAlphaBase: 0.012, rainAlphaBack: 0.20,
      rainRoofCullFragment: /textureLod\(uRoofHeightTex/.test(RAIN_FS) && /roofH > 0\.05 && vWorld\.y < roofH\) discard/.test(RAIN_FS),
      rainRoofSamples: {
        shedRidge: +rainRoofAt(24, -16).toFixed(2), shedEave: +rainRoofAt(24, -5).toFixed(2), deck: +rainRoofAt(-25, -15).toFixed(2),
        bridge: +rainRoofAt(-4, -8).toFixed(2), containerStack: +rainRoofAt(17, 6).toFixed(2), container40open: +rainRoofAt(10.5, 5).toFixed(2),
        canyonTop: +rainRoofAt(-1.97, 17).toFixed(2), yard: +rainRoofAt(8, 10).toFixed(2),
      },
      beacons: beaconPositions.length, birds: 12, floaters: floaters.length, seaY: SEA_LEVEL,
    };
  }

  return {
    stub: false,
    implemented: true,
    seaHeightAt,
    attachSkiff,
    setSkiffPose,
    noReflectMeshes,
    update,
    dispose,
    getDebug,
    rainCullAt,
    rainRoofAt,
    seaMesh,
    rainMesh,
    skyMesh,
    beaconMesh,
    birdMesh,
  };
}

// minimal non-indexed merge helper (position + color only) to avoid pulling mergeGeometries for the silhouette set
function mergeGeometriesSimple(T, parts) {
  let total = 0;
  for (const g of parts) total += g.attributes.position.count;
  const pos = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  let o = 0;
  for (const g of parts) {
    const p = g.attributes.position, c = g.attributes.color;
    pos.set(p.array.subarray(0, p.count * 3), o * 3);
    col.set(c.array.subarray(0, c.count * 3), o * 3);
    o += p.count;
  }
  const geo = new T.BufferGeometry();
  geo.setAttribute('position', new T.BufferAttribute(pos, 3));
  geo.setAttribute('color', new T.BufferAttribute(col, 3));
  return geo;
}

// ————————————————————————————————————————————————————————————
// ?show=backdrop showcase — quay apron + jetty + bobbing skiff on the Gerstner sea with rain & skyline
// ————————————————————————————————————————————————————————————
export function showcase(G, inst) {
  const T = G.THREE;
  const R = G.modules.render;
  const scene = R.scene;
  const K = createGeoKit(G);
  const M = G.modules.mats;
  const stage = new T.Group();
  const addStatic = (matName, geo, pos, rot = [0, 0, 0], seed = 1) => {
    K.bakeVertexFX(geo, { seed, groundY: -3 });
    const m = new T.Mesh(geo, M.world(matName));
    m.position.set(pos[0], pos[1], pos[2]);
    m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = true;
    m.receiveShadow = true;
    stage.add(m);
    return m;
  };
  // quay apron: x -40..40, z -20..24, top y=0 (sunk 1.6 m below into the sea)
  addStatic('concrete_quay', K.chamferBox(80, 1.8, 44, 0.08), [0, -0.9, 2], [0, 0, 0], 11);
  // jetty deck 8 x 26 at x[4,12] z[24,50]
  addStatic('steel_plate_deck', K.chamferBox(8, 0.35, 26, 0.05), [8, -0.175, 37], [0, 0, 0], 12);
  // piles into the sea
  const pileGeo = K.cylinder(0.32, 0.36, 4.2, 10);
  for (const x of [4.5, 11.5]) for (let z = 26; z <= 48; z += 4.4) addStatic('rust_heavy', pileGeo.clone(), [x, -2.1, z], [0, 0, 0], 13 + z);
  // a couple of bollards / rail posts on the jetty
  for (const z of [27, 33, 39, 45]) {
    addStatic('steel_galvanized', K.cylinder(0.05, 0.06, 4.0, 8), [4.5, 2.0, z], [0, 0, 0], 21 + z);
    addStatic('steel_galvanized', K.cylinder(0.05, 0.06, 4.0, 8), [11.5, 2.0, z], [0, 0, 0], 31 + z);
  }
  K.mergeStatic(stage, scene);
  // skiff bobbing at the berth [8, -1.35, 58]
  const P = createPropsModule(G);
  const skiff = P.build('extraction_skiff');
  skiff.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
  skiff.position.set(8, -1.35, 58);
  scene.add(skiff);
  inst.attachSkiff(skiff, { x: 8, z: 58, baseY: -1.35, yaw: 0, amp: 0.8 });

  const cams = {
    sea: [8.1, 2.6, 44.5, 8.2, -1.4, 64.0],
    skyline: [-8.0, 5.2, 24.0, 30.0, 16.0, -160.0],
    shore: [16.5, 3.2, 31.0, 2.0, -1.6, 46.0],
  };
  R.setHomeCamera(cams.sea);
  inst.camPresets = cams;
  return { cam: cams.sea, camPresets: cams };
}
