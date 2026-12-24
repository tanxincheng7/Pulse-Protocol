// audio/dsp.js — pure Float32Array DSP primitives + procedural recipe generators (AUDIO_TABLE `gen` names).
// Every generator is a JS generator function so long buffers (beds, thunder, music stems, IRs) can be
// time-sliced (~6 ms budget per frame) without blocking the main thread. Seeded deterministically by
// hash(name + variant). Output buffers are normalized to peak 1.0; the mixer applies table.peak.

export function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const TAU = Math.PI * 2;
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const expEnv = (t, tau) => Math.exp(-t / tau);

// ————————————————————————————————————————————————————————————
// primitives
// ————————————————————————————————————————————————————————————
function bq(type, f, q, sr) {
  const w0 = TAU * Math.min(f, sr * 0.45) / sr, cs = Math.cos(w0), sn = Math.sin(w0), alpha = sn / (2 * Math.max(0.05, q));
  let b0, b1, b2, a0, a1, a2;
  if (type === 'lp') { b0 = (1 - cs) / 2; b1 = 1 - cs; b2 = b0; }
  else if (type === 'hp') { b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = b0; }
  else { b0 = alpha; b1 = 0; b2 = -alpha; } // band-pass (0 dB peak)
  a0 = 1 + alpha; a1 = -2 * cs; a2 = 1 - alpha;
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}
/** RBJ biquad in place; f may be a function(u01) for sweeps. */
function filt(buf, type, f, q, sr, from = 0, to = buf.length) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  const sweep = typeof f === 'function';
  let c = sweep ? bq(type, f(0), q, sr) : bq(type, f, q, sr);
  for (let i = from; i < to; i++) {
    if (sweep && (i & 63) === 0) c = bq(type, f((i - from) / Math.max(1, to - from - 1)), q, sr);
    const x = buf[i];
    const y = c[0] * x + c[1] * x1 + c[2] * x2 - c[3] * y1 - c[4] * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y; buf[i] = y;
  }
  return buf;
}
function env(buf, fn, from = 0, to = buf.length, sr = 44100) {
  for (let i = from; i < to; i++) buf[i] *= fn((i - from) / sr, (i - from) / Math.max(1, to - from - 1));
  return buf;
}
function noise(n, rnd) { const b = new Float32Array(n); for (let i = 0; i < n; i++) b[i] = rnd() * 2 - 1; return b; }
function addNoise(buf, rnd, sr, t0, dur, envFn, gain = 1, shape = null) {
  const a = Math.max(0, Math.floor(t0 * sr)), n = Math.min(buf.length - a, Math.floor(dur * sr));
  if (n <= 0) return;
  const tmp = noise(n, rnd);
  if (shape) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    const c = bq(shape.type || 'lp', typeof shape.f === 'function' ? shape.f(0) : shape.f, shape.q || 0.7, sr);
    for (let i = 0; i < n; i++) {
      const cc = (typeof shape.f === 'function' && (i & 63) === 0) ? bq(shape.type || 'lp', shape.f(i / n), shape.q || 0.7, sr) : c;
      const x = tmp[i]; const y = cc[0] * x + cc[1] * x1 + cc[2] * x2 - cc[3] * y1 - cc[4] * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y; tmp[i] = y;
    }
  }
  for (let i = 0; i < n; i++) buf[a + i] += tmp[i] * envFn(i / sr, i / Math.max(1, n - 1)) * gain;
}
function addTone(buf, sr, t0, dur, freqFn, ampFn, shape = 'sin', harm2 = 0) {
  const a = Math.max(0, Math.floor(t0 * sr)), n = Math.min(buf.length - a, Math.floor(dur * sr));
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr, u = i / n;
    const f = typeof freqFn === 'function' ? freqFn(t, u) : freqFn;
    ph += TAU * f / sr;
    let s;
    if (shape === 'sin') s = Math.sin(ph);
    else if (shape === 'tri') s = (2 / Math.PI) * Math.asin(Math.sin(ph));
    else if (shape === 'saw') { const p = (ph / TAU) % 1; s = 2 * p - 1; }
    else { const p = (ph / TAU) % 1; s = p < 0.5 ? 1 : -1; }
    if (harm2) s += harm2 * Math.sin(ph * 2);
    buf[a + i] += s * ampFn(t, u);
  }
}
/** modal resonator ping: sum of decaying sinusoids */
function addModes(buf, sr, t0, modes, gain = 1) {
  for (const [f, amp, tau, ph0 = 0] of modes) {
    const a = Math.max(0, Math.floor(t0 * sr)), n = Math.min(buf.length - a, Math.floor(Math.min(1.2, tau * 6) * sr));
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      buf[a + i] += Math.sin(TAU * f * t + ph0) * amp * Math.exp(-t / tau) * gain * Math.min(1, t * 3000 + 0.05);
    }
  }
}
function saturate(buf, k = 1.6) {
  const n = Math.tanh(k);
  for (let i = 0; i < buf.length; i++) buf[i] = Math.tanh(buf[i] * k) / n;
  return buf;
}
function normalize(chs, peak = 1) {
  let mx = 0;
  for (const c of chs) for (let i = 0; i < c.length; i++) { const a = Math.abs(c[i]); if (a > mx) mx = a; }
  if (mx > 1e-9) { const k = peak / mx; for (const c of chs) for (let i = 0; i < c.length; i++) c[i] *= k; }
  return chs;
}
function fadeEdges(ch, sr, fin = 0.003, fout = 0.01) {
  const a = Math.min(ch.length >> 1, Math.floor(fin * sr)), b = Math.min(ch.length >> 1, Math.floor(fout * sr));
  for (let i = 0; i < a; i++) ch[i] *= i / a;
  for (let i = 0; i < b; i++) ch[ch.length - 1 - i] *= i / b;
  return ch;
}
/** seam-free loop: crossfade the tail into the head and shorten (works for noise-ish beds). */
function foldLoop(ch, sr, xf = 0.04) {
  const F = Math.min(ch.length >> 2, Math.floor(xf * sr));
  const N = ch.length - F;
  const out = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    if (i < F) { const w = i / F; out[i] = ch[i] * w + ch[N + i] * (1 - w); }
    else out[i] = ch[i];
  }
  return out;
}
function* loop(n, fn, step = 8191) {
  for (let i = 0; i < n; i++) { fn(i); if ((i & step) === step) yield; }
}

// ————————————————————————————————————————————————————————————
// generators — each returns { ch: Float32Array[], sr }
// ————————————————————————————————————————————————————————————
const G = {};

