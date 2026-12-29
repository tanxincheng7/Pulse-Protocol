// render — Phase 2 pipeline: procedural storm-night sky + firefly-free PMREM, single-sun PCSS shadows,
// dynamic light pool, dual-camera depthRange(0, 0.05) viewmodel trick, custom 9-pass HDR post, dynamic resolution,
// shader self-test with graceful fallback, interior probe capture on level-ready.
//
// Module contract (unchanged from Phase 1): create(G) -> instance; instance.showcase(G) for ?show=render.
//
// Invariants enforced here:
//   - THREE.NoToneMapping + autoClear=false + shadowMap.autoUpdate=false + PCFShadowMap (patched getShadow)
//   - NEVER clearDepth(): viewmodel rendered into the SAME HDR MSAA target with gl.depthRange(0, 0.05)
//   - No EffectComposer / UnrealBloomPass anywhere — see post.js

import { createTestPad } from './testpad.js';
import { createSky } from './sky.js';
import { applyShadowPatch, createSun, createPlainShadowMap } from './shadows.js';
import { createLightPool } from './lightpool.js';
import { createPost } from './post.js';
import { createShowcase } from './showcase.js';
import { FLOW_CONFIG } from '../core/tables/flow-config.js';
import { QUALITY_PRESETS } from '../core/tables/quality-presets.js';
import { mobilePreset } from '../core/quality.js';

export const implemented = true;
export const phase = 2;

const BASE_FOV = 74;
const VIEW_FOV = 54;
const QUALITY_ORDER = ['low', 'medium', 'high', 'ultra'];

