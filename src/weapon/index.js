// weapon — Phase 5: PR-9 "Undertow" pulse carbine. Procedural millimetre geometry (4 static material buckets +
// 3 moving sub-meshes bolt / magazine / chambered round), lofted gloved hands (layer 1 viewCamera pass),
// parallax-free bore-axis red-dot lens shader, sub-stepped (<= 8 ms) spring kinematics, 55% / 45% recoil split
// (permanent aim climb carries the soft cap; visual spring kick is bounded and re-arms its hold only once expired
// so sustained 30-round auto fire stays controllable), near-plane-safe ADS/recoil clamps, smootherstep reload keyframes.
// `?show=weapon` / `?wpose=hip|ads|reload|fire` / `__setShot({wpose, fxage})`.

import { FLOW_CONFIG } from '../core/tables/flow-config.js';
import { createWeaponMats } from './mats.js';
import { buildWeapon } from './build.js';

export const implemented = true;
export const phase = 5;

const SMOOTHER = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * t * (t * (t * 6 - 15) + 10));
const CLAMP01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const LERP = (a, b, t) => a + (b - a) * t;

// reload timeline (seconds)
const T_MAGOUT = 0.38, T_SWAP = 0.74, T_SWAP_END = 0.84, T_MAGIN = 1.22, T_BOLT = 1.50, T_END = 2.35;
const T_MELEE = 0.52;
const FIRE_INTERVAL = 60 / 600; // 600 RPM
const FLASH_LIFE = 0.06;
const BOLT_DUR = 0.085;
const MAG_PULL = [-0.050, -0.160, -0.030, 0.30]; // x, y, z, rx(rad) — detach path from the magwell

// kinematic poses (view space; the viewmodel rig is parented to the layer-1 viewCamera)
const HIP_POS = [0.155, -0.105, -0.545];
const HIP_EUL = [0.035, 0.210, -0.075];
const ADS_POS = [0.0, -0.072, -0.260];
const ADS_EUL = [0.0, 0.0, 0.0];

