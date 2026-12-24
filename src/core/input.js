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

export function create(G) {
  const canvas = document.getElementById('gl') || document.querySelector('canvas');
  const keys = new Set();
  const pending = { lookX: 0, lookY: 0, jump: false, reload: false, melee: false };
  const mouse = { b0: false, b1: false, b2: false, lastX: 0, lastY: 0, dragging: false, dragBtn: -1 };
  const touch = { moveId: -1, lookId: -1, ox: 0, oy: 0, mx: 0, my: 0, lx: 0, ly: 0, fire: false, ads: false };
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
    if (p && !state.paused) { state.paused = true; state.pauseReason = reason || 'manual'; }
    else if (!p && state.paused) { state.paused = false; state.pauseReason = null; }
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

  // ——— touch (left half = floating move stick, right half = drag look) ———
  function onPointerDown(e) {
    if (e.pointerType !== 'touch' || disposed) return;
    state.touch = true;
    const half = window.innerWidth * 0.5;
    if (e.clientX < half && touch.moveId < 0) {
      touch.moveId = e.pointerId; touch.ox = e.clientX; touch.oy = e.clientY; touch.mx = 0; touch.my = 0;
    } else if (touch.lookId < 0) {
      touch.lookId = e.pointerId; touch.lx = e.clientX; touch.ly = e.clientY;
    }
  }
  function onPointerMove(e) {
    if (e.pointerType !== 'touch' || disposed) return;
    if (e.pointerId === touch.moveId) {
      const max = 56;
      touch.mx = Math.max(-1, Math.min(1, (e.clientX - touch.ox) / max));
      touch.my = Math.max(-1, Math.min(1, -(e.clientY - touch.oy) / max));
    } else if (e.pointerId === touch.lookId) {
      pending.lookX += (e.clientX - touch.lx) * DRAG_SENS * sensMult;
      pending.lookY += (e.clientY - touch.ly) * DRAG_SENS * sensMult;
      touch.lx = e.clientX; touch.ly = e.clientY;
    }
  }
  function onPointerUp(e) {
    if (e.pointerType !== 'touch') return;
    if (e.pointerId === touch.moveId) { touch.moveId = -1; touch.mx = 0; touch.my = 0; }
    if (e.pointerId === touch.lookId) touch.lookId = -1;
  }

  // ——— lifecycle ———
  function onVisibility() {
    if (document.hidden) {
      state.hidden = true;
      if (!state.paused) { state.paused = true; state.pauseReason = 'hidden'; }
      mouse.b0 = mouse.b1 = mouse.b2 = false; mouse.dragging = false; keys.clear();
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
  window.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);
  document.addEventListener('visibilitychange', onVisibility);

  function axis(v) { return Math.abs(v) > PAD_DEAD ? (v - Math.sign(v) * PAD_DEAD) / (1 - PAD_DEAD) : 0; }

  function update(dt) {
    if (lockFrames > 0) lockFrames--; // settle frames: the following mouse moves apply normally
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
    let fire = mouse.b0 || k('Enter') || touch.fire || !!state.touchFire;
    let ads = mouse.b2 || touch.ads || !!state.touchAds;
    const interact = k('KeyE');
    // ——— keyboard turn (fallback friendly): Arrows + IJKL ———
    let kbYaw = 0, kbPitch = 0;
    if (k('ArrowLeft') || k('KeyJ')) kbYaw -= 1;
    if (k('ArrowRight') || k('KeyL')) kbYaw += 1;
    if (k('ArrowUp') || k('KeyI')) kbPitch -= 1;
    if (k('ArrowDown') || k('KeyK')) kbPitch += 1;
    // ——— touch stick ———
    if (touch.moveId >= 0) { r += touch.mx; f += touch.my; if (touch.my > 0.92) sprint = true; }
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
    window.removeEventListener('pointerdown', onPointerDown);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);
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
    setSuppressed(on) { suppressed = !!on; if (on) { mouse.b0 = mouse.b1 = mouse.b2 = false; mouse.dragging = false; mouse.dragBtn = -1; pending.jump = pending.reload = pending.melee = false; pending.lookX = 0; pending.lookY = 0; virtualKeys.clear(); touch.fire = false; touch.ads = false; state.touchFire = false; state.touchAds = false; } },
    isSuppressed() { return suppressed; },
    setSensitivity(mult) { sensMult = Math.max(0.3, Math.min(2.5, Number(mult) || 1)); return sensMult; },
    getSensitivity() { return sensMult; },
    /** virtual key hold (touch buttons / UI): mirrors a held physical key */
    setVirtual(code, on) { if (on) virtualKeys.add(code); else virtualKeys.delete(code); },
    requestLock,
    /** drop every held input (held keys, mouse buttons, drags, virtual keys) — used by restart */
    clear() {
      keys.clear(); virtualKeys.clear();
      mouse.b0 = mouse.b1 = mouse.b2 = false; mouse.dragging = false; mouse.dragBtn = -1;
      pending.lookX = 0; pending.lookY = 0; pending.jump = false; pending.reload = false; pending.melee = false;
      touch.moveId = -1; touch.lookId = -1; touch.mx = 0; touch.my = 0; touch.fire = false; touch.ads = false; state.touchFire = false; state.touchAds = false;
    },
    getDebug() {
      return {
        locked: state.locked, fallback: state.fallback, everLocked: state.everLocked, lockFailed,
        paused: state.paused, pauseReason: state.pauseReason, source: state.source, suppressed, sensMult: +sensMult.toFixed(2),
        lockFrames, lockSpikes, lockDiscarded,
        keys: [...keys], virtualKeys: [...virtualKeys], mouse: { b0: mouse.b0, b2: mouse.b2, dragging: mouse.dragging },
      };
    },
  };
}
