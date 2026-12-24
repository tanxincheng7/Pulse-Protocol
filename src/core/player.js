// player — Phase 5: first-person capsule controller on physics.js (colliders / stairs ramps / deck / water hazard),
// yaw-pitch camera pose (YXZ), walk/sprint/crouch/jump, HP + delayed regen, footsteps via ground.isPuddle(),
// permanent 35% recoil keep from weapon:fire, bench-mode bypass. Emits player:step / jump / land / hit / dead / rescued.

import { FLOW_CONFIG } from './tables/flow-config.js';

export const implemented = true;
export const phase = 5;

const CFG = FLOW_CONFIG.player;
const PITCH_MAX = 1.46; // strict look pitch clamp (rad, ~83.6°)

export function create(G) {
  const R = () => G.modules.render;
  const P = () => G.modules.physics;
  const IN = () => G.modules.input;
  const GD = () => G.modules.ground;
  const start = FLOW_CONFIG.flow.playerStart;

  // ——— kinematic state ———
  const pos = [start.pos[0], start.pos[1], start.pos[2]]; // feet
  const vel = [0, 0, 0];
  let yaw = start.yaw || 0, pitch = start.pitch || 0, roll = 0;
  let grounded = true, crouchK = 0, eyeH = CFG.eyeHeight;
  let hp = CFG.maxHp, dead = false, lastDamageT = -99;
  let time = 0, invuln = 0;
  const safe = [start.pos[0], start.pos[1], start.pos[2]];
  let sprinting = false, sprintBlend = 0;
  // Phase 11e (round 8) Sprint-to-Fire: fire / ADS immediately suppresses sprint; 0.25 s hold-off after release.
  const SPRINT_HOLD_SEC = 0.25;
  let sprintHoldT = 0, sprintSuppressed = false;
  let footAcc = 0, bobT = 0, bobK = 0, stepCount = 0;
  let lastSurface = 'ground';
  let airTime = 0;
  // automatic-fire pitch climb soft cap + post-burst settle (keeps 30-round bursts on screen)
  let fireClimb = 0, recoilRecover = 0, lastFireT = -99;
  const RECOIL_SOFT_CAP = 0.085; // rad (~4.9 deg) accumulated climb before extra shots only add 12 %
  const eye = [pos[0], pos[1] + eyeH, pos[2]];

  const api = {
    stub: false, implemented: true, phase: 5,
    update, reset, teleport, setLook, damage, heal, applyCamera, getDebug,
    pos, vel, eye,
    yaw, pitch, roll, hp, maxHp: CFG.maxHp, dead, grounded, crouch: 0, sprint: false, speed: 0,
    radius: CFG.radius, height: CFG.height, eyeHeight: CFG.eyeHeight,
  };

  const onFire = (p) => {
    if (!p || !p.recoil || dead) return;
    // permanent share of each shot's kick (weapon:fire.recoil.pitch is already the permanent fraction)
    let dp = p.recoil.pitch || 0;
    const dyaw = p.recoil.yaw || 0;
    if (dp > 0) {
      if (fireClimb >= RECOIL_SOFT_CAP) { recoilRecover += dp * 0.88; dp *= 0.12; } // soft cap on sustained climb
      fireClimb += dp;
    }
    pitch = clampPitch(pitch + dp);
    yaw += dyaw;
    lastFireT = time;
  };
  G.events.on('weapon:fire', onFire);

  function clampPitch(v) { return Math.max(-PITCH_MAX, Math.min(PITCH_MAX, v)); }

  function inLand(x, z) { return x >= -40 && x <= 40 && z >= -30 && z <= 24; }
  function inJetty(x, z) { return x >= 4 && x <= 12 && z >= 24 && z <= 50; }
  // Phase 10: the cantilevered boarding step is a fixed-height static floor (never the bobbing skiff / stop wall).
  function inBoarding(x, z) { return x >= 6.55 && x <= 9.45 && z > 50 && z <= 51.3; }
  function onBaseFloor(x, z) { return inLand(x, z) || inJetty(x, z) || inBoarding(x, z); }

  /** Floor height under (x,z) for a capsule whose feet are at feetY; -1000 = open sea (no support). */
  function floorAt(x, z, feetY) {
    const phys = P();
    let sup = phys && phys.stub !== true ? phys.supportHeight(x, z, feetY, 0.28, 0.55) : 0;
    if (onBaseFloor(x, z)) sup = Math.max(0, sup);          // static jetty / boarding plane never depends on a moving collider
    else if (sup < 0.02) return -1000;
    return sup;
  }

  function reset(spawn) {
    const s = spawn || FLOW_CONFIG.flow.playerStart;
    pos[0] = s.pos[0]; pos[1] = s.pos[1]; pos[2] = s.pos[2];
    vel[0] = vel[1] = vel[2] = 0;
    yaw = s.yaw || 0; pitch = s.pitch || 0; roll = 0;
    grounded = true; crouchK = 0; eyeH = CFG.eyeHeight;
    hp = CFG.maxHp; dead = false; lastDamageT = -99; invuln = 0;
    fireClimb = 0; recoilRecover = 0; lastFireT = -99;
    safe[0] = pos[0]; safe[1] = pos[1]; safe[2] = pos[2];
    footAcc = 0; bobK = 0; sprintBlend = 0; airTime = 0;
    sprinting = false; sprintHoldT = 0; sprintSuppressed = false;
    syncApi();
  }

  function teleport(x, y, z, yw = yaw, pt = pitch) {
    pos[0] = x; pos[1] = y; pos[2] = z;
    vel[0] = vel[1] = vel[2] = 0;
    yaw = yw; pitch = clampPitch(pt);
    grounded = y <= 0.01 || floorAt(x, z, y) >= y - 0.05;
    if (onBaseFloor(x, z) && grounded) { safe[0] = x; safe[1] = y; safe[2] = z; }
  }
  function setLook(yw, pt) { yaw = yw; pitch = clampPitch(pt); }

  function damage(dmg, from, dir) {
    if (dead || invuln > 0 || dmg <= 0) return;
    hp = Math.max(0, hp - dmg);
    lastDamageT = time;
    G.events.emit('player:hit', { dmg, from: from || 'unknown', dir: dir || [0, 0, 0] });
    if (hp <= 0) { dead = true; G.events.emit('player:dead', { cause: from || 'unknown' }); }
  }
  function heal(v) { if (!dead) hp = Math.min(CFG.maxHp, hp + Math.max(0, v)); }

  function hazardWater() {
    const dmg = CFG.waterDamage;
    hp = Math.max(0, hp - dmg);
    lastDamageT = time;
    G.events.emit('player:hit', { dmg, from: 'water', dir: [0, 0, 0] });
    // pull back to the last safe grounded point
    pos[0] = safe[0]; pos[1] = safe[1]; pos[2] = safe[2];
    vel[0] = vel[1] = vel[2] = 0;
    grounded = true; invuln = 0.6; airTime = 0;
    if (hp <= 0) { dead = true; G.events.emit('player:dead', { cause: 'water' }); }
    else G.events.emit('player:rescued', { checkpoint: [safe[0], safe[1], safe[2]] });
  }

  function querySurface() {
    const phys = P();
    if (phys && phys.stub !== true) {
      const hit = phys.raycast([pos[0], pos[1] + 0.5, pos[2]], [0, -1, 0], 3);
      if (hit && hit.surface) return hit.surface;
    }
    return (inJetty(pos[0], pos[2]) || inBoarding(pos[0], pos[2])) ? 'metal' : 'ground';
  }

  function update(dt) {
    if (G.flags.bench) return; // cinematic bench flythrough owns the camera; player stays put
    dt = Math.min(dt, 0.05);   // disk/GC spikes can never teleport the capsule (max travel 0.37 m/frame at 7.4 m/s)
    time += dt;
    const inpRaw = IN();
    const inp = inpRaw && inpRaw.state ? inpRaw.state : null;
    const paused = !!(inp && inp.paused);
    const phys = P();

    if (!dead && !paused) {
      // ——— look ———
      if (inp) {
        yaw -= inp.lookX;
        pitch = clampPitch(pitch - inp.lookY);
      }
      // keep yaw bounded
      if (yaw > Math.PI * 2) yaw -= Math.PI * 2; else if (yaw < -Math.PI * 2) yaw += Math.PI * 2;

      const mz = inp ? inp.moveZ : 0, mx = inp ? inp.moveX : 0;
      const sy = Math.sin(yaw), cy = Math.cos(yaw);
      // forward (yaw): (-sin, 0, -cos); right: (cos, 0, -sin)
      let wx = -sy * mz + cy * mx;
      let wz = -cy * mz - sy * mx;
      const wl = Math.hypot(wx, wz);
      if (wl > 1) { wx /= wl; wz /= wl; }

      const crouch = !!(inp && inp.crouch);
      const wMod = G.modules.weapon;
      const adsK = wMod && typeof wMod.ads === 'number' ? wMod.ads : 0;
      // ——— Phase 11e (round 8) Sprint-to-Fire ———
      // Pressing fire (LMB / Enter) or ADS (RMB) while sprinting IMMEDIATELY breaks the sprint: on this very frame the
      // movement target drops 7.4 → 5.2 m/s (velocity eases down to walk speed) and the weapon's sprint cant spring
      // collapses back onto the aim axis. Releasing both starts a 0.25 s hold-off; if Shift+W is still held after
      // that, sprint (and its smooth tilted pose) resumes.
      const interruptSprint = !!(inp && (inp.fire || inp.ads));
      if (interruptSprint) sprintHoldT = SPRINT_HOLD_SEC;
      else if (sprintHoldT > 0) sprintHoldT = Math.max(0, sprintHoldT - dt);
      sprintSuppressed = interruptSprint || sprintHoldT > 0;
      sprinting = !!(inp && inp.sprint && mz > 0.5 && !crouch && adsK < 0.25 && grounded && !sprintSuppressed);
      let maxSpeed = crouch ? CFG.crouchSpeed : sprinting ? CFG.sprintSpeed : CFG.walkSpeed;
      if (adsK > 0.01) maxSpeed *= 1 - (1 - CFG.adsSpeedMul) * adsK;
      if (dead) maxSpeed = 0;

      // ——— horizontal velocity ———
      if (grounded) {
        const rate = 1 - Math.exp(-dt * (wl > 0.05 ? 13.5 : 11));
        vel[0] += (wx * maxSpeed - vel[0]) * rate;
        vel[2] += (wz * maxSpeed - vel[2]) * rate;
      } else if (wl > 0.05) {
        const rate = 1 - Math.exp(-dt * 2.4);
        vel[0] += (wx * CFG.walkSpeed - vel[0]) * rate;
        vel[2] += (wz * CFG.walkSpeed - vel[2]) * rate;
      }

      // ——— jump ———
      if (inp && inp.jump && grounded) {
        vel[1] = CFG.jumpVel;
        grounded = false;
        airTime = 0;
        G.events.emit('player:jump', {});
      }

      // ——— horizontal capsule resolve against AABB colliders ———
      const dx = vel[0] * dt, dz = vel[2] * dt;
      if (phys && phys.stub !== true && typeof phys.resolveHorizontal === 'function') {
        const res = phys.resolveHorizontal(pos, dx, dz, pos[1], CFG.radius, CFG.height, 0.55);
        if (Math.abs(res.x - (pos[0] + dx)) > 1e-6) vel[0] = 0;
        if (Math.abs(res.z - (pos[2] + dz)) > 1e-6) vel[2] = 0;
        pos[0] = res.x; pos[2] = res.z;
        if (res.stepped && res.feet > pos[1]) { pos[1] = res.feet; grounded = true; vel[1] = 0; }
      } else {
        pos[0] += dx; pos[2] += dz;
      }

      // ——— vertical: floor following / gravity / landing ———
      const floor = floorAt(pos[0], pos[2], pos[1]);
      if (grounded) {
        if (floor > pos[1] - 0.36 && floor <= pos[1] + 0.56) {   // step-up <= 0.55 m only (never snaps tall decks)
          pos[1] = floor; vel[1] = 0; grounded = true;
        } else if (floor < pos[1] - 0.36) {
          grounded = false; // walked off a ledge
          vel[1] = 0;
        }
      }
      if (!grounded) {
        airTime += dt;
        vel[1] -= CFG.gravity * dt;
        pos[1] += vel[1] * dt;
        if (floor > -900 && pos[1] <= floor) {
          const impact = -vel[1];
          pos[1] = floor; vel[1] = 0;
          grounded = true;
          if (impact > 1.2) G.events.emit('player:land', { speed: impact });
        }
      }

      // ——— water hazard: only over the actual sea (off land/jetty footprints and well below deck level) ———
      invuln = Math.max(0, invuln - dt);
      if (pos[1] < -0.8 && !onBaseFloor(pos[0], pos[2])) hazardWater();

      // ——— safe ground memory ———
      if (grounded && !dead && pos[1] > -0.05 && onBaseFloor(pos[0], pos[2]) && invuln <= 0.01) {
        safe[0] = pos[0]; safe[1] = pos[1]; safe[2] = pos[2];
      }

      // ——— footsteps ———
      const speed = Math.hypot(vel[0], vel[2]);
      if (grounded && speed > 1.1 && !dead) {
        footAcc += speed * dt;
        const stride = sprinting ? 2.45 : crouch ? 1.7 : 2.0;
        if (footAcc >= stride) {
          footAcc = 0;
          const surface = querySurface();
          const gd = GD();
          const puddle = !!(gd && gd.isPuddle && gd.isPuddle(pos[0], pos[2]));
          stepCount++;
          lastSurface = surface;
          G.events.emit('player:step', { surface, puddle, speed: +speed.toFixed(2) });
        }
      } else if (!grounded) {
        footAcc = Math.min(footAcc, 1.0);
      }

      // ——— camera bob phase ———
      const amp = grounded ? Math.min(1, speed / CFG.walkSpeed) * (crouch ? 0.7 : 1) : 0;
      bobK += (amp - bobK) * Math.min(1, dt * 8);
      bobT += dt * (5.2 + speed * 1.05);
    }

    // ——— recoil settle: after 0.3 s without firing, gently recover part of the sustained climb ———
    if (!dead && !paused && recoilRecover > 1e-5 && time - lastFireT > 0.3) {
      const rec = Math.min(recoilRecover, dt * 0.11);
      pitch = clampPitch(pitch - rec);
      recoilRecover -= rec;
      fireClimb = Math.max(0, fireClimb - rec);
    }

    // ——— regen (out of combat 4 s → +12 HP/s) ———
    if (!dead && !paused && hp < CFG.maxHp && time - lastDamageT > CFG.regenDelay) {
      hp = Math.min(CFG.maxHp, hp + CFG.regenRate * dt);
    }

    // ——— crouch blend & eye height ———
    const crouchTarget = !dead && !paused && inp && inp.crouch ? 1 : 0;
    crouchK += (crouchTarget - crouchK) * Math.min(1, dt * 12);
    eyeH = CFG.eyeHeight + (CFG.crouchHeight - CFG.eyeHeight) * crouchK;

    // ——— smoothed sprint blend for read-outs (Phase 11e: crisp collapse when the sprint is interrupted / released) ———
    sprintBlend += ((sprinting ? 1 : 0) - sprintBlend) * Math.min(1, dt * (sprinting ? 9 : 24));

    // ——— camera pose (render.applyCamera reads it; world fov zooms with weapon ADS) ———
    const speed = Math.hypot(vel[0], vel[2]);
    const bobY = Math.sin(bobT) * 0.014 * bobK * (1 - 0.6 * crouchK);
    const bobX = Math.cos(bobT * 0.5) * 0.008 * bobK;
    // subtle lateral roll from strafing input
    const strafe = inp && !paused ? inp.moveX : 0;
    roll += ((-strafe * 0.012) - roll) * Math.min(1, dt * 10);
    const eyeY = pos[1] + eyeH + bobY;
    eye[0] = pos[0] + bobX * Math.cos(yaw);
    eye[1] = eyeY;
    eye[2] = pos[2] - bobX * Math.sin(yaw);
    applyCamera();
    syncApi(speed);
  }

  function applyCamera() {
    const r = R();
    if (!r || typeof r.setPoseCamera !== 'function') return;
    const wMod = G.modules.weapon;
    const adsK = wMod && typeof wMod.ads === 'number' ? wMod.ads : 0;
    const fov = 74 - 18 * adsK; // sights zoom the world camera 74° → 56°
    r.setPoseCamera(eye, yaw, pitch, roll, fov);
  }

  function syncApi(speed) {
    api.yaw = yaw; api.pitch = pitch; api.roll = roll;
    api.hp = Math.round(hp * 100) / 100; api.dead = dead; api.grounded = grounded;
    api.crouch = Math.round(crouchK * 1000) / 1000; api.sprint = sprinting;
    api.speed = Math.round((speed || 0) * 100) / 100;
    api.eyeHeight = eyeH; api.sprintBlend = sprintBlend;
    api.sprintHold = sprintHoldT; api.sprintSuppressed = sprintSuppressed;
    api.eyeY = eye[1];
  }

  function getDebug() {
    return {
      pos: [+pos[0].toFixed(2), +pos[1].toFixed(2), +pos[2].toFixed(2)],
      eye: [+eye[0].toFixed(2), +eye[1].toFixed(2), +eye[2].toFixed(2)],
      vel: [+vel[0].toFixed(2), +vel[1].toFixed(2), +vel[2].toFixed(2)],
      yaw: +yaw.toFixed(3), pitch: +pitch.toFixed(3), roll: +roll.toFixed(4),
      grounded, crouch: +crouchK.toFixed(2), eyeH: +eyeH.toFixed(2),
      sprint: sprinting, sprintBlend: +sprintBlend.toFixed(3), sprintSuppressed, sprintHold: +sprintHoldT.toFixed(3),
      hp: +hp.toFixed(1), dead, safe: safe.slice(), steps: stepCount, lastSurface, invuln: +invuln.toFixed(2),
      fireClimb: +fireClimb.toFixed(4), recoilRecover: +recoilRecover.toFixed(4),
    };
  }

  reset();
  return api;
}
