// input — Phase 5: multi-input state layer (desktop Pointer Lock + graceful hold-drag fallback + keyboard turn +
// touch + gamepad). The module only produces a live `state` snapshot each frame; it never calls other modules
// directly. Modules update order: input → player → combat → weapon → … (all read the same frame snapshot).

export const implemented = true;
export const phase = 5;

const MOUSE_SENS = 0.0021;      // rad per pixel (pointer lock)
const DRAG_SENS = 0.0040;       // rad per pixel (fallback hold-drag)
const KEY_TURN_RATE = 2.3;      // rad/s (Arrow / IJKL turn)
const PAD_LOOK_RATE = 2.6;      // rad/s at full stick
const PAD_DEAD = 0.16;
// ——— Phase 12 touch tuning ———
const TOUCH_LOOK_SENS = 0.0100;   // rad per CSS px finger drag (≈0.57°/px → half-screen swipe ≈ 100°)
const TOUCH_FIRE_LOOK = 0.9;      // dragging on the held FIRE button: slightly finer tracking while firing
const TOUCH_ADS_SLOW = 0.62;      // look slowdown while aiming (ADS toggled on)
const TOUCH_FIRE_LATCH = 0.07;    // s: a quick tap keeps fire asserted long enough for ≥ 1 shot (600 RPM)
const TOUCH_STICK_DEAD = 0.10;    // radial dead-zone of the floating move stick
const TOUCH_ZONE_SPLIT = 0.46;    // left 46 % of the width = move zone, right 54 % = look zone

