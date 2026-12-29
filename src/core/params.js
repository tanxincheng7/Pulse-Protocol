// URL hook parsing: ?show= ?shot=1 ?cam= ?seed= ?dt= ?q= ?autostart=1 ?noaudio=1 ?noweapon=1 ?wpose= ?bench=1 #bench
// Produces plain `params` (exposed as G.params) plus a normalized `flags` object.

const TRUEISH = (v) => v !== '0' && v !== 'false' && v !== 'no' && v !== 'off';

export function parseCam(value) {
  if (value == null) return null;
  if (Array.isArray(value)) {
    const c = value.map(Number);
    return c.length === 6 && c.every(Number.isFinite) ? c : null;
  }
  const parts = String(value).split(',').map((s) => Number(s.trim()));
  return parts.length === 6 && parts.every(Number.isFinite) ? parts : null;
}

export function parseParams(location) {
  const search = new URLSearchParams(location.search || '');
  const params = {};
  for (const [k, v] of search) params[k] = v;
  const hash = String(location.hash || '').replace(/^#/, '').split('?')[0];

  const flag = (name) => (name in params ? TRUEISH(params[name]) : false);
  const num = (name) => {
    if (!(name in params)) return NaN;
    return Number(params[name]);
  };

  const bench = flag('bench') || hash === 'bench';
  const shot = flag('shot') || bench;
  const showRaw = params.show;
  const show = showRaw !== undefined && TRUEISH(showRaw) ? String(showRaw) : null;

  // seed: numeric if it parses, otherwise hashed downstream in boot (see context)
  const seedNum = num('seed');
  const seedIsNumeric = Number.isFinite(seedNum);
  const seedRaw = seedIsNumeric ? (Math.floor(seedNum) >>> 0) : (params.seed !== undefined ? String(params.seed) : null);

  let dt = num('dt');
  dt = Number.isFinite(dt) && dt > 0 && dt <= 0.1 ? dt : null;

  let benchDur = num('benchdur');
  benchDur = Number.isFinite(benchDur) && benchDur >= 1 && benchDur <= 300 ? benchDur : null;

  // Phase 12: ?touch=1 forces the mobile touch UI / controls (even on a desktop mouse), ?touch=0 disables them.
  // Omitted → auto-detect via coarse pointer / mobile UA (see quality.js resolveTouchMode).
  const touchRaw = params.touch;
  const touch = touchRaw === undefined ? null : TRUEISH(touchRaw);

  const flags = {
    shot,                                    // deterministic capture mode (also true for bench)
    bench,                                   // #bench / ?bench=1 flythrough
    show,                                    // ?show=<mod> | null
    touch,                                   // true = force touch UI, false = force off, null = auto
    touchDbg: flag('tdbg'),                 // ?tdbg=1: on-screen touch-event / coordinate readout (real-device diagnostics)
    autostart: flag('autostart') || shot,    // skip title
    noaudio: flag('noaudio') || bench,       // mount audio stub
    noweapon: flag('noweapon'),              // hide viewmodel
    wpose: params.wpose ? String(params.wpose) : null,
    q: params.q ? String(params.q) : null,
    seedRaw,
    seedIsNumeric,
    dt,
    benchDur,
  };

  return { params, flags, hash };
}
