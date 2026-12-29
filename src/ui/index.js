// ui (hud) — Phase 7: unified cold-cyan / amber industrial line-grid interface across title, in-game HUD, pause menu,
// radio subtitles, death overlay and debrief. Phase 12: touch layout (floating stick, FIRE hold+drag, ADS tap-toggle,
// action buttons, rotate-to-landscape overlay, fullscreen entry) driven by the resolved touch mode (?touch / coarse / UA).
// Pure DOM + CSS (system fonts only, zero external assets). Reads public state snapshots (game.hud, player/weapon
// getters, input.state) and reacts to Event Bus feedback (player:hitEnemy hitmarkers, player:hit damage flash &
// direction, radio:line subtitles). Never mutates gameplay.

import { createFullscreen } from '../core/fullscreen.js';

export const implemented = true;
export const phase = 7;

const CSS = `
#ui-root { position: fixed; inset: 0; z-index: 10; pointer-events: none; user-select: none; -webkit-user-select: none;
  font-family: ui-monospace, "Cascadia Mono", Consolas, "Microsoft YaHei", monospace; color: #cfe8f5; }
#ui-root * { box-sizing: border-box; }
#ui-root button { -webkit-tap-highlight-color: transparent; }
#ui-root .panel { background: rgba(5, 12, 18, 0.74); border: 1px solid rgba(53, 224, 255, 0.28); }
#ui-root .clip { clip-path: polygon(10px 0, 100% 0, 100% calc(100% - 10px), calc(100% - 10px) 100%, 0 100%, 0 10px); }
#ui-root .k { color: #6f93a8; font-size: 10px; letter-spacing: 0.22em; }
#ui-root .amber { color: #ffb45e; } #ui-root .cy { color: #35e0ff; } #ui-root .red { color: #ff5a48; }

/* ————— HUD ————— */
#hud { position: absolute; inset: 0; }
#hud.intro-mode > :not(#hud-intro) { display: none !important; }
#hud.debrief-mode > :not(#hud-frame) { display: none !important; }
#hud .scan { position: absolute; inset: 0; pointer-events: none;
  background: radial-gradient(ellipse at center, rgba(0,0,0,0) 58%, rgba(2, 7, 11, 0.42) 100%); }
#hud-dmg { position: absolute; inset: 0; pointer-events: none; opacity: 0;
  background: radial-gradient(ellipse at center, rgba(255, 40, 30, 0) 42%, rgba(255, 46, 32, 0.55) 100%); }
#hud-frame { position: absolute; inset: 10px; border: 1px solid rgba(53, 224, 255, 0.10); pointer-events: none;
  clip-path: polygon(14px 0, 100% 0, 100% calc(100% - 14px), calc(100% - 14px) 100%, 0 100%, 0 14px); }
#hud-frame::before, #hud-frame::after { content: ""; position: absolute; width: 22px; height: 22px; border: 1px solid rgba(53, 224, 255, 0.55); }
#hud-frame::before { left: 0; top: 0; border-right: none; border-bottom: none; }
#hud-frame::after { right: 0; bottom: 0; border-left: none; border-top: none; }

#hud-obj { position: absolute; top: 16px; left: 50%; transform: translateX(-50%); min-width: 300px; max-width: 52vw; padding: 7px 18px 8px;
  text-align: center; }
#hud-obj .row1 { font-size: 10px; letter-spacing: 0.3em; color: #35e0ff; opacity: 0.9; }
#hud-obj .row2 { margin-top: 3px; font-size: 15px; letter-spacing: 0.08em; color: #e8f6ff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#hud-obj .row2 .dist { color: #ffb45e; margin-left: 12px; font-size: 13px; letter-spacing: 0.05em; }
#hud-obj .row3 { margin-top: 3px; font-size: 10px; letter-spacing: 0.24em; color: #7fa3b7; min-height: 12px; }
#hud-obj.locked { border-color: rgba(255, 88, 68, 0.65); }
#hud-obj.locked .row1, #hud-obj.locked .row3 { color: #ff5a48; }
#hud-obj.holding { border-color: rgba(255, 180, 94, 0.7); }
#hud-obj.holding .row3 { color: #ffb45e; }

#hud-tl { position: absolute; left: 22px; top: 20px; padding: 8px 12px 9px; font-size: 12px; line-height: 1.65; min-width: 150px; }
#hud-tl .tl { display: flex; justify-content: space-between; gap: 16px; white-space: nowrap; }
#hud-tl .tl span:first-child { color: #6f93a8; font-size: 10px; letter-spacing: 0.2em; line-height: 20px; }
#hud-tl .tl span:last-child { color: #d9f1ff; letter-spacing: 0.06em; }
#hud-tl .tl.hot span:last-child { color: #ffb45e; }

#hud-hp { position: absolute; left: 22px; bottom: 20px; width: 236px; padding: 8px 12px 10px; }
#hud-hp .hp-top { display: flex; align-items: baseline; gap: 8px; }
#hud-hp .hp-num { font-size: 26px; font-weight: 700; letter-spacing: 0.04em; color: #e8f6ff; line-height: 1; }
#hud-hp .hp-bar { margin-top: 6px; height: 7px; background: rgba(53, 224, 255, 0.12); position: relative; overflow: hidden; }
#hud-hp .hp-fill { position: absolute; left: 0; top: 0; bottom: 0; width: 100%; background: linear-gradient(90deg, #1fb4d6, #35e0ff); }
#hud-hp.low .hp-fill { background: linear-gradient(90deg, #c6392b, #ff5a48); }
#hud-hp.low .hp-num { color: #ff6a58; }
#hud-hp .hp-hint { margin-left: auto; font-size: 10px; letter-spacing: 0.2em; color: #6f93a8; }

#hud-ammo { position: absolute; right: 22px; bottom: 20px; min-width: 210px; padding: 8px 14px 10px; text-align: right; }
#hud-ammo .am-mag { font-size: 34px; font-weight: 700; line-height: 1; letter-spacing: 0.02em; color: #e8f6ff; }
#hud-ammo .am-res { font-size: 15px; color: #8fb2c6; margin-left: 8px; }
#hud-ammo .am-sub { margin-top: 5px; font-size: 10px; letter-spacing: 0.22em; color: #6f93a8; }
#hud-ammo.low .am-mag { color: #ffb45e; }
#hud-ammo.empty .am-mag { color: #ff5a48; }
#hud-ammo.reload .am-sub { color: #ffb45e; }
#hud-ammo .am-bar { margin-top: 5px; height: 3px; background: rgba(53, 224, 255, 0.12); }
#hud-ammo .am-bar i { display: block; height: 100%; background: #35e0ff; width: 100%; }

/* crosshair */
#crosshair { position: absolute; left: 50%; top: 50%; width: 0; height: 0; --gap: 9px; opacity: 1; }
#crosshair i { position: absolute; background: rgba(226, 246, 255, 0.92); box-shadow: 0 0 3px rgba(53, 224, 255, 0.65); }
#crosshair .t { width: 2px; height: 7px; left: -1px; top: calc(-1 * var(--gap) - 7px); }
#crosshair .b { width: 2px; height: 7px; left: -1px; top: var(--gap); }
#crosshair .l { height: 2px; width: 7px; top: -1px; left: calc(-1 * var(--gap) - 7px); }
#crosshair .r { height: 2px; width: 7px; top: -1px; left: var(--gap); }
#crosshair .d { width: 2px; height: 2px; left: -1px; top: -1px; border-radius: 50%; }
#hitmarker { position: absolute; left: 50%; top: 50%; width: 0; height: 0; opacity: 0; }
#hitmarker i { position: absolute; width: 11px; height: 2px; background: #f2fbff; box-shadow: 0 0 6px rgba(53, 224, 255, 0.9); transform-origin: 0 50%; }
#hitmarker i:nth-child(1) { transform: translate(5px, 5px) rotate(45deg); }
#hitmarker i:nth-child(2) { transform: translate(-5px, 5px) rotate(135deg); }
#hitmarker i:nth-child(3) { transform: translate(-5px, -5px) rotate(225deg); }
#hitmarker i:nth-child(4) { transform: translate(5px, -5px) rotate(315deg); }
#hitmarker.crit i { background: #ffb45e; box-shadow: 0 0 8px rgba(255, 140, 60, 0.95); width: 14px; height: 2.5px; }
#hitmarker.kill i { background: #ff6a4a; box-shadow: 0 0 10px rgba(255, 90, 60, 1); width: 15px; height: 3px; }
#dmg-dir { position: absolute; left: 50%; top: 50%; width: 0; height: 0; }
#dmg-dir .arc { position: absolute; left: -26px; top: -118px; width: 52px; height: 10px; opacity: 0;
  border-top: 3px solid #ff5a48; border-radius: 50% 50% 0 0 / 100% 100% 0 0; filter: drop-shadow(0 0 6px rgba(255, 70, 50, 0.9));
  transform-origin: 26px 118px; }

/* hold prompt + radio */
#hud-prompt { position: absolute; left: 50%; bottom: 124px; transform: translateX(-50%); display: flex; align-items: center; gap: 12px;
  padding: 7px 16px 7px 10px; white-space: nowrap; }
#hud-prompt .ring { width: 34px; height: 34px; border-radius: 50%; position: relative; flex: none;
  background: conic-gradient(#35e0ff calc(var(--p, 0) * 1turn), rgba(53, 224, 255, 0.16) 0); }
#hud-prompt .ring::after { content: "E"; position: absolute; inset: 4px; border-radius: 50%; background: #061019; color: #bfe9ff;
  display: flex; align-items: center; justify-content: center; font-size: 14px; font-weight: 700; }
#hud-prompt.wait .ring { background: rgba(53, 224, 255, 0.14); }
#hud-prompt.wait .ring::after { content: "…"; }
#hud-prompt.locked { border-color: rgba(255, 88, 68, 0.65); }
#hud-prompt.locked .ring { background: conic-gradient(#ff5a48 calc(var(--p, 1) * 1turn), rgba(255, 90, 72, 0.15) 0); }
#hud-prompt.locked .ring::after { content: "×"; color: #ff8a7a; }
#hud-prompt .ptxt { font-size: 14px; letter-spacing: 0.12em; color: #eaf7ff; }
#hud-prompt .psub { font-size: 10px; letter-spacing: 0.2em; color: #ffb45e; margin-top: 2px; min-height: 12px; }
#hud-radio { position: absolute; left: 50%; bottom: 66px; transform: translateX(-50%); max-width: 62vw; padding: 6px 16px 8px; opacity: 0;
  text-align: center; transition: opacity 0.25s linear; }
#hud-radio .spk { font-size: 10px; letter-spacing: 0.32em; color: #ffb45e; }
#hud-radio .txt { margin-top: 3px; font-size: 14px; letter-spacing: 0.05em; color: #e6f4ff; line-height: 1.45; white-space: normal; }
#hud-hint { position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%); font-size: 10px; letter-spacing: 0.18em;
  color: rgba(150, 190, 210, 0.8); background: rgba(4, 10, 15, 0.55); padding: 4px 12px; border: 1px solid rgba(53, 224, 255, 0.14); }

/* intro letterbox */
#hud-intro { position: absolute; inset: 0; pointer-events: none; }
#hud-intro .bar { position: absolute; left: 0; right: 0; height: 11vh; background: #02060a; }
#hud-intro .bar.top { top: 0; border-bottom: 1px solid rgba(53, 224, 255, 0.28); }
#hud-intro .bar.bot { bottom: 0; border-top: 1px solid rgba(53, 224, 255, 0.28); }
#hud-intro .cap { position: absolute; left: 50%; bottom: calc(11vh + 18px); transform: translateX(-50%); text-align: center; }
#hud-intro .cap .c1 { font-size: 11px; letter-spacing: 0.4em; color: #35e0ff; }
#hud-intro .cap .c2 { margin-top: 5px; font-size: 13px; letter-spacing: 0.14em; color: #d6ecf8; }
#hud-intro .skip { position: absolute; right: 26px; bottom: calc(11vh + 16px); font-size: 10px; letter-spacing: 0.24em; color: #8fb2c6; }
#hud-intro .prog { position: absolute; left: 50%; bottom: calc(11vh + 6px); width: 220px; height: 2px; transform: translateX(-50%); background: rgba(53, 224, 255, 0.2); }
#hud-intro .prog i { display: block; height: 100%; background: #35e0ff; width: 0; }

/* dead overlay */
#hud-dead { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(20, 2, 2, 0.42); }
#hud-dead .box { text-align: center; padding: 18px 42px 20px; border: 1px solid rgba(255, 90, 72, 0.6); background: rgba(10, 4, 4, 0.78); }
#hud-dead .d1 { font-size: 24px; letter-spacing: 0.42em; color: #ff5a48; text-indent: 0.42em; }
#hud-dead .d2 { margin-top: 6px; font-size: 11px; letter-spacing: 0.28em; color: #d9a39a; }
#hud-dead .d3 { margin-top: 10px; font-size: 13px; letter-spacing: 0.16em; color: #ffe2dc; }

/* ————— Title ————— */
#title { position: absolute; inset: 0; pointer-events: auto; background: linear-gradient(90deg, rgba(3, 8, 12, 0.86) 0%, rgba(3, 8, 12, 0.5) 44%, rgba(3, 8, 12, 0.06) 100%); }
#title .grid { position: absolute; inset: 0; opacity: 0.5; pointer-events: none;
  background-image: linear-gradient(rgba(53, 224, 255, 0.055) 1px, transparent 1px), linear-gradient(90deg, rgba(53, 224, 255, 0.055) 1px, transparent 1px);
  background-size: 48px 48px; mask-image: linear-gradient(90deg, #000 0%, transparent 70%); -webkit-mask-image: linear-gradient(90deg, #000 0%, transparent 70%); }
#title .wrap { position: absolute; left: 6vw; top: 50%; transform: translateY(-50%); width: min(560px, 82vw); }
#title .eyebrow { font-size: 11px; letter-spacing: 0.42em; color: #35e0ff; }
#title h1 { margin: 10px 0 0; font-size: clamp(30px, 4.1vw, 52px); letter-spacing: 0.13em; font-weight: 800; color: #eef9ff; line-height: 1.05; white-space: nowrap; text-shadow: 0 0 26px rgba(53, 224, 255, 0.35); }
#title .h1cn { margin-top: 6px; font-size: clamp(16px, 2vw, 24px); letter-spacing: 0.5em; color: #9fd8ee; }
#title .rule { margin: 16px 0 14px; height: 1px; background: linear-gradient(90deg, #35e0ff, rgba(53, 224, 255, 0)); }
#title .brief { font-size: 13px; line-height: 1.8; color: #b9d5e4; letter-spacing: 0.04em; max-width: 470px; }
#title .brief b { color: #ffb45e; font-weight: 600; }
#title .btns { margin-top: 22px; display: flex; gap: 14px; flex-wrap: wrap; }
#ui-root button.ui-btn { pointer-events: auto; cursor: pointer; font: inherit; letter-spacing: 0.24em; color: #dff6ff; background: rgba(8, 22, 32, 0.78);
  border: 1px solid rgba(53, 224, 255, 0.5); padding: 11px 26px; font-size: 14px; clip-path: polygon(12px 0, 100% 0, 100% calc(100% - 12px), calc(100% - 12px) 100%, 0 100%, 0 12px);
  transition: background 0.12s linear, color 0.12s linear; }
#ui-root button.ui-btn:hover { background: rgba(53, 224, 255, 0.2); color: #ffffff; }
#ui-root button.ui-btn.primary { background: #35e0ff; color: #03131a; border-color: #35e0ff; font-weight: 700; }
#ui-root button.ui-btn.primary:hover { background: #7fecff; }
#ui-root button.ui-btn.ghost { border-color: rgba(255, 180, 94, 0.55); color: #ffd7a6; }
#ui-root button.ui-btn.ghost:hover { background: rgba(255, 180, 94, 0.18); }
#title .keys { margin-top: 24px; display: flex; flex-wrap: wrap; gap: 8px 18px; font-size: 11px; color: #7fa3b7; letter-spacing: 0.1em; }
#title .keys b { color: #cfe8f5; font-weight: 600; }
#title .touch-keys { display: none; }
#title .touch-keys b { color: #cfe8f5; font-weight: 600; }
#title .foot { position: absolute; left: 6vw; bottom: 20px; font-size: 10px; letter-spacing: 0.26em; color: #567486; }
#title .corner { position: absolute; right: 26px; top: 22px; text-align: right; font-size: 10px; letter-spacing: 0.26em; color: #6f93a8; line-height: 1.8; }
#title .corner b { color: #ffb45e; font-weight: 600; }

/* ————— Pause ————— */
#pause { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; pointer-events: auto; background: rgba(2, 6, 10, 0.62); }
#pause .box { width: min(520px, 88vw); padding: 22px 26px 24px; }
#pause .ph { display: flex; align-items: baseline; justify-content: space-between; border-bottom: 1px solid rgba(53, 224, 255, 0.25); padding-bottom: 10px; }
#pause .ph .t1 { font-size: 18px; letter-spacing: 0.34em; color: #35e0ff; }
#pause .ph .t2 { font-size: 10px; letter-spacing: 0.28em; color: #6f93a8; }
#pause .sec { margin-top: 16px; }
#pause .sec .lab { font-size: 10px; letter-spacing: 0.26em; color: #6f93a8; margin-bottom: 7px; }
#pause .qrow { display: flex; gap: 8px; flex-wrap: wrap; }
#pause .qbtn { pointer-events: auto; cursor: pointer; font: inherit; font-size: 12px; letter-spacing: 0.16em; padding: 7px 14px; color: #bfe0ee;
  background: rgba(8, 20, 30, 0.8); border: 1px solid rgba(53, 224, 255, 0.3); }
#pause .qbtn.active { background: rgba(53, 224, 255, 0.22); border-color: #35e0ff; color: #ffffff; }
#pause .srow { display: flex; align-items: center; gap: 12px; }
#pause input[type=range] { pointer-events: auto; flex: 1; accent-color: #35e0ff; }
#pause .sval { min-width: 52px; text-align: right; font-size: 12px; color: #ffb45e; letter-spacing: 0.08em; }
#pause .row { display: flex; gap: 12px; margin-top: 20px; align-items: center; flex-wrap: wrap; }
#pause .hint { margin-top: 14px; font-size: 10px; letter-spacing: 0.14em; color: #6f93a8; line-height: 1.7; }
#pause .touch-hint { display: none; }

/* ————— Debrief ————— */
#debrief { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; pointer-events: auto; background: rgba(2, 7, 11, 0.66); }
#debrief .box { width: min(640px, 92vw); padding: 22px 28px 24px; }
#debrief .dh { display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid rgba(53, 224, 255, 0.25); padding-bottom: 10px; }
#debrief .dh .t1 { font-size: 18px; letter-spacing: 0.3em; color: #35e0ff; }
#debrief .dh .t2 { font-size: 10px; letter-spacing: 0.26em; color: #6f93a8; }
#debrief .grade { display: flex; align-items: center; gap: 20px; margin-top: 16px; }
#debrief .gletter { width: 74px; height: 74px; display: flex; align-items: center; justify-content: center; font-size: 44px; font-weight: 800; color: #03131a;
  background: linear-gradient(135deg, #35e0ff, #7fecff); clip-path: polygon(12px 0, 100% 0, 100% calc(100% - 12px), calc(100% - 12px) 100%, 0 100%, 0 12px); }
#debrief .gletter.gA { background: linear-gradient(135deg, #2bd0a0, #7ff0c8); }
#debrief .gletter.gB { background: linear-gradient(135deg, #ffb45e, #ffd7a0); }
#debrief .gletter.gC { background: linear-gradient(135deg, #b07a52, #d6a37c); }
#debrief .gtext .g1 { font-size: 16px; letter-spacing: 0.14em; color: #eef9ff; }
#debrief .gtext .g2 { margin-top: 4px; font-size: 11px; letter-spacing: 0.14em; color: #8fb2c6; }
#debrief .stats { margin-top: 16px; display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
#debrief .stat { border: 1px solid rgba(53, 224, 255, 0.18); background: rgba(6, 16, 24, 0.6); padding: 8px 10px; }
#debrief .stat .sk { font-size: 10px; letter-spacing: 0.22em; color: #6f93a8; }
#debrief .stat .sv { margin-top: 4px; font-size: 20px; font-weight: 700; color: #e8f6ff; letter-spacing: 0.04em; }
#debrief .stat .sv small { font-size: 11px; color: #8fb2c6; font-weight: 400; margin-left: 3px; }
#debrief .row { display: flex; gap: 14px; align-items: center; margin-top: 18px; }
#debrief .tail { margin-left: auto; font-size: 10px; letter-spacing: 0.22em; color: #6f93a8; }

/* ————— Touch controls (Phase 12) ————— */
#touch { position: absolute; inset: 0; pointer-events: none; --sb: clamp(80px, 30vmin, 128px); --fire: clamp(66px, 21vmin, 104px); --ads: clamp(48px, 15vmin, 74px);
  --jmp: clamp(46px, 14vmin, 68px); --rel: clamp(44px, 13vmin, 62px); --mel: clamp(46px, 14vmin, 68px); --cro: clamp(44px, 13vmin, 62px); --pal: clamp(42px, 11vmin, 52px);
  --sl: env(safe-area-inset-left, 0px); --sr: env(safe-area-inset-right, 0px); --st: env(safe-area-inset-top, 0px); --sbm: env(safe-area-inset-bottom, 0px); }
#touch .tbtn { pointer-events: auto; position: absolute; border-radius: 50%; border: 1px solid rgba(53, 224, 255, 0.5); background: rgba(6, 16, 24, 0.4);
  color: #dff6ff; display: flex; flex-direction: column; align-items: center; justify-content: center; touch-action: none; -webkit-tap-highlight-color: transparent;
  font-size: 10px; letter-spacing: 0.06em; line-height: 1.1; text-align: center; box-shadow: inset 0 0 18px rgba(53, 224, 255, 0.08); }
#touch .tbtn b { font-weight: 700; font-size: 12px; pointer-events: none; }
#touch .tbtn small { margin-top: 1px; font-weight: 400; font-size: 8px; color: #8fb2c6; letter-spacing: 0.04em; pointer-events: none; }
#touch .tbtn.on { background: rgba(53, 224, 255, 0.34); border-color: #7fecff; box-shadow: 0 0 14px rgba(53, 224, 255, 0.5); }
#touch .tbtn.fire { right: calc(14px + var(--sr)); bottom: calc(16px + var(--sbm)); width: var(--fire); height: var(--fire); border-color: rgba(255, 110, 90, 0.75); background: rgba(40, 12, 10, 0.42); }
#touch .tbtn.fire b { font-size: 14px; letter-spacing: 0.12em; }
#touch .tbtn.fire.on { background: rgba(255, 100, 76, 0.42); border-color: #ff8a72; box-shadow: 0 0 18px rgba(255, 90, 60, 0.55); }
#touch .tbtn.jump { right: calc(14px + var(--fire) + 10px + var(--sr)); bottom: calc(16px + var(--sbm)); width: var(--jmp); height: var(--jmp); }
#touch .tbtn.ads { right: calc(14px + var(--fire) + var(--jmp) + 18px + var(--sr)); bottom: calc(14px + var(--sbm)); width: var(--ads); height: var(--ads); border-color: rgba(255, 180, 94, 0.65); }
#touch .tbtn.ads.on { background: rgba(255, 180, 94, 0.42); border-color: #ffd7a6; box-shadow: 0 0 16px rgba(255, 180, 94, 0.6); color: #ffffff; }
#touch .tbtn.ads.on small { color: #fff3e0; }
#touch .tbtn.reload { right: calc(14px + var(--sr)); bottom: calc(16px + var(--fire) + 8px + var(--sbm)); width: var(--rel); height: var(--rel); }
#touch .tbtn.melee { right: calc(14px + var(--fire) + 10px + var(--sr)); bottom: calc(16px + var(--jmp) + 8px + var(--sbm)); width: var(--mel); height: var(--mel); border-color: rgba(255, 180, 94, 0.5); }
#touch .tbtn.crouch { left: calc(16px + var(--sb) + 10px + var(--sl)); bottom: calc(18px + var(--sbm)); width: var(--cro); height: var(--cro); }
#touch .tbtn.crouch.on { background: rgba(53, 224, 255, 0.34); border-color: #7fecff; }
#touch .tbtn.interact { left: calc(18px + var(--sl)); bottom: calc(14px + var(--sb) + 10px + var(--sbm)); width: var(--mel); height: var(--mel); border-color: rgba(255, 180, 94, 0.7); opacity: 0.72; }
#touch .tbtn.interact.hot { opacity: 1; border-color: #ffd7a6; box-shadow: 0 0 16px rgba(255, 180, 94, 0.45); }
#touch .tbtn.interact.on { background: rgba(255, 180, 94, 0.38); border-color: #ffd7a6; opacity: 1; }
#touch .tbtn.pause { right: calc(12px + var(--sr)); top: calc(10px + var(--st)); width: var(--pal); height: var(--pal); border-radius: 8px; border-color: rgba(53, 224, 255, 0.4); }
#touch .stick { position: absolute; left: calc(18px + var(--sl)); bottom: calc(14px + var(--sbm)); width: var(--sb); height: var(--sb); border-radius: 50%; border: 1px dashed rgba(53, 224, 255, 0.34);
  background: radial-gradient(circle, rgba(53, 224, 255, 0.08) 0%, rgba(53, 224, 255, 0.02) 70%); }
#touch .stick.live { border-style: solid; border-color: rgba(53, 224, 255, 0.7); background: radial-gradient(circle, rgba(53, 224, 255, 0.16) 0%, rgba(53, 224, 255, 0.04) 70%); bottom: auto; }
#touch .stick .knob { position: absolute; left: 50%; top: 50%; width: 42%; height: 42%; margin: -21% 0 0 -21%; border-radius: 50%; background: rgba(53, 224, 255, 0.34); border: 1px solid rgba(127, 236, 255, 0.85); box-shadow: 0 0 12px rgba(53, 224, 255, 0.45); pointer-events: none; }
#touch .stick.live .knob { background: rgba(53, 224, 255, 0.55); }
#touch .stick .slab { position: absolute; left: 0; right: 0; bottom: 9%; text-align: center; font-size: 8px; letter-spacing: 0.3em; color: rgba(143, 178, 198, 0.75); pointer-events: none; }

/* rotate to landscape overlay (portrait + touch only) */
#rotate-hint { position: absolute; inset: 0; z-index: 40; pointer-events: auto; display: flex; flex-direction: column; align-items: center; justify-content: center;
  background: radial-gradient(ellipse at center, #0b1620 0%, #05080b 75%); text-align: center; }
#rotate-hint .phone { width: 54px; height: 92px; border: 2px solid #35e0ff; border-radius: 10px; margin-bottom: 24px; position: relative; animation: rot-hint 1.9s ease-in-out infinite; }
#rotate-hint .phone::after { content: ""; position: absolute; left: 50%; bottom: 5px; width: 16px; height: 2px; margin-left: -8px; background: #35e0ff; border-radius: 1px; }
@keyframes rot-hint { 0%, 18% { transform: rotate(0deg); } 55%, 100% { transform: rotate(-90deg); } }
#rotate-hint .rt1 { font-size: 18px; letter-spacing: 0.3em; text-indent: 0.3em; color: #e8f6ff; }
#rotate-hint .rt2 { margin-top: 8px; font-size: 10px; letter-spacing: 0.24em; color: #6f93a8; }
#tdbg { position: absolute; left: 50%; top: calc(4px + env(safe-area-inset-top, 0px)); transform: translateX(-50%); z-index: 45; padding: 3px 9px;
  font-size: 10px; line-height: 1.45; color: #ffe2b0; background: rgba(8, 14, 20, 0.84); border: 1px solid rgba(255, 180, 94, 0.45);
  white-space: pre; pointer-events: none; text-align: center; }

/* ————— Touch-mode layout: compact HUD & menus, gated by #ui-root.touch-ui ————— */
#ui-root.touch-ui #hud-frame { inset: 5px; }
#ui-root.touch-ui #hud-tl { left: calc(10px + env(safe-area-inset-left, 0px)); top: calc(8px + env(safe-area-inset-top, 0px)); padding: 4px 8px 5px; font-size: 10px; line-height: 1.45; min-width: 0; }
#ui-root.touch-ui #hud-tl .tl { gap: 10px; }
#ui-root.touch-ui #hud-tl .tl span:first-child { font-size: 8px; letter-spacing: 0.14em; line-height: 15px; }
#ui-root.touch-ui #hud-obj { top: calc(6px + env(safe-area-inset-top, 0px)); min-width: 0; max-width: 42vw; padding: 4px 12px 5px; }
#ui-root.touch-ui #hud-obj .row1 { font-size: 8px; letter-spacing: 0.22em; }
#ui-root.touch-ui #hud-obj .row2 { font-size: 11px; margin-top: 1px; }
#ui-root.touch-ui #hud-obj .row2 .dist { font-size: 10px; margin-left: 8px; }
#ui-root.touch-ui #hud-obj .row3 { font-size: 8px; letter-spacing: 0.14em; margin-top: 1px; min-height: 10px; }
#ui-root.touch-ui #hud-hp { left: calc(10px + env(safe-area-inset-left, 0px)); top: calc(68px + env(safe-area-inset-top, 0px)); bottom: auto; width: 150px; padding: 4px 8px 5px; }
#ui-root.touch-ui #hud-hp .hp-num { font-size: 18px; }
#ui-root.touch-ui #hud-hp .hp-bar { height: 5px; margin-top: 3px; }
#ui-root.touch-ui #hud-hp .hp-hint { font-size: 8px; letter-spacing: 0.08em; }
#ui-root.touch-ui #hud-hp .k { font-size: 8px; letter-spacing: 0.12em; }
#ui-root.touch-ui #hud-ammo { right: calc(10px + env(safe-area-inset-right, 0px)); top: calc(58px + env(safe-area-inset-top, 0px)); bottom: auto; min-width: 0; width: 156px; padding: 4px 10px 5px; }
#ui-root.touch-ui #hud-ammo .am-mag { font-size: 22px; }
#ui-root.touch-ui #hud-ammo .am-res { font-size: 11px; margin-left: 4px; }
#ui-root.touch-ui #hud-ammo .am-sub { margin-top: 2px; font-size: 8px; letter-spacing: 0.08em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#ui-root.touch-ui #hud-ammo .am-bar { margin-top: 3px; height: 2px; }
#ui-root.touch-ui #hud-radio { left: 50%; bottom: calc(10px + env(safe-area-inset-bottom, 0px)); max-width: 40vw; padding: 4px 10px 5px; }
#ui-root.touch-ui #hud-radio .spk { font-size: 8px; letter-spacing: 0.22em; }
#ui-root.touch-ui #hud-radio .txt { font-size: 11px; margin-top: 1px; line-height: 1.35; }
#ui-root.touch-ui #hud-prompt { bottom: calc(112px + env(safe-area-inset-bottom, 0px)); padding: 5px 12px 5px 8px; gap: 8px; }
#ui-root.touch-ui #hud-prompt .ring { width: 28px; height: 28px; }
#ui-root.touch-ui #hud-prompt .ring::after { inset: 3px; font-size: 12px; }
#ui-root.touch-ui #hud-prompt .ptxt { font-size: 12px; letter-spacing: 0.06em; }
#ui-root.touch-ui #hud-prompt .psub { font-size: 8px; letter-spacing: 0.1em; }
#ui-root.touch-ui #hud-hint { display: none !important; }
#ui-root.touch-ui #hud-intro .cap .c1 { font-size: 9px; }
#ui-root.touch-ui #hud-intro .cap .c2 { font-size: 11px; }
#ui-root.touch-ui #hud-intro .skip { font-size: 9px; right: 14px; }
#ui-root.touch-ui #title .grid { background-size: 36px 36px; }
#ui-root.touch-ui #title .wrap { left: 5vw; width: min(560px, 68vw); }
#ui-root.touch-ui #title .eyebrow { font-size: 9px; letter-spacing: 0.3em; }
#ui-root.touch-ui #title h1 { margin-top: 4px; font-size: clamp(22px, 4.4vw, 44px); }
#ui-root.touch-ui #title .h1cn { margin-top: 2px; font-size: clamp(12px, 1.8vw, 20px); letter-spacing: 0.4em; }
#ui-root.touch-ui #title .rule { margin: 8px 0; }
#ui-root.touch-ui #title .brief { font-size: 11px; line-height: 1.55; max-width: 460px; }
#ui-root.touch-ui #title .btns { margin-top: 12px; gap: 10px; }
#ui-root.touch-ui #title .keys { display: none; }
#ui-root.touch-ui #title .touch-keys { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 10px; font-size: 9px; color: #7fa3b7; letter-spacing: 0.05em; }
#ui-root.touch-ui #title .foot { left: 5vw; bottom: calc(8px + env(safe-area-inset-bottom, 0px)); font-size: 8px; letter-spacing: 0.18em; }
#ui-root.touch-ui #title .corner { right: calc(12px + env(safe-area-inset-right, 0px)); top: calc(10px + env(safe-area-inset-top, 0px)); font-size: 8px; letter-spacing: 0.18em; line-height: 1.6; }
#ui-root.touch-ui button.ui-btn { min-height: 42px; padding: 10px 20px; }
#ui-root.touch-ui #pause .box { width: min(600px, 94vw); padding: 12px 16px 14px; }
#ui-root.touch-ui #pause .ph { padding-bottom: 6px; }
#ui-root.touch-ui #pause .ph .t1 { font-size: 15px; letter-spacing: 0.26em; }
#ui-root.touch-ui #pause .sec { margin-top: 10px; }
#ui-root.touch-ui #pause .sec .lab { margin-bottom: 4px; font-size: 9px; }
#ui-root.touch-ui #pause .qbtn { min-height: 36px; padding: 8px 12px; font-size: 11px; }
#ui-root.touch-ui #pause .row { margin-top: 12px; gap: 8px; }
#ui-root.touch-ui #pause .hint { display: none; }
#ui-root.touch-ui #pause .touch-hint { display: block; margin-top: 8px; font-size: 9px; letter-spacing: 0.08em; color: #6f93a8; line-height: 1.6; }
#ui-root.touch-ui #debrief .box { width: min(620px, 94vw); padding: 12px 16px 14px; }
#ui-root.touch-ui #debrief .grade { margin-top: 8px; gap: 12px; }
#ui-root.touch-ui #debrief .gletter { width: 54px; height: 54px; font-size: 30px; }
#ui-root.touch-ui #debrief .stats { margin-top: 8px; gap: 5px; }
#ui-root.touch-ui #debrief .stat { padding: 4px 8px; }
#ui-root.touch-ui #debrief .stat .sv { font-size: 15px; margin-top: 1px; }
#ui-root.touch-ui #debrief .row { margin-top: 10px; }
`;

