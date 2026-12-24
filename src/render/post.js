// Custom 9-pass HDR post-processing pipeline (NO EffectComposer / UnrealBloomPass).
// Fullscreen triangle + OrthographicCamera(-1,1,1,-1,0,1); every pass is a RawShaderMaterial (GLSL3).
//
//   P0  world pass + viewmodel pass (depthRange 0..0.05) into hdrRT (HalfFloat MSAA + DepthTexture)
//   P1  half-res linear depth (texelFetch, exact)
//   P2  half-res Depth AO (IGN spiral, min-diff normal) + H/V bilateral blur
//   P3  half-res shadow-mapped volumetric shafts (non-linear IGN-stepped march, direct sun shadow map sampling,
//       dual-lobe Henyey-Greenstein, interior dust boost, 170 m analytic fog continuation) + H/V bilateral blur
//   P4  joint depth-weighted 2x2 bilateral upsample + AO/volumetric composite -> sceneRT
//   P5  camera motion blur (high/ultra): uPrevViewProj * uInvViewProj reprojection, shutter <= 0.5
//   P6  6-level bloom (Karis-weighted first downsample, 13-tap downs, tent ups) + anamorphic horizontal streak
//   P7  1x1 ping-pong auto exposure (tau 1.5 s, snap in ?shot=1, clamp [0.6, 2.0]) + sun screen-space occlusion
//   P8  filmic grade: radial chromatic aberration, ADS blur, energy-conserving bloom (mix 0.065), procedural lens
//       dirt, sun ghosts, ACES->AgX hybrid (mix 0.25), teal/warm split tone, S-curve, lifted blacks -> ldrRT (.a = luma)
//   P9  FXAA on .a luma + edge-aware unsharp (0.3) + animated film grain (0.02) + 1/255 triangular dither + sRGB

import { FULLSCREEN_VS, PRELUDE_FS, TONEMAP_GLSL } from './glsl.js';

const FS_PRE = `#define SALTLINE_POST\n${PRELUDE_FS}\n`;

// ————————————————————————————————————————————————————————————————
// Pass shaders
// ————————————————————————————————————————————————————————————————

const LIN_DEPTH_FS = /* glsl */`
uniform highp sampler2D tDepth;
uniform float uNear;
uniform float uFar;
void main() {
  // exact texelFetch at the full-res top-left of each 2x2 block (bilinear depth creates banding)
  ivec2 px = ivec2(gl_FragCoord.xy) * 2;
  float d = texelFetch(tDepth, px, 0).r;
  fragColor = vec4(slLinearizeDepth(d, uNear, uFar), 0.0, 0.0, 1.0);
}
`;

const AO_FS = /* glsl */`
uniform highp sampler2D tDepthHalf;
uniform vec2 uHalfRes;
uniform float uTanHalfFov;
uniform float uAspect;
uniform float uRadius;
uniform int uTaps;

vec3 slViewPos(vec2 uv, float d) {
  vec2 ndc = uv * 2.0 - 1.0;
  return vec3(ndc.x * d * uTanHalfFov * uAspect, ndc.y * d * uTanHalfFov, -d);
}

void main() {
  vec2 uv = vUv;
  float d0 = textureLod(tDepthHalf, uv, 0.0).r;
  // skip very near (viewmodel depth trick / weapon) and far (> 140 m AO fade)
  if (d0 > 140.0 || d0 < 0.25) { fragColor = vec4(1.0, 0.0, 0.0, 1.0); return; }

  vec2 px = 1.0 / uHalfRes;
  float dL = textureLod(tDepthHalf, uv - vec2(px.x, 0.0), 0.0).r;
  float dR = textureLod(tDepthHalf, uv + vec2(px.x, 0.0), 0.0).r;
  float dD = textureLod(tDepthHalf, uv - vec2(0.0, px.y), 0.0).r;
  float dU = textureLod(tDepthHalf, uv + vec2(0.0, px.y), 0.0).r;

  vec3 p0 = slViewPos(uv, d0);
  vec3 pL = slViewPos(uv - vec2(px.x, 0.0), dL);
  vec3 pR = slViewPos(uv + vec2(px.x, 0.0), dR);
  vec3 pD = slViewPos(uv - vec2(0.0, px.y), dD);
  vec3 pU = slViewPos(uv + vec2(0.0, px.y), dU);

  // min-difference normal reconstruction (picks the nearer neighbor as the same surface)
  vec3 dpdx = (abs(pR.z - p0.z) < abs(pL.z - p0.z)) ? (pR - p0) : (p0 - pL);
  vec3 dpdy = (abs(pU.z - p0.z) < abs(pD.z - p0.z)) ? (pU - p0) : (p0 - pD);
  vec3 n = normalize(cross(dpdx, dpdy));
  if (n.z < 0.0) n = -n;

  float phi = slIGN(gl_FragCoord.xy) * 6.2831853;
  float rPx = clamp(uRadius / max(d0 * uTanHalfFov * 2.0, 1e-3) * uHalfRes.y, 3.0, 56.0);
  float occ = 0.0;
  float N = float(uTaps);

  for (int i = 0; i < 16; i++) {
    if (i >= uTaps) break;
    float r = sqrt((float(i) + 0.5) / N);
    float th = float(i) * 2.399963229728653 + phi;
    vec2 off = vec2(cos(th), sin(th)) * r * rPx * px;
    vec2 suv = uv + off;
    float dS = textureLod(tDepthHalf, suv, 0.0).r;
    if (dS > 140.0) continue;
    vec3 pS = slViewPos(suv, dS);
    vec3 v = pS - p0;
    float len = length(v);
    float horizon = dot(v / max(len, 1e-4), n);
    float falloff = 1.0 - smoothstep(uRadius * 0.6, uRadius * 1.6, len);
    occ += clamp(horizon - 0.08, 0.0, 1.0) * falloff;
  }

  float ao = clamp(1.0 - occ / N * 1.9, 0.0, 1.0);
  float fade = 1.0 - smoothstep(70.0, 140.0, d0);   // AO fades out 70 m -> 140 m
  fragColor = vec4(mix(1.0, ao, fade), 0.0, 0.0, 1.0);
}
`;

const AO_BLUR_FS = /* glsl */`
uniform highp sampler2D tAo;
uniform highp sampler2D tDepthHalf;
uniform vec2 uDir;
void main() {
  // wide separable bilateral (9 taps, +-4 half-res texels) — also melts residual IGN spiral grain in dim regions
  float dC = textureLod(tDepthHalf, vUv, 0.0).r;
  float sum = 0.0;
  float wsum = 0.0;
  for (int i = -4; i <= 4; i++) {
    vec2 suv = vUv + uDir * float(i);
    float a = textureLod(tAo, suv, 0.0).r;
    float dS = textureLod(tDepthHalf, suv, 0.0).r;
    float wi = exp(-float(i * i) * 0.09);
    float w = exp(-abs(dS - dC) / (0.035 * dC + 0.02)) * wi;
    sum += a * w;
    wsum += w;
  }
  fragColor = vec4(sum / max(wsum, 1e-5), 0.0, 0.0, 1.0);
}
`;

