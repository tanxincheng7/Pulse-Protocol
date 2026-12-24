// roofmap.js — Phase 11c (round 6): static 160×160 roof-height map (0.5 m / texel over x[-40,40], z[-30,50]).
// Each texel stores the top height (m) of any solid cover over that cell:
//   · the assembly-hall gable roof      · the S-1 substation deck slab (y = 3.2)
//   · the 6.5 m pipe skybridge deck     · EVERY container placement (all stacks, closed & pass-through, outer rows)
//   · the two yard silos
// 0 = open sky. Encoded in the R channel as round(h / ROOF_MAX_H * 255), linear-filtered.
// Sample uv = ((x + 40) / 80, (z + 30) / 80) — row 0 of the DataTexture is z = -30 (flipY = false).
// backdrop.js rain (VS + FS) and ground.js splashes (VS) use it to kill drops/splashes below any roof top and to
// soften rain brightness in the sheltered band just above roofs.

export const ROOF_TEX_SIZE = 160, ROOF_X0 = -40, ROOF_Z0 = -30, ROOF_CELL = 0.5, ROOF_MAX_H = 20;

/** Compute per-cell roof heights (Float32Array 160×160, metres, 0 = open). */
export function computeRoofHeights(placements) {
  const S = ROOF_TEX_SIZE, H = new Float32Array(S * S);
  const putRect = (x0, z0, x1, z1, h) => {
    const ix0 = Math.max(0, Math.ceil((x0 - ROOF_X0) / ROOF_CELL - 0.5));
    const ix1 = Math.min(S - 1, Math.floor((x1 - ROOF_X0) / ROOF_CELL - 0.5));
    const iz0 = Math.max(0, Math.ceil((z0 - ROOF_Z0) / ROOF_CELL - 0.5));
    const iz1 = Math.min(S - 1, Math.floor((z1 - ROOF_Z0) / ROOF_CELL - 0.5));
    for (let iz = iz0; iz <= iz1; iz++) for (let ix = ix0; ix <= ix1; ix++) { const i = iz * S + ix; if (h > H[i]) H[i] = h; }
  };
  // 1) assembly-hall gable roof (ridge z = −16, 0.25 slope, top skin ≈ 14.66 → 11.66 at the eaves)
  for (let iz = 0; iz < S; iz++) {
    const z = ROOF_Z0 + (iz + 0.5) * ROOF_CELL;
    if (z < -28.1 || z > -3.9) continue;
    const h = 14.66 - 0.25 * Math.abs(z + 16);
    for (let ix = 0; ix < S; ix++) {
      const x = ROOF_X0 + (ix + 0.5) * ROOF_CELL;
      if (x < 9.9 || x > 38.1) continue;
      const i = iz * S + ix; if (h > H[i]) H[i] = h;
    }
  }
  // 2) S-1 substation deck slab (top y = 3.2)
  putRect(-40, -30, -12, -6, 3.20);
  // 3) pipe skybridge solid deck slab (top 6.52; open truss/pipes above let rain through)
  putRect(-12.1, -9.35, 10.1, -5.3, 6.55);
  // 4) every container (20/40 ft, closed & pass-through, every stack tier) — footprint top = placement y + 2.59
  for (const pl of placements || []) {
    if (!pl || typeof pl.name !== 'string' || !pl.name.startsWith('container')) continue;
    const L = pl.name.startsWith('container40') ? 12.19 : 6.06, W = 2.44, Hc = 2.59;
    const vert = Math.abs(Math.sin(pl.rotY || 0)) > 0.7;
    const hx = (vert ? W : L) / 2, hz = (vert ? L : W) / 2;
    putRect(pl.x - hx, pl.z - hz, pl.x + hx, pl.z + hz, (pl.y || 0) + Hc);
  }
  // 5) two vertical yard silos (Ø4.4 m, vent top ≈ 9.0)
  for (const [tx, tz] of [[35.6, 11.2], [35.6, 17.0]]) {
    for (let iz = 0; iz < S; iz++) for (let ix = 0; ix < S; ix++) {
      const dx = ROOF_X0 + (ix + 0.5) * ROOF_CELL - tx, dz = ROOF_Z0 + (iz + 0.5) * ROOF_CELL - tz;
      if (dx * dx + dz * dz <= 2.25 * 2.25) { const i = iz * S + ix; if (H[i] < 9.0) H[i] = 9.0; }
    }
  }
  return H;
}

/** Build the RGBA8 DataTexture + CPU mirror from level placements. */
export function buildRoofHeightMap(T, placements) {
  const S = ROOF_TEX_SIZE, H = computeRoofHeights(placements);
  const data = new Uint8Array(S * S * 4);
  let covered = 0;
  for (let i = 0; i < S * S; i++) {
    const h = H[i];
    if (h > 0.02) {
      covered++;
      data[i * 4] = Math.max(1, Math.min(255, Math.round(h / ROOF_MAX_H * 255)));
      data[i * 4 + 3] = 255;
    }
  }
  const texture = new T.DataTexture(data, S, S, T.RGBAFormat, T.UnsignedByteType);
  texture.name = 'SL_RoofHeightMap';
  texture.minFilter = T.LinearFilter;
  texture.magFilter = T.LinearFilter;
  texture.wrapS = T.ClampToEdgeWrapping;
  texture.wrapT = T.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.colorSpace = T.NoColorSpace;
  texture.flipY = false;
  texture.needsUpdate = true;
  return { data, heights: H, texture, size: S, cell: ROOF_CELL, x0: ROOF_X0, z0: ROOF_Z0, maxH: ROOF_MAX_H, covered };
}

/** CPU mirror lookup (nearest texel): roof top height at world (x, z); 0 = open sky. */
export function roofHeightLookup(map, x, z) {
  if (!map || !map.data) return 0;
  const S = map.size;
  const ix = Math.floor((x - map.x0) / map.cell), iz = Math.floor((z - map.z0) / map.cell);
  if (ix < 0 || ix >= S || iz < 0 || iz >= S) return 0;
  const v = map.data[(iz * S + ix) * 4];
  return v === 0 ? 0 : (v / 255) * map.maxH;
}
