// cull.js — Phase 11b (round 5): shared rain / ground-splash occlusion volumes.
//   [0] shed shell (FLOW_CONFIG.world.shed.interiorBox — dry hall + attic/roof)
//   [1..n] every pass-through container (container20_open / container40_open): the whole box footprint from the ground
//          to just under the roof skin, so rain streaks AND splash particles never appear inside the tunnel
//   [n+1] S-1 substation deck undercroft: slab underside y = 2.9 (slab is 2.9..3.2; the deck top y = 3.2 stays rainy)
// Used by backdrop.js (18000 rain streaks: vertex + fragment cull) and ground.js (480 splash sprites: vertex cull).
// This module has no side effects; placements come from world/level.js.

import { FLOW_CONFIG } from '../core/tables/flow-config.js';

export const CULL_MAX = 8;

export function computeRainCullBoxes(placements) {
  const shed = FLOW_CONFIG.world.shed.interiorBox;
  const out = [{ tag: 'shed', min: shed.min.slice(), max: shed.max.slice() }];
  if (Array.isArray(placements) && placements.length) {
    for (const pl of placements) {
      if (!pl || typeof pl.name !== 'string' || !pl.name.endsWith('_open')) continue;
      const Lc = pl.name.startsWith('container40') ? 12.19 : 6.06, Wc = 2.44, Hc = 2.59;
      const vertical = Math.abs(Math.sin(pl.rotY || 0)) > 0.7;
      const hx = (vertical ? Wc : Lc) / 2, hz = (vertical ? Lc : Wc) / 2;
      out.push({
        tag: 'open:' + pl.name,
        min: [+(pl.x - hx).toFixed(3), 0, +(pl.z - hz).toFixed(3)],
        max: [+(pl.x + hx).toFixed(3), +(Hc - 0.02).toFixed(3), +(pl.z + hz).toFixed(3)],
      });
    }
    // S-1 elevated substation deck undercroft: everything below the slab underside (2.9 m) is sheltered.
    out.push({ tag: 'deck_under', min: [-40, 0, -30], max: [-12, 2.9, -6] });
  }
  return out.slice(0, CULL_MAX);
}

/** Upload up to CULL_MAX boxes into parallel vec3 uniform arrays; unused slots become empty sentinels. */
export function applyCullUniforms(uMin, uMax, countU, boxes) {
  const n = Math.min(boxes.length, CULL_MAX);
  for (let i = 0; i < CULL_MAX; i++) {
    const b = i < n ? boxes[i] : null;
    if (b) { uMin[i].set(b.min[0], b.min[1], b.min[2]); uMax[i].set(b.max[0], b.max[1], b.max[2]); }
    else { uMin[i].set(1e6, 1e6, 1e6); uMax[i].set(-1e6, -1e6, -1e6); }
  }
  if (countU) countU.value = n;
  return n;
}

/** CPU mirror of the shader cull test (audit): true when (x,y,z) lies inside any active box. */
export function pointInCullBoxes(boxes, x, y, z, pad = 0) {
  for (const b of boxes) {
    if (x > b.min[0] - pad && x < b.max[0] + pad && y > b.min[1] - pad && y < b.max[1] + pad && z > b.min[2] - pad && z < b.max[2] + pad) return true;
  }
  return false;
}