export function create(G) {
  const T = G.THREE;
  const canvas = document.getElementById('gl');
  if (!canvas) throw new Error('#gl canvas not found in index.html');

  let renderer;
  try {
    renderer = new T.WebGLRenderer({
      canvas,
      antialias: false,
      alpha: false,
      depth: true,
      stencil: false,
      powerPreference: 'high-performance',
    });
  } catch (err) {
    throw new Error('WebGL2 unavailable: ' + (err && err.message ? err.message : err));
  }

  const gl = renderer.getContext();

  // ——— GPU info for telemetry / bench overlay ———
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    G.gpu = {
      renderer: String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)),
      vendor: String(ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)),
      maxTex: renderer.capabilities.maxTextureSize,
      debugInfo: !!ext,
      floatRT: !!renderer.extensions.has('EXT_color_buffer_float'),
    };
  } catch {
    G.gpu = { renderer: 'unknown', vendor: '', debugInfo: false, floatRT: false };
  }
  // ——— Phase 12: half-float render-target support probe (mobile GPUs may expose EXT_color_buffer_half_float only,
  //     or neither) — real framebuffer-completeness test; when unsupported the 9-pass HDR pipeline is skipped and the
  //     forward ACES fallback renders the game instead of black / incomplete targets. ———
  function probeHalfFloatRT() {
    try {
      if (!(renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float'))) return false;
      const t = new T.WebGLRenderTarget(4, 4, { type: T.HalfFloatType, format: T.RGBAFormat, depthBuffer: false, stencilBuffer: false });
      renderer.setRenderTarget(t);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      renderer.setRenderTarget(null);
      t.dispose();
      return status === gl.FRAMEBUFFER_COMPLETE;
    } catch (err) { return false; }
  }
  G.gpu.halfFloatExt = { float: !!renderer.extensions.has('EXT_color_buffer_float'), half: !!renderer.extensions.has('EXT_color_buffer_half_float') };
  G.gpu.halfFloatRT = probeHalfFloatRT();

  // ——— Renderer configuration (render-pipeline.md §1) ———
  renderer.outputColorSpace = T.SRGBColorSpace;
  renderer.toneMapping = T.NoToneMapping;        // custom ACES->AgX hybrid lives in pass 8
  renderer.toneMappingExposure = 1.0;
  renderer.autoClear = false;                    // we clear explicitly; the viewmodel pass must never clear
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFShadowMap;      // getShadow() replaced by PCSS (shadows.js)
  renderer.shadowMap.autoUpdate = false;         // shadow map refreshed per schedule in render()
  renderer.info.autoReset = false;               // reset once per frame, accumulate all passes

  // Phase 11d: per-frame profiler — measure the (nested) sun shadow pass separately from the world colour pass
  const shadowProf = { ms: 0, calls: 0, tris: 0, n: 0 };
  {
    const sm = renderer.shadowMap;
    const origSmRender = sm.render.bind(sm);
    sm.render = function (lights, scn, cam) {
      const c0 = renderer.info.render.calls, t0 = renderer.info.render.triangles, a = performance.now();
      try { return origSmRender(lights, scn, cam); }
      finally {
        shadowProf.ms += performance.now() - a;
        shadowProf.calls += renderer.info.render.calls - c0;
        shadowProf.tris += renderer.info.render.triangles - t0;
        shadowProf.n++;
      }
    };
  }

  // ——— Shader error hook, tagged SALTLINE_POST / SALTLINE_SKY / SALTLINE_SHADOW ———
  const shaderErrors = { post: [], sky: [], mat: [], shadow: [], other: [] };
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (glCtx, program, vs, fs) => {
    let src = '';
    try { src = (glCtx.getShaderSource(vs) || '') + '\n' + (glCtx.getShaderSource(fs) || ''); } catch { /* ignore */ }
    let tag = 'other';
    if (src.includes('SALTLINE_POST')) tag = 'post';
    else if (src.includes('SALTLINE_SKY')) tag = 'sky';
    else if (src.includes('SALTLINE_MAT')) tag = 'mat';
    else if (src.includes('SALTLINE_SHADOW')) tag = 'shadow';
    const log = [glCtx.getProgramInfoLog(program), glCtx.getShaderInfoLog(vs), glCtx.getShaderInfoLog(fs)]
      .filter(Boolean).join('\n').slice(0, 2000);
    shaderErrors[tag].push(log);
    if (G.reportError) G.reportError('shader', `[${tag}] shader compile/link error`, { detail: log });
  };

  // ——— PCSS patch + key light ———
  const shadowPatch = applyShadowPatch(T);
  const sunCtl = createSun(G);
  let pcssActive = shadowPatch.applied;

  // ——— Boot self-test 1: one temporary shadowed cube (tag SALTLINE_SHADOW) ———
  function selfTestShadow() {
    const before = shaderErrors.shadow.length;
    const tmpRT = new T.WebGLRenderTarget(64, 64);
    const tmpScene = new T.Scene();
    const tmpCam = new T.PerspectiveCamera(50, 1, 0.1, 50);
    tmpCam.position.set(2.5, 2.2, 3.2);
    tmpCam.lookAt(0, 0.5, 0);

    const dl = new T.DirectionalLight(0xffffff, 2);
    dl.position.set(-3, 5, 2);
    dl.castShadow = true;
    dl.shadow.mapSize.set(128, 128);
    const sc = dl.shadow.camera;
    sc.left = -4; sc.right = 4; sc.top = 4; sc.bottom = -4; sc.near = 0.5; sc.far = 20;
    sc.updateProjectionMatrix();
    dl.shadow.bias = -0.00012;
    dl.shadow.normalBias = 0.02;
    dl.shadow.map = createPlainShadowMap(T, 128); // plain depth map (raw sampler2D, see shadows.js)
    tmpScene.add(dl, dl.target);

    const planeGeo = new T.PlaneGeometry(8, 8);
    const planeMat = new T.MeshStandardMaterial({ color: 0x888888, roughness: 0.8 });
    const plane = new T.Mesh(planeGeo, planeMat);
    plane.rotation.x = -Math.PI / 2;
    plane.receiveShadow = true;
    tmpScene.add(plane);

    const cubeGeo = new T.BoxGeometry(1, 1, 1);
    const cubeMat = new T.MeshStandardMaterial({ color: 0xaaaaaa });
    const cube = new T.Mesh(cubeGeo, cubeMat);
    cube.position.y = 0.5;
    cube.castShadow = true;
    cube.receiveShadow = true;
    tmpScene.add(cube);

    const prevAuto = renderer.autoClear;
    try {
      renderer.autoClear = true;
      renderer.shadowMap.needsUpdate = true;
      renderer.setRenderTarget(tmpRT);
      renderer.render(tmpScene, tmpCam);
    } catch (err) {
      if (G.reportError) G.reportError('render', 'shadow self-test threw: ' + (err && err.message ? err.message : err));
    } finally {
      renderer.setRenderTarget(null);
      renderer.autoClear = prevAuto;
    }
    planeGeo.dispose(); planeMat.dispose(); cubeGeo.dispose(); cubeMat.dispose();
    if (dl.shadow.map) { dl.shadow.map.dispose(); dl.shadow.map = null; }
    tmpRT.dispose();
    return shaderErrors.shadow.length === before;
  }

  if (pcssActive && !selfTestShadow()) {
    // graceful fallback: restore the stock shadow chunk (stock PCF via sampler2DShadow)
    shadowPatch.restore();
    pcssActive = false;
  }

  // ——— Scene + lights ———
  const scene = new T.Scene();
  scene.background = null;
  scene.fog = null; // fog is handled analytically inside the volumetric pass

  scene.add(sunCtl.sun);
  scene.add(sunCtl.sun.target);

  // Storm-dusk ambient fill: cool blue-grey storm-sky bounce over a dark warm ground bounce → high contrast,
  // deep shadows and a warm low-sun key (reference moody harbor dusk).
  const hemi = new T.HemisphereLight(0x7f96b8, 0x3a332e, 0.36);
  hemi.name = 'HemiFill';
  hemi.layers.enable(1);
  scene.add(hemi);

  const sky = createSky(G, renderer);
  scene.add(sky.mesh);
  scene.environment = sky.envTexture;
  scene.environmentIntensity = 1.42;

  const lightPool = createLightPool(G, scene, 6);

  // ——— Dual cameras ———
  const worldCamera = new T.PerspectiveCamera(BASE_FOV, 1, 0.08, 900);
  worldCamera.name = 'WorldCamera';
  worldCamera.rotation.order = 'YXZ';
  worldCamera.layers.set(0);

  const viewCamera = new T.PerspectiveCamera(VIEW_FOV, 1, 0.01, 10);
  viewCamera.name = 'ViewCamera';
  viewCamera.layers.set(1);

  scene.add(worldCamera, viewCamera);

  // viewmodel root: child of viewCamera, meshes on layer 1 (rendered only by the depthRange pass)
  const viewRig = new T.Group();
  viewRig.name = 'ViewRig';
  viewCamera.add(viewRig);

  // ——— 9-pass HDR post pipeline + boot self-test 2 ———
  let post = createPost(G, renderer);
  let advanced = true;
  {
    let compiled = false;
    try { compiled = post.selfTest(); } catch (err) {
      if (G.reportError) G.reportError('render', 'post self-test threw: ' + (err && err.message ? err.message : err));
    }
    if (!compiled || shaderErrors.post.length > 0 || G.gpu.halfFloatRT === false) {
      // graceful fallback: forward rendering with ACES tone mapping (also used when half-float RTs are unsupported)
      advanced = false;
      try { post.dispose(); } catch { /* ignore */ }
      post = null;
      renderer.toneMapping = T.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.0;
      renderer.outputColorSpace = T.SRGBColorSpace;
    }
  }

  // ——— State ———
  let homeCam = [14, 7, 18, 0, 0.8, 0];
  let flyCam = false;
  const flyPos = new T.Vector3();
  const flyTgt = new T.Vector3();

  let curRes = [2, 2];
  let adaptValue = 1.0;
  let pad = null;
  let showcaseInst = null;
  let interiorBoxes = [];
  let interiorEnvTex = null;
  let interiorEnvRT = null;
  let interiorSwaps = 0;
  let compileAsyncDone = false;

  const dyn = {
    curScale: G.quality.scale,
    samples: [],
    upDelay: 4,
    nextUpAt: 0,
    demoteStreak: 0,
    windowMax: 45,
  };
  let lastReal = 0;

  const curViewProj = new T.Matrix4();
  const prevViewProj = new T.Matrix4();
  const invViewProj = new T.Matrix4();
  let prevViewProjValid = false;
  const _camFwd = new T.Vector3();
  const _sunColor = new T.Vector3();
  const _v3 = new T.Vector3();

  // ——— Camera control: ?cam / __setShot lock > bench flyCam > player pose camera > home camera ———
  // poseCam is written every frame by core/player.js (Phase 5): camera position + yaw/pitch/roll (YXZ) + fov.
  let poseCam = null;
  function setPoseCamera(pos, yaw, pitch, roll = 0, fov = null) {
    if (!poseCam) poseCam = { pos: [0, 0, 0], yaw: 0, pitch: 0, roll: 0, fov: null };
    poseCam.pos[0] = pos[0]; poseCam.pos[1] = pos[1]; poseCam.pos[2] = pos[2];
    poseCam.yaw = yaw; poseCam.pitch = pitch; poseCam.roll = roll;
    poseCam.fov = fov != null && Number.isFinite(fov) ? fov : null;
  }
  function clearPoseCamera() { poseCam = null; }

  function applyCamera() {
    const shot = G.shot;
    if (shot.cam) {
      worldCamera.position.set(shot.cam[0], shot.cam[1], shot.cam[2]);
      // straight-down shots (e.g. top-down audit cam=0,65,0,0,0,0) are degenerate with the default +Y up vector
      const dxs = shot.cam[3] - shot.cam[0], dzs = shot.cam[5] - shot.cam[2];
      worldCamera.up.set(Math.hypot(dxs, dzs) < 1e-3 && Math.abs(shot.cam[4] - shot.cam[1]) > 1e-3 ? 0 : 0, 1, Math.hypot(dxs, dzs) < 1e-3 && Math.abs(shot.cam[4] - shot.cam[1]) > 1e-3 ? -1 : 0);
      worldCamera.lookAt(shot.cam[3], shot.cam[4], shot.cam[5]);
      worldCamera.up.set(0, 1, 0);
    } else if (flyCam) {
      worldCamera.up.set(0, 1, 0);
      worldCamera.position.copy(flyPos);
      worldCamera.lookAt(flyTgt);
    } else if (poseCam) {
      worldCamera.up.set(0, 1, 0);
      worldCamera.position.set(poseCam.pos[0], poseCam.pos[1], poseCam.pos[2]);
      worldCamera.rotation.set(poseCam.pitch, poseCam.yaw, poseCam.roll, 'YXZ');
    } else {
      worldCamera.position.set(homeCam[0], homeCam[1], homeCam[2]);
      worldCamera.lookAt(homeCam[3], homeCam[4], homeCam[5]);
    }
    const fov = shot.fov != null ? shot.fov : (poseCam && !shot.cam && !flyCam && poseCam.fov != null ? poseCam.fov : BASE_FOV);
    if (worldCamera.fov !== fov) {
      worldCamera.fov = fov;
      worldCamera.updateProjectionMatrix();
    }
    worldCamera.updateMatrixWorld(true);
    // weapon view camera shares the world pose, with its own 54° FOV / 0.01 near (synced every frame)
    viewCamera.position.copy(worldCamera.position);
    viewCamera.quaternion.copy(worldCamera.quaternion);
    viewCamera.updateMatrixWorld(true);
  }

  // ——— Resolution & render targets ———
  // Phase 12: touch layouts measure the real visual viewport (address-bar safe) and pin the canvas CSS box to it;
  // desktop keeps the exact original innerWidth / innerHeight + 100vw × 100vh behaviour.
  function touchLayout() { return !!(G.quality && G.quality.touch) || G.flags.touch === true; }
  function viewportCssSize() {
    if (touchLayout() && typeof window.visualViewport !== 'undefined' && window.visualViewport) {
      const vv = window.visualViewport;
      if (vv.width > 1 && vv.height > 1) return [Math.round(vv.width), Math.round(vv.height)];
    }
    return [Math.max(2, window.innerWidth || 1280), Math.max(2, window.innerHeight || 720)];
  }
  function resize() {
    const sz = viewportCssSize();
    const cssW = sz[0], cssH = sz[1];
    const isTest = G.quality.name === 'test';
    const dpr = isTest ? 1 : Math.min(window.devicePixelRatio || 1, G.quality.dprCap || 2);
    let pw = Math.max(2, Math.floor(cssW * dpr * dyn.curScale));
    let ph = Math.max(2, Math.floor(cssH * dpr * dyn.curScale));
    const cap = G.quality.pixelCap || 0;
    if (cap > 0 && pw * ph > cap) {
      const f = Math.sqrt(cap / (pw * ph));
      pw = Math.max(2, Math.floor(pw * f));
      ph = Math.max(2, Math.floor(ph * f));
    }
    renderer.setPixelRatio(1);
    renderer.setSize(pw, ph, false);
    if (touchLayout()) {
      const cs = renderer.domElement.style;
      cs.width = cssW + 'px'; cs.height = cssH + 'px';
    } else if (renderer.domElement.style.width) {
      renderer.domElement.style.width = ''; renderer.domElement.style.height = '';
    }
    curRes[0] = pw;
    curRes[1] = ph;
    worldCamera.aspect = pw / ph;
    worldCamera.updateProjectionMatrix();
    viewCamera.aspect = pw / ph;
    viewCamera.updateProjectionMatrix();
    if (post) post.resize(pw, ph, G.quality);
  }
  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', () => { resize(); setTimeout(resize, 250); setTimeout(resize, 600); });
  if (typeof window.visualViewport !== 'undefined' && window.visualViewport) {
    const onVV = () => { if (touchLayout()) resize(); };
    window.visualViewport.addEventListener('resize', onVV);
    window.visualViewport.addEventListener('scroll', onVV);
  }

  // ——— Interior boxes (volumetric dust boost + camera-inside env swap) ———
  function setInteriorBoxes(boxes) {
    interiorBoxes = [];
    for (const b of boxes || []) {
      if (!b) continue;
      if (b.isBox3) interiorBoxes.push({ min: b.min.clone(), max: b.max.clone() });
      else if (b.min && b.max) {
        interiorBoxes.push({
          min: b.min.isVector3 ? b.min.clone() : new T.Vector3().fromArray(b.min),
          max: b.max.isVector3 ? b.max.clone() : new T.Vector3().fromArray(b.max),
        });
      }
    }
  }

  function isInsideInterior(pos) {
    for (let i = 0; i < interiorBoxes.length; i++) {
      const b = interiorBoxes[i];
      if (pos.x >= b.min.x && pos.x <= b.max.x && pos.y >= b.min.y && pos.y <= b.max.y && pos.z >= b.min.z && pos.z <= b.max.z) return true;
    }
    return false;
  }

  // ——— Interior reflection probe: 128px HalfFloat cube capture -> PMREM (called from onLevelReady) ———
  function captureInteriorProbe() {
    if (!interiorBoxes.length) return;
    try {
      const box = interiorBoxes[0];
      const center = _v3.set((box.min.x + box.max.x) / 2, (box.min.y + box.max.y) / 2, (box.min.z + box.max.z) / 2);
      const cubeRT = new T.WebGLCubeRenderTarget(128, {
        type: T.HalfFloatType,
        generateMipmaps: true,
        minFilter: T.LinearMipmapLinearFilter,
      });
      const cubeCam = new T.CubeCamera(0.1, 200, cubeRT);
      cubeCam.layers.set(0); // world only — never the layer-1 viewmodel
      cubeCam.position.copy(center);
      cubeCam.updateMatrixWorld(true);

      const prevAuto = renderer.autoClear;
      const prevShadow = renderer.shadowMap.needsUpdate;
      renderer.autoClear = true;
      renderer.shadowMap.needsUpdate = true;
      cubeCam.update(renderer, scene);
      renderer.autoClear = prevAuto;
      renderer.shadowMap.needsUpdate = prevShadow;
      renderer.setRenderTarget(null);

      const pmrem = new T.PMREMGenerator(renderer);
      const envRT = pmrem.fromCubemap(cubeRT.texture);
      pmrem.dispose();
      cubeRT.dispose();
      if (interiorEnvRT) interiorEnvRT.dispose();
      interiorEnvRT = envRT;
      interiorEnvTex = envRT.texture;

      // Materials tagged userData.interior === true explicitly use the indoor probe.
      scene.traverse((obj) => {
        if (obj.isMesh && obj.material && obj.material.userData && obj.material.userData.interior === true) {
          obj.material.envMap = interiorEnvTex;
          obj.material.envMapIntensity = 1.0;
          obj.material.needsUpdate = true;
        }
      });
    } catch (err) {
      if (G.reportError) G.reportError('render', 'interior probe capture failed: ' + (err && err.message ? err.message : err));
    }
  }

  // ——— Dynamic resolution (disabled in ?shot=1 / test / non-dynRes presets) ———
  function demoteQuality() {
    const from = G.quality.name;
    const idx = QUALITY_ORDER.indexOf(from);
    if (idx <= 0) return; // already at the lowest tier
    const to = QUALITY_ORDER[idx - 1];
    const preset = mobilePreset(to, G.flags) || QUALITY_PRESETS[to];
    const next = Object.freeze({
      ...G.quality,
      ...preset,
      name: to,
      auto: true,
      dynRes: !!preset.dynRes && !G.flags.shot,
    });
    G.quality = next;
    sunCtl.setShadowMapSize(next.shadowMap);
    dyn.curScale = next.scale;
    dyn.samples.length = 0;
    dyn.upDelay = 4;
    dyn.nextUpAt = G.time.real + 4;
    dyn.demoteStreak = 0;
    resize();
    G.events.emit('quality:auto', { from, to, reason: 'frametime' });
  }

  /** Runtime quality switch from the pause menu (low / medium / high / ultra): swaps the preset, shadow map size & buffers. */
  function applyQuality(name) {
    if (!QUALITY_PRESETS[name]) return null;
    const from = G.quality.name;
    const preset = mobilePreset(name, G.flags) || QUALITY_PRESETS[name];
    const next = Object.freeze({
      ...G.quality,
      ...preset,
      name,
      auto: false,
      dynRes: !!preset.dynRes && !G.flags.shot,
    });
    G.quality = next;
    sunCtl.setShadowMapSize(next.shadowMap);
    dyn.curScale = next.scale;
    dyn.samples.length = 0;
    dyn.upDelay = 4;
    dyn.nextUpAt = G.time.real + 4;
    dyn.demoteStreak = 0;
    resize();
    G.events.emit('quality:auto', { from, to: name, reason: 'menu' });
    return { from, to: name };
  }

  function updateDynRes() {
    const q = G.quality;
    if (!q.dynRes || G.flags.shot) return;
    const now = G.time.real;
    const rawMs = (now - lastReal) * 1000;
    lastReal = now;
    if (now < 3.5) return; // settle window
    if (rawMs <= 0 || rawMs >= 249) return; // ignore tab-switch / clamp artifacts
    dyn.samples.push(rawMs);
    if (dyn.samples.length < dyn.windowMax) return;
    let sum = 0;
    for (let i = 0; i < dyn.samples.length; i++) sum += dyn.samples[i];
    const avg = sum / dyn.samples.length;
    dyn.samples.length = 0;

    if (avg > 21.5) {
      if (dyn.curScale > 0.6 + 1e-3) {
        const step = avg > 26 ? 0.2 : 0.1;
        dyn.curScale = Math.max(0.6, Math.round((dyn.curScale - step) * 100) / 100);
        dyn.upDelay = Math.min(60, Math.max(4, dyn.upDelay * 2));
        dyn.nextUpAt = now + dyn.upDelay;
        resize();
      } else if (avg > 26) {
        dyn.demoteStreak++;
        if (dyn.demoteStreak >= 2) {
          dyn.demoteStreak = 0;
          demoteQuality();
        }
      }
    } else if (avg < 17.4) {
      dyn.demoteStreak = 0;
      if (dyn.curScale < q.scale - 1e-3 && now >= dyn.nextUpAt) {
        dyn.curScale = Math.min(q.scale, Math.round((dyn.curScale + 0.1) * 100) / 100);
        dyn.upDelay = Math.max(4, dyn.upDelay * 0.5);
        dyn.nextUpAt = now + dyn.upDelay;
        resize();
      }
    }
  }

  // ——— Per-frame update ———
  function update(dt) {
    lightPool.update(dt);
    sky.update(dt);
    if (showcaseInst && typeof showcaseInst.update === 'function') showcaseInst.update(dt);
    updateDynRes();
  }

  function renderFallback() {
    renderer.setRenderTarget(null);
    renderer.toneMappingExposure = G.shot.exposure != null ? G.shot.exposure : 1.0;
    renderer.setClearColor(0x070c12, 1.0);
    renderer.clear(true, true, true);
    renderer.render(scene, worldCamera);
    try {
      gl.depthRange(0.0, 0.05);
      renderer.render(scene, viewCamera);
    } finally {
      gl.depthRange(0.0, 1.0);
    }
  }

  // ——— Per-frame render: P0 world + viewmodel -> hdrRT, then post passes 1..9 ———
  // Phase 11d: shadow refresh cadence by quality tier (static sun + static world: ultra every frame, high every 2,
  // medium every 3, low every 4; always on frames 1-2 and in ?shot=1 deterministic captures).
  const SHADOW_CADENCE = { ultra: 1, high: 2, medium: 3, low: 4, test: 2 };
  function render() {
    const frame = G.time.frame;
    const info = renderer.info;
    const perf = G.perf;
    info.reset();
    applyCamera();

    const q = G.quality;
    const shadowCad = SHADOW_CADENCE[q.name] || 2;
    renderer.shadowMap.needsUpdate = frame <= 2 || G.flags.shot || shadowCad === 1 || (frame % shadowCad) === 0;
    shadowProf.ms = 0; shadowProf.calls = 0; shadowProf.tris = 0; shadowProf.n = 0;

    curViewProj.multiplyMatrices(worldCamera.projectionMatrix, worldCamera.matrixWorldInverse);
    invViewProj.multiplyMatrices(worldCamera.matrixWorld, worldCamera.projectionMatrixInverse);
    if (!prevViewProjValid) {
      prevViewProj.copy(curViewProj);
      prevViewProjValid = true;
    }

    if (!advanced || !post) {
      renderFallback();
      prevViewProj.copy(curViewProj);
      return;
    }

    // ——— P0a: world pass into the HalfFloat MSAA target (attached DepthTexture) ———
    const hdr = post.hdrRT;
    renderer.setRenderTarget(hdr);
    renderer.setClearColor(0x000000, 1.0);
    renderer.clear(true, true, true);
    {
      const c0 = info.render.calls, t0 = info.render.triangles, a = performance.now();
      renderer.render(scene, worldCamera);
      if (perf) {
        const total = performance.now() - a, dc = info.render.calls - c0, dt = info.render.triangles - t0;
        if (shadowProf.n > 0) {
          perf.addPass('shadow', shadowProf.ms, shadowProf.calls, shadowProf.tris);
          perf.addPass('world', total - shadowProf.ms, dc - shadowProf.calls, dt - shadowProf.tris);
        } else perf.addPass('world', total, dc, dt);
      }
    }

    // ——— P0b: viewmodel pass — SAME HDR target, SAME depth buffer, depth window [0, 0.05] ———
    // (we never clearDepth(); the rifle can never clip walls and keeps world depth for AO/volumetrics/blur)
    const envSaved = scene.environment;
    if (interiorEnvTex && isInsideInterior(worldCamera.position)) { scene.environment = interiorEnvTex; interiorSwaps++; }
    try {
      const c0 = info.render.calls, t0 = info.render.triangles, a = performance.now();
      gl.depthRange(0.0, 0.05);
      renderer.render(scene, viewCamera);
      if (perf) perf.addPass('view', performance.now() - a, info.render.calls - c0, info.render.triangles - t0);
    } finally {
      gl.depthRange(0.0, 1.0);
      scene.environment = envSaved;
    }

    // ——— P1..P9 ——— (post.js records its own pass bucket in G.perf)
    _camFwd.set(0, 0, -1).applyQuaternion(worldCamera.quaternion);
    const sun = sunCtl.sun;
    _sunColor.set(sun.color.r * sun.intensity, sun.color.g * sun.intensity, sun.color.b * sun.intensity);
    post.render({
      hdrTarget: hdr,
      fovTan: Math.tan(T.MathUtils.degToRad(worldCamera.fov) * 0.5),
      aspect: worldCamera.aspect,
      near: worldCamera.near,
      far: worldCamera.far,
      invViewProj,
      prevViewProj,
      viewProj: curViewProj,
      camPos: worldCamera.position,
      camFwd: _camFwd,
      sunDir: sunCtl.dir,
      sunColor: _sunColor,
      shadowMatrix: sun.shadow.matrix,
      shadowTex: sun.shadow.map && sun.shadow.map.depthTexture ? sun.shadow.map.depthTexture : null,
      quality: q,
      dt: G.time.dt,
      time: G.time.real,
      frame,
      interiorBox: interiorBoxes[0] || null,
      ads: G.shot.ads || 0,
      damage: G.shot.damage || 0,
      lowHealth: G.shot.lowHealth || 0,
      exposureOverride: G.shot.exposure || 0,
      snap: G.flags.shot || !!q.adaptSnap,
    });
    prevViewProj.copy(curViewProj);
    // Phase 11d: NO per-frame GPU→CPU readback here. Pass 8 grades straight from the tAdapt texture on the GPU; the 1×1
    // exposure readback only happens on demand inside stats() (throttled to ≤ 1 per 500 ms).
  }

  // On-demand, throttled 1×1 readback of the adapt target (only when an external caller reads window.__stats()).
  // Under Windows Chrome/ANGLE a synchronous readRenderTargetPixels every frame stalls the whole GPU pipeline;
  // between explicit reads stats().adapt returns the cached value (≤ 0.5 s old).
  let lastAdaptReadMs = -1e9;
  function readAdaptOnDemand() {
    const t = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    if (t - lastAdaptReadMs < 500) return;
    lastAdaptReadMs = t;
    const a = performance.now();
    post.readAdapt((exp) => { adaptValue = exp; });
    if (G.perf) { const ms = performance.now() - a; G.perf.addSync(ms); G.perf.addPass('readback', ms, 0, 0); }
  }

  // ——— Level-ready: interior probe capture + compileAsync warmup ———
  async function onLevelReady() {
    const lvl = G.modules.level;
    if (lvl && !lvl.stub && Array.isArray(lvl.interiorBoxes) && lvl.interiorBoxes.length && !interiorBoxes.length) {
      setInteriorBoxes(lvl.interiorBoxes);
    }
    if (interiorBoxes.length && !interiorEnvTex) captureInteriorProbe();
    applyCamera();
    try {
      if (typeof renderer.compileAsync === 'function') { await renderer.compileAsync(scene, worldCamera); compileAsyncDone = true; }
    } catch (err) {
      if (G.reportError) G.reportError('render', 'compileAsync failed: ' + (err && err.message ? err.message : err));
    }
  }

  // ——— Test pad + helpers ———
  function mountTestPad() {
    if (pad) return pad;
    pad = createTestPad(G);
    scene.add(pad);
    return pad;
  }
  function add(obj) { scene.add(obj); return obj; }
  function remove(obj) { scene.remove(obj); }
  function setHomeCamera(cam6) {
    if (Array.isArray(cam6) && cam6.length === 6 && cam6.every(Number.isFinite)) homeCam = cam6.slice();
  }
  function setFlyCamera(pos, tgt) {
    flyPos.copy(pos);
    flyTgt.copy(tgt);
    flyCam = true;
  }
  function clearFlyCamera() { flyCam = false; }

  function showcase() {
    if (showcaseInst) return showcaseInst;
    showcaseInst = createShowcase(G, { scene, viewRig, lightPool, setInteriorBoxes, setHomeCamera });
    return showcaseInst;
  }

  function stats(wantAdapt = true) {
    if (wantAdapt !== false) readAdaptOnDemand();
    const info = renderer.info;
    return {
      calls: info.render.calls,
      tris: info.render.triangles,
      geos: info.memory.geometries,
      tex: info.memory.textures,
      programs: info.programs ? info.programs.length : 0,
      res: [curRes[0], curRes[1]],
      scale: Math.round(dyn.curScale * 1000) / 1000,
      advanced,                                          // custom 9-pass HDR pipeline active
      softShadows: pcssActive && shadowPatch.applied,     // PCSS chunk patch active
      adapt: Math.round(adaptValue * 1000) / 1000,        // eye-adaptation exposure (readback)
    };
  }

  function getDebug() {
    return {
      advanced, pcssActive, interiorProbeReady: !!interiorEnvTex, interiorSwaps, compileAsyncDone, interiorBoxes: interiorBoxes.length,
      halfFloatRT: G.gpu.halfFloatRT, halfFloatExt: G.gpu.halfFloatExt, touchLayout: touchLayout(), dprCap: G.quality.dprCap || 2,
      shaderErrors: { post: shaderErrors.post.length, sky: shaderErrors.sky.length, mat: shaderErrors.mat.length, shadow: shaderErrors.shadow.length, other: shaderErrors.other.length },
    };
  }

  function dispose() {
    window.removeEventListener('resize', resize);
    if (showcaseInst) showcaseInst.dispose();
    if (post) post.dispose();
    if (interiorEnvRT) interiorEnvRT.dispose();
    sky.dispose();
    renderer.dispose();
  }

  resize();

  return {
    implemented: true,
    phase: 2,
    renderer,
    scene,
    worldCamera,
    viewCamera,
    camera: worldCamera,
    viewRig,
    sky,
    sunCtl,
    lightPool,
    get post() { return post; },
    update,
    render,
    onLevelReady,
    mountTestPad,
    applyQuality,
    setHomeCamera,
    setFlyCamera,
    clearFlyCamera,
    setPoseCamera,
    clearPoseCamera,
    setInteriorBoxes,
    isInsideInterior,
    add,
    remove,
    resize,
    stats,
    showcase,
    getDebug,
    dispose,
  };
}
