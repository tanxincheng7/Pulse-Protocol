// GPU two-pass WebGL2 MRT PBR baker (no CPU pixel baking).
//   Pass 1: 3-attachment MRT (o0 sqrt(albedo)+tintAlpha, o1 AO/rough/metal, o2 16-bit height hi/lo)
//   Pass 2: 8-neighbour height -> tangent-space normal map (uK = bumpMm / (tileMeters * 1000))
//   Copy:   into mipmapped, anisotropy-filtered RGBA8 textures (albedo / ORM / normal)
// Scratch targets (the MRT + normal buffer) are disposed 4 s after the last bake. Recipes are baked lazily by mats.get().

import { BAKE_FRAG, NORMAL_FRAG, COPY_FRAG, FULLSCREEN_VS, FAMILY_INDEX } from './shaders.js';

export function createBaker(G, renderer) {
  const T = G.THREE;
  const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy ? renderer.capabilities.getMaxAnisotropy() : 4);

  // fullscreen triangle
  const quadGeo = new T.BufferGeometry();
  quadGeo.setAttribute('position', new T.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  const quad = new T.Mesh(quadGeo, null);
  quad.frustumCulled = false;
  const quadScene = new T.Scene();
  quadScene.add(quad);
  const quadCam = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const raw = (name, fragmentShader, uniforms) => new T.RawShaderMaterial({
    name,
    glslVersion: T.GLSL3,
    depthTest: false,
    depthWrite: false,
    vertexShader: FULLSCREEN_VS,
    fragmentShader,
    uniforms,
  });

  const matBake = raw('SL_BakePBR', BAKE_FRAG, {
    uFamily: { value: 0 },
    uRough: { value: 0.5 },
    uMetal: { value: 0.0 },
    uBaseCol: { value: new T.Vector3(1, 1, 1) },
  });
  const matNormal = raw('SL_BakeNormal', NORMAL_FRAG, {
    tHeight: { value: null },
    uSize: { value: 256 },
    uK: { value: 0.001 },
  });
  const matCopy = raw('SL_BakeCopy', COPY_FRAG, { tSrc: { value: null } });

  // ——— scratch targets (disposed 4 s after last bake) ———
  let scratch = null; // { size, mrt, normal }
  let lastBakeTime = -1e9;
  const stats = { bakes: 0, lastBakeMs: 0 };

  function ensureScratch(size) {
    if (scratch && scratch.size === size) return scratch;
    disposeScratch();
    const mrt = new T.WebGLRenderTarget(size, size, {
      count: 3,
      type: T.UnsignedByteType,
      format: T.RGBAFormat,
      minFilter: T.NearestFilter,
      magFilter: T.NearestFilter,
      generateMipmaps: false,
      depthBuffer: false,
      stencilBuffer: false,
      wrapS: T.RepeatWrapping,
      wrapT: T.RepeatWrapping,
    });
    mrt.textures.forEach((tex, i) => { tex.name = `SL_BakeScratch${i}`; tex.colorSpace = T.NoColorSpace; });
    const normal = new T.WebGLRenderTarget(size, size, {
      type: T.UnsignedByteType,
      format: T.RGBAFormat,
      minFilter: T.NearestFilter,
      magFilter: T.NearestFilter,
      generateMipmaps: false,
      depthBuffer: false,
      stencilBuffer: false,
      wrapS: T.RepeatWrapping,
      wrapT: T.RepeatWrapping,
    });
    normal.texture.name = 'SL_BakeScratchNormal';
    normal.texture.colorSpace = T.NoColorSpace;
    scratch = { size, mrt, normal };
    return scratch;
  }

  function disposeScratch() {
    if (!scratch) return;
    scratch.mrt.dispose();
    scratch.normal.dispose();
    scratch = null;
  }

  function makeFinalRT(size, name) {
    const rt = new T.WebGLRenderTarget(size, size, {
      type: T.UnsignedByteType,
      format: T.RGBAFormat,
      minFilter: T.LinearMipmapLinearFilter,
      magFilter: T.LinearFilter,
      generateMipmaps: true,
      depthBuffer: false,
      stencilBuffer: false,
      wrapS: T.RepeatWrapping,
      wrapT: T.RepeatWrapping,
      anisotropy: maxAniso,
    });
    rt.texture.name = name;
    rt.texture.colorSpace = T.NoColorSpace; // linear data (albedo is sqrt-encoded, ORM / normal are data)
    rt.texture.anisotropy = maxAniso;
    return rt;
  }

  function drawInto(material, target) {
    quad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(quadScene, quadCam);
  }

  /**
   * Bake one material family tile on the GPU.
   * opts: { family(name), size, rough, metal, baseCol:[r,g,b] linear, tileMeters, bumpMm }
   * returns { albedo, orm, normal, size, rts:[albedoRT, ormRT, normalRT] }
   */
  function bake(opts) {
    const famIdx = FAMILY_INDEX[opts.family];
    if (famIdx === undefined) throw new Error(`unknown material family "${opts.family}"`);
    const size = Math.max(32, Math.min(2048, Math.round(opts.size)));
    const t0 = performance.now();

    const sc = ensureScratch(size);

    // ——— Pass 1: 3-attachment MRT ———
    matBake.uniforms.uFamily.value = famIdx;
    matBake.uniforms.uRough.value = opts.rough;
    matBake.uniforms.uMetal.value = opts.metal;
    const bc = opts.baseCol || [1, 1, 1];
    matBake.uniforms.uBaseCol.value.set(bc[0], bc[1], bc[2]);
    drawInto(matBake, sc.mrt);

    // ——— Pass 2: 8-neighbour height -> normal ———
    matNormal.uniforms.tHeight.value = sc.mrt.textures[2];
    matNormal.uniforms.uSize.value = size;
    matNormal.uniforms.uK.value = opts.bumpMm / Math.max(opts.tileMeters * 1000, 1e-6);
    drawInto(matNormal, sc.normal);

    // ——— Copy into final mipmapped / anisotropic textures ———
    const albedoRT = makeFinalRT(size, 'SL_Albedo');
    const ormRT = makeFinalRT(size, 'SL_ORM');
    const normalRT = makeFinalRT(size, 'SL_Normal');

    matCopy.uniforms.tSrc.value = sc.mrt.textures[0];
    drawInto(matCopy, albedoRT);
    matCopy.uniforms.tSrc.value = sc.mrt.textures[1];
    drawInto(matCopy, ormRT);
    matCopy.uniforms.tSrc.value = sc.normal.texture;
    drawInto(matCopy, normalRT);

    renderer.setRenderTarget(null);

    stats.bakes++;
    stats.lastBakeMs = Math.round(performance.now() - t0);
    lastBakeTime = G.time.real;

    return {
      albedo: albedoRT.texture,
      orm: ormRT.texture,
      normal: normalRT.texture,
      size,
      rts: [albedoRT, ormRT, normalRT],
    };
  }

  function update() {
    // idle 4 s -> release the temporary baker targets
    if (scratch && G.time.real - lastBakeTime > 4.0) disposeScratch();
  }

  function dispose() {
    disposeScratch();
    matBake.dispose();
    matNormal.dispose();
    matCopy.dispose();
    quadGeo.dispose();
  }

  return {
    bake,
    update,
    dispose,
    stats,
    scratchAlive: () => !!scratch,
    maxAniso,
  };
}