G.rifle_shot = function* (p) {
  const { sr, dur, rnd, variant } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  const v = variant;
  // Phase 11 mix: transient tamed — softer, darker HP crack; the mid pressure body + low thump carry the shot
  addNoise(b, rnd, sr, 0, 0.045, (t) => expEnv(t, 0.009 + v * 0.001), 0.60, { type: 'hp', f: 2300 + v * 300, q: 0.7 });
  // mid body: broadband pressure burst
  addNoise(b, rnd, sr, 0, 0.17, (t) => expEnv(t, 0.030 + v * 0.004), 0.95, { type: 'lp', f: (u) => 4600 - 3400 * u, q: 0.8 });
  // low-end thump
  addTone(b, sr, 0, 0.24, (t) => 140 - 72 * Math.min(1, t / 0.09) - v * 8, (t) => expEnv(t, 0.046) * 0.85, 'sin');
  // mechanical bolt clatter (quiet, short)
  addNoise(b, rnd, sr, 0.03 + v * 0.004, 0.07, (t) => expEnv(t, 0.014), 0.26, { type: 'bp', f: 1800 + v * 140, q: 1.6 });
  addModes(b, sr, 0.03 + v * 0.004, [[2350 + v * 60, 0.10, 0.025], [3400, 0.07, 0.018]], 1);
  const ch = normalize([saturate(b, 1.5)], 1); fadeEdges(ch[0], sr, 0.0005, 0.04);
  return { ch, sr };
};
G.tail = function* (p) {
  const indoor = /_in$/.test(p.name);
  const { sr, rnd, dur } = p, n = Math.floor(dur * sr), b = noise(n, rnd);
  // decaying noise tail: LP sweep closing over time, slow swell-in for distance feel
  filt(b, 'lp', (u) => (indoor ? 1400 : 3600) * Math.pow(1 - u * 0.82, 1.4) + 140, 0.6, sr);
  filt(b, 'hp', 130, 0.6, sr);
  const tau = (indoor ? 0.28 : 0.46);
  const len = Math.min(n, Math.floor(tau * 6 * sr));
  for (let i = 0; i < n; i++) { const t = i / sr; b[i] *= Math.min(1, t / 0.012) * Math.exp(-t / tau) * (i < len ? 1 : Math.max(0, 1 - (i - len) / (n - len + 1))); if ((i & 8191) === 8191) yield; }
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.004, 0.15);
  return { ch, sr };
};
G.dry_click = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0, 0.012, (t) => expEnv(t, 0.002), 0.8, { type: 'hp', f: 3000, q: 0.7 });
  addModes(b, sr, 0, [[1650 + variant * 220, 0.5, 0.012], [2480 + variant * 180, 0.35, 0.009], [720, 0.22, 0.02]], 1);
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.0004, 0.01);
  return { ch, sr };
};
G.mag_release = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0, 0.02, (t) => expEnv(t, 0.004), 0.7, { type: 'bp', f: 2200, q: 1.4 });
  addModes(b, sr, 0.01, [[520, 0.5, 0.03], [1180, 0.3, 0.025], [2100, 0.2, 0.012]], 1);
  addTone(b, sr, 0.04, 0.1, (t) => 420 + 300 * t, (t) => expEnv(t, 0.03) * 0.18, 'sin');
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.0005, 0.02);
  return { ch, sr };
};
G.mag_in = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0, 0.03, (t) => expEnv(t, 0.006), 0.6, { type: 'bp', f: 1400 + variant * 160, q: 1.2 });
  addModes(b, sr, 0.004, [[240 + variant * 20, 0.8, 0.05], [610, 0.45, 0.04], [1320, 0.3, 0.025], [2450, 0.2, 0.015]], 1);
  addTone(b, sr, 0.03, 0.09, (t) => 190 - 40 * t, (t) => expEnv(t, 0.03) * 0.4, 'sin');
  const ch = normalize([saturate(b, 1.3)], 1); fadeEdges(ch[0], sr, 0.0005, 0.03);
  return { ch, sr };
};
G.bolt_rack = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0.01, 0.015, (t) => expEnv(t, 0.004), 0.6, { type: 'bp', f: 2600, q: 1.6 });
  addNoise(b, rnd, sr, 0.04, 0.14, (t) => Math.exp(-t / 0.07) * (0.6 + 0.4 * Math.sin(t * 190)), 0.55, { type: 'bp', f: (u) => 1500 + 900 * u, q: 2.2 });
  addNoise(b, rnd, sr, 0.205, 0.025, (t) => expEnv(t, 0.006), 0.9, { type: 'hp', f: 1800, q: 0.7 });
  addModes(b, sr, 0.2, [[260, 0.85, 0.06], [650, 0.5, 0.05], [1420, 0.35, 0.03], [2600, 0.22, 0.02]], 1);
  addTone(b, sr, 0.2, 0.12, (t) => 130 - 50 * Math.min(1, t / 0.08), (t) => expEnv(t, 0.035) * 0.6, 'sin');
  const ch = normalize([saturate(b, 1.25)], 1); fadeEdges(ch[0], sr, 0.001, 0.03);
  return { ch, sr };
};
G.whoosh = function* (p) {
  const { sr, dur, variant, rnd, name } = p, n = Math.floor(dur * sr), b = noise(n, rnd);
  const high = name === 'bolt_flyby';
  filt(b, 'bp', (u) => (high ? 900 : 320) + (variant * 90) + (high ? 1500 : 520) * Math.sin(Math.PI * u), 1.1, sr);
  for (let i = 0; i < n; i++) { const u = i / n; b[i] *= Math.pow(Math.sin(Math.PI * u), high ? 1.3 : 1.8); }
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.004, 0.02);
  return { ch, sr };
};
G.thud_metal = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addTone(b, sr, 0, 0.2, (t) => 95 - 45 * Math.min(1, t / 0.1), (t) => expEnv(t, 0.045) * 0.9, 'sin');
  addNoise(b, rnd, sr, 0, 0.06, (t) => expEnv(t, 0.012), 0.6, { type: 'lp', f: 1600, q: 0.7 });
  addModes(b, sr, 0, [[330 + variant * 30, 0.6, 0.09], [760, 0.4, 0.06], [1720, 0.25, 0.035]], 1);
  const ch = normalize([saturate(b, 1.4)], 1); fadeEdges(ch[0], sr, 0.0006, 0.03);
  return { ch, sr };
};
G.modal_ping = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  const f0 = 2500 + variant * 380;
  addModes(b, sr, 0, [[f0, 0.7, 0.075], [f0 * 1.52, 0.45, 0.05], [f0 * 2.31, 0.3, 0.03], [f0 * 0.61, 0.25, 0.09]], 1);
  addNoise(b, rnd, sr, 0, 0.006, (t) => expEnv(t, 0.0015), 0.7, { type: 'hp', f: 4000, q: 0.7 });
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.0004, 0.03);
  return { ch, sr };
};
G.impact_concrete = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  // Phase 11 dull, thick gravel / crumble — zero metallic resonance: heavy low-passed impact body + falling
  // narrow-band gravel crunch + discrete low-mid rubble ticks only (no modal partials at all)
  addNoise(b, rnd, sr, 0, 0.20, (t) => Math.min(1, t / 0.0015) * expEnv(t, 0.038 + variant * 0.004), 1.0, { type: 'lp', f: 1150 - variant * 90, q: 0.55 });
  addNoise(b, rnd, sr, 0.004, 0.16, (t) => Math.min(1, t / 0.004) * expEnv(t, 0.045), 0.72, { type: 'bp', f: (u) => 900 - 420 * u + variant * 60, q: 0.7 });
  addNoise(b, rnd, sr, 0, 0.05, (t) => expEnv(t, 0.012), 0.42, { type: 'lp', f: 540 + variant * 40, q: 0.7 });
  addTone(b, sr, 0, 0.2, (t) => 88 - 38 * Math.min(1, t / 0.09), (t) => expEnv(t, 0.048) * 0.85, 'sin', 0.25);
  for (let k = 0; k < 10; k++) {
    addNoise(b, rnd, sr, 0.02 + rnd() * 0.26, 0.016 + rnd() * 0.018, (t) => expEnv(t, 0.006 + rnd() * 0.003), 0.2 + rnd() * 0.14, { type: 'bp', f: 700 + rnd() * 900, q: 1.1 });
  }
  const ch = normalize([saturate(b, 1.4)], 1); fadeEdges(ch[0], sr, 0.0006, 0.03);
  return { ch, sr };
};
G.impact_wood = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  // hollow wood knock: strong hollow cavity modes (low fundamental + hollow partials) + dry splinter crack + timber thump
  const f0 = 310 + variant * 38;
  addModes(b, sr, 0, [[f0, 0.85, 0.060], [f0 * 1.58, 0.55, 0.040], [f0 * 2.45, 0.3, 0.026], [f0 * 0.52, 0.4, 0.075]], 1);
  addNoise(b, rnd, sr, 0, 0.03, (t) => expEnv(t, 0.006), 0.7, { type: 'bp', f: 1100 + variant * 160, q: 1.7 });
  addNoise(b, rnd, sr, 0, 0.010, (t) => expEnv(t, 0.002), 0.32, { type: 'bp', f: 2400, q: 1.4 });
  addTone(b, sr, 0, 0.11, (t) => 178 - 52 * Math.min(1, t / 0.06), (t) => expEnv(t, 0.034) * 0.65, 'sin', 0.2);
  const ch = normalize([saturate(b, 1.25)], 1); fadeEdges(ch[0], sr, 0.0004, 0.03);
  return { ch, sr };
};
G.impact_metal = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  // Phase 11b: bullet-on-steel ricochet — an ultra-short (35–75 ms), bright, high-frequency crisp "ta/ding" crackle.
  // No blacksmith-anvil body: high-Q inharmonic partials raised to ~3.45–4.0 kHz with very short decays; the old
  // low-mid hammer weight (0.42·f0 mode + 150 Hz thud) is gone apart from a faint, very short tick.
  const f0 = 3400 + variant * 260;
  addModes(b, sr, 0, [
    [f0, 0.86, 0.030 + variant * 0.003],          // crisp "ding" body — 90% of energy gone within ~40–50 ms
    [f0 * 1.31, 0.62, 0.022 + variant * 0.002],
    [f0 * 1.72, 0.5, 0.015],
    [f0 * 2.24, 0.34, 0.011],
    [f0 * 2.93, 0.22, 0.008],
  ], 1);
  // snapped attack: sub-millisecond HP crack + tight high glint band
  addNoise(b, rnd, sr, 0, 0.014, (t) => expEnv(t, 0.0028), 0.95, { type: 'hp', f: 4200, q: 0.7 });
  addNoise(b, rnd, sr, 0.001, 0.035, (t) => Math.min(1, t / 0.0008) * expEnv(t, 0.011), 0.34, { type: 'bp', f: f0 * 0.92, q: 2.4 });
  // faint contact tick only (8% level, 8 ms) — mass hint, no hammer thump
  addTone(b, sr, 0, 0.04, (t) => 190 - 70 * Math.min(1, t / 0.035), (t) => expEnv(t, 0.008) * 0.08, 'sin');
  const ch = normalize([saturate(b, 1.25)], 1); fadeEdges(ch[0], sr, 0.0003, 0.02);
  return { ch, sr };
};
G.impact_glass = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0, 0.03, (t) => expEnv(t, 0.006), 0.7, { type: 'hp', f: 3600, q: 0.7 });
  for (let k = 0; k < 5; k++) addModes(b, sr, k * 0.006, [[3200 + variant * 500 + k * 720 + rnd() * 200, 0.4 - k * 0.05, 0.035 - k * 0.004]], 1);
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.0004, 0.03);
  return { ch, sr };
};
G.splash = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  // Phase 11b: realistic crisp liquid slap/spatter "哗嚓 / 噗嗤" — NO pitched sliding sine bubble bloops (the old bloop
  // chirps read as cartoon water). Built only from wideband filtered pink/white noise bursts + micro droplet noise ticks:
  //   (1) fast-attack high-pass splash face snap (0–45 ms),
  //   (2) wide band-pass spray sheet ("hua") decaying, slight downward spectral tilt (noise, no pitch),
  //   (3) short low-mid noise "pu" slap body (band-passed noise, not a sine tone),
  //   (4) 16 tiny high-frequency random droplet spatter noise ticks.
  addNoise(b, rnd, sr, 0, 0.055, (t) => Math.min(1, t / 0.0012) * expEnv(t, 0.0105 + variant * 0.0015), 0.55, { type: 'hp', f: 750 + variant * 70, q: 0.5 });
  const sheet = noise(n, rnd);
  filt(sheet, 'bp', (u) => 2000 + variant * 90 - 850 * u, 0.5, sr);
  filt(sheet, 'hp', 420, 0.6, sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    sheet[i] *= Math.min(1, t / 0.006) * expEnv(t, 0.055 + variant * 0.008);
    if ((i & 8191) === 8191) yield;
  }
  for (let i = 0; i < n; i++) b[i] += sheet[i] * 1.1;
  addNoise(b, rnd, sr, 0, 0.08, (t) => Math.min(1, t / 0.002) * expEnv(t, 0.024), 0.80, { type: 'bp', f: (u) => 820 - 340 * u, q: 0.7 });
  for (let k = 0; k < 12; k++) {
    const t0 = 0.016 + rnd() * 0.22, tau = 0.0028 + rnd() * 0.0045;
    addNoise(b, rnd, sr, t0, tau * 5, (t) => expEnv(t, tau), 0.09 + rnd() * 0.09, { type: 'bp', f: 1500 + rnd() * 1600, q: 1.5 + rnd() * 1.0 });
  }
  // gentle top roll-off (pink-ish tilt so the spray reads as water, not white-noise hiss)
  filt(b, 'lp', 8200, 0.7, sr);
  const ch = normalize([saturate(b, 1.1)], 1); fadeEdges(ch[0], sr, 0.0006, 0.04);
  return { ch, sr };
};
G.impact_armor = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  const f0 = 880 + variant * 150;
  addModes(b, sr, 0, [[f0, 0.65, 0.05], [f0 * 1.73, 0.45, 0.04], [f0 * 2.6, 0.35, 0.028], [f0 * 4.1, 0.22, 0.018]], 1);
  addNoise(b, rnd, sr, 0, 0.04, (t) => expEnv(t, 0.009), 0.8, { type: 'bp', f: 2200, q: 1.0 });
  addTone(b, sr, 0, 0.1, (t) => 130 - 50 * Math.min(1, t / 0.06), (t) => expEnv(t, 0.025) * 0.45, 'sin');
  const ch = normalize([saturate(b, 1.35)], 1); fadeEdges(ch[0], sr, 0.0004, 0.03);
  return { ch, sr };
};
G.crit_ping = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  const f0 = 2900 + variant * 420;
  addModes(b, sr, 0, [[f0, 0.7, 0.06], [f0 * 1.5, 0.55, 0.05], [f0 * 2.02, 0.4, 0.035], [f0 * 3.1, 0.28, 0.022]], 1);
  addTone(b, sr, 0.012, 0.14, (t) => 4600 + 900 * Math.sin(t * 40) * 0.1, (t) => expEnv(t, 0.03) * 0.16, 'sin');
  addNoise(b, rnd, sr, 0, 0.012, (t) => expEnv(t, 0.003), 0.6, { type: 'hp', f: 4200, q: 0.7 });
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.0004, 0.03);
  return { ch, sr };
};
G.step_wet = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0, 0.12, (t) => Math.min(1, t / 0.006) * expEnv(t, 0.03 + variant * 0.004), 0.85, { type: 'bp', f: 950 + variant * 120, q: 0.8 });
  addTone(b, sr, 0.004, 0.1, (t) => 88 - 30 * Math.min(1, t / 0.05), (t) => expEnv(t, 0.03) * 0.5, 'sin');
  if (variant >= 2) addNoise(b, rnd, sr, 0.02, 0.08, (t) => expEnv(t, 0.02), 0.25, { type: 'bp', f: 2400, q: 1.4 });
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.001, 0.03);
  return { ch, sr };
};
G.step_puddle = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0, 0.16, (t) => Math.min(1, t / 0.009) * expEnv(t, 0.045 + variant * 0.008), 0.95, { type: 'bp', f: (u) => 800 + 1400 * u + variant * 110, q: 1.0 });
  addTone(b, sr, 0.004, 0.09, (t) => 82 - 28 * Math.min(1, t / 0.05), (t) => expEnv(t, 0.028) * 0.45, 'sin');
  for (let k = 0; k < 4; k++) { const t0 = 0.03 + rnd() * 0.12, f = 620 + rnd() * 900; addTone(b, sr, t0, 0.05, (t) => f * (1 + 0.6 * t / 0.05), (t) => expEnv(t, 0.014) * 0.26, 'sin'); }
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.001, 0.04);
  return { ch, sr };
};
G.step_asphalt = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0, 0.1, (t) => Math.min(1, t / 0.005) * expEnv(t, 0.022), 0.8, { type: 'bp', f: 1700 + variant * 170, q: 0.7 });
  addTone(b, sr, 0.003, 0.09, (t) => 95 - 30 * Math.min(1, t / 0.05), (t) => expEnv(t, 0.026) * 0.5, 'sin');
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.001, 0.03);
  return { ch, sr };
};
G.step_metal = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addModes(b, sr, 0, [[150 + variant * 22, 0.7, 0.055], [330 + variant * 30, 0.5, 0.04], [720, 0.3, 0.028], [1350, 0.2, 0.018]], 1);
  addNoise(b, rnd, sr, 0, 0.03, (t) => expEnv(t, 0.006), 0.55, { type: 'bp', f: 1800, q: 1.2 });
  addTone(b, sr, 0, 0.09, (t) => 100 - 40 * Math.min(1, t / 0.05), (t) => expEnv(t, 0.028) * 0.45, 'sin');
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.0008, 0.03);
  return { ch, sr };
};
G.step_epoxy = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0, 0.05, (t) => expEnv(t, 0.012), 0.5, { type: 'bp', f: 2600, q: 1.6 });
  addTone(b, sr, 0.01, 0.09, (t) => 1150 + variant * 120 - 300 * t, (t) => expEnv(t, 0.022) * 0.22, 'sin');
  addTone(b, sr, 0, 0.08, (t) => 92 - 30 * Math.min(1, t / 0.04), (t) => expEnv(t, 0.024) * 0.45, 'sin');
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.001, 0.03);
  return { ch, sr };
};
G.gear_rustle = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = noise(n, rnd);
  filt(b, 'bp', (u) => 820 + 500 * Math.sin(Math.PI * u) + variant * 120, 0.9, sr);
  for (let i = 0; i < n; i++) { const u = i / n; b[i] *= Math.pow(Math.sin(Math.PI * u), 1.4) * (0.7 + 0.3 * Math.sin(u * 60)); }
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.01, 0.04);
  return { ch, sr };
};
G.land_thud = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addTone(b, sr, 0, 0.24, (t) => 86 - 38 * Math.min(1, t / 0.1), (t) => expEnv(t, 0.06) * 0.95, 'sin');
  addNoise(b, rnd, sr, 0, 0.09, (t) => expEnv(t, 0.018), 0.55, { type: 'lp', f: 900 + variant * 120, q: 0.7 });
  addNoise(b, rnd, sr, 0.05, 0.14, (t) => expEnv(t, 0.04), 0.2, { type: 'bp', f: 1900, q: 1.2 });
  const ch = normalize([saturate(b, 1.2)], 1); fadeEdges(ch[0], sr, 0.001, 0.04);
  return { ch, sr };
};
G.player_hit = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addModes(b, sr, 0, [[430 + variant * 60, 0.6, 0.05], [910 + variant * 90, 0.45, 0.04], [1750, 0.3, 0.025]], 1);
  addTone(b, sr, 0, 0.16, (t) => 118 - 52 * Math.min(1, t / 0.08), (t) => expEnv(t, 0.04) * 0.85, 'sin');
  addNoise(b, rnd, sr, 0, 0.05, (t) => expEnv(t, 0.012), 0.6, { type: 'lp', f: 1600, q: 0.8 });
  const ch = normalize([saturate(b, 1.4)], 1); fadeEdges(ch[0], sr, 0.0006, 0.04);
  return { ch, sr };
};
G.heartbeat = function* (p) {
  // 1.0 s seamless loop: lub-dub at 60 BPM headroom (retriggered faster at runtime)
  const { sr, dur } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addTone(b, sr, 0.03, 0.16, (t) => 58 - 18 * Math.min(1, t / 0.08), (t) => Math.min(1, t / 0.008) * expEnv(t, 0.04) * 0.95, 'sin');
  addTone(b, sr, 0.20, 0.16, (t) => 51 - 15 * Math.min(1, t / 0.08), (t) => Math.min(1, t / 0.008) * expEnv(t, 0.045) * 0.7, 'sin');
  addTone(b, sr, 0.03, 0.1, (t) => 116 - 30 * Math.min(1, t / 0.06), (t) => Math.min(1, t / 0.006) * expEnv(t, 0.025) * 0.25, 'sin');
  const ch = normalize([b], 1);
  return { ch, sr };
};
G.player_down = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addTone(b, sr, 0, 1.0, (t) => 150 * Math.exp(-t * 1.4) + 34, (t) => Math.min(1, t / 0.02) * expEnv(t, 0.42) * 0.9, 'sin', 0.3);
  addTone(b, sr, 0.02, 0.4, (t) => 92 - 44 * Math.min(1, t / 0.16), (t) => expEnv(t, 0.09) * 0.85, 'sin');
  addNoise(b, rnd, sr, 0, 0.3, (t) => expEnv(t, 0.07), 0.5, { type: 'lp', f: 700, q: 0.7 });
  const ch = normalize([saturate(b, 1.3)], 1); fadeEdges(ch[0], sr, 0.002, 0.2);
  return { ch, sr };
};
G.rotor_loop = function* (p) {
  // 2.0 s periodic quadrotor: 4 slightly mismatched rotor partials + AM chop + airy noise
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  const L = dur;
  const parts = [[96.5, 0.5, 0.0], [99.5, 0.42, 1.3], [103.0, 0.46, 2.2], [106.5, 0.36, 4.0], [193.0, 0.22, 0.4], [207.0, 0.16, 2.8]];
  yield* loop(n, (i) => {
    const t = i / sr; let s = 0;
    for (const [f, a, ph] of parts) s += Math.sin(TAU * f * t + ph + 0.8 * Math.sin(TAU * (f * 0.5) * t)) * a;
    const chop = 0.72 + 0.28 * Math.sin(TAU * 13.0 * t);
    s = s * chop;
    b[i] = s;
  });
  const nz = noise(n, rnd); filt(nz, 'bp', 1900, 0.8, sr);
  for (let i = 0; i < n; i++) b[i] += nz[i] * 0.22 * (0.7 + 0.3 * Math.sin(TAU * 13.0 * i / sr + 0.6));
  filt(b, 'lp', 3400, 0.7, sr);
  const ch = normalize([foldLoop(b, sr, 0.05)], 1);
  return { ch, sr };
};
G.chirp_up = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  const f0 = 360 - variant * 30;
  addTone(b, sr, 0.02, dur - 0.06, (t) => f0 + (1210 - f0) * Math.pow(t / (dur - 0.06), 1.5), (t, u) => Math.sin(Math.PI * u) * 0.7, 'sin', 0.25);
  addTone(b, sr, 0.02, dur - 0.08, (t) => (f0 + (1210 - f0) * Math.pow(t / (dur - 0.08), 1.5)) * 1.5, (t, u) => Math.sin(Math.PI * u) * 0.22, 'sin');
  addNoise(b, rnd, sr, 0.02, dur - 0.06, (t, u) => Math.sin(Math.PI * u) * 0.25, 0.3, { type: 'bp', f: (u) => 900 + 1600 * u, q: 2.4 });
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.005, 0.05);
  return { ch, sr };
};
G.pulse_zap = function* (p) {
  const heavy = !!p.heavy || p.name === 'pulse_zap_heavy' || p.name === 'sentry_shot';
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  const f0 = heavy ? 620 : 980;
  addTone(b, sr, 0, dur * 0.7, (t) => f0 * Math.exp(-t * 7) + (heavy ? 95 : 150), (t) => Math.min(1, t / 0.002) * expEnv(t, heavy ? 0.06 : 0.04) * 0.7, 'saw', 0.3);
  addTone(b, sr, 0, dur * 0.8, (t) => (f0 * 0.5) * Math.exp(-t * 4) + 55, (t) => expEnv(t, heavy ? 0.09 : 0.055) * (heavy ? 0.85 : 0.4), 'sin');
  addNoise(b, rnd, sr, 0, 0.03 + variant * 0.004, (t) => expEnv(t, 0.007), 0.8, { type: 'hp', f: heavy ? 1800 : 2600, q: 0.7 });
  filt(b, 'lp', heavy ? 2600 : 3600, 0.8, sr);
  const ch = normalize([saturate(b, 1.8)], 1); fadeEdges(ch[0], sr, 0.0005, 0.03);
  return { ch, sr };
};
G.explosion_small = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0, dur * 0.85, (t) => Math.min(1, t / 0.004) * expEnv(t, 0.16 + variant * 0.03), 1.0, { type: 'lp', f: (u) => 3200 * Math.exp(-u * 2.6) + 140, q: 0.7 });
  addTone(b, sr, 0, 0.5, (t) => 76 - 40 * Math.min(1, t / 0.2), (t) => expEnv(t, 0.12) * 0.95, 'sin');
  addNoise(b, rnd, sr, 0, 0.03, (t) => expEnv(t, 0.006), 0.9, { type: 'hp', f: 1600, q: 0.7 });
  yield* loop(n, (i) => { if (i > sr * 0.08) b[i] *= 1; });
  for (let k = 0; k < 10; k++) addNoise(b, rnd, sr, 0.12 + rnd() * dur * 0.55, 0.04, (t) => expEnv(t, 0.01), 0.2 + rnd() * 0.25, { type: 'bp', f: 1500 + rnd() * 2600, q: 2 });
  const ch = normalize([saturate(b, 1.7)], 1); fadeEdges(ch[0], sr, 0.001, 0.2);
  return { ch, sr };
};
G.explosion_large = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0, dur * 0.85, (t) => Math.min(1, t / 0.005) * expEnv(t, 0.42 + variant * 0.05), 1.0, { type: 'lp', f: (u) => 3600 * Math.exp(-u * 2.8) + 110, q: 0.7 });
  addTone(b, sr, 0, 1.0, (t) => 58 - 28 * Math.min(1, t / 0.4), (t) => expEnv(t, 0.26) * 1.0, 'sin');
  addTone(b, sr, 0, 0.7, (t) => 33 - 8 * Math.min(1, t / 0.4), (t) => expEnv(t, 0.3) * 0.6, 'sin');
  addNoise(b, rnd, sr, 0, 0.05, (t) => expEnv(t, 0.009), 1.0, { type: 'hp', f: 1200, q: 0.7 });
  yield* loop(n, (i) => { if (i > sr * 0.1) b[i] *= 1; });
  for (let k = 0; k < 18; k++) addNoise(b, rnd, sr, 0.15 + rnd() * dur * 0.62, 0.06, (t) => expEnv(t, 0.014), 0.16 + rnd() * 0.25, { type: 'bp', f: 1100 + rnd() * 3000, q: 2.2 });
  const ch = normalize([saturate(b, 1.8)], 1); fadeEdges(ch[0], sr, 0.001, 0.3);
  return { ch, sr };
};
G.servo_loop = function* (p) {
  // 1.6 s seamless servo motor whine
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  yield* loop(n, (i) => {
    const t = i / sr;
    const fm = Math.sin(TAU * 0.625 * t);
    const f = 118 + 26 * fm;
    const ph = TAU * (118 * t + 26 * (1 - Math.cos(TAU * 0.625 * t)) / (TAU * 0.625));
    let s = 0;
    for (let h = 1; h <= 6; h++) s += Math.sin(ph * h + h) / h;
    s += Math.sin(TAU * 235 * t + 0.5) * 0.35 + Math.sin(TAU * 352 * t) * 0.2;
    b[i] = s * (0.75 + 0.25 * Math.sin(TAU * 1.25 * t + 1));
  });
  const ch = normalize([foldLoop(filt(b, 'lp', 1900, 0.9, sr), sr, 0.05)], 1);
  return { ch, sr };
};
G.claw_step = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0, 0.02, (t) => expEnv(t, 0.004), 0.7, { type: 'bp', f: 2300 + variant * 260, q: 1.8 });
  addModes(b, sr, 0.002, [[410 + variant * 44, 0.55, 0.035], [980 + variant * 70, 0.4, 0.026], [2100, 0.25, 0.016]], 1);
  addTone(b, sr, 0, 0.07, (t) => 120 - 45 * Math.min(1, t / 0.04), (t) => expEnv(t, 0.02) * 0.5, 'sin');
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.0006, 0.025);
  return { ch, sr };
};
G.servo_surge = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  const f0 = 62 - variant * 6, f1 = 138 + variant * 12;
  addTone(b, sr, 0, dur * 0.9, (t, u) => f0 + (f1 - f0) * Math.pow(u, 1.4), (t, u) => Math.pow(Math.sin(Math.PI * Math.min(1, u * 1.05)), 0.8) * (0.55 + 0.25 * Math.sin(t * 62)) * 0.8, 'saw', 0.35);
  addNoise(b, rnd, sr, 0, dur * 0.9, (t, u) => Math.sin(Math.PI * u) * 0.4, 0.5, { type: 'bp', f: (u) => 320 + 500 * u, q: 1.4 });
  filt(b, 'lp', 1300, 0.8, sr);
  const ch = normalize([saturate(b, 1.5)], 1); fadeEdges(ch[0], sr, 0.01, 0.06);
  return { ch, sr };
};
G.coil_whine = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addTone(b, sr, 0.01, dur - 0.04, (t) => 850 + variant * 90 + 1900 * Math.pow(t / dur, 1.6), (t, u) => Math.min(1, u * 12) * Math.min(1, (1 - u) * 8) * (0.55 + 0.2 * Math.sin(t * 180)) * 0.7, 'sin', 0.28);
  addNoise(b, rnd, sr, 0.02, dur - 0.06, (t, u) => Math.sin(Math.PI * u) * 0.25, 0.3, { type: 'bp', f: (u) => 1200 + 2400 * u, q: 3.0 });
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.008, 0.04);
  return { ch, sr };
};
G.mech_bite = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  for (let k = 0; k < 3; k++) {
    addNoise(b, rnd, sr, k * 0.022 + variant * 0.004, 0.03, (t) => expEnv(t, 0.006), 0.9 - k * 0.15, { type: 'bp', f: 1800 + k * 500, q: 1.6 });
    addModes(b, sr, k * 0.022, [[640 + variant * 70 + k * 180, 0.5, 0.025], [1550 + k * 320, 0.35, 0.02]], 1);
  }
  addTone(b, sr, 0.01, 0.16, (t) => 140 - 60 * Math.min(1, t / 0.06), (t) => expEnv(t, 0.04) * 0.7, 'sin');
  const ch = normalize([saturate(b, 1.6)], 1); fadeEdges(ch[0], sr, 0.0005, 0.03);
  return { ch, sr };
};
G.power_down = function* (p) {
  // descending reactor/servo spin-down + crackle + thud
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addTone(b, sr, 0, dur * 0.82, (t) => 520 * Math.exp(-t * 2.2) + 38, (t) => Math.min(1, t / 0.01) * (0.4 + 0.6 * expEnv(t, dur * 0.35)) * 0.75, 'saw', 0.3);
  addTone(b, sr, 0, dur * 0.8, (t) => 260 * Math.exp(-t * 1.7) + 30, (t) => expEnv(t, dur * 0.3) * 0.5, 'sin');
  for (let k = 0; k < 10; k++) addNoise(b, rnd, sr, rnd() * dur * 0.55, 0.03, (t) => expEnv(t, 0.007), 0.25 + rnd() * 0.3, { type: 'hp', f: 2000 + rnd() * 2500, q: 0.8 });
  addTone(b, sr, dur * 0.68, 0.3, (t) => 84 - 36 * Math.min(1, t / 0.1), (t) => expEnv(t, 0.07) * 0.8, 'sin');
  filt(b, 'lp', (u) => 3400 * (1 - u * 0.75), 0.8, sr);
  const ch = normalize([saturate(b, 1.5)], 1); fadeEdges(ch[0], sr, 0.001, 0.12);
  return { ch, sr };
};
G.alert_blip = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addTone(b, sr, 0.01, 0.09, 840, (t, u) => Math.sin(Math.PI * u) * 0.7, 'sin', 0.2);
  addTone(b, sr, 0.13, 0.12, 1260, (t, u) => Math.sin(Math.PI * u) * 0.7, 'sin', 0.2);
  addNoise(b, rnd, sr, 0.01, 0.24, () => 0.06, 0.2, { type: 'bp', f: 1900, q: 2 });
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.002, 0.04);
  return { ch, sr };
};
G.rain_bed = function* (p) {
  const roof = !!p.roof || p.name === 'rain_bed_roof' || p.name === 'rain_roof_loop';
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr);
  const chans = [];
  for (let c = 0; c < 2; c++) {
    const b = noise(n, rnd);
    if (roof) { filt(b, 'lp', 820, 0.7, sr); filt(b, 'hp', 140, 0.7, sr); }
    else { filt(b, 'lp', 3600, 0.6, sr); filt(b, 'hp', 420, 0.6, sr); }
    yield* loop(n, (i) => {
      const t = i / sr;
      const lfo = 0.86 + 0.14 * Math.sin(TAU * (1 / dur) * t + c * 1.7);
      b[i] *= lfo;
    });
    // droplets / ticks
    const drops = roof ? 28 : 90;
    for (let k = 0; k < drops; k++) {
      const t0 = rnd() * dur, f = (roof ? 380 : 1600) + rnd() * (roof ? 500 : 2600);
      addTone(b, sr, t0, 0.025, f, (t) => expEnv(t, 0.004) * (roof ? 0.1 : 0.05) * (0.5 + rnd() * 0.5), 'sin');
    }
    chans.push(foldLoop(b, sr, 0.06));
  }
  // balance channels
  normalize(chans, 1);
  return { ch: chans, sr };
};
G.wind = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), chans = [];
  for (let c = 0; c < 2; c++) {
    const b = noise(n, rnd);
    filt(b, 'bp', (u) => 300 + 180 * Math.sin(TAU * 1 * u + c), 0.7, sr);
    yield* loop(n, (i) => { const t = i / sr; b[i] *= 0.55 + 0.45 * Math.sin(TAU * (1 / dur) * t + c * 2.1) * Math.sin(TAU * (2 / dur) * t + 0.7); });
    chans.push(foldLoop(b, sr, 0.08));
  }
  normalize(chans, 1);
  return { ch: chans, sr };
};
G.sea_surge = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), chans = [];
  for (let c = 0; c < 2; c++) {
    const b = noise(n, rnd);
    filt(b, 'lp', 780, 0.7, sr); filt(b, 'hp', 90, 0.7, sr);
    yield* loop(n, (i) => {
      const t = i / sr, u = t / dur;
      const swell = 0.35 + 0.65 * Math.pow(0.5 - 0.5 * Math.cos(TAU * 2 * u + c * 0.5), 1.6);
      b[i] *= swell;
    });
    const low = noise(n, rnd); filt(low, 'lp', 160, 0.7, sr);
    for (let i = 0; i < n; i++) { const u = i / dur; b[i] += low[i] * 1.6 * (0.4 + 0.6 * Math.pow(0.5 - 0.5 * Math.cos(TAU * 2 * u + c * 0.5), 1.3)); }
    chans.push(foldLoop(b, sr, 0.1));
  }
  normalize(chans, 1);
  return { ch: chans, sr };
};
G.hum_50 = function* (p) {
  const { sr, dur } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  yield* loop(n, (i) => {
    const t = i / sr;
    b[i] = Math.sin(TAU * 50 * t) * 0.5 + Math.sin(TAU * 100 * t + 0.4) * 0.32 + Math.sin(TAU * 150 * t + 1.1) * 0.16 + Math.sin(TAU * 250 * t) * 0.05;
    b[i] *= 0.82 + 0.18 * Math.sin(TAU * 0.5 * t);
  });
  filt(b, 'lp', 520, 0.8, sr);
  const ch = normalize([foldLoop(b, sr, 0.04)], 1);
  return { ch, sr };
};
G.pulse_hum = function* (p) {
  const { sr, dur } = p, n = Math.floor(dur * sr), chans = [];
  for (let c = 0; c < 2; c++) {
    const b = new Float32Array(n);
    yield* loop(n, (i) => {
      const t = i / sr;
      const pulse = 0.55 + 0.45 * Math.pow(0.5 + 0.5 * Math.sin(TAU * 1.0 * t + c * 0.3), 2.5);
      b[i] = (Math.sin(TAU * 110 * t) * 0.5 + Math.sin(TAU * 220 * t + 0.7) * 0.3 + Math.sin(TAU * 330 * t + 1.3) * 0.18 + Math.sin(TAU * 442 * t) * 0.1 + Math.sin(TAU * 554 * t + 0.2) * 0.06) * pulse;
    });
    chans.push(foldLoop(filt(b, 'lp', 1300, 0.8, sr), sr, 0.05));
  }
  normalize(chans, 1);
  return { ch: chans, sr };
};
G.thunder_far = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = noise(n, rnd);
  yield* loop(n, (i) => {
    const t = i / sr, u = t / dur;
    const envl = Math.pow(Math.max(0, Math.sin(Math.PI * Math.min(1, u * 1.04))), 0.7) * (0.55 + 0.45 * Math.sin(t * (2.2 + variant * 0.5) + 0.4) * (0.5 + 0.5 * Math.sin(t * 1.1 + variant)));
    b[i] *= envl;
  });
  filt(b, 'lp', (u) => 340 - 190 * u, 0.7, sr); filt(b, 'hp', 28, 0.7, sr);
  const low = new Float32Array(n);
  for (let i = 0; i < n; i++) { const t = i / sr, u = Math.min(1, t / dur); low[i] = Math.sin(TAU * (38 - 10 * u) * t) * Math.pow(Math.max(0, Math.sin(Math.PI * u)), 1.2) * 0.5 * (0.7 + 0.3 * Math.sin(t * 1.7)); if ((i & 8191) === 8191) yield; }
  for (let i = 0; i < n; i++) b[i] = b[i] * 1.6 + low[i];
  const ch = normalize([saturate(b, 1.2)], 1); fadeEdges(ch[0], sr, 0.08, 0.3);
  return { ch, sr };
};
G.thunder_near = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = noise(n, rnd);
  yield* loop(n, (i) => {
    const t = i / sr;
    const crack = Math.exp(-t / 0.05) * 3.0 + Math.exp(-t / (0.7 + variant * 0.15)) * 0.9 * (0.6 + 0.4 * Math.sin(t * 1.5 + variant));
    b[i] *= crack * Math.min(1, t / 0.004);
  });
  filt(b, 'lp', (u) => 2600 * Math.exp(-u * 3.2) + 150, 0.7, sr);
  const low = new Float32Array(n);
  for (let i = 0; i < n; i++) { const t = i / sr; low[i] = Math.sin(TAU * (46 - 16 * Math.min(1, t / 2)) * t + Math.sin(t * 2.3)) * Math.exp(-t / 1.1) * 0.7 * Math.min(1, t / 0.02); if ((i & 8191) === 8191) yield; }
  for (let i = 0; i < n; i++) b[i] = b[i] * 1.5 + low[i];
  const ch = normalize([saturate(b, 1.7)], 1); fadeEdges(ch[0], sr, 0.001, 0.4);
  return { ch, sr };
};
G.arc_cut = function* (p) {
  // 1.0 s seamless plasma-arc cutting loop: buzz AM + sputtering crackle
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  yield* loop(n, (i) => {
    const t = i / sr;
    const gate = Math.pow(0.5 + 0.5 * Math.sin(TAU * 1.0 * t), 0.6) * (0.7 + 0.3 * Math.sin(TAU * 4 * t + 0.3));
    b[i] = (Math.sin(TAU * 100 * t) * 0.4 + Math.sin(TAU * 150 * t + 0.7) * 0.3 + Math.sin(TAU * 200 * t) * 0.25 * Math.sin(TAU * 25 * t)) * gate;
  });
  const nz = noise(n, rnd); filt(nz, 'hp', 2400, 0.7, sr);
  for (let i = 0; i < n; i++) { const t = i / sr; b[i] += nz[i] * 0.5 * Math.pow(0.5 + 0.5 * Math.sin(TAU * 8 * t + 0.5), 3) * (0.5 + 0.5 * Math.sin(TAU * 100 * t)); }
  filt(b, 'bp', 1800, 0.6, sr);
  const ch = normalize([saturate(foldLoop(b, sr, 0.03), 1.6)], 1);
  return { ch, sr };
};
G.alarm_klaxon = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  for (let k = 0; k < 2; k++) {
    const t0 = k * 0.6;
    addTone(b, sr, t0, 0.56, (t) => 415 - 55 * Math.pow(t / 0.56, 1.2), (t, u) => Math.min(1, u * 20) * Math.min(1, (1 - u) * 6) * 0.75, 'saw', 0.3);
    addTone(b, sr, t0, 0.56, (t) => (415 - 55 * Math.pow(t / 0.56, 1.2)) * 0.5, (t, u) => Math.min(1, u * 20) * Math.min(1, (1 - u) * 6) * 0.35, 'saw');
  }
  filt(b, 'bp', 760, 1.1, sr);
  const ch = normalize([saturate(foldLoop(b, sr, 0.03), 1.4)], 1);
  return { ch, sr };
};
G.boat_horn = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addTone(b, sr, 0.04, dur - 0.14, (t, u) => 98 * (0.985 + 0.015 * Math.min(1, t / 0.3)), (t, u) => Math.min(1, u * 6) * Math.min(1, (1 - u) * 5) * 0.7, 'saw', 0.45);
  addTone(b, sr, 0.06, dur - 0.16, (t, u) => 147 * (0.99 + 0.01 * t), (t, u) => Math.min(1, u * 6) * Math.min(1, (1 - u) * 5) * 0.5, 'saw', 0.3);
  addTone(b, sr, 0.05, dur - 0.15, 196, (t, u) => Math.min(1, u * 6) * Math.min(1, (1 - u) * 5) * 0.25, 'sin');
  filt(b, 'lp', 760, 0.8, sr);
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.02, 0.1);
  return { ch, sr };
};
G.engine_chug = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  yield* loop(n, (i) => {
    const t = i / sr;
    const chug = Math.pow(0.5 + 0.5 * Math.sin(TAU * 8 * t), 2.4);
    b[i] = (Math.sin(TAU * 48 * t) * 0.5 + Math.sin(TAU * 96 * t + 0.5) * 0.3 + Math.sin(TAU * 24 * t) * 0.3) * (0.35 + 0.65 * chug);
  });
  const nz = noise(n, rnd); filt(nz, 'lp', 340, 0.7, sr);
  for (let i = 0; i < n; i++) { const t = i / sr; b[i] += nz[i] * 0.7 * Math.pow(0.5 + 0.5 * Math.sin(TAU * 8 * t), 2); }
  const ch = normalize([foldLoop(b, sr, 0.05)], 1);
  return { ch, sr };
};
G.ui_blip = function* (p) {
  const { sr, dur } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addTone(b, sr, 0, dur, 1240, (t, u) => Math.sin(Math.PI * u) * 0.8, 'sin', 0.15);
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.002, 0.01);
  return { ch, sr };
};
G.ui_click = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addTone(b, sr, 0, dur, (t) => 1650 - 500 * t / dur, (t) => expEnv(t, 0.02) * 0.8, 'tri');
  addNoise(b, rnd, sr, 0, 0.006, (t) => expEnv(t, 0.0015), 0.5, { type: 'hp', f: 3000, q: 0.7 });
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.0006, 0.015);
  return { ch, sr };
};
G.ui_back = function* (p) {
  const { sr, dur } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addTone(b, sr, 0, dur, (t, u) => 760 - 300 * u, (t, u) => Math.sin(Math.PI * u) * 0.8, 'tri');
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.002, 0.015);
  return { ch, sr };
};
G.hitmarker = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addModes(b, sr, 0, [[1720, 0.7, 0.016], [2580, 0.5, 0.012]], 1);
  addNoise(b, rnd, sr, 0, 0.008, (t) => expEnv(t, 0.002), 0.5, { type: 'hp', f: 3600, q: 0.7 });
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.0004, 0.012);
  return { ch, sr };
};
G.hitmarker_crit = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addModes(b, sr, 0, [[2240, 0.7, 0.02], [3360, 0.55, 0.016], [4480, 0.38, 0.012]], 1);
  addTone(b, sr, 0.012, dur - 0.02, (t, u) => 3100 + 900 * u, (t, u) => Math.sin(Math.PI * u) * 0.3, 'sin');
  addNoise(b, rnd, sr, 0, 0.009, (t) => expEnv(t, 0.002), 0.55, { type: 'hp', f: 4600, q: 0.7 });
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.0004, 0.015);
  return { ch, sr };
};
G.kill_confirm = function* (p) {
  const { sr, dur } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addTone(b, sr, 0, 0.08, 660, (t, u) => Math.sin(Math.PI * u) * 0.7, 'tri', 0.2);
  addTone(b, sr, 0.07, 0.11, 990, (t, u) => Math.sin(Math.PI * u) * 0.75, 'tri', 0.2);
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.002, 0.03);
  return { ch, sr };
};
G.sting = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), chs = [new Float32Array(n), new Float32Array(n)];
  for (let c = 0; c < 2; c++) {
    const b = chs[c];
    for (const [f, a] of [[146.8, 0.5], [220.0, 0.4], [293.7, 0.35], [370.0, 0.25], [440.0, 0.2]]) {
      addTone(b, sr, 0.02 + c * 0.01, dur - 0.15, f * (1 + (c ? 0.004 : -0.004)), (t, u) => Math.min(1, t / 0.08) * Math.exp(-t / 0.38) * a, 'saw', 0.15);
    }
    addTone(b, sr, 0.0, dur - 0.1, (t) => 880 + 440 * Math.min(1, t / 0.25), (t, u) => Math.exp(-t / 0.22) * 0.25, 'sin');
    filt(b, 'lp', 2200, 0.8, sr);
  }
  normalize(chs, 1); fadeEdges(chs[0], sr, 0.01, 0.2); fadeEdges(chs[1], sr, 0.01, 0.2);
  return { ch: chs, sr };
};
G.radio_squelch = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  addNoise(b, rnd, sr, 0, 0.055, (t) => expEnv(t, 0.02), 0.8, { type: 'bp', f: 2100, q: 1.1 });
  addTone(b, sr, 0.05, 0.07, 1280, (t, u) => Math.min(1, u * 6) * Math.min(1, (1 - u) * 4) * 0.6, 'sine');
  filt(b, 'bp', 1800, 0.7, sr);
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.002, 0.02);
  return { ch, sr };
};

