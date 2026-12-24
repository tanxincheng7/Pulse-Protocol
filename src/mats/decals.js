// Canvas2D industrial stencil decals & shelf-packed 2048px label atlas.
//   - ZERO external fonts: local system industrial sans stack only (no document.fonts / FontFace / network).
//   - Phase 11 ZERO-FRINGE rule: canvases are NOT pre-filled (no grey card film). Every pixel outside the stencil
//     strokes keeps alpha = 0; the uploaded straight-alpha DataTexture adds only a 1–2 px same-ink RGB bleed
//     ring into those alpha-0 pixels (anti-fringe for bilinear / mip sampling). Fragment level: alphaTest 0.08.
//   - Stencil bridges: thin vertical bars punched with destination-out through non-narrow glyphs.
//   - Procedural distress (Ks): seeded chipped polygons, scratches, micro specks, radial fade patches (destination-out).
//   - Decal materials: matte paints (roughness 1, metalness 0, envMapIntensity 0), transparent, depthWrite:false,
//     alphaTest:0.08, polygonOffset -2/-2.

export const DECAL_FONT = 'Impact, "Arial Narrow", "Helvetica Neue", Arial, sans-serif';

const DECAL_LABELS = Object.freeze([
  { id: 'tidegate7', text: 'TIDEGATE-7', ink: '#e8e4d4', w: 760, h: 150, distress: 0.34, seed: 101 },
  { id: 'tidegate_cn', text: '潮门七号', ink: '#35d6ea', w: 460, h: 150, distress: 0.28, seed: 102 },
  { id: 'relay_s1', text: 'S-1', ink: '#e8e4d4', w: 260, h: 200, distress: 0.30, seed: 103 },
  { id: 'relay_b2', text: 'B-2', ink: '#e8e4d4', w: 260, h: 200, distress: 0.34, seed: 104 },
  { id: 'relay_j3', text: 'J-3', ink: '#e8e4d4', w: 260, h: 200, distress: 0.28, seed: 105 },
  { id: 'serial_a', text: 'TG7 20419-3', ink: '#d8d8d0', w: 460, h: 96, distress: 0.46, seed: 106 },
  { id: 'serial_b', text: 'TG7 88172-0', ink: '#d8d8d0', w: 460, h: 96, distress: 0.52, seed: 107 },
  { id: 'hv_warn', text: '高压危险', ink: '#f0b41c', w: 540, h: 150, distress: 0.26, seed: 108 },
  { id: 'danger_pulse', text: 'DANGER 脉冲电压', ink: '#e03a2a', w: 700, h: 120, distress: 0.30, seed: 109 },
  { id: 'exit', text: 'EXIT 撤离点', ink: '#e8e4d4', w: 560, h: 130, distress: 0.30, seed: 110 },
  { id: 'unit07', text: '07', ink: '#f0b41c', w: 180, h: 190, distress: 0.36, seed: 111 },
  { id: 'relay_k7', text: 'RELAY K-7', ink: '#e8e4d4', w: 460, h: 104, distress: 0.40, seed: 112 },
]);

const ATLAS_SIZE = 2048;
const ATLAS_GUT = 10; // stretched edge-bleed gutter on every side of a shelf-packed rect (anti mip bleeding)

function hexToRgb(hex) {
  const s = String(hex || '#ffffff').replace('#', '');
  const v = s.length === 3 ? s.split('').map((c) => c + c).join('') : s.padEnd(6, '0').slice(0, 6);
  return { r: parseInt(v.slice(0, 2), 16), g: parseInt(v.slice(2, 4), 16), b: parseInt(v.slice(4, 6), 16) };
}

