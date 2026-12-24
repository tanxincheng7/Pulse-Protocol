// Deterministic seeded PRNG — mulberry32 (32-bit state, fast, good statistical quality).
// G.rng is the primary stream; use G.rngFor(label) for an independent per-subsystem stream so that
// adding a draw in one module never desyncs another module's sequence.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// FNV-1a 32-bit string hash — used to derive sub-stream seeds and audio variant seeds.
export function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// Child stream for a named subsystem, derived from the master seed.
export function rngFor(masterSeed, label) {
  return mulberry32(((masterSeed >>> 0) ^ hashString(String(label))) >>> 0);
}

// Small helpers for callers that hold a plain rng function.
export const randRange = (rng, a, b) => a + (b - a) * rng();
export const randInt = (rng, a, b) => a + Math.floor(rng() * (b - a + 1)); // inclusive
export const randPick = (rng, arr) => arr[Math.floor(rng() * arr.length) % arr.length];
export const randSign = (rng) => (rng() < 0.5 ? -1 : 1);
