// 80×80 m procedural concrete test pad — the clean stage for ?show=<mod> showcases and Phase 1 boot.
// 100% code-generated (CanvasTexture grid: 1 m minor lines / 5 m major lines, 10 m tile repeated 8×8)
// plus 1.0 m / 1.8 m / 3.2 m scale posts (player crouch, eye height, substation deck height).

export function createTestPad(G) {
  const T = G.THREE;
  const group = new T.Group();
  group.name = 'TestPad';

  const S = 1024;                 // canvas px
  const TILE_M = 10;              // meters covered by one tile
  const pxPerM = S / TILE_M;      // 102.4 px per meter

  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const ctx = cv.getContext('2d');

  // base concrete
  ctx.fillStyle = '#5a5f64';
  ctx.fillRect(0, 0, S, S);

  const rng = G.rngFor('testpad');

  // aggregate speckle
  for (let i = 0; i < 14000; i++) {
    const x = rng() * S;
    const y = rng() * S;
    const r = 0.6 + rng() * 1.6;
    const v = 70 + Math.floor(rng() * 55);
    ctx.fillStyle = `rgba(${v},${v + 2},${v + 4},${0.10 + rng() * 0.22})`;
    ctx.fillRect(x, y, r, r);
  }

  // large soft stains
  for (let i = 0; i < 26; i++) {
    const x = rng() * S;
    const y = rng() * S;
    const rad = 40 + rng() * 130;
    const g = ctx.createRadialGradient(x, y, 0, x, y, rad);
    const dark = rng() < 0.7;
    g.addColorStop(0, dark ? 'rgba(24,28,32,0.16)' : 'rgba(190,196,202,0.10)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }

  // 1 m minor grid
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(18,24,28,0.34)';
  ctx.beginPath();
  for (let i = 0; i <= TILE_M; i++) {
    const p = Math.round(i * pxPerM) + 0.5;
    ctx.moveTo(p, 0); ctx.lineTo(p, S);
    ctx.moveTo(0, p); ctx.lineTo(S, p);
  }
  ctx.stroke();

  // 5 m major grid (also tile edges so the boundary line is continuous across repeats)
  ctx.lineWidth = 5;
  ctx.strokeStyle = 'rgba(12,17,21,0.55)';
  ctx.beginPath();
  for (const i of [0, TILE_M / 2, TILE_M]) {
    const p = Math.round(i * pxPerM) + 0.5;
    ctx.moveTo(p, 0); ctx.lineTo(p, S);
    ctx.moveTo(0, p); ctx.lineTo(S, p);
  }
  ctx.stroke();

  // center cross tick at every 5 m intersection (reads as survey marker)
  ctx.strokeStyle = 'rgba(214,226,236,0.5)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  for (const cy of [0, TILE_M / 2, TILE_M]) {
    for (const cx of [0, TILE_M / 2, TILE_M]) {
      const x = cx * pxPerM, y = cy * pxPerM;
      ctx.moveTo(x - 14, y); ctx.lineTo(x + 14, y);
      ctx.moveTo(x, y - 14); ctx.lineTo(x, y + 14);
    }
  }
  ctx.stroke();

  const tex = new T.CanvasTexture(cv);
  tex.wrapS = tex.wrapT = T.RepeatWrapping;
  tex.repeat.set(80 / TILE_M, 80 / TILE_M);
  tex.anisotropy = 4;
  tex.colorSpace = T.SRGBColorSpace;
  tex.name = 'TestPadGrid';

  const mat = new T.MeshStandardMaterial({ map: tex, roughness: 0.74, metalness: 0.0 });
  mat.name = 'TestPadConcrete';

  const floor = new T.Mesh(new T.PlaneGeometry(80, 80), mat);
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  floor.name = 'TestPadFloor';
  group.add(floor);

  // Scale posts (human crouch / eye height / substation deck height)
  const postMat = new T.MeshStandardMaterial({ color: 0xd9dee3, roughness: 0.45, metalness: 0.25 });
  const capMat = new T.MeshStandardMaterial({ color: 0x35e0ff, roughness: 0.35, metalness: 0.1, emissive: 0x0b5a6b, emissiveIntensity: 0.6 });
  // Moved to the south-east corner so they never intrude on the ?show=render stage (which uses the center).
  const markers = [
    [15.0, 14.0, 1.0, '1.0m crouch'],
    [17.5, 14.0, 1.8, '1.8m eye height'],
    [15.0, 16.5, 3.2, '3.2m substation deck'],
  ];
  for (const [x, z, h, name] of markers) {
    const post = new T.Mesh(new T.CylinderGeometry(0.045, 0.055, h - 0.06, 14), postMat);
    post.position.set(x, (h - 0.06) / 2, z);
    post.castShadow = true;
    post.receiveShadow = true;
    post.name = `ScalePost:${name}`;
    group.add(post);

    const cap = new T.Mesh(new T.CylinderGeometry(0.07, 0.07, 0.06, 14), capMat);
    cap.position.set(x, h - 0.03, z);
    cap.castShadow = true;
    group.add(cap);
  }

  return group;
}