G.pulse_zap_heavy = function* (p) { return yield* G.pulse_zap({ ...p, heavy: true }); };
G.rain_bed_roof = function* (p) { return yield* G.rain_bed({ ...p, roof: true }); };
G.lock_beeps = function* (p) {
  const { sr, dur, variant, rnd } = p, n = Math.floor(dur * sr), b = new Float32Array(n);
  for (const [t0, f] of [[0.02, 1180], [0.21, 1180], [0.40, 1560 + variant * 60], [0.55, 1560 + variant * 60]]) {
    addTone(b, sr, t0, 0.12, f, (t, u) => Math.min(1, u * 30) * Math.min(1, (1 - u) * 10) * 0.72, 'sin', 0.25);
    addTone(b, sr, t0, 0.12, f * 1.5, (t, u) => Math.min(1, u * 30) * Math.min(1, (1 - u) * 10) * 0.2, 'sin');
  }
  addNoise(b, rnd, sr, 0.0, 0.06, (t) => expEnv(t, 0.015), 0.25, { type: 'bp', f: 2400, q: 1.6 });
  const ch = normalize([b], 1); fadeEdges(ch[0], sr, 0.002, 0.03);
  return { ch, sr };
};

// ————————————————————————————————————————————————————————————
// MUSIC — 5 phase-locked stereo stems (D minor, 92 BPM). Common bar grid: 4/4, bar = 4*60/92 s.
//   drone 8 bars · ost 8 bars · perc 4 bars · brass 8 bars · motif 8 bars  → all start together, loop seamlessly.
// ————————————————————————————————————————————————————————————
const BPM = 92, BEAT = 60 / BPM, BAR = BEAT * 4;
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);

