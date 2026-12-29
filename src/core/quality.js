// Quality preset selection + GPU auto-detection.
// Order: explicit ?q= (valid)  >  ?shot=1 (non-bench) -> "test"  >  GPU auto-detect tier (mobile / touch → "low").

import { QUALITY_PRESETS, QUALITY_ORDER } from './tables/quality-presets.js';

/** Phase 12: coarse-pointer / mobile-UA / iPadOS (Macintosh UA + multi-touch) detection. */
export function isTouchDevice() {
  try {
    if (typeof window === 'undefined') return false;
    if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) return true;
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
    if (typeof navigator !== 'undefined' && (navigator.maxTouchPoints || 0) > 1 && /Macintosh/.test(ua)) return true; // iPadOS desktop-class UA
  } catch (err) { /* noop */ }
  return false;
}

/** `?touch=1` forces the touch layout, `?touch=0` disables it, omitted (null) = auto-detect. */
export function resolveTouchMode(flags = {}) {
  if (flags.touch === true) return true;
  if (flags.touch === false) return false;
  return isTouchDevice();
}

export function classifyGPU(renderer, vendor) {
  const s = `${renderer || ''} ${vendor || ''}`.toLowerCase();
  if (isTouchDevice()) return 'low';
  if (/swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic/.test(s)) return 'medium';
  if (/mali|adreno|powervr/.test(s)) return 'medium';
  if (/intel/.test(s) && !/arc\b/.test(s)) return 'medium'; // non-Arc Intel integrated
  return 'high'; // discrete GPU / Apple Silicon / unknown desktop
}

// Probe a throwaway WebGL2 context to read the GPU string before the real renderer exists.
export function detectGPU() {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return { renderer: 'unavailable', vendor: '', tier: 'medium', source: 'none' };
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    const vendor = String(ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR));
    const lose = gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();
    return { renderer, vendor, tier: classifyGPU(renderer, vendor), source: ext ? 'debug' : 'generic' };
  } catch (err) {
    return { renderer: 'error: ' + (err && err.message ? err.message : err), vendor: '', tier: 'medium', source: 'error' };
  }
}

/** Phase 12 mobile tuning — desktop presets are returned untouched.
 *  Touch devices: devicePixelRatio cap 1.5 and the "low" tier pixel budget × 0.8 (≈ 800k px). */
function tuneForMobile(preset, name, mobile) {
  const out = { ...preset };
  if (mobile && name === 'low' && out.pixelCap) out.pixelCap = Math.round(out.pixelCap * 0.8);
  return out;
}

/** Preset for a named tier with the Phase 12 mobile adjustments applied (used by runtime quality switching). */
export function mobilePreset(name, flags = {}) {
  const preset = QUALITY_PRESETS[name];
  if (!preset) return null;
  const touch = resolveTouchMode(flags);
  return Object.freeze({ ...tuneForMobile(preset, name, touch), touch, dprCap: touch ? 1.5 : 2 });
}

export function selectQualityPreset(qParam, flags = {}) {
  const { shot = false, bench = false } = flags;
  const touch = resolveTouchMode(flags);
  let name;
  let auto = false;
  if (qParam && QUALITY_PRESETS[qParam]) {
    name = qParam;
  } else if (shot && !bench) {
    name = 'test';
  } else {
    name = touch ? 'low' : detectGPU().tier;
    auto = true;
  }
  const tuned = mobilePreset(name, flags);
  return Object.freeze({
    name,
    auto,
    order: QUALITY_ORDER,
    ...tuned,
    // dynamic resolution is disabled in deterministic capture mode
    dynRes: !!tuned.dynRes && !shot,
  });
}
