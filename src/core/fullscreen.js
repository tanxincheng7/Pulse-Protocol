// fullscreen.js — Phase 12: Fullscreen API wrapper + landscape orientation lock + graceful fallback.
// Not a registry module (keeps the 16-module contract): ui/index.js instantiates it and exposes it as
// `G.fullscreen`, emitting `display:fullscreen` { active, supported } on every change.
//
// · Desktop Chrome / Edge / Firefox / Android Chrome: documentElement.requestFullscreen({ navigationUI: 'hide' });
// · Fullscreen enter attempts screen.orientation.lock('landscape') (allowed inside fullscreen on Android; rejected
//   calls are swallowed silently);
// · iPhone Safari has no element-level fullscreen API: `supported` is false, enter()/toggle() resolve to false without
//   throwing, and the UI shows an "Add to Home Screen" hint instead (the meta tags in index.html make a home-screen
//   launch run full-screen).

export function createFullscreen(G) {
  const doc = document;
  const root = doc.documentElement;
  const listeners = [];
  const reqFn = root.requestFullscreen || root.webkitRequestFullscreen || root.mozRequestFullScreen || root.msRequestFullscreen || null;
  const exitFn = doc.exitFullscreen || doc.webkitExitFullscreen || doc.mozCancelFullScreen || doc.msExitFullscreen || null;
  function current() {
    return doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement || doc.msFullscreenElement || null;
  }
  const api = {
    stub: false, implemented: true,
    supported: !!reqFn,
    autoTried: false, autoRejected: 0,
    get active() { return !!current(); },
    isActive() { return !!current(); },
    onChange(fn) { if (typeof fn === 'function') listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; },
    _emit() {
      const active = api.active;
      try { G.events.emit('display:fullscreen', { active, supported: api.supported }); } catch (err) { /* noop */ }
      for (const fn of listeners.slice()) { try { fn(active); } catch (err) { /* noop */ } }
      return active;
    },
    /** Request fullscreen. Returns true when fullscreen is active afterwards. `opts.auto` marks the silent
     *  game-start attempt (a rejection is remembered so the UI never nags / re-prompts). */
    async enter(opts = {}) {
      if (!reqFn) { if (opts && opts.auto) api.autoRejected++; return false; }
      if (api.active) return true;
      try {
        const p = reqFn.call(root, { navigationUI: 'hide' });
        if (p && typeof p.then === 'function') await p;
      } catch (err) {
        if (opts && opts.auto) api.autoRejected++;
        else api.autoRejected++;
        api._emit();
        return api.active;
      }
      try {
        if (typeof screen !== 'undefined' && screen.orientation && typeof screen.orientation.lock === 'function') {
          const lp = screen.orientation.lock('landscape');
          if (lp && typeof lp.catch === 'function') lp.catch(() => {});
        }
      } catch (err) { /* orientation lock is best-effort */ }
      api._emit();
      return api.active;
    },
    async exit() {
      if (!api.active || !exitFn) return false;
      try {
        const p = exitFn.call(doc);
        if (p && typeof p.then === 'function') await p;
      } catch (err) { /* noop */ }
      api._emit();
      return api.active;
    },
    toggle() { return api.active ? api.exit() : api.enter(); },
  };
  const onCh = () => api._emit();
  doc.addEventListener('fullscreenchange', onCh);
  doc.addEventListener('webkitfullscreenchange', onCh);
  G.fullscreen = api;
  return api;
}