// ————————————————————————————————————————————————————————————
// Straight-alpha upload helpers (Phase 11)
//   bleedRgba: dilate same-ink RGB 1–2 px into alpha===0 neighbours (alpha stays 0) so mip/bilinear sampling never
//              pulls transparent-black into stroke edges. Pixels farther than BLEED_PX stay (0,0,0,0).
//   canvasTexture: canvas ImageData → row-flipped RGBA8 DataTexture (straight alpha reaches the GPU; a CanvasTexture
//              would premultiply and lose the RGB bleed on alpha-0 pixels).
// ————————————————————————————————————————————————————————————
const BLEED_PX = 2;
function bleedRgba(d, w, h, passes = BLEED_PX) {
  const N = w * h;
  const seen = new Uint8Array(N);
  let frontier = [];
  for (let i = 0; i < N; i++) if (d[i * 4 + 3] > 0) { seen[i] = 1; frontier.push(i); }
  for (let p = 0; p < passes && frontier.length; p++) {
    const acc = new Map();
    for (const i of frontier) {
      const x = i % w, y = (i - x) / w;
      const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
      const add = (j) => {
        if (seen[j] || d[j * 4 + 3] !== 0) return;
        let a = acc.get(j);
        if (!a) { a = [0, 0, 0, 0]; acc.set(j, a); }
        a[0] += r; a[1] += g; a[2] += b; a[3]++;
      };
      if (x > 0) add(i - 1);
      if (x < w - 1) add(i + 1);
      if (y > 0) add(i - w);
      if (y < h - 1) add(i + w);
    }
    frontier = [];
    for (const [j, a] of acc) {
      seen[j] = 1;
      d[j * 4] = Math.round(a[0] / a[3]); d[j * 4 + 1] = Math.round(a[1] / a[3]); d[j * 4 + 2] = Math.round(a[2] / a[3]);
      frontier.push(j);
    }
  }
}

