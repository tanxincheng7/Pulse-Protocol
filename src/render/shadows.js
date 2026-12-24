// Single-sun PCSS soft shadows + shadow-casting key light.
// Patches THREE.ShaderChunk.shadowmap_pars_fragment (three r187, SHADOWMAP_TYPE_PCF branch):
//   - directionalShadowMap / spotShadowMap are re-declared as raw `sampler2D` (the depth texture is attached
//     with COMPARE_REF_TO_TEXTURE by WebGLShadowMap; sampling it as sampler2D returns raw depth),
//   - getShadow() is replaced with PCSS: receiver-plane depth gradient solved in shadow-map UV space from
//     dFdx/dFdy and extrapolated per sample (plus a base depth margin) so tilted lit surfaces never count as their
//     own blockers; 8-tap Vogel blocker search (early-out when unoccluded); 16-tap Vogel PCF on bilinear-filtered
//     raw depth, with penumbra width scaling linearly with (receiver - blocker) depth; smooth fade at the
//     shadow-frustum edges. The tap pattern uses a FIXED orientation shared by every pixel (no per-pixel IGN
//     rotation): stochastic rotation turned the soft penumbra into a stipple grid, which this coherent filter avoids.
// Tagged SALTLINE_SHADOW: a compile failure is detected by renderer.debug.onShaderError in index.js and the
// original chunk is restored (graceful fallback to stock PCF).

import { FLOW_CONFIG } from '../core/tables/flow-config.js';

