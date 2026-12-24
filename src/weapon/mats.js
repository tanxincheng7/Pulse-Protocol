// weapon/mats.js — PR-9 object-space detail materials (onBeforeCompile), Canvas2D micro-markings atlas,
// bore-axis red-dot lens shader and procedural muzzle-flash shader. Zero external assets / fonts.

export function createWeaponMats(T, G) {
  const shared = {
    uWet: { value: 1.0 },                 // weapon.setWetness(): 1.0 outdoor rain → 0.3 inside the shed
    uTrig: { value: 0.0 },                // trigger-finger pose blend (0 idle → 1 curled on trigger)
    uHandMorph: { value: 0.0 },           // left-hand digits: 0 = handguard cup grip, 1 = reload magazine grip
    uTime: { value: 0 },
  };

  // ————————————————————————————————————————————————————————————
  // Object-space procedural noise (hash / value noise / 2D ditto)
  // ————————————————————————————————————————————————————————————
  const GLSL_NOISE = /* glsl */`
    float wHash1(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453123); }
    float wNoise3(vec3 p) {
      vec3 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      float n000 = wHash1(i), n100 = wHash1(i + vec3(1, 0, 0));
      float n010 = wHash1(i + vec3(0, 1, 0)), n110 = wHash1(i + vec3(1, 1, 0));
      float n001 = wHash1(i + vec3(0, 0, 1)), n101 = wHash1(i + vec3(1, 0, 1));
      float n011 = wHash1(i + vec3(0, 1, 1)), n111 = wHash1(i + vec3(1, 1, 1));
      return mix(mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y), mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y), f.z);
    }
    float wFbm(vec3 p) { return wNoise3(p) * 0.6 + wNoise3(p * 2.13 + 7.3) * 0.4; }
  `;

  const KINDS = {
    // Phase 10: deep charcoal-black machined metal + satin gun steel (reference dusk close-up palette)
    anod: { color: 0x20242b, metalness: 0.86, roughness: 0.34, code: 0, env: 1.30 },
    steel: { color: 0x353b44, metalness: 0.94, roughness: 0.25, code: 1, env: 1.38 },
    polymer: { color: 0x1b1f25, metalness: 0.32, roughness: 0.44, code: 2, env: 1.00 },
    // brass cartridge / casing
    brass: { color: 0xc9933f, metalness: 1.0, roughness: 0.26, code: 3 },
    // Phase 10 two-tone tactical glove: khaki/olive-gray woven shell
    glove: { color: 0x544d40, metalness: 0.0, roughness: 0.92, code: 4, env: 0.22 },
    // dark charcoal rubberized armor strips, knuckle guards, palm-edge pads & strap
    pad: { color: 0x111419, metalness: 0.02, roughness: 0.68, code: 5, env: 0.30 },
    // deep navy combat-shirt sleeve cuff (ripstop twill)
    sleeve: { color: 0x172a45, metalness: 0.0, roughness: 0.95, code: 6, env: 0.12 },
    // butt / cheek recoil rubber: matte black with anti-slip ribs
    rubber: { color: 0x0e1013, metalness: 0.0, roughness: 0.9, code: 7, env: 0.22 },
  };

  function patchDetail(mat, kind) {
    const K = KINDS[kind];
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uWet = shared.uWet;
      shader.uniforms.uTime = shared.uTime;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vObjP;\nvarying vec3 vObjN;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvObjP = position;\nvObjN = normal;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
          uniform float uWet; uniform float uTime;
          varying vec3 vObjP; varying vec3 vObjN;
          ${GLSL_NOISE}
          float wDetail = 0.0; float wRoughDelta = 0.0; vec2 wNudge = vec2(0.0);
        `)
        .replace('#include <color_fragment>', `#include <color_fragment>
          {
            vec3 p = vObjP;
            float wetK = clamp(uWet, 0.0, 1.0);
            if (${K.code} == 0) {
              // anodized aluminum: anisotropic machining lines along the barrel axis (Z) + faint oxidation mottling
              float lines = sin(p.y * 3300.0 + wNoise3(p * vec3(40.0, 90.0, 18.0)) * 5.0) * 0.5 + 0.5;
              float lines2 = sin(p.x * 3600.0 + wNoise3(p * vec3(70.0, 30.0, 22.0)) * 4.0) * 0.5 + 0.5;
              float mott = wFbm(p * vec3(26.0, 26.0, 9.0));
              float top = smoothstep(0.2, 0.8, vObjN.y) + smoothstep(0.2, 0.8, abs(vObjN.x));
              float mach = mix(lines, lines2, clamp(top, 0.0, 1.0));
              float wear = smoothstep(0.62, 0.9, wFbm(p * vec3(11.0, 11.0, 4.0) + 3.1));
              diffuseColor.rgb *= 0.86 + 0.16 * mach + 0.18 * mott;
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.34, 0.36, 0.39), wear * 0.22); // rubbed bright edges
              float rub = smoothstep(0.66, 0.93, wFbm(p * vec3(44.0, 44.0, 16.0) + 9.3)) * (0.42 + 0.58 * (1.0 - abs(vObjN.y) * abs(vObjN.x)));
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.50, 0.53, 0.57), rub * 0.30);   // crisp silvery edge wear
              wRoughDelta = (mach - 0.5) * 0.14 + (mott - 0.5) * 0.16 - wear * 0.16 - rub * 0.16;
              wDetail = mach;
            } else if (${K.code} == 1) {
              // steel: lathe turning rings (fine concentric lines) + helical tool marks + oil sheen variation
              float rings = sin(p.z * 2600.0 + wNoise3(p * 140.0) * 1.6) * 0.5 + 0.5;
              float rings2 = sin((p.z * 900.0 + atan(p.y, p.x) * 3.0) + wNoise3(p * 38.0) * 3.0) * 0.5 + 0.5;
              float scr = wNoise3(vec3(p.x * 260.0, p.y * 260.0, p.z * 22.0));
              float r = mix(rings, rings2, step(0.004, abs(p.x) + abs(p.y)));
              float rubS = smoothstep(0.64, 0.92, wFbm(p * vec3(46.0, 46.0, 15.0) + 4.7)) * (0.40 + 0.60 * (1.0 - abs(vObjN.y) * abs(vObjN.x)));
              diffuseColor.rgb *= 0.82 + 0.20 * r + 0.12 * scr;
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.66, 0.68, 0.71), rubS * 0.30); // worn bare-steel edges
              wRoughDelta = (r - 0.5) * 0.16 + (scr - 0.5) * 0.10 - rubS * 0.18;
              wDetail = r;
            } else if (${K.code} == 2) {
              // polymer: micro-stipple (0.24 mm cells, 5x finer) + soft glass-fibre flecks — low contrast, no mosaic blocks
              vec3 cell = floor(p * 4200.0);
              float st = wHash1(cell);
              float fine = wNoise3(p * 1500.0);
              float fleck = wNoise3(p * 260.0);
              // Phase 9: satin gunmetal composite — micro-stipple + diagonal moulded strengthening ribs / anti-slip grooves
              float ribPhase = (p.y * 0.94 - p.z * 0.34) * 560.0 + wNoise3(p * 42.0) * 0.85;
              float ribLine = 0.5 + 0.5 * sin(ribPhase);
              float ribs = smoothstep(0.30, 0.68, ribLine);
              diffuseColor.rgb *= 0.86 * (0.95 + 0.035 * st + 0.022 * fine + 0.016 * fleck) * (0.945 + 0.11 * ribs);
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.24, 0.27, 0.31), ribs * 0.055);  // satin rib crests
              // crisp silver-gray edge burnish flecks on polymer high points
              float edgeR = smoothstep(0.70, 0.94, wFbm(p * vec3(52.0, 52.0, 18.0) + 2.3)) * (0.35 + 0.65 * (1.0 - abs(vObjN.y) * abs(vObjN.x)));
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.44, 0.47, 0.52), edgeR * 0.20);
              wRoughDelta = (st - 0.5) * 0.05 + (fine - 0.5) * 0.04 - ribs * 0.055 - edgeR * 0.12;
              wNudge = vec2(wHash1(cell + 3.1) - 0.5, wHash1(cell + 8.7) - 0.5) * 0.08 + vec2(sin(ribPhase) * ribs, ribs - 0.5) * 0.12;
              wDetail = ribs;
            } else if (${K.code} == 3) {
              // brass: draw rings + tarnish
              float rings = sin(p.y * 3400.0 + wNoise3(p * 120.0) * 2.0) * 0.5 + 0.5;
              float tarn = wFbm(p * 60.0);
              diffuseColor.rgb *= 0.86 + 0.16 * rings + 0.14 * tarn;
              wRoughDelta = (tarn - 0.5) * 0.18 + (rings - 0.5) * 0.08;
              wDetail = rings;
            } else if (${K.code} == 4) {
              // glove fabric: cross-hatch weave + stitched seams along fingers & cuff + sweat darkening
              float wvU = sin(p.x * 1750.0 + p.z * 1250.0 + p.y * 1050.0);
              float wvV = sin(p.x * 1750.0 - p.z * 1250.0 - p.y * 1050.0);
              float weave = 0.5 + 0.25 * wvU * wvV + 0.25 * wNoise3(p * 320.0);
              float seams = smoothstep(0.93, 0.995, abs(sin((p.x + p.y * 0.6 + p.z) * 95.0 + wNoise3(p * 40.0) * 0.4)));
              float seams2 = smoothstep(0.97, 0.997, abs(sin((p.y * 1.6 + p.z * 0.7) * 120.0 + 1.3)));
              float stitch = max(seams, seams2) * smoothstep(0.35, 0.7, wNoise3(p * 900.0));
              float grime = wFbm(p * vec3(30.0, 30.0, 30.0)) * 0.5;
              diffuseColor.rgb *= 0.86 + 0.17 * weave + 0.10 * grime;
              diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 1.20 + 0.003, stitch * 0.32);
              wRoughDelta = (weave - 0.5) * 0.05 - stitch * 0.015;
              wNudge = vec2(wvU, wvV) * 0.10;
              wDetail = weave;
            } else if (${K.code} == 5) {
              // rubber knuckle pads / wrist strap: fine pebbled grain + scuffs (soft sheen)
              float peb = wNoise3(p * 900.0);
              float scuff = smoothstep(0.55, 0.85, wFbm(p * vec3(28.0, 28.0, 28.0)));
              diffuseColor.rgb *= 0.86 + 0.14 * peb + 0.10 * scuff;
              wRoughDelta = (peb - 0.5) * 0.08 - scuff * 0.10;
              wNudge = vec2(wHash1(floor(p * 780.0)) - 0.5, wHash1(floor(p * 780.0) + 5.3) - 0.5) * 0.22;
              wDetail = peb;
            } else if (${K.code} == 6) {
              // combat-shirt sleeve: diagonal twill + faint ripstop grid, soft fold shading — matte cloth, never glossy
              float tw = sin(p.x * 2300.0 + p.y * 1500.0 + p.z * 1700.0) * sin(p.x * 2100.0 - p.y * 1700.0 + p.z * 1900.0);
              float weave = 0.5 + 0.25 * tw + 0.25 * wNoise3(p * 420.0);
              float rip = max(smoothstep(0.955, 0.998, abs(sin((p.x + p.y * 1.3 + p.z) * 560.0))), smoothstep(0.955, 0.998, abs(sin((p.y - p.x * 0.8 + p.z) * 520.0))));
              float fold = wFbm(p * vec3(13.0, 13.0, 13.0));
              diffuseColor.rgb *= 0.84 + 0.16 * weave + 0.14 * fold + 0.08 * rip;
              wRoughDelta = (weave - 0.5) * 0.03 - rip * 0.015;
              wNudge = vec2(sin(p.x * 2300.0 + p.y * 1500.0 + p.z * 1700.0), cos(p.x * 2100.0 - p.y * 1700.0 + p.z * 1900.0)) * 0.07;
              wDetail = weave;
            } else {
              // recoil rubber: horizontal anti-slip ribs + pebble grain
              float ribs = 0.5 + 0.5 * sin(p.y * 760.0 + wNoise3(p * 120.0) * 1.2);
              float peb = wNoise3(p * 1100.0);
              diffuseColor.rgb *= 0.88 + 0.10 * ribs + 0.06 * peb;
              wRoughDelta = (peb - 0.5) * 0.06 - ribs * 0.02;
              wNudge = vec2(sin(p.y * 760.0 + wNoise3(p * 120.0) * 1.2) * 0.34, ribs - 0.5) * 0.12;
              wDetail = ribs;
            }
            // ——— Phase 10 dynamic rain beads: high-frequency 3D-projected droplets with dome normals, bead-ring
            //     highlights, vertical drips on flanks, glossier wet film (cloth/rubber stay mostly matte) ———
            if (wetK > 0.001) {
              float upN = smoothstep(0.1, 0.9, vObjN.y) * 0.82 + smoothstep(-0.9, -0.1, -vObjN.y) * 0.35 + 0.36;
              float isCloth = (${K.code} == 4 || ${K.code} == 6 || ${K.code} == 7) ? 1.0 : 0.0;
              float matteGuard = isCloth > 0.5 ? 0.26 : (${K.code} == 2 ? 0.72 : 1.0);
              float film = wetK * clamp(upN, 0.0, 1.0) * matteGuard;
              diffuseColor.rgb *= mix(1.0, 0.68, film * 0.82);
              // surface-planar projection chosen by the dominant object-space normal (top / side / front)
              vec3 an = abs(vObjN);
              vec2 bp = (an.y > an.x && an.y > an.z) ? vObjP.xz : ((an.x > an.z) ? vObjP.zy : vObjP.xy);
              float planeId = (an.y > an.x && an.y > an.z) ? 1.0 : ((an.x > an.z) ? 2.0 : 3.0);
              const float CELLS = 310.0;
              vec2 bq = bp * CELLS;
              vec2 bi = floor(bq), bf = fract(bq) - 0.5;
              float rnd = wHash1(vec3(bi, planeId * 7.3 + 1.1));
              vec2 off = (vec2(wHash1(vec3(bi, 2.3 + planeId)), wHash1(vec3(bi, 8.9 + planeId))) - 0.5) * 0.46;
              vec2 bd = bf - off;
              float br = 0.13 + 0.14 * wHash1(vec3(bi, 5.7 + planeId));
              float exist = smoothstep(0.46, 0.72, rnd) * smoothstep(0.18, 0.92, upN + 0.18);
              float bdist = length(bd);
              float beadDome = smoothstep(br, br * 0.38, bdist) * exist * wetK;
              float beadRim = smoothstep(br * 1.45, br * 0.92, bdist) * smoothstep(br * 0.62, br * 0.98, bdist) * exist * wetK;
              vec2 bdir = bd / max(bdist, 1e-4);
              vec2 beadN = bdir * (smoothstep(br, 0.0, bdist) * 0.95 - smoothstep(br * 1.3, br * 0.95, bdist) * 0.35) * exist * wetK;
              // vertical runnels / drips on near-vertical flanks
              float sideK = clamp(1.0 - an.y, 0.0, 1.0);
              float dline = wNoise3(vec3(vObjP.x * 160.0 + vObjP.z * 90.0, planeId, vObjP.z * 160.0 - vObjP.x * 90.0));
              float drip = smoothstep(0.74, 0.95, dline) * sideK * sideK * smoothstep(0.25, 0.8, wNoise3(vObjP * vec3(24.0, 6.0, 24.0) + 4.1)) * wetK;
              wRoughDelta += (-film * 0.22 - beadDome * (${K.code} == 2 ? 0.20 : 0.30) - drip * 0.10) * (isCloth > 0.5 ? 0.55 : 1.0);
              wNudge += beadN * 2.6 * matteGuard + vec2(drip * (wNoise3(vObjP * 240.0 + 3.0) - 0.5) * 0.55, 0.0) * matteGuard;
              diffuseColor.rgb += vec3(0.026, 0.032, 0.040) * (beadRim * 0.8 + beadDome * 0.55) * matteGuard;
            }
          }
        `)
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
          roughnessFactor = clamp(roughnessFactor + wRoughDelta, 0.04, 1.0);
        `)
        .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
          normal = normalize(normal + vec3(wNudge.x, wNudge.y, 0.0) * 0.48);
        `);
    };
    mat.customProgramCacheKey = () => `wpn8|${kind}`;
    mat.name = `WPN_${kind}`;
    return mat;
  }

  function makeDetail(kind, overrides = {}) {
    const K = KINDS[kind];
    const m = new T.MeshStandardMaterial({
      color: overrides.color !== undefined ? overrides.color : K.color,
      metalness: overrides.metalness !== undefined ? overrides.metalness : K.metalness,
      roughness: overrides.roughness !== undefined ? overrides.roughness : K.roughness,
      envMapIntensity: K.env !== undefined ? K.env : 1.45,
    });
    return patchDetail(m, kind);
  }

  // Trigger finger variant: blends baked idle/fire joint positions (aPosIdle) via uTrig
  function makeTriggerMat() {
    const K = KINDS.pad;
    const mat = new T.MeshStandardMaterial({ color: K.color, metalness: K.metalness, roughness: K.roughness, envMapIntensity: K.env });
    // dark rubberized trigger finger, reuse detail patch, then add vertex morph
    patchDetail(mat, 'pad');
    const detailCompile = mat.onBeforeCompile;
    mat.onBeforeCompile = (shader) => {
      detailCompile(shader);
      shader.uniforms.uTrig = shared.uTrig;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec3 aPosIdle;\nuniform float uTrig;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed = mix(position, aPosIdle, clamp(uTrig, 0.0, 1.0));');
    };
    mat.customProgramCacheKey = () => 'wpn8|padTrig';
    mat.name = 'WPN_gloveTrig';
    return mat;
  }

  // Left-hand digits two-pose morph (aPosAlt / aNorAlt blended by uHandMorph; identical topology, no skinning)
  function makeMorphMat(kind, key) {
    const K = KINDS[kind];
    const mat = new T.MeshStandardMaterial({
      color: K.color, metalness: K.metalness, roughness: K.roughness,
      envMapIntensity: K.env !== undefined ? K.env : 1.45,
    });
    patchDetail(mat, kind);
    const detailCompile = mat.onBeforeCompile;
    mat.onBeforeCompile = (shader) => {
      detailCompile(shader);
      shader.uniforms.uHandMorph = shared.uHandMorph;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec3 aPosAlt;\nattribute vec3 aNorAlt;\nuniform float uHandMorph;')
        .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\nobjectNormal = normalize(mix(objectNormal, aNorAlt, clamp(uHandMorph, 0.0, 1.0)));')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed = mix(transformed, aPosAlt, clamp(uHandMorph, 0.0, 1.0));');
    };
    mat.customProgramCacheKey = () => `wpn8|morph|${key}`;
    mat.name = `WPN_morph_${key}`;
    return mat;
  }

  // ————————————————————————————————————————————————————————————
  // Canvas2D micro-markings atlas (serial / fire selector / optic etching / mag / armory)
  // ————————————————————————————————————————————————————————————
  function makeMarks() {
    const W = 1024, H = 512;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    const rects = {};
    const INK = 'rgba(188,184,170,1)';
    const reg = (id, x, y, w, h) => { rects[id] = { x, y, w, h }; };
    const prefill = (x, y, w, h) => { ctx.fillStyle = 'rgba(232,228,214,0.012)'; ctx.fillRect(x, y, w, h); }; // anti-halo prefill
    const font = (px, weight = 700) => `${weight} ${px}px Impact, "Arial Narrow", "Helvetica Neue", Arial, sans-serif`;

    // A — receiver right: serial block
    reg('serial', 8, 8, 360, 150);
    prefill(8, 8, 360, 150);
    ctx.fillStyle = INK;
    ctx.textBaseline = 'alphabetic';
    ctx.font = font(76); ctx.fillText('PR-9', 18, 78);
    ctx.font = font(30); ctx.fillText('PULSE CARBINE  ·  5.56 PULSE', 20, 112);
    ctx.font = font(26, 600); ctx.fillText('SER  TG7-07', 20, 144);
    for (let i = 0; i < 26; i++) { if ((i * 7) % 3 !== 0) ctx.fillRect(214 + i * 5, 122, 2 + (i % 3), 22); }

    // B — fire selector: S / 1 / A with tick bullets
    reg('selector', 380, 8, 300, 150);
    prefill(380, 8, 300, 150);
    ctx.fillStyle = INK;
    ctx.font = font(70);
    ctx.fillText('S', 400, 104); ctx.fillText('1', 512, 104); ctx.fillText('A', 622, 104);
    for (let i = 0; i < 3; i++) { ctx.beginPath(); ctx.arc(430 + i * 112, 128, 7, 0, Math.PI * 2); ctx.fillStyle = i === 2 ? 'rgba(232,120,70,1)' : INK; ctx.fill(); }
    ctx.font = font(20, 600); ctx.fillText('SAFE    SEMI    AUTO', 398, 60);

    // C — optic left etching
    reg('optic', 692, 8, 320, 150);
    prefill(692, 8, 320, 150);
    ctx.fillStyle = INK;
    ctx.font = font(40); ctx.fillText('TG-7 OPTIC', 702, 52);
    ctx.font = font(24, 600); ctx.fillText('MK-II RED DOT · 2 MOA', 704, 86);
    ctx.font = font(20, 600); ctx.fillText('SN 07-2214 · PULSE CELL 3V', 704, 118);
    for (let i = 0; i < 4; i++) ctx.fillRect(704, 126 + i * 5, 40 + i * 14, 2);

    // D — optic top / right
    reg('opticTop', 8, 170, 360, 110);
    prefill(8, 170, 360, 110);
    ctx.fillStyle = INK;
    ctx.font = font(34); ctx.fillText('PR-9 / TG7-07', 18, 214);
    ctx.font = font(22, 600); ctx.fillText('CAUTION — CLASS 3R PULSE RETICLE', 18, 248); ctx.fillText('TIDEGATE-7 ARMORY · 07', 18, 272);

    // E — magazine side
    reg('mag', 380, 170, 300, 170);
    prefill(380, 170, 300, 170);
    ctx.fillStyle = INK;
    ctx.font = font(64); ctx.fillText('PR-9', 396, 240);
    ctx.font = font(34, 700); ctx.fillText('TG7-07', 398, 286);
    ctx.font = font(22, 600); ctx.fillText('30 RD · PULSE', 398, 320);

    // F — armory / left receiver
    reg('armory', 692, 170, 320, 120);
    prefill(692, 170, 320, 120);
    ctx.fillStyle = INK;
    ctx.font = font(30); ctx.fillText('UNDERTOW', 702, 214);
    ctx.font = font(20, 600); ctx.fillText('TIDEGATE-7 · 潮门七号 · 07', 704, 246);
    ctx.fillText('M-LOK · MIL-STD-1913', 704, 272);

    // G — ejection port recess (dark inset + worn rim) used as a flat quad on the receiver right side
    reg('port', 8, 306, 200, 72);
    ctx.fillStyle = 'rgba(8,9,10,0.97)';
    ctx.fillRect(8, 306, 200, 72);
    ctx.fillStyle = 'rgba(84,88,94,0.85)';
    ctx.fillRect(8, 306, 200, 4); ctx.fillRect(8, 374, 200, 4);
    ctx.fillRect(8, 306, 4, 72); ctx.fillRect(204, 306, 4, 72);
    ctx.fillStyle = 'rgba(40,42,46,0.7)';
    ctx.fillRect(26, 322, 160, 3); ctx.fillRect(26, 340, 160, 3); ctx.fillRect(26, 358, 160, 3);

    // H/I/J — Phase 10 rail position marks (T1 / T2) + flashlight spec micro-label
    reg('railT1', 380, 370, 180, 120);
    prefill(380, 370, 180, 120);
    ctx.fillStyle = INK; ctx.font = font(78); ctx.fillText('T1', 392, 436);
    for (let i = 0; i < 7; i++) ctx.fillRect(394 + i * 20, 452 + (i % 2) * 6, 4, 20 - (i % 2) * 6);
    reg('railT2', 574, 370, 180, 120);
    prefill(574, 370, 180, 120);
    ctx.fillStyle = INK; ctx.font = font(78); ctx.fillText('T2', 586, 436);
    for (let i = 0; i < 7; i++) ctx.fillRect(588 + i * 20, 452 + ((i + 1) % 2) * 6, 4, 20 - ((i + 1) % 2) * 6);
    reg('lightMark', 768, 370, 240, 120);
    prefill(768, 370, 240, 120);
    ctx.fillStyle = INK; ctx.font = font(30); ctx.fillText('TL-1200', 778, 408);
    ctx.font = font(19, 600); ctx.fillText('M-LOK · 1200 LM · IPX7', 778, 438);
    ctx.fillStyle = 'rgba(232,120,70,1)'; ctx.fillRect(778, 452, 148, 4);
    ctx.fillStyle = INK; ctx.fillRect(934, 452, 26, 4); ctx.fillRect(966, 452, 12, 4);

    // wear: scratch out tiny flecks so the print reads like laser-etched alloy
    ctx.globalCompositeOperation = 'destination-out';
    const wr = mulberry32(9137);
    for (let i = 0; i < 520; i++) {
      const x = wr() * W, y = wr() * H;
      ctx.fillStyle = `rgba(0,0,0,${0.35 + wr() * 0.45})`;
      ctx.fillRect(x, y, 1 + wr() * 5, 1 + wr() * 1.4);
    }
    ctx.globalCompositeOperation = 'source-over';

    const tex = new T.CanvasTexture(cv);
    tex.colorSpace = T.SRGBColorSpace;
    tex.anisotropy = 8;
    tex.generateMipmaps = true;
    tex.minFilter = T.LinearMipmapLinearFilter;
    tex.magFilter = T.LinearFilter;
    tex.name = 'WPN_MarksAtlas';
    const uvOf = (id) => { const r = rects[id]; return { u0: r.x / W, u1: (r.x + r.w) / W, v0: 1 - (r.y + r.h) / H, v1: 1 - r.y / H }; };

    const mat = new T.MeshStandardMaterial({
      map: tex, transparent: true, alphaTest: 0.02, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
      roughness: 0.52, metalness: 0.25, envMapIntensity: 1.0,
    });
    mat.name = 'WPN_marks';
    return { tex, mat, uvOf };
  }

  // ————————————————————————————————————————————————————————————
  // Bore-axis red-dot lens (view-space projection — no static reticle texture)
  // ————————————————————————————————————————————————————————————
  const RETICLE_VS = /* glsl */`
    varying vec3 vViewPos;
    varying vec2 vUv;
    void main() {
      vUv = uv;
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      vViewPos = mv.xyz;
      gl_Position = projectionMatrix * mv;
    }
  `;
  const RETICLE_FS = /* glsl */`
    precision highp float;
    out highp vec4 outColor;
    uniform vec3 uFwd, uRight, uUp;   // bore-axis basis expressed in view space
    uniform float uTilt, uHip;        // lens tilt + off-axis emitter visibility (hip-fire glow)
    uniform float uTime;
    uniform vec2 uWin;                // lens half-size (m) for window mask
    varying vec3 vViewPos;
    varying vec2 vUv;
    void main() {
      // Phase 10: octagonal aperture mask matching the heavy chamfered optic hood (clear, see-through glass)
      vec2 q = (vUv - 0.5) * 2.0;
      float octD = max(max(abs(q.x), abs(q.y)) - 0.965, (abs(q.x) + abs(q.y) - 1.70) * 0.76);
      float win = 1.0 - smoothstep(-0.035, 0.035, octD);
      if (win <= 0.001) discard;

      // ——— parallax-free reticle projected off the bore axis in view space ———
      vec3 d = normalize(vViewPos);
      vec3 fw = normalize(uFwd);
      float k = max(dot(d, fw), 1e-3);
      vec2 a = vec2(dot(d, normalize(uRight)), dot(d, normalize(uUp))) / k;
      float r = length(a);
      float px = max(fwidth(r), 1e-5);
      float ang = atan(a.y, a.x);

      // center dot + outer ring + 4 ticks + micro halo (crisp 2 MOA red dot, bright enough to read on wet glass)
      float dotR = 0.0016;
      float dotI = 1.0 - smoothstep(max(dotR, px * 0.9) - px, max(dotR, px * 0.9) + px, r);
      float ringR = 0.0115;
      float ringI = 1.0 - smoothstep(max(0.00055, px * 0.8) - px, max(0.00055, px * 0.8) + px, abs(r - ringR));
      vec2 av = abs(a);
      float tickV = (1.0 - smoothstep(max(0.0005, px * 0.8) - px, max(0.0005, px * 0.8) + px, av.x))
                  * smoothstep(ringR * 0.55, ringR * 0.62, r) * (1.0 - smoothstep(ringR * 1.42, ringR * 1.5, r));
      float tickH = (1.0 - smoothstep(max(0.0005, px * 0.8) - px, max(0.0005, px * 0.8) + px, av.y))
                  * smoothstep(ringR * 0.55, ringR * 0.62, r) * (1.0 - smoothstep(ringR * 1.42, ringR * 1.5, r));
      float reticle = max(max(dotI, ringI * 0.82), max(tickV, tickH) * 0.8);
      float halo = exp(-r * r / (ringR * ringR * 0.20)) * 0.24 + exp(-r * r / 0.000022) * 0.62;
      vec3 retCol = vec3(1.0, 0.065, 0.025) * (reticle * 8.6 + halo * 1.5);

      // ——— clear lens glass: mostly transparent with a faint cool-blue edge Fresnel + subtle sheen ———
      vec3 N = normalize(vec3(0.0, -uTilt, 1.0));
      vec3 V = normalize(-vViewPos);
      float ndv = clamp(dot(N, V), 0.0, 1.0);
      float fres = pow(1.0 - ndv, 3.4);
      float grad = clamp(0.5 + q.y * 0.55 + fres * 0.65, 0.0, 1.0);
      vec3 blue = vec3(0.08, 0.28, 0.74);
      vec3 amber = vec3(0.82, 0.42, 0.12);
      vec3 coat = mix(blue, amber, smoothstep(0.40, 0.90, grad));
      vec3 glass = coat * (0.022 + fres * 0.42);
      float band = smoothstep(0.060, 0.0, abs((q.x * 0.55 + q.y * 0.45) - 0.22));
      glass += vec3(0.18, 0.25, 0.36) * band * 0.14;
      vec3 base = vec3(0.008, 0.012, 0.017) * 0.28; // nearly clear dark glass

      // ——— off-axis red LED emitter glow (subtle) ———
      float led = (1.0 - smoothstep(0.985, 0.9995, k));
      vec2 la = a - vec2(-0.0078, -0.0062);
      float ledGlow = exp(-dot(la, la) / 0.000022) * (0.35 + 0.35 * uHip);
      ledGlow += exp(-dot(a, a) / 0.00016) * 0.035;
      vec3 ledCol = vec3(1.0, 0.16, 0.05) * ledGlow * (0.25 + 1.8 * led) * (1.0 + 0.15 * sin(uTime * 5.0));

      vec3 col = base + (glass + retCol + ledCol) * win;
      float alpha = win;
      outColor = vec4(col, alpha);
    }
  `;
  function makeReticleMat() {
    return new T.ShaderMaterial({
      name: 'WPN_ReticleLens',
      glslVersion: T.GLSL3,
      vertexShader: RETICLE_VS,
      fragmentShader: RETICLE_FS,
      uniforms: {
        uFwd: { value: new T.Vector3(0, 0, -1) },
        uRight: { value: new T.Vector3(1, 0, 0) },
        uUp: { value: new T.Vector3(0, 1, 0) },
        uTilt: { value: 0.085 },
        uHip: { value: 1.0 },
        uTime: shared.uTime,
        uWin: { value: new T.Vector2(0.0145, 0.0125) },
      },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: T.AdditiveBlending,
      side: T.DoubleSide,
    });
  }

  // ————————————————————————————————————————————————————————————
  // Muzzle flash: 8 additive quads in one geometry, procedural in the fragment shader, per-shot uSeed
  // ————————————————————————————————————————————————————————————
  const FLASH_VS = /* glsl */`
    precision highp float;
    in vec3 position;
    in vec3 aCenter;
    in vec3 aAxisU;
    in vec3 aAxisV;
    in float aRole;
    uniform mat4 modelViewMatrix;
    uniform mat4 projectionMatrix;
    out vec2 vUv;
    out float vRole;
    void main() {
      vec3 p = aCenter + aAxisU * position.x + aAxisV * position.y;
      vUv = position.xy;
      vRole = aRole;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
    }
  `;
  const FLASH_FS = /* glsl */`
    precision highp float;
    in vec2 vUv;
    in float vRole;
    out vec4 fragColor;
    uniform float uSeed;
    uniform float uAge;    // seconds since the shot
    uniform float uLife;   // 0.06 s
    uniform float uVis;    // 1 visible / 0 hidden
    float h11(float n) { return fract(sin(n * 127.1 + 311.7) * 43758.5453); }
    float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float n21(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y);
    }
    void main() {
      if (uVis < 0.5) discard;
      float lifeK = clamp(1.0 - uAge / uLife, 0.0, 1.0);
      if (lifeK <= 0.0) discard;
      vec2 uv = vUv;
      float r = length(uv);
      float ang = atan(uv.y, uv.x);
      float s = uSeed * 6.2831;
      float shape = 0.0;
      float core = 0.0;
      if (vRole < 0.5) {
        // role 0: front star (4–7 irregular spikes + core)
        float spikes = 0.0;
        for (int i = 0; i < 5; i++) {
          float a0 = s + float(i) * 1.2566 + (h11(float(i) + uSeed * 17.0) - 0.5) * 0.7;
          float len = 0.55 + 0.42 * h11(float(i) * 3.1 + uSeed * 9.0);
          vec2 dir = vec2(cos(a0), sin(a0));
          float d = dot(uv, dir);
          float perp = abs(dot(uv, vec2(-dir.y, dir.x)));
          float spike = smoothstep(0.0, 0.06, d) * (1.0 - smoothstep(len * 0.35, len, d)) * exp(-perp * perp / 0.006);
          spikes += spike;
        }
        core = exp(-r * r / 0.045);
        shape = spikes * 0.85 + core * 1.2 + exp(-r * r / 0.012) * 0.9;
      } else if (vRole < 1.5) {
        // role 1: side / brake jet (elongated flame tongue pointing along +X of the quad)
        float t = uv.x * 0.5 + 0.5;                  // 0 at muzzle port → 1 at tip
        float wid = 0.36 * (1.0 - t * 0.75) * (0.7 + 0.5 * h11(uSeed * 5.0 + vUv.y * 2.0));
        float body = (1.0 - smoothstep(wid * 0.35, wid, abs(uv.y))) * smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.55, 1.0, t));
        float n = n21(vec2(t * 5.0 - uSeed * 20.0, uv.y * 5.0 + uSeed * 7.0));
        shape = body * (0.55 + 0.75 * n) + exp(-t * 6.0) * exp(-uv.y * uv.y / 0.05) * 0.8;
        core = exp(-t * 7.0) * exp(-uv.y * uv.y / 0.03);
      } else {
        // role 2: soft glow billboard (core bloom behind the star)
        shape = exp(-r * r / 0.10) * 1.3 + exp(-r * r / 0.025) * 0.8;
        core = exp(-r * r / 0.03);
      }
      shape *= 1.0 - smoothstep(0.82, 1.0, r);
      float k = lifeK * lifeK;
      vec3 hot = vec3(1.0, 0.92, 0.78);
      vec3 warm = vec3(1.0, 0.52, 0.16);
      vec3 col = mix(warm, hot, clamp(core * 1.2 + lifeK * 0.35, 0.0, 1.0));
      float alpha = clamp(shape * k, 0.0, 1.0);
      fragColor = vec4(col * alpha * 5.2, alpha);
    }
  `;

  /** Build the 8-quad flash geometry in muzzle-local space (muzzle tip at origin, barrel along -Z). */
  function makeFlashMesh() {
    // roles: 0 front star (XY plane facing rear/camera), 1 five jets (side/brake/top/bottom), 2 glow billboard(s)
    const quads = [
      // [role, center, axisU, axisV]
      [0, [0, 0, -0.028], [0.085, 0, 0], [0, 0.085, 0]],
      [2, [0, 0, -0.020], [0.07, 0, 0], [0, 0.07, 0]],
      [2, [0, 0, -0.020], [0, 0.075, 0], [0, 0, 0.075]],
      [1, [-0.045, 0, -0.012], [0.05, 0, 0], [0, 0.032, 0]],     // left jet
      [1, [0.045, 0, -0.012], [-0.05, 0, 0], [0, 0.032, 0]],     // right jet (points +X)
      [1, [-0.036, 0.004, -0.05], [0.04, 0, -0.02], [0, 0.026, 0.006]],  // brake jet back-left
      [1, [0.036, 0.004, -0.05], [-0.04, 0, -0.02], [0, 0.026, -0.006]], // brake jet back-right
      [1, [0, 0.042, -0.02], [0.03, 0.034, 0], [0, 0, 0.03]],    // top jet
    ];
    const pos = [], cen = [], au = [], av = [], role = [], idx = [];
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    quads.forEach((q, qi) => {
      const [rl, c, u, v] = q;
      const base = qi * 4;
      for (const [cx, cy] of corners) {
        pos.push(cx, cy, 0); cen.push(c[0], c[1], c[2]); au.push(u[0], u[1], u[2]); av.push(v[0], v[1], v[2]); role.push(rl);
      }
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    });
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute('aCenter', new T.BufferAttribute(new Float32Array(cen), 3));
    geo.setAttribute('aAxisU', new T.BufferAttribute(new Float32Array(au), 3));
    geo.setAttribute('aAxisV', new T.BufferAttribute(new Float32Array(av), 3));
    geo.setAttribute('aRole', new T.BufferAttribute(new Float32Array(role), 1));
    geo.setIndex(idx);
    const mat = new T.RawShaderMaterial({
      name: 'WPN_MuzzleFlash',
      glslVersion: T.GLSL3,
      vertexShader: FLASH_VS,
      fragmentShader: FLASH_FS,
      uniforms: { uSeed: { value: 0.37 }, uAge: { value: 0 }, uLife: { value: 0.06 }, uVis: { value: 0 } },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: T.AdditiveBlending,
      side: T.DoubleSide,
    });
    const mesh = new T.Mesh(geo, mat);
    mesh.name = 'MuzzleFlash';
    mesh.frustumCulled = false;
    return mesh;
  }

  return { shared, makeDetail, makeTriggerMat, makeMorphMat, makeMarks, makeReticleMat, makeFlashMesh };
}

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