export function create(G) {
  const T = G.THREE;
  const R = G.modules.render;
  if (!R || !R.viewRig) throw new Error('weapon needs render.viewRig');

  // ————————————————————————————————————————————————————————————
  // scene graph: rig (child of viewRig) → root → buckets / moving parts / lens / flash / hands
  // ————————————————————————————————————————————————————————————
  const mats = createWeaponMats(T, G);
  const marks = mats.makeMarks();
  const mset = {
    anod: mats.makeDetail('anod'),
    steel: mats.makeDetail('steel'),
    polymer: mats.makeDetail('polymer'),
    brass: mats.makeDetail('brass'),
    glove: mats.makeDetail('glove'),
    pad: mats.makeDetail('pad'),
    sleeve: mats.makeDetail('sleeve'),
    rubber: mats.makeDetail('rubber'),
    gloveTrigger: mats.makeTriggerMat(),
    gloveMorph: mats.makeMorphMat('glove', 'gloveHand'),
    padMorph: mats.makeMorphMat('pad', 'padHand'),
  };
  const W = buildWeapon(T, mset, marks);

  const rig = new T.Group(); rig.name = 'PR9_Rig'; rig.rotation.order = 'YXZ';
  const root = new T.Group(); root.name = 'PR9_Root';
  rig.add(root);
  R.viewRig.add(rig);
  // layer-1-only soft fill lights for the viewmodel (collected ONLY by viewCamera → world shaders untouched)
  const fillA = new T.PointLight(0xdde6f5, 0.85, 4.0, 2); fillA.position.set(0.46, 0.52, 0.28); fillA.layers.set(1); R.viewRig.add(fillA);
  const fillB = new T.PointLight(0x8eb0dc, 0.6, 4.0, 2); fillB.position.set(-0.50, 0.18, -0.28); fillB.layers.set(1); R.viewRig.add(fillB);
  for (const key of Object.keys(W.buckets)) root.add(W.buckets[key]);
  root.add(W.rubberMesh, W.boltMesh, W.chamberMesh, W.magGroup);

  const lensMat = mats.makeReticleMat();
  const lensSize = W.lensSize || 0.030;
  const lensMesh = new T.Mesh(new T.PlaneGeometry(lensSize, lensSize), lensMat);
  lensMesh.position.set(W.lensLocal[0], W.lensLocal[1], W.lensLocal[2]);
  lensMesh.renderOrder = 20;
  lensMesh.name = 'PR9_ReticleLens';
  root.add(lensMesh);

  const flashMesh = mats.makeFlashMesh();
  flashMesh.position.set(W.muzzleLocal[0], W.muzzleLocal[1], W.muzzleLocal[2]);
  root.add(flashMesh);

  root.add(W.hands.right.glove, W.hands.right.pads, W.hands.right.trigger, W.hands.right.sleeve);
  const handL = new T.Group(); handL.name = 'PR9_HandL';
  handL.add(W.hands.left.glove, W.hands.left.pads, W.hands.left.sleeve, W.hands.left.digits, W.hands.left.digitsPads);
  root.add(handL);

  rig.traverse((o) => {
    if (o.isMesh) {
      o.layers.set(1); // rendered ONLY by the viewCamera pass (gl.depthRange(0, 0.05)) — never clearDepth()
      o.castShadow = false; o.receiveShadow = false; o.frustumCulled = false;
    }
  });
  flashMesh.renderOrder = 30;

  // ————————————————————————————————————————————————————————————
  // sub-stepped damped springs (dt > 12 ms → split into <= 8 ms sub-steps)
  // ————————————————————————————————————————————————————————————
  const mkSpring = (k, c) => ({ x: 0, v: 0, k, c, hold: 0 });
  const sp = {
    swayX: mkSpring(95, 15), swayY: mkSpring(95, 15),       // look-lag + breathing
    bobX: mkSpring(150, 20), bobY: mkSpring(150, 20),       // walk / sprint gait bob
    sprint: mkSpring(95, 17),                               // sprint cant blend
    ads: mkSpring(190, 24),                                 // ADS blend
    dip: mkSpring(150, 16),                                 // landing dip
    kZ: mkSpring(120, 18), kP: mkSpring(120, 18), kY: mkSpring(120, 18), kR: mkSpring(110, 17), bump: mkSpring(150, 20), // 5-axis recoil
    trig: mkSpring(260, 26),                                // trigger-finger pose
  };
  const SPRING_NAMES = Object.keys(sp);
  let subStepMax = 0; // diagnostics: largest sub-step taken (s)

  function stepSpring(s, target, dt) {
    const n = dt > 0.012 ? Math.ceil(dt / 0.008) : 1;
    const h = dt / n;
    if (h > subStepMax) subStepMax = h;
    for (let i = 0; i < n; i++) {
      s.v += ((target - s.x) * s.k - s.v * s.c) * h;
      s.x += s.v * h;
    }
    return s.x;
  }
  /** recoil springs: fast rise on impulse, 90 ms hold (over-damped freeze), then smooth return to zero */
  function stepRecoil(s, dt) {
    const n = dt > 0.012 ? Math.ceil(dt / 0.008) : 1;
    const h = dt / n;
    if (h > subStepMax) subStepMax = h;
    for (let i = 0; i < n; i++) {
      if (s.hold > 0) {
        s.hold -= h;
        s.v += ((s.x - s.x) * s.k - s.v * 46) * h; // hold: heavy damping, no pull
      } else {
        s.v += ((0 - s.x) * s.k - s.v * s.c) * h;
      }
      s.x += s.v * h;
    }
    return s.x;
  }
  /** Phase 11e: sprint cant spring — soft original rise when Shift+W resumes, crisp critical-damped retract to 0
   *  when fire / ADS interrupts the sprint (or the pose is otherwise released); never tilts past the hip pose. */
  function stepSprintSpring(dt) {
    const s = sp.sprint;
    if (sprintTargetCur !== 0) { stepSpring(s, 1, dt); return; }
    if (s.v > 0) s.v = 0; // a residual upward motion must never fight the retract
    if (Math.abs(s.x) < 1e-4 && Math.abs(s.v) < 1e-3) { s.x = 0; s.v = 0; return; }
    const n = dt > 0.012 ? Math.ceil(dt / 0.008) : 1;
    const h = dt / n;
    if (h > subStepMax) subStepMax = h;
    for (let i = 0; i < n; i++) {
      s.v += ((0 - s.x) * SPRINT_RETRACT_K - s.v * SPRINT_RETRACT_C) * h;
      s.x += s.v * h;
    }
    if (s.x < 0) { s.x = 0; if (s.v < 0) s.v = 0; }
  }

  // ————————————————————————————————————————————————————————————
  // weapon state
  // ————————————————————————————————————————————————————————————
  const CFG = FLOW_CONFIG.player;
  const magSize = CFG.ammo.magSize;
  // ——— Phase 11e (round 8) Sprint-to-Fire ———
  // No shot may leave while the rifle is still canted across the chest from sprinting: the muzzle direction only
  // matches the camera-centre shot ray once the sprint cant has collapsed. Fire / ADS interrupts sprint instantly;
  // the cant spring then retracts critically damped (ωn = 27 rad/s → blend 1 → 0.22 in ≈ 0.11 s) and the first shot
  // is held until blend <= SPRINT_FIRE_GATE, leaving on the exact frame the barrel is back on the aim axis.
  const SPRINT_FIRE_GATE = 0.22;
  const SPRINT_RETRACT_K = 729, SPRINT_RETRACT_C = 54;
  let sprintTargetCur = 0, sprintGateDeferred = 0, sprintGateLast = false, lastShotSprintPose = 0;
  let ammo = magSize, reserve = CFG.ammo.reserve;
  let state = 'idle'; // 'idle' | 'reloading' | 'melee'
  let reloadT = 0, reloadEmpty = false;
  const phases = { magout: false, magin: false, bolt: false };
  let lastReloadPhase = null;
  let meleeT = 0, meleeHit = false, meleeSwing = 0;
  let fireTimer = 0, dryLatch = false;
  let boltT = 0, boltLocked = false;
  let flashAge = 99, flashSeed = 0.37;
  let wet = 1.0, wetOverride = null;
  let time = 0, bobPhase = 0;
  let prevYaw = 0, prevPitch = 0;
  let shotsFired = 0, reloadsCompleted = 0, reloadsAborted = 0, abortsBeforeMagin = 0, dryClicks = 0, maginEvents = 0;
  let lastShot = null;
  const recentShots = []; // fire timestamps (last 1 s) for diagnostics
  let snap = null, snapK = 0; // easing snapshot after a reload abort
  const rng = G.rngFor('weapon');
  let lastWp = null;

  // local visuals (recomputed every frame)
  let visBolt = 0; // 0 closed .. 1 fully back
  let magOff = [0, 0, 0, 0];
  let handAnchor = [W.stats.CL[0], W.stats.CL[1], W.stats.CL[2]];
  let handEuler = [0, 0, 0];
  let handMorph = 0; // left digits: 0 handguard cup grip → 1 magazine grip (driven by hand distance from home)
  // Phase 10 reticle audit: projected bore-axis center inside the optic lens plane (normalized glass coords)
  const reticle = { qx: 0, qy: 0, dist: 0, inWindow: true, cull: 0 };
  const reticleWorst = { x: 0, y: 0 };

  const _v = new T.Vector3();
  const _q = new T.Quaternion();
  const _e = new T.Euler();
  const _v2 = new T.Vector3();
  const _m = new T.Matrix4();
  const _m2 = new T.Matrix4();

  // ————————————————————————————————————————————————————————————
  // reload keyframes (smootherstep) — magazine & left hand share the same timeline
  // ————————————————————————————————————————————————————————————
  const MAG_BASE_ANCHOR = [0, -0.210, -0.004]; // grab point on the seated magazine (weapon space)
  const EUL_MAG = [0.10, 0.0, 0.0];
  const EUL_BOLT = [-0.25, 0.22, 0.42];
  const ANCHOR_BOLT = [-0.030, 0.016, 0.142];  // left hand reaching the charging handle / bolt catch

  function magDropAt(t) {
    if (t <= T_MAGOUT) return 0;
    if (t <= T_SWAP) return SMOOTHER((t - T_MAGOUT) / (T_SWAP - T_MAGOUT));
    if (t <= T_SWAP_END) return 1;
    if (t <= T_MAGIN) return 1 - SMOOTHER((t - T_SWAP_END) / (T_MAGIN - T_SWAP_END));
    return 0;
  }
  const lerp3 = (a, b, t) => [LERP(a[0], b[0], t), LERP(a[1], b[1], t), LERP(a[2], b[2], t)];

  function reloadPose(t) {
    const drop = magDropAt(t);
    const off = [MAG_PULL[0] * drop, MAG_PULL[1] * drop, MAG_PULL[2] * drop, MAG_PULL[3] * drop];
    const magAnchor = [MAG_BASE_ANCHOR[0] + off[0], MAG_BASE_ANCHOR[1] + off[1], MAG_BASE_ANCHOR[2] + off[2]];
    const home = W.stats.CL;
    let anchor, euler;
    if (t <= T_MAGOUT) {
      // reach from the handguard grip to the magazine (grabs just before it drops)
      const u = SMOOTHER(t / T_MAGOUT);
      anchor = lerp3(home, magAnchor, u);
      euler = lerp3([0, 0, 0], EUL_MAG, u);
    } else if (t <= T_MAGIN) {
      anchor = magAnchor;
      euler = EUL_MAG.slice();
    } else if (t <= T_MAGIN + 0.12) {
      anchor = magAnchor;
      euler = EUL_MAG.slice();
    } else if (t <= T_BOLT + 0.06) {
      const u = SMOOTHER((t - (T_MAGIN + 0.12)) / (T_BOLT + 0.06 - (T_MAGIN + 0.12)));
      anchor = lerp3(magAnchor, ANCHOR_BOLT, u);
      euler = lerp3(EUL_MAG, EUL_BOLT, u);
    } else {
      const u = SMOOTHER((t - (T_BOLT + 0.06)) / (T_END - 0.10 - (T_BOLT + 0.06)));
      anchor = lerp3(ANCHOR_BOLT, home, u);
      euler = lerp3(EUL_BOLT, [0, 0, 0], u);
    }
    return { off, anchor, euler, drop };
  }
  const HOME_POSE = { off: [0, 0, 0, 0], anchor: W.stats.CL.slice(), euler: [0, 0, 0], drop: 0 };

  function startReload() {
    state = 'reloading';
    reloadT = 0; reloadEmpty = ammo === 0;
    phases.magout = phases.magin = phases.bolt = false;
    lastReloadPhase = 'start';
    snap = null; snapK = 0;
    G.events.emit('weapon:reload', { phase: 'start', empty: reloadEmpty });
  }
  function abortReload(reason) {
    if (state !== 'reloading') return;
    const wasBeforeMagin = !phases.magin;
    reloadsAborted++;
    if (wasBeforeMagin) abortsBeforeMagin++;
    // keep the last visual snapshot and ease the hand + magazine home (ammo is NOT touched)
    snap = { off: magOff.slice(), anchor: handAnchor.slice(), euler: handEuler.slice() };
    snapK = 1;
    state = 'idle';
    reloadT = 0;
    lastAbort = { t: G.time.t, at: lastReloadPhase, beforeMagin: wasBeforeMagin, reason: reason || 'interrupt' };
  }
  let lastAbort = null;

  function tickReload(dt) {
    reloadT += dt;
    if (!phases.magout && reloadT >= T_MAGOUT) {
      phases.magout = true; lastReloadPhase = 'magout';
      G.events.emit('weapon:reload', { phase: 'magout', empty: reloadEmpty });
    }
    if (!phases.magin && reloadT >= T_MAGIN) {
      phases.magin = true; lastReloadPhase = 'magin';
      // ammo is committed HERE — never earlier; interrupting before this node leaves the magazine untouched
      const need = magSize - ammo;
      const take = Math.min(need, reserve);
      ammo += take; reserve -= take;
      maginEvents++;
      sp.bump.x += 0.006; sp.kP.v += 0.35;
      G.events.emit('weapon:reload', { phase: 'magin', empty: reloadEmpty });
    }
    if (!phases.bolt && reloadT >= T_BOLT) {
      phases.bolt = true; lastReloadPhase = 'bolt';
      boltLocked = false; boltT = BOLT_DUR;
      G.events.emit('weapon:reload', { phase: 'bolt', empty: reloadEmpty });
    }
    if (reloadT >= T_END) {
      state = 'idle'; reloadT = 0; reloadsCompleted++;
    }
  }

  // ————————————————————————————————————————————————————————————
  // transforms: pose + local animation
  // ————————————————————————————————————————————————————————————
  let lastPoseVals = { px: 0, py: 0, pz: 0, rx: 0, ry: 0, rz: 0 };
  let reloadVis = 0; // eased 0..1: raises & rolls the rifle so the magazine well stays in frame during reloads

  function applyPose() {
    const adsK = CLAMP01(sp.ads.x);
    const adsE = SMOOTHER(adsK);
    const spr = CLAMP01(sp.sprint.x);
    const swayK = 1 - 0.88 * adsE;
    let px = LERP(HIP_POS[0], ADS_POS[0], adsE);
    let py = LERP(HIP_POS[1], ADS_POS[1], adsE);
    let pz = LERP(HIP_POS[2], ADS_POS[2], adsE);
    let rx = LERP(HIP_EUL[0], ADS_EUL[0], adsE);
    let ry = LERP(HIP_EUL[1], ADS_EUL[1], adsE);
    let rz = LERP(HIP_EUL[2], ADS_EUL[2], adsE);
    // sway + breathing
    ry += sp.swayX.x * swayK;
    rx += sp.swayY.x * swayK;
    px += sp.swayX.x * 0.014 * swayK;
    py += sp.swayY.x * 0.008 * swayK;
    // gait bob
    px += sp.bobX.x; py += sp.bobY.x;
    // sprint cant
    rx += -0.22 * spr; ry += 0.52 * spr; rz += 0.26 * spr;
    px += 0.022 * spr; py += -0.050 * spr; pz += 0.018 * spr;
    // landing dip
    py += sp.dip.x; rx += sp.dip.x * -0.55;
    // reload presentation: muzzle up + roll left + closer so the dropping magazine & left hand stay in frame
    if (reloadVis > 0.001) {
      rx += 0.23 * reloadVis; ry += 0.07 * reloadVis; rz += -0.25 * reloadVis;
      px += -0.070 * reloadVis; py += 0.105 * reloadVis; pz += 0.020 * reloadVis;
    }
    // melee swing (stock bash: pull in → swing across → return)
    if (meleeSwing > 0) {
      rx += 0.30 * meleeSwing; ry += 0.62 * meleeSwing; rz += -0.52 * meleeSwing;
      px += -0.055 * meleeSwing; py += 0.030 * meleeSwing; pz += -0.095 * meleeSwing;
    }
    // 5-axis recoil kick (bounded so sustained fire never swings the rifle off screen).
    // Phase 10 ADS fix: while aiming through the optic the visual angular kick is scaled down to ~10% and the
    // translational kick to ~18%, so the bore axis stays locked on the view axis and the parallax reticle never
    // slides out of the glass into the metal base during a 30-round hold; camera climb already carries the aim.
    const cl = (v, lim) => (v > lim ? lim : v < -lim ? -lim : v);
    const recKs = 1 - 0.90 * adsE, recTs = 1 - 0.82 * adsE;
    rx += cl(sp.kP.x, 0.060) * recKs; ry += cl(sp.kY.x, 0.042) * recKs; rz += cl(sp.kR.x, 0.050) * recKs;
    pz += cl(sp.kZ.x, 0.046) * recTs; py += cl(sp.bump.x, 0.022) * recTs;
    // Phase 10 optical convergence: while blending into ADS, translate the rig laterally by the off-axis bore
    // displacement so the parallax reticle stays dead-centre on the lens glass through the whole raise & recoil
    // (at full ADS the sight line passes through the lens center; hip-fire is untouched because adsE = 0).
    if (adsE > 0.001) {
      _e.set(rx, ry, rz, 'YXZ'); _q.setFromEuler(_e);
      _v.set(W.lensLocal[0], W.lensLocal[1], W.lensLocal[2]).applyQuaternion(_q); // lens centre at T=0
      _v2.set(0, 0, 1).applyQuaternion(_q);                                       // lens plane normal (back)
      const Lx = _v.x, Ly = _v.y, Lz = _v.z, bx = _v2.x, by = _v2.y, bz = _v2.z;
      const rayT = -(Lx * bx + Ly * by + Lz * bz);               // Fwd = -back; t = -dot(L, back)
      const D0x = -rayT * bx - Lx, D0y = -rayT * by - Ly, D0z = -rayT * bz - Lz;  // bore offset at T=0 (in plane)
      const db0 = D0x * bx + D0y * by + D0z * bz;
      const d0px = D0x - db0 * bx, d0py = D0y - db0 * by, d0pz = D0z - db0 * bz;
      const tb = px * bx + py * by + pz * bz;                    // lateral part of the current rig translation
      const tpx = px - tb * bx, tpy = py - tb * by, tpz = pz - tb * bz;
      // current bore offset = D0 - T_plane; cancel it (full ADS already has D0 == T_plane, so correction → 0)
      px += (d0px - tpx) * adsE; py += (d0py - tpy) * adsE; pz += (d0pz - tpz) * adsE;
    }
    // near-plane safety: ADS and recoil can never push the rig closer than the safe stand-off — the red-dot optic
    // rear stays > 0.20 m in front of the viewCamera and the stock never crosses into the optics
    const maxPz = LERP(-0.42, -0.208, adsE);
    if (pz > maxPz) pz = maxPz;
    rig.position.set(px, py, pz);
    rig.rotation.set(rx, ry, rz, 'YXZ');
    rig.updateMatrix();
    root.updateMatrix();
    // camera-space Z of the optic lens and stock front (negative = in front of the viewCamera)
    _e.set(rx, ry, rz, 'YXZ'); _q.setFromEuler(_e);
    _v.set(W.lensLocal[0], W.lensLocal[1], W.lensLocal[2]).applyQuaternion(_q);
    const opticZ = pz + _v.z;
    _v.set(0, 0.010, 0.236).applyQuaternion(_q);
    const stockFrontZ = pz + _v.z;
    lastPoseVals = { px: +px.toFixed(4), py: +py.toFixed(4), pz: +pz.toFixed(4), rx: +rx.toFixed(4), ry: +ry.toFixed(4), rz: +rz.toFixed(4),
      adsE: +adsE.toFixed(3), opticZ: +opticZ.toFixed(4), stockFrontZ: +stockFrontZ.toFixed(4), nearSafe: opticZ <= -0.20 };
  }

  function applyLocal() {
    // bolt blowback / hold-open
    let boltFrac = 0;
    if (boltT > 0) {
      const u = 1 - boltT / BOLT_DUR;
      boltFrac = u < 0.34 ? SMOOTHER(u / 0.34) : 1 - SMOOTHER((u - 0.34) / 0.66);
    } else if (boltLocked) boltFrac = 1;
    visBolt = boltFrac;
    W.boltMesh.position.z = boltFrac * 0.026;
    const chamberOut = boltFrac > 0.2 ? 0 : 1;
    W.chamberMesh.position.set(0.0202 + boltFrac * 0.004, 0.0065, 0.030 + boltFrac * 0.020);
    W.chamberMesh.visible = chamberOut > 0.5 && (ammo > 0 || (state === 'reloading' && phases.magin));
    // magazine + marks
    W.magGroup.position.set(W.MAG_HOME.pos[0] + magOff[0], W.MAG_HOME.pos[1] + magOff[1], W.MAG_HOME.pos[2] + magOff[2]);
    W.magGroup.rotation.x = W.MAG_HOME.rx + magOff[3];
    // left hand anchor pose (T * CL = anchor)
    _e.set(handEuler[0], handEuler[1], handEuler[2], 'YXZ');
    _q.setFromEuler(_e);
    _v.set(W.stats.CL[0], W.stats.CL[1], W.stats.CL[2]).applyQuaternion(_q);
    handL.quaternion.copy(_q);
    handL.position.set(handAnchor[0] - _v.x, handAnchor[1] - _v.y, handAnchor[2] - _v.z);
    // trigger finger pose
    mats.shared.uTrig.value = CLAMP01(sp.trig.x);
  }

  function updateLens() {
    // bore-axis basis in view space = rig * root (both parented under viewRig at the viewCamera origin)
    _m.multiplyMatrices(rig.matrix, root.matrix);
    const e = _m.elements;
    const u = lensMat.uniforms;
    // columns: X = right, Y = up, Z = back → fwd = -Z
    _v.set(e[0], e[1], e[2]).normalize();
    u.uRight.value.copy(_v);
    _v.set(e[4], e[5], e[6]).normalize();
    u.uUp.value.copy(_v);
    _v.set(-e[8], -e[9], -e[10]).normalize();
    u.uFwd.value.copy(_v);
    // lens glass tilt breathes slightly with the look-lag (subtle parallax cue)
    u.uTilt.value = 0.085 + sp.swayX.x * 0.12;
    u.uTime.value = time;
    // ——— projected reticle-center offset relative to the lens glass (where view-ray ∩ bore-axis lands) ———
    {
      const Lx = e[0] * W.lensLocal[0] + e[4] * W.lensLocal[1] + e[8] * W.lensLocal[2] + e[12];
      const Ly = e[1] * W.lensLocal[0] + e[5] * W.lensLocal[1] + e[9] * W.lensLocal[2] + e[13];
      const Lz = e[2] * W.lensLocal[0] + e[6] * W.lensLocal[1] + e[10] * W.lensLocal[2] + e[14];
      const fx = -e[8], fy = -e[9], fz = -e[10]; // rig forward in view space (unit: columns are orthonormal)
      const bx = e[8], by = e[9], bz = e[10];
      // view-space ray along the bore axis (camera at origin) ∩ lens plane (through L, normal = +back)
      const tHit = (Lx * bx + Ly * by + Lz * bz) / Math.max(1e-5, fx * bx + fy * by + fz * bz);
      const Px = fx * tHit, Py = fy * tHit, Pz = fz * tHit;
      const dx = Px - Lx, dy = Py - Ly, dz = Pz - Lz;
      const ox = (dx * e[0] + dy * e[1] + dz * e[2]) / (lensSize * 0.5);
      const oy = (dx * e[4] + dy * e[5] + dz * e[6]) / (lensSize * 0.5);
      const octD = Math.max(Math.max(Math.abs(ox), Math.abs(oy)) - 0.965, (Math.abs(ox) + Math.abs(oy) - 1.70) * 0.76);
      reticle.qx = +ox.toFixed(4); reticle.qy = +oy.toFixed(4); reticle.dist = +Math.hypot(ox, oy).toFixed(4);
      reticle.inWindow = octD < -0.035;
      if (ox > reticleWorst.x) reticleWorst.x = ox; if (oy > reticleWorst.y) reticleWorst.y = oy;
    }
  }

  function updateFlash(dt) {
    if (flashAge < 90) flashAge += dt;
    const u = flashMesh.material.uniforms;
    u.uAge.value = flashAge;
    u.uVis.value = flashAge < FLASH_LIFE ? 1 : 0;
    u.uSeed.value = flashSeed;
    u.uLife.value = FLASH_LIFE;
  }

  // ————————————————————————————————————————————————————————————
  // firing
  // ————————————————————————————————————————————————————————————
  function cameraFrame() {
    const pl = G.modules.player;
    if (pl && pl.stub !== true && pl.eye) {
      const cy = Math.cos(pl.pitch), sy = Math.sin(pl.pitch);
      const dir = [-Math.sin(pl.yaw) * cy, sy, -Math.cos(pl.yaw) * cy];
      _e.set(pl.pitch, pl.yaw, 0, 'YXZ');
      return { eye: [pl.eye[0], pl.eye[1], pl.eye[2]], dir, quat: new T.Quaternion().setFromEuler(_e) };
    }
    const c = R.worldCamera;
    c.updateMatrixWorld(true);
    const eye = [c.matrixWorld.elements[12], c.matrixWorld.elements[13], c.matrixWorld.elements[14]];
    _v.set(0, 0, -1).transformDirection(c.matrixWorld);
    return { eye, dir: [_v.x, _v.y, _v.z], quat: c.quaternion.clone() };
  }
  function toWorld(local, cam) {
    // local weapon-space point → view space (root * rig) → world (cam quat + eye)
    _v2.set(local[0], local[1], local[2]).applyMatrix4(root.matrix).applyMatrix4(rig.matrix);
    _v2.applyQuaternion(cam.quat);
    return [cam.eye[0] + _v2.x, cam.eye[1] + _v2.y, cam.eye[2] + _v2.z];
  }
  function dirToWorld(localDir, cam) {
    _v2.set(localDir[0], localDir[1], localDir[2]).transformDirection(root.matrix).transformDirection(rig.matrix).applyQuaternion(cam.quat);
    return [_v2.x, _v2.y, _v2.z];
  }

  function shoot() {
    lastShotSprintPose = CLAMP01(sp.sprint.x); // Phase 11e audit: sprint cant blend at the instant of firing
    ammo--; shotsFired++;
    applyPose(); applyLocal();
    const cam = cameraFrame();
    const muzzle = toWorld(W.muzzleLocal, cam);
    const eject = toWorld(W.ejectLocal, cam);
    const ejectDir = dirToWorld([0.82, 0.42, 0.36], cam);
    const r1 = rng(), r2 = rng(), r3 = rng();
    // per-shot kick: 0.0062 rad ~ 0.355°; 55% permanent to the player's aim → ~0.195°/shot (0.15°–0.22° target band)
    const kickP = 0.0062 * (1 + r1 * 0.20);
    const kickY = (r2 * 2 - 1) * 0.0052;
    const keep = 0.55;
    recentShots.push(time);
    G.events.emit('weapon:fire', {
      origin: cam.eye, dir: cam.dir, muzzle, eject, ejectDir,
      ammo, ads: CLAMP01(sp.ads.x), weapon: 'PR-9',
      recoil: { pitch: kickP * keep, yaw: kickY * keep },
    });
    // weapon-side 45% visual kick: fast rise → 75 ms hold → spring return; the hold is only armed when it already
    // expired — during sustained auto fire the spring keeps returning between shots instead of re-freezing.
    // In ADS the visual spring kick is heavily damped (16%) so the reticle stays centred in the glass.
    const visKick = LERP(1, 0.16, SMOOTHER(CLAMP01(sp.ads.x)));
    const armHold = (s) => { if (s.hold <= 0) s.hold = 0.075; };
    sp.kP.x += kickP * (1 - keep) * 1.45 * visKick; sp.kP.v = 0; armHold(sp.kP);
    sp.kY.x += kickY * (1 - keep) * 1.45 * visKick; sp.kY.v = 0; armHold(sp.kY);
    sp.kZ.x += (0.0090 + r3 * 0.0035) * LERP(1, 0.22, SMOOTHER(CLAMP01(sp.ads.x))); sp.kZ.v = 0; armHold(sp.kZ);
    sp.kR.x += (r1 - 0.5) * 0.034 * visKick; sp.kR.v = 0; armHold(sp.kR);
    sp.bump.x += (0.0032 + r2 * 0.0018) * visKick; sp.bump.v = 0; armHold(sp.bump);
    // blowback + flash + pooled light
    boltT = BOLT_DUR;
    if (ammo === 0) boltLocked = true;
    flashAge = 0; flashSeed = r1;
    if (R.lightPool && R.lightPool.flash) R.lightPool.flash(muzzle, 0xffc27a, 42, FLASH_LIFE, 14);
    lastShot = { t: G.time.t, muzzle, eject, seed: flashSeed, r1 };
  }

  // ————————————————————————————————————————————————————————————
  // showcase / shot pose override (?wpose=hip|ads|reload|fire and __setShot({wpose, fxage}))
  // ————————————————————————————————————————————————————————————
  function updateShotPose(wp, dt) {
    if (lastWp !== wp) {
      lastWp = wp;
      // deterministic start: clear transient springs
      for (const n of SPRING_NAMES) { sp[n].x = 0; sp[n].v = 0; sp[n].hold = 0; }
      boltT = 0; boltLocked = false; flashAge = 99; meleeSwing = 0; snapK = 0;
      state = 'idle';
    }
    const fx = G.shot.fxage != null ? Number(G.shot.fxage) : null;
    // idle sway stays tiny & deterministic in shot mode; springs are not stepped (freeze)
    if (wp === 'ads') sp.ads.x = 1; else sp.ads.x = 0;
    if (wp !== 'reload') reloadVis = 0;
    if (wp === 'reload') {
      const t = fx != null ? CLAMP01(fx / T_END) * T_END : 0.46;
      const rp = reloadPose(Math.max(0.001, Math.min(T_END - 0.001, t)));
      magOff = rp.off; handAnchor = rp.anchor; handEuler = rp.euler;
      reloadVis = SMOOTHER(Math.min(1, t / 0.28)) * (1 - SMOOTHER(Math.max(0, (t - (T_END - 0.45)) / 0.45)));
      boltLocked = t >= T_MAGIN && t < T_BOLT;
      mats.shared.uTrig.value = 0;
      sp.trig.x = 0;
      handMorph = t > 0.16 && t < T_END - 0.08 ? 1 : 0;
      mats.shared.uHandMorph.value = handMorph;
    } else if (wp === 'fire') {
      const age = fx != null ? Math.max(0, fx) : 0.012;
      flashAge = age; flashSeed = 0.37;
      const u = CLAMP01(age / (BOLT_DUR * 1.5));
      boltT = 0; boltLocked = false;
      visBolt = u < 0.5 ? SMOOTHER(u / 0.3 < 1 ? u / 0.3 : 1) : 1 - SMOOTHER((u - 0.5) / 0.5);
      sp.trig.x = 1; mats.shared.uTrig.value = 1;
      sp.kP.x = 0.0068; sp.kZ.x = 0.013; sp.bump.x = 0.0046; sp.kR.x = -0.012; sp.kY.x = 0.0028;
      magOff = [0, 0, 0, 0]; handAnchor = W.stats.CL.slice(); handEuler = [0, 0, 0];
      handMorph = 0; mats.shared.uHandMorph.value = 0;
    } else {
      // hip (or unset): idle pose, gentle deterministic breathing so the weapon is not frozen stiff
      const br = Math.sin(time * 1.15) * 0.006;
      sp.swayY.x = br; sp.swayX.x = Math.sin(time * 0.62) * 0.003;
      magOff = [0, 0, 0, 0]; handAnchor = W.stats.CL.slice(); handEuler = [0, 0, 0];
      sp.trig.x = 0; mats.shared.uTrig.value = 0;
      handMorph = 0; mats.shared.uHandMorph.value = 0;
    }
    applyPose();
    if (wp !== 'fire') applyLocal();
    else {
      // direct bolt/blowback application (flash pose)
      W.boltMesh.position.z = visBolt * 0.026;
      W.chamberMesh.visible = visBolt < 0.2;
      W.chamberMesh.position.set(0.0202 + visBolt * 0.004, 0.0065, 0.030 + visBolt * 0.020);
      W.magGroup.position.set(W.MAG_HOME.pos[0], W.MAG_HOME.pos[1], W.MAG_HOME.pos[2]);
      W.magGroup.rotation.x = W.MAG_HOME.rx;
      _q.identity(); _v.set(W.stats.CL[0], W.stats.CL[1], W.stats.CL[2]);
      handL.quaternion.copy(_q);
      handL.position.set(0, 0, 0);
      mats.shared.uTrig.value = 1;
    }
    updateLens();
    updateFlash(wp === 'fire' ? 0 : dt);
  }

  // ————————————————————————————————————————————————————————————
  // per-frame update
  // ————————————————————————————————————————————————————————————
  function update(dt) {
    time += dt;
    mats.shared.uTime.value = time;
    const gm = G.modules.game;
    const gs = gm && gm.state;
    const visible = !G.flags.bench && !G.flags.noweapon && gs !== 'title' && gs !== 'intro';
    if (rig.visible !== visible) rig.visible = visible;
    if (!visible) return;

    // ——— dynamic wetness: 1.0 out in the rain → 0.3 inside interiorBoxes[0] (shed) ———
    const pl = G.modules.player && G.modules.player.stub !== true ? G.modules.player : null;
    const camPos = pl ? pl.eye : [R.worldCamera.position.x, R.worldCamera.position.y, R.worldCamera.position.z];
    const inside = typeof R.isInsideInterior === 'function' ? R.isInsideInterior({ x: camPos[0], y: camPos[1], z: camPos[2] }) : false;
    const wetTarget = wetOverride != null ? wetOverride : (inside ? 0.3 : 1.0);
    wet += (wetTarget - wet) * Math.min(1, dt * 2.5);
    mats.shared.uWet.value = wet;

    const wp = G.shot.wpose;
    if (wp && ['hip', 'ads', 'reload', 'fire'].includes(wp)) {
      updateShotPose(wp, dt);
      return;
    }
    lastWp = null;

    const inpMod = G.modules.input;
    const inp = inpMod && !inpMod.stub && inpMod.state ? inpMod.state : null;
    const paused = !!(inp && inp.paused);
    if (paused) {
      // freeze simulation (reload timeline, fire, springs) while paused; fire never runs while paused
      applyPose(); applyLocal(); updateLens(); updateFlash(0);
      return;
    }

    // ——— player-driven spring targets ———
    const adsHeld = !!(inp && inp.ads);
    const fireHeld = !!(inp && inp.fire) && state !== 'reloading' && state !== 'melee';
    const speed = pl ? Math.hypot(pl.vel[0], pl.vel[2]) : 0;
    const moving = !!(pl && pl.grounded && speed > 0.4);
    let yawVel = 0, pitchVel = 0;
    if (pl) {
      let dy = pl.yaw - prevYaw;
      while (dy > Math.PI) dy -= Math.PI * 2;
      while (dy < -Math.PI) dy += Math.PI * 2;
      yawVel = dy / Math.max(dt, 1e-4);
      pitchVel = (pl.pitch - prevPitch) / Math.max(dt, 1e-4);
      prevYaw = pl.yaw; prevPitch = pl.pitch;
    }
    const adsTarget = adsHeld && state !== 'reloading' && !(pl && pl.sprint && moving) ? 1 : 0;
    stepSpring(sp.ads, adsTarget, dt);
    const adsK = CLAMP01(sp.ads.x);

    // state transitions triggered by input
    if (inp) {
      if (inp.melee) {
        if (state === 'reloading') abortReload('melee');
        if (state !== 'melee') { state = 'melee'; meleeT = 0; meleeHit = false; fireTimer = 0; }
      } else if (inp.reload && state === 'idle' && ammo < magSize && reserve > 0) {
        startReload();
      }
    }

    // timers
    fireTimer = Math.max(0, fireTimer - dt);
    if (boltT > 0) boltT = Math.max(0, boltT - dt);

    if (state === 'reloading') {
      tickReload(dt);
    } else if (state === 'melee') {
      meleeT += dt;
      const u = meleeT / T_MELEE;
      meleeSwing = u < 0.35 ? SMOOTHER(u / 0.35) : u < 0.6 ? 1 : 1 - SMOOTHER((u - 0.6) / 0.4);
      if (!meleeHit && meleeT >= 0.19) {
        meleeHit = true;
        G.events.emit('weapon:melee', { hit: false });
      }
      if (meleeT >= T_MELEE) { state = 'idle'; meleeT = 0; meleeSwing = 0; }
    }

    // ——— Phase 11e: sprint cant spring — fire / ADS immediately drives the target to 0 (crisp critical retract);
    //     rising (smooth tilted pose) only while genuinely sprinting with neither fire nor ADS held ———
    const fwdHeld = !!(inp && (inp.fire || inp.ads));
    const suppressSprint = fwdHeld || !!(pl && pl.sprintSuppressed);
    sprintTargetCur = pl && pl.sprint && moving && state === 'idle' && adsK < 0.3 && !suppressSprint ? 1 : 0;
    stepSprintSpring(dt);

    // firing (full-auto 600 RPM, camera-centre ray, instant stop on release)
    if (state === 'idle') {
      // Sprint-to-Fire gate: the first shot waits while the barrel is still canted (blend > 0.22) and leaves on the
      // very frame the pose is back on the aim axis. Standing / walking / crouch / ADS have blend 0 → zero delay.
      const sprintGated = CLAMP01(sp.sprint.x) > SPRINT_FIRE_GATE;
      sprintGateLast = fireHeld && fireTimer <= 0 && sprintGated;
      if (sprintGateLast) sprintGateDeferred++;
      if (fireHeld && fireTimer <= 0 && !sprintGated) {
        if (ammo > 0) {
          shoot();
          fireTimer = FIRE_INTERVAL;
          dryLatch = false;
        } else if (!dryLatch) {
          dryLatch = true; dryClicks++;
          G.events.emit('weapon:dry', { ammo: 0 });
        }
      }
      if (!fireHeld) { dryLatch = false; fireTimer = 0; sprintGateLast = false; } // release → stop at once, next pull fires immediately
    } else sprintGateLast = false;

    // ——— springs ———
    const swayTX = Math.max(-0.09, Math.min(0.09, -yawVel * 0.045));
    const swayTY = Math.max(-0.08, Math.min(0.08, -pitchVel * 0.040)) + Math.sin(time * 1.2) * 0.0055;
    stepSpring(sp.swayX, swayTX, dt);
    stepSpring(sp.swayY, swayTY, dt);
    bobPhase += dt * (moving ? 5.0 + speed * 1.15 : 0);
    const crouchK = pl ? pl.crouch : 0;
    const bobAmp = moving ? (pl && pl.sprint ? 0.0135 : 0.0085) * (1 - 0.5 * crouchK) * (1 - 0.82 * adsK) : 0;
    stepSpring(sp.bobX, Math.sin(bobPhase) * bobAmp, dt);
    stepSpring(sp.bobY, (Math.abs(Math.cos(bobPhase)) * -1.0 + 0.45) * bobAmp, dt);
    stepSpring(sp.dip, 0, dt);
    stepSpring(sp.trig, fireHeld ? 1 : (state === 'melee' ? 0.6 : 0), dt);
    for (const k of ['kZ', 'kP', 'kY', 'kR', 'bump']) stepRecoil(sp[k], dt);

    // ——— local animation (reload keyframes / abort ease) ———
    const rvTgt = state === 'reloading' ? SMOOTHER(Math.min(1, reloadT / 0.26)) * (1 - SMOOTHER(Math.max(0, (reloadT - (T_END - 0.42)) / 0.42))) : 0;
    reloadVis += (rvTgt - reloadVis) * Math.min(1, dt * 12);
    if (state === 'idle' && snapK <= 0 && rvTgt === 0) reloadVis *= Math.max(0, 1 - dt * 8);
    if (state === 'reloading') {
      const rp = reloadPose(reloadT);
      magOff = rp.off; handAnchor = rp.anchor; handEuler = rp.euler;
      snapK = 0;
    } else if (snap && snapK > 0) {
      snapK = Math.max(0, snapK - dt / 0.18);
      const k = SMOOTHER(snapK);
      magOff = [snap.off[0] * k, snap.off[1] * k, snap.off[2] * k, snap.off[3] * k];
      handAnchor = lerp3(W.stats.CL, snap.anchor, k);
      handEuler = lerp3([0, 0, 0], snap.euler, k);
      if (snapK <= 0) snap = null;
    } else {
      magOff = [0, 0, 0, 0];
      handAnchor = [W.stats.CL[0], W.stats.CL[1], W.stats.CL[2]];
      handEuler = [0, 0, 0];
    }

    // left-hand digits morph: curled magazine grip whenever the support hand travels away from the handguard home
    const hmD = Math.hypot(handAnchor[0] - W.stats.CL[0], handAnchor[1] - W.stats.CL[1], handAnchor[2] - W.stats.CL[2]);
    const hmT = CLAMP01((hmD - 0.012) / 0.04);
    handMorph += (hmT - handMorph) * Math.min(1, dt * 16);
    if (Math.abs(hmT - handMorph) < 0.002) handMorph = hmT;
    mats.shared.uHandMorph.value = handMorph;

    applyPose();
    applyLocal();
    updateLens();
    updateFlash(dt);
  }

  // events from player (landing dip) & misc
  const onLand = (p) => {
    const v = p && p.speed ? Math.min(8, p.speed) : 3;
    sp.dip.v -= Math.min(0.075, 0.008 * v);
  };
  G.events.on('player:land', onLand);

  // ————————————————————————————————————————————————————————————
  // public API
  // ————————————————————————————————————————————————————————————
  function reset() {
    ammo = magSize; reserve = CFG.ammo.reserve; state = 'idle'; reloadT = 0;
    phases.magout = phases.magin = phases.bolt = false; lastReloadPhase = null;
    meleeT = 0; meleeSwing = 0; fireTimer = 0; dryLatch = false; boltT = 0; boltLocked = false;
    flashAge = 99; wet = 1.0; wetOverride = null; snap = null; snapK = 0;
    lastAbort = null; lastShot = null;
    sprintTargetCur = 0; sprintGateDeferred = 0; sprintGateLast = false; lastShotSprintPose = 0;
    for (const n of SPRING_NAMES) { sp[n].x = 0; sp[n].v = 0; sp[n].hold = 0; }
    magOff = [0, 0, 0, 0]; handAnchor = W.stats.CL.slice(); handEuler = [0, 0, 0];
    reloadVis = 0;
    handMorph = 0; mats.shared.uHandMorph.value = 0;
    reticleWorst.x = 0; reticleWorst.y = 0;
  }
  function setAmmo(a, r) {
    ammo = Math.max(0, Math.min(magSize, a | 0));
    if (r !== undefined) reserve = Math.max(0, Math.min(CFG.ammo.maxReserve, r | 0));
  }
  function setWetness(w) {
    if (w === null || w === undefined) { wetOverride = null; return wet; }
    wetOverride = Math.max(0, Math.min(1, Number(w)));
    return wetOverride;
  }

  const api = {
    stub: false, implemented: true, phase: 5,
    update, reset, setAmmo, setWetness, shoot,
    rig, root, parts: W, handL, lensMat, flashMesh,
    get ammo() { return ammo; },
    get reserve() { return reserve; },
    get magSize() { return magSize; },
    get state() { return state; },
    get ads() { return CLAMP01(sp.ads.x); },
    get wet() { return wet; },
    getDebug() {
      return {
        state, ammo, reserve, magSize, reloadT: +reloadT.toFixed(3), reloadEmpty,
        phases: { ...phases }, lastReloadPhase,
        maginEvents, reloadsCompleted, reloadsAborted, abortsBeforeMagin, dryClicks, shotsFired, meleeT: +meleeT.toFixed(3), lastAbort,
        ads: +CLAMP01(sp.ads.x).toFixed(3), wet: +wet.toFixed(3), wetOverride: wetOverride != null ? wetOverride : 'auto',
        magOff: magOff.map((v) => +v.toFixed(4)), magDetached: Math.abs(magOff[1]) > 0.01,
        handAnchor: handAnchor.map((v) => +v.toFixed(4)), handHomeDelta: Math.hypot(handAnchor[0] - W.stats.CL[0], handAnchor[1] - W.stats.CL[1], handAnchor[2] - W.stats.CL[2]),
        handMorph: +handMorph.toFixed(3), uHandMorph: +mats.shared.uHandMorph.value.toFixed(3),
        visBolt: +visBolt.toFixed(3), boltLocked, boltT: +boltT.toFixed(3),
        flashAge: +flashAge.toFixed(3), flashVis: flashAge < FLASH_LIFE,
        trig: +mats.shared.uTrig.value.toFixed(3),
        springs: Object.fromEntries(SPRING_NAMES.map((n) => [n, +sp[n].x.toFixed(4)])),
        // Phase 11e Sprint-to-Fire audit: cant pose blend, gate threshold, deferral counter, pose at last shot
        sprintPose: +CLAMP01(sp.sprint.x).toFixed(4), sprintGate: SPRINT_FIRE_GATE, sprintGated: sprintGateLast,
        sprintDeferred: sprintGateDeferred, sprintTarget: sprintTargetCur, shotSprintPose: +lastShotSprintPose.toFixed(4),
        springCount: SPRING_NAMES.length, subStepMaxMs: +(subStepMax * 1000).toFixed(2),
        pose: lastPoseVals, lastShot, lastWp, fireRateRpm: (() => { while (recentShots.length && time - recentShots[0] > 1) recentShots.shift(); return recentShots.length ? Math.round(60 / (FIRE_INTERVAL)) : 0; })(),
        parts: W.stats,
        buckets: Object.keys(W.buckets), layer: 1,
        lensUniforms: { fwd: lensMat.uniforms.uFwd.value.toArray().map((v) => +v.toFixed(3)), tilt: +lensMat.uniforms.uTilt.value.toFixed(3) },
        reticle: { qx: reticle.qx, qy: reticle.qy, dist: reticle.dist, inWindow: reticle.inWindow, worst: { x: +reticleWorst.x.toFixed(4), y: +reticleWorst.y.toFixed(4) } },
        wetUniform: +mats.shared.uWet.value.toFixed(3),
      };
    },
    getStats() { return W.stats; },
  };

  update(0.0001);
  return api;
}

// ————————————————————————————————————————————————————————————
// ?show=weapon showcase — the weapon rig renders on the layer-1 viewCamera over the pad + storm sky
// ————————————————————————————————————————————————————————————
export function showcase(G, inst) {
  const R = G.modules.render;
  const cam = [0.6, 1.66, 12.0, 0.2, 1.85, 0.0];
  R.setHomeCamera(cam);
  return { cam, camPresets: { hip: cam, ads: [0.2, 1.66, 6.4, 0.0, 1.65, 0.0] } };
}
