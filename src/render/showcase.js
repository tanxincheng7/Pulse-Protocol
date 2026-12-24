// ?show=render — Phase 2 acceptance stage on the 80×80 m test pad.
//   (a) material spheres: chrome (1.0 / 0.05), brushed metal (0.85 / 0.35), matte (0.0 / 0.85)
//       + small HDR pulsing emissive beacon (Karis bloom / no-firefly reflections test)
//   (b) occluder structure: wall with a doorway + two 9 m pillars (PCSS penumbra, doorway light shafts, no AO halo)
//   (c) interiorBox dust volume north of the wall (volumetric density boost + interior probe swap + cyan outline)
//   (d) viewmodel placeholder on layer 1 / viewCamera (depthRange 0..0.05 trick)

import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

// Camera presets used by the showcase and by scripts/verify.mjs (via ?cam=).
export const SHOWCASE_CAMS = Object.freeze({
  hero:     [4.2, 2.2, -6.0, -3.0, 1.9, 4.0],     // looking SW through the dust box toward the glowing doorway + moon
  spheres:  [-1.5, 2.1, 15.5, -4.8, 1.2, 9.3],    // front-lit material spheres against the wall
  top:      [0.5, 58.0, 12.0, 0.0, 0.0, 2.0],     // overhead audit view (shadows, layout, interior box outline)
  interior: [-1.2, 1.7, -5.2, -3.0, 1.9, 4.0],    // inside interiorBox: boosted dust shafts + interior env on viewmodel
});

// Dust volume north of the doorway wall. Clearance audit (no coincident faces):
//   wall z in [3.7, 4.3] (north face 3.7)  -> box max z 3.6 leaves a 0.10 m gap in front of the wall
//   wall/lintel top y 5.6                  -> box max y 5.5 leaves 0.10 m below the top edge
//   pillars z in [5.85, 6.75]              -> completely outside the box
//   pad y = 0                              -> box min y 0.02 sits just above the floor
// (the volumetric pass additionally feathers this box by 0.4 m, so the density ramps to ambient before any wall face)
const INTERIOR = Object.freeze({ min: [-6.5, 0.02, -8.0], max: [2.5, 5.5, 3.6] });

