// Module registry — every module directory's entry point is wired here (static imports → single-file friendly).
// Contract: each module exports `create(G)` (required), and optionally `showcase(G, instance)`, `implemented`, `phase`.
// Unimplemented modules currently return their 3-in-1 STUB from create(G).

import * as render from '../render/index.js';
import * as mats from '../mats/index.js';
import * as physics from '../world/physics.js';
import * as props from '../world/props.js';
import * as level from '../world/level.js';
import * as backdrop from '../world/backdrop.js';
import * as ground from '../world/ground.js';
import * as fx from '../vfx/index.js';
import * as audio from '../audio/index.js';
import * as input from './input.js';
import * as player from './player.js';
import * as combat from './combat.js';
import * as weapon from '../weapon/index.js';
import * as enemies from '../enemies/index.js';
import * as hud from '../ui/index.js';
import * as game from './game.js';

export const MODULES = Object.freeze({
  render, mats, physics, props, level, backdrop, ground, fx, audio, input, player, combat, weapon, enemies, hud, game,
});

// Critical modules: a create(G) failure is fatal (no stub fallback). Everything else falls back to STUBS[name].
export const CRITICAL = Object.freeze(['render']);

// ?show=<mod> supported modules (architecture-and-harness.md §4).
export const SHOW_SUPPORTED = Object.freeze(['render', 'mats', 'props', 'ground', 'backdrop', 'level', 'fx', 'weapon', 'enemies']);

// Main-loop update order (modules not listed / missing update() are skipped). render.update/render.render runs last.
export const UPDATE_ORDER = Object.freeze([
  'input', 'player', 'combat', 'weapon', 'enemies', 'fx', 'game',
  'level', 'backdrop', 'ground', 'props', 'mats', 'audio', 'hud',
]);
