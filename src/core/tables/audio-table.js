// AUDIO_TABLE — declarative Web Audio DSP recipe registry (Phase 6 synthesizer consumes this).
// gen: DSP recipe function name; variants: deterministic seeded count (hash(name+variant));
// dur: seconds; loop: seamless loop; bus: mix bus; peak: target peak 0..1; max: max concurrent voices;
// pri: 1..5 voice-steal priority (5 = highest); boot: synthesized synchronously at boot (~18 recipes);
// ir: reverb send ('out' | 'in' | 'both' | null); ref/roll: spatial reference distance (m) and distance rolloff exponent.
// Mirrors DESIGN.md §3.4.

const r = (gen, variants, dur, bus, peak, max, pri, opts = {}) => Object.freeze({
  gen, variants, dur, bus, peak, max, pri,
  loop: !!opts.loop, boot: !!opts.boot, ir: opts.ir ?? null, ref: opts.ref ?? 6, roll: opts.roll ?? 1.2,
  note: opts.note ?? '',
});

export const AUDIO_BUSES = Object.freeze(['weapon', 'enemy', 'player', 'ui', 'amb', 'music']);

export const AUDIO_TABLE = Object.freeze({
  // ——— Weapon: PR-9 "Undertow" pulse carbine ———
  // Phase 11 mix: rifle transient lowered (peak 0.90 → 0.62) while impacts are lifted and held audible in the near-mid field.
  rifle_shot:       r('rifle_shot', 3, 0.55, 'weapon', 0.62, 4, 5, { boot: true, ir: 'both', ref: 999, roll: 0, note: '超音速脆裂（Phase 11 削弱瞬态）+ 低频冲击 + 轻柔枪机噪声' }),
  rifle_tail_out:   r('tail', 1, 1.80, 'weapon', 0.32, 3, 4, { boot: true, ir: 'out', note: '户外尾音（1.8 s 长尾噪声 → 启动同步生成，避免首帧惰性切片超预算）' }),
  rifle_tail_in:    r('tail', 1, 1.10, 'weapon', 0.27, 3, 4, { boot: true, ir: 'in', note: '仓内尾音（启动同步生成）' }),
  rifle_dry:        r('dry_click', 2, 0.12, 'weapon', 0.55, 2, 3, { boot: true, note: '空仓击锤' }),
  mag_release:      r('mag_release', 1, 0.18, 'weapon', 0.55, 2, 3, { note: '弹匣释放' }),
  mag_in:           r('mag_in', 2, 0.20, 'weapon', 0.65, 2, 3, { boot: true, note: '弹匣入位' }),
  bolt_rack:        r('bolt_rack', 1, 0.35, 'weapon', 0.75, 2, 3, { boot: true, note: '拉机柄/枪机复位' }),
  melee_swing:      r('whoosh', 2, 0.25, 'weapon', 0.45, 2, 2, { note: '枪托挥击风切' }),
  melee_hit:        r('thud_metal', 2, 0.30, 'weapon', 0.80, 2, 3, { note: '钝击+金属' }),
  shell_bounce:     r('modal_ping', 3, 0.25, 'weapon', 0.35, 6, 1, { note: '铜壳弹跳模态' }),

  // ——— Impacts (routed by `impact` event surface) ———
  // Phase 11: impact bus lifted (peaks ~0.82–0.9) and near-mid distance rolloff compressed (ref 10 m, roll 0.85).
  impact_concrete:  r('impact_concrete', 3, 0.30, 'weapon', 0.82, 6, 2, { boot: true, ref: 10, roll: 0.85, note: '混凝土低沉厚实碎石/崩落（无金属共振/无高频 ping；启动预热）' }),
  impact_wood:      r('impact_wood', 2, 0.26, 'weapon', 0.84, 5, 2, { boot: true, ref: 10, roll: 0.85, note: '木料空腔闷响（低基频腔体模态 + 干脆裂纹；启动预热）' }),
  impact_metal:     r('impact_metal', 3, 0.18, 'weapon', 0.86, 6, 2, { ref: 10, roll: 0.85, note: 'Phase 11b 钢板高速跳弹：35–75 ms 极短促高频清脆「嗒/叮」脆裂（f0 3.45 kHz 起高 Q 非谐模态，去低中频重锤体）' }),
  impact_glass:     r('impact_glass', 2, 0.30, 'weapon', 0.78, 4, 2, { ref: 10, roll: 0.9 }),
  impact_water:     r('splash', 2, 0.35, 'weapon', 0.82, 4, 2, { ref: 10, roll: 0.85, note: 'Phase 11b 液体喷溅「哗嚓/噗嗤」：宽频带高通/带通粉白噪声爆发 + 细微随机水滴碎噪（无音调滑音卡通气泡）' }),
  impact_armor:     r('impact_armor', 3, 0.30, 'weapon', 0.86, 6, 3, { ref: 10, roll: 0.85, note: '命中敌方装甲' }),
  impact_crit:      r('crit_ping', 2, 0.28, 'weapon', 0.90, 4, 4, { ref: 10, roll: 0.85, note: '命中弱点：清脆金属鸣' }),

  // ——— Player ———
  step_wet_concrete: r('step_wet', 4, 0.22, 'player', 0.45, 2, 2, { boot: true, note: '湿混凝土脚步' }),
  step_puddle:       r('step_puddle', 4, 0.28, 'player', 0.55, 2, 2, { boot: true, note: '水洼踩水（与 isPuddle 掩码一致）' }),
  step_asphalt:      r('step_asphalt', 3, 0.20, 'player', 0.38, 2, 1, {}),
  step_metal_deck:   r('step_metal', 3, 0.24, 'player', 0.50, 2, 2, {}),
  step_epoxy:        r('step_epoxy', 3, 0.20, 'player', 0.40, 2, 1, {}),
  player_jump:       r('gear_rustle', 2, 0.22, 'player', 0.40, 2, 1, {}),
  player_land:       r('land_thud', 2, 0.32, 'player', 0.60, 2, 2, {}),
  player_hit:        r('player_hit', 3, 0.38, 'player', 0.75, 3, 4, { boot: true, note: '护甲受击+闷响' }),
  heartbeat_loop:    r('heartbeat', 1, 1.0, 'player', 0.40, 1, 2, { loop: true, note: '低血量双搏动（HP<30 渐入）' }),
  player_down:       r('player_down', 1, 1.2, 'player', 0.75, 1, 5, { note: '倒地闷响+低频下扫' }),

  // ——— Wasp drone ———
  wasp_rotor_loop:   r('rotor_loop', 1, 2.0, 'enemy', 0.45, 6, 3, { loop: true, ref: 10, roll: 1.4, note: '4 旋翼失谐；pitch 随速度' }),
  wasp_telegraph:    r('chirp_up', 2, 0.60, 'enemy', 0.55, 3, 4, { ref: 12, roll: 1.2, note: '380→1200Hz 锁定啁啾' }),
  wasp_shot:         r('pulse_zap', 3, 0.25, 'enemy', 0.60, 6, 3, { ref: 12, roll: 1.2 }),
  wasp_die:          r('explosion_small', 2, 1.10, 'enemy', 0.80, 3, 4, { ir: 'out', ref: 20, roll: 1.0, note: '爆裂+坠毁旋翼' }),

  // ——— Hound quadruped ———
  hound_servo_loop:  r('servo_loop', 1, 1.6, 'enemy', 0.35, 4, 2, { loop: true, ref: 8, roll: 1.4 }),
  hound_step:        r('claw_step', 3, 0.18, 'enemy', 0.45, 6, 2, { ref: 8, roll: 1.3, note: '与步态相位对齐' }),
  hound_growl:       r('servo_surge', 2, 0.55, 'enemy', 0.50, 3, 3, { ref: 10, roll: 1.2 }),
  hound_telegraph:   r('coil_whine', 2, 0.45, 'enemy', 0.60, 3, 4, { ref: 10, roll: 1.2 }),
  hound_bite:        r('mech_bite', 2, 0.30, 'enemy', 0.70, 3, 4, { ref: 8, roll: 1.2 }),
  hound_shot:        r('pulse_zap', 3, 0.22, 'enemy', 0.55, 6, 3, { ref: 14, roll: 1.2 }),
  hound_die:         r('explosion_small', 2, 1.30, 'enemy', 0.85, 3, 4, { ir: 'out', ref: 20, roll: 1.0, note: '电火花+垮塌' }),

  // ——— Sentry turret ———
  sentry_servo:      r('servo_loop', 2, 0.30, 'enemy', 0.40, 3, 2, { ref: 10, roll: 1.3 }),
  sentry_telegraph:  r('lock_beeps', 2, 0.75, 'enemy', 0.60, 3, 4, { ref: 14, roll: 1.2, note: '双音锁定 beep' }),
  sentry_shot:       r('pulse_zap_heavy', 3, 0.30, 'enemy', 0.70, 6, 4, { ref: 16, roll: 1.1 }),
  sentry_die:        r('power_down', 1, 1.40, 'enemy', 0.80, 2, 4, { ir: 'out', ref: 20, roll: 1.0, note: '断电垮塌' }),

  // ——— Shared combat ———
  enemy_alert:       r('alert_blip', 1, 0.35, 'enemy', 0.50, 3, 4, { ref: 16, roll: 1.2 }),
  bolt_flyby:        r('whoosh', 2, 0.30, 'enemy', 0.45, 6, 2, { ref: 3, roll: 2.0 }),
  explosion_small:   r('explosion_small', 2, 1.10, 'enemy', 0.85, 3, 4, { ir: 'out', ref: 22, roll: 1.0 }),
  explosion_large:   r('explosion_large', 2, 1.80, 'enemy', 0.95, 2, 5, { ir: 'out', ref: 30, roll: 0.9, note: '次低频+碎片' }),

  // ——— Environment & ambience ———
  rain_loop:         r('rain_bed', 1, 4.0, 'amb', 0.40, 1, 2, { loop: true, boot: true, note: '暴雨底噪' }),
  rain_roof_loop:    r('rain_bed_roof', 1, 4.0, 'amb', 0.35, 1, 2, { loop: true, note: '室内低通雨声' }),
  wind_loop:         r('wind', 1, 6.0, 'amb', 0.30, 1, 1, { loop: true }),
  sea_loop:          r('sea_surge', 1, 8.0, 'amb', 0.35, 1, 1, { loop: true }),
  shed_hum_loop:     r('hum_50', 1, 2.0, 'amb', 0.25, 3, 1, { loop: true, ref: 9, roll: 1.2, note: '装配仓/变电嗡鸣（空间）' }),
  pulse_hum_loop:    r('pulse_hum', 1, 2.0, 'amb', 0.30, 3, 2, { loop: true, ref: 7, roll: 1.5, note: '中继节点脉冲谐波（空间，靠近升调）' }),
  thunder_far:       r('thunder_far', 3, 4.0, 'amb', 0.55, 2, 2, { ir: 'out', ref: 999, roll: 0, note: '1.5–4s 低通滚雷' }),
  thunder_near:      r('thunder_near', 2, 5.0, 'amb', 0.90, 1, 4, { ir: 'out', ref: 999, roll: 0, note: '炸裂+长尾（触发闪电染色）' }),
  relay_sever_loop:  r('arc_cut', 1, 1.0, 'amb', 0.50, 1, 3, { loop: true, note: '按住 E 切割电弧' }),
  relay_cut_done:    r('power_down', 1, 1.60, 'amb', 0.75, 1, 5, { ir: 'both', note: '断电下扫+确认和弦' }),
  relay_alarm_loop:  r('alarm_klaxon', 1, 1.20, 'amb', 0.40, 1, 2, { loop: true }),
  extraction_horn:   r('boat_horn', 1, 1.80, 'amb', 0.60, 1, 4, { ir: 'out', ref: 40, roll: 0.8 }),
  boat_engine_loop:  r('engine_chug', 1, 2.0, 'amb', 0.45, 1, 3, { loop: true, ref: 14, roll: 1.2 }),

  // ——— UI ———
  ui_hover:          r('ui_blip', 1, 0.05, 'ui', 0.25, 2, 1, {}),
  ui_click:          r('ui_click', 1, 0.08, 'ui', 0.45, 2, 2, {}),
  ui_back:           r('ui_back', 1, 0.10, 'ui', 0.40, 2, 2, {}),
  hitmarker:         r('hitmarker', 1, 0.06, 'ui', 0.40, 4, 3, { boot: true }),
  hitmarker_crit:    r('hitmarker_crit', 1, 0.08, 'ui', 0.50, 4, 3, {}),
  kill_confirm:      r('kill_confirm', 1, 0.18, 'ui', 0.50, 3, 3, {}),
  objective_sting:   r('sting', 1, 0.80, 'ui', 0.50, 1, 4, { boot: true, ir: 'both' }),
  radio_in:          r('radio_squelch', 1, 0.14, 'ui', 0.35, 2, 3, { boot: true }),
  radio_out:         r('radio_squelch', 1, 0.12, 'ui', 0.35, 2, 3, {}),

  // ——— Music: 5 phase-locked stems (D minor, 92 BPM) ———
  mus_drone: r('music_stem', 1, 16.0, 'music', 0.50, 1, 1, { loop: true, note: '低音持续' }),
  mus_ost:   r('music_stem', 1, 16.0, 'music', 0.45, 1, 1, { loop: true, note: '固定音型' }),
  mus_perc:  r('music_stem', 1, 8.0,  'music', 0.50, 1, 1, { loop: true, note: '打击脉冲' }),
  mus_brass: r('music_stem', 1, 16.0, 'music', 0.45, 1, 1, { loop: true, note: '铜管铺底' }),
  mus_motif: r('music_stem', 1, 16.0, 'music', 0.45, 1, 1, { loop: true, note: '主题动机' }),

  // ——— Synthetic convolution impulse responses ———
  ir_outdoor: r('ir_outdoor', 1, 2.2, 'amb', 0.5, 0, 0, { note: '户外脉冲响应' }),
  ir_shed:    r('ir_shed',    1, 1.4, 'amb', 0.5, 0, 0, { note: '仓内脉冲响应' }),
});

export const AUDIO_NAMES = Object.freeze(Object.keys(AUDIO_TABLE));