export function createShowcase(G, api) {
  const T = G.THREE;
  const scene = api.scene;

  // ——— Materials (Phase 3 replaces these with GPU-baked PBR; plain standards are fine for lighting tests) ———
  const matConcrete = new T.MeshStandardMaterial({ name: 'ShowConcrete', color: 0x7d8287, roughness: 0.86, metalness: 0.0 });
  const matConcreteDark = new T.MeshStandardMaterial({ name: 'ShowConcreteDark', color: 0x63686e, roughness: 0.82, metalness: 0.0 });
  const matChrome = new T.MeshStandardMaterial({ name: 'ShowChrome', color: 0xd8dde4, roughness: 0.05, metalness: 1.0 });
  const matBrushed = new T.MeshStandardMaterial({ name: 'ShowBrushed', color: 0x9aa1a8, roughness: 0.35, metalness: 0.85 });
  const matMatte = new T.MeshStandardMaterial({ name: 'ShowMatte', color: 0x8f9296, roughness: 0.85, metalness: 0.0 });
  const matPost = new T.MeshStandardMaterial({ name: 'ShowPost', color: 0x2c3138, roughness: 0.45, metalness: 0.8 });
  const matBeacon = new T.MeshBasicMaterial({ name: 'ShowBeacon', color: new T.Color(0.42, 2.6, 3.4) });
  const matOutline = new T.LineBasicMaterial({ name: 'ShowInteriorOutline', color: 0x35e0ff, transparent: true, opacity: 0.42, depthWrite: false });

  const disposables = [matConcrete, matConcreteDark, matChrome, matBrushed, matMatte, matPost, matBeacon, matOutline];

  function addBox(w, h, d, radius, mat, x, y, z) {
    const geo = new RoundedBoxGeometry(w, h, d, 3, radius);
    disposables.push(geo);
    const m = new T.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.castShadow = true;
    m.receiveShadow = true;
    scene.add(m);
    return m;
  }

  // ——— (b) Occluder structure: doorway wall + two 9 m pillars ———
  // Wall spans x [-11, 5], z = 4.0 (thickness 0.6), height 5.6; doorway x [-4.2, -1.8], height 3.4.
  addBox(6.8, 5.6, 0.6, 0.07, matConcrete, -7.6, 2.8, 4.0);
  addBox(6.8, 5.6, 0.6, 0.07, matConcrete, 1.6, 2.8, 4.0);
  addBox(2.4, 2.2, 0.6, 0.07, matConcrete, -3.0, 4.5, 4.0);
  addBox(0.9, 9.0, 0.9, 0.07, matConcreteDark, -7.4, 4.5, 6.3);
  addBox(0.9, 9.0, 0.9, 0.07, matConcreteDark, 1.4, 4.5, 6.3);

  // ——— (a) Material spheres + pulsing HDR beacon ———
  const sphereGeo = new T.SphereGeometry(1.1, 64, 40);
  disposables.push(sphereGeo);
  const spheres = [
    ['Chrome', matChrome, -8.8, 9.2],
    ['BrushedMetal', matBrushed, -5.9, 9.6],
    ['Matte', matMatte, -3.0, 9.2],
  ];
  for (const [name, mat, x, z] of spheres) {
    const m = new T.Mesh(sphereGeo, mat);
    m.name = `ShowSphere_${name}`;
    m.position.set(x, 1.1, z);
    m.castShadow = true;
    m.receiveShadow = true;
    scene.add(m);
  }

  const beaconPostGeo = new T.CylinderGeometry(0.05, 0.065, 1.25, 12);
  const beaconGeo = new T.SphereGeometry(0.3, 32, 20);
  disposables.push(beaconPostGeo, beaconGeo);
  const beaconPost = new T.Mesh(beaconPostGeo, matPost);
  beaconPost.position.set(0.0, 0.625, 9.4);
  beaconPost.castShadow = true;
  beaconPost.receiveShadow = true;
  scene.add(beaconPost);
  const beacon = new T.Mesh(beaconGeo, matBeacon);
  beacon.name = 'ShowBeacon';
  beacon.position.set(0.0, 1.55, 9.4);
  beacon.castShadow = false;
  beacon.receiveShadow = false;
  scene.add(beacon);

  // Persistent pooled light at the beacon (one of the 6 pre-allocated pool lights)
  const beaconLight = api.lightPool ? api.lightPool.acquire({ pos: [0, 1.6, 9.4], color: 0x35e0ff, intensity: 8, distance: 10 }) : null;

  // ——— (c) interiorBox dust volume (visualized with a cyan wireframe outline) ———
  api.setInteriorBoxes([INTERIOR]);
  const boxW = INTERIOR.max[0] - INTERIOR.min[0];
  const boxH = INTERIOR.max[1] - INTERIOR.min[1];
  const boxD = INTERIOR.max[2] - INTERIOR.min[2];
  const boxGeo = new T.BoxGeometry(boxW, boxH, boxD);
  const edges = new T.EdgesGeometry(boxGeo);
  disposables.push(boxGeo, edges);
  const outline = new T.LineSegments(edges, matOutline);
  outline.name = 'ShowInteriorBoxOutline';
  outline.position.set(
    (INTERIOR.min[0] + INTERIOR.max[0]) / 2,
    (INTERIOR.min[1] + INTERIOR.max[1]) / 2,
    (INTERIOR.min[2] + INTERIOR.max[2]) / 2
  );
  scene.add(outline);

  // ——— (d) Viewmodel placeholder on layer 1 (child of viewCamera, rendered with gl.depthRange(0, 0.05)) ———
  const matVMBody = new T.MeshStandardMaterial({ name: 'ShowVM_Body', color: 0x101317, roughness: 0.42, metalness: 0.7 });
  const matVMChrome = new T.MeshStandardMaterial({ name: 'ShowVM_Chrome', color: 0x9aa3ad, roughness: 0.15, metalness: 1.0 });
  const matVMGlow = new T.MeshBasicMaterial({ name: 'ShowVM_Glow', color: new T.Color(0.28, 1.3, 1.7) });
  disposables.push(matVMBody, matVMChrome, matVMGlow);

  function addVM(geom, mat, x, y, z, rx, ry, rz) {
    disposables.push(geom);
    const m = new T.Mesh(geom, mat);
    m.position.set(x, y, z);
    m.rotation.set(rx, ry, rz);
    m.layers.set(1);
    m.castShadow = false;
    m.receiveShadow = false;
    m.frustumCulled = false;
    api.viewRig.add(m);
    return m;
  }
  const vmYaw = 0.32;
  addVM(new RoundedBoxGeometry(0.10, 0.085, 0.24, 3, 0.014), matVMBody, 0.34, -0.285, -0.78, 0.06, vmYaw, 0.04);
  addVM(new T.SphereGeometry(0.035, 28, 20), matVMChrome, 0.312, -0.243, -0.70, 0, 0, 0);
  addVM(new T.BoxGeometry(0.014, 0.010, 0.16), matVMGlow, 0.368, -0.252, -0.83, 0.06, vmYaw, 0.04);

  api.setHomeCamera(SHOWCASE_CAMS.hero);

  let time = 0;
  function update(dt) {
    time += dt;
    // pulsing beacon (HDR core > bloom threshold 1.0)
    const s = 0.62 + 0.38 * Math.sin(time * 3.1);
    matBeacon.color.setRGB(0.42 * s * 7.5, 2.6 * s * 3.0, 3.4 * s * 2.3);
    if (beaconLight) beaconLight.setIntensity(5 + 4 * s);
  }

  return {
    cam: SHOWCASE_CAMS.hero,
    update,
    dispose() {
      if (beaconLight) beaconLight.release();
      for (const d of disposables) if (d && d.dispose) d.dispose();
    },
  };
}
