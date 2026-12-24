// ENEMY_TUNE — single-line global tuning for the AI director and the three mechanical enemy archetypes.
// All enemies are pure machines (no humanoids). Mirrors DESIGN.md §3.5.

export const ENEMY_TUNE = Object.freeze({
  director: Object.freeze({
    maxTokens: 2,            // concurrent firing tokens in normal waves
    maxTokensCrowd: 3,       // concurrent tokens in crowded waves / extraction / endless
    tokenGap: 1.25,          // seconds between token grants
    tokenHoldMax: 3.0,       // max seconds a token may be held before firing
    poolAir: 10, poolGround: 8, poolWreck: 5, maxBolts: 32,
    sightRange: 45, sightConeDeg: 200, loseSightSec: 4.0, hearRadius: 45,
    spawnMinDist: 18, spawnCooldownSec: 2.5, spawnLosBonus: 2.5,
    alertShareSec: 3.0, waveGapSec: [10, 14],
    maxAliveTotal: 12,
  }),

  wasp: Object.freeze({
    label: '黄蜂 Wasp 四旋翼无人机',
    hp: 55, weakMul: 2.5,
    accel: 14, maxSpeed: 7.5, cruiseSpeed: 5.0, drag: 2.2, tiltMaxDeg: 28,
    hoverHeight: [4.5, 7.5], orbitRadius: 12, orbitSpeed: 0.35, preferredRange: 18, minRange: 8,
    fireBurst: 3, burstGapSec: 0.14, fireIntervalSec: 2.6, telegraphSec: 0.6,
    boltDamage: 7, boltSpeed: 38, boltSpreadDeg: 0.8,
    radius: 0.55, weakRadius: 0.16, height: 0.38, mass: 12, score: 100,
    crashGravity: 9.8, gibSpeed: 1.6,
  }),

  hound: Object.freeze({
    label: '猎犬 Hound 四足巡检机械犬',
    hp: 140, weakMul: 2.0,
    walkSpeed: 3.6, runSpeed: 6.4, sprintSpeed: 8.6, turnRateDeg: 220, accel: 10,
    bodyHeight: 0.78, strideLength: 0.62, stepPeriodRun: 0.34,
    lungeRange: 3.4, lungeSpeed: 10.5, biteDamage: 18, biteCooldownSec: 1.1, telegraphSec: 0.45,
    rangedBurst: 4, rangedGapSec: 0.12, rangedIntervalSec: 3.2, rangedRange: 26, rangedDamage: 5, rangedSpreadDeg: 1.6,
    radius: 0.55, bodyLen: 1.35, weakRadius: 0.18, mass: 90, score: 150, wreckLifeSec: 25,
  }),

  sentry: Object.freeze({
    label: '哨塔 Sentry 自动防卫塔',
    hp: 280, weakMul: 2.2,
    yawRateDeg: 75, pitchLimitDeg: [-25, 40], engageRange: 34, telegraphSec: 0.9,
    burst: 5, burstGapSec: 0.11, burstIntervalSec: 2.4,
    boltDamage: 8, boltSpeed: 42, boltSpreadDeg: 0.5,
    radius: 0.6, weakRadius: 0.2, height: 1.6, score: 200, static: true,
  }),

  scaling: Object.freeze({
    roamWaveScale: [1.0, 1.15, 1.3], // wave budget multiplier after 0 / 1 / 2 nodes severed
    endless: Object.freeze({ baseBudget: 6, perWave: 0.85, maxBudget: 26, waveGapSec: 8, hpScalePerTenWaves: 0.12, tokens: [2, 3] }),
  }),
});