G.music_stem = function* (p) {
  const name = p.name, sr = p.sr, rnd = p.rnd;
  const bars = name === 'mus_perc' ? 4 : 8;
  const dur = bars * BAR;
  const n = Math.round(dur * sr);
  const L = new Float32Array(n), R = new Float32Array(n);
  const rng2 = mulberry32(hashStr(name) ^ 0x9e3779b9);
  // helper writes stereo voice
  function* tone(t0, d, freq, amp, shape = 'sin', pan = 0, harm2 = 0, envFn = null) {
    const a = Math.floor(t0 * sr), m = Math.min(n - a, Math.floor(d * sr));
    let ph = 0;
    const gl = Math.cos((pan + 1) * Math.PI / 4), gr = Math.sin((pan + 1) * Math.PI / 4);
    for (let i = 0; i < m; i++) {
      const t = i / sr, u = i / m;
      ph += TAU * (typeof freq === 'function' ? freq(t / d, u) : freq) / sr;
      let s;
      if (shape === 'sin') s = Math.sin(ph);
      else if (shape === 'tri') s = (2 / Math.PI) * Math.asin(Math.sin(ph));
      else if (shape === 'saw') s = 2 * (((ph / TAU) % 1 + 1) % 1) - 1;
      else s = ((ph / TAU) % 1) < 0.5 ? 1 : -1;
      if (harm2) s += harm2 * Math.sin(ph * 2);
      const e = envFn ? envFn(t, u) : Math.min(1, t * 200) * Math.min(1, (1 - u) * 200);
      L[a + i] += s * amp * e * gl; R[a + i] += s * amp * e * gr;
      if ((i & 8191) === 8191) yield;
    }
  }
  function* pluck(t0, freq, amp, pan, tau = 0.18) { yield* tone(t0, tau * 4, freq, amp, 'tri', pan, 0.25, (t) => Math.min(1, t * 400) * Math.exp(-t / tau)); }

  if (name === 'mus_drone') {
    // evolving low D pedal with fifth + slow filter breathing (periodic LFOs: integer cycles per loop)
    for (const [m, a, pan] of [[26, 0.30, -0.15], [38, 0.22, 0.2], [45, 0.14, -0.3], [50, 0.10, 0.35]]) {
      yield* tone(0, dur, mtof(m), a, 'saw', pan, 0.15, (t, u) => { const ph = t / dur; return (0.72 + 0.28 * Math.sin(TAU * 2 * ph + m)) * (0.9 + 0.1 * Math.sin(TAU * 5 * ph)); });
    }
    for (let i = 0; i < n; i++) { const ph = i / n; const g = 0.55 + 0.25 * Math.sin(TAU * 2 * ph) + 0.2 * Math.sin(TAU * 1 * ph + 1.1); L[i] *= g; R[i] *= g; if ((i & 8191) === 8191) yield; }
    filt(L, 'lp', 380, 0.9, sr); filt(R, 'lp', 380, 0.9, sr);
  } else if (name === 'mus_ost') {
    // 8th-note ostinato D2/D3 pulse pattern (D D F D A D F E) across 8 bars with accents
    const pat = [38, 38, 41, 38, 45, 38, 41, 40];
    const e8 = BEAT / 2;
    for (let b = 0; b < bars * 8; b++) {
      const t0 = b * e8, m = pat[b % 8] - (b % 16 < 8 ? 0 : 0);
      const accent = (b % 4 === 0) ? 1 : 0.68;
      yield* tone(t0, e8 * 0.92, mtof(m), 0.42 * accent, 'saw', (b % 2 ? 0.18 : -0.18), 0.2, (t, u) => Math.min(1, t * 250) * Math.pow(1 - u, 1.6));
      yield* tone(t0, e8 * 0.92, mtof(m + 12), 0.15 * accent, 'tri', (b % 2 ? -0.22 : 0.22), 0, (t, u) => Math.min(1, t * 250) * Math.pow(1 - u, 2.2));
    }
    filt(L, 'lp', 950, 1.1, sr); filt(R, 'lp', 950, 1.1, sr);
  } else if (name === 'mus_perc') {
    // industrial percussion: low kick 1&3, metallic ticks on 8ths, big hit at each bar start
    for (let bar = 0; bar < bars; bar++) {
      const tb = bar * BAR;
      yield* tone(tb, 0.32, (t) => 96 - 48 * Math.min(1, t / 0.12), 0.85, 'sin', 0, 0, (t) => Math.min(1, t * 600) * Math.exp(-t / 0.11));
      yield* tone(tb + 2 * BEAT, 0.28, (t) => 90 - 44 * Math.min(1, t / 0.1), 0.7, 'sin', 0, 0, (t) => Math.min(1, t * 600) * Math.exp(-t / 0.1));
      for (let s = 0; s < 8; s++) {
        const t0 = tb + s * BEAT / 2;
        const amp = (s % 2 === 0) ? 0.2 : 0.32, pan = (s % 2 ? 0.3 : -0.25);
        const a = Math.floor(t0 * sr), len = Math.floor(0.06 * sr);
        let x1 = 0, x2 = 0, y1 = 0, y2 = 0; const c = bq('bp', 6200 - s * 120, 1.6, sr);
        for (let i = 0; i < len && a + i < n; i++) {
          const x = (rng2() * 2 - 1); const y = c[0] * x + c[1] * x1 + c[2] * x2 - c[3] * y1 - c[4] * y2; x2 = x1; x1 = x; y2 = y1; y1 = y;
          const e = Math.exp(-i / sr / 0.014) * amp;
          L[a + i] += y * e * (0.5 - pan * 0.4); R[a + i] += y * e * (0.5 + pan * 0.4);
        }
      }
      // bar-start metal hit (anvil)
      { const anvil = [180, 311, 466]; for (let k = 0; k < anvil.length; k++) yield* tone(tb, 0.5, anvil[k], 0.22 - k * 0.05, 'sin', k % 2 ? 0.3 : -0.3, 0, (t) => Math.min(1, t * 900) * Math.exp(-t / (0.065 - k * 0.01))); }
      yield;
    }
    filt(L, 'lp', 4200, 0.8, sr); filt(R, 'lp', 4200, 0.8, sr);
  } else if (name === 'mus_brass') {
    // dark brass-like swells: chords per 2 bars (Dm → Bb → Gm → A), saw stacks lowpassed with slow swell
    const chords = [[38, 45, 50, 53], [34, 41, 46, 50], [31, 38, 43, 46], [33, 40, 45, 49]];
    for (let c = 0; c < 4; c++) {
      const t0 = c * 2 * BAR, d = 2 * BAR * 0.98;
      for (let k = 0; k < chords[c].length; k++) {
        const m = chords[c][k];
        for (const det of [-0.004, 0.004]) yield* tone(t0, d, mtof(m) * (1 + det), 0.2 - k * 0.02, 'saw', det * 120 - 0.1 + k * 0.08, 0.18, (t, u) => Math.pow(Math.sin(Math.PI * Math.min(1, u * 1.02)), 1.3) * (0.75 + 0.25 * Math.sin(t * 1.3 + c)));
      }
      yield;
    }
    // periodic swell LFO (integer cycles over 8 bars)
    for (let i = 0; i < n; i++) { const ph = i / n; const g = 0.72 + 0.28 * Math.sin(TAU * 4 * ph - 1.2); L[i] *= g; R[i] *= g; if ((i & 8191) === 8191) yield; }
    filt(L, 'lp', (u) => 520 + 420 * Math.sin(TAU * 4 * u), 0.9, sr); filt(R, 'lp', (u) => 520 + 420 * Math.sin(TAU * 4 * u + 0.4), 0.9, sr);
  } else if (name === 'mus_motif') {
    // sparse D-minor theme: phrases of half/quarter notes with echo (D4 F4 A4 G4 | F4 E4 D4 — | A4 C5 Bb4 A4 | G4 F4 E4 D4)
    const seq = [
      [0, 0, 74, 1.5], [0, 1.5, 77, 0.5], [0, 2, 81, 1], [0, 3, 79, 1],
      [1, 0, 77, 1.5], [1, 1.5, 76, 0.5], [1, 2, 74, 2],
      [2, 0, 81, 1.5], [2, 1.5, 84, 0.5], [2, 2, 82, 1], [2, 3, 81, 1],
      [3, 0, 79, 1.5], [3, 1.5, 77, 0.5], [3, 2, 76, 1], [3, 3, 74, 1],
    ];
    for (let rep = 0; rep < 2; rep++) {
      for (const [bar, beat, m, blen] of seq) {
        const t0 = (rep * 4 + bar) * BAR + beat * BEAT;
        const amp = rep === 1 ? 0.34 : 0.28;
        yield* pluck(t0, mtof(m), amp, Math.sin(t0 * 1.7) * 0.35, 0.22);
        yield* pluck(t0 + BEAT, mtof(m), amp * 0.34, Math.cos(t0 * 1.2) * -0.4, 0.3);          // echo
        yield* pluck(t0 + BEAT * 2, mtof(m), amp * 0.14, Math.sin(t0) * 0.5, 0.36);
        yield* tone(t0, blen * BEAT * 0.95, mtof(m - 12), amp * 0.22, 'tri', 0, 0, (t, u) => Math.min(1, t * 120) * Math.pow(1 - u, 1.1));
      }
      yield;
    }
  }
  // wrap-safe crossfade end→start (periodic content, small 30 ms fold) + normalize
  const outL = foldLoop(L, sr, 0.03), outR = foldLoop(R, sr, 0.03);
  normalize([outL, outR], 1);
  return { ch: [outL, outR], sr, exactDur: (outL.length) / sr };
};

