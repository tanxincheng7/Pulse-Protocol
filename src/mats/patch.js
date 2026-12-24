// Runtime MeshStandardMaterial injection (onBeforeCompile + unique customProgramCacheKey).
// Preserves Three.js PBR lighting/shadows/IBL and replaces five chunks:
//   map_fragment              -> sqrt-albedo decode, tint-mask (1 texture N paint colors), fine-mesh cutout logic
//   roughnessmap_fragment     -> single ORM fetch + world-space 3D macro variation + orientation-driven rain wetness
//   metalnessmap_fragment     -> (merged into the ORM block above)
//   normal_fragment_maps      -> baked normal map (derivative TBN) / SL_TRIPLANAR variant, wet flatten + water beads,
//                                anti-sparkle roughness boost
//   aomap_fragment            -> baked AO applied to indirect light only

const VERT_PARS = /* glsl */`
varying vec2 vSlUv;
varying vec3 vSlPos;
varying vec3 vSlNormalW;
`;

const FRAG_PARS = /* glsl */`
#define SALTLINE_MAT
uniform sampler2D uSlAlbedo;
uniform sampler2D uSlORM;
uniform sampler2D uSlNormal;
uniform vec3 uSlTint;
uniform vec4 uSlP1;   // x tintMask, y cutout, z wetnessLocal, w interior (1 = dry indoors: no outdoor rain film/beads)
uniform vec4 uSlP2;   // x macroFreq, y wetnessGlobal, z triplanar, w unused
uniform vec4 uSlP3;   // x cutCells, y cutCov, z cutWireFrac, w unused
uniform vec2 uSlUvScale;
varying vec2 vSlUv;
varying vec3 vSlPos;
varying vec3 vSlNormalW;

float slH31(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float slN3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * (3.0 - 2.0 * f);
  float a = slH31(i);
  float b = slH31(i + vec3(1.0, 0.0, 0.0));
  float c = slH31(i + vec3(0.0, 1.0, 0.0));
  float d = slH31(i + vec3(1.0, 1.0, 0.0));
  float e = slH31(i + vec3(0.0, 0.0, 1.0));
  float g = slH31(i + vec3(1.0, 0.0, 1.0));
  float hh = slH31(i + vec3(0.0, 1.0, 1.0));
  float k = slH31(i + vec3(1.0, 1.0, 1.0));
  return mix(mix(mix(a, b, u.x), mix(c, d, u.x), u.y), mix(mix(e, g, u.x), mix(hh, k, u.x), u.y), u.z);
}
float slIGN2(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }

// derivative-based tangent frame (same math as three's getTangentFrame, defined locally so it works
// without the USE_NORMALMAP defines)
mat3 slTbnFrame(vec3 eye_pos, vec3 surf_norm, vec2 uv) {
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

float slWetK;
float slRoughBase;
float slAOG;
vec2 slUv;
`;

const MAP_FRAG = /* glsl */`
  slUv = vSlUv * uSlUvScale;
  vec4 slA0;
  if (uSlP2.z > 0.5) {
    vec3 slTn0 = normalize(vSlNormalW);
    vec3 slTw0 = pow(abs(slTn0), vec3(4.0));
    slTw0 /= max(slTw0.x + slTw0.y + slTw0.z, 1e-5);
    vec3 slPt = vSlPos * uSlUvScale.x;
    slA0 = texture2D(uSlAlbedo, slPt.zy) * slTw0.x + texture2D(uSlAlbedo, slPt.xz) * slTw0.y + texture2D(uSlAlbedo, slPt.xy) * slTw0.z;
  } else {
    slA0 = texture2D(uSlAlbedo, slUv);
  }
  vec3 slAlbedo = slA0.rgb * slA0.rgb;
  if (uSlP1.x > 0.5) slAlbedo += uSlTint * slA0.a;
  if (uSlP1.y > 0.5) {
    // fine-mesh cutout: threshold drops with mip level so wires stay ~1 px; sub-pixel cells switch to a
    // fixed-coverage screen-space dither and dim to conserve average brightness (no far shimmer into a white wall)
    float slPxPerCell = max(fwidth(slUv.x), fwidth(slUv.y)) * uSlP3.x;
    float slCellPx = 1.0 / max(slPxPerCell, 1e-5);
    float slWirePx = slCellPx * uSlP3.z;
    float slThr = mix(0.5, 0.12, smoothstep(2.6, 1.0, slWirePx));
    float slFarK = smoothstep(1.7, 0.8, slCellPx);
    float slDit = slIGN2(gl_FragCoord.xy);
    float slANear = step(slThr, slA0.a);
    float slAFar = step(slDit, uSlP3.y);
    float slA = mix(slANear, slAFar, slFarK);
    if (slA < 0.5) discard;
    slAlbedo *= mix(1.0, uSlP3.y * 1.15, slFarK);
  }
  diffuseColor.rgb = slAlbedo;
`;