function fmtTime(s) {
  const t = Math.max(0, Math.floor(s));
  const m = Math.floor(t / 60), ss = t % 60;
  return String(m).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
}

export function create(G) {
  const doc = document;
  if (!G.fullscreen) createFullscreen(G);
  if (!doc.getElementById('ui-style')) {
    const st = doc.createElement('style'); st.id = 'ui-style'; st.textContent = CSS;
    doc.head.appendChild(st);
  }
  const root = doc.createElement('div');
  root.id = 'ui-root';
  root.innerHTML = `
    <div id="hud" hidden>
      <div class="scan"></div>
      <div id="hud-frame"></div>
      <div id="hud-dmg"></div>
      <div id="hud-obj" class="panel clip">
        <div class="row1" id="obj-r1">◆ 目标</div>
        <div class="row2"><span id="obj-text"></span><span class="dist" id="obj-dist"></span></div>
        <div class="row3" id="obj-r3"></div>
      </div>
      <div id="hud-tl" class="panel clip">
        <div class="tl"><span>任务时间</span><span id="hud-time">00:00</span></div>
        <div class="tl"><span id="hud-wave-k">波次</span><span id="hud-wave">1 / 3</span></div>
        <div class="tl"><span>击杀</span><span id="hud-kills">0</span></div>
      </div>
      <div id="hud-hp" class="panel clip">
        <div class="hp-top"><span class="k">回路完整度</span><span class="hp-hint" id="hp-hint"></span><span class="hp-num" id="hp-num">100</span></div>
        <div class="hp-bar"><i class="hp-fill" id="hp-fill"></i></div>
      </div>
      <div id="hud-ammo" class="panel clip">
        <span class="am-mag" id="am-mag">30</span><span class="am-res">/ <span id="am-res">150</span></span>
        <div class="am-sub" id="am-sub">PR-9 暗涌 · 脉冲卡宾枪</div>
        <div class="am-bar"><i id="am-fill"></i></div>
      </div>
      <div id="crosshair"><i class="t"></i><i class="b"></i><i class="l"></i><i class="r"></i><i class="d"></i></div>
      <div id="hitmarker"><i></i><i></i><i></i><i></i></div>
      <div id="dmg-dir"><div class="arc"></div><div class="arc"></div><div class="arc"></div></div>
      <div id="hud-prompt" class="panel clip"><div class="ring"></div><div><div class="ptxt" id="pr-txt"></div><div class="psub" id="pr-sub"></div></div></div>
      <div id="hud-radio" class="panel clip"><div class="spk" id="radio-spk">[灯塔]</div><div class="txt" id="radio-txt"></div></div>
      <div id="hud-hint" hidden></div>
      <div id="hud-intro" hidden>
        <div class="bar top"></div><div class="bar bot"></div>
        <div class="cap"><div class="c1">TIDEGATE-7 · 潮门七号</div><div class="c2">回路切断小组 · 随艇登岸</div></div>
        <div class="skip">点击 / 空格 跳过</div>
        <div class="prog"><i id="intro-prog"></i></div>
      </div>
      <div id="hud-dead" hidden>
        <div class="box"><div class="d1">回路中断</div><div class="d2" id="dead-cause">SIGNAL LOST</div><div class="d3" id="dead-cd">重新接入 2.5 s</div></div>
      </div>
    </div>
    <div id="title" hidden>
      <div class="grid"></div>
      <div class="corner">TIDEGATE-7 · 潮门七号<br>潮汐脉冲能源中继站<br><b>封锁区 · 协议锁死</b></div>
      <div class="wrap">
        <div class="eyebrow">OFFSHORE PULSE RELAY STATION · TIDEGATE-7</div>
        <h1>PULSE PROTOCOL</h1>
        <div class="h1cn">脉冲协议</div>
        <div class="rule"></div>
        <div class="brief">黄金黄昏的暴雨里，站控 AI「潮汐协议」锁死整站并释放全部巡检机械。作为<b>回路切断小组</b>随艇工程师，你携带 <b>PR-9「暗涌」</b>登岸：物理切断 <b>S-1 · B-2 · J-3</b> 三座脉冲中继节点，再回到<b>栈桥南端</b>登艇撤离。</div>
        <div class="btns">
          <button class="ui-btn primary" id="btn-connect">接 入 ▸</button>
          <button class="ui-btn ghost" id="btn-endless">无尽防守</button>
          <button class="ui-btn" id="btn-fs-title">全屏</button>
        </div>
        <div class="keys"><span><b>WASD</b> 移动</span><span><b>鼠标</b> 视角 / 开火 / 瞄准</span><span><b>E</b> 按住交互</span><span><b>R</b> 换弹</span><span><b>F</b> 枪托近战</span><span><b>Esc / P</b> 暂停</span></div>
        <div class="touch-keys"><span><b>左半屏</b> 拖动移动 · 推满冲刺</span><span><b>右半屏</b> 滑动转向</span><span><b>FIRE</b> 按住连射 · 拖动跟枪</span><span><b>ADS</b> 点按开镜</span><span><b>Ⅱ</b> 暂停</span></div>
      </div>
      <div class="foot">ZERO EXTERNAL ASSETS · PROCEDURAL GEOMETRY / PBR / AUDIO · v1.1</div>
    </div>
    <div id="pause" hidden>
      <div class="box panel clip">
        <div class="ph"><div class="t1">协议挂起</div><div class="t2">PAUSED // 系统待命</div></div>
        <div class="sec"><div class="lab">画质档位 · QUALITY</div>
          <div class="qrow" id="pause-q">
            <button class="qbtn" data-q="low">低 LOW</button><button class="qbtn" data-q="medium">中 MEDIUM</button><button class="qbtn" data-q="high">高 HIGH</button><button class="qbtn" data-q="ultra">极致 ULTRA</button>
          </div></div>
        <div class="sec"><div class="lab">视角灵敏度 · SENSITIVITY</div>
          <div class="srow"><input type="range" id="pause-sens" min="40" max="200" step="5" value="100"><span class="sval" id="pause-sens-val">100%</span></div></div>
        <div class="row"><button class="ui-btn primary" id="btn-resume">继续行动</button><button class="ui-btn" id="btn-pause-restart">重新接入</button><button class="ui-btn" id="btn-fs-pause">全屏</button></div>
        <div class="hint">Esc / P 继续 · 点击画面可重新锁定鼠标 · 若浏览器拒绝 Pointer Lock，可按住左键拖拽转向、右键拖拽瞄准</div>
        <div class="touch-hint">左半屏拖动移动（推满向前冲刺）· 右半屏滑动转向 · 按住 FIRE 连射，按住时拖动手指可跟枪瞄准 · 点按 ADS 切换开镜（再次点按 / 换弹 / 近战 / 推满冲刺自动退出）· E 按住交互 · 点右上角 Ⅱ 暂停</div>
      </div>
    </div>
    <div id="debrief" hidden>
      <div class="box panel clip">
        <div class="dh"><div class="t1" id="db-title">任务结算</div><div class="t2" id="db-sub">DEBRIEF // TIDEGATE-7</div></div>
        <div class="grade"><div class="gletter" id="db-grade">A</div><div class="gtext"><div class="g1" id="db-line1"></div><div class="g2" id="db-line2"></div></div></div>
        <div class="stats" id="db-stats"></div>
        <div class="row"><button class="ui-btn primary" id="btn-restart">重新接入 ▸</button><span class="tail" id="db-tail"></span></div>
      </div>
    </div>
    <div id="touch" hidden>
      <div class="stick" id="t-stick"><i class="knob" id="t-knob"></i><span class="slab">MOVE</span></div>
      <div class="tbtn crouch" data-k="crouch"><b>蹲</b><small>CROUCH</small></div>
      <div class="tbtn interact" data-k="interact"><b>E</b><small>交互</small></div>
      <div class="tbtn ads" data-k="ads"><b>ADS</b><small>开镜</small></div>
      <div class="tbtn melee" data-k="melee"><b>近战</b><small>MELEE</small></div>
      <div class="tbtn reload" data-k="reload"><b>R</b><small>换弹</small></div>
      <div class="tbtn jump" data-k="jump"><b>跳</b><small>JUMP</small></div>
      <div class="tbtn fire" data-k="fire"><b>FIRE</b><small>连射·拖动跟枪</small></div>
      <div class="tbtn pause" data-k="pause"><b>Ⅱ</b></div>
    </div>
    <div id="rotate-hint" hidden>
      <div class="phone"></div>
      <div class="rt1">请横屏游玩</div>
      <div class="rt2">ROTATE TO LANDSCAPE · PULSE PROTOCOL</div>
    </div>
    <div id="tdbg" hidden></div>`;
  doc.body.appendChild(root);
  const $ = (id) => root.querySelector('#' + id);
  const el = {
    hud: $('hud'), dmg: $('hud-dmg'), frame: $('hud-frame'),
    obj: $('hud-obj'), objR1: $('obj-r1'), objText: $('obj-text'), objDist: $('obj-dist'), objR3: $('obj-r3'),
    time: $('hud-time'), waveK: $('hud-wave-k'), wave: $('hud-wave'), kills: $('hud-kills'),
    hp: $('hud-hp'), hpNum: $('hp-num'), hpFill: $('hp-fill'), hpHint: $('hp-hint'),
    ammo: $('hud-ammo'), amMag: $('am-mag'), amRes: $('am-res'), amSub: $('am-sub'), amFill: $('am-fill'),
    cross: $('crosshair'), hit: $('hitmarker'), dmgDir: $('dmg-dir'),
    prompt: $('hud-prompt'), prTxt: $('pr-txt'), prSub: $('pr-sub'),
    radio: $('hud-radio'), radioSpk: $('radio-spk'), radioTxt: $('radio-txt'),
    hint: $('hud-hint'), intro: $('hud-intro'), introProg: $('intro-prog'),
    dead: $('hud-dead'), deadCause: $('dead-cause'), deadCd: $('dead-cd'),
    title: $('title'), pause: $('pause'), debrief: $('debrief'), touch: $('touch'), rotate: $('rotate-hint'), tdbg: $('tdbg'),
    btnConnect: $('btn-connect'), btnEndless: $('btn-endless'), btnResume: $('btn-resume'), btnRestart: $('btn-restart'), btnPauseRestart: $('btn-pause-restart'),
    fsTitle: $('btn-fs-title'), fsPause: $('btn-fs-pause'),
    stick: $('t-stick'), knob: $('t-knob'),
    pauseQ: $('pause-q'), sens: $('pause-sens'), sensVal: $('pause-sens-val'),
    dbTitle: $('db-title'), dbSub: $('db-sub'), dbGrade: $('db-grade'), dbLine1: $('db-line1'), dbLine2: $('db-line2'), dbStats: $('db-stats'), dbTail: $('db-tail'),
  };
  const arcs = [...el.dmgDir.querySelectorAll('.arc')];
  const qBtns = [...el.pauseQ.querySelectorAll('.qbtn')];
  const touchBtns = [...el.touch.querySelectorAll('.tbtn')];
  const touchBtn = {};
  for (const b of touchBtns) touchBtn[b.dataset.k] = b;

  // ——— runtime UI state ———
  let hitT = 99, hitCrit = false, hitKill = false;
  let dmgKick = 0;
  let retKick = 0;
  let dmgDirs = []; // {ang, t}
  const radioQueue = [];
  let radioCur = null, radioT = 0, radioShownLen = 0;
  let touchOn = !!(G.quality && G.quality.touch);
  if (!touchOn) { try { touchOn = (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches); } catch (err) { /* noop */ } }
  let lastDbKey = '';
  const txtCache = new Map();
  const setText = (node, key, v) => { if (txtCache.get(key) !== v) { txtCache.set(key, v); node.textContent = v; } };
  const setCls = (node, key, cls, on) => { const k = key + '|' + cls; if (txtCache.get(k) !== on) { txtCache.set(k, on); node.classList.toggle(cls, on); } };
  const click = (id) => { G.events.emit('ui:click', { id }); };

  // ——— buttons ———
  function bindBtn(node, id, fn) {
    if (!node) return;
    node.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); click(id); fn && fn(); });
    node.addEventListener('mouseenter', () => G.events.emit('ui:hover', { id }));
  }
  const GM = () => G.modules.game;
  const INP = () => G.modules.input;
  // Phase 12: on touch devices the connect tap doubles as the user gesture for fullscreen (landscape lock is best-effort)
  function enterPlay(kind) {
    const gm = GM(); if (!gm) return;
    if (kind === 'endless') gm.startEndless(); else gm.startCampaign();
    if (touchOn) {
      const f = G.fullscreen;
      if (f && f.supported && !f.active && !f.autoRejected) {
        f.autoTried = true;
        try { const p = f.enter({ auto: true }); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch (err) { /* noop */ }
      }
    } else {
      try { if (INP() && INP().requestLock) INP().requestLock(); } catch (err) { /* noop */ }
    }
  }
  bindBtn(el.btnConnect, 'connect', () => enterPlay('campaign'));
  bindBtn(el.btnEndless, 'endless', () => enterPlay('endless'));
  bindBtn(el.btnResume, 'resume', () => { const i = INP(); if (i && i.setPaused) i.setPaused(false); });
  bindBtn(el.btnRestart, 'restart', () => { const gm = GM(); if (gm) gm.restart(); });
  bindBtn(el.btnPauseRestart, 'pause_restart', () => { const i = INP(); if (i && i.setPaused) i.setPaused(false); const gm = GM(); if (gm) gm.restart(); });
  const fsToggle = () => { const f = G.fullscreen; if (!f) return; try { const p = f.toggle(); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch (err) { /* noop */ } };
  bindBtn(el.fsTitle, 'fullscreen', fsToggle);
  bindBtn(el.fsPause, 'fullscreen', fsToggle);
  for (const b of qBtns) {
    const q = b.dataset.q;
    b.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      click('quality_' + q);
      const R = G.modules.render;
      if (R && R.applyQuality) R.applyQuality(q);
    });
    b.addEventListener('mouseenter', () => G.events.emit('ui:hover', { id: 'quality_' + q }));
  }
  if (el.sens) {
    el.sens.addEventListener('input', () => {
      const v = Number(el.sens.value) || 100;
      el.sensVal.textContent = v + '%';
      const i = INP(); if (i && i.setSensitivity) i.setSensitivity(v / 100);
    });
  }
  // ——— touch buttons (Phase 12 / 12b): Touch Events only — every input goes through the input-module touch API ———
  // Touch Events keep implicit capture: a finger that started on a button keeps delivering touchmove to that button
  // after sliding off it, which is what makes "hold FIRE + drag to track" work on every mobile browser.
  let fireTouch = -1, fireLastX = 0, fireLastY = 0;
  const noDef = (e) => { if (e.cancelable) e.preventDefault(); e.stopPropagation(); };
  function releaseTouchHold() { fireTouch = -1; }
  function changedPts(e) {
    const out = [];
    const ct = e.changedTouches || [];
    for (let i = 0; i < ct.length; i++) {
      const t = ct[i];
      out.push({ id: t.identifier, x: t.clientX || t.pageX || 0, y: t.clientY || t.pageY || 0 });
    }
    return out;
  }
  for (const b of touchBtns) {
    const k = b.dataset.k;
    const active = new Set();       // touch identifiers currently resting on this button (one finger per button)
    const down = (e) => {
      noDef(e);
      const i = INP(); if (!i) return;
      for (const t of changedPts(e)) {
        if (active.size > 0) continue;              // ignore extra fingers on the same button
        active.add(t.id);
        if (k === 'fire') {
          if (!i.pressFire) continue;
          fireTouch = t.id; fireLastX = t.x; fireLastY = t.y;
          i.pressFire(t.id);
        } else if (k === 'ads') {
          if (i.toggleAds) i.toggleAds();
        } else if (k === 'reload' || k === 'melee' || k === 'jump') {
          if (!i.tap) continue;
          const code = k === 'reload' ? 'KeyR' : k === 'melee' ? 'KeyF' : 'Space';
          if (k === 'reload' || k === 'melee') { if (i.adsOff) i.adsOff(); i.tap(code); }
          else { i.tap(code); b.classList.add('on'); }
        } else if (k === 'crouch') {
          if (!i.setVirtual) continue;
          const next = !(i.state && i.state.crouch);
          i.setVirtual('KeyC', next);
        } else if (k === 'interact') {
          if (i.setVirtual) i.setVirtual('KeyE', true);
        } else if (k === 'pause') {
          if (i.setPaused) i.setPaused(true, 'manual');
        }
      }
    };
    const move = (e) => {
      if (k !== 'fire' || fireTouch < 0) return;
      const i = INP(); if (!i || !i.dragFire) return;
      const ct = e.changedTouches || [];
      for (let j = 0; j < ct.length; j++) {
        const t = ct[j];
        if (t.identifier !== fireTouch) continue;
        if (e.cancelable) e.preventDefault();
        const x = t.clientX || t.pageX || 0, y = t.clientY || t.pageY || 0;
        const dx = x - fireLastX, dy = y - fireLastY;
        fireLastX = x; fireLastY = y;
        if (dx || dy) i.dragFire(t.identifier, dx, dy);
      }
    };
    const up = (e) => {
      const i = INP();
      const cancel = e.type === 'touchcancel';
      for (const t of changedPts(e)) {
        if (!active.has(t.id)) continue;
        active.delete(t.id);
        if (k === 'fire') {
          if (t.id === fireTouch) { fireTouch = -1; if (i && i.releaseFire) i.releaseFire(t.id); }
        } else if (k === 'jump' || k === 'melee') {
          b.classList.remove('on');
        } else if (k === 'interact') {
          if (active.size === 0 && i && i.setVirtual) i.setVirtual('KeyE', false);
        }
      }
      if (cancel) {
        // a cancelled touch sequence drops whatever this button was holding (FIRE latch / E hold)
        if (k === 'fire' && fireTouch >= 0) { const id = fireTouch; fireTouch = -1; active.clear(); if (i && i.releaseFire) i.releaseFire(id); }
        if (k === 'interact') { active.clear(); if (i && i.setVirtual) i.setVirtual('KeyE', false); }
        if (k === 'jump' || k === 'melee') b.classList.remove('on');
      }
    };
    b.addEventListener('touchstart', down, { passive: false });
    b.addEventListener('touchmove', move, { passive: false });
    b.addEventListener('touchend', up, { passive: true });
    b.addEventListener('touchcancel', up, { passive: true });
  }
  G.fullscreen.onChange(() => { /* labels refresh in update() */ });

  // ——— events ———
  G.events.on('player:hitEnemy', (p) => { hitT = 0; hitCrit = !!(p && p.crit); hitKill = !!(p && p.killed); });
  G.events.on('weapon:fire', () => { retKick = Math.min(1, retKick + 0.42); });
  G.events.on('player:hit', (p) => {
    const dmg = p && p.dmg ? p.dmg : 5;
    dmgKick = Math.min(1, dmgKick + 0.45 + dmg / 40);
    const pl = G.modules.player;
    let ang = 0;
    if (pl && p && Array.isArray(p.dir) && Math.hypot(p.dir[0], p.dir[2]) > 1e-4) {
      // indicator points toward the attacker = opposite of the projectile travel dir
      const sx = -p.dir[0], sz = -p.dir[2];
      const fx = -Math.sin(pl.yaw), fz = -Math.cos(pl.yaw);
      const rx = Math.cos(pl.yaw), rz = -Math.sin(pl.yaw);
      ang = Math.atan2(sx * rx + sz * rz, sx * fx + sz * fz);
    } else {
      ang = (Math.random() - 0.5) * 1.6;
    }
    dmgDirs.push({ ang, t: 0 });
    if (dmgDirs.length > 3) dmgDirs.shift();
  });
  G.events.on('player:dead', () => { dmgKick = Math.max(dmgKick, 0.8); });
  G.events.on('game:state', (p) => {
    if (!p) return;
    if (p.reset === true || p.to === 'title' || p.to === 'debrief') resetUi();
  });
  // intro skip: click / Space / Esc after the first 0.25 s
  window.addEventListener('pointerdown', () => {
    const gm = GM(); if (gm && gm.state === 'intro' && gm.hud && gm.hud.intro && gm.hud.intro.t > 0.25) gm.skipIntro();
  });
  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' || e.code === 'Escape' || e.code === 'Enter') {
      const gm = GM(); if (gm && gm.state === 'intro' && gm.hud && gm.hud.intro && gm.hud.intro.t > 0.1) gm.skipIntro();
    }
  });
  G.events.on('radio:line', (p) => {
    if (!p || !p.text) return;
    radioQueue.push({ speaker: p.speaker || '灯塔', text: String(p.text), dur: Math.max(4.6, 2.6 + String(p.text).length * 0.135) });
  });

  let time = 0;
  function update(dt) {
    time += dt;
    const gm = GM();
    const gd = gm && gm.hud ? gm.hud : null;
    const bench = !!G.flags.bench;
    const st = gd ? gd.state : 'boot';
    const inpMod = INP();
    const inpState = inpMod && inpMod.state ? inpMod.state : null;
    // Phase 12: resolved touch mode (?touch / coarse pointer / mobile UA) — also latches on the first real touch
    if (!touchOn) {
      if ((G.quality && G.quality.touch) || (G.flags && G.flags.touch === true)) touchOn = true;
      else if (inpState && inpState.touch) touchOn = true;
    }
    if (root.classList.contains('touch-ui') !== touchOn) root.classList.toggle('touch-ui', touchOn);
    // Phase 12: portrait → auto-pause active play with reason 'orient'; back to landscape resumes ONLY 'orient' pauses
    // (a manual pause made before rotating stays paused).
    const portrait = touchOn && (window.innerHeight > window.innerWidth);
    const activePlay = st === 'roam' || st === 'extraction' || st === 'endless';
    if (!bench && touchOn && inpMod && inpState) {
      if (portrait) {
        if (activePlay && !inpState.paused && inpMod.setPaused) inpMod.setPaused(true, 'orient');
      } else if (inpState.paused && inpState.pauseReason === 'orient') {
        if (inpMod.setPaused) inpMod.setPaused(false);
      }
    }
    const paused = !!(gd && gd.paused);
    const showTitle = !bench && st === 'title';
    const showPause = !bench && paused && (st === 'roam' || st === 'extraction' || st === 'endless' || st === 'dead');
    const showDebrief = !bench && st === 'debrief';
    const showHud = !bench && (st === 'roam' || st === 'extraction' || st === 'endless' || st === 'dead' || st === 'intro' || st === 'debrief');
    root.style.display = bench ? 'none' : '';
    el.title.hidden = !showTitle;
    el.pause.hidden = !showPause;
    el.debrief.hidden = !showDebrief;
    el.hud.hidden = !showHud;
    el.rotate.hidden = !(portrait && !bench);

    // fullscreen button labels + support gating (title + pause)
    const fs = G.fullscreen;
    if (fs) {
      const fsLbl = fs.active ? '退出全屏' : '全屏';
      setText(el.fsTitle, 'fst', fsLbl); setText(el.fsPause, 'fsp', fsLbl);
      el.fsTitle.hidden = !fs.supported; el.fsPause.hidden = !fs.supported;
    }

    // ?tdbg=1 → on-screen touch diagnostics (real-device check: Touch Events arriving with real coordinates)
    const tdbgOn = !!(G.flags && G.flags.touchDbg) && !bench;
    if (el.tdbg.hidden === tdbgOn) el.tdbg.hidden = !tdbgOn;
    if (tdbgOn && inpMod && inpMod.getDebug) {
      const tdD = inpMod.getDebug().touch;
      const lastEv = tdD && tdD.log && tdD.log.length ? tdD.log[tdD.log.length - 1] : null;
      const sD = 'touch ' + (tdD ? tdD.src : '?') + '  start ' + (tdD ? tdD.starts : 0) + '  move ' + (tdD ? tdD.moves : 0) + '  end ' + (tdD ? tdD.ends : 0) + '  cancel ' + (tdD ? tdD.cancels : 0)
        + '\nlast ' + (lastEv ? lastEv.t + ' #' + lastEv.id + ' @ ' + lastEv.x + ',' + lastEv.y : '—')
        + '   stick ' + (tdD ? tdD.ox + ',' + tdD.oy : '—') + '  fire ' + (tdD && tdD.fireHeld ? 'on' : 'off') + '  ads ' + (tdD && tdD.ads ? 'on' : 'off');
      if (txtCache.get('tdbg') !== sD) { txtCache.set('tdbg', sD); el.tdbg.textContent = sD; }
    }

    // ——— Phase 12: touch overlay (visibility, pressed/toggled states, floating-stick visual) ———
    el.touch.hidden = !(touchOn && activePlay && !showPause && !bench);
    if (touchOn && inpMod && inpMod.getDebug) {
      const d = inpMod.getDebug();
      const td = d.touch;
      setCls(touchBtn.fire, 'tfire', 'on', !!(inpState && inpState.touchFire));
      setCls(touchBtn.ads, 'tads', 'on', !!(inpState && inpState.touchAds));
      setCls(touchBtn.crouch, 'tcrouch', 'on', !!(inpState && inpState.crouch));
      setCls(touchBtn.interact, 'tinteract', 'on', !!(inpState && inpState.interact));
      setCls(touchBtn.interact, 'tinteract', 'hot', !!(gd && gd.prompt && gd.prompt.visible && !paused));
      const wpD = G.modules.weapon && G.modules.weapon.stub !== true ? G.modules.weapon : null;
      setCls(touchBtn.reload, 'treload', 'on', !!(wpD && wpD.state === 'reloading'));
      // Phase 12b: only localise the stick visual for a real touch origin — a degenerate (0,0) coordinate pair can
      // never teleport the stick frame to the top-left corner (it keeps its resting place instead).
      const live = td.moveId >= 0 && (td.ox > 0 || td.oy > 0);
      if (el.stick.classList.contains('live') !== live) el.stick.classList.toggle('live', live);
      if (live) {
        const sb = el.stick.offsetWidth || 100;
        const W = window.innerWidth, H = window.innerHeight;
        const cx = Math.max(sb / 2, Math.min(W - sb / 2, td.ox));
        const cy = Math.max(sb / 2, Math.min(H - sb / 2, td.oy));
        el.stick.style.left = (cx - sb / 2).toFixed(1) + 'px';
        el.stick.style.top = (cy - sb / 2).toFixed(1) + 'px';
        const r = sb / 2;
        el.knob.style.transform = 'translate(' + (td.vx * r).toFixed(1) + 'px,' + (-td.vy * r).toFixed(1) + 'px)';
      } else {
        if (el.stick.style.left) { el.stick.style.left = ''; el.stick.style.top = ''; }
        if (el.knob.style.transform) el.knob.style.transform = '';
      }
    }

    // ——— timers ———
    hitT += dt; dmgKick = Math.max(0, dmgKick - dt * 2.4); retKick = Math.max(0, retKick - dt * 6.5);
    for (const d of dmgDirs) d.t += dt;
    dmgDirs = dmgDirs.filter((d) => d.t < 0.95);

    // ——— title / pause / debrief panels ———
    if (showTitle) {
      const inp = INP() && INP().state;
      if (inp && inp.touch) { touchOn = true; }
    }
    if (showPause) {
      const q = G.quality ? G.quality.name : '';
      for (const b of qBtns) b.classList.toggle('active', b.dataset.q === q);
      const i = INP();
      if (i && i.getSensitivity && el.sens) {
        const v = Math.round(i.getSensitivity() * 100);
        if (Number(el.sens.value) !== v) el.sens.value = String(v);
        el.sensVal.textContent = v + '%';
      }
    }
    if (showDebrief && gm.result) {
      const r = gm.result;
      const key = [r.mode, r.time, r.kills, r.shots, r.hits, r.deaths, r.wave, r.grade, r.cause].join('|');
      if (key !== lastDbKey) {
        lastDbKey = key;
        const endlessMode = r.mode === 'endless';
        el.dbTitle.textContent = endlessMode ? '防线失守 · 无尽结算' : '协议终止 · 撤离成功';
        el.dbSub.textContent = endlessMode ? 'ENDLESS DEBRIEF // TIDEGATE-7' : 'DEBRIEF // TIDEGATE-7';
        el.dbGrade.textContent = r.grade;
        el.dbGrade.className = 'gletter g' + r.grade;
        el.dbLine1.textContent = endlessMode
          ? `坚持至第 ${r.wave} 波 · ${fmtTime(r.time)}`
          : `三节点已切断并成功登艇 · 用时 ${fmtTime(r.time)}`;
        el.dbLine2.textContent = endlessMode
          ? `综合得分 ${r.score} · 击杀 ${r.kills} · 评级 ${r.grade}`
          : `命中率 ${(r.accuracy * 100).toFixed(0)}% · 击杀 ${r.kills} · 阵亡 ${r.deaths} · 评级 ${r.grade}`;
        const stats = endlessMode ? [
          ['存活波次', r.wave, 'WAVE'], ['作战时间', fmtTime(r.time), ''], ['击杀', r.kills, ''],
          ['命中率', (r.accuracy * 100).toFixed(0) + '<small>%</small>', ''], ['射击次数', r.shots, ''], ['阵亡', r.deaths, ''],
        ] : [
          ['用时', fmtTime(r.time), ''], ['击杀', r.kills, ''], ['命中率', (r.accuracy * 100).toFixed(0) + '<small>%</small>', ''],
          ['射击次数', r.shots, ''], ['命中次数', r.hits, ''], ['阵亡', r.deaths, ''],
        ];
        el.dbStats.innerHTML = stats.map(([k, v]) => `<div class="stat"><div class="sk">${k}</div><div class="sv">${v}</div></div>`).join('');
        el.dbTail.textContent = 'S-1 · B-2 · J-3 — 回路已切断'.replace('S-1 · B-2 · J-3', endlessMode ? 'ENDLESS' : 'S-1 · B-2 · J-3');
      }
    }

    if (!showHud || !gd) { updateRadioHud(dt, false); return; }

    // ——— intro letterbox ———
    el.hud.classList.toggle('intro-mode', st === 'intro');
    el.hud.classList.toggle('debrief-mode', st === 'debrief');
    el.intro.hidden = st !== 'intro';
    if (st === 'intro') {
      const k = Math.max(0, Math.min(1, (gd.intro ? gd.intro.t : 0) / 6));
      el.introProg.style.width = (k * 100).toFixed(1) + '%';
    }

    // ——— objective strip ———
    const pl = G.modules.player && G.modules.player.stub !== true ? G.modules.player : null;
    const inp = INP() && INP().state;
    if (st === 'endless') {
      setText(el.objR1, 'or1', '◆ 无尽防守 · 守住中央堆场');
      setText(el.objText, 'ot', '竭尽所能 · 协议反扑无止境');
      setText(el.objDist, 'od', '');
      setText(el.objR3, 'or3', gd.endless.waveActive ? '波次进行中' : `下一波 ${Math.max(0, gd.endless.inter).toFixed(1)} s`);
      setCls(el.obj, 'obj', 'locked', false); setCls(el.obj, 'obj', 'holding', gd.endless.waveActive);
    } else if (gd.extraction.active && !gd.extraction.arrived) {
      setText(el.objR1, 'or1', '◆ 撤离序列 · EXTRACTION');
      setText(el.objText, 'ot', '接应快艇靠泊中 · 前往栈桥南端');
      const d = pl ? Math.hypot(pl.pos[0] - 8, pl.pos[2] - 47.5) : 0;
      setText(el.objDist, 'od', `ETA ${gd.extraction.eta.toFixed(1)} s · ${Math.round(d)} m`);
      setText(el.objR3, 'or3', '三座中继节点已全部离线');
      setCls(el.obj, 'obj', 'locked', false); setCls(el.obj, 'obj', 'holding', false);
    } else {
      const o = gd.objective;
      if (o.visible) {
        setText(el.objR1, 'or1', o.locked ? '◆ 协议锁定 · 不可交互' : '◆ 当前目标');
        setText(el.objText, 'ot', o.text);
        setText(el.objDist, 'od', Math.round(o.dist) + ' m');
        const holding = o.status === 'holding' || o.status === 'decay';
        setText(el.objR3, 'or3', o.locked ? (o.id === 'relay_b' ? '需先切断高台变电区 S-1' : '需先切断 S-1 与 B-2 · 协议锁定') : holding ? (o.status === 'decay' ? '切断中断 · 回退中' : `按住 E 切断 ${o.t.toFixed(1)} / ${o.hold.toFixed(1)} s`) : '靠近并按住 E 交互');
        if (o.locked) setText(el.objR1, 'or1', '◆ 协议锁定 · ' + (o.id === 'relay_b' ? 'B-2 未解锁' : 'J-3 未解锁'));
        setCls(el.obj, 'obj', 'locked', !!o.locked);
        setCls(el.obj, 'obj', 'holding', holding && !o.locked);
      } else if (st === 'extraction' && gd.extraction.arrived) {
        setText(el.objR1, 'or1', '◆ 撤离序列 · 登艇');
        setText(el.objText, 'ot', '快艇已靠泊 · 按住 E 登艇撤离');
        setText(el.objDist, 'od', '');
        setText(el.objR3, 'or3', '登艇期间将触发收尾波次');
        setCls(el.obj, 'obj', 'locked', false); setCls(el.obj, 'obj', 'holding', false);
      } else {
        setText(el.objR1, 'or1', '◆ 目标'); setText(el.objText, 'ot', '—'); setText(el.objDist, 'od', ''); setText(el.objR3, 'or3', '');
      }
    }

    // ——— top-left stats ———
    setText(el.time, 'tm', fmtTime(gd.time));
    setText(el.wave, 'wv', gd.wave.label + (gd.wave.active ? ' ◂ 警报' : ''));
    setText(el.kills, 'kl', String(gd.wave.kills));

    // ——— HP ———
    const hp = pl ? Math.max(0, Math.round(pl.hp)) : 100;
    setText(el.hpNum, 'hpn', String(hp));
    el.hpFill.style.width = Math.max(0, Math.min(100, hp)) + '%';
    const low = hp <= 35 && hp > 0;
    setCls(el.hp, 'hp', 'low', low || hp <= 0);
    setText(el.hpHint, 'hph', hp <= 0 ? '离线' : hp < 100 ? '脱战 4 s 后回充' : '在线');
    // post-process gameplay overlays (auto-decaying hit flash + pulsing low-health vignette)
    const beat = 0.72 + 0.28 * Math.abs(Math.sin(time * (low ? 5.6 : 2.2)));
    G.shot.lowHealth = low ? (0.35 + 0.65 * ((35 - hp) / 35)) * beat : 0;
    G.shot.damage = Math.min(1, dmgKick * 0.75);

    // ——— ammo ———
    const wp = G.modules.weapon && G.modules.weapon.stub !== true ? G.modules.weapon : null;
    if (wp) {
      const am = wp.ammo, rs = wp.reserve, ms = wp.magSize || 30;
      setText(el.amMag, 'amm', String(am));
      setText(el.amRes, 'amr', String(rs));
      el.amFill.style.width = (100 * am / ms).toFixed(1) + '%';
      const ws = wp.state;
      setText(el.amSub, 'ams', ws === 'reloading' ? '换弹中 · RELOADING' : ws === 'melee' ? '枪托近战' : am === 0 && rs > 0 ? '弹匣已空 · 按 R 换弹' : (am <= 6 ? '弹药不足 · 按 R 换弹' : 'PR-9 暗涌 · 脉冲卡宾枪'));
      setCls(el.ammo, 'am', 'low', am > 0 && am <= 6);
      setCls(el.ammo, 'am', 'empty', am === 0);
      setCls(el.ammo, 'am', 'reload', ws === 'reloading');
    }

    // ——— crosshair (dynamic spread; converges smoothly on ADS) ———
    const ads = wp ? wp.ads || 0 : 0;
    const spd = pl ? (pl.speed || 0) : 0;
    const spread = (9 + Math.min(10, spd * 1.4) + retKick * 11) * (1 - 0.72 * ads);
    el.cross.style.setProperty('--gap', spread.toFixed(1) + 'px');
    el.cross.style.opacity = String(Math.max(0, 1 - ads * 1.5).toFixed(2));
    // hitmarker (only real enemy hits — fed by player:hitEnemy)
    if (hitT < 0.42) {
      const life = hitKill ? 0.4 : 0.24;
      const o = Math.max(0, 1 - hitT / life);
      el.hit.style.opacity = String(Math.min(1, o * 1.35));
      const sc = (hitCrit ? 1.28 : 1.0) + (1 - Math.min(1, hitT / 0.1)) * 0.25;
      el.hit.style.transform = `scale(${sc.toFixed(2)})`;
      hitKill ? el.hit.classList.add('kill') : el.hit.classList.remove('kill');
      hitCrit ? el.hit.classList.add('crit') : el.hit.classList.remove('crit');
    } else el.hit.style.opacity = '0';
    // damage vignette + directional arcs
    el.dmg.style.opacity = Math.min(1, dmgKick * 0.9).toFixed(3);
    for (let i = 0; i < arcs.length; i++) {
      const d = dmgDirs[i];
      if (!d) { arcs[i].style.opacity = '0'; continue; }
      const o = Math.max(0, 1 - d.t / 0.95);
      arcs[i].style.opacity = o.toFixed(2);
      arcs[i].style.transform = `rotate(${(d.ang * 180 / Math.PI).toFixed(0)}deg) scale(${(1.15 - 0.25 * o).toFixed(2)})`;
    }

    // ——— hold prompt ———
    const pr = gd.prompt;
    el.prompt.hidden = !pr.visible;
    if (pr.visible) {
      el.prompt.classList.toggle('locked', pr.kind === 'locked');
      el.prompt.classList.toggle('wait', pr.kind === 'wait');
      el.prompt.style.setProperty('--p', (pr.kind === 'locked' ? 1 : Math.max(0, Math.min(1, pr.ring || 0))).toFixed(3));
      setText(el.prTxt, 'prt', pr.text);
      setText(el.prSub, 'prs', pr.sub || '');
    }

    // ——— dead overlay ———
    el.dead.hidden = st !== 'dead';
    if (st === 'dead') {
      setText(el.deadCause, 'dc', 'SIGNAL LOST // ' + String(gd.dead.cause || 'unknown').toUpperCase());
      setText(el.deadCd, 'dcd', gd.mode === 'endless' ? '回路中断 · 结算中…' : `重新接入 ${Math.max(0, gd.dead ? gd.dead.countdown : 0).toFixed(1)} s`);
    }

    // ——— fallback input hint (desktop only; touch never shows it) ———
    const hintOn = !!(inp && !inp.touch && !inp.paused && !paused && !touchOn && (st === 'roam' || st === 'extraction' || st === 'endless') && !inp.locked);
    el.hint.hidden = !hintOn;
    if (hintOn) setText(el.hint, 'hint', inp.everLocked ? '鼠标未锁定 · 点击画面锁定视角（或按住左键拖拽转向）' : '点击画面锁定视角 · 或按住左键拖拽转向 · 右键拖拽瞄准 · E 按住交互');

    updateRadioHud(dt, true);
  }

  function updateRadioHud(dt, active) {
    if (!active) { el.radio.style.opacity = '0'; radioCur = null; radioQueue.length = 0; return; }
    if (!radioCur) {
      if (radioQueue.length) { radioCur = radioQueue.shift(); radioT = 0; radioShownLen = 0; el.radioSpk.textContent = '[ ' + radioCur.speaker + ' ] · 无线电'; }
      else { el.radio.style.opacity = '0'; return; }
    }
    radioT += dt;
    const n = Math.min(radioCur.text.length, Math.floor(radioT * 64) + 1);
    if (n !== radioShownLen) { radioShownLen = n; el.radioTxt.textContent = radioCur.text.slice(0, n); }
    el.radio.style.opacity = '1';
    if (radioT >= radioCur.dur) { radioCur = null; }
  }

  function resetUi() {
    hitT = 99; dmgKick = 0; retKick = 0; dmgDirs = []; radioQueue.length = 0; radioCur = null; lastDbKey = '';
    el.dmg.style.opacity = '0'; el.hit.style.opacity = '0'; el.radio.style.opacity = '0';
    releaseTouchHold();
  }

  return {
    stub: false, implemented: true, phase: 7,
    update, reset: resetUi,
    getDebug() {
      const gm = GM(); const gd = gm && gm.getDebug ? gm.getDebug() : {};
      const fs = G.fullscreen;
      return {
        state: gd.state, titleVisible: !el.title.hidden, pauseVisible: !el.pause.hidden, debriefVisible: !el.debrief.hidden,
        hudHidden: el.hud.hidden, introHidden: el.intro.hidden, deadHidden: el.dead.hidden, promptHidden: el.prompt.hidden,
        hitOpacity: +el.hit.style.opacity || 0, dmgOpacity: +el.dmg.style.opacity || 0, radioQueue: radioQueue.length, radioActive: !!radioCur,
        radioLast: radioCur ? radioCur.text.slice(0, 40) : null, radioCount: radioQueue.length,
        lowHealth: +(G.shot.lowHealth || 0).toFixed(3), postDamage: +(G.shot.damage || 0).toFixed(3),
        quality: G.quality ? G.quality.name : null, sens: INP() && INP().getSensitivity ? INP().getSensitivity() : 1, touch: !el.touch.hidden,
        touchUi: touchOn, rotateHidden: el.rotate.hidden, tdbg: !el.tdbg.hidden,
        fullscreen: fs ? { active: fs.active, supported: fs.supported, autoTried: !!fs.autoTried, autoRejected: fs.autoRejected } : null,
        touchCls: {
          fire: touchBtn.fire.classList.contains('on'), ads: touchBtn.ads.classList.contains('on'), crouch: touchBtn.crouch.classList.contains('on'),
          interact: touchBtn.interact.classList.contains('on'), interactHot: touchBtn.interact.classList.contains('hot'), reload: touchBtn.reload.classList.contains('on'),
        },
        stickLive: el.stick.classList.contains('live'),
        ammoText: el.amMag.textContent, hpText: el.hpNum.textContent, objText: el.objText.textContent, hintHidden: el.hint.hidden,
        dbGrade: el.dbGrade.textContent,
      };
    },
  };
}
