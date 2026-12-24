// 3-in-1 STUBS — every non-critical module's no-op implementation.
// One object serves three roles (architecture-and-harness.md §2):
//   1. Crash isolation  — boot falls back to STUBS[name](G) if create(G) throws.
//   2. Parallel contract — the method surface each real module must implement.
//   3. Test doubles     — ?show=<mod> mounts unrelated modules as stubs on the clean test pad.

const noop = () => {};

export const STUBS = Object.freeze({
  mats: () => ({
    stub: true, update: noop, get: () => null, has: () => false, dispose: noop,
  }),

  physics: () => ({
    stub: true, build: noop, update: noop,
    colliders: [], raycast: () => null,
    moveCapsule: (pos) => pos,
  }),

  props: () => ({ stub: true, update: noop }),

  level: () => ({
    stub: true, update: noop,
    colliders: [], interiorBoxes: [],
    playerStart: { pos: [8, 0, 44], yaw: 0 },
    extraction: null,
  }),

  backdrop: () => ({ stub: true, update: noop }),

  ground: () => ({
    stub: true, update: noop,
    wetnessAt: () => 0.5, isPuddle: () => false,
  }),

  fx: () => ({
    stub: true, update: noop, clear: noop,
    muzzleFlash: noop, tracer: noop, impact: noop, explosion: noop, shell: noop, decal: noop,
  }),

  audio: () => ({
    stub: true, update: noop, resume: noop, play: noop,
    loop: () => ({ setPos: noop, setGain: noop, setPitch: noop, stop: noop }),
    setIntensity: noop, setInterior: noop, setVolume: noop, setPaused: noop,
    selfTest: async () => ({ stub: true, nanCount: 0, clipCount: 0, peak: 0, rms: [] }),
  }),

  weapon: () => ({
    stub: true, update: noop, reset: noop, setVisible: noop, triggerPose: noop, setWetness: noop,
    ammo: 30, magSize: 30, reserve: 120, state: 'idle', ads: 0, spread: 0.01,
  }),

  enemies: () => ({
    stub: true, list: [], update: noop,
    spawn: () => null, raycast: () => null, aliveCount: () => 0, clear: noop, alert: noop,
  }),

  hud: () => ({
    stub: true, update: noop, show: noop, setObjective: noop, message: noop, hitmarker: noop,
  }),

  input: () => ({
    stub: true, update: noop, dispose: noop,
    state: {
      forward: 0, right: 0, jump: false, crouch: false, sprint: false,
      fire: false, ads: false, reload: false, melee: false, interact: false,
      lookX: 0, lookY: 0,
    },
  }),

  player: () => ({
    stub: true, update: noop, reset: noop,
    pos: [8, 1.7, 44], yaw: 0, pitch: 0, hp: 100, dead: false,
  }),

  combat: () => ({ stub: true, update: noop }),

  game: () => ({ stub: true, update: noop, reset: noop, state: 'stub' }),
});

export const STUB_NAMES = Object.freeze(Object.keys(STUBS));
