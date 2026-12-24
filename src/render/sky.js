// Procedural golden-dusk storm sky (inward cube, BackSide, depthWrite:false, renderOrder:-1000, gl_Position = p.xyww)
// + firefly-free PMREM environment capture (uEnv=1 variant: moon disk stripped via (1-uEnv), radiance clamped to 6.0).
// Listens to the `thunder` event for sheet-lightning flashes (uFlash). Tagged SALTLINE_SKY for the shader self-test.

import { FLOW_CONFIG } from '../core/tables/flow-config.js';

const SKY_VS = /* glsl */`
precision highp float;
uniform mat4 modelViewMatrix;
uniform mat4 projectionMatrix;
in vec3 position;
out vec3 vDir;
void main() {
  vDir = position;
  // Rotation only (strip camera translation) so the sky box never swims; z = w pushes it to the far plane.
  vec4 p = projectionMatrix * vec4(mat3(modelViewMatrix) * position, 1.0);
  gl_Position = p.xyww;
}
`;

const SKY_FS = /* glsl */`
#define SALTLINE_SKY
precision highp float;
precision highp int;
in vec3 vDir;
out vec4 fragColor;

uniform vec3 uSunDir;   // direction TO the golden-dusk sun (SW, ~24 deg elevation)
uniform float uTime;
uniform float uFlash;   // sheet lightning 0..1 (driven by thunder events)
uniform float uEnv;     // 0 = on-screen sky, 1 = PMREM capture variant (strip disk + clamp radiance)

float slHash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float slVal(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = slHash21(i);
  float b = slHash21(i + vec2(1.0, 0.0));
  float c = slHash21(i + vec2(0.0, 1.0));
  float d = slHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float slFbm5(vec2 p) {
  float s = 0.0;
  float a = 0.5;
  for (int i = 0; i < 5; i++) {
    s += a * slVal(p);
    p = mat2(1.6, 1.2, -1.2, 1.6) * p + 11.7;
    a *= 0.5;
  }
  return s;
}

void main() {
  vec3 d = normalize(vDir);
  float mu = dot(d, uSunDir);
  float s = max(mu, 0.0);
  float h = d.y;

  // Phase 10 storm-dusk reference palette: heavy blue-grey storm deck (#1e2a38 → #384656 linearized) filling the
  // upper sky, with a narrow, soft, warm ember-orange sunset band and a small veiled sun low on the horizon.
  vec2 dh = normalize(vec2(d.x, d.z) + 1e-5), sh = normalize(vec2(uSunDir.x, uSunDir.z) + 1e-5);
  float az = pow(max(dot(dh, sh), 0.0), 1.5);
  vec3 horSun = vec3(0.92, 0.38, 0.12);
  vec3 horFar = vec3(0.13, 0.075, 0.060);
  vec3 horizon = mix(horFar, horSun, az);
  vec3 lowSky  = vec3(0.052, 0.072, 0.104);
  vec3 midSky  = vec3(0.031, 0.046, 0.072);
  vec3 highSky = vec3(0.018, 0.027, 0.044);
  vec3 col = mix(horizon, lowSky, smoothstep(0.0, 0.085, h));       // warm band hugs the horizon (~5°)
  col = mix(col, midSky, smoothstep(0.075, 0.30, h));
  col = mix(col, highSky, smoothstep(0.24, 0.85, h));
  col = mix(col, vec3(0.040, 0.055, 0.076), smoothstep(0.0, -0.12, h));

  // soft low-horizon sunset haze (no white aureole, no giant bulb)
  float hazeBand = exp(-max(h, 0.0) * 26.0) * az;
  col += vec3(0.42, 0.18, 0.058) * hazeBand * 0.34;
  float mie = pow(s, 5.5) * 0.010 + pow(s, 28.0) * 0.018 + pow(s, 150.0) * 0.032 + pow(s, 900.0) * 0.060;
  col += vec3(1.0, 0.50, 0.20) * mie;

  // layered storm deck projected on a plane above the camera, domain-warped
  float layerH = max(d.y, 0.0) + 0.085;
  vec2 cuv = d.xz / layerH * 0.52;
  vec2 warp = vec2(
    slFbm5(cuv * 0.9 + vec2(0.0, uTime * 0.012)),
    slFbm5(cuv * 0.9 + vec2(5.2, 1.3) - vec2(uTime * 0.008, 0.0))
  );
  vec2 q = cuv + warp * 1.35;
  float dens = slFbm5(q);
  float ridge = 1.0 - abs(slFbm5(q * 2.7 + 3.1) * 2.0 - 1.0);
  dens = dens * 0.78 + ridge * 0.22;

  // soft veiled thinning around the low sun (thin cloud stays in front — never a clean blown hole)
  float holeW = slFbm5(q * 1.6 + 7.3);
  float hole = smoothstep(0.9905, 0.9988, mu + (holeW - 0.5) * 0.022);
  dens = mix(dens, dens * 0.80, hole * 0.30);
  float densShadow = slFbm5(q + uSunDir.xz * 0.24);
  float lit = clamp((dens - densShadow) * 2.4 + 0.26, 0.0, 1.0);
  float cloud = smoothstep(0.31, 0.56, dens) * smoothstep(-0.035, 0.018, d.y);
  float cloudRaw = cloud;
  // Phase 11: thin the storm deck inside the warm gap so the soft sun disk reads clearly (rim stays lit)
  cloud *= mix(1.0, 0.36, hole);

  // warm cloud-gap sky (muted amber, never white-hot)
  vec3 gapCol = mix(vec3(0.11, 0.055, 0.026), vec3(0.24, 0.11, 0.043), pow(s, 2.4));
  col = mix(col, gapCol, hole * 0.46);
  col += vec3(0.40, 0.19, 0.070) * hole * 0.18;

  // storm cloud body: deep blue-slate, warm copper-orange undersides only low on the sun side
  vec3 cloudDark = vec3(0.016, 0.024, 0.037);
  vec3 cloudMid  = vec3(0.048, 0.066, 0.094);
  vec3 cloudLit  = vec3(0.44, 0.20, 0.074);
  float sunSide = pow(s, 1.7) * 0.82 + az * 0.20;
  float horizonWarm = 1.0 - smoothstep(0.015, 0.30, h);
  vec3 ccol = mix(cloudDark, cloudMid, clamp(lit * 0.82 + 0.22 * sunSide, 0.0, 1.0));
  float warm = clamp(lit * sunSide * 1.22 + pow(s, 7.0) * 0.42, 0.0, 1.0) * horizonWarm;
  ccol = mix(ccol, cloudLit, warm * 0.74);
  float rimMask = hole * (1.0 - hole) * 4.0;
  ccol += vec3(0.72, 0.34, 0.14) * rimMask * 0.34 * horizonWarm;
  ccol *= mix(1.06, 0.70, smoothstep(0.06, 0.55, h));
  col = mix(col, ccol, cloud);
  col += vec3(0.30, 0.135, 0.050) * cloudRaw * hole * 0.42; // thin-cloud glow in front of the veiled sun

  // cool sheet lightning: brightens the storm deck unevenly
  float flashMask = slFbm5(q * 1.3 + vec2(uTime * 2.3, 1.7));
  col += uFlash * vec3(0.72, 0.82, 1.0) * (0.16 + 1.25 * cloud) * (0.35 + 0.65 * flashMask);

  // Phase 11: modest soft sunset disk sitting in the cloud gap right above the golden sea reflection — warm-gold core
  // (~1.6° across, soft limb), thin-cloud veil in front, natural warm halo. Clearly visible when looking up, never a bulb.
  float disk = smoothstep(0.999900, 0.999962, mu);
  float diskLimb = smoothstep(0.999820, 0.999960, mu);
  float veil = 1.0 - cloudRaw * 0.42;
  float gapK = 0.78 + 0.22 * hole;
  vec3 diskCol = vec3(1.55, 0.90, 0.40);
  col += diskCol * 1.65 * (1.0 - uEnv) * disk * veil * gapK;
  col += diskCol * 0.24 * (1.0 - uEnv) * diskLimb * veil * gapK;
  col += vec3(1.0, 0.56, 0.22) * (pow(s, 1500.0) * 0.15 + pow(s, 80.0) * 0.060) * (0.5 + 0.5 * hole) * (1.0 - uEnv * 0.6);

  // PMREM capture variant: clamp radiance to kill specular fireflies on wet / metallic surfaces.
  col = mix(col, min(col, vec3(4.2)), uEnv);
  fragColor = vec4(col, 1.0);
}
`;