const ORM_FRAG = /* glsl */`
  vec4 slORMv;
  if (uSlP2.z > 0.5) {
    vec3 slTn1 = normalize(vSlNormalW);
    vec3 slTw1 = pow(abs(slTn1), vec3(4.0));
    slTw1 /= max(slTw1.x + slTw1.y + slTw1.z, 1e-5);
    vec3 slPt1 = vSlPos * uSlUvScale.x;
    slORMv = texture2D(uSlORM, slPt1.zy) * slTw1.x + texture2D(uSlORM, slPt1.xz) * slTw1.y + texture2D(uSlORM, slPt1.xy) * slTw1.z;
  } else {
    slORMv = texture2D(uSlORM, slUv);
  }
  float slRough = clamp(slORMv.g, 0.03, 1.0);
  float slMetal = clamp(slORMv.b, 0.0, 1.0);
  slRoughBase = slRough;
  slAOG = clamp(slORMv.r, 0.0, 1.0);

  // world-space 3D macro variation (two octaves) — pinned to world position, breaks copy-paste repetition
  float slMacF = uSlP2.x;
  float slMac = slN3(vSlPos * slMacF) * 0.62 + slN3(vSlPos * slMacF * 2.7 + 19.7) * 0.38;
  float slMac2 = slN3(vSlPos * slMacF * 0.53 + 51.3);
  diffuseColor.rgb *= mix(0.84, 1.12, slMac);
  diffuseColor.rgb *= 1.0 - 0.16 * smoothstep(0.55, 0.85, slMac2) * slMac;
  slRough = clamp(slRough + (slMac - 0.5) * 0.18, 0.03, 1.0);

  // orientation-driven rain wetness: up faces wettest, vertical faces get dual-frequency rain streaks + a
  // 0.5 m ground splash band, undersides stay dry
  vec3 slNW = normalize(vSlNormalW);
  float slUp = smoothstep(0.15, 0.85, slNW.y);
  float slUnder = smoothstep(-0.4, -0.7, slNW.y);
  float slVert = 1.0 - abs(slNW.y);
  float slStreak = slN3(vec3(vSlPos.x * 2.1, vSlPos.y * 0.35, vSlPos.z * 2.1)) * 0.6
                 + slN3(vec3(vSlPos.x * 6.3 + 7.3, vSlPos.y * 0.9, vSlPos.z * 6.3)) * 0.4;
  float slSplash = (1.0 - smoothstep(0.0, 0.55, vSlPos.y)) * 0.6 + 0.4 * slStreak;
  float slWetOri = mix(0.5, 1.0, slUp) * (0.72 + 0.28 * slStreak)
                 + slVert * (slStreak - 0.45) * 0.5
                 + slSplash * 0.35;
  slWetOri = clamp(slWetOri, 0.0, 1.0) * (1.0 - slUnder) * (1.0 - uSlP1.w);
  slWetK = clamp(slWetOri * uSlP1.z * uSlP2.y, 0.0, 1.0);

  // wet albedo: darker, cooler, more saturated. Porous rough surfaces (concrete, asphalt, rust) keep more of
  // their dry diffuse so pores and damp patches stay readable instead of turning into dark pits.
  float slRoughWet = smoothstep(0.5, 0.82, slRoughBase);
  float slWetAlbK = slWetK * mix(1.0, 0.62, slRoughWet);
  float slLum = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
  vec3 slSat = mix(vec3(slLum), diffuseColor.rgb, 1.3);
  diffuseColor.rgb = mix(diffuseColor.rgb, slSat * vec3(0.60, 0.64, 0.70), slWetAlbK * 0.85);
  // wet roughness: glossy water film
  slRough = mix(slRough, 0.055 + slRough * 0.10, slWetK * 0.85);

  float roughnessFactor = slRough;
  float metalnessFactor = slMetal;
`;

