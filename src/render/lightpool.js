// Dynamic light pool — 6 pre-allocated non-shadow PointLights.
// The 6 lights always stay in the scene (visible=true, intensity 0 when idle) so NUM_POINT_LIGHTS is constant
// and the shader programs never recompile at runtime. Supports TTL-faded `flash()` and persistent `acquire()`.

export function createLightPool(G, scene, count = 6) {
  const T = G.THREE;
  const slots = [];

  for (let i = 0; i < count; i++) {
    const light = new T.PointLight(0xffffff, 0, 18, 2);
    light.name = `PoolLight_${i}`;
    light.castShadow = false;
    light.visible = true; // always present: constant light count -> no shader recompiles
    light.intensity = 0;
    light.layers.enable(1); // also lights the viewmodel layer
    scene.add(light);
    slots.push({
      index: i,
      light,
      active: false,
      persistent: false,
      ttl: 0,
      age: 0,
      baseIntensity: 0,
      color: new T.Color(0xffffff),
    });
  }

  function apply(slot, opts) {
    const light = slot.light;
    if (opts.color !== undefined) {
      slot.color.set(opts.color);
      light.color.copy(slot.color);
    }
    if (opts.pos !== undefined) light.position.set(opts.pos[0], opts.pos[1], opts.pos[2]);
    if (opts.distance !== undefined) light.distance = opts.distance;
    slot.baseIntensity = opts.intensity !== undefined ? opts.intensity : slot.baseIntensity;
    light.intensity = slot.baseIntensity;
  }

  function pickSlot(forFlash) {
    // free slot first
    for (const s of slots) if (!s.active) return s;
    // then steal a non-persistent flicker slot with least remaining life
    let best = null;
    for (const s of slots) {
      if (!s.persistent && (forFlash || true)) {
        const remaining = s.ttl - s.age;
        if (!best || remaining < best.ttl - best.age) best = s;
      }
    }
    if (best) return best;
    // all persistent: steal slot 0 as last resort
    return slots[0];
  }

  /** One-shot TTL light: fades with (1 - age/ttl)^2. Used for muzzle flashes, explosions, beacons. */
  function flash(pos, color = 0xffd9a0, intensity = 30, ttl = 0.06, distance = 14) {
    const slot = pickSlot(true);
    slot.active = true;
    slot.persistent = false;
    slot.ttl = Math.max(ttl, 0.001);
    slot.age = 0;
    apply(slot, { pos, color, intensity, distance });
    return slot.index;
  }

  /** Persistent light: stays until release() (or until stolen). Returns a handle. */
  function acquire(opts = {}) {
    const slot = pickSlot(false);
    slot.active = true;
    slot.persistent = true;
    slot.ttl = 0;
    slot.age = 0;
    apply(slot, opts);
    return {
      index: slot.index,
      setPos(x, y, z) { slot.light.position.set(x, y, z); },
      setColor(c) { slot.color.set(c); slot.light.color.copy(slot.color); },
      setIntensity(v) { slot.baseIntensity = v; slot.light.intensity = v; },
      release() {
        slot.active = false;
        slot.persistent = false;
        slot.baseIntensity = 0;
        slot.light.intensity = 0;
      },
      get active() { return slot.active && slot.persistent; },
    };
  }

  function update(dt) {
    for (const s of slots) {
      if (!s.active || s.persistent) continue;
      s.age += dt;
      const k = Math.max(0, 1 - s.age / s.ttl);
      s.light.intensity = s.baseIntensity * k * k;
      if (s.age >= s.ttl) {
        s.active = false;
        s.light.intensity = 0;
      }
    }
  }

  return {
    lights: slots.map((s) => s.light),
    slots,
    count,
    acquire,
    flash,
    update,
  };
}
