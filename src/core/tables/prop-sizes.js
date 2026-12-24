// PROP_SIZES — real-world metric AABB dimensions for every placeable prop.
// size: [w, h, d] in meters = world AABB (X width, Y height, Z depth). Rotations are restricted to 90° multiples
// (a container rotated to run along Z swaps its X/Z footprint). Mirrors DESIGN.md §3.2.

export const PROP_SIZES = Object.freeze({
  // — Containers & cover —
  container20:       { size: [6.06, 2.59, 2.44],  mat: 'corr_teal',              note: 'ISO 20ft 集装箱（可两层堆叠）' },
  container40:       { size: [12.19, 2.59, 2.44], mat: 'corr_red',               note: 'ISO 40ft 集装箱' },
  jersey_barrier:    { size: [3.0, 0.81, 0.6],    mat: 'concrete_quay',          note: '混凝土防撞墩' },
  concrete_block:    { size: [1.5, 1.0, 1.0],     mat: 'concrete_block',         note: '配重混凝土块' },
  pallet:            { size: [1.2, 0.144, 1.0],   mat: 'wood_pallet',            note: '标准托盘' },
  crate_steel_s:     { size: [0.8, 0.8, 0.8],     mat: 'paint_moss_green',       note: '小型钢制货箱' },
  crate_steel_l:     { size: [1.2, 1.0, 1.0],     mat: 'paint_navy_hull',        note: '大型钢制货箱' },
  barrel_drum:       { size: [0.58, 0.88, 0.58],  mat: 'paint_signal_red',       note: '200L 钢桶' },
  gas_cylinder:      { size: [0.3, 1.4, 0.3],     mat: 'paint_industrial_grey',  note: '高压气瓶' },
  cable_reel:        { size: [1.3, 1.3, 0.9],     mat: 'wood_pallet',            note: '电缆线盘' },
  tarp_stack:        { size: [1.8, 0.9, 1.2],     mat: 'tarp_canvas',            note: '篷布覆盖的物料堆' },

  // — Equipment & electrical —
  relay_node:        { size: [1.6, 3.12, 1.6],    mat: 'paint_industrial_grey',  note: '脉冲中继节点（任务交互，柜顶支架天线杆 + 顶端脉冲灯）' },
  transformer_unit:  { size: [3.2, 2.6, 2.2],     mat: 'paint_hazard_orange',    note: '主变压器单元（含散热片）' },
  capacitor_rack:    { size: [2.4, 1.7, 1.0],     mat: 'paint_industrial_grey',  note: '脉冲电容组' },
  hv_insulator_post: { size: [0.45, 3.2, 0.45],   mat: 'ceramic_insulator',      note: '高压绝缘子立柱' },
  pulse_pylon:       { size: [1.2, 14.0, 1.2],    mat: 'steel_structural',       note: '脉冲避雷塔（自发光环，NW 地标）' },
  equip_cabinet:     { size: [0.9, 1.8, 0.6],     mat: 'paint_industrial_grey',  note: '电气控制柜' },
  generator_unit:    { size: [2.2, 1.8, 1.1],     mat: 'paint_moss_green',       note: '移动式柴油发电机组' },
  pump_skid:         { size: [2.6, 2.00, 1.2],     mat: 'paint_container_blue',   note: '冷却泵撬块（进出口闭合回路立管 + 法兰 + 鞍座）' },
  pipe_rack:         { size: [4.0, 2.2, 0.6],     mat: 'steel_structural',       note: '管廊支架（3 层管线）' },
  sentry_mount:      { size: [0.9, 1.605, 0.9],   mat: 'steel_structural',       note: '自动哨塔基座（连续立柱颈 + 顶法兰 1.565 + 内座圈 1.605，哨塔量测嵌座）' },
  drone_rack:        { size: [3.0, 2.0, 0.9],     mat: 'steel_structural',       note: '装配仓无人机机架' },
  workbench:         { size: [2.0, 0.9, 0.8],     mat: 'wood_weathered',         note: '装配工作台' },

  // — Lighting & structural fittings —
  light_mast:        { size: [0.5, 12.0, 0.5],    mat: 'steel_galvanized',       note: '投光灯桅杆（钠灯灯头 x2）' },
  quay_bollard:      { size: [0.36, 0.5, 0.36],   mat: 'steel_structural',       note: '码头系缆桩' },
  handrail_unit:     { size: [2.0, 1.1, 0.06],    mat: 'paint_safety_yellow',    note: '栏杆单元（2m 跨）' },
  fence_panel:       { size: [3.0, 2.4, 0.08],    mat: 'mesh_fence',             note: '链网围栏板' },
  stair_module:      { size: [1.4, 3.2, 5.6],     mat: 'steel_plate_deck',       note: '钢梯：宽 1.4m × 升 3.2m × 跑 5.6m' },
  utility_truck:     { size: [2.2, 1.95, 5.9],    mat: 'paint_navy_hull',        note: '场区工程皮卡（Phase 11c 落地焊合：轮→轴→大梁→车身 3 cm 嵌套 + 实心货厢 + 防滚架 + 顶灯；静态掩体）' },
  extraction_skiff:  { size: [3.2, 1.5, 7.4],     mat: 'paint_navy_hull',        note: '撤离接应快艇（弹性体，不参与碰撞）' },

  // — Phase 9: yard density / tactical cover kit —
  container20_open:  { size: [6.06, 2.59, 2.44],  mat: 'corr_blue',              note: '20ft 贯通集装箱通道（两端开门可穿行）' },
  container40_open:  { size: [12.19, 2.59, 2.44], mat: 'corr_teal',              note: '40ft 贯通集装箱通道' },
  forklift:          { size: [3.4, 2.4, 1.3],     mat: 'paint_safety_yellow',    note: '平衡重叉车（门架/货叉/护顶架）' },
  generator_trailer: { size: [3.9, 2.7, 2.0],     mat: 'paint_industrial_grey',  note: '柴油发电拖车（静音箱/排气/牵引架）' },
  wood_crate_stack:  { size: [1.64, 1.3, 1.32],   mat: 'wood_weathered',         note: '成堆木箱 + 托盘' },
  pallet_stack:      { size: [1.22, 1.48, 1.04],  mat: 'paint_white',            note: '托盘 + 缠膜货垛' },
  industrial_pipe_elbow: { size: [3.5, 2.05, 2.3], mat: 'paint_container_blue',  note: '粗工业管道弯头 + 直管（鞍座）' },
  culvert_stack:     { size: [2.3, 1.95, 3.15],   mat: 'concrete_block',         note: '水泥预制管涵堆（5 根 Ø1.05）' },
  mobile_light_tower: { size: [2.9, 8.6, 2.3],    mat: 'paint_hazard_orange',    note: '移动照明灯车（升降灯杆 + 4 LED）' },

  // — Phase 10: reference-grade port clutter + outer-isolation port zone —
  ibc_tote:          { size: [1.2, 1.13, 1.04],   mat: 'paint_white',            note: '带镀锌钢笼的白色 IBC 液桶（Phase 11c 闭合护笼 ×4 立柱 + 顶框、注液盖嵌入桶顶、无浮空杂件）' },
  sandbag_wall:      { size: [2.52, 0.90, 0.68],  mat: 'tarp_canvas',            note: '交错堆叠沙袋防线（5 层）' },
  traffic_cone:      { size: [0.38, 0.74, 0.38],  mat: 'paint_hazard_orange',    note: '红白反光交通锥' },
  warning_sign:      { size: [0.72, 0.98, 0.60],  mat: 'paint_safety_yellow',    note: '立式黄色三角警示牌（A 字架）' },
  port_office:       { size: [6.24, 3.6, 2.7],    mat: 'corr_grey',              note: '围栏外调度/办公集装箱房（亮窗 + 空调 + 天线）' },
  storage_tank:      { size: [3.6, 6.1, 3.6],     mat: 'paint_industrial_grey',  note: '围栏外立式储罐（爬梯/环带/警示）' },
  harbor_lighthouse: { size: [2.9, 11.2, 2.9],    mat: 'paint_white',            note: '港区灯塔（红白环带 + 灯室）' },

  // — Phase 11: B-2 assembly-hall interior kit —
  tool_cart:         { size: [1.12, 1.16, 0.58],  mat: 'paint_signal_red',       note: '红色五抽工具车（脚轮 + 推把 + 台面工具）' },
  mech_assembly_jig: { size: [2.52, 2.30, 1.10],  mat: 'steel_structural',       note: '机械猎犬/无人机装配工装台（半装机体 + 工具板）' },
  bollard_guard:     { size: [0.46, 0.95, 0.46],  mat: 'concrete_block',         note: '混凝土地面防撞柱（黄黑警示环）' },
});

export const PROP_KEYS = Object.freeze(Object.keys(PROP_SIZES));