const NORMAL_FRAG = /* glsl */`
  {
    vec3 slGN = normalize(vSlNormalW);
    if (uSlP2.z > 0.5) {
      vec3 slTw2 = pow(abs(slGN), vec3(4.0));
      slTw2 /= max(slTw2.x + slTw2.y + slTw2.z, 1e-5);
      vec3 slPt2 = vSlPos * uSlUvScale.x;
      vec3 tX = texture2D(uSlNormal, slPt2.zy).xyz * 2.0 - 1.0;
      vec3 tY = texture2D(uSlNormal, slPt2.xz).xyz * 2.0 - 1.0;
      vec3 tZ = texture2D(uSlNormal, slPt2.xy).xyz * 2.0 - 1.0;
      tX.x *= sign(slGN.x + 1e-4);
      tY.x *= sign(slGN.y + 1e-4);
      tZ.x *= sign(slGN.z + 1e-4);
      vec3 wX = vec3(tX.xy + slGN.zy, abs(tX.z) * slGN.x);
      vec3 wY = vec3(tY.xy + slGN.xz, abs(tY.z) * slGN.y);
      vec3 wZ = vec3(tZ.xy + slGN.xy, abs(tZ.z) * slGN.z);
      vec3 slNW2 = normalize(wX.zyx * slTw2.x + wY.xzy * slTw2.y + wZ.xyz * slTw2.z);
      slNW2 = normalize(mix(slNW2, slGN, slWetK * 0.8));
      normal = normalize((viewMatrix * vec4(slNW2, 0.0)).xyz);
    } else {
      vec3 slNts = texture2D(uSlNormal, slUv).xyz * 2.0 - 1.0;
      // anti-sparkle normal filtering: filtered normal length shrinks at distance / grazing angles
      float slNl = length(slNts.xy);
      float slSparkle = smoothstep(0.22, 0.03, slNl);
      // wet surfaces: flatten micro normals (rough porous bases keep more of their relief)
      float slRoughWetN = smoothstep(0.5, 0.82, slRoughBase);
      slNts.xy *= 1.0 - slWetK * mix(0.80, 0.42, slRoughWetN);
      // close-range water beads: small, sparse and gentle (fwidth-faded); rough porous surfaces get far weaker
      // beads so wet concrete keeps its pores instead of looking pitted
      vec2 slBuv = slUv * 22.0;
      vec2 slBi = floor(slBuv);
      vec2 slBf = fract(slBuv) - 0.5;
      float slBexist = smoothstep(0.40, 0.60, slH31(vec3(slBi, 5.9)));
      vec2 slBo = (vec2(slH31(vec3(slBi, 3.7)), slH31(vec3(slBi, 9.1))) - 0.5) * 0.34;
      vec2 slBd = slBf - slBo;
      float slBfade = 1.0 - smoothstep(0.12, 0.45, fwidth(slBuv.x) + fwidth(slBuv.y));
      float slBdist = length(slBd);
      vec2 slBgrad = slBd / max(slBdist, 1e-4) * smoothstep(0.20, 0.07, slBdist) * slBfade * slBexist;
      float slNear = 1.0 - smoothstep(3.0, 9.0, length(cameraPosition - vSlPos));
      float slBeadAmt = 0.16 * mix(1.0, 0.28, slRoughWetN) * (1.0 - uSlP1.w); // interior materials: no bead bumps
      slNts.xy += slBgrad * slBeadAmt * slWetK * slNear;
      slNts = normalize(slNts);
      mat3 slTbn = slTbnFrame(-vViewPosition, normal, slUv);
      normal = normalize(slTbn * slNts);
      roughnessFactor = min(roughnessFactor + slSparkle * 0.22, 1.0);
    }
  }
`;

