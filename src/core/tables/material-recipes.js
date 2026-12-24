// MATERIAL_RECIPES — declarative PBR material registry (Phase 3 baker consumes this).
// Each recipe points at one GLSL surf family (23 total); the baker renders the family into a 3-attachment MRT
// (sqrt albedo + tintAlpha, AO/rough/metal, 16-bit height) then derives a normal map from height.
// tintable recipes (tintMask:true) reuse ONE baked texture and recolor paint via o0.a -> 1 texture, N colors.
// Mirrors DESIGN.md §3.3.

export const MATERIAL_FAMILIES = Object.freeze([
  'asphalt', 'concrete', 'paint', 'rust', 'metal', 'treadplate', 'gunmetal', 'polymer', 'rubber', 'fabric',
  'wood', 'epoxy', 'corrugated', 'grating', 'mesh', 'ceramic', 'copper', 'glass', 'tarp', 'cable',
  'riprap', 'emissive', 'water',
]);

// Recipe fields: family, tile (meters per UV repeat), bump (mm), tint (#hex | null), tintMask (bool),
// rough (0..1), metal (0..1), interior (bool: use indoor probe), emissive (#hex | null), energy (HDR multiplier)
export const MATERIAL_RECIPES = Object.freeze({
  // — paint family (10 recipes, 1 shared baked texture via tintAlpha) —
  paint_safety_yellow:   { family: 'paint', tile: 1.0, bump: 0.6, tint: '#e8b422', tintMask: true, rough: 0.42, metal: 0.0,  interior: false, emissive: null, energy: 0, note: '栏杆、梯缘、护柱' },
  paint_hazard_orange:   { family: 'paint', tile: 1.2, bump: 0.8, tint: '#e2601c', tintMask: true, rough: 0.40, metal: 0.0,  interior: false, emissive: null, energy: 0, note: '变压器外壳' },
  paint_container_teal:  { family: 'paint', tile: 1.4, bump: 0.7, tint: '#1f6e78', tintMask: true, rough: 0.45, metal: 0.1,  interior: false, emissive: null, energy: 0, note: '通用设备箱/泵组' },
  paint_container_red:   { family: 'paint', tile: 1.4, bump: 0.7, tint: '#a33226', tintMask: true, rough: 0.48, metal: 0.1,  interior: false, emissive: null, energy: 0, note: '40ft 集装箱' },
  paint_container_blue:  { family: 'paint', tile: 1.4, bump: 0.7, tint: '#274d7c', tintMask: true, rough: 0.44, metal: 0.1,  interior: false, emissive: null, energy: 0, note: '泵撬块、设备' },
  paint_industrial_grey: { family: 'paint', tile: 1.2, bump: 0.6, tint: '#8b9298', tintMask: true, rough: 0.46, metal: 0.15, interior: false, emissive: null, energy: 0, note: '机柜、节点外壳、钢结构' },
  paint_white:           { family: 'paint', tile: 1.2, bump: 0.5, tint: '#d7dade', tintMask: true, rough: 0.40, metal: 0.05, interior: false, emissive: null, energy: 0, note: '标线底、管线' },
  paint_navy_hull:       { family: 'paint', tile: 1.5, bump: 0.5, tint: '#1c2d3d', tintMask: true, rough: 0.38, metal: 0.1,  interior: false, emissive: null, energy: 0, note: '皮卡/快艇船体、大货箱' },
  paint_signal_red:      { family: 'paint', tile: 0.8, bump: 0.6, tint: '#b3231f', tintMask: true, rough: 0.42, metal: 0.05, interior: false, emissive: null, energy: 0, note: '钢桶、消防柜' },
  paint_moss_green:      { family: 'paint', tile: 0.9, bump: 0.6, tint: '#3d5a43', tintMask: true, rough: 0.50, metal: 0.1,  interior: false, emissive: null, energy: 0, note: '发电机、小货箱' },

  // — concrete family (4) —
  concrete_quay:   { family: 'concrete', tile: 3.0, bump: 3.3, tint: null, tintMask: false, rough: 0.80, metal: 0.0, interior: false, emissive: null, energy: 0, note: '码头岸线、防撞墩' },
  concrete_wall:   { family: 'concrete', tile: 2.5, bump: 3.0, tint: null, tintMask: false, rough: 0.86, metal: 0.0, interior: false, emissive: null, energy: 0, note: '海堤、仓墙' },
  concrete_deck:   { family: 'concrete', tile: 2.0, bump: 2.0, tint: null, tintMask: false, rough: 0.78, metal: 0.0, interior: false, emissive: null, energy: 0, note: '变电区甲板' },
  concrete_block:  { family: 'concrete', tile: 1.0, bump: 2.2, tint: null, tintMask: false, rough: 0.88, metal: 0.0, interior: false, emissive: null, energy: 0, note: '混凝土块' },

  // — asphalt family (2) —
  asphalt_yard:  { family: 'asphalt', tile: 4.0, bump: 2.3, tint: null, tintMask: false, rough: 0.72, metal: 0.0, interior: false, emissive: null, energy: 0, note: '中央堆场（湿地面着色器叠加）' },
  asphalt_patch: { family: 'asphalt', tile: 3.0, bump: 2.8, tint: null, tintMask: false, rough: 0.76, metal: 0.0, interior: false, emissive: null, energy: 0, note: '北连廊修补路面' },

  // — metal family (2) + treadplate (1) —
  steel_galvanized: { family: 'metal',      tile: 1.5, bump: 0.8, tint: null, tintMask: false, rough: 0.34, metal: 0.9,  interior: false, emissive: null, energy: 0, note: '灯桅、栏杆、箱体骨架' },
  steel_structural: { family: 'metal',      tile: 2.0, bump: 1.5, tint: null, tintMask: false, rough: 0.52, metal: 0.85, interior: false, emissive: null, energy: 0, note: 'I 型梁、框架、管廊' },
  steel_plate_deck: { family: 'treadplate', tile: 1.0, bump: 2.0, tint: null, tintMask: false, rough: 0.38, metal: 0.9,  interior: false, emissive: null, energy: 0, note: '栈桥/楼梯/走道花纹钢板' },

  // — corrugated family (5) —
  corr_teal: { family: 'corrugated', tile: 1.5, bump: 2.4, tint: '#175e68', tintMask: true, rough: 0.42, metal: 0.22, interior: false, emissive: null, energy: 0, note: '波纹集装箱（深青）' },
  corr_red:  { family: 'corrugated', tile: 1.5, bump: 2.4, tint: '#a52f22', tintMask: true, rough: 0.44, metal: 0.22, interior: false, emissive: null, energy: 0, note: '波纹集装箱（砖红，40ft）' },
  corr_blue: { family: 'corrugated', tile: 1.5, bump: 2.4, tint: '#22466f', tintMask: true, rough: 0.43, metal: 0.22, interior: false, emissive: null, energy: 0, note: '波纹集装箱（港蓝）' },
  corr_grey: { family: 'corrugated', tile: 1.6, bump: 2.0, tint: '#565d63', tintMask: true, rough: 0.50, metal: 0.35, interior: false, emissive: null, energy: 0, note: '装配仓屋面/侧板' },
  corr_rust: { family: 'corrugated', tile: 1.6, bump: 2.4, tint: null,      tintMask: false, rough: 0.88, metal: 0.1, interior: false, emissive: null, energy: 0, note: '生锈修补铁皮' },
  // Phase 10: reference container-yard palette (bright ochre-yellow + army green + industrial grey)
  corr_yellow: { family: 'corrugated', tile: 1.5, bump: 2.4, tint: '#d09a24', tintMask: true, rough: 0.42, metal: 0.20, interior: false, emissive: null, energy: 0, note: '波纹集装箱（明黄）' },
  corr_green:  { family: 'corrugated', tile: 1.5, bump: 2.4, tint: '#3a5a3f', tintMask: true, rough: 0.45, metal: 0.20, interior: false, emissive: null, energy: 0, note: '波纹集装箱（军绿）' },

  // — rust family (2) —
  rust_heavy: { family: 'rust', tile: 1.5, bump: 3.0, tint: null, tintMask: false, rough: 0.92, metal: 0.05, interior: false, emissive: null, energy: 0, note: '栈桥桩基、旧管件' },
  rust_light: { family: 'rust', tile: 1.2, bump: 1.5, tint: null, tintMask: false, rough: 0.80, metal: 0.25, interior: false, emissive: null, energy: 0, note: '边缘锈蚀的钢件' },

  // — weapon / enemy hard-surface family (6) —
  gunmetal_dark:   { family: 'gunmetal', tile: 0.06, bump: 0.25, tint: null, tintMask: false, rough: 0.36, metal: 0.85, interior: true, emissive: null, energy: 0, note: '武器机匣、枪管、敌人壳体' },
  gunmetal_barrel: { family: 'gunmetal', tile: 0.05, bump: 0.15, tint: null, tintMask: false, rough: 0.28, metal: 0.92, interior: true, emissive: null, energy: 0, note: '枪管/枪机（车削环纹）' },
  polymer_black:   { family: 'polymer',  tile: 0.08, bump: 0.35, tint: null, tintMask: false, rough: 0.58, metal: 0.0,  interior: true, emissive: null, energy: 0, note: '握把、护木、弹匣' },
  polymer_olive:   { family: 'polymer',  tile: 0.08, bump: 0.35, tint: null, tintMask: false, rough: 0.62, metal: 0.0,  interior: true, emissive: null, energy: 0, note: '暗橄榄色聚合物附件' },
  rubber_grip:     { family: 'rubber',   tile: 0.05, bump: 0.5,  tint: null, tintMask: false, rough: 0.85, metal: 0.0,  interior: true, emissive: null, energy: 0, note: '枪托垫、握把防滑' },
  glove_fabric:    { family: 'fabric',   tile: 0.04, bump: 0.3,  tint: null, tintMask: false, rough: 0.80, metal: 0.0,  interior: true, emissive: null, energy: 0, note: '战术手套织物（含缝线凹凸）' },

  // — soft / organic-procedural family (4) —
  rubber_tyre:    { family: 'rubber', tile: 0.30, bump: 2.0,  tint: null, tintMask: false, rough: 0.90, metal: 0.0, interior: false, emissive: null, energy: 0, note: '轮胎、橡胶护舷' },
  wood_pallet:    { family: 'wood',   tile: 0.60, bump: 1.5,  tint: null, tintMask: false, rough: 0.78, metal: 0.0, interior: false, emissive: null, energy: 0, note: '托盘、线盘' },
  wood_weathered: { family: 'wood',   tile: 0.50, bump: 1.8,  tint: null, tintMask: false, rough: 0.82, metal: 0.0, interior: false, emissive: null, energy: 0, note: '工作台面、旧木板' },
  epoxy_floor:    { family: 'epoxy',  tile: 2.50, bump: 0.8,  tint: null, tintMask: false, rough: 0.42, metal: 0.0, interior: true,  emissive: null, energy: 0, note: '装配仓地坪（轮胎痕/油渍）' },

  // — alpha-cutout / facade family (3) —
  grating_steel:   { family: 'grating', tile: 0.5, bump: 3.0, tint: null, tintMask: false, rough: 0.45, metal: 0.9, interior: false, emissive: null, energy: 0, alpha: true, note: '格栅走道（alpha 镂空）' },
  mesh_fence:      { family: 'mesh',    tile: 0.6, bump: 2.0, tint: null, tintMask: false, rough: 0.50, metal: 0.8, interior: false, emissive: null, energy: 0, alpha: true, note: '链网围栏（远距 dither）' },
  glass_window:    { family: 'glass',   tile: 1.2, bump: 0.2, tint: null, tintMask: false, rough: 0.06, metal: 0.0, interior: false, emissive: null, energy: 0, note: '装配仓天窗/窗（脏污工业玻璃）' },

  // — electrical / misc family (6) —
  ceramic_insulator: { family: 'ceramic', tile: 0.30, bump: 1.0, tint: null, tintMask: false, rough: 0.12, metal: 0.0, interior: false, emissive: null, energy: 0, note: '绝缘子（釉面瓷，棕红）' },
  copper_busbar:     { family: 'copper',  tile: 0.40, bump: 0.4, tint: null, tintMask: false, rough: 0.30, metal: 1.0, interior: false, emissive: null, energy: 0, note: '变压器母线/绕组' },
  tarp_canvas:       { family: 'tarp',    tile: 0.80, bump: 1.0, tint: null, tintMask: false, rough: 0.74, metal: 0.0, interior: false, emissive: null, energy: 0, note: '篷布堆（褶皱）' },
  cable_sheath:      { family: 'cable',   tile: 0.40, bump: 1.2, tint: null, tintMask: false, rough: 0.60, metal: 0.0, interior: false, emissive: null, energy: 0, note: '电缆护套/波纹管' },
  riprap_rock:       { family: 'riprap',  tile: 2.50, bump: 12.0, tint: null, tintMask: false, rough: 0.84, metal: 0.0, interior: false, emissive: null, energy: 0, note: '抛石护岸' },

  // — emissive family (4, NOT MRT-baked: driven by emissive shaders) —
  pulse_conduit: { family: 'emissive', tile: 0.8, bump: 0, tint: '#35e0ff', tintMask: false, rough: 0, metal: 0, interior: false, emissive: '#35e0ff', energy: 14.0, note: '脉冲导管：青色能量流动画（节点/塔环/线缆）' },
  lamp_sodium:   { family: 'emissive', tile: 0.2, bump: 0, tint: '#ffb45e', tintMask: false, rough: 0, metal: 0, interior: false, emissive: '#ffb45e', energy: 24.0, note: '钠灯灯罩' },
  lamp_cool:     { family: 'emissive', tile: 0.2, bump: 0, tint: '#cfe4ff', tintMask: false, rough: 0, metal: 0, interior: false, emissive: '#cfe4ff', energy: 16.0, note: '冷白工作灯/LED' },
  emissive_warn: { family: 'emissive', tile: 0.2, bump: 0, tint: '#ff3b2e', tintMask: false, rough: 0, metal: 0, interior: false, emissive: '#ff3b2e', energy: 10.0, note: '警示/电报红（含锁定态闪频参数）' },
});

export const MATERIAL_NAMES = Object.freeze(Object.keys(MATERIAL_RECIPES));
