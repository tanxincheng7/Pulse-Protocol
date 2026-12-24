// Quality preset selection + GPU auto-detection.
// Order: explicit ?q= (valid)  >  ?shot=1 (non-bench) -> "test"  >  GPU auto-detect tier.

import { QUALITY_PRESETS, QUALITY_ORDER } from './tables/quality-presets.js';

export function classifyGPU(renderer, vendor) {
  const s = `${renderer || ''} ${vendor || ''}`.toLowerCase();
  if (typeof navigator !== 'undefined' && /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '')) return 'low';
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

export function selectQualityPreset(qParam, flags = {}) {
  const { shot = false, bench = false } = flags;
  let name;
  let auto = false;
  if (qParam && QUALITY_PRESETS[qParam]) {
    name = qParam;
  } else if (shot && !bench) {
    name = 'test';
  } else {
    name = detectGPU().tier;
    auto = true;
  }
  const preset = QUALITY_PRESETS[name];
  return Object.freeze({
    name,
    auto,
    order: QUALITY_ORDER,
    ...preset,
    // dynamic resolution is disabled in deterministic capture mode
    dynRes: !!preset.dynRes && !shot,
  });
}