const AO_FRAG = /* glsl */`
  reflectedLight.indirectDiffuse *= slAOG;
  #if defined( USE_ENVMAP ) && defined( STANDARD )
    float slDotNVao = saturate(dot(geometryNormal, geometryViewDir));
    reflectedLight.indirectSpecular *= computeSpecularOcclusion(slDotNVao, slAOG, material.roughness);
  #endif
`;

function replaceChunk(src, include, replacement) {
  const tag = `#include <${include}>`;
  if (!src.includes(tag)) {
    console.warn(`[mats/patch] chunk ${tag} not found — Three.js shader layout changed`);
    return src;
  }
  return src.replace(tag, replacement);
}

/**
 * Build the shared uniform objects for one material variant.
 * cfg: { textures:{albedo,orm,normal}, tintMask, cutout, triplanar, tintColor(THREE.Color),
 *        wetnessLocal, wetnessGlobal, macroFreq, uvScale:[su,sv], cutCells, cutCov, cutWire }
 */
export function makeSlUniforms(cfg) {
  return {
    uSlAlbedo: { value: cfg.textures.albedo },
    uSlORM: { value: cfg.textures.orm },
    uSlNormal: { value: cfg.textures.normal },
    uSlTint: { value: cfg.tintColor },
    uSlP1: { value: [cfg.tintMask ? 1 : 0, cfg.cutout ? 1 : 0, cfg.wetnessLocal, cfg.interior ? 1 : 0] },
    uSlP2: { value: [cfg.macroFreq, cfg.wetnessGlobal, cfg.triplanar ? 1 : 0, 0] },
    uSlP3: { value: [cfg.cutCells || 8, cfg.cutCov || 0.35, cfg.cutWire || 0.18, 0] },
    uSlUvScale: { value: cfg.uvScale },
  };
}

/** Attach the runtime patch to a MeshStandardMaterial. `key` must be unique per recipe + variant. */
export function patchStandardMaterial(material, slUniforms, key) {
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, slUniforms);

    let vs = shader.vertexShader;
    vs = replaceChunk(vs, 'common', `#include <common>\n${VERT_PARS}`);
    vs = replaceChunk(vs, 'beginnormal_vertex', `#include <beginnormal_vertex>\n\tvSlNormalW = normalize( mat3( modelMatrix ) * objectNormal );`);
    vs = replaceChunk(vs, 'begin_vertex', `#include <begin_vertex>\n\tvSlPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;\n\tvSlUv = uv;`);
    shader.vertexShader = vs;

    let fs = shader.fragmentShader;
    fs = replaceChunk(fs, 'common', `#include <common>\n${FRAG_PARS}`);
    fs = replaceChunk(fs, 'map_fragment', MAP_FRAG);
    fs = replaceChunk(fs, 'roughnessmap_fragment', ORM_FRAG);
    fs = replaceChunk(fs, 'metalnessmap_fragment', '');
    fs = replaceChunk(fs, 'normal_fragment_maps', NORMAL_FRAG);
    fs = replaceChunk(fs, 'aomap_fragment', AO_FRAG);
    shader.fragmentShader = fs;
  };
  material.needsUpdate = true;
  return material;
}