const VOL_FS = /* glsl */`
uniform highp sampler2D tDepthHalf;
uniform highp sampler2D tShadow;
uniform mat4 uShadowMatrix;
uniform mat4 uInvViewProj;
uniform vec3 uCamPos;
uniform vec3 uCamFwd;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uMaxDist;
uniform int uVolSteps;
uniform float uSigmaOut;
uniform float uSigmaIn;
uniform float uFogHeightK;
uniform vec3 uBoxMin;
uniform vec3 uBoxMax;
uniform float uShadowBias;

float slHG(float cosT, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (12.566370614 * pow(1.0 + g2 - 2.0 * g * cosT, 1.5));
}

float slSunVis(vec3 p) {
  vec4 sc = uShadowMatrix * vec4(p, 1.0);
  vec3 c = sc.xyz / sc.w;
  if (c.x < 0.0 || c.x > 1.0 || c.y < 0.0 || c.y > 1.0 || c.z > 1.0) return 1.0;
  float d = textureLod(tShadow, c.xy, 0.0).r;
  return step(c.z - uShadowBias, d);
}

void main() {
  vec2 uv = vUv;
  float d0 = textureLod(tDepthHalf, uv, 0.0).r;
  vec4 farClip = uInvViewProj * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
  vec3 wFar = farClip.xyz / farClip.w;
  vec3 ro = uCamPos;
  vec3 rd = normalize(wFar - ro);
  float cosF = max(dot(rd, uCamFwd), 1e-3);
  float maxD = min(d0 / cosF, uMaxDist);

  // IGN per-pixel jitter (static pattern: deterministic screenshots; the bilateral blur removes the noise)
  float jitter = slIGN(gl_FragCoord.xy);
  float cosT = dot(rd, uSunDir);
  // Phase 10: bound forward scattering tightly (raw g=0.82 HG peaks ~56× toward the sun and turned the sky into a white bulb;
  // even a 1.9× cap accumulated ~5 HDR over the 200 m sky ray). Strong shafts remain indoors (σin = 0.040).
  float phase = 0.60 * slHG(cosT, 0.70) + 0.40 * slHG(cosT, 0.22);
  phase = min(phase, 1.35);

  float trans = 1.0;
  vec3 scat = vec3(0.0);
  float prevT = 0.0;
  float N = float(uVolSteps);

  for (int i = 0; i < 48; i++) {
    if (i >= uVolSteps) break;
    float f = (float(i) + jitter) / N;
    float t = maxD * f * (0.35 + 0.65 * f);   // non-linear: denser near the camera
    float dt = max(t - prevT, 0.0);
    prevT = t;
    vec3 p = ro + rd * t;
    float hmod = exp(-max(p.y, 0.0) * uFogHeightK);
    float dens = uSigmaOut * hmod;
    // dusty interiorBox with a 0.4 m feathered boundary (no hard density step along the ray -> no grid noise)
    vec3 dmin = p - uBoxMin;
    vec3 dmax = uBoxMax - p;
    float edge = min(min(min(dmin.x, dmin.y), dmin.z), min(min(dmax.x, dmax.y), dmax.z));
    float inBox = smoothstep(0.0, 0.4, edge);
    dens = mix(dens, uSigmaIn * hmod, inBox);
    float vis = slSunVis(p);
    float a = 1.0 - exp(-dens * dt);
    scat += trans * a * vis * phase * uSunColor * 0.62;              // restrained golden shafts through gantries & doors
    trans *= (1.0 - a);
  }
  fragColor = vec4(scat, trans);
}
`;

const VOL_BLUR_FS = /* glsl */`
uniform highp sampler2D tVol;
uniform highp sampler2D tDepthHalf;
uniform vec2 uDir;
void main() {
  // wide separable bilateral (9 taps, +-4 half-res texels, gaussian sigma ~2.4) with a tilted-surface tolerant
  // depth weight: melts the half-res IGN jitter into silky scattering while keeping silhouettes crisp.
  float dC = textureLod(tDepthHalf, vUv, 0.0).r;
  vec4 sum = vec4(0.0);
  float wsum = 0.0;
  for (int i = -4; i <= 4; i++) {
    vec2 suv = vUv + uDir * float(i);
    vec4 v = textureLod(tVol, suv, 0.0);
    float dS = textureLod(tDepthHalf, suv, 0.0).r;
    float wi = exp(-float(i * i) * 0.09);
    float w = exp(-abs(dS - dC) / (0.05 * dC + 0.04)) * wi;
    sum += v * w;
    wsum += w;
  }
  fragColor = sum / max(wsum, 1e-5);
}
`;

const COMPOSITE_FS = /* glsl */`
uniform highp sampler2D tHdr;
uniform highp sampler2D tDepth;
uniform highp sampler2D tDepthHalf;
uniform highp sampler2D tAO;
uniform highp sampler2D tVol;
uniform vec2 uHalfRes;
uniform float uNear;
uniform float uFar;
uniform float uUseAo;
uniform float uAoLo;
uniform float uAoHi;

void main() {
  vec2 uv = vUv;
  float d = slLinearizeDepth(texelFetch(tDepth, ivec2(gl_FragCoord.xy), 0).r, uNear, uFar);

  // joint depth-weighted 2x2 bilateral upsample of the half-res AO + volumetric buffers
  vec2 hp = uv * uHalfRes - 0.5;
  vec2 base = floor(hp);
  vec2 f = hp - base;
  float aoAcc = 0.0;
  vec4 volAcc = vec4(0.0);
  float wAcc = 0.0;
  ivec2 maxI = ivec2(uHalfRes) - 1;
  for (int j = 0; j < 2; j++) {
    for (int i = 0; i < 2; i++) {
      ivec2 ti = clamp(ivec2(base) + ivec2(i, j), ivec2(0), maxI);
      float bw = (i == 0 ? 1.0 - f.x : f.x) * (j == 0 ? 1.0 - f.y : f.y);
      float dT = texelFetch(tDepthHalf, ti, 0).r;
      float dw = 1.0 / (0.02 + abs(dT - d) * 1.5);
      float w = bw * dw;
      aoAcc += texelFetch(tAO, ti, 0).r * w;
      volAcc += texelFetch(tVol, ti, 0) * w;
      wAcc += w;
    }
  }
  float ao = aoAcc / max(wAcc, 1e-6);
  vec4 vol = volAcc / max(wAcc, 1e-6);

  vec3 col = textureLod(tHdr, uv, 0.0).rgb;
  // AO only modulates dark / ambient-lit regions — sunlit surfaces never get dirty halos.
  float lum = slLuma(col);
  float aoMask = (1.0 - smoothstep(uAoLo, uAoHi, lum)) * uUseAo;
  col *= mix(1.0, ao, aoMask);
  col = col * vol.a + vol.rgb;
  fragColor = vec4(col, 1.0);
}
`;

