// mats — Phase 3: GPU-baked PBR material system (23 GLSL families / 48 recipes), runtime MeshStandardMaterial
// injection (onBeforeCompile), Canvas2D stencil decals + shelf-packed 2048 label atlas, emissive materials.
//   get(name)               -> cached material for a recipe (lazy GPU bake on first use; MRT pass1 + normal pass2)
//   create(name, opts)      -> fresh material variant (opts: wetness, uvMeters, triplanar, macroFreq)
//   createDecal(opts)       -> stencil decal Mesh (PlaneGeometry)
//   getLabelMaterial(id)    -> atlas-backed decal material (uv 0..1 = that label)
//   bakeRaw(family, params) -> bake any of the 23 families directly (e.g. "water" masks for Phase 4 ground)

import { MATERIAL_RECIPES, MATERIAL_FAMILIES, MATERIAL_NAMES } from '../core/tables/material-recipes.js';
import { createBaker } from './baker.js';
import { createDecals } from './decals.js';
import { makeSlUniforms, patchStandardMaterial } from './patch.js';
import { createShowcase, MATS_CAMS } from './showcase.js';

export const implemented = true;
export const phase = 3;
export const showcase = createShowcase;
export { MATS_CAMS };

// Baked resolution multiplier per family: hero surfaces 1x, small precision materials 0.25-0.5x
// (times QUALITY_PRESETS.bakedTex: low 512 / med-high 1024 / ultra 2048 / test 256).
const FAMILY_TEX_SCALE = Object.freeze({
  paint: 1, concrete: 1, asphalt: 1, corrugated: 1, rust: 1, metal: 1,
  treadplate: 0.5, wood: 0.5, epoxy: 0.5, grating: 0.5, mesh: 0.5, ceramic: 0.5, copper: 0.5,
  glass: 0.5, tarp: 0.5, cable: 0.5, riprap: 0.5, water: 0.5,
  gunmetal: 0.25, polymer: 0.25, rubber: 0.25, fabric: 0.25,
});

// Linear base hues for recipes that bake a neutral detail albedo and take their colour at bake time.
const BASE_COLORS = Object.freeze({
  polymer_black: [0.030, 0.032, 0.038],
  polymer_olive: [0.070, 0.086, 0.040],
  glove_fabric: [0.042, 0.044, 0.052],
  tarp_canvas: [0.065, 0.100, 0.090],
  glass_window: [0.080, 0.110, 0.145],
  cable_sheath: [0.022, 0.023, 0.026],
});

// Alpha-cutout families: cells per tile, average wire coverage, wire thickness fraction of a cell.
const CUTOUT = Object.freeze({
  grating_steel: { cells: 8, cov: 0.36, wire: 0.20 },
  mesh_fence: { cells: 10, cov: 0.30, wire: 0.16 },
});

const EMISSIVE_FS = /* glsl */`
uniform float uTime;
uniform vec3 uColor;
uniform float uEnergy;
uniform float uMode;
varying vec2 vUv;

void main() {
  if (uMode < 0.5) {
    // pulse_conduit: segmented conduit with upward-flowing energy pulses
    float seg = fract(vUv.y * 6.0);
    float seam = smoothstep(0.03, 0.10, seg) * smoothstep(0.97, 0.90, seg);
    float core = smoothstep(0.42, 0.10, abs(vUv.x - 0.5));
    float flow = fract(vUv.y * 2.0 - uTime * 0.85);
    float pulse = smoothstep(0.0, 0.18, flow) * (1.0 - smoothstep(0.28, 0.62, flow));
    float flick = 0.85 + 0.15 * sin(uTime * 21.0 + vUv.y * 40.0);
    float e = (0.10 + pulse * 1.25 + 0.18 * core) * (0.25 + 0.75 * core) * seam * flick;
    gl_FragColor = vec4(uColor * e * uEnergy * 0.5, 1.0);
  } else {
    // emissive_warn: hazard beacon blink
    float ph = fract(uTime * 0.9);
    float blink = smoothstep(0.0, 0.08, ph) * (1.0 - smoothstep(0.28, 0.52, ph));
    float bars = 0.75 + 0.25 * step(0.5, fract(vUv.x * 7.0));
    gl_FragColor = vec4(uColor * uEnergy * (0.16 + 0.84 * blink) * 0.42 * bars, 1.0);
  }
}
`;