export function create(G) {
  const canvas = document.getElementById('gl') || document.querySelector('canvas');
  const keys = new Set();
  const pending = { lookX: 0, lookY: 0, jump: false, reload: false, melee: false };
  const mouse = { b0: false, b1: false, b2: false, lastX: 0, lastY: 0, dragging: false, dragBtn: -1 };
  const touch = { moveId: -1, lookId: -1, ox: 0, oy: 0, mx: 0, my: 0, lx: 0, ly: 0, fire: false, ads: false, vx: 0, vy: 0, mag: 0, sprint: false, radius: 56 };
  let fireTouchId = -1, touchFireHeld = false, touchFireLatchT = 0, fireDragX = 0, fireDragY = 0;
  const padPrev = { jump: false, pause: false, reload: false, melee: false };
  let lockPending = false, lockTimer = 0, lockFailed = false, disposed = false;
  let lockFrames = 0;          // pointer-lock settle: ignore the first 2 mouse-move frames after locking (spurious jump)
  let lockSpikes = 0, lockDiscarded = 0; // diagnostics: abnormal movement events discarded
  let suppressed = false;      // game FSM owns the screen (title / intro / debrief / dead): zero gameplay inputs
  let sensMult = 1.0;          // pause-menu sensitivity slider (0.4 .. 2.0)
  const virtualKeys = new Set(); // touch buttons → hold keys while pressed

  const state = {
    // movement axes (-1..1): moveX = right, moveZ = forward
    moveX: 0, moveZ: 0,
    forward: 0, back: 0, left: 0, right: 0, sprint: false, crouch: false,
    jump: false, fire: false, ads: false, reload: false, melee: false, interact: false,
    lookX: 0, lookY: 0,           // radians this frame (lookX + = right, lookY + = down)
    lookYaw: 0, lookPitch: 0,     // raw deltas for weapon sway (before player applies)
    locked: false, fallback: true, pointerLockSupported: false,
    paused: false, pauseReason: null, hidden: false, everLocked: false,
    touch: false, gamepad: false, source: 'kb', touchFire: false, touchAds: false,
  };

  const isEditable = (t) => !!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable));

  function setPause(p, reason) {
    if (p && !state.paused) {
      state.paused = true; state.pauseReason = reason || 'manual';
      // Phase 12: pausing always drops held touch state (E hold, FIRE latch, stick, look, ADS toggle) — nothing sticks
      resetTouchState(); virtualKeys.clear(); pending.jump = pending.reload = pending.melee = false;
    } else if (!p && state.paused) { state.paused = false; state.pauseReason = null; }
  }
  function resetTouchState() {
    touch.moveId = -1; touch.lookId = -1; touch.mx = 0; touch.my = 0; touch.vx = 0; touch.vy = 0; touch.mag = 0; touch.sprint = false;
    touch.fire = false; touch.ads = false;
    fireTouchId = -1; touchFireHeld = false; touchFireLatchT = 0; fireDragX = 0; fireDragY = 0;
    state.touchFire = false; state.touchAds = false;
    pending.lookX = 0; pending.lookY = 0;
  }
  function touchLook(dx, dy, scale = 1) {
    if (!dx && !dy) return;
    const adsK = (state.touchAds || state.ads) ? TOUCH_ADS_SLOW : 1;
    const k = TOUCH_LOOK_SENS * sensMult * adsK * scale;
    pending.lookX += dx * k;
    pending.lookY += dy * k;
  }

  // ——— keyboard ———
  function onKeyDown(e) {
    if (disposed || isEditable(e.target)) return;
    const c = e.code;
    keys.add(c);
    if (c === 'Space' || c.startsWith('Arrow') || c === 'Tab') e.preventDefault();
    if (e.repeat) return;
    if (c === 'KeyR') pending.reload = true;
    else if (c === 'KeyF') pending.melee = true;
    else if (c === 'Space') pending.jump = true;
    else if (c === 'KeyP') setPause(!state.paused, 'manual');
    else if (c === 'Escape' && !state.locked) setPause(!state.paused, 'manual');
  }
  function onKeyUp(e) { if (disposed) return; keys.delete(e.code); }

  // ——— pointer lock (desktop) with graceful fallback ———
  function requestLock() {
    if (suppressed || !state.pointerLockSupported || state.locked || lockPending || lockFailed) return;
    try {
      const p = canvas.requestPointerLock();
      if (p && typeof p.catch === 'function') p.catch(() => { lockFailed = true; lockPending = false; });
      lockPending = true;
      lockTimer = 0.35;
    } catch (err) { lockFailed = true; lockPending = false; }
  }
  function onLockChange() {
    const locked = !!canvas && document.pointerLockElement === canvas;
    const was = state.locked;
    state.locked = locked;
    lockPending = false;
    state.fallback = !locked;
    if (locked) {
      state.everLocked = true; lockFailed = false;
      lockFrames = 2;                     // browsers emit a bogus movement delta on the lock-transition frames
      mouse.dragging = false; mouse.dragBtn = -1; // pointer lock owns look: drag fallback must never double-apply
      pending.lookX = 0; pending.lookY = 0;
      // resuming from a pointer-lock loss resumes play automatically
      if (state.paused && state.pauseReason === 'locklost') setPause(false);
    }
    if (was !== locked) G.events.emit('input:lock', { locked });
    if (!locked) {
      mouse.dragging = false; mouse.dragBtn = -1;
      // Esc exits pointer lock → open the pause menu (lock-loss pause), never during boot/title
      if (was && locked === false && !suppressed && G.state && (G.state.game === 'running')) {
        setPause(true, 'locklost');
      }
    }
  }
  function onLockError() { lockPending = false; lockFailed = true; state.locked = false; state.fallback = true; }

  // ——— mouse (LMB fire / RMB aim; hold-and-drag look when pointer lock is unavailable) ———
  function shouldIgnoreTarget(e) {
    const t = e.target;
    return !!(t && t.closest && t.closest('button, a, input, select, textarea, #bench-overlay'));
  }
  function onMouseDown(e) {
    if (disposed || shouldIgnoreTarget(e)) return;
    if (e.button === 0) mouse.b0 = true;
    else if (e.button === 1) mouse.b1 = true;
    else if (e.button === 2) mouse.b2 = true;
    mouse.lastX = e.clientX; mouse.lastY = e.clientY;
    if (!state.locked && e.target === canvas) {
      if (!state.pauseReason || state.pauseReason === 'hidden') {
        mouse.dragging = true; mouse.dragBtn = e.button;
      }
      requestLock();
    } else if (state.locked) {
      mouse.dragging = false; mouse.dragBtn = -1; // locked mode never runs the drag-look path
    }
    if (e.button === 2) e.preventDefault();
  }
  function onMouseUp(e) {
    if (e.button === 0) mouse.b0 = false;
    else if (e.button === 1) mouse.b1 = false;
    else if (e.button === 2) mouse.b2 = false;
    if (e.button === mouse.dragBtn || !mouse.b0 && !mouse.b2) { mouse.dragging = false; mouse.dragBtn = -1; }
  }
  function onMouseMove(e) {
    if (disposed) return;
    if (suppressed || state.paused) { mouse.lastX = e.clientX; mouse.lastY = e.clientY; return; }
    const SPIKE = 160; // a single event beyond this is a pointer-lock glitch / OS jump, never a real flick
    const mx = e.movementX || 0, my = e.movementY || 0;
    if (state.locked) {
      if (lockFrames > 0) { mouse.lastX = e.clientX; mouse.lastY = e.clientY; return; }
      if (!Number.isFinite(mx) || !Number.isFinite(my) || Math.abs(mx) > SPIKE || Math.abs(my) > SPIKE) {
        lockSpikes++; lockDiscarded++;
        mouse.lastX = e.clientX; mouse.lastY = e.clientY; return; // discard spike, never rotate the view
      }
      pending.lookX += mx * MOUSE_SENS * sensMult;
      pending.lookY += my * MOUSE_SENS * sensMult;
    } else if (mouse.dragging && (mouse.b0 || mouse.b2)) {
      // fallback hold-and-drag: prefer movementX when present, otherwise client deltas (clamped)
      let dx = mx !== 0 ? mx : (e.clientX - mouse.lastX);
      let dy = my !== 0 ? my : (e.clientY - mouse.lastY);
      if (!Number.isFinite(dx) || !Number.isFinite(dy) || Math.abs(dx) > SPIKE || Math.abs(dy) > SPIKE) {
        lockSpikes++; lockDiscarded++;
        dx = 0; dy = 0;
      }
      pending.lookX += dx * DRAG_SENS * sensMult;
      pending.lookY += dy * DRAG_SENS * sensMult;
    }
    mouse.lastX = e.clientX; mouse.lastY = e.clientY;
  }
  function onContextMenu(e) { if (e.target === canvas || (e.target && e.target.closest && e.target.closest('#gl'))) e.preventDefault(); }

  // ——— touch (Phase 12): left 46 % = floating move stick, right side = drag-look, plus the touch-HUD button API ———
  // Phase 12b (real-device fix): some mobile browsers deliver touch PointerEvents with clientX/clientY = 0 (and there
  // are WebViews where touch pointers are unusable). The gameplay touch path is therefore driven exclusively by
  // Touch Events: clientX/clientY on Touch objects are reliable on every mobile browser, `Touch.identifier` names the
  // finger, and touched elements keep receiving touchmove after the finger slides off (implicit capture → FIRE drag).
  // Touch-type PointerEvents are not listened to at all, so a degenerate pointer stream can never hijack the input.
  const touchDbg = { starts: 0, moves: 0, ends: 0, cancels: 0, log: [] };
  function tlog(type, id, x, y) {
    touchDbg.log.push({ t: type, id: id | 0, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 });
    if (touchDbg.log.length > 12) touchDbg.log.shift();
  }
  function txy(t) {
    // clientX/clientY first; if a browser zeroes them, fall back to page coords (the page never scrolls)
    let x = t.clientX, y = t.clientY;
    if (!x && !y && (t.pageX || t.pageY)) { x = t.pageX - (window.scrollX || 0); y = t.pageY - (window.scrollY || 0); }
    return [Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0];
  }
  function touchBlockedTarget(e) {
    const t = e.target;
    return !!(t && t.closest && t.closest('button, a, input, select, textarea, .panel, #pause, #title, #debrief, #touch .tbtn, #rotate-hint, #bench-overlay'));
  }
  function onTouchStart(e) {
    if (disposed) return;
    state.touch = true;
    if (touchBlockedTarget(e)) return;            // UI buttons / panels keep their native taps & clicks (no preventDefault here)
    if (state.paused || suppressed) return;
    if (e.cancelable) e.preventDefault();         // stop scroll / zoom / synthetic mouse events for gameplay touches
    const W = window.innerWidth || 640, H = window.innerHeight || 360;
    const ct = e.changedTouches;
    for (let i = 0; i < ct.length; i++) {
      const t = ct[i];
      const id = t.identifier;
      const xy = txy(t);
      if (xy[0] < W * TOUCH_ZONE_SPLIT && touch.moveId < 0) {
        touch.moveId = id; touch.ox = xy[0]; touch.oy = xy[1];
        touch.mx = 0; touch.my = 0; touch.vx = 0; touch.vy = 0; touch.mag = 0; touch.sprint = false;
        touch.radius = Math.max(40, Math.min(64, Math.min(W, H) * 0.15));
      } else if (touch.lookId < 0) {
        touch.lookId = id; touch.lx = xy[0]; touch.ly = xy[1];
      }
      touchDbg.starts++; tlog('start', id, xy[0], xy[1]);
    }
  }
  function onTouchMove(e) {
    if (disposed) return;
    if ((touch.moveId >= 0 || touch.lookId >= 0) && e.cancelable) e.preventDefault();
    const ct = e.changedTouches;
    for (let i = 0; i < ct.length; i++) {
      const t = ct[i];
      const id = t.identifier;
      const xy = txy(t);
      if (id === touch.moveId) {
        const max = touch.radius || 56;
        const vx = (xy[0] - touch.ox) / max;
        const vy = -(xy[1] - touch.oy) / max;     // screen up = forward
        const l = Math.hypot(vx, vy);
        const cl = l > 1 ? 1 / l : 1;
        touch.vx = vx * cl; touch.vy = vy * cl;   // raw clamped vector (joystick knob visual)
        const m = Math.min(1, l);
        if (m < TOUCH_STICK_DEAD) { touch.mx = 0; touch.my = 0; touch.mag = 0; }
        else { const s = (m - TOUCH_STICK_DEAD) / ((1 - TOUCH_STICK_DEAD) * m); touch.mx = vx * s; touch.my = vy * s; touch.mag = Math.min(1, s * m); }
        touch.sprint = l > 0.92 && vy > 0.9;      // push the stick to the top rim → sprint
        if (touch.sprint && state.touchAds) state.touchAds = false; // pushing into sprint leaves ADS
        if (touchDbg.moves % 6 === 0) tlog('move', id, xy[0], xy[1]);
        touchDbg.moves++;
      } else if (id === touch.lookId) {
        if (!state.paused && !suppressed) touchLook(xy[0] - touch.lx, xy[1] - touch.ly, 1);
        touch.lx = xy[0]; touch.ly = xy[1];
        if (touchDbg.moves % 6 === 0) tlog('move', id, xy[0], xy[1]);
        touchDbg.moves++;
      }
    }
  }
  function dropTouchHolds() {
    // drop every held gameplay touch (stick, look, FIRE latch) — the ADS toggle is a mode and is only cleared on pause/hide
    touch.moveId = -1; touch.lookId = -1; touch.mx = 0; touch.my = 0; touch.vx = 0; touch.vy = 0; touch.mag = 0; touch.sprint = false;
    fireTouchId = -1; touchFireHeld = false; touchFireLatchT = 0; state.touchFire = false;
  }
  function onTouchEnd(e) {
    if (disposed) return;
    const cancel = e.type === 'touchcancel';
    const ct = e.changedTouches;
    for (let i = 0; i < ct.length; i++) {
      const t = ct[i];
      const id = t.identifier;
      const xy = txy(t);
      if (id === touch.moveId) { touch.moveId = -1; touch.mx = 0; touch.my = 0; touch.vx = 0; touch.vy = 0; touch.mag = 0; touch.sprint = false; }
      if (id === touch.lookId) touch.lookId = -1;
      if (id === fireTouchId) releaseFire(id);
      if (cancel) { touchDbg.cancels++; tlog('cancel', id, xy[0], xy[1]); }
      else { touchDbg.ends++; tlog('end', id, xy[0], xy[1]); }
    }
    if (cancel) {
      // a cancelled touch sequence must never leave stick / FIRE latch / E hold stuck (whatever ids the browser reports)
      dropTouchHolds();
      virtualKeys.delete('KeyE');
    }
  }
  // ——— touch-HUD button API (issued by ui/index.js buttons; the touch identifier is forwarded from the handlers) ———
  function pressFire(id) {
    if (suppressed || state.paused) return;
    fireTouchId = id === undefined ? -2 : id;
    touchFireHeld = true; touchFireLatchT = TOUCH_FIRE_LATCH;
    state.touchFire = true; state.touch = true;
  }
  /** Drag while holding FIRE: the finger delta steers the view (tracking / recoil compensation while firing). */
  function dragFire(id, dx, dy) {
    if (id !== fireTouchId) return;
    fireDragX += dx; fireDragY += dy;
    if (!state.paused && !suppressed) touchLook(dx, dy, TOUCH_FIRE_LOOK);
  }
  function releaseFire(id) {
    if (id !== undefined && id !== fireTouchId) return;
    fireTouchId = -1; touchFireHeld = false; state.touchFire = false;
  }
  /** ADS button: tap-to-toggle aim (returns the new state). Second tap / weapon swap / sprint push turns it off. */
  function toggleAds() {
    if (suppressed || state.paused) return !!state.touchAds;
    state.touch = true;
    state.touchAds = !state.touchAds;
    return state.touchAds;
  }
  function adsOff() { if (state.touchAds) state.touchAds = false; return false; }
  /** Edge-triggered button tap (jump / reload / melee): mirrors a physical keydown (pending.* one-shot). */
  function tap(code) {
    if (suppressed || state.paused) return false;
    state.touch = true;
    if (code === 'Space' || code === 'jump') pending.jump = true;
    else if (code === 'KeyR' || code === 'reload') pending.reload = true;
    else if (code === 'KeyF' || code === 'melee') pending.melee = true;
    else return false;
    return true;
  }

  // ——— lifecycle ———
  function onVisibility() {
    if (document.hidden) {
      state.hidden = true;
      if (!state.paused) { state.paused = true; state.pauseReason = 'hidden'; }
      mouse.b0 = mouse.b1 = mouse.b2 = false; mouse.dragging = false; keys.clear();
      virtualKeys.clear(); resetTouchState();
    } else {
      state.hidden = false;
      if (state.paused && state.pauseReason === 'hidden') { state.paused = false; state.pauseReason = null; }
    }
  }

  state.pointerLockSupported = !!(canvas && typeof canvas.requestPointerLock === 'function');
  if (!state.pointerLockSupported) lockFailed = true;
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('mouseup', onMouseUp);
  window.addEventListener('mousemove', onMouseMove);
  if (canvas) {
    canvas.addEventListener('mousedown', onMouseDown);
    canvas.addEventListener('contextmenu', onContextMenu);
  } else {
    window.addEventListener('mousedown', onMouseDown);
  }
  document.addEventListener('pointerlockchange', onLockChange);
  document.addEventListener('pointerlockerror', onLockError);
  // Phase 12b: gameplay touches come from Touch Events only (non-passive start/move so preventDefault works on the canvas)
  window.addEventListener('touchstart', onTouchStart, { passive: false });
  window.addEventListener('touchmove', onTouchMove, { passive: false });
  window.addEventListener('touchend', onTouchEnd, { passive: true });
  window.addEventListener('touchcancel', onTouchEnd, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);

  function axis(v) { return Math.abs(v) > PAD_DEAD ? (v - Math.sign(v) * PAD_DEAD) / (1 - PAD_DEAD) : 0; }

  function update(dt) {
    if (lockFrames > 0) lockFrames--; // settle frames: the following mouse moves apply normally
    if (touchFireLatchT > 0) touchFireLatchT = Math.max(0, touchFireLatchT - dt);
    if (touch.moveId >= 0 && touch.sprint && state.touchAds) state.touchAds = false; // full-push sprint leaves ADS
    if (lockPending) {
      lockTimer -= dt;
      if (lockTimer <= 0) { lockPending = false; lockFailed = true; } // no pointerlockchange → treat as unavailable
    }
    const k = (c) => keys.has(c) || virtualKeys.has(c);
    // ——— keyboard axes ———
    let f = (k('KeyW') ? 1 : 0) - (k('KeyS') ? 1 : 0);
    let r = (k('KeyD') ? 1 : 0) - (k('KeyA') ? 1 : 0);
    let sprint = k('ShiftLeft') || k('ShiftRight');
    let crouch = k('KeyC') || k('ControlLeft') || k('ControlRight');
    let fire = mouse.b0 || k('Enter') || touch.fire || !!state.touchFire || touchFireLatchT > 0;
    let ads = mouse.b2 || touch.ads || !!state.touchAds;
    const interact = k('KeyE');
    // ——— keyboard turn (fallback friendly): Arrows + IJKL ———
    let kbYaw = 0, kbPitch = 0;
    if (k('ArrowLeft') || k('KeyJ')) kbYaw -= 1;
    if (k('ArrowRight') || k('KeyL')) kbYaw += 1;
    if (k('ArrowUp') || k('KeyI')) kbPitch -= 1;
    if (k('ArrowDown') || k('KeyK')) kbPitch += 1;
    // ——— touch stick ———
    if (touch.moveId >= 0) { r += touch.mx; f += touch.my; if (touch.sprint) sprint = true; }
    // ——— gamepad ———
    let padActive = false, padJump = false, padReload = false, padMelee = false, padPause = false;
    try {
      const pads = navigator.getGamepads ? navigator.getGamepads() : null;
      if (pads) {
        for (let i = 0; i < pads.length; i++) {
          const gp = pads[i];
          if (!gp || !gp.connected || !gp.buttons || !gp.axes) continue;
          const dz = (v) => (Math.abs(v) > 0.0001 ? v : 0);
          const lx = axis(gp.axes[0] || 0), ly = axis(gp.axes[1] || 0), rx = axis(gp.axes[2] || 0), ry = axis(gp.axes[3] || 0);
          if (lx || ly || rx || ry) padActive = true;
          r += lx; f += -ly;
          pending.lookX += rx * PAD_LOOK_RATE * dt;
          pending.lookY += ry * PAD_LOOK_RATE * dt;
          const btn = (n) => !!(gp.buttons[n] && (gp.buttons[n].pressed || gp.buttons[n].value > 0.4));
          if (btn(7)) { fire = true; padActive = true; }
          if (btn(6)) { ads = true; padActive = true; }
          if (btn(10)) { sprint = true; padActive = true; }
          if (btn(1)) { crouch = true; padActive = true; }
          if (btn(12) || btn(13) || btn(14) || btn(15)) { sprint = sprint || btn(11) || ((btn(12) || btn(15)) && f > 0.8); }
          const bJump = btn(0) || btn(14), bReload = btn(2) || btn(3), bMelee = btn(4) || btn(5), bPause = btn(9);
          if (bJump && !padPrev.jump) padJump = true;
          if (bReload && !padPrev.reload) padReload = true;
          if (bMelee && !padPrev.melee) padMelee = true;
          if (bPause && !padPrev.pause) padPause = true;
          padPrev.jump = bJump; padPrev.reload = bReload; padPrev.melee = bMelee; padPrev.pause = bPause;
          if (btn(2) || btn(3) || btn(0) || btn(9)) padActive = true;
          break;
        }
      }
    } catch (err) { /* gamepad polling must never break the loop */ }
    state.gamepad = padActive;

    let lx = pending.lookX + kbYaw * KEY_TURN_RATE * dt;
    let ly = pending.lookY + kbPitch * KEY_TURN_RATE * dt;
    pending.lookX = 0; pending.lookY = 0;

    let jump = pending.jump || padJump;
    let reload = pending.reload || padReload;
    let melee = pending.melee || padMelee;
    pending.jump = pending.reload = pending.melee = false;
    if (padPause) setPause(!state.paused, 'manual');

    if (state.paused || suppressed) {
      // paused / FSM-owned screen: zero gameplay inputs immediately (fire stops at once, look/move frozen)
      fire = false; ads = false; r = 0; f = 0; sprint = false; jump = false; reload = false; melee = false;
      crouch = false; lx = 0; ly = 0;
      pending.jump = pending.reload = pending.melee = false;
      // Phase 12: held touch keys (E / crouch / stick / FIRE latch / ADS toggle) never survive a pause / FSM screen
      virtualKeys.clear(); resetTouchState();
    }
    state.interact = !state.paused && !suppressed && interact;

    const len = Math.hypot(r, f);
    if (len > 1) { r /= len; f /= len; }
    state.moveX = r; state.moveZ = f;
    state.forward = f > 0.1 ? 1 : 0; state.back = f < -0.1 ? 1 : 0;
    state.right = r > 0.1 ? 1 : 0; state.left = r < -0.1 ? 1 : 0;
    state.sprint = sprint; state.crouch = crouch;
    state.fire = fire; state.ads = ads;
    state.jump = jump; state.reload = reload; state.melee = melee;
    state.lookX = lx; state.lookY = ly;
    state.lookYaw = lx; state.lookPitch = ly;
    state.fallback = !state.locked;
    state.source = state.gamepad ? 'pad' : (state.touch ? 'touch' : (state.locked ? 'locked' : 'kb'));
  }

  function dispose() {
    disposed = true;
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('mouseup', onMouseUp);
    window.removeEventListener('mousemove', onMouseMove);
    if (canvas) {
      canvas.removeEventListener('mousedown', onMouseDown);
      canvas.removeEventListener('contextmenu', onContextMenu);
    } else {
      window.removeEventListener('mousedown', onMouseDown);
    }
    document.removeEventListener('pointerlockchange', onLockChange);
    document.removeEventListener('pointerlockerror', onLockError);
    window.removeEventListener('touchstart', onTouchStart);
    window.removeEventListener('touchmove', onTouchMove);
    window.removeEventListener('touchend', onTouchEnd);
    window.removeEventListener('touchcancel', onTouchEnd);
    document.removeEventListener('visibilitychange', onVisibility);
  }

  return {
    stub: false,
    implemented: true,
    phase: 5,
    state,
    update,
    dispose,
    togglePause(reason) { setPause(!state.paused, reason || 'manual'); },
    setPaused(p, reason) { setPause(!!p, reason || 'manual'); },
    /** FSM-owned screens (title / intro / dead / debrief): zero gameplay inputs without opening the pause menu */
    setSuppressed(on) { suppressed = !!on; if (on) { resetTouchState(); mouse.b0 = mouse.b1 = mouse.b2 = false; mouse.dragging = false; mouse.dragBtn = -1; pending.jump = pending.reload = pending.melee = false; pending.lookX = 0; pending.lookY = 0; virtualKeys.clear(); touch.fire = false; touch.ads = false; state.touchFire = false; state.touchAds = false; } },
    isSuppressed() { return suppressed; },
    setSensitivity(mult) { sensMult = Math.max(0.3, Math.min(2.5, Number(mult) || 1)); return sensMult; },
    getSensitivity() { return sensMult; },
    /** virtual key hold (touch buttons / UI): mirrors a held physical key */
    setVirtual(code, on) { if (on) virtualKeys.add(code); else virtualKeys.delete(code); },
    // Phase 12 touch-HUD API
    pressFire, dragFire, releaseFire, toggleAds, adsOff, tap, touchLook, resetTouchState,
    requestLock,
    /** drop every held input (held keys, mouse buttons, drags, virtual keys) — used by restart */
    clear() {
      keys.clear(); virtualKeys.clear();
      mouse.b0 = mouse.b1 = mouse.b2 = false; mouse.dragging = false; mouse.dragBtn = -1;
      pending.lookX = 0; pending.lookY = 0; pending.jump = false; pending.reload = false; pending.melee = false;
      resetTouchState();
    },
    getDebug() {
      return {
        locked: state.locked, fallback: state.fallback, everLocked: state.everLocked, lockFailed,
        paused: state.paused, pauseReason: state.pauseReason, source: state.source, suppressed, sensMult: +sensMult.toFixed(2),
        lockFrames, lockSpikes, lockDiscarded,
        keys: [...keys], virtualKeys: [...virtualKeys], mouse: { b0: mouse.b0, b2: mouse.b2, dragging: mouse.dragging },
        touchLookSens: TOUCH_LOOK_SENS, touchAdsSlow: TOUCH_ADS_SLOW, touchZoneSplit: TOUCH_ZONE_SPLIT, touchFireLatch: TOUCH_FIRE_LATCH,
        touch: { moveId: touch.moveId, lookId: touch.lookId, ox: +touch.ox.toFixed(1), oy: +touch.oy.toFixed(1), vx: +touch.vx.toFixed(3), vy: +touch.vy.toFixed(3), mx: +touch.mx.toFixed(3), my: +touch.my.toFixed(3), mag: +touch.mag.toFixed(3), sprint: !!touch.sprint, radius: touch.radius, fireHeld: touchFireHeld, fireId: fireTouchId, latch: +touchFireLatchT.toFixed(3), ads: !!state.touchAds, fireDragX, fireDragY, src: 'touch-events', starts: touchDbg.starts, moves: touchDbg.moves, ends: touchDbg.ends, cancels: touchDbg.cancels, log: touchDbg.log.slice(-8) },
      };
    },
  };
}