const MOTION_FS = /* glsl */`
uniform highp sampler2D tScene;
uniform highp sampler2D tDepth;
uniform mat4 uInvViewProj;
uniform mat4 uPrevViewProj;
uniform float uShutter;

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  float raw = texelFetch(tDepth, px, 0).r;
  vec3 col = textureLod(tScene, vUv, 0.0).rgb;
  if (raw >= 0.9999) { fragColor = vec4(col, 1.0); return; }
  // First-person weapon / hands layer: viewCamera renders with gl.depthRange(0, 0.05), so its window depth is <= 0.0505.
  // Never reproject those pixels — velocity is zeroed → zero ghosting / trailing copies no matter how fast you sprint or flick.
  if (raw <= 0.0505) { fragColor = vec4(col, 1.0); return; }
  vec4 wp = uInvViewProj * vec4(vUv * 2.0 - 1.0, raw * 2.0 - 1.0, 1.0);
  wp /= wp.w;
  vec4 pc = uPrevViewProj * wp;
  if (pc.w <= 0.0) { fragColor = vec4(col, 1.0); return; }
  vec2 prevUv = pc.xy / pc.w * 0.5 + 0.5;
  vec2 vel = (vUv - prevUv) * uShutter;
  float vlen = length(vel);
  if (vlen < 0.0005) { fragColor = vec4(col, 1.0); return; }
  vel *= min(1.0, 0.045 / vlen);
  vec3 acc = vec3(0.0);
  ivec2 maxP = textureSize(tDepth, 0) - ivec2(1);
  for (int i = 0; i < 6; i++) {
    float t = float(i) / 5.0 - 0.5;
    vec2 suv = vUv + vel * t;
    // never smear neighbouring weapon pixels into the world blur (and vice versa)
    float rd = texelFetch(tDepth, clamp(ivec2(suv * vec2(textureSize(tDepth, 0))), ivec2(0), maxP), 0).r;
    acc += (rd <= 0.0505) ? col : textureLod(tScene, suv, 0.0).rgb;
  }
  fragColor = vec4(acc / 6.0, 1.0);
}
`;

const BLOOM_PRE_FS = /* glsl */`
uniform highp sampler2D tSrc;
uniform vec2 uSrcTexel;
uniform float uThreshold;

float slKaris(vec3 c) { return 1.0 / (1.0 + slLuma(c)); }

void main() {
  vec2 o = uSrcTexel * 0.5;
  vec3 c0 = textureLod(tSrc, vUv + vec2(-o.x, -o.y), 0.0).rgb;
  vec3 c1 = textureLod(tSrc, vUv + vec2(o.x, -o.y), 0.0).rgb;
  vec3 c2 = textureLod(tSrc, vUv + vec2(-o.x, o.y), 0.0).rgb;
  vec3 c3 = textureLod(tSrc, vUv + vec2(o.x, o.y), 0.0).rgb;
  vec3 p0 = max(c0 - uThreshold, 0.0);
  vec3 p1 = max(c1 - uThreshold, 0.0);
  vec3 p2 = max(c2 - uThreshold, 0.0);
  vec3 p3 = max(c3 - uThreshold, 0.0);
  float w0 = slKaris(p0), w1 = slKaris(p1), w2 = slKaris(p2), w3 = slKaris(p3);
  vec3 col = (p0 * w0 + p1 * w1 + p2 * w2 + p3 * w3) / max(w0 + w1 + w2 + w3, 1e-5);
  fragColor = vec4(col, 1.0);
}
`;

const DOWN_FS = /* glsl */`
uniform highp sampler2D tSrc;
uniform vec2 uSrcTexel;
void main() {
  vec2 t = uSrcTexel;
  vec3 a = textureLod(tSrc, vUv + t * vec2(-2.0, -2.0), 0.0).rgb;
  vec3 b = textureLod(tSrc, vUv + t * vec2(0.0, -2.0), 0.0).rgb;
  vec3 c = textureLod(tSrc, vUv + t * vec2(2.0, -2.0), 0.0).rgb;
  vec3 d = textureLod(tSrc, vUv + t * vec2(-2.0, 0.0), 0.0).rgb;
  vec3 e = textureLod(tSrc, vUv, 0.0).rgb;
  vec3 f = textureLod(tSrc, vUv + t * vec2(2.0, 0.0), 0.0).rgb;
  vec3 g = textureLod(tSrc, vUv + t * vec2(-2.0, 2.0), 0.0).rgb;
  vec3 h = textureLod(tSrc, vUv + t * vec2(0.0, 2.0), 0.0).rgb;
  vec3 i = textureLod(tSrc, vUv + t * vec2(2.0, 2.0), 0.0).rgb;
  vec3 j = textureLod(tSrc, vUv + t * vec2(-1.0, -1.0), 0.0).rgb;
  vec3 k = textureLod(tSrc, vUv + t * vec2(1.0, -1.0), 0.0).rgb;
  vec3 l = textureLod(tSrc, vUv + t * vec2(-1.0, 1.0), 0.0).rgb;
  vec3 m = textureLod(tSrc, vUv + t * vec2(1.0, 1.0), 0.0).rgb;
  vec3 col = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
  fragColor = vec4(col, 1.0);
}
`;

const UP_FS = /* glsl */`
uniform highp sampler2D tHigh;
uniform highp sampler2D tLow;
uniform vec2 uLowTexel;
void main() {
  vec2 t = uLowTexel;
  vec3 s = vec3(0.0);
  s += textureLod(tLow, vUv + t * vec2(-1.0, -1.0), 0.0).rgb;
  s += textureLod(tLow, vUv + t * vec2(0.0, -1.0), 0.0).rgb * 2.0;
  s += textureLod(tLow, vUv + t * vec2(1.0, -1.0), 0.0).rgb;
  s += textureLod(tLow, vUv + t * vec2(-1.0, 0.0), 0.0).rgb * 2.0;
  s += textureLod(tLow, vUv, 0.0).rgb * 4.0;
  s += textureLod(tLow, vUv + t * vec2(1.0, 0.0), 0.0).rgb * 2.0;
  s += textureLod(tLow, vUv + t * vec2(-1.0, 1.0), 0.0).rgb;
  s += textureLod(tLow, vUv + t * vec2(0.0, 1.0), 0.0).rgb * 2.0;
  s += textureLod(tLow, vUv + t * vec2(1.0, 1.0), 0.0).rgb;
  vec3 hi = textureLod(tHigh, vUv, 0.0).rgb;
  fragColor = vec4(hi + s / 16.0, 1.0);
}
`;

const STREAK_FS = /* glsl */`
uniform highp sampler2D tSrc;
uniform vec2 uTexelStep;
uniform float uThreshold;
void main() {
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int i = -4; i <= 4; i++) {
    float w = exp(-float(i * i) * 0.12);
    vec3 c = textureLod(tSrc, vUv + uTexelStep * float(i), 0.0).rgb;
    c = max(c - uThreshold, 0.0);
    acc += c * w;
    wsum += w;
  }
  fragColor = vec4(acc / wsum, 1.0);
}
`;