const PCSS_GLSL = /* glsl */`
		// ——— SALTLINE PCSS (patched) ———
		#define SALTLINE_SHADOW
		#define SL_PCSS_BLOCKER_TAPS 8
		#define SL_PCSS_PCF_TAPS 16
		#define SL_PCSS_SEARCH_UV 0.011
		#define SL_PCSS_DEPTH_SCALE 0.55
		#define SL_PCSS_MAX_SLOPE 1.2
		#define SL_PCSS_EPS 0.00020
		#define SL_PCSS_VOGEL_ANGLE 0.7

		vec2 slPcssVogel( int i, int n, float phi ) {
			float r = sqrt( ( float( i ) + 0.5 ) / float( n ) );
			float th = float( i ) * 2.399963229728653 + phi;
			return vec2( cos( th ), sin( th ) ) * r;
		}

		// Bilinear-filtered raw depth (emulated linear filtering): every PCF tap is graded across a texel edge
		// instead of flipping binary, so the penumbra gradient stays continuous.
		float slPcssFilteredDepth( sampler2D sm, vec2 uv, vec2 size ) {
			vec2 st = uv * size - 0.5;
			vec2 f = fract( st );
			vec2 base = ( floor( st ) + 0.5 ) / size;
			vec2 t = 1.0 / size;
			float d00 = textureLod( sm, base, 0.0 ).r;
			float d10 = textureLod( sm, base + vec2( t.x, 0.0 ), 0.0 ).r;
			float d01 = textureLod( sm, base + vec2( 0.0, t.y ), 0.0 ).r;
			float d11 = textureLod( sm, base + vec2( t.x, t.y ), 0.0 ).r;
			return mix( mix( d00, d10, f.x ), mix( d01, d11, f.x ), f.y );
		}

		float getShadow( sampler2D shadowMap, vec2 shadowMapSize, float shadowIntensity, float shadowBias, float shadowRadius, vec4 shadowCoord ) {

			vec3 sc = shadowCoord.xyz / shadowCoord.w;

			// Receiver-plane depth gradient in shadow-map UV space, solved from screen-space derivatives.
			// Extrapolating the receiver plane to each sample's texel removes planar self-occlusion at any tilt
			// (the 0.011 UV Vogel search radius spans ~1 m of world depth on a tilted lit wall).
			vec2 ux = vec2( dFdx( sc.x ), dFdx( sc.y ) );
			vec2 uy = vec2( dFdy( sc.x ), dFdy( sc.y ) );
			float zx = dFdx( sc.z );
			float zy = dFdy( sc.z );
			float det = ux.x * uy.y - ux.y * uy.x;
			vec2 grad = vec2( 0.0 );
			if ( abs( det ) > 1e-12 ) {
				grad = vec2( zx * uy.y - zy * ux.y, zy * ux.x - zx * uy.x ) / det;
				grad = clamp( grad, vec2( - SL_PCSS_MAX_SLOPE ), vec2( SL_PCSS_MAX_SLOPE ) );
			}

			// Base depth margin: configured shadowBias plus a small extra anti-self-occlusion allowance.
			float zr = sc.z + shadowBias - SL_PCSS_EPS;

			bool inFrustum = sc.x >= 0.0 && sc.x <= 1.0 && sc.y >= 0.0 && sc.y <= 1.0;
			if ( ! inFrustum || zr >= 1.0 ) return 1.0;

			// Fixed tap orientation shared by every pixel: a per-pixel IGN rotation would turn the soft penumbra
			// into a stipple grid (and jitter the blocker count at its threshold), so the filter stays coherent.
			float phi = SL_PCSS_VOGEL_ANGLE;

			// 1) Blocker search — 8 Vogel-disk taps tested against the extrapolated receiver plane;
			//    early out when nothing is meaningfully closer to the light.
			float blockerSum = 0.0;
			float blockerCount = 0.0;
			for ( int i = 0; i < SL_PCSS_BLOCKER_TAPS; i ++ ) {
				vec2 off = slPcssVogel( i, SL_PCSS_BLOCKER_TAPS, phi ) * SL_PCSS_SEARCH_UV;
				float d = textureLod( shadowMap, sc.xy + off, 0.0 ).r;
				float planeZ = zr + dot( grad, off );
				if ( d < planeZ - SL_PCSS_EPS ) {
					blockerSum += d;
					blockerCount += 1.0;
				}
			}
			if ( blockerCount < 0.5 ) return 1.0;

			// 2) Penumbra width scales linearly with receiver-blocker depth distance.
			float avgBlocker = blockerSum / blockerCount;
			float penumbraUV = ( zr - avgBlocker ) * SL_PCSS_DEPTH_SCALE;
			float radiusUV = clamp( penumbraUV, 0.0008, 0.024 );

			// 3) PCF — 16 Vogel-disk taps on bilinear-filtered depth, each compared against the extrapolated
			//    receiver plane -> smooth, spatially coherent penumbra with no per-pixel dither.
			float lit = 0.0;
			for ( int i = 0; i < SL_PCSS_PCF_TAPS; i ++ ) {
				vec2 off = slPcssVogel( i, SL_PCSS_PCF_TAPS, phi + 1.7 ) * radiusUV;
				float d = slPcssFilteredDepth( shadowMap, sc.xy + off, shadowMapSize );
				float planeZ = zr + dot( grad, off );
				lit += step( planeZ - SL_PCSS_EPS, d );
			}
			float shadow = lit / float( SL_PCSS_PCF_TAPS );

			// 4) Smooth fade at the shadow-frustum edges.
			float edge = min( min( sc.x, 1.0 - sc.x ), min( sc.y, 1.0 - sc.y ) );
			float fade = smoothstep( 0.0, 0.035, edge );
			shadow = mix( 1.0, shadow, fade );
			return mix( 1.0, shadow, shadowIntensity );

		}
`;

/**
 * Apply the PCSS patch to THREE.ShaderChunk. Returns handles to restore the stock chunk.
 */