export function create(G) {
  const T = G.THREE;
  const renderMod = G.modules.render;
  if (!renderMod || !renderMod.renderer) throw new Error('mats requires the render module to be mounted first');
  const renderer = renderMod.renderer;

  const baker = createBaker(G, renderer);
  const decals = createDecals(G);

  const state = {
    bakedByKey: new Map(),   // bakeKey -> { albedo, orm, normal, size, rts, key, recipe }
    materials: new Map(),    // recipe name -> cached material from get()
    worldMaterials: new Map(), // recipe name -> cached vertexColors variant (merged static world geometry)
    emissiveMats: new Map(),
    created: 0,
    bakeCalls: 0,
    touched: new Set(),
    globalWetness: 1.0,
  };
  const timeUniform = { value: 0 };

  function bakeKeyFor(name) {
    const r = MATERIAL_RECIPES[name];
    const base = BASE_COLORS[name] || null;
    return [r.family, r.tile, r.bump, r.rough, r.metal, r.tintMask ? 1 : 0, r.alpha ? 1 : 0, base ? base.join(',') : ''].join('|');
  }

  function bakeSizeFor(name) {
    const r = MATERIAL_RECIPES[name];
    const bakedTex = (G.quality && G.quality.bakedTex) || 512;
    return Math.max(32, Math.min(2048, Math.round(bakedTex * (FAMILY_TEX_SCALE[r.family] || 1))));
  }

  /** Lazy GPU bake (MRT pass 1 + normal pass 2 + copy), cached by bake key. */
  function ensureBaked(name) {
    const key = bakeKeyFor(name);
    const hit = state.bakedByKey.get(key);
    if (hit) return hit;
    const r = MATERIAL_RECIPES[name];
    const res = baker.bake({
      family: r.family,
      size: bakeSizeFor(name),
      rough: r.rough,
      metal: r.metal,
      baseCol: BASE_COLORS[name] || [1, 1, 1],
      tileMeters: r.tile,
      bumpMm: r.bump,
    });
    res.key = key;
    res.recipe = name;
    state.bakedByKey.set(key, res);
    state.bakeCalls++;
    return res;
  }

  function makeEmissive(name) {
    const r = MATERIAL_RECIPES[name];
    const col = new T.Color(r.emissive || r.tint || '#ffffff');
    let mat;
    if (name === 'pulse_conduit' || name === 'emissive_warn') {
      mat = new T.ShaderMaterial({
        name: `SL_Emissive_${name}`,
        uniforms: {
          uTime: timeUniform,
          uColor: { value: col },
          uEnergy: { value: r.energy || 10 },
          uMode: { value: name === 'pulse_conduit' ? 0 : 1 },
        },
        vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
        fragmentShader: EMISSIVE_FS,
      });
      mat.customProgramCacheKey = () => `sl3-emissive-${name}`;
    } else {
      // steady HDR emitters (lamp_sodium / lamp_cool): basic material with colour > 1 feeds the bloom pass
      mat = new T.MeshBasicMaterial({
        name: `SL_Emissive_${name}`,
        color: col.clone().multiplyScalar((r.energy || 10) * 0.42),
      });
      mat.customProgramCacheKey = () => `sl3-emissive-${name}`;
    }
    mat.userData = { recipe: name, baked: false, emissive: true, interior: !!r.interior };
    return mat;
  }

  function buildMaterial(name, opts = {}) {
    const r = MATERIAL_RECIPES[name];
    if (!r) throw new Error(`[mats] unknown recipe "${name}"`);
    state.touched.add(name);

    if (r.family === 'emissive') {
      if (!opts.fresh && state.emissiveMats.has(name)) return state.emissiveMats.get(name);
      const m = makeEmissive(name);
      if (!opts.fresh) state.emissiveMats.set(name, m);
      state.created++;
      return m;
    }

    const baked = ensureBaked(name);
    const triplanar = !!opts.triplanar;
    const tile = r.tile;
    let uvScale;
    if (!triplanar) {
      if (Array.isArray(opts.uvMeters)) uvScale = [opts.uvMeters[0] / tile, opts.uvMeters[1] / tile];
      else if (typeof opts.uvMeters === 'number') uvScale = [opts.uvMeters / tile, opts.uvMeters / tile];
      else uvScale = [1 / tile, 1 / tile]; // geometry UVs already in meters (Phase 4 meter-UV primitives)
    } else {
      uvScale = [1 / tile, 1 / tile];
    }

    const cut = CUTOUT[name] || null;
    const cfg = {
      textures: { albedo: baked.albedo, orm: baked.orm, normal: baked.normal },
      tintMask: !!r.tintMask,
      cutout: !!r.alpha && !!cut,
      triplanar,
      tintColor: r.tintMask && r.tint ? new T.Color(r.tint) : new T.Color(0x000000),
      wetnessLocal: opts.wetness !== undefined ? opts.wetness : 1.0,
      wetnessGlobal: state.globalWetness,
      macroFreq: opts.macroFreq !== undefined ? opts.macroFreq : 0.33,
      uvScale,
      cutCells: cut ? cut.cells : 8,
      cutCov: cut ? cut.cov : 0.35,
      cutWire: cut ? cut.wire : 0.2,
      interior: !!r.interior, // interior:true recipes stay dry indoors (no outdoor rain film / water beads)
    };
    const vc = !!opts.vertexColors;
    const uniforms = makeSlUniforms(cfg);
    const key = `sl3|${name}|tm${cfg.tintMask ? 1 : 0}|co${cfg.cutout ? 1 : 0}|tri${triplanar ? 1 : 0}|vc${vc ? 1 : 0}`;

    const mat = new T.MeshStandardMaterial({ name: `SL_${name}`, color: 0xffffff, roughness: 1.0, metalness: 1.0 });
    mat.vertexColors = vc; // multiplies baked albedo by per-vertex FX colors (jitter / AO / bevel wear)
    patchStandardMaterial(mat, uniforms, key);
    mat.userData.recipe = name;
    mat.userData.baked = true;
    mat.userData.interior = !!r.interior; // render.captureInteriorProbe assigns the interior PMREM probe to these
    if (r.interior) mat.envMapIntensity = 1.0;
    mat.userData.sl = { uniforms, cfg, key, textureKey: baked.key, bakedSize: baked.size };
    state.created++;
    return mat;
  }

  function get(name) {
    if (state.materials.has(name)) return state.materials.get(name);
    const m = buildMaterial(name, {});
    state.materials.set(name, m);
    return m;
  }

  function createMat(name, opts = {}) {
    return buildMaterial(name, { ...opts, fresh: true });
  }

  /** Cached vertexColors variant for merged static world geometry (props / level / ground overlays). */
  function world(name, opts = {}) {
    if (opts.triplanar) return buildMaterial(name, { vertexColors: true, triplanar: true, fresh: true, wetness: opts.wetness });
    if (state.worldMaterials.has(name)) return state.worldMaterials.get(name);
    const m = buildMaterial(name, { ...opts, vertexColors: true, fresh: true });
    state.worldMaterials.set(name, m);
    return m;
  }

  function update(dt) {
    timeUniform.value += dt;
    baker.update();
  }

  function stats() {
    return {
      recipes: MATERIAL_NAMES.length,
      families: MATERIAL_FAMILIES.length,
      baked: state.bakedByKey.size,
      bakedSizes: [...new Set([...state.bakedByKey.values()].map((b) => b.size))].sort((a, b) => a - b),
      bakeCount: baker.stats.bakes,
      recipeBakes: state.bakeCalls,
      lastBakeMs: baker.stats.lastBakeMs,
      materials: state.materials.size + state.emissiveMats.size,
      created: state.created,
      recipesTouched: state.touched.size,
      emissive: state.emissiveMats.size,
      scratchAlive: baker.scratchAlive(),
      atlasBuilt: decals.hasAtlas(),
      maxAniso: baker.maxAniso,
    };
  }

  function dispose() {
    baker.dispose();
    decals.dispose();
    for (const m of state.materials.values()) if (m.dispose) m.dispose();
    for (const m of state.worldMaterials.values()) if (m.dispose) m.dispose();
    for (const m of state.emissiveMats.values()) if (m.dispose) m.dispose();
    state.materials.clear();
    state.worldMaterials.clear();
    state.emissiveMats.clear();
    for (const b of state.bakedByKey.values()) for (const rt of b.rts) rt.dispose();
    state.bakedByKey.clear();
  }

  return {
    stub: false,
    implemented: true,
    get,
    create: createMat,
    world,
    has: (n) => !!MATERIAL_RECIPES[n],
    recipes: MATERIAL_NAMES,
    bakeRaw(family, p = {}) {
      return baker.bake({
        family,
        size: p.size || 128,
        rough: p.rough !== undefined ? p.rough : 0.5,
        metal: p.metal !== undefined ? p.metal : 0.0,
        baseCol: p.baseCol || [1, 1, 1],
        tileMeters: p.tile !== undefined ? p.tile : 1,
        bumpMm: p.bump !== undefined ? p.bump : 1,
      });
    },
    createDecal: decals.createDecal,
    getLabelMaterial: decals.getLabelMaterial,
    getAtlas: decals.getAtlas,
    labelIds: decals.labelIds,
    setGlobalWetness(w) {
      state.globalWetness = w;
      for (const m of state.materials.values()) {
        if (m.userData && m.userData.sl) m.userData.sl.uniforms.uSlP2.value[1] = w;
      }
      for (const m of state.worldMaterials.values()) {
        if (m.userData && m.userData.sl) m.userData.sl.uniforms.uSlP2.value[1] = w;
      }
    },
    update,
    stats,
    dispose,
  };
}