export function createSky(G, renderer) {
  const T = G.THREE;
  const sunDir = new T.Vector3().fromArray(FLOW_CONFIG.world.sunDir).normalize();
  const geo = new T.BoxGeometry(1, 1, 1);

  function makeMaterial(isEnv) {
    return new T.RawShaderMaterial({
      name: isEnv ? 'SALTLINE_SKY_ENV' : 'SALTLINE_SKY',
      glslVersion: T.GLSL3,
      side: T.BackSide,
      depthWrite: false,
      depthTest: true,
      vertexShader: SKY_VS,
      fragmentShader: SKY_FS,
      uniforms: {
        uSunDir: { value: sunDir },
        uTime: { value: 0 },
        uFlash: { value: 0 },
        uEnv: { value: isEnv ? 1 : 0 },
      },
    });
  }

  // ——— On-screen sky mesh ———
  const material = makeMaterial(false);
  const mesh = new T.Mesh(geo, material);
  mesh.name = 'Sky';
  mesh.frustumCulled = false;
  mesh.renderOrder = -1000;
  mesh.layers.set(0);
  mesh.matrixAutoUpdate = false; // sits at the origin, rotation handled in the vertex shader

  // ——— PMREM environment capture (firefly-free variant) ———
  const envMat = makeMaterial(true);
  const envMesh = new T.Mesh(geo, envMat);
  envMesh.frustumCulled = false;
  envMesh.matrixAutoUpdate = false;
  const envScene = new T.Scene();
  envScene.add(envMesh);

  const pmrem = new T.PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(envScene, 0, 0.1, 100);
  pmrem.dispose();
  envMat.dispose();

  // ——— Thunder-driven sheet lightning ———
  const flashRng = G.rngFor('sky.thunder');
  let flash = 0;        // current intensity 0..1
  let flashPhase = 0;
  let time = 0;

  G.events.on('thunder', (payload = {}) => {
    const near = payload.near !== false;
    flash = Math.max(flash, near ? 1.0 : 0.45);
    flashPhase = flashRng() * 20.0;
  });

  function update(dt) {
    time += dt;
    if (flash > 0.0005) {
      // exponential decay with a fast flicker
      flash *= Math.exp(-dt * 5.2);
    } else {
      flash = 0;
    }
    const flick = 0.72 + 0.28 * Math.sin(time * 74.0 + flashPhase) * Math.sin(time * 31.0 + flashPhase * 0.7);
    material.uniforms.uTime.value = time;
    material.uniforms.uFlash.value = flash * flick;
  }

  return {
    mesh,
    material,
    uniforms: material.uniforms,
    envTexture: envRT.texture,
    envRT,
    update,
    getFlash: () => flash * (0.72 + 0.28 * Math.sin(time * 74.0 + flashPhase)),
    dispose() {
      material.dispose();
      geo.dispose();
      envRT.dispose();
    },
  };
}