export function applyShadowPatch(THREE) {
  const original = THREE.ShaderChunk.shadowmap_pars_fragment;
  let patched = original;

  patched = patched.replace(
    'uniform sampler2DShadow directionalShadowMap[ NUM_DIR_LIGHT_SHADOWS ];',
    'uniform sampler2D directionalShadowMap[ NUM_DIR_LIGHT_SHADOWS ];'
  );
  patched = patched.replace(
    'uniform sampler2DShadow spotShadowMap[ NUM_SPOT_LIGHT_SHADOWS ];',
    'uniform sampler2D spotShadowMap[ NUM_SPOT_LIGHT_SHADOWS ];'
  );

  const marker = 'float getShadow( sampler2DShadow shadowMap';
  const start = patched.indexOf(marker);
  if (start < 0) {
    console.warn('[render/shadows] PCSS patch: getShadow( sampler2DShadow ... ) not found — chunk layout changed; keeping stock shadows.');
    return { applied: false, restore() {} };
  }
  const braceStart = patched.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < patched.length; i++) {
    const ch = patched[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  if (end < 0) {
    console.warn('[render/shadows] PCSS patch: could not find getShadow() end brace; keeping stock shadows.');
    return { applied: false, restore() {} };
  }
  patched = patched.slice(0, start) + PCSS_GLSL.trim() + patched.slice(end);

  THREE.ShaderChunk.shadowmap_pars_fragment = patched;
  return {
    applied: true,
    original,
    restore() {
      THREE.ShaderChunk.shadowmap_pars_fragment = original;
    },
  };
}

/**
 * Plain (non-compare) depth shadow map: raw depth sampling for PCSS + volumetric passes.
 * Three r187's default PCF map attaches a COMPARE_REF_TO_TEXTURE depth texture meant for sampler2DShadow;
 * since our patched chunk and the volumetric pass read raw depth via sampler2D, we pre-attach this plain
 * depth target to light.shadow.map (WebGLShadowMap keeps a pre-existing map and renders depth into it).
 */
export function createPlainShadowMap(T, size) {
  const depthTexture = new T.DepthTexture(size, size);
  depthTexture.type = T.UnsignedIntType;
  depthTexture.format = T.DepthFormat;
  depthTexture.minFilter = T.NearestFilter;
  depthTexture.magFilter = T.NearestFilter;
  depthTexture.compareFunction = null;
  depthTexture.name = 'SL_SunShadowDepth';
  const target = new T.WebGLRenderTarget(size, size, {
    minFilter: T.NearestFilter,
    magFilter: T.NearestFilter,
    format: T.RGBAFormat,
    type: T.UnsignedByteType,
    depthBuffer: true,
    stencilBuffer: false,
    generateMipmaps: false,
    depthTexture,
  });
  target.texture.name = 'SL_SunShadowColor';
  return target;
}

/**
 * Create the single shadow-casting key light (moonbreak, DESIGN.md §2.5).
 */
export function createSun(G) {
  const T = G.THREE;
  const q = G.quality;
  const dir = new T.Vector3().fromArray(FLOW_CONFIG.world.sunDir).normalize();

  const sun = new T.DirectionalLight(new T.Color(FLOW_CONFIG.world.sunColor), FLOW_CONFIG.world.sunIntensity);
  sun.name = 'SunMoonbreak';
  sun.castShadow = true;
  sun.shadow.mapSize.set(q.shadowMap, q.shadowMap);
  const cam = sun.shadow.camera;
  cam.left = -58; cam.right = 58; cam.top = 58; cam.bottom = -58;
  cam.near = 1; cam.far = 200;
  cam.updateProjectionMatrix();
  sun.shadow.bias = -0.00012;
  sun.shadow.normalBias = 0.02;
  sun.layers.enable(1); // also lights the layer-1 viewmodel pass

  function rebuildShadowMap() {
    const size = sun.shadow.mapSize.x;
    if (sun.shadow.map) {
      if (sun.shadow.map.depthTexture) sun.shadow.map.depthTexture.dispose();
      sun.shadow.map.dispose();
    }
    sun.shadow.map = createPlainShadowMap(T, size);
  }
  rebuildShadowMap();

  // Fit the ortho shadow frustum around a scene center (Phase 4 level calls this with its bounds).
  function place(center = [0, 2, 4], dist = 85, extent = 58) {
    sun.target.position.set(center[0], center[1], center[2]);
    sun.position.set(center[0] + dir.x * dist, center[1] + dir.y * dist, center[2] + dir.z * dist);
    sun.target.updateMatrixWorld();
    if (extent !== cam.right) {
      cam.left = -extent; cam.right = extent; cam.top = extent; cam.bottom = -extent;
      cam.updateProjectionMatrix();
    }
  }

  function setShadowMapSize(px) {
    if (sun.shadow.mapSize.x === px) return;
    sun.shadow.mapSize.set(px, px);
    rebuildShadowMap();
  }

  /** Phase 11d: asymmetric light-space ortho bounds (tight frustum around the playable yard instead of ±58 m). */
  function setBounds(left, right, top, bottom) {
    cam.left = left; cam.right = right; cam.top = top; cam.bottom = bottom;
    cam.updateProjectionMatrix();
  }

  place();
  return { sun, dir, place, setShadowMapSize, setBounds, get bounds() { return { left: cam.left, right: cam.right, top: cam.top, bottom: cam.bottom, near: cam.near, far: cam.far }; } };
}
