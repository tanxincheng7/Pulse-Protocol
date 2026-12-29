// Shared context `G` — the single object passed into every module's create(G) factory.
// window.__G = G for harness inspection.

import { createEventBus } from './events.js';
import { mulberry32, hashString } from './prng.js';
import * as TABLES from './tables/index.js';

export const VERSION = '1.1.0';
export const PHASE = 1;

export function resolveSeed(flags) {
  if (flags.seedRaw === null || flags.seedRaw === undefined) return 4207;
  if (flags.seedIsNumeric) return flags.seedRaw >>> 0;
  return hashString(String(flags.seedRaw));
}

export function createG({ THREE, params, flags, quality, seed }) {
  const events = createEventBus();

  const G = {
    THREE,
    version: VERSION,
    phase: PHASE,
    params,
    flags,
    seed,
    events,

    // Primary deterministic stream (mulberry32). Modules should prefer rngFor(label) so their
    // draw sequences stay independent of one another.
    rng: mulberry32(seed),
    rngFor(label) { return mulberry32(((seed >>> 0) ^ hashString(String(label))) >>> 0); },

    time: { t: 0, dt: 0, frame: 0, real: 0, fps: 0, frameMs: 0 },
    quality,
    // Dynamic shot overrides (merged by window.__setShot). ?cam=/?wpose= seed the initial values.
    shot: { cam: null, fov: null, exposure: null, wpose: flags.wpose || null, fxage: null },

    tables: TABLES,

    modules: {},     // name -> instance returned by MODULES[name].create(G) (or its STUB)
    state: { game: 'boot', stage: 'boot', progress: 0 },
    gpu: null,
    fatal: null,

    reportError: null, // wired by core/telemetry.js
  };

  return G;
}