const ADAPT_FS = /* glsl */`
uniform highp sampler2D tScene;
uniform highp sampler2D tPrev;
uniform highp sampler2D tDepth;
uniform vec2 uRes;
uniform mat4 uViewProj;
uniform vec3 uCamPos;
uniform vec3 uSunDir;
uniform float uDt;
uniform float uTau;
uniform float uKey;
uniform float uSnap;
uniform float uFirst;
uniform float uNear;
uniform float uFar;

void main() {
  // center-weighted log-average luminance (9 taps over the full HDR scene)
  vec2 uvs[9];
  uvs[0] = vec2(0.5, 0.5);
  uvs[1] = vec2(0.31, 0.31); uvs[2] = vec2(0.69, 0.31); uvs[3] = vec2(0.31, 0.69); uvs[4] = vec2(0.69, 0.69);
  uvs[5] = vec2(0.12, 0.5); uvs[6] = vec2(0.88, 0.5); uvs[7] = vec2(0.5, 0.12); uvs[8] = vec2(0.5, 0.88);
  float ws[9];
  ws[0] = 0.28;
  ws[1] = 0.125; ws[2] = 0.125; ws[3] = 0.125; ws[4] = 0.125;
  ws[5] = 0.0625; ws[6] = 0.0625; ws[7] = 0.0625; ws[8] = 0.0625;
  float logSum = 0.0;
  for (int i = 0; i < 9; i++) {
    vec3 c = textureLod(tScene, uvs[i], 0.0).rgb;
    logSum += log2(max(slLuma(c), 1e-4)) * ws[i];
  }
  float avgLum = exp2(logSum);
  float target = clamp(uKey / max(avgLum, 1e-4), 0.6, 1.82);
  float prev = uFirst > 0.5 ? 1.0 : texelFetch(tPrev, ivec2(0), 0).r;
  float k = uSnap > 0.5 ? 1.0 : (1.0 - exp(-uDt / uTau));
  float exposure = mix(prev, target, k);

  // sun/moon screen-space occlusion (sampled against the world depth buffer)
  float vis = 0.0;
  vec4 clip = uViewProj * vec4(uCamPos + uSunDir * 600.0, 1.0);
  if (clip.w > 0.0) {
    vec2 suv = clip.xy / clip.w * 0.5 + 0.5;
    if (suv.x > 0.0 && suv.x < 1.0 && suv.y > 0.0 && suv.y < 1.0) {
      float v = 0.0;
      for (int j = 0; j < 5; j++) {
        vec2 off = vec2(0.0);
        if (j == 1) off = vec2(-2.0, 0.0);
        else if (j == 2) off = vec2(2.0, 0.0);
        else if (j == 3) off = vec2(0.0, -2.0);
        else if (j == 4) off = vec2(0.0, 2.0);
        vec2 p2 = clamp(suv + off / uRes, vec2(0.0), vec2(1.0));
        float d = texelFetch(tDepth, ivec2(p2 * uRes), 0).r;
        v += step(150.0, slLinearizeDepth(d, uNear, uFar));
      }
      vis = v / 5.0;
    }
  }
  fragColor = vec4(exposure, vis, 0.0, 1.0);
}
`;

const GRADE_FS = /* glsl */`
${TONEMAP_GLSL}
uniform highp sampler2D tScene;
uniform highp sampler2D tBloom;
uniform highp sampler2D tBloomLow;
uniform highp sampler2D tStreak;
uniform highp sampler2D tAdapt;
uniform float uTime;
uniform float uDamage;
uniform float uAds;
uniform float uLowHealth;
uniform float uExposureOverride;
uniform vec2 uRes;
uniform vec2 uSunUV;

float slDirt(vec2 uv) {
  vec2 p = uv * vec2(2.0, 1.1);
  float d = 0.55 * slVal(p * 3.1 + 1.7) * slVal(p * 7.3 + 4.1);
  vec2 cell = floor(uv * vec2(14.0, 8.0));
  vec2 g = fract(uv * vec2(14.0, 8.0)) - 0.5;
  float spots = smoothstep(0.42, 0.05, length(g) + slVal(uv * 30.0) * 0.15);
  d += spots * 0.35 * smoothstep(0.5, 0.85, slVal(cell + 3.3));
  float vig = smoothstep(0.85, 0.25, length(uv - 0.5));
  return clamp(d, 0.0, 1.0) * vig;
}

void main() {
  vec2 uv = vUv;
  vec2 dir = uv - 0.5;
  float r2 = dot(dir, dir);
  vec4 ad = texelFetch(tAdapt, ivec2(0), 0);
  float exposure = uExposureOverride > 0.0 ? uExposureOverride : ad.r;
  float sunVis = ad.g;

  // 1) subtle radial chromatic aberration
  float ca = (0.0013 + uDamage * 0.006) * (0.35 + r2 * 2.6);
  vec3 col;
  col.r = textureLod(tScene, uv + dir * ca, 0.0).r;
  col.g = textureLod(tScene, uv, 0.0).g;
  col.b = textureLod(tScene, uv - dir * ca, 0.0).b;
  col *= exposure;

  // 2) ADS peripheral blur placeholder (uniform uAds; driven by weapon module in Phase 5)
  if (uAds > 0.001) {
    vec3 blurred = textureLod(tBloomLow, uv, 0.0).rgb * exposure;
    float edge = smoothstep(0.18, 0.55, r2) * uAds;
    col = mix(col, blurred + col * 0.35, edge * 0.5);
  }

  // 3) energy-conserving bloom + anamorphic streak + procedural lens dirt
  vec3 bloom = textureLod(tBloom, uv, 0.0).rgb * exposure;
  col = mix(col, bloom, 0.034);
  col += textureLod(tStreak, uv, 0.0).rgb * exposure * vec3(1.0, 0.72, 0.42) * 0.014;
  col += slDirt(uv) * slLuma(bloom) * 0.18;

  // 4) sun/moon ghosts + diffraction halo (fade by sun visibility & screen edges)
  if (sunVis > 0.001) {
    vec2 sp = uSunUV;
    float aspect = uRes.x / uRes.y;
    vec3 ghost = vec3(0.0);
    for (int i = 1; i <= 4; i++) {
      float fi = float(i);
      vec2 gp = sp + (vec2(0.5) - sp) * (0.45 + fi * 0.42);
      float rad = 0.035 + fi * 0.022;
      float d = length((uv - gp) * vec2(aspect, 1.0));
      float disc = smoothstep(rad, rad * 0.55, d);
      ghost += disc * vec3(0.50 + 0.14 * fi, 0.33, 0.16) * 0.042;
    }
    float sd = length((uv - sp) * vec2(aspect, 1.0));
    ghost += vec3(1.05, 0.74, 0.40) * (smoothstep(0.25, 0.0, sd) * 0.07 + pow(max(0.0, 1.0 - sd * 3.0), 6.0) * 0.15);
    float edgeFade = smoothstep(0.0, 0.12, sp.x) * smoothstep(1.0, 0.88, sp.x) * smoothstep(0.0, 0.12, sp.y) * smoothstep(1.0, 0.88, sp.y);
    col += ghost * sunVis * edgeFade * exposure * 0.20;
  }

  // 5) hybrid tonemap + storm-dusk split tone: cool blue-slate shadows, warm amber highlights, deeper contrast
  vec3 tm = mix(slAces(col), slAgx(col), 0.22);
  float l = slLuma(tm);
  tm *= mix(vec3(0.90, 0.97, 1.09), vec3(1.10, 1.01, 0.90), smoothstep(0.0, 0.85, l));
  tm = mix(tm, tm * tm * (3.0 - 2.0 * tm), 0.24);
  tm = mix(vec3(slLuma(tm)), tm, 1.07);
  tm += vec3(0.006, 0.0075, 0.010);

  // 6) lens vignette + gameplay overlays (damage / low health, reserved uniforms)
  float vig = smoothstep(0.95, 0.28, length((uv - 0.5) * vec2(1.0, 0.92)) * 1.15);
  tm *= mix(0.88, 1.0, vig);
  tm = mix(vec3(slLuma(tm)), tm, 1.0 - 0.55 * uLowHealth);
  float dmgEdge = smoothstep(0.22, 0.78, length((uv - 0.5) * vec2(1.0, 0.9)) * 1.3) * uDamage;
  tm = mix(tm, tm * vec3(1.15, 0.42, 0.40), clamp(dmgEdge * 1.4, 0.0, 0.85));
  tm = clamp(tm, 0.0, 1.0);
  fragColor = vec4(tm, slLuma(tm));
}
`;

