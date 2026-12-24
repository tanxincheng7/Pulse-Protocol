// ?show=mats — Phase 3 material acceptance stage on the 80×80 m test pad.
//   (a) dry vs wet sphere matrix (18 representative recipes × 2 rows)
//   (b) alpha-cutout showcase: chain-link mesh_fence fence line (near/mid/far) + grating_steel panels & catwalk
//   (c) 4 emissive slabs: pulse_conduit (flowing), lamp_sodium, lamp_cool, emissive_warn (blinking)
//   (d) Canvas2D stencil decal boards: steel plate + concrete wall + navy plate with atlas labels

import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

export const MATS_CAMS = Object.freeze({
  overview: [0, 5.4, 17.2, 0.0, 1.0, 0.4],
  paint: [-8.4, 2.3, 7.6, -8.4, 0.8, 1.0],
  metal: [8.6, 2.3, 7.8, 8.6, 0.8, 1.0],
  decals: [-0.9, 1.8, 3.6, -0.9, 1.5, -2.9],
  fence: [11.6, 1.9, 12.6, 16.2, 1.25, 2.0],
  grating: [-8.4, 1.7, 10.2, -11.2, 0.95, -2.0],
  emissive: [10.3, 2.7, 5.8, 10.3, 2.4, -1.9],
});

const SPHERE_MATERIALS = Object.freeze([
  'paint_container_red', 'paint_container_teal', 'paint_safety_yellow', 'paint_hazard_orange', 'paint_white',
  'corr_teal', 'rust_heavy', 'rust_light', 'concrete_quay', 'asphalt_yard',
  'steel_plate_deck', 'steel_galvanized', 'gunmetal_dark', 'polymer_black', 'glove_fabric',
  'ceramic_insulator', 'copper_busbar', 'wood_pallet',
]);