export function createDecals(G) {
  const T = G.THREE;
  const disposables = [];
  const labelMaterials = new Map();
  let atlas = null;

  // ————————————————————————————————————————————————————————————
  // Stencil canvas: transparent background -> per-glyph draw -> bridges -> distress (destination-out)
  // ————————————————————————————————————————————————————————————
  function stencilCanvas({ text, ink = '#e8e4d4', w = 1024, h = 256, bridges = true, distress = 0.4, seed = 1, fontScale = 0.72 }) {
    const cv = document.createElement('canvas');
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext('2d');

    // Phase 11: no canvas pre-fill — pixels outside the stencil strokes stay alpha 0 (RGB bleed happens on upload).

    const chars = Array.from(String(text));
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    let size = Math.floor(h * fontScale);
    const maxW = w * 0.93;
    const layout = () => {
      ctx.font = `${size}px ${DECAL_FONT}`;
      const track = size * 0.045;
      const widths = chars.map((c) => ctx.measureText(c).width);
      let total = widths.reduce((a, b) => a + b, 0) + track * Math.max(0, chars.length - 1);
      return { widths, track, total };
    };
    let L = layout();
    if (L.total > maxW) {
      size = Math.max(8, Math.floor(size * maxW / L.total));
      L = layout();
    }
    let x = (w - L.total) / 2;
    const y = h * 0.53;
    const glyphs = [];
    ctx.fillStyle = ink;
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i];
      const cw = L.widths[i];
      if (c.trim()) {
        ctx.fillText(c, x + cw / 2, y);
        glyphs.push({ x, cw, def: c });
      }
      x += cw + L.track;
    }

    // Stencil bridges: thin vertical bars through non-narrow glyphs
    if (bridges && size >= 24) {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = '#000';
      const bw = Math.max(1.5, size * 0.042);
      glyphs.forEach((g, i) => {
        if (g.cw > size * 0.46 && !/[·.\-:,'"]/.test(g.def)) {
          const bx = g.x + g.cw * (i % 2 === 0 ? 0.5 : 0.43);
          ctx.fillRect(bx - bw / 2, 0, bw, h);
        }
      });
    }

    // Procedural distress (Ks): destination-out chips, scratches, specks, radial fades
    ctx.globalCompositeOperation = 'destination-out';
    const rng = G.rngFor(`decal:${seed}:${text}`);
    if (distress > 0.002) {
      const nChips = Math.round(8 + distress * 42);
      for (let k = 0; k < nChips; k++) {
        const cx = rng() * w;
        const cy = rng() * h;
        const r = (0.02 + rng() * 0.11) * h * (0.4 + distress);
        const sides = 5 + Math.floor(rng() * 4);
        ctx.beginPath();
        for (let s = 0; s < sides; s++) {
          const a = (s / sides) * Math.PI * 2 + rng();
          const rr = r * (0.45 + rng() * 0.75);
          const px = cx + Math.cos(a) * rr;
          const py = cy + Math.sin(a) * rr;
          if (s === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fillStyle = '#000';
        ctx.fill();
      }
      const nScr = Math.round(4 + distress * 26);
      ctx.strokeStyle = '#000';
      for (let k = 0; k < nScr; k++) {
        const sx = rng() * w;
        const sy = rng() * h;
        const ang = (rng() - 0.5) * 0.9 + (rng() < 0.5 ? 0 : Math.PI / 2);
        const len = (0.06 + rng() * 0.35) * w;
        ctx.lineWidth = 0.8 + rng() * 2.0;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(sx + Math.cos(ang) * len, sy + Math.sin(ang) * len);
        ctx.stroke();
      }
      const nSpeck = Math.round(220 * (0.4 + distress));
      ctx.fillStyle = '#000';
      for (let k = 0; k < nSpeck; k++) {
        const r = 0.6 + rng() * 2.2;
        ctx.fillRect(rng() * w, rng() * h, r, r);
      }
      const nFade = Math.round(2 + distress * 5);
      for (let k = 0; k < nFade; k++) {
        const fx = rng() * w;
        const fy = rng() * h;
        const fr = (0.12 + rng() * 0.3) * w;
        const grd = ctx.createRadialGradient(fx, fy, 0, fx, fy, fr);
        grd.addColorStop(0, `rgba(0,0,0,${0.35 + rng() * 0.35})`);
        grd.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = grd;
        ctx.fillRect(fx - fr, fy - fr, fr * 2, fr * 2);
      }
    }
    ctx.globalCompositeOperation = 'source-over';
    return cv;
  }

  function canvasTexture(cv, name) {
    const w = cv.width, h = cv.height;
    const img = cv.getContext('2d').getImageData(0, 0, w, h);
    bleedRgba(img.data, w, h, BLEED_PX);
    // row-flip: canvas row 0 (top) → last data row, so v=1 samples the canvas top (equals CanvasTexture flipY:true)
    const out = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const src = y * w * 4, dst = (h - 1 - y) * w * 4;
      out.set(img.data.subarray(src, src + w * 4), dst);
    }
    const tex = new T.DataTexture(out, w, h, T.RGBAFormat, T.UnsignedByteType);
    tex.name = name || 'SL_DecalData';
    tex.colorSpace = T.SRGBColorSpace;
    tex.generateMipmaps = true;
    tex.minFilter = T.LinearMipmapLinearFilter;
    tex.magFilter = T.LinearFilter;
    tex.anisotropy = 8;
    tex.wrapS = T.ClampToEdgeWrapping;
    tex.wrapT = T.ClampToEdgeWrapping;
    tex.flipY = false;
    tex.needsUpdate = true;
    return tex;
  }

  function decalMaterial(map, name, opacity = 0.94) {
    const mat = new T.MeshStandardMaterial({
      name,
      map,
      transparent: true,
      depthWrite: false,
      alphaTest: 0.08,
      premultipliedAlpha: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      roughness: 1.0,
      metalness: 0.0,
      envMapIntensity: 0.0,
      opacity,
    });
    mat.userData.decal = true;
    return mat;
  }

  // ————————————————————————————————————————————————————————————
  // createDecal(opts) -> THREE.Mesh (PlaneGeometry) ready to place on a surface
  //   opts: { text, ink, widthM, heightM, bridges=true, distress=0.4, seed=1 }
  // ————————————————————————————————————————————————————————————
  function createDecal(opts = {}) {
    const { text = 'LABEL', ink = '#e8e4d4', widthM = 2.0, heightM = 0.6, bridges = true, distress = 0.4, seed = 1 } = opts;
    const aspect = Math.max(0.15, Math.min(6, heightM / widthM));
    const pxW = 1024;
    const pxH = Math.max(48, Math.min(512, Math.round(pxW * aspect / 4) * 4));
    const cv = stencilCanvas({ text, ink, w: pxW, h: pxH, bridges, distress, seed });
    const tex = canvasTexture(cv, `SL_Decal_${seed}`);
    const mat = decalMaterial(tex, `SL_DecalMat_${seed}`);
    const geo = new T.PlaneGeometry(widthM, heightM);
    const mesh = new T.Mesh(geo, mat);
    mesh.name = `Decal:${String(text).slice(0, 20)}`;
    mesh.renderOrder = 2;
    mesh.userData.decal = true;
    mesh.userData.decalCanvas = cv;
    disposables.push(geo, mat, tex);
    return mesh;
  }

  // ————————————————————————————————————————————————————————————
  // Shelf-packed 2048 px label atlas (transparent background; gutters repeat each label's ink-bled edge row/col)
  // ————————————————————————————————————————————————————————————
  function buildAtlas() {
    if (atlas) return atlas;
    const canvas = document.createElement('canvas');
    canvas.width = ATLAS_SIZE;
    canvas.height = ATLAS_SIZE;
    const ctx = canvas.getContext('2d');
    // Phase 11: atlas background stays fully transparent (alpha 0, no grey film); each label is drawn with its own
    // ink-coloured RGB bleed ring, and gutters only repeat the (already ink-bled) edge rows / columns.

    const items = DECAL_LABELS.map((d) => ({ ...d })).sort((a, b) => b.h - a.h);
    const placed = {};
    let curX = 0;
    let curY = 0;
    let rowH = 0;
    for (const it of items) {
      const cellW = it.w + ATLAS_GUT * 2;
      const cellH = it.h + ATLAS_GUT * 2;
      if (curX + cellW > ATLAS_SIZE) {
        curX = 0;
        curY += rowH;
        rowH = 0;
      }
      if (curY + cellH > ATLAS_SIZE) throw new Error('[mats] label atlas overflow');
      placed[it.id] = { x: curX + ATLAS_GUT, y: curY + ATLAS_GUT, w: it.w, h: it.h, ink: it.ink, text: it.text };
      curX += cellW;
      rowH = Math.max(rowH, cellH);
    }

    for (const it of items) {
      const p = placed[it.id];
      const cv = stencilCanvas({ text: it.text, ink: it.ink, w: it.w, h: it.h, bridges: true, distress: it.distress, seed: it.seed });
      ctx.drawImage(cv, p.x, p.y);
      // stretched edge-bleed gutters (anti mip bleeding between neighbouring labels)
      const w = it.w;
      const h = it.h;
      ctx.drawImage(cv, 0, 0, w, 1, p.x, p.y - ATLAS_GUT, w, ATLAS_GUT);
      ctx.drawImage(cv, 0, h - 1, w, 1, p.x, p.y + h, w, ATLAS_GUT);
      ctx.drawImage(cv, 0, 0, 1, h, p.x - ATLAS_GUT, p.y, ATLAS_GUT, h);
      ctx.drawImage(cv, w - 1, 0, 1, h, p.x + w, p.y, ATLAS_GUT, h);
    }

    const texture = canvasTexture(canvas, 'SL_LabelAtlas');
    texture.wrapS = T.ClampToEdgeWrapping;
    texture.wrapT = T.ClampToEdgeWrapping;
    atlas = { canvas, texture, size: ATLAS_SIZE, labels: placed };
    disposables.push(texture);
    return atlas;
  }

  function getAtlas() {
    const a = buildAtlas();
    return { canvas: a.canvas, size: a.size, labels: a.labels };
  }

  function labelIds() {
    return DECAL_LABELS.map((d) => d.id);
  }

  /** Atlas-backed decal material for an id (texture clone with offset/repeat -> plain PlaneGeometry uv 0..1). */
  function getLabelMaterial(id) {
    if (labelMaterials.has(id)) return labelMaterials.get(id);
    const a = buildAtlas();
    const p = a.labels[id];
    if (!p) throw new Error(`[mats] unknown label id "${id}" (have: ${Object.keys(a.labels).join(', ')})`);
    const tex = a.texture.clone();
    tex.name = `SL_Label_${id}`;
    tex.repeat.set(p.w / a.size, p.h / a.size);
    tex.offset.set(p.x / a.size, 1 - (p.y + p.h) / a.size);
    tex.needsUpdate = true;
    const mat = decalMaterial(tex, `SL_LabelMat_${id}`, 0.95);
    mat.userData.labelId = id;
    labelMaterials.set(id, mat);
    disposables.push(tex, mat);
    return mat;
  }

  function dispose() {
    for (const d of disposables) if (d && d.dispose) d.dispose();
    disposables.length = 0;
    labelMaterials.clear();
    atlas = null;
  }

  return { createDecal, getLabelMaterial, getAtlas, labelIds, stencilCanvas, hasAtlas: () => !!atlas, dispose };
}