// ————————————————————————————————————————————————————————————
// Synthetic impulse responses (stereo)
// ————————————————————————————————————————————————————————————
G.ir_outdoor = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), chs = [];
  for (let c = 0; c < 2; c++) {
    const b = noise(n, rnd);
    yield* loop(n, (i) => { const t = i / sr; b[i] *= Math.exp(-t / 0.52) * Math.min(1, t / 0.012); });
    filt(b, 'lp', (u) => 4600 - 2600 * u, 0.7, sr);
    filt(b, 'hp', 180, 0.7, sr);
    // early reflections (distant walls / containers)
    for (const [t0, a] of c === 0 ? [[0.031, 0.5], [0.074, 0.36], [0.131, 0.28], [0.215, 0.2]] : [[0.038, 0.48], [0.082, 0.34], [0.144, 0.26], [0.236, 0.2]]) {
      const a0 = Math.floor(t0 * sr), m = Math.min(n - a0, Math.floor(0.03 * sr));
      for (let i = 0; i < m; i++) b[a0 + i] += (rnd() * 2 - 1) * a * Math.exp(-i / sr / 0.008);
    }
    chs.push(b);
  }
  // keep the direct level normalized to 1 then scale decay energy down: normalize peak = 1
  normalize(chs, 1);
  return { ch: chs, sr };
};
G.ir_shed = function* (p) {
  const { sr, dur, rnd } = p, n = Math.floor(dur * sr), chs = [];
  for (let c = 0; c < 2; c++) {
    const b = noise(n, rnd);
    yield* loop(n, (i) => { const t = i / sr; b[i] *= Math.exp(-t / 0.24) * Math.min(1, t / 0.006); });
    filt(b, 'lp', (u) => 3000 - 1600 * u, 0.8, sr);
    filt(b, 'hp', 240, 0.7, sr);
    // corrugated metal slap echoes (tight)
    for (const [t0, a] of c === 0 ? [[0.014, 0.62], [0.033, 0.44], [0.058, 0.33], [0.097, 0.24], [0.152, 0.16]] : [[0.017, 0.6], [0.036, 0.42], [0.064, 0.32], [0.104, 0.24], [0.163, 0.16]]) {
      const a0 = Math.floor(t0 * sr), m = Math.min(n - a0, Math.floor(0.022 * sr));
      for (let i = 0; i < m; i++) b[a0 + i] += (rnd() * 2 - 1) * a * Math.exp(-i / sr / 0.006);
    }
    chs.push(b);
  }
  normalize(chs, 1);
  return { ch: chs, sr };
};

// fallback for any gen name not explicitly implemented (shouldn't happen; keeps boot safe)
function fallbackGen(p) {
  const { sr, dur, rnd } = p, n = Math.max(8, Math.floor(dur * sr)), b = noise(n, rnd);
  filt(b, 'bp', 1200, 1, sr); fadeEdges(b, sr, 0.004, 0.03);
  return { ch: normalize([b], 1), sr };
}

/** Create the generator for recipe `name` / `variant`. Yields intermittently; returns { ch, sr }. */
export function synthesize(table, name, variant, sr) {
  const rec = table[name];
  const genName = rec.gen;
  const seed = hashStr(name + ':' + variant);
  const rnd = mulberry32(seed);
  const p = { sr, dur: rec.dur, variant, rnd, name, seed };
  const fn = G[genName] || fallbackGen;
  const r = fn(p);
  if (r && typeof r.next === 'function') return r;
  return (function* () { return r; })();
}

export const DSP_GEN_NAMES = Object.keys(G);
