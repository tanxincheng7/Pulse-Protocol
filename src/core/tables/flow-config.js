// FLOW_CONFIG — spatial blueprint (TIDEGATE-7), player tuning, mission objective graph, wave scripts,
// camera flythrough. Consumed by world/level (Phase 4), core/player + game (Phase 5/7), core/bench, HUD.
// Mirrors DESIGN.md §1–§2, §3.6. Coordinates: +X east, +Z south (toward sea), +Y up, meters.

export const FLOW_CONFIG = Object.freeze({
  title: 'PulseProtocol · 脉冲协议',
  site: 'TIDEGATE-7 潮门七号脉冲中继站',

  // ——————————————————— World geometry ———————————————————
  world: Object.freeze({
    bounds: { x: [-40, 40], z: [-30, 50] },
    landSlab: { x: [-40, 40], z: [-30, 24] },
    seaLevel: -1.6,
    quayEdgeZ: 24,

    jetty: Object.freeze({ x: [4, 12], z: [24, 50], deckY: 0, width: 8, length: 26 }),
    lampPosts: Object.freeze([
      [4.4, 0, 27], [11.6, 0, 33], [4.4, 0, 39], [11.6, 0, 45],
    ]),

    substation: Object.freeze({
      x: [-40, -12], z: [-30, -6], deckY: 3.2, slabT: 0.3,
      stairs: Object.freeze([
        Object.freeze({ id: 'A', base: [-8.0, 0, -11.0], top: [-13.6, 3.2, -11.0], width: 1.4 }),
        Object.freeze({ id: 'B', base: [-20.0, 0, -1.0], top: [-20.0, 3.2, -6.6], width: 1.4 }),
      ]),
    }),

    shed: Object.freeze({
      x: [10, 38], z: [-28, -4], eaveY: 11.5, ridgeY: 14.5, // Phase 8: heavy 11.5 m assembly hall
      southPortal: Object.freeze({ x: [16, 24], h: 5.0 }),
      westDoor: Object.freeze({ z: [-20, -16], h: 4.2 }),
      // Phase 10: exact inner-wall cavity (walls 0.30 thick centred on x=10/38, z=-28/-4; roof rises to ridge 14.5)
      // Y reaches the ridge so neither rain streaks nor ground splashes can ever appear inside the hall.
      interiorBox: Object.freeze({ min: [10.16, 0.0, -27.84], max: [37.84, 14.56, -4.16] }),
    }),

    corridor: Object.freeze({ x: [-12, 10], z: [-30, -6] }),
    seawall: Object.freeze({ z: -30, height: 4.5 }),

    // Storm-dusk key light: low amber sun (~11.5° elevation) in the SW behind a heavy blue-slate storm deck.
    sunDir: Object.freeze([-0.676, 0.198, 0.676]),
    sunColor: '#ffbe7a',
    sunIntensity: 3.9,

    // Puddle seeds baked into the 80×80 m ground mask (shared by visuals + isPuddle/wetnessAt).
    puddles: Object.freeze([
      Object.freeze({ x: -8, z: 15, r: 3.6, depth: 0.065 }),
      Object.freeze({ x: 3, z: 9, r: 2.4, depth: 0.050 }),
      Object.freeze({ x: -20, z: 19, r: 2.8, depth: 0.055 }),
      Object.freeze({ x: 18, z: 12, r: 3.2, depth: 0.055 }),
      Object.freeze({ x: 8, z: 20.2, r: 2.6, depth: 0.050 }),
      Object.freeze({ x: -2, z: 6.5, r: 2.4, depth: 0.045 }),
      Object.freeze({ x: -15.7, z: 2.5, r: 2.0, depth: 0.045 }),
      Object.freeze({ x: 27.0, z: 14.0, r: 2.2, depth: 0.045 }),
      Object.freeze({ x: -28.0, z: 17.5, r: 2.2, depth: 0.045 }),
    ]),

    // Enemy spawn points (Phase 6 AI director scores these by distance / line-of-sight / cooldown).
    spawns: Object.freeze({
      air: Object.freeze({
        a_nw:   [-34, 11, -34],
        a_ne:   [34, 10, -34],
        a_w:    [-46, 9, 10],
        a_e:    [46, 9, 10],
        a_s:    [8, 8, 58],
        a_shed: [24, 9.5, -16],
      }),
      ground: Object.freeze({
        g_sw:    [-37, 0, 21],
        g_se:    [37, 0, 21],
        g_nw:    [-37, 0, -27],
        g_corr:  [-9, 0, -28],
        g_shed:  [34, 0, -26],
        g_jetty: [8, 0, 49.5],
      }),
      // Pre-placed sentry emplacements (pos = floor/deck + mount flange top 1.565 − 0.02 seating embed).
      sentries: Object.freeze({
        // Phase 11: y = mount rendered visBox top (1.605 / deck 4.805) − sentry bind-pose local min Y − 0.03 embed;
        // enemies/index.js measures both at runtime (these values are only the spawn hints used to find the mount).
        se1:  [33.5, 1.575, 2.0],
        c3:   [-6, 1.575, -28],
        deck: [-37.5, 4.775, -8],   // deck 3.2 + 1.575
      }),
    }),
  }),

  // ——————————————————— Player ———————————————————
  player: Object.freeze({
    eyeHeight: 1.7, crouchHeight: 1.05, radius: 0.35, height: 1.8,
    walkSpeed: 5.2, sprintSpeed: 7.4, crouchSpeed: 2.6, adsSpeedMul: 0.62,
    accelGround: 42, accelAir: 8, friction: 10, jumpVel: 5.6, gravity: 18,
    maxHp: 100, regenDelay: 4.0, regenRate: 12,
    ammo: Object.freeze({ magSize: 30, reserve: 150, maxReserve: 240 }),
    fallKillY: -0.4,      // falling below this (into the sea) counts as water hazard
    waterDamage: 25,
  }),

  // ——————————————————— Mission ———————————————————
  mission: Object.freeze({
    order: Object.freeze(['relay_s', 'relay_b', 'relay_j']),
    objectives: Object.freeze({
      relay_s: Object.freeze({ name: '切断高台变电区脉冲节点 S-1', short: '变电区 · S-1', pos: [-24, 3.2, -18], useRadius: 2.4, severSec: 7.0, zone: 'substation' }),
      relay_b: Object.freeze({ name: '切断室内装配仓控制节点 B-2', short: '装配仓 · B-2', pos: [24, 0, -21], useRadius: 2.4, severSec: 7.5, zone: 'shed' }),
      relay_j: Object.freeze({ name: '切断南侧栈桥中继节点 J-3', short: '栈桥 · J-3', pos: [5.8, 0, 34], useRadius: 2.4, severSec: 8.0, zone: 'jetty' }),
      extract: Object.freeze({ name: '前往栈桥南端登艇撤离', short: '登艇撤离', pos: [8, 0, 49.3], useRadius: 2.6, holdSec: 1.5, zone: 'jetty' }),
    }),
  }),

  // ——————————————————— Flow FSM / narrative ———————————————————
  flow: Object.freeze({
    states: Object.freeze(['boot', 'title', 'intro', 'roam', 'extraction', 'debrief', 'dead', 'endless']),
    playerStart: Object.freeze({ pos: [8, 0, 44], yaw: 0, pitch: 0 }), // yaw 0 = facing north (-Z)
    checkpoints: Object.freeze({
      start:     Object.freeze({ pos: [8, 0, 44], yaw: 0 }),
      relay_s:   Object.freeze({ pos: [-8, 0, -8], yaw: Math.PI / 2 }),       // corridor at stair A base
      relay_b:   Object.freeze({ pos: [18, 0, -2], yaw: 0 }),                 // outside shed south portal
      relay_j:   Object.freeze({ pos: [8, 0, 27], yaw: Math.PI }),            // jetty mouth
    }),
    extractionBoat: Object.freeze({ berth: [8, -1.35, 58], dock: [8, -1.35, 55.6], arriveSec: 6.0, leaveAfterBoardSec: 2.0 }),
    sever: Object.freeze({ key: 'KeyE', interruptGraceSec: 0.6, alarmAfterSec: 0.4 }),
    deathRespawnSec: 2.5,
    endlessCenter: Object.freeze([-2, 0, 8]),
    radio: Object.freeze({
      intro:             Object.freeze({ speaker: '灯塔', text: '回路小队，潮门七号的脉冲协议已经锁死站区。三个中继节点——逐一剪断，站才会重新呼吸。' }),
      relay_s_done:      Object.freeze({ speaker: '灯塔', text: 'S-1 离线，变电区安静了。节点 B-2 在装配仓最里面，从主门进去。' }),
      relay_b_done:      Object.freeze({ speaker: '灯塔', text: 'B-2 已切断！协议把最后的防护压在了栈桥 J-3 上，回去时别恋战。' }),
      relay_j_done:      Object.freeze({ speaker: '灯塔', text: '三个节点全部离线，协议正在瓦解。撤回栈桥南端，接应艇六分钟后靠泊！' }),
      extraction_arrived: Object.freeze({ speaker: '灯塔', text: '艇到了。按住 E 登艇，我们回家。' }),
      player_dead:       Object.freeze({ speaker: '灯塔', text: '回路中断——重新接入。' }),
      endless_intro:     Object.freeze({ speaker: '灯塔', text: '协议崩溃前的反扑开始了。守住站区，能撑多久撑多久。' }),
    }),
  }),

  // ——————————————————— Wave scripts ———————————————————
  // t = seconds since the E-hold started (campaign) / since wave spawn (endless-ish templates).
  waves: Object.freeze({
    ambient: Object.freeze({ types: ['wasp', 'hound'], count: 3, respawnSec: 18, maxAlive: 4 }),
    sever: Object.freeze({
      relay_s: Object.freeze([
        Object.freeze({ t: 0.8, type: 'wasp', count: 2 }),
        Object.freeze({ t: 2.6, type: 'hound', count: 1 }),
        Object.freeze({ t: 4.4, type: 'wasp', count: 2 }),
        Object.freeze({ t: 5.6, type: 'hound', count: 1 }),
      ]),
      relay_b: Object.freeze([
        Object.freeze({ t: 0.8, type: 'wasp', count: 3 }),
        Object.freeze({ t: 2.2, type: 'hound', count: 2 }),
        Object.freeze({ t: 4.6, type: 'wasp', count: 2 }),
        Object.freeze({ t: 5.8, type: 'hound', count: 1 }),
        Object.freeze({ t: 3.5, type: 'sentry', count: 1, at: 'c3' }),
      ]),
      relay_j: Object.freeze([
        Object.freeze({ t: 0.6, type: 'wasp', count: 3 }),
        Object.freeze({ t: 2.0, type: 'hound', count: 2 }),
        Object.freeze({ t: 3.8, type: 'wasp', count: 3 }),
        Object.freeze({ t: 5.2, type: 'hound', count: 2 }),
      ]),
    }),
    extraction: Object.freeze([
      Object.freeze({ t: 0.5, type: 'wasp', count: 3 }),
      Object.freeze({ t: 1.5, type: 'hound', count: 2 }),
      Object.freeze({ t: 3.0, type: 'wasp', count: 3 }),
      Object.freeze({ t: 3.8, type: 'hound', count: 1 }),
    ]),
    maxTokensByStage: Object.freeze({ ambient: 1, relay_s: 2, relay_b: 2, relay_j: 3, extraction: 3, endless: 2 }),
  }),

  // ——————————————————— Bench & cinematic camera ———————————————————
  bench: Object.freeze({ duration: 30 }),
  flythrough: Object.freeze({
    duration: 30,
    // [posX, posY, posZ, lookX, lookY, lookZ] — closed Catmull-Rom loop (DESIGN.md §2.7)
    waypoints: Object.freeze([
      Object.freeze([  8.0, 1.9, 51.0,   8.0, 1.5, 30.0]),
      Object.freeze([  8.0, 1.8, 41.0,   6.0, 1.6, 26.0]),
      Object.freeze([  7.0, 2.0, 27.0,   0.0, 2.0,  8.0]),
      Object.freeze([ -4.0, 2.2, 14.0, -14.0, 3.8, -4.0]),
      Object.freeze([ -9.0, 3.4, -4.0, -20.0, 4.6, -14.0]),
      Object.freeze([-22.0, 5.2, -10.0, -26.0, 4.4, -20.0]),
      Object.freeze([-30.0, 6.4, -22.0, -14.0, 3.0, -10.0]),
      Object.freeze([ -8.0, 2.6, -14.0,  16.0, 2.6, -14.0]),
      Object.freeze([ 14.0, 2.4, -12.0,  26.0, 2.0, -19.0]),
      Object.freeze([ 27.0, 2.2, -16.0,  18.0, 2.2, -22.0]),
      Object.freeze([ 20.0, 3.2,   6.0,   4.0, 2.0, 34.0]),
      Object.freeze([  9.0, 2.2, 30.0,   8.0, 1.2, 48.0]),
    ]),
  }),
});
