// Typed Event Bus — the ONLY channel between modules (zero direct cross-module calls).
// 33 standard FPS events (DESIGN.md §4.3). Payload schemas are documented inline for the parallel contract.

export const EVENTS = Object.freeze([
  // Weapon
  'weapon:fire', 'weapon:dry', 'weapon:reload', 'weapon:melee',
  // Combat & Impacts
  'impact', 'explosion', 'shell:bounce',
  // Player
  'player:step', 'player:jump', 'player:land', 'player:hit', 'player:hitEnemy', 'player:dead', 'player:rescued',
  // Enemies
  'enemy:spawn', 'enemy:alert', 'enemy:telegraph', 'enemy:fire', 'enemy:melee', 'enemy:step', 'enemy:hit', 'enemy:killed',
  // Objectives & Flow
  'game:state', 'objective:progress', 'objective:done', 'objective:all', 'extraction:reached', 'radio:line',
  // Environment & System
  'thunder', 'input:lock', 'quality:auto', 'ui:click', 'ui:hover',
]);

// Optional payload documentation (for humans + code review; not enforced at runtime).
export const EVENT_DOCS = Object.freeze({
  'weapon:fire': '{ origin, dir, ammo, ads }',
  'weapon:dry': '{ ammo: 0 }',
  'weapon:reload': "{ phase: 'start'|'magout'|'magin'|'bolt', empty }",
  'weapon:melee': '{ hit: boolean }',
  'impact': '{ point, normal, surface, enemy, part, from, dir }',
  'explosion': '{ pos, radius }',
  'shell:bounce': '{ pos, surface }',
  'player:step': '{ surface, puddle, speed }',
  'player:jump': '{}',
  'player:land': '{ speed }',
  'player:hit': '{ dmg, from, dir }',
  'player:hitEnemy': '{ enemy, part, crit, killed }',
  'player:dead': '{ cause }',
  'player:rescued': '{ checkpoint }',
  'enemy:spawn': '{ type, pos }',
  'enemy:alert': '{ enemy, pos }',
  'enemy:telegraph': '{ enemy, type, dur }',
  'enemy:fire': '{ enemy, type, origin, dir }',
  'enemy:melee': '{ enemy, dmg }',
  'enemy:step': '{ enemy, pos, surface }',
  'enemy:hit': '{ enemy, part, dmg, crit, point }',
  'enemy:killed': '{ enemy, type, pos, by }',
  'game:state': '{ from, to }',
  'objective:progress': '{ id, t, hold }',
  'objective:done': '{ id }',
  'objective:all': '{}',
  'extraction:reached': '{ pos }',
  'radio:line': '{ id, speaker, text }',
  'thunder': '{ near, x, z }',
  'input:lock': '{ locked }',
  'quality:auto': '{ from, to, reason }',
  'ui:click': '{ id }',
  'ui:hover': '{ id }',
});

const EVENT_SET = new Set(EVENTS);

export function createEventBus(options = {}) {
  const warnUnknown = options.warnUnknown !== false;
  const onError = options.onError || null; // (err, type, payload) => void — wired to telemetry by boot
  const listeners = new Map();             // type -> Array<entry>
  const counts = Object.create(null);
  const warned = new Set();
  const log = [];
  const LOG_MAX = 120;
  let emitted = 0;
  let errorHandler = onError;

  function add(type, fn, once) {
    if (typeof fn !== 'function') return () => {};
    if (warnUnknown && !EVENT_SET.has(type) && !warned.has(type)) {
      warned.add(type);
      console.warn(`[events] unknown event type "${type}" (not in EVENTS contract)`);
    }
    let arr = listeners.get(type);
    if (!arr) { arr = []; listeners.set(type, arr); }
    const entry = { fn, once };
    arr.push(entry);
    return () => removeEntry(type, entry);
  }

  function removeEntry(type, entry) {
    const arr = listeners.get(type);
    if (!arr) return;
    const i = arr.indexOf(entry);
    if (i >= 0) arr.splice(i, 1);
    if (arr.length === 0) listeners.delete(type);
  }

  function on(type, fn) { return add(type, fn, false); }
  function once(type, fn) { return add(type, fn, true); }

  function off(type, fn) {
    if (fn === undefined) { listeners.delete(type); return; }
    const arr = listeners.get(type);
    if (!arr) return;
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i].fn === fn) arr.splice(i, 1);
    if (arr.length === 0) listeners.delete(type);
  }

  function emit(type, payload) {
    emitted++;
    counts[type] = (counts[type] || 0) + 1;
    log.push({ type, t: Math.round(performance.now()), payload: summarize(payload) });
    if (log.length > LOG_MAX) log.shift();
    const arr = listeners.get(type);
    if (!arr || arr.length === 0) return;
    const snapshot = arr.slice(); // safe against on/off during emit
    for (let i = 0; i < snapshot.length; i++) {
      const entry = snapshot[i];
      if (entry.once) removeEntry(type, entry);
      try {
        entry.fn(payload);
      } catch (err) {
        if (errorHandler) errorHandler(err, type, payload);
        else console.error(`[events] listener for "${type}" threw:`, err);
      }
    }
  }

  function summarize(payload) {
    if (payload === undefined) return undefined;
    if (payload === null || typeof payload !== 'object') return payload;
    const keys = Object.keys(payload);
    return keys.length <= 8 ? keys.join(',') : keys.slice(0, 8).join(',') + '…';
  }

  return {
    on, once, off, emit,
    has(type) { return (listeners.get(type)?.length || 0) > 0; },
    listenerCount(type) { return listeners.get(type)?.length || 0; },
    eventCount() { return emitted; },
    countsSnapshot() { return { ...counts }; },
    log: () => log.slice(),
    clear() { listeners.clear(); },
    setErrorHandler(fn) { errorHandler = fn; },
  };
}