const FINAL_FS = /* glsl */`
uniform highp sampler2D tLdr;
uniform vec2 uRes;
uniform float uTime;
uniform float uGrain;
uniform float uSharpen;

void main() {
  vec2 rcp = 1.0 / uRes;
  vec2 uv = vUv;
  vec4 cM = textureLod(tLdr, uv, 0.0);
  float lNW = textureLod(tLdr, uv + vec2(-1.0, -1.0) * rcp, 0.0).a;
  float lNE = textureLod(tLdr, uv + vec2(1.0, -1.0) * rcp, 0.0).a;
  float lSW = textureLod(tLdr, uv + vec2(-1.0, 1.0) * rcp, 0.0).a;
  float lSE = textureLod(tLdr, uv + vec2(1.0, 1.0) * rcp, 0.0).a;
  float lMin = min(cM.a, min(min(lNW, lNE), min(lSW, lSE)));
  float lMax = max(cM.a, max(max(lNW, lNE), max(lSW, lSE)));
  float contrast = lMax - lMin;

  // FXAA (Lottes console variant) driven by the .a luma channel
  vec3 col = cM.rgb;
  float fxaaAmt = 0.0;
  if (contrast > 0.035) {
    vec2 dir;
    dir.x = -((lNW + lNE) - (lSW + lSE));
    dir.y = ((lNW + lSW) - (lNE + lSE));
    float dirReduce = max((lNW + lNE + lSW + lSE) * 0.03125, 0.0078125);
    float rcpDir = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
    dir = clamp(dir * rcpDir, vec2(-8.0), vec2(8.0)) * rcp;
    vec3 rgbA = 0.5 * (textureLod(tLdr, uv + dir * (1.0 / 3.0 - 0.5), 0.0).rgb + textureLod(tLdr, uv + dir * (2.0 / 3.0 - 0.5), 0.0).rgb);
    vec3 rgbB = rgbA * 0.5 + 0.25 * (textureLod(tLdr, uv - dir * 0.5, 0.0).rgb + textureLod(tLdr, uv + dir * 0.5, 0.0).rgb);
    float lB = slLuma(rgbB);
    col = (lB < lMin || lB > lMax) ? rgbA : rgbB;
    fxaaAmt = smoothstep(0.035, 0.25, contrast);
  }

  // edge-aware unsharp mask, backed off where FXAA contrast is high
  vec3 blur = (textureLod(tLdr, uv + vec2(1.0, 0.0) * rcp, 0.0).rgb
             + textureLod(tLdr, uv + vec2(-1.0, 0.0) * rcp, 0.0).rgb
             + textureLod(tLdr, uv + vec2(0.0, 1.0) * rcp, 0.0).rgb
             + textureLod(tLdr, uv + vec2(0.0, -1.0) * rcp, 0.0).rgb) * 0.25;
  col += (col - blur) * uSharpen * (1.0 - fxaaAmt);

  // animated luminance-weighted film grain
  float grain = slHash12(gl_FragCoord.xy + vec2(uTime * 91.7, uTime * 47.3)) - 0.5;
  float lumaW = 0.25 + 0.75 * smoothstep(0.02, 0.40, slLuma(col));
  col += grain * 2.0 * uGrain * lumaW;

  // triangular 1/255 dither (kills sky banding)
  float d1 = slHash12(gl_FragCoord.xy + vec2(17.3, 9.1) + fract(uTime) * 61.0);
  float d2 = slHash12(gl_FragCoord.xy + vec2(41.7, 27.9) + fract(uTime) * 37.0);
  col += (d1 - d2) / 255.0;

  // sRGB encode
  col = clamp(col, 0.0, 1.0);
  vec3 srgb = mix(col * 12.92, 1.055 * pow(col, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), col));
  fragColor = vec4(srgb, 1.0);
}
`;

// ————————————————————————————————————————————————————————————————
// Pipeline
// ————————————————————————————————————————————————————————————————

