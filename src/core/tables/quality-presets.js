// QUALITY_PRESETS — single source of truth for all render-quality knobs.
// Consumed by core/quality.js (selection), render/ (Phase 2), mats/ (bake sizes) and enemies/ground (rain density).
// Mirrors DESIGN.md §3.1. Changing one row updates the whole game safely.

export const QUALITY_ORDER = ['low', 'medium', 'high', 'ultra'];

export const QUALITY_PRESETS = Object.freeze({
  // Deterministic capture preset: fixed DPR 1, dynamic resolution off, fast eye adaptation.
  test: Object.freeze({
    scale: 1.0, pixelCap: 0, msaa: 0, shadowMap: 1024, bakedTex: 256, volSteps: 10,
    ao: true, planar: 0.5, motionBlur: false, rain: 0.4, adaptSnap: true, dynRes: false,
  }),
  low: Object.freeze({
    scale: 0.70, pixelCap: 1000000, msaa: 0, shadowMap: 2048, bakedTex: 512, volSteps: 12,
    ao: false, planar: 0, motionBlur: false, rain: 0.5, adaptSnap: false, dynRes: true,
  }),
  medium: Object.freeze({
    scale: 0.85, pixelCap: 1500000, msaa: 2, shadowMap: 2048, bakedTex: 1024, volSteps: 16,
    ao: true, planar: 0.5, motionBlur: false, rain: 0.8, adaptSnap: false, dynRes: true,
  }),
  high: Object.freeze({
    scale: 1.0, pixelCap: 2300000, msaa: 4, shadowMap: 4096, bakedTex: 1024, volSteps: 24,
    ao: true, planar: 0.5, motionBlur: true, rain: 1.0, adaptSnap: false, dynRes: true,
  }),
  ultra: Object.freeze({
    scale: 1.0, pixelCap: 3700000, msaa: 4, shadowMap: 4096, bakedTex: 2048, volSteps: 40,
    ao: true, planar: 1.0, motionBlur: true, rain: 1.0, adaptSnap: false, dynRes: true,
  }),
});

// Dynamic-resolution controller constants (implemented in Phase 2 render pipeline).
export const DYN_RES = Object.freeze({
  settleSec: 3.5,
  windowFrames: 45,
  dropMs: 21.5,
  raiseMs: 17.4,
  demoteMs: 26.0,
  demoteStreak: 2,
  minScale: 0.6,
  downStep: [0.1, 0.2],
  upDelayMaxSec: 60,
});
