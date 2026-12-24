// physics.js — Phase 4: static AABB collision, stair ramp height field, capsule resolve helpers, raycast,
// and the layered 2D nav grid (ground layer y=0 + substation deck layer y=3.2, linked by stair edges).
// Built from the colliders / ramps / navInfo published by world/level.js.

export const implemented = true;
export const phase = 4;

const CELL = 0.5;
const NAV_X0 = -40, NAV_Z0 = -30;
const NAV_COLS = 160, NAV_ROWS = 160; // x -40..40, z -30..50 (includes the south jetty)
const AGENT_R = 0.35;
const AGENT_H = 1.7;
const STEP_UP = 0.55;   // max single-frame step-up (never snaps 3.2 m decks from ground)
// Phase 10: static cantilevered boarding step at the jetty south gap (rect + top y=0). Never bobs with the skiff.
export const BOARDING = Object.freeze({ x0: 6.55, x1: 9.45, z0: 50.0, z1: 51.3, y: 0 });
// Wall-only / moving support exclusions: these colliders may block the capsule horizontally but NEVER own the floor height.
const NO_SUPPORT_TAG = new Set(['boarding_stop', 'roof_stop', 'skiff', 'boat', 'extraction_skiff']);

export function create(G) {
  const T = G.THREE;

  let colliders = [];   // [{minx,miny,minz,maxx,maxy,maxz,tag,surface}]
  let ramps = [];       // [{x0,z0,x1,z1,h0,h1,halfW}]  height field strips (stairs)
  let nav = null;       // { walk:[Uint8Array, Uint8Array], stairEdges:[{a:{layer,x,z}, b:{layer,x,z}}], meta }
  let built = false;
  // Phase 9 precise bullet world: a static BVH over the REAL rendered world triangles (collected by level.js before
  // mergeStatic) + analytic ground/jetty/sea planes. Coarse player colliders never decide a bullet hit.
  let bvh = null;
  const rayStack = new Int32Array(160);

  // ————————————————————————————————————————————————————————————
  // Phase 11d: 4 m × 4 m static spatial hash over the colliders.
  // blockedBy / supportHeight / footingAt / raycast / colliderTagAt / clearanceViolations only touch the colliders
  // registered in the cells they overlap instead of sweeping all ~640 boxes on every call.
  // NOTE: queryGrid()/queryRay() return one shared scratch array — never nest two queries inside one loop.
  // ————————————————————————————————————————————————————————————
  const GRID = 4;
  let grid = null;
  function buildGrid() {
    let mnx = Infinity, mnz = Infinity, mxx = -Infinity, mxz = -Infinity;
    for (const c of colliders) { if (c.minx < mnx) mnx = c.minx; if (c.maxx > mxx) mxx = c.maxx; if (c.minz < mnz) mnz = c.minz; if (c.maxz > mxz) mxz = c.maxz; }
    if (!Number.isFinite(mnx)) { mnx = -8; mnz = -8; mxx = 8; mxz = 8; }
    const x0 = Math.floor(mnx / GRID) * GRID - GRID, z0 = Math.floor(mnz / GRID) * GRID - GRID;
    const cols = Math.max(1, Math.ceil((mxx + GRID - x0) / GRID)), rows = Math.max(1, Math.ceil((mxz + GRID - z0) / GRID));
    const cells = new Array(cols * rows);
    for (let i = 0; i < colliders.length; i++) {
      const c = colliders[i];
      const ix0 = Math.max(0, Math.floor((c.minx - x0) / GRID)), ix1 = Math.min(cols - 1, Math.floor((c.maxx - x0) / GRID));
      const iz0 = Math.max(0, Math.floor((c.minz - z0) / GRID)), iz1 = Math.min(rows - 1, Math.floor((c.maxz - z0) / GRID));
      for (let iz = iz0; iz <= iz1; iz++) for (let ix = ix0; ix <= ix1; ix++) { const k = iz * cols + ix; (cells[k] || (cells[k] = [])).push(i); }
    }
    grid = { cols, rows, x0, z0, cells, stamp: new Int32Array(colliders.length), qid: 0, cand: [], queries: 0, lastCandidates: 0 };
  }
  /** Colliders whose grid cells overlap the XZ rectangle [minx,maxx]×[minz,maxz] (deduplicated, shared scratch array). */
  function queryGrid(minx, minz, maxx, maxz) {
    const g = grid; if (!g) return null;
    const cand = g.cand; cand.length = 0;
    const { cols, rows, x0, z0, cells, stamp } = g;
    let ix0 = Math.floor((minx - x0) / GRID), ix1 = Math.floor((maxx - x0) / GRID);
    let iz0 = Math.floor((minz - z0) / GRID), iz1 = Math.floor((maxz - z0) / GRID);
    if (ix1 < 0 || iz1 < 0 || ix0 >= cols || iz0 >= rows) { g.lastCandidates = 0; return cand; }
    if (ix0 < 0) ix0 = 0; if (iz0 < 0) iz0 = 0; if (ix1 >= cols) ix1 = cols - 1; if (iz1 >= rows) iz1 = rows - 1;
    g.qid++; if (g.qid >= 0x3fffffff) { g.qid = 1; stamp.fill(0); }
    const qid = g.qid;
    for (let iz = iz0; iz <= iz1; iz++) {
      const row = iz * cols;
      for (let ix = ix0; ix <= ix1; ix++) {
        const arr = cells[row + ix]; if (!arr) continue;
        for (let k = 0; k < arr.length; k++) { const ci = arr[k]; if (stamp[ci] !== qid) { stamp[ci] = qid; cand.push(ci); } }
      }
    }
    g.queries++; g.lastCandidates = cand.length;
    return cand;
  }
  /** Grid cells crossed by the XZ projection of a ray segment origin → origin + dir·maxDist (shared scratch array). */
  function queryRay(ox, oz, dx, dz, maxDist) {
    const g = grid; if (!g) return null;
    const cand = g.cand; cand.length = 0;
    const { cols, rows, x0, z0, cells, stamp } = g;
    g.qid++; if (g.qid >= 0x3fffffff) { g.qid = 1; stamp.fill(0); }
    const qid = g.qid;
    const addCell = (ix, iz) => {
      if (ix < 0 || iz < 0 || ix >= cols || iz >= rows) return;
      const arr = cells[iz * cols + ix]; if (!arr) return;
      for (let k = 0; k < arr.length; k++) { const ci = arr[k]; if (stamp[ci] !== qid) { stamp[ci] = qid; cand.push(ci); } }
    };
    let ix = Math.floor((ox - x0) / GRID), iz = Math.floor((oz - z0) / GRID);
    addCell(ix, iz);
    const adx = Math.abs(dx), adz = Math.abs(dz);
    if (adx > 1e-9 || adz > 1e-9) {
      const stepX = dx > 0 ? 1 : -1, stepZ = dz > 0 ? 1 : -1;
      let tMaxX = adx > 1e-9 ? ((dx > 0 ? (x0 + (ix + 1) * GRID) : (x0 + ix * GRID)) - ox) / dx : Infinity;
      let tMaxZ = adz > 1e-9 ? ((dz > 0 ? (z0 + (iz + 1) * GRID) : (z0 + iz * GRID)) - oz) / dz : Infinity;
      const tDX = adx > 1e-9 ? GRID / adx : Infinity, tDZ = adz > 1e-9 ? GRID / adz : Infinity;
      for (let n = 0; n < 512; n++) {
        if (tMaxX < tMaxZ) { if (tMaxX > maxDist) break; ix += stepX; tMaxX += tDX; } else { if (tMaxZ > maxDist) break; iz += stepZ; tMaxZ += tDZ; }
        if (ix < 0 || iz < 0 || ix >= cols || iz >= rows) continue; // outside the collider hull → no cells there
        addCell(ix, iz);
      }
    }
    g.queries++; g.lastCandidates = cand.length;
    return cand;
  }
  function gridStats() {
    if (!grid) return { grid: GRID, cols: 0, rows: 0, cells: 0, filledCells: 0, colliders: colliders.length, avgPerCell: 0, queries: 0, lastCandidates: 0 };
    let filled = 0, sum = 0;
    for (const a of grid.cells) if (a) { filled++; sum += a.length; }
    return { grid: GRID, cols: grid.cols, rows: grid.rows, cells: grid.cols * grid.rows, filledCells: filled, colliders: colliders.length, avgPerCell: +(sum / Math.max(1, filled)).toFixed(1), queries: grid.queries, lastCandidates: grid.lastCandidates };
  }

  // ————————————————————————————————————————————————————————————
  // build: pull colliders / ramps / nav metadata from level and construct the nav grid
  // ————————————————————————————————————————————————————————————
  function build() {
    const lvl = G.modules.level;
    const raw = (lvl && lvl.colliders) || [];
    colliders = raw.map((c) => ({
      minx: c.min[0], miny: c.min[1], minz: c.min[2],
      maxx: c.max[0], maxy: c.max[1], maxz: c.max[2],
      tag: c.tag || 'prop', surface: c.surface || 'concrete',
    }));
    ramps = (lvl && lvl.ramps) || [];
    buildGrid();
    const meta = (lvl && lvl.navInfo) || null;
    nav = buildNav(meta);
    buildBvh(lvl && lvl.bulletTris);
    built = true;
    return { colliders: colliders.length, ramps: ramps.length, bvhTris: bvh ? bvh.tris : 0 };
  }

  function buildNav(meta) {
    const N = NAV_COLS * NAV_ROWS;
    const walk = [new Uint8Array(N), new Uint8Array(N)];
    // precompute inflated collider lists for the two agent bands
    const bandL0 = colliders.filter((c) => c.miny < AGENT_H - 0.05 && c.maxy > 0.3);
    const bandL1 = colliders.filter((c) => c.miny < 3.2 + AGENT_H - 0.05 && c.maxy > 3.2 + 0.3);
    const deck = meta && meta.deck;
    const inRect = (x, z, r) => x > r.x0 + 0.05 && x < r.x1 - 0.05 && z > r.z0 + 0.05 && z < r.z1 - 0.05;
    const groundBounds = meta && meta.groundBounds; // { land:{x0,x1,z0,z1}, jetty:{x0,x1,z0,z1} }
    const jetty = meta && meta.jetty;
    const land = meta && meta.land;
    for (let iz = 0; iz < NAV_ROWS; iz++) {
      const cz = NAV_Z0 + (iz + 0.5) * CELL;
      for (let ix = 0; ix < NAV_COLS; ix++) {
        const cx = NAV_X0 + (ix + 0.5) * CELL;
        const idx = iz * NAV_COLS + ix;
        // ——— layer 0 (ground y=0) ———
        let ok0 = false;
        if (land && inRect(cx, cz, land)) ok0 = true;
        else if (jetty && cx > jetty.x0 + 0.05 && cx < jetty.x1 - 0.05 && cz > jetty.z0 + 0.05 && cz < jetty.z1 - 0.05) ok0 = true;
        else if (!land && !jetty) ok0 = cz < 50 && cz > -30 && Math.abs(cx) < 40; // fallback: whole pad
        if (ok0) {
          for (const c of bandL0) {
            if (cx > c.minx - AGENT_R && cx < c.maxx + AGENT_R && cz > c.minz - AGENT_R && cz < c.maxz + AGENT_R) { ok0 = false; break; }
          }
        }
        walk[0][idx] = ok0 ? 1 : 0;
        // ——— layer 1 (deck y=3.2) ———
        let ok1 = false;
        if (deck && cx > deck.x0 + 0.05 && cx < deck.x1 - 0.05 && cz > deck.z0 + 0.05 && cz < deck.z1 - 0.05) {
          ok1 = true;
          for (const c of bandL1) {
            if (cx > c.minx - AGENT_R && cx < c.maxx + AGENT_R && cz > c.minz - AGENT_R && cz < c.maxz + AGENT_R) { ok1 = false; break; }
          }
          // deck slab support cut-outs at stair landings are walkable on layer 1 (the landing surface is the ramp top)
        }
        walk[1][idx] = ok1 ? 1 : 0;
      }
    }
    return { walk, stairEdges: (meta && meta.stairEdges) || [], meta };
  }

  // ————————————————————————————————————————————————————————————
  // nav helpers
  // ————————————————————————————————————————————————————————————
  function cellIndex(x, z) {
    const ix = Math.floor((x - NAV_X0) / CELL);
    const iz = Math.floor((z - NAV_Z0) / CELL);
    if (ix < 0 || ix >= NAV_COLS || iz < 0 || iz >= NAV_ROWS) return -1;
    return iz * NAV_COLS + ix;
  }
  function cellCenter(idx) {
    const ix = idx % NAV_COLS, iz = Math.floor(idx / NAV_COLS);
    return [NAV_X0 + (ix + 0.5) * CELL, NAV_Z0 + (iz + 0.5) * CELL];
  }
  function layerForY(y) { return y > 1.6 ? 1 : 0; }

  /** nearest walkable cell in a given layer within maxRing cells; returns {layer, idx, x, z} or null */
  function nearestWalkable(layer, x, z, maxRing = 6) {
    if (!nav) return null;
    const g = nav.walk[layer];
    const ix0 = Math.floor((x - NAV_X0) / CELL), iz0 = Math.floor((z - NAV_Z0) / CELL);
    let best = null, bestD = 1e9;
    for (let dz = -maxRing; dz <= maxRing; dz++) {
      for (let dx = -maxRing; dx <= maxRing; dx++) {
        const ix = ix0 + dx, iz = iz0 + dz;
        if (ix < 0 || ix >= NAV_COLS || iz < 0 || iz >= NAV_ROWS) continue;
        const idx = iz * NAV_COLS + ix;
        if (!g[idx]) continue;
        const d = dx * dx + dz * dz;
        if (d < bestD) { bestD = d; best = { layer, idx, x: NAV_X0 + (ix + 0.5) * CELL, z: NAV_Z0 + (iz + 0.5) * CELL }; }
      }
    }
    return best;
  }

  /** BFS over the layered nav grid (4-neighbours + stair edges). Returns { reachable, hops, steps, from, to }. */
  function findNavPath(from, to) {
    if (!nav) return { reachable: false, reason: 'not built' };
    const start = nearestWalkable(layerForY(from[1]), from[0], from[2]);
    const goalLayer = layerForY(to[1]);
    const goalCell = cellIndex(to[0], to[2]);
    const goal = nearestWalkable(goalLayer, to[0], to[2]);
    if (!start || !goal) return { reachable: false, reason: 'no walkable cell near endpoint', start, goal };
    const N = NAV_COLS * NAV_ROWS;
    const visited = new Uint8Array(N * 2);
    const parent = new Int32Array(N * 2).fill(-1);
    const queue = new Int32Array(N * 2);
    let qh = 0, qt = 0;
    const sNode = start.layer * N + start.idx;
    const gNode = goal.layer * N + goal.idx;
    visited[sNode] = 1; queue[qt++] = sNode;
    // stair teleport edges mapping (cell -> [other nodes])
    const edgeMap = new Map();
    for (const e of nav.stairEdges) {
      const ia = cellIndex(e.a.x, e.a.z), ib = cellIndex(e.b.x, e.b.z);
      if (ia < 0 || ib < 0) continue;
      const na = e.a.layer * N + ia, nb = e.b.layer * N + ib;
      if (!edgeMap.has(na)) edgeMap.set(na, []);
      if (!edgeMap.has(nb)) edgeMap.set(nb, []);
      edgeMap.get(na).push(nb);
      edgeMap.get(nb).push(na);
    }
    const nbrs = [-1, 1, -NAV_COLS, NAV_COLS];
    let expanded = 0;
    while (qh < qt) {
      const node = queue[qh++];
      if (node === gNode) {
        // path length in hops + waypoint list (cell centres, start → goal) for AI steering
        let hops = 0, cur = node;
        const nodes = [node];
        while (parent[cur] !== -1) { cur = parent[cur]; hops++; nodes.push(cur); }
        nodes.reverse();
        const path = nodes.map((nd) => {
          const layer = nd >= N ? 1 : 0; const idx = nd - layer * N;
          const ix = idx % NAV_COLS, iz = Math.floor(idx / NAV_COLS);
          return { x: NAV_X0 + (ix + 0.5) * CELL, z: NAV_Z0 + (iz + 0.5) * CELL, layer };
        });
        return { reachable: true, hops, expanded, start, goal, path };
      }
      expanded++;
      const layer = node >= N ? 1 : 0;
      const idx = node - layer * N;
      const g = nav.walk[layer];
      const ix = idx % NAV_COLS, iz = Math.floor(idx / NAV_COLS);
      for (let k = 0; k < 4; k++) {
        const nIdx = idx + nbrs[k];
        if (nbrs[k] === -1 && ix === 0) continue;
        if (nbrs[k] === 1 && ix === NAV_COLS - 1) continue;
        if (nIdx < 0 || nIdx >= N) continue;
        if (!g[nIdx]) continue;
        const nNode = layer * N + nIdx;
        if (visited[nNode]) continue;
        visited[nNode] = 1; parent[nNode] = node; queue[qt++] = nNode;
      }
      const extra = edgeMap.get(node);
      if (extra) {
        for (const nNode of extra) {
          if (visited[nNode]) continue;
          visited[nNode] = 1; parent[nNode] = node; queue[qt++] = nNode;
        }
      }
    }
    return { reachable: false, expanded, start, goal };
  }

  /** Audit helper: colliders intersecting the vertical band of a standing agent at (cx, cy, cz). */
  function clearanceViolations(cx, cy, cz, radius, ignoreTag = null) {
    const out = [];
    const cand = queryGrid(cx - radius, cz - radius, cx + radius, cz + radius);
    const n = cand ? cand.length : colliders.length;
    for (let ci = 0; ci < n; ci++) {
      const c = cand ? colliders[cand[ci]] : colliders[ci];
      if (ignoreTag && c.tag === ignoreTag) continue;
      if (c.maxy <= cy + 0.3 || c.miny >= cy + AGENT_H) continue;
      // horizontal distance from circle centre to AABB
      const dx = Math.max(c.minx - cx, 0, cx - c.maxx);
      const dz = Math.max(c.minz - cz, 0, cz - c.maxz);
      const d = Math.hypot(dx, dz);
      if (d < radius) out.push({ tag: c.tag, dist: +d.toFixed(3), box: [c.minx, c.miny, c.minz, c.maxx, c.maxy, c.maxz] });
    }
    return out;
  }

  // ————————————————————————————————————————————————————————————
  // support height (ground 0, stair ramps, collider tops within step-up reach)
  // ————————————————————————————————————————————————————————————
  function rampHeightAt(r, x, z) {
    const dx = r.x1 - r.x0, dz = r.z1 - r.z0;
    const len = Math.hypot(dx, dz) || 1;
    const along = ((x - r.x0) * dx + (z - r.z0) * dz) / len;
    if (along < -0.15 || along > len + 0.15) return null;
    const perp = Math.abs((x - r.x0) * (-dz / len) + (z - r.z0) * (dx / len));
    if (perp > r.halfW + 0.12) return null;
    // Phase 10: every stair (stair_module A/B, tower flights, bridge & roof walkway) is a smooth continuous
    // inclined plane — visual treads stay crisp while the capsule never bounces on discrete boxes.
    const t = Math.min(1, Math.max(0, along / len));
    return r.h0 + (r.h1 - r.h0) * t;
  }

  /** Highest supporting surface below (or within stepUp of) feetY at (x, z). */
  function supportHeight(x, z, feetY, radius = 0.28, stepUp = STEP_UP) {
    let best = 0;
    const maxCand = feetY + stepUp;
    // ramps
    for (let ri = 0; ri < ramps.length; ri++) {
      const h = rampHeightAt(ramps[ri], x, z);
      if (h !== null && h <= maxCand && h > best) best = h;
    }
    // collider tops (static only; guard stops / bobbing boats never compete with the boarding height field) — grid query
    const cand = queryGrid(x - radius, z - radius, x + radius, z + radius);
    const n = cand ? cand.length : colliders.length;
    for (let ci = 0; ci < n; ci++) {
      const c = cand ? colliders[cand[ci]] : colliders[ci];
      if (c.dynamic || c.noSupport || NO_SUPPORT_TAG.has(c.tag)) continue;
      if (c.maxy > maxCand || c.maxy < best) continue;
      if (c.maxy < -0.2) continue;
      if (x > c.minx - radius && x < c.maxx + radius && z > c.minz - radius && z < c.maxz + radius) best = c.maxy;
    }
    return best;
  }

  /** Horizontal capsule resolve against colliders (step-up <= 0.55 m only, minimal-penetration push-out, no teleporting). */
  function resolveHorizontal(pos, dx, dz, feet, radius = AGENT_R, height = AGENT_H, stepUp = STEP_UP) {
    let x = pos[0], z = pos[2], f = feet;
    let stepped = false;
    const stepCap = Math.min(stepUp, STEP_UP);
    const CONTACT_EPS = 0.003; // resting contact must never self-block tangential motion along a wall
    const blockedBy = (tx, tz, tf) => {
      const cand = queryGrid(tx - radius, tz - radius, tx + radius, tz + radius);
      const n = cand ? cand.length : colliders.length;
      for (let ci = 0; ci < n; ci++) {
        const c = cand ? colliders[cand[ci]] : colliders[ci];
        if (c.maxy <= tf + stepCap + 0.02 || c.miny >= tf + height) continue;
        if (tx > c.minx - radius + CONTACT_EPS && tx < c.maxx + radius - CONTACT_EPS && tz > c.minz - radius + CONTACT_EPS && tz < c.maxz + radius - CONTACT_EPS) return c;
      }
      return null;
    };
    const tryStep = (tx, tz, tf) => {
      const sup = supportHeight(tx, tz, tf, radius * 0.7, stepCap);
      if (sup > tf + 0.02 && sup - tf <= stepCap + 1e-3 && !blockedBy(tx, tz, sup)) return sup;
      return null;
    };
    const tx0 = x + dx, tz0 = z + dz;
    if (!blockedBy(tx0, tz0, f)) { x = tx0; z = tz0; }
    else {
      const sf = tryStep(tx0, tz0, f);
      if (sf !== null) { x = tx0; z = tz0; f = sf; stepped = true; }
      else {
        for (const [ax, az] of [[dx, 0], [0, dz]]) {
          if (Math.abs(ax) < 1e-9 && Math.abs(az) < 1e-9) continue;
          const tx = x + ax, tz = z + az;
          const hit = blockedBy(tx, tz, f);
          if (!hit) { x = tx; z = tz; continue; }
          const sf2 = tryStep(tx, tz, f);
          if (sf2 !== null) { x = tx; z = tz; f = sf2; stepped = true; continue; }
          // push back to the contact plane only (never beyond where we started this frame)
          if (ax !== 0) {
            const push = ax > 0 ? (hit.minx - radius) - tx : (hit.maxx + radius) - tx;
            if (Math.abs(push) <= Math.abs(ax) + 0.02) x = tx + push;
          } else {
            const push = az > 0 ? (hit.minz - radius) - tz : (hit.maxz + radius) - tz;
            if (Math.abs(push) <= Math.abs(az) + 0.02) z = tz + push;
          }
        }
      }
    }
    // depenetrate if still overlapping (min-translation axis, <= 0.6 m per iteration)
    for (let it = 0; it < 3; it++) {
      const hit = blockedBy(x, z, f);
      if (!hit) break;
      const penL = (x + radius) - hit.minx, penR = hit.maxx - (x - radius);
      const penB = (z + radius) - hit.minz, penF = hit.maxz - (z - radius);
      const mx = Math.min(penL, penR), mz = Math.min(penB, penF);
      if (mx <= mz) { if (mx > 1e-4) x += (penL < penR ? -1 : 1) * Math.min(mx + 0.003, 0.6); }
      else if (mz > 1e-4) z += (penB < penF ? -1 : 1) * Math.min(mz + 0.003, 0.6);
      const sf3 = tryStep(x, z, f);
      if (sf3 !== null) { f = sf3; stepped = true; }
    }
    return { x, z, feet: f, stepped };
  }

  // ————————————————————————————————————————————————————————————
  // raycast (world space) against ground / sea / colliders. Returns { point, normal, dist, surface, tag }.
  // ————————————————————————————————————————————————————————————
  function raycast(origin, dir, maxDist = 200) {
    const ox = origin[0], oy = origin[1], oz = origin[2];
    const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    const dx = dir[0] / dl, dy = dir[1] / dl, dz = dir[2] / dl;
    let bestT = maxDist, bestN = null, bestSurf = null, bestTag = null;

    // ——— land top plane y=0 (x -40..40, z -30..24) + jetty deck (x 4..12, z 24..50) ———
    if (dy < -1e-6) {
      const tg = (0 - oy) / dy;
      if (tg > 0 && tg < bestT) {
        const px = ox + dx * tg, pz = oz + dz * tg;
        const onLand = px >= -40 && px <= 40 && pz >= -30 && pz <= 24;
        const onJetty = px >= 4 && px <= 12 && pz >= 24 && pz <= 50;
        if (onLand || onJetty) {
          let surf = onJetty ? 'metal' : 'ground';
          if (onLand) {
            const gr = G.modules.ground;
            if (gr && gr.isPuddle && gr.isPuddle(px, pz)) surf = 'puddle';
          }
          bestT = tg; bestN = [0, 1, 0]; bestSurf = surf; bestTag = onJetty ? 'jetty' : 'ground';
        }
      }
      // ——— sea plane y = -1.6 ———
      const ts = (-1.6 - oy) / dy;
      if (ts > 0 && ts < bestT) {
        bestT = ts; bestN = [0, 1, 0]; bestSurf = 'water'; bestTag = 'sea';
      }
    }
    // ——— AABB colliders (slab test) ———
    const invx = Math.abs(dx) > 1e-9 ? 1 / dx : 1e9;
    const invy = Math.abs(dy) > 1e-9 ? 1 / dy : 1e9;
    const invz = Math.abs(dz) > 1e-9 ? 1 / dz : 1e9;
    const rcand = queryRay(ox, oz, dx, dz, maxDist);
    const rn = rcand ? rcand.length : colliders.length;
    for (let ci = 0; ci < rn; ci++) {
      const c = rcand ? colliders[rcand[ci]] : colliders[ci];
      let tmin = 0, tmax = bestT;
      let nAxis = -1, nSign = 0;
      // x
      let t1 = (c.minx - ox) * invx, t2 = (c.maxx - ox) * invx;
      let sgn = -1;
      if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; sgn = 1; }
      if (t1 > tmin) { tmin = t1; nAxis = 0; nSign = sgn; }
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) continue;
      // y
      t1 = (c.miny - oy) * invy; t2 = (c.maxy - oy) * invy; sgn = -1;
      if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; sgn = 1; }
      if (t1 > tmin) { tmin = t1; nAxis = 1; nSign = sgn; }
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) continue;
      // z
      t1 = (c.minz - oz) * invz; t2 = (c.maxz - oz) * invz; sgn = -1;
      if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; sgn = 1; }
      if (t1 > tmin) { tmin = t1; nAxis = 2; nSign = sgn; }
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax || tmin <= 0 || tmin >= bestT) continue;
      const n = [0, 0, 0];
      if (nAxis >= 0) n[nAxis] = nSign;
      bestT = tmin; bestN = n; bestSurf = c.surface; bestTag = c.tag;
    }
    if (bestN === null) return null;
    return {
      point: [ox + dx * bestT, oy + dy * bestT, oz + dz * bestT],
      normal: bestN, dist: bestT, surface: bestSurf, tag: bestTag,
    };
  }

  // ————————————————————————————————————————————————————————————
  // Phase 9 bullet BVH (median-split AABB tree over real rendered triangles)
  // ————————————————————————————————————————————————————————————
  function buildBvh(data) {
    bvh = null;
    if (!data || !data.positions || !data.meta || !data.meta.length) return null;
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    const pos = data.positions, meta = data.meta, metas = data.metas || [];
    const n = meta.length;
    const order = new Int32Array(n);
    const cen = new Float32Array(n * 3);
    const tmin = new Float32Array(n * 3), tmax = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      order[i] = i;
      const o = i * 9, b = i * 3;
      const ax = pos[o], ay = pos[o + 1], az = pos[o + 2];
      const bx = pos[o + 3], by = pos[o + 4], bz = pos[o + 5];
      const cx = pos[o + 6], cy = pos[o + 7], cz = pos[o + 8];
      tmin[b] = Math.min(ax, bx, cx); tmax[b] = Math.max(ax, bx, cx);
      tmin[b + 1] = Math.min(ay, by, cy); tmax[b + 1] = Math.max(ay, by, cy);
      tmin[b + 2] = Math.min(az, bz, cz); tmax[b + 2] = Math.max(az, bz, cz);
      cen[b] = (tmin[b] + tmax[b]) * 0.5; cen[b + 1] = (tmin[b + 1] + tmax[b + 1]) * 0.5; cen[b + 2] = (tmin[b + 2] + tmax[b + 2]) * 0.5;
    }
    const bMin = [], bMax = [], nL = [], nR = [], nS = [], nC = [];
    const LEAF = 8;
    const buildNode = (start, end) => {
      const idx = bMin.length / 3;
      let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
      let cMnx = Infinity, cMny = Infinity, cMnz = Infinity, cMxx = -Infinity, cMxy = -Infinity, cMxz = -Infinity;
      for (let k = start; k < end; k++) {
        const t = order[k], b = t * 3;
        if (tmin[b] < mnx) mnx = tmin[b]; if (tmin[b + 1] < mny) mny = tmin[b + 1]; if (tmin[b + 2] < mnz) mnz = tmin[b + 2];
        if (tmax[b] > mxx) mxx = tmax[b]; if (tmax[b + 1] > mxy) mxy = tmax[b + 1]; if (tmax[b + 2] > mxz) mxz = tmax[b + 2];
        if (cen[b] < cMnx) cMnx = cen[b]; if (cen[b + 1] < cMny) cMny = cen[b + 1]; if (cen[b + 2] < cMnz) cMnz = cen[b + 2];
        if (cen[b] > cMxx) cMxx = cen[b]; if (cen[b + 1] > cMxy) cMxy = cen[b + 1]; if (cen[b + 2] > cMxz) cMxz = cen[b + 2];
      }
      bMin.push(mnx, mny, mnz); bMax.push(mxx, mxy, mxz);
      nL.push(-1); nR.push(-1);
      const cnt = end - start;
      if (cnt <= LEAF) { nS.push(start); nC.push(cnt); return idx; }
      nS.push(-1); nC.push(0);
      const ex = cMxx - cMnx, ey = cMxy - cMny, ez = cMxz - cMnz;
      let axis = 0; if (ey > ex && ey >= ez) axis = 1; else if (ez > ex && ez > ey) axis = 2;
      const split = axis === 0 ? (cMnx + cMxx) * 0.5 : axis === 1 ? (cMny + cMxy) * 0.5 : (cMnz + cMxz) * 0.5;
      let i = start, j = end - 1;
      while (i <= j) {
        while (i <= j && cen[order[i] * 3 + axis] < split) i++;
        while (i <= j && cen[order[j] * 3 + axis] >= split) j--;
        if (i < j) { const tt = order[i]; order[i] = order[j]; order[j] = tt; i++; j--; }
      }
      let mid = i;
      if (mid <= start || mid >= end) mid = (start + end) >> 1;
      const li = buildNode(start, mid), ri = buildNode(mid, end);
      nL[idx] = li; nR[idx] = ri;
      return idx;
    };
    buildNode(0, n);
    bvh = {
      pos, meta, metas, order,
      nMin: new Float32Array(bMin), nMax: new Float32Array(bMax),
      left: new Int32Array(nL), right: new Int32Array(nR),
      start: new Int32Array(nS), count: new Int32Array(nC),
      tris: n, nodes: bMin.length / 3, buildMs: +(performance.now() - t0).toFixed(1),
    };
    return bvh;
  }

  function rayBvh(ox, oy, oz, dx, dy, dz, maxT) {
    if (!bvh) return null;
    const { pos, nMin, nMax, left, right, start, count, order } = bvh;
    const ix = Math.abs(dx) > 1e-12 ? 1 / dx : (dx < 0 ? -1e12 : 1e12);
    const iy = Math.abs(dy) > 1e-12 ? 1 / dy : (dy < 0 ? -1e12 : 1e12);
    const iz = Math.abs(dz) > 1e-12 ? 1 / dz : (dz < 0 ? -1e12 : 1e12);
    let bestT = maxT, bestTri = -1;
    let sp = 0; rayStack[sp++] = 0;
    while (sp > 0) {
      const nd = rayStack[--sp], b = nd * 3;
      let t1 = (nMin[b] - ox) * ix, t2 = (nMax[b] - ox) * ix;
      if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; }
      let tn = t1, tf = t2;
      t1 = (nMin[b + 1] - oy) * iy; t2 = (nMax[b + 1] - oy) * iy;
      if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; }
      if (t1 > tn) tn = t1; if (t2 < tf) tf = t2;
      if (tn > tf) continue;
      t1 = (nMin[b + 2] - oz) * iz; t2 = (nMax[b + 2] - oz) * iz;
      if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; }
      if (t1 > tn) tn = t1; if (t2 < tf) tf = t2;
      if (tn > tf || tf < 1e-4 || tn > bestT) continue;
      const cnt = count[nd];
      if (cnt > 0) {
        const s = start[nd];
        for (let k = s; k < s + cnt; k++) {
          const tri = order[k], o = tri * 9;
          const ax = pos[o], ay = pos[o + 1], az = pos[o + 2];
          const e1x = pos[o + 3] - ax, e1y = pos[o + 4] - ay, e1z = pos[o + 5] - az;
          const e2x = pos[o + 6] - ax, e2y = pos[o + 7] - ay, e2z = pos[o + 8] - az;
          const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
          const det = e1x * px + e1y * py + e1z * pz;
          if (det > -1e-11 && det < 1e-11) continue;
          const inv = 1 / det;
          const tx = ox - ax, ty = oy - ay, tz = oz - az;
          const u = (tx * px + ty * py + tz * pz) * inv;
          if (u < -1e-6 || u > 1 + 1e-6) continue;
          const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
          const v = (dx * qx + dy * qy + dz * qz) * inv;
          if (v < -1e-6 || u + v > 1 + 1e-6) continue;
          const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
          if (t > 1e-4 && t < bestT) { bestT = t; bestTri = tri; }
        }
      } else {
        const l = left[nd], r = right[nd];
        if (l >= 0) rayStack[sp++] = l;
        if (r >= 0) rayStack[sp++] = r;
      }
    }
    if (bestTri < 0) return null;
    const o = bestTri * 9;
    const e1x = pos[o + 3] - pos[o], e1y = pos[o + 4] - pos[o + 1], e1z = pos[o + 5] - pos[o + 2];
    const e2x = pos[o + 6] - pos[o], e2y = pos[o + 7] - pos[o + 1], e2z = pos[o + 8] - pos[o + 2];
    let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
    if (nx * dx + ny * dy + nz * dz > 0) { nx = -nx; ny = -ny; nz = -nz; }
    return { t: bestT, normal: [nx, ny, nz], tri: bestTri };
  }

  function colliderTagAt(p) {
    let best = null, bestVol = Infinity;
    const cand = queryGrid(p[0] - 0.3, p[2] - 0.3, p[0] + 0.3, p[2] + 0.3);
    const n = cand ? cand.length : colliders.length;
    for (let ci = 0; ci < n; ci++) {
      const c = cand ? colliders[cand[ci]] : colliders[ci];
      const pad = 0.3;
      if (p[0] < c.minx - pad || p[0] > c.maxx + pad || p[1] < c.miny - pad || p[1] > c.maxy + pad || p[2] < c.minz - pad || p[2] > c.maxz + pad) continue;
      const vol = (c.maxx - c.minx) * (c.maxy - c.miny) * (c.maxz - c.minz);
      if (vol < bestVol) { bestVol = vol; best = c.tag; }
    }
    return best;
  }

  // ————————————————————————————————————————————————————————————
  // raycastBullet (world space): analytic ground / jetty / boarding platform / sea planes + real-triangle BVH.
  // Coarse collision boxes are ONLY used to recover a semantic tag when a triangle has none — never for hit/miss/dist.
  // ————————————————————————————————————————————————————————————
  function raycastBullet(origin, dir, maxDist = 200) {
    const ox = origin[0], oy = origin[1], oz = origin[2];
    const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    const dx = dir[0] / dl, dy = dir[1] / dl, dz = dir[2] / dl;
    let bestT = maxDist, bestN = null, bestSurf = null, bestTag = null;
    const take = (t, nx, ny, nz, surf, tag) => { if (t < bestT) { bestT = t; bestN = [nx, ny, nz]; bestSurf = surf; bestTag = tag; } };
    if (dy < -1e-6) {
      const tg = (0 - oy) / dy;
      if (tg > 0 && tg < bestT) {
        const px = ox + dx * tg, pz = oz + dz * tg;
        const onLand = px >= -40 && px <= 40 && pz >= -30 && pz <= 24;
        const onJetty = (px >= 4 && px <= 12 && pz >= 24 && pz <= 50) || (px >= 6.55 && px <= 9.45 && pz > 50 && pz <= 51.3);
        if (onLand || onJetty) {
          let surf = onJetty ? 'metal' : 'concrete';
          if (onLand) { const gr = G.modules.ground; if (gr && gr.isPuddle && gr.isPuddle(px, pz)) surf = 'puddle'; }
          take(tg, 0, 1, 0, surf, onJetty ? 'jetty' : 'ground');
        }
      }
      const ts = (-1.6 - oy) / dy;
      if (ts > 0 && ts < bestT) take(ts, 0, 1, 0, 'water', 'sea');
    }
    const hit = rayBvh(ox, oy, oz, dx, dy, dz, bestT);
    if (hit && hit.t < bestT) {
      const m = (bvh.metas[bvh.meta[hit.tri]]) || {};
      const point = [ox + dx * hit.t, oy + dy * hit.t, oz + dz * hit.t];
      bestT = hit.t; bestN = hit.normal; bestSurf = m.surface || 'metal'; bestTag = m.tag || colliderTagAt(point) || 'struct';
    }
    if (bestN === null) return null;
    return { point: [ox + dx * bestT, oy + dy * bestT, oz + dz * bestT], normal: bestN, dist: bestT, surface: bestSurf, tag: bestTag };
  }

  // ————————————————————————————————————————————————————————————
  // footing / walkability (ground planes, stair ramps incl. the new external tower, collider tops, deck layers)
  // ————————————————————————————————————————————————————————————
  /** Zero-allocation footing height (same predicate as footingAt().height; -999 = unsupported). Used by hot loops. */
  function footingHeight(x, z, feetY, radius = 0.28, stepUp = STEP_UP) {
    const maxCand = feetY + stepUp;
    let best = -Infinity, supported = false;
    for (let ri = 0; ri < ramps.length; ri++) {
      const h = rampHeightAt(ramps[ri], x, z);
      if (h !== null && h <= maxCand && h > best) { best = h; supported = true; }
    }
    const cand = queryGrid(x - radius, z - radius, x + radius, z + radius);
    const n = cand ? cand.length : colliders.length;
    for (let ci = 0; ci < n; ci++) {
      const c = cand ? colliders[cand[ci]] : colliders[ci];
      if (c.dynamic || c.noSupport || NO_SUPPORT_TAG.has(c.tag)) continue;
      if (c.maxy > maxCand || c.maxy <= best || c.maxy < -0.2) continue;
      if (x > c.minx - radius && x < c.maxx + radius && z > c.minz - radius && z < c.maxz + radius) { best = c.maxy; supported = true; }
    }
    const onBase = 0 <= maxCand && 0 > best && (
      (x >= -40 && x <= 40 && z >= -30 && z <= 24) ||
      (x >= 4 && x <= 12 && z >= 24 && z <= 50) ||
      (x >= 6.55 && x <= 9.45 && z > 50 && z <= 51.3));
    if (onBase) { best = 0; supported = true; }
    return supported ? best : -999;
  }
  function footingAt(x, z, feetY, radius = 0.28, stepUp = STEP_UP) {
    const h = footingHeight(x, z, feetY, radius, stepUp);
    return { supported: h > -900, height: h };
  }
  /** Phase 11d: lightweight grid-accelerated AABB occlusion sweep for AI (LOS, enemy bolts, spawn scoring).
   *  NO triangle BVH here — the precise raycastBullet() BVH stays reserved for real player bullets. */
  function raycastColliders(origin, dir, maxDist = 60, skipTags = null) {
    const ox = origin[0], oy = origin[1], oz = origin[2];
    const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    const dx = dir[0] / dl, dy = dir[1] / dl, dz = dir[2] / dl;
    const invx = Math.abs(dx) > 1e-9 ? 1 / dx : 1e9, invy = Math.abs(dy) > 1e-9 ? 1 / dy : 1e9, invz = Math.abs(dz) > 1e-9 ? 1 / dz : 1e9;
    let bestT = maxDist, hit = null, hitAxis = -1, hitSign = 0;
    const cand = queryRay(ox, oz, dx, dz, maxDist);
    const n = cand ? cand.length : colliders.length;
    for (let ci = 0; ci < n; ci++) {
      const c = cand ? colliders[cand[ci]] : colliders[ci];
      if (skipTags && skipTags.has(c.tag)) continue;
      let tmin = 0, tmax = bestT, nAxis = -1, nSign = 0;
      let t1 = (c.minx - ox) * invx, t2 = (c.maxx - ox) * invx, sg = -1; if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; sg = 1; } if (t1 > tmin) { tmin = t1; nAxis = 0; nSign = sg; } if (t2 < tmax) tmax = t2; if (tmin > tmax) continue;
      t1 = (c.miny - oy) * invy; t2 = (c.maxy - oy) * invy; sg = -1; if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; sg = 1; } if (t1 > tmin) { tmin = t1; nAxis = 1; nSign = sg; } if (t2 < tmax) tmax = t2; if (tmin > tmax) continue;
      t1 = (c.minz - oz) * invz; t2 = (c.maxz - oz) * invz; sg = -1; if (t1 > t2) { const tt = t1; t1 = t2; t2 = tt; sg = 1; } if (t1 > tmin) { tmin = t1; nAxis = 2; nSign = sg; } if (t2 < tmax) tmax = t2; if (tmin > tmax || tmin <= 0 || tmin >= bestT) continue;
      bestT = tmin; hit = c; hitAxis = nAxis; hitSign = nSign;
    }
    if (!hit) return null;
    const nn = [0, 0, 0]; if (hitAxis >= 0) nn[hitAxis] = hitSign;
    return { dist: bestT, tag: hit.tag, surface: hit.surface, normal: nn, point: [ox + dx * bestT, oy + dy * bestT, oz + dz * bestT] };
  }
  /** True when (x,z) at feet height yHint has a real supporting surface (land / deck y=3.2 / under-deck y=0 / ramps / platforms). */
  function isWalkableAt(x, z, yHint = 0) {
    if (x < -40.2 || x > 40.2 || z < -30.2 || z > 51.4) return false;
    const f = footingAt(x, z, yHint, 0.35, 0.55);
    return f.supported && f.height >= -0.15;
  }

  function update() { /* static world: nothing per-frame */ }

  function stats() {
    const g0 = nav ? nav.walk[0].reduce((a, b) => a + b, 0) : 0;
    const g1 = nav ? nav.walk[1].reduce((a, b) => a + b, 0) : 0;
    return {
      built, colliders: colliders.length, ramps: ramps.length, navWalkableGround: g0, navWalkableDeck: g1,
      bvhTris: bvh ? bvh.tris : 0, bvhNodes: bvh ? bvh.nodes : 0, bvhMs: bvh ? bvh.buildMs : 0,
    };
  }

  return {
    stub: false,
    implemented: true,
    build, update, stats,
    raycastBullet,
    get bvh() { return bvh; },
    get colliders() { return colliders; },
    get ramps() { return ramps; },
    get nav() { return nav; },
    cellSize: CELL,
    nearestWalkable, findNavPath, clearanceViolations,
    supportHeight, resolveHorizontal, raycast, footingAt, footingHeight, isWalkableAt,
    raycastColliders, gridStats,
  };
}