export function createPost(G, renderer) {
  const T = G.THREE;
  const hasFloatRT = !!renderer.extensions.has('EXT_color_buffer_float');
  const DEPTH_RT_TYPE = hasFloatRT ? T.FloatType : T.HalfFloatType;
  const ADAPT_RT_TYPE = hasFloatRT ? T.FloatType : T.HalfFloatType;

  // fullscreen triangle
  const quadGeo = new T.BufferGeometry();
  quadGeo.setAttribute('position', new T.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  const quadMesh = new T.Mesh(quadGeo, null);
  quadMesh.frustumCulled = false;
  const quadScene = new T.Scene();
  quadScene.add(quadMesh);
  const quadCam = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const mk = (name, uniforms, fsBody) => new T.RawShaderMaterial({
    name,
    glslVersion: T.GLSL3,
    depthTest: false,
    depthWrite: false,
    vertexShader: FULLSCREEN_VS,
    fragmentShader: FS_PRE + fsBody,
    uniforms,
  });

  const matLinDepth = mk('SL_P1_LinDepth', {
    tDepth: { value: null }, uNear: { value: 0.08 }, uFar: { value: 900 },
  }, LIN_DEPTH_FS);

  const matAO = mk('SL_P2_AO', {
    tDepthHalf: { value: null }, uHalfRes: { value: new T.Vector2(1, 1) },
    uTanHalfFov: { value: 0.75 }, uAspect: { value: 1.0 }, uRadius: { value: 0.65 }, uTaps: { value: 12 },
  }, AO_FS);

  const matAoBlur = mk('SL_P2_AOBlur', {
    tAo: { value: null }, tDepthHalf: { value: null }, uDir: { value: new T.Vector2() },
  }, AO_BLUR_FS);

  const matVol = mk('SL_P3_Volumetric', {
    tDepthHalf: { value: null }, tShadow: { value: null },
    uShadowMatrix: { value: new T.Matrix4() }, uInvViewProj: { value: new T.Matrix4() },
    uCamPos: { value: new T.Vector3() }, uCamFwd: { value: new T.Vector3(0, 0, -1) },
    uSunDir: { value: new T.Vector3(0, 1, 0) }, uSunColor: { value: new T.Vector3(1, 1, 1) },
    uMaxDist: { value: 200 }, uVolSteps: { value: 16 },
    uSigmaOut: { value: 0.0022 }, uSigmaIn: { value: 0.040 }, uFogHeightK: { value: 0.035 },
    uBoxMin: { value: new T.Vector3(1e9, 1e9, 1e9) }, uBoxMax: { value: new T.Vector3(-1e9, -1e9, -1e9) },
    uShadowBias: { value: 0.0009 },
  }, VOL_FS);

  const matVolBlur = mk('SL_P3_VolBlur', {
    tVol: { value: null }, tDepthHalf: { value: null }, uDir: { value: new T.Vector2() },
  }, VOL_BLUR_FS);

  const matComposite = mk('SL_P4_Composite', {
    tHdr: { value: null }, tDepth: { value: null }, tDepthHalf: { value: null },
    tAO: { value: null }, tVol: { value: null },
    uHalfRes: { value: new T.Vector2(1, 1) }, uNear: { value: 0.08 }, uFar: { value: 900 },
    uUseAo: { value: 1 }, uAoLo: { value: 0.07 }, uAoHi: { value: 0.24 },
  }, COMPOSITE_FS);

  const matMotion = mk('SL_P5_MotionBlur', {
    tScene: { value: null }, tDepth: { value: null },
    uInvViewProj: { value: new T.Matrix4() }, uPrevViewProj: { value: new T.Matrix4() },
    uShutter: { value: 0.45 },
  }, MOTION_FS);

  const matBloomPre = mk('SL_P6_BloomPre', {
    tSrc: { value: null }, uSrcTexel: { value: new T.Vector2() }, uThreshold: { value: 1.0 },
  }, BLOOM_PRE_FS);

  const matDown = mk('SL_P6_BloomDown', {
    tSrc: { value: null }, uSrcTexel: { value: new T.Vector2() },
  }, DOWN_FS);

  const matUp = mk('SL_P6_BloomUp', {
    tHigh: { value: null }, tLow: { value: null }, uLowTexel: { value: new T.Vector2() },
  }, UP_FS);

  const matStreakA = mk('SL_P6_StreakA', {
    tSrc: { value: null }, uTexelStep: { value: new T.Vector2() }, uThreshold: { value: 2.2 },
  }, STREAK_FS);

  const matStreakB = mk('SL_P6_StreakB', {
    tSrc: { value: null }, uTexelStep: { value: new T.Vector2() }, uThreshold: { value: 0.0 },
  }, STREAK_FS);

  const matAdapt = mk('SL_P7_Adapt', {
    tScene: { value: null }, tPrev: { value: null }, tDepth: { value: null },
    uRes: { value: new T.Vector2(1, 1) }, uViewProj: { value: new T.Matrix4() },
    uCamPos: { value: new T.Vector3() }, uSunDir: { value: new T.Vector3(0, 1, 0) },
    uDt: { value: 0.016 }, uTau: { value: 1.5 }, uKey: { value: 0.12 }, uSnap: { value: 0 }, uFirst: { value: 1 },
    uNear: { value: 0.08 }, uFar: { value: 900 },
  }, ADAPT_FS);

  const matGrade = mk('SL_P8_Grade', {
    tScene: { value: null }, tBloom: { value: null }, tBloomLow: { value: null },
    tStreak: { value: null }, tAdapt: { value: null },
    uTime: { value: 0 }, uDamage: { value: 0 }, uAds: { value: 0 }, uLowHealth: { value: 0 }, uExposureOverride: { value: 0 },
    uRes: { value: new T.Vector2(1, 1) }, uSunUV: { value: new T.Vector2(0.5, 0.5) },
  }, GRADE_FS);

  const matFinal = mk('SL_P9_Final', {
    tLdr: { value: null }, uRes: { value: new T.Vector2(1, 1) },
    uTime: { value: 0 }, uGrain: { value: 0.02 }, uSharpen: { value: 0.3 },
  }, FINAL_FS);

  const allMaterials = [
    matLinDepth, matAO, matAoBlur, matVol, matVolBlur, matComposite, matMotion,
    matBloomPre, matDown, matUp, matStreakA, matStreakB, matAdapt, matGrade, matFinal,
  ];

  // 1x1 white / black fallback textures
  const whiteTex = new T.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, T.RGBAFormat);
  whiteTex.needsUpdate = true;
  const blackTex = new T.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, T.RGBAFormat);
  blackTex.needsUpdate = true;

  // ——— render targets ———
  let width = 2, height = 2, halfW = 1, halfH = 1;
  let hdrMsaa = -1;
  const rt = { down: [], up: [] };
  const rtMeta = {};
  let adaptCur = null;
  let adaptFirst = true;

  function makeRT(w, h, opts) {
    const target = new T.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
      minFilter: opts.filter ?? T.LinearFilter,
      magFilter: opts.filter ?? T.LinearFilter,
      type: opts.type ?? T.HalfFloatType,
      format: opts.format ?? T.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    if (opts.name) target.texture.name = opts.name;
    return target;
  }

  function ensureRT(key, w, h, opts) {
    const fmt = opts.format ?? T.RGBAFormat;
    const meta = rtMeta[key];
    const cur = rt[key];
    if (cur && cur.width === w && cur.height === h && meta && meta.type === opts.type && meta.format === fmt) return cur;
    if (cur) cur.dispose();
    const target = makeRT(w, h, opts);
    rtMeta[key] = { type: opts.type, format: fmt };
    rt[key] = target;
    return target;
  }

  function resize(w, h, quality) {
    width = w; height = h;
    halfW = Math.max(1, Math.ceil(w / 2));
    halfH = Math.max(1, Math.ceil(h / 2));
    const msaa = quality ? Math.max(0, quality.msaa | 0) : 0;

    // P0 target: HalfFloat MSAA + DepthTexture (recreated when size or sample count changes)
    if (!rt.hdr || rt.hdr.width !== w || rt.hdr.height !== h || hdrMsaa !== msaa) {
      if (rt.hdr) {
        if (rt.hdr.depthTexture) rt.hdr.depthTexture.dispose();
        rt.hdr.dispose();
      }
      const depthTexture = new T.DepthTexture(w, h);
      depthTexture.type = T.UnsignedIntType;
      depthTexture.format = T.DepthFormat;
      depthTexture.minFilter = T.NearestFilter;
      depthTexture.magFilter = T.NearestFilter;
      depthTexture.name = 'SL_SceneDepth';
      rt.hdr = new T.WebGLRenderTarget(w, h, {
        type: T.HalfFloatType,
        format: T.RGBAFormat,
        minFilter: T.LinearFilter,
        magFilter: T.LinearFilter,
        depthBuffer: true,
        stencilBuffer: false,
        generateMipmaps: false,
        depthTexture,
        samples: msaa,
      });
      rt.hdr.texture.name = 'SL_HDR';
      hdrMsaa = msaa;
    }

    ensureRT('depthHalf', halfW, halfH, { type: DEPTH_RT_TYPE, format: T.RedFormat, filter: T.NearestFilter, name: 'SL_DepthHalf' });
    ensureRT('aoA', halfW, halfH, { name: 'SL_AO_A' });
    ensureRT('aoB', halfW, halfH, { name: 'SL_AO_B' });
    ensureRT('volA', halfW, halfH, { name: 'SL_Vol_A' });
    ensureRT('volB', halfW, halfH, { name: 'SL_Vol_B' });
    ensureRT('scene', w, h, { name: 'SL_Scene' });
    ensureRT('motion', w, h, { name: 'SL_Motion' });
    ensureRT('ldr', w, h, { name: 'SL_LDR' });

    // 6-level bloom pyramid: down[0] = W/2 ... down[5] = W/64; up[0..4] match down[0..4]
    for (let i = 0; i < 6; i++) {
      const dw = Math.max(1, Math.ceil(w / (2 << i)));
      const dh = Math.max(1, Math.ceil(h / (2 << i)));
      rt.down[i] = ensureRT(`down${i}`, dw, dh, { name: `SL_BloomDown${i}` });
      if (i < 5) rt.up[i] = ensureRT(`up${i}`, dw, dh, { name: `SL_BloomUp${i}` });
    }
    const sw = Math.max(1, Math.ceil(w / 8));
    const sh = Math.max(1, Math.ceil(h / 8));
    rt.streakA = ensureRT('streakA', sw, sh, { name: 'SL_StreakA' });
    rt.streakB = ensureRT('streakB', sw, sh, { name: 'SL_StreakB' });

    const adaptFilter = T.NearestFilter;
    ensureRT('adaptA', 1, 1, { type: ADAPT_RT_TYPE, filter: adaptFilter, name: 'SL_AdaptA' });
    ensureRT('adaptB', 1, 1, { type: ADAPT_RT_TYPE, filter: adaptFilter, name: 'SL_AdaptB' });
    if (!adaptCur) adaptCur = rt.adaptA;
    adaptFirst = true;
  }

  function pass(material, target) {
    quadMesh.material = material;
    renderer.setRenderTarget(target);
    renderer.render(quadScene, quadCam);
  }

  const _v4 = new T.Vector4();
  const adaptBuf = new Float32Array(4);

  /**
   * ctx: { hdrTarget, fovTan, aspect, near, far, invViewProj, prevViewProj, viewProj, camPos, camFwd,
   *        sunDir, sunColor, shadowMatrix, shadowTex, quality, dt, time, frame, interiorBox, ads, damage, lowHealth, snap }
   */
  function render(ctx) {
    const W = width, H = height;
    const hdr = ctx.hdrTarget || rt.hdr;
    const depthTex = hdr.depthTexture;
    const quality = ctx.quality;
    const _pf = G.perf, _pa = performance.now(), _pc0 = renderer.info.render.calls, _pt0 = renderer.info.render.triangles;

    // ——— P1: half-res linear depth ———
    matLinDepth.uniforms.tDepth.value = depthTex;
    matLinDepth.uniforms.uNear.value = ctx.near;
    matLinDepth.uniforms.uFar.value = ctx.far;
    pass(matLinDepth, rt.depthHalf);

    // ——— P2: Depth AO + H/V bilateral blur ———
    if (quality.ao) {
      const u = matAO.uniforms;
      u.tDepthHalf.value = rt.depthHalf.texture;
      u.uHalfRes.value.set(halfW, halfH);
      u.uTanHalfFov.value = ctx.fovTan;
      u.uAspect.value = ctx.aspect;
      u.uTaps.value = 12;
      pass(matAO, rt.aoA);

      matAoBlur.uniforms.tDepthHalf.value = rt.depthHalf.texture;
      matAoBlur.uniforms.tAo.value = rt.aoA.texture;
      matAoBlur.uniforms.uDir.value.set(1 / halfW, 0);
      pass(matAoBlur, rt.aoB);
      matAoBlur.uniforms.tAo.value = rt.aoB.texture;
      matAoBlur.uniforms.uDir.value.set(0, 1 / halfH);
      pass(matAoBlur, rt.aoA);
    }

    // ——— P3: shadow-mapped volumetrics + H/V bilateral blur ———
    {
      const u = matVol.uniforms;
      u.tDepthHalf.value = rt.depthHalf.texture;
      u.tShadow.value = ctx.shadowTex || blackTex;
      u.uShadowMatrix.value.copy(ctx.shadowMatrix);
      u.uInvViewProj.value.copy(ctx.invViewProj);
      u.uCamPos.value.copy(ctx.camPos);
      u.uCamFwd.value.copy(ctx.camFwd);
      u.uSunDir.value.copy(ctx.sunDir);
      u.uSunColor.value.copy(ctx.sunColor);
      u.uMaxDist.value = 170;
      u.uVolSteps.value = Math.max(4, Math.min(48, quality.volSteps | 0));
      if (ctx.interiorBox) {
        u.uBoxMin.value.copy(ctx.interiorBox.min);
        u.uBoxMax.value.copy(ctx.interiorBox.max);
      } else {
        u.uBoxMin.value.set(1e9, 1e9, 1e9);
        u.uBoxMax.value.set(-1e9, -1e9, -1e9);
      }
      pass(matVol, rt.volA);

      matVolBlur.uniforms.tDepthHalf.value = rt.depthHalf.texture;
      matVolBlur.uniforms.tVol.value = rt.volA.texture;
      matVolBlur.uniforms.uDir.value.set(1 / halfW, 0);
      pass(matVolBlur, rt.volB);
      matVolBlur.uniforms.tVol.value = rt.volB.texture;
      matVolBlur.uniforms.uDir.value.set(0, 1 / halfH);
      pass(matVolBlur, rt.volA);
    }

    // ——— P4: joint bilateral upsample + composite ———
    {
      const u = matComposite.uniforms;
      u.tHdr.value = hdr.texture;
      u.tDepth.value = depthTex;
      u.tDepthHalf.value = rt.depthHalf.texture;
      u.tAO.value = quality.ao ? rt.aoA.texture : whiteTex;
      u.tVol.value = rt.volA.texture;
      u.uHalfRes.value.set(halfW, halfH);
      u.uNear.value = ctx.near;
      u.uFar.value = ctx.far;
      u.uUseAo.value = quality.ao ? 1 : 0;
      pass(matComposite, rt.scene);
    }

    // ——— P5: camera motion blur (high / ultra only) ———
    let sceneTex = rt.scene.texture;
    if (quality.motionBlur) {
      const u = matMotion.uniforms;
      u.tScene.value = rt.scene.texture;
      u.tDepth.value = depthTex;
      u.uInvViewProj.value.copy(ctx.invViewProj);
      u.uPrevViewProj.value.copy(ctx.prevViewProj);
      u.uShutter.value = 0.45;
      pass(matMotion, rt.motion);
      sceneTex = rt.motion.texture;
    }

    // ——— P6: bloom pyramid + anamorphic streak ———
    {
      const u = matBloomPre.uniforms;
      u.tSrc.value = sceneTex;
      u.uSrcTexel.value.set(1 / W, 1 / H);
      u.uThreshold.value = 1.0;
      pass(matBloomPre, rt.down[0]);

      for (let i = 1; i < 6; i++) {
        const src = rt.down[i - 1];
        matDown.uniforms.tSrc.value = src.texture;
        matDown.uniforms.uSrcTexel.value.set(1 / src.width, 1 / src.height);
        pass(matDown, rt.down[i]);
      }

      for (let i = 4; i >= 0; i--) {
        const low = i === 4 ? rt.down[5] : rt.up[i + 1];
        matUp.uniforms.tHigh.value = rt.down[i].texture;
        matUp.uniforms.tLow.value = low.texture;
        matUp.uniforms.uLowTexel.value.set(1 / low.width, 1 / low.height);
        pass(matUp, rt.up[i]);
      }

      const d2 = rt.down[2];
      matStreakA.uniforms.tSrc.value = d2.texture;
      matStreakA.uniforms.uTexelStep.value.set(1 / d2.width, 0);
      matStreakA.uniforms.uThreshold.value = 2.2;
      pass(matStreakA, rt.streakA);

      matStreakB.uniforms.tSrc.value = rt.streakA.texture;
      matStreakB.uniforms.uTexelStep.value.set(4 / d2.width, 0);
      matStreakB.uniforms.uThreshold.value = 0.0;
      pass(matStreakB, rt.streakB);
    }

    // ——— P7: auto exposure + sun occlusion (1x1 ping-pong) ———
    {
      const prev = adaptCur;
      const next = adaptCur === rt.adaptA ? rt.adaptB : rt.adaptA;
      const u = matAdapt.uniforms;
      u.tScene.value = sceneTex;
      u.tPrev.value = prev.texture;
      u.tDepth.value = depthTex;
      u.uRes.value.set(W, H);
      u.uViewProj.value.copy(ctx.viewProj);
      u.uCamPos.value.copy(ctx.camPos);
      u.uSunDir.value.copy(ctx.sunDir);
      u.uDt.value = ctx.dt;
      u.uTau.value = 1.5;
      u.uKey.value = 0.120;
      u.uSnap.value = ctx.snap ? 1 : 0;
      u.uFirst.value = adaptFirst ? 1 : 0;
      u.uNear.value = ctx.near;
      u.uFar.value = ctx.far;
      pass(matAdapt, next);
      adaptCur = next;
      adaptFirst = false;

      // sun screen-space UV for the flare ghosts in P8
      _v4.set(ctx.camPos.x + ctx.sunDir.x * 600, ctx.camPos.y + ctx.sunDir.y * 600, ctx.camPos.z + ctx.sunDir.z * 600, 1).applyMatrix4(ctx.viewProj);
      if (_v4.w > 0) matGrade.uniforms.uSunUV.value.set(_v4.x / _v4.w * 0.5 + 0.5, _v4.y / _v4.w * 0.5 + 0.5);
      else matGrade.uniforms.uSunUV.value.set(-1, -1);
    }

    // ——— P8: filmic grade & lens FX -> ldrRT ———
    {
      const u = matGrade.uniforms;
      u.tScene.value = sceneTex;
      u.tBloom.value = rt.up[0].texture;
      u.tBloomLow.value = rt.down[1].texture;
      u.tStreak.value = rt.streakB.texture;
      u.tAdapt.value = adaptCur.texture;
      u.uTime.value = ctx.time;
      u.uDamage.value = ctx.damage;
      u.uAds.value = ctx.ads;
      u.uLowHealth.value = ctx.lowHealth;
      u.uExposureOverride.value = ctx.exposureOverride || 0;
      u.uRes.value.set(W, H);
      pass(matGrade, rt.ldr);
    }

    // ——— P9: FXAA + sharpen + grain + dither + sRGB -> canvas ———
    {
      const u = matFinal.uniforms;
      u.tLdr.value = rt.ldr.texture;
      u.uRes.value.set(W, H);
      u.uTime.value = ctx.time;
      u.uGrain.value = 0.02;
      u.uSharpen.value = 0.3;
      pass(matFinal, null);
    }
    if (_pf) _pf.addPass('post', performance.now() - _pa, renderer.info.render.calls - _pc0, renderer.info.render.triangles - _pt0);
  }

  /** Compile every post material up-front; the caller checks the shader-error flags afterwards. */
  function selfTest() {
    const testScene = new T.Scene();
    for (const m of allMaterials) {
      testScene.clear();
      const mesh = new T.Mesh(quadGeo, m);
      mesh.frustumCulled = false;
      testScene.add(mesh);
      renderer.compile(testScene, quadCam);
    }
    testScene.clear();
    return true;
  }

  /** Read the 1x1 adapt target (exposure + sun visibility) back to the CPU for stats. */
  function readAdapt(cb) {
    if (!adaptCur || ADAPT_RT_TYPE !== T.FloatType) return;
    try {
      renderer.readRenderTargetPixels(adaptCur, 0, 0, 1, 1, adaptBuf);
      cb(adaptBuf[0], adaptBuf[1]);
    } catch (err) { /* readback is best-effort */ }
  }

  function getAdaptTarget() { return adaptCur; }

  function dispose() {
    for (const m of allMaterials) m.dispose();
    quadGeo.dispose();
    whiteTex.dispose();
    blackTex.dispose();
    for (const key of Object.keys(rt)) {
      const v = rt[key];
      if (Array.isArray(v)) { for (const t of v) if (t) t.dispose(); }
      else if (v && typeof v.dispose === 'function') {
        if (v.depthTexture) v.depthTexture.dispose();
        v.dispose();
      }
    }
  }

  return {
    resize, render, selfTest, readAdapt, dispose,
    getAdaptTarget,
    get hdrRT() { return rt.hdr; },
    // half-res linear view depth (metres) from the PREVIOUS frame — safe to sample during the next world pass
    // (soft-particle occlusion for VFX smoke; never attached to the active render target while the world draws)
    get depthHalfTex() { return rt.depthHalf ? rt.depthHalf.texture : null; },
    get size() { return [width, height]; },
    materials: allMaterials,
  };
}