export function createShowcase(G, inst) {
  const T = G.THREE;
  const R = G.modules.render;
  const scene = R.scene;
  const disposables = [];
  const plainMats = [];
  const add = (mesh) => { scene.add(mesh); return mesh; };
  const plain = (color, rough = 0.6, metal = 0.2) => {
    const m = new T.MeshStandardMaterial({ color, roughness: rough, metalness: metal });
    plainMats.push(m);
    return m;
  };
  const plinthMat = plain(0x2b2f35, 0.55, 0.4);
  const poleMat = plain(0x383d43, 0.5, 0.6);

  // ——— (a) dry vs wet sphere matrix ———
  const SR = 0.55;
  const sphereGeo = new T.SphereGeometry(SR, 56, 36);
  const plinthGeo = new RoundedBoxGeometry(1.0, 0.14, 1.0, 2, 0.03);
  disposables.push(sphereGeo, plinthGeo);
  const circ = 2 * Math.PI * SR;
  SPHERE_MATERIALS.forEach((name, i) => {
    const x = -13.6 + i * 1.6;
    for (const wet of [0, 1]) {
      const z = wet ? 2.2 : 0.0;
      const plinth = new T.Mesh(plinthGeo, plinthMat);
      plinth.position.set(x, 0.07, z);
      plinth.castShadow = true;
      plinth.receiveShadow = true;
      add(plinth);
      const mat = inst.create(name, { wetness: wet, uvMeters: [circ * 2.2, circ * 1.1] });
      const sph = new T.Mesh(sphereGeo, mat);
      sph.name = `MatSphere_${name}_${wet ? 'wet' : 'dry'}`;
      sph.position.set(x, 0.14 + SR, z);
      sph.castShadow = true;
      sph.receiveShadow = true;
      add(sph);
    }
  });

  // ——— (d) decal boards (behind the sphere rows) ———
  const boardZ = -2.9;
  const boardDefs = [
    { name: 'BoardSteel', mat: 'steel_galvanized', w: 5.0, h: 2.5, d: 0.12, x: -4.3, y: 1.35, wet: 0.55 },
    { name: 'BoardConcrete', mat: 'concrete_wall', w: 5.0, h: 2.8, d: 0.22, x: 1.3, y: 1.5, wet: 0.45 },
    { name: 'BoardNavy', mat: 'paint_navy_hull', w: 1.7, h: 2.5, d: 0.08, x: 5.6, y: 1.35, wet: 0.35 },
  ];
  for (const b of boardDefs) {
    const geo = new RoundedBoxGeometry(b.w, b.h, b.d, 3, 0.04);
    disposables.push(geo);
    const mesh = new T.Mesh(geo, inst.create(b.mat, { wetness: b.wet, uvMeters: [b.w, b.h] }));
    mesh.name = b.name;
    mesh.position.set(b.x, b.y, boardZ);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    add(mesh);
  }
  const zSteel = boardZ + 0.06 + 0.008;
  const zConc = boardZ + 0.11 + 0.008;
  const zNavy = boardZ + 0.04 + 0.008;

  const decalDefs = [
    { text: 'TIDEGATE-7', ink: '#e8e4d4', w: 4.4, h: 0.80, x: -4.3, y: 2.10, z: zSteel, distress: 0.55, seed: 11 },
    { text: '潮门七号 · 脉冲中继站', ink: '#35d6ea', w: 3.6, h: 0.44, x: -4.3, y: 1.42, z: zSteel, distress: 0.32, seed: 12 },
    { text: 'HIGH VOLTAGE', ink: '#e8b422', w: 3.4, h: 0.50, x: -4.3, y: 0.74, z: zSteel, distress: 0.62, seed: 13 },
    { text: '高压危险', ink: '#f0b41c', w: 3.0, h: 0.78, x: 1.3, y: 2.32, z: zConc, distress: 0.30, seed: 21 },
    { text: 'DANGER 脉冲电压 6600V', ink: '#d8352a', w: 3.9, h: 0.46, x: 1.3, y: 1.58, z: zConc, distress: 0.44, seed: 22 },
    { text: 'S-1', ink: '#e8e4d4', w: 0.85, h: 0.60, x: -0.25, y: 0.68, z: zConc, distress: 0.34, seed: 23 },
    { text: 'B-2', ink: '#e8e4d4', w: 0.85, h: 0.60, x: 1.30, y: 0.68, z: zConc, distress: 0.34, seed: 24 },
    { text: 'J-3', ink: '#e8e4d4', w: 0.85, h: 0.60, x: 2.85, y: 0.68, z: zConc, distress: 0.28, seed: 25 },
  ];
  for (const d of decalDefs) {
    const mesh = inst.createDecal({ text: d.text, ink: d.ink, widthM: d.w, heightM: d.h, distress: d.distress, seed: d.seed });
    mesh.position.set(d.x, d.y, d.z);
    add(mesh);
  }

  // atlas-backed labels on the navy plate (getLabelMaterial + plain PlaneGeometry uv 0..1)
  const atlasDefs = [
    { id: 'tidegate7', w: 1.5, h: 0.30, y: 2.24 },
    { id: 'tidegate_cn', w: 1.0, h: 0.33, y: 1.82 },
    { id: 'serial_a', w: 1.5, h: 0.31, y: 1.37 },
    { id: 'relay_k7', w: 1.5, h: 0.34, y: 0.94 },
    { id: 'hv_warn', w: 1.4, h: 0.39, y: 0.50 },
  ];
  for (const l of atlasDefs) {
    const geo = new T.PlaneGeometry(l.w, l.h);
    disposables.push(geo);
    const m = new T.Mesh(geo, inst.getLabelMaterial(l.id));
    m.name = `AtlasLabel_${l.id}`;
    m.position.set(5.6, l.y, zNavy);
    m.renderOrder = 2;
    add(m);
  }

  // ——— (c) emissive slabs on poles ———
  const pylonSpecs = [
    { name: 'pulse_conduit', x: 7.9, w: 0.95, h: 2.5, y: 2.45 },
    { name: 'lamp_sodium', x: 9.5, w: 0.62, h: 2.1, y: 2.35 },
    { name: 'lamp_cool', x: 11.1, w: 0.62, h: 2.1, y: 2.35 },
    { name: 'emissive_warn', x: 12.7, w: 0.62, h: 2.1, y: 2.35 },
  ];
  const pylonPoleGeo = new T.CylinderGeometry(0.05, 0.06, 1.3, 10);
  disposables.push(pylonPoleGeo);
  for (const p of pylonSpecs) {
    const pole = new T.Mesh(pylonPoleGeo, poleMat);
    pole.position.set(p.x, 0.65, -1.9);
    pole.castShadow = true;
    add(pole);
    const geo = new T.BoxGeometry(p.w, p.h, 0.1);
    disposables.push(geo);
    const slab = new T.Mesh(geo, inst.get(p.name));
    slab.name = `Emissive_${p.name}`;
    slab.position.set(p.x, p.y, -1.9);
    add(slab);
  }

  // ——— (b) alpha cutout: mesh_fence fence line (east side, receding near -> far) ———
  const fenceMat = inst.create('mesh_fence', { wetness: 1.0, uvMeters: [3.0, 2.4] });
  const fenceGeo = new T.PlaneGeometry(3.0, 2.4);
  const postGeo = new T.CylinderGeometry(0.045, 0.05, 2.6, 10);
  disposables.push(fenceGeo, postGeo);
  for (let k = 0; k < 8; k++) {
    const z = 10.5 - k * 3.0;
    const panel = new T.Mesh(fenceGeo, fenceMat);
    panel.name = `FencePanel_${k}`;
    panel.rotation.y = -Math.PI / 2;
    panel.position.set(16.4, 1.25, z);
    panel.castShadow = false;
    panel.receiveShadow = true;
    add(panel);
    const post = new T.Mesh(postGeo, poleMat);
    post.position.set(16.4, 1.3, z - 1.5);
    post.castShadow = true;
    add(post);
  }

  // ——— (b) alpha cutout: grating_steel upright panels (west side) + horizontal catwalk ———
  const gratingMat = inst.create('grating_steel', { wetness: 0.8, uvMeters: [2.4, 1.6] });
  const gratGeo = new T.PlaneGeometry(2.4, 1.6);
  const legGeo = new T.CylinderGeometry(0.03, 0.03, 0.95, 8);
  disposables.push(gratGeo, legGeo);
  for (const z of [6.9, -2.0, -8.2]) {
    const panel = new T.Mesh(gratGeo, gratingMat);
    panel.name = `GratingPanel_${z}`;
    panel.position.set(-11.2, 0.95, z);
    panel.castShadow = false;
    panel.receiveShadow = true;
    add(panel);
    for (const dx of [-1.1, 1.1]) {
      const leg = new T.Mesh(legGeo, poleMat);
      leg.position.set(-11.2 + dx, 0.475, z + 0.03);
      add(leg);
    }
  }
  const deckMat = inst.create('grating_steel', { wetness: 0.8, uvMeters: [5.0, 1.8] });
  const deckGeo = new T.PlaneGeometry(5.0, 1.8);
  disposables.push(deckGeo);
  const deck = new T.Mesh(deckGeo, deckMat);
  deck.name = 'GratingDeck';
  deck.rotation.x = -Math.PI / 2;
  deck.position.set(-6.6, 0.1, 6.9);
  deck.castShadow = false;
  deck.receiveShadow = true;
  add(deck);

  R.setHomeCamera(MATS_CAMS.overview);

  return {
    cam: MATS_CAMS.overview,
    camPresets: MATS_CAMS,
    dispose() {
      for (const m of plainMats) m.dispose();
      for (const d of disposables) if (d && d.dispose) d.dispose();
    },
  };
}
