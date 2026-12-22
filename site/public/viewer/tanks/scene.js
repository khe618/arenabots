// Tanks replay scene for the Arenabots viewer.
//
// Scene module contract (what the shared player expects from an environment's scene.js):
//   export function createScene(THREE, root, header, meta) -> {
//     update(frame, events), setFollow(side | null), setCones(bool), dispose(),
//     colors: [css, css], view: { center: [x, y, z], radius }, focus() -> [x, y, z] | null }
//   update's optional third argument { seeked } says the player jumped (scrub, restart): the
//   scene then resets effects instead of inferring a seek from the size of the time step.
//   export const angleKeys          frame keys holding angles (interpolated the short way)
//   export const tupleIds           per list key, how many leading tuple items identify an entry
//   export function timelineMarks(frames) -> [{ t, side }]   moments to tick on the scrub bar
//   export function summary(result) -> [[label, side0, side1], ...]   rows for the result card
// root = { scene, camera, renderer, overlay, sidePanels: [el, el] }. This module never
// imports three.js itself: the player passes it in, so the pure exports load under node.
//
// Replay coordinates are MuJoCo's (z up). Everything is built inside one group rotated so
// that MuJoCo (x, y, z) maps to three.js (x, z, -y).

export const angleKeys = ["yaw", "tur"];

// proj entries are [side, slot, x, y, z] (schema tanks/2) or [side, x, y, z] (tanks/1 replays).
export const tupleIds = { proj: (p) => (p.length >= 5 ? 2 : 1) };

export function projEntry(p) {
  return p.length >= 5
    ? { side: p[0], slot: p[1], x: p[2], y: p[3], z: p[4] }
    : { side: p[0], slot: null, x: p[1], y: p[2], z: p[3] };
}

const JUMP_S = 0.5; // without the player's seeked flag, a bigger step forward than this is a seek

/** Whether an update starts afresh: first update, time went backwards, or a seek. */
export function isSeek(lastT, t, opts) {
  if (lastT === null || lastT === undefined) return true;
  if (t < lastT - 1e-6) return true;
  if (opts && typeof opts.seeked === "boolean") return opts.seeked;
  return t - lastT > JUMP_S;
}

const DEFAULT_HALF_ANGLE = Math.PI / 6;
const DEFAULT_RANGE = 12;

/**
 * A tank's ammo as a 0-1 fraction of the gun's capacity. Replays from env 0.2.0 on (schema
 * tanks/3) carry `ammo` (starts full, drains per shot); older ones carry `heat` (starts empty,
 * rises per shot), shown as ammo = heat_max - heat so every replay reads the same way.
 */
export function ammoFraction(tank, params = {}) {
  const max = params.ammo_max ?? params.heat_max ?? 100;
  const ammo = tank.ammo ?? (tank.heat != null ? max - tank.heat : max);
  return Math.max(0, Math.min(1, ammo / max));
}

export function coneGeometryParams(header) {
  const p = (header && header.params) || {};
  return {
    halfAngle: typeof p.cone_half_angle === "number" ? p.cone_half_angle : DEFAULT_HALF_ANGLE,
    range: typeof p.sensor_range === "number" ? p.sensor_range : DEFAULT_RANGE,
  };
}

export function timelineMarks(frames) {
  const out = [];
  for (const f of frames) {
    for (const e of f.ev || []) if (e.k === "hit") out.push({ t: f.t, side: e.s });
  }
  return out;
}

export function summary(result) {
  const st = (result && result.stats) || {};
  const rows = [];
  if (Array.isArray(st.health) && st.health.length === 2) {
    rows.push(["Health", ...st.health.map((h) => String(Math.max(0, Math.round(h))))]);
  }
  const s = st.sides;
  if (Array.isArray(s) && s.length === 2) {
    rows.push(["Shots", String(s[0].shots), String(s[1].shots)]);
    rows.push(["Hits", String(s[0].hits), String(s[1].hits)]);
    rows.push(["Accuracy", ...s.map((x) => (x.shots ? `${Math.round((100 * x.hits) / x.shots)}%` : "–"))]);
    rows.push(["Damage", ...s.map((x) => String(Math.round(x.damage_dealt)))]);
  }
  return rows;
}

// ------------------------------------------------------------------ look

const SIDE = [
  { css: "#ff6a3d", body: 0xff6a3d, dark: 0x8f2a14, light: 0xffb08f, name: "ember" },
  { css: "#2fc6f0", body: 0x2fc6f0, dark: 0x0f5d7a, light: 0x9fe8ff, name: "frost" },
];
const PAL = {
  sky: 0x0e1324, floor: 0x1f2742, outer: 0x121829, grid: 0x2c3760, gridMajor: 0x3d4b80,
  wall: 0xc9cfe2, wallTrim: 0xe8f0ff, post: 0x59628a, block: 0xe7d6b0, blockTop: 0xf6ead0,
  metal: 0x30354a, wheel: 0x1b1e29, spark: 0xfff1c2, dust: 0x9aa3c0, smoke: 0x4a4f63,
};

const EFFECT = { spark: 0.55, flash: 0.16, muzzle: 0.09, recoil: 0.16, hitFlash: 0.22, dmg: 0.95, puff: 0.5, ko: 1.1 };
const TRAIL_S = 0.11; // tracer length in replay seconds

export function createScene(THREE, root, header, meta) {
  const h = header || {};
  const P = h.params || {};
  const arena = (h.arena && h.arena[0]) || 8;
  const half = arena / 2;
  const wallH = P.wall_height ?? 0.6;
  const wallT = P.wall_thickness ?? 0.1;
  const blockH = P.block_height ?? 0.5;
  const [cl, cw, ch] = P.chassis_size || [0.5, 0.4, 0.15];
  const chassisZ = P.chassis_z ?? 0.11;
  const wheelR = P.wheel_radius ?? 0.08;
  const track = P.wheel_track ?? 0.48;
  const turR = P.turret_radius ?? 0.13;
  const turH = P.turret_height ?? 0.08;
  const barL = P.barrel_length ?? 0.3;
  const barR = P.barrel_radius ?? 0.02;
  const projR = P.projectile_radius ?? 0.03;
  const hpMax = P.health_max ?? 100;
  const turretZ = chassisZ + ch / 2;
  const cone = coneGeometryParams(h);

  const disposables = [];
  const keep = (x) => (disposables.push(x), x);
  const std = (color, extra = {}) => keep(new THREE.MeshStandardMaterial({ color, roughness: 0.82, metalness: 0.05, flatShading: true, ...extra }));
  const basic = (color, extra = {}) => keep(new THREE.MeshBasicMaterial({ color, ...extra }));
  const geo = (g) => keep(g);
  const mesh = (g, m, { cast = false, receive = false } = {}) => {
    const o = new THREE.Mesh(g, m);
    o.castShadow = cast;
    o.receiveShadow = receive;
    return o;
  };
  const toThree = (x, y, z) => new THREE.Vector3(x, z, -y);

  // ---------------------------------------------------------------- world + lights
  const scene = root.scene;
  scene.background = new THREE.Color(PAL.sky);
  scene.fog = new THREE.Fog(PAL.sky, arena * 1.6, arena * 4.5);
  const world = new THREE.Group();
  world.rotation.x = -Math.PI / 2;
  scene.add(world);

  const lights = new THREE.Group();
  const hemi = new THREE.HemisphereLight(0xbfd4ff, 0x2a2238, 1.25);
  lights.add(hemi);
  const sun = new THREE.DirectionalLight(0xfff0dc, 2.4);
  sun.position.set(-4.5, 9, 3.5); // three.js coordinates
  sun.castShadow = true;
  const mobile = Math.min(window.innerWidth, window.innerHeight) < 600;
  sun.shadow.mapSize.set(mobile ? 1024 : 2048, mobile ? 1024 : 2048);
  const sc = sun.shadow.camera;
  sc.left = sc.bottom = -half - 1;
  sc.right = sc.top = half + 1;
  sc.near = 1;
  sc.far = 25;
  sun.shadow.bias = -0.0008;
  sun.shadow.normalBias = 0.02;
  sun.shadow.radius = 4;
  lights.add(sun);
  const rim = new THREE.DirectionalLight(0x8fa8ff, 0.55);
  rim.position.set(5, 4, -6);
  lights.add(rim);
  scene.add(lights);

  // ---------------------------------------------------------------- arena
  const outer = mesh(geo(new THREE.PlaneGeometry(arena * 12, arena * 12)), std(PAL.outer, { roughness: 1 }), { receive: true });
  outer.position.z = -0.02;
  world.add(outer);
  const floor = mesh(geo(new THREE.PlaneGeometry(arena, arena)), std(PAL.floor, { roughness: 0.92 }), { receive: true });
  world.add(floor);
  for (const [div, color, z] of [[arena * 2, PAL.grid, 0.002], [arena / 2, PAL.gridMajor, 0.003]]) {
    const g = new THREE.GridHelper(arena, div, color, color);
    g.rotation.x = Math.PI / 2;
    g.position.z = z;
    keep(g.geometry);
    keep(g.material);
    world.add(g);
  }
  const centre = mesh(geo(new THREE.RingGeometry(0.55, 0.6, 48)), basic(PAL.gridMajor, { transparent: true, opacity: 0.9 }));
  centre.position.z = 0.004;
  world.add(centre);

  const wallMat = std(PAL.wall, { roughness: 0.7 });
  const trimMat = basic(PAL.wallTrim);
  const postMat = std(PAL.post, { roughness: 0.6 });
  const wallLen = arena + 2 * wallT;
  for (const [x, y, sx, sy] of [
    [0, half + wallT / 2, wallLen, wallT], [0, -half - wallT / 2, wallLen, wallT],
    [half + wallT / 2, 0, wallT, wallLen], [-half - wallT / 2, 0, wallT, wallLen],
  ]) {
    const w = mesh(geo(new THREE.BoxGeometry(sx, sy, wallH)), wallMat, { cast: true, receive: true });
    w.position.set(x, y, wallH / 2);
    world.add(w);
    const trim = mesh(geo(new THREE.BoxGeometry(sx + 0.002, sy + 0.002, 0.03)), trimMat);
    trim.position.set(x, y, wallH - 0.015);
    world.add(trim);
  }
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
    const post = mesh(geo(new THREE.BoxGeometry(0.26, 0.26, wallH + 0.18)), postMat, { cast: true, receive: true });
    post.position.set(sx * (half + wallT / 2), sy * (half + wallT / 2), (wallH + 0.18) / 2);
    world.add(post);
  }

  const blockMat = std(PAL.block, { roughness: 0.88 });
  const blockTopMat = std(PAL.blockTop, { roughness: 0.8 });
  for (const b of h.blocks || []) {
    const [bx, by, hx, hy] = b;
    const m = mesh(geo(new THREE.BoxGeometry(2 * hx, 2 * hy, blockH)), blockMat, { cast: true, receive: true });
    m.position.set(bx, by, blockH / 2);
    world.add(m);
    const cap = mesh(geo(new THREE.BoxGeometry(2 * hx - 0.04, 2 * hy - 0.04, 0.025)), blockTopMat, { receive: true });
    cap.position.set(bx, by, blockH + 0.012);
    world.add(cap);
  }

  (h.spawns || []).forEach((sp, s) => {
    if (s > 1) return;
    const r = mesh(geo(new THREE.RingGeometry(0.42, 0.47, 6)), basic(SIDE[s].body, { transparent: true, opacity: 0.35 }));
    r.position.set(sp[0], sp[1], 0.005);
    world.add(r);
  });

  // ---------------------------------------------------------------- sensor cones
  const coneGeo = geo(new THREE.CircleGeometry(cone.range, 40, -cone.halfAngle, 2 * cone.halfAngle));
  const cones = SIDE.map((sd) => {
    const mat = keep(new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: {
        uColor: { value: new THREE.Color(sd.body) }, uRange: { value: cone.range },
        uHalf: { value: half }, uHalfAngle: { value: cone.halfAngle },
      },
      vertexShader: `
        varying vec2 vLocal; varying vec3 vWorld;
        void main() {
          vLocal = position.xy;
          vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform vec3 uColor; uniform float uRange; uniform float uHalf; uniform float uHalfAngle;
        varying vec2 vLocal; varying vec3 vWorld;
        void main() {
          if (abs(vWorld.x) > uHalf || abs(vWorld.z) > uHalf) discard;
          float d = clamp(length(vLocal) / uRange, 0.0, 1.0);
          float fade = pow(1.0 - d, 2.2);
          float edge = smoothstep(uHalfAngle * 0.9, uHalfAngle, abs(atan(vLocal.y, vLocal.x)));
          gl_FragColor = vec4(uColor, fade * (0.16 + 0.34 * edge));
          #include <colorspace_fragment>
        }`,
    }));
    const m = new THREE.Mesh(coneGeo, mat);
    m.renderOrder = 2;
    m.visible = false;
    world.add(m);
    return m;
  });
  let conesOn = false;

  // ---------------------------------------------------------------- tanks
  const wheelGeo = geo(new THREE.CylinderGeometry(wheelR, wheelR, 0.07, 10));
  const hubGeo = geo(new THREE.CylinderGeometry(wheelR * 0.45, wheelR * 0.45, 0.074, 6));
  const hullGeo = geo(new THREE.BoxGeometry(cl, cw, ch));
  const deckGeo = geo(new THREE.BoxGeometry(cl * 0.62, cw * 0.78, 0.03));
  const noseGeo = geo(new THREE.BoxGeometry(0.05, cw * 0.9, ch * 0.55));
  const skirtGeo = geo(new THREE.BoxGeometry(cl * 0.92, 0.035, ch * 0.7));
  const turGeo = geo(new THREE.CylinderGeometry(turR * 0.86, turR, turH, 7));
  const barGeo = geo(new THREE.CylinderGeometry(barR, barR * 1.15, barL, 8));
  const brakeGeo = geo(new THREE.BoxGeometry(0.05, barR * 3.2, barR * 3.2));
  const glowGeo = geo(new THREE.RingGeometry(0.33, 0.4, 32));
  const metalMat = std(PAL.metal, { roughness: 0.5, metalness: 0.4 });
  const wheelMat = std(PAL.wheel, { roughness: 0.9 });

  const tanks = SIDE.map((sd, s) => {
    const bodyMat = std(sd.body, { emissive: 0xffffff, emissiveIntensity: 0 });
    const darkMat = std(sd.dark, { emissive: 0xffffff, emissiveIntensity: 0 });
    const lightMat = std(sd.light, { emissive: 0xffffff, emissiveIntensity: 0 });
    const g = new THREE.Group();
    const hull = mesh(hullGeo, bodyMat, { cast: true, receive: true });
    hull.position.z = chassisZ;
    g.add(hull);
    const deck = mesh(deckGeo, darkMat, { cast: true });
    deck.position.set(-cl * 0.12, 0, chassisZ + ch / 2 + 0.012);
    g.add(deck);
    const nose = mesh(noseGeo, lightMat, { cast: true });
    nose.position.set(cl / 2 + 0.02, 0, chassisZ + ch * 0.12);
    g.add(nose);
    for (const sy of [-1, 1]) {
      const skirt = mesh(skirtGeo, darkMat, { cast: true });
      skirt.position.set(0, sy * (cw / 2 + 0.012), chassisZ - ch * 0.05);
      g.add(skirt);
      const wheel = mesh(wheelGeo, wheelMat, { cast: true });
      wheel.position.set(0, sy * track / 2, wheelR);
      g.add(wheel);
      const hub = mesh(hubGeo, lightMat);
      hub.position.copy(wheel.position);
      g.add(hub);
    }
    const glow = mesh(glowGeo, basic(sd.body, { transparent: true, opacity: 0.5, depthWrite: false }));
    glow.position.z = 0.006;
    g.add(glow);
    const turret = new THREE.Group();
    turret.position.z = turretZ;
    const dome = mesh(turGeo, lightMat, { cast: true });
    dome.rotation.x = Math.PI / 2;
    dome.position.z = turH / 2;
    turret.add(dome);
    const barrel = new THREE.Group();
    barrel.position.z = turH * 0.55;
    const tube = mesh(barGeo, metalMat, { cast: true });
    tube.rotation.z = -Math.PI / 2;
    tube.position.x = barL / 2 + turR * 0.5;
    barrel.add(tube);
    const brake = mesh(brakeGeo, metalMat, { cast: true });
    brake.position.x = barL + turR * 0.5;
    barrel.add(brake);
    turret.add(barrel);
    g.add(turret);
    const sp = (h.spawns || [])[s];
    if (sp) { g.position.set(sp[0], sp[1], 0); g.rotation.z = sp[2]; }
    world.add(g);
    return {
      g, turret, barrel, glow, mats: [bodyMat, darkMat, lightMat], base: [sd.body, sd.dark, sd.light].map((c) => new THREE.Color(c)),
      x: sp ? sp[0] : 0, y: sp ? sp[1] : 0, aim: sp ? sp[2] : 0,
      hp: hpMax, ghost: hpMax, recoilT: -1e9, flashT: -1e9, deadT: null, smokeT: -1e9,
    };
  });
  const DEAD = new THREE.Color(0x26283a);

  // ---------------------------------------------------------------- HUD bars (overlay)
  injectStyle();
  const bars = (root.sidePanels || []).slice(0, 2).map((panel, s) => {
    const el = document.createElement("div");
    el.className = `tk-bars tk-s${s}`;
    el.innerHTML = `<div class="tk-hp"><div class="tk-ghost"></div><div class="tk-fill"></div></div>
      <div class="tk-row"><span class="tk-num">${Math.round(hpMax)}</span><div class="tk-ammo"><div class="tk-fill"></div></div><span class="tk-lbl">AMMO</span></div>`;
    panel.appendChild(el);
    return {
      el, hp: el.querySelector(".tk-hp > .tk-fill"), ghost: el.querySelector(".tk-ghost"),
      ammo: el.querySelector(".tk-ammo > .tk-fill"), num: el.querySelector(".tk-num"), last: "",
    };
  });

  // ---------------------------------------------------------------- projectiles
  const projGeo = geo(new THREE.IcosahedronGeometry(projR * 1.7, 0));
  const streakGeo = geo(new THREE.CylinderGeometry(0, projR * 1.1, 1, 6, 1, true).translate(0, 0.5, 0));
  const projMats = SIDE.map((sd) => basic(sd.light, { toneMapped: false }));
  const streakMats = SIDE.map((sd) => basic(sd.body, { transparent: true, opacity: 0.75, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
  const pool = [];
  for (let k = 0; k < 16; k++) {
    const ball = new THREE.Mesh(projGeo, projMats[0]);
    const streak = new THREE.Mesh(streakGeo, streakMats[0]);
    ball.visible = streak.visible = false;
    world.add(ball, streak);
    pool.push({ ball, streak });
  }
  let tracked = []; // [{ side, x, y, z, hist: [{t, x, y, z}] }]
  const UP = new THREE.Vector3(0, 1, 0);
  const tmpV = new THREE.Vector3();

  // ---------------------------------------------------------------- effects
  const dotTex = keep(makeDotTexture(THREE));
  const effects = []; // {obj, born, life, tick(age, k)}
  const tmpColor = new THREE.Color();

  function burst(x, y, z, { n, color, speed, life, gravity = -9, size = 0.05, up = 0.6 }) {
    const pos = new Float32Array(n * 3);
    const vel = new Float32Array(n * 3);
    for (let k = 0; k < n; k++) {
      const a = Math.random() * Math.PI * 2;
      const e = Math.random() * up + (1 - up) * 0.15;
      const v = speed * (0.35 + Math.random() * 0.65);
      vel[3 * k] = Math.cos(a) * Math.cos(e) * v;
      vel[3 * k + 1] = Math.sin(a) * Math.cos(e) * v;
      vel[3 * k + 2] = Math.sin(e) * v * 1.2;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    const m = new THREE.PointsMaterial({ color, size, map: dotTex, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
    const pts = new THREE.Points(g, m);
    pts.position.set(x, y, z);
    pts.frustumCulled = false;
    world.add(pts);
    return {
      obj: pts, life, tick(age, k) {
        for (let i = 0; i < n; i++) {
          pos[3 * i] = vel[3 * i] * age;
          pos[3 * i + 1] = vel[3 * i + 1] * age;
          pos[3 * i + 2] = Math.max(-z, vel[3 * i + 2] * age + 0.5 * gravity * age * age);
        }
        g.attributes.position.needsUpdate = true;
        m.opacity = 1 - k * k;
        m.size = size * (1 - 0.5 * k);
      },
    };
  }

  const flashGeo = geo(new THREE.IcosahedronGeometry(1, 1));
  function flash(x, y, z, color, radius, life) {
    const m = new THREE.MeshBasicMaterial({ color, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
    const o = new THREE.Mesh(flashGeo, m);
    o.position.set(x, y, z);
    world.add(o);
    return { obj: o, life, tick(age, k) { o.scale.setScalar(radius * (0.35 + 0.65 * Math.sqrt(k))); m.opacity = 1 - k; } };
  }

  function damageNumber(x, y, z, text, css) {
    const el = document.createElement("div");
    el.className = "tk-dmg";
    el.textContent = text;
    el.style.color = css;
    root.overlay.appendChild(el);
    const p = new THREE.Vector3();
    return {
      el, life: EFFECT.dmg, tick(age, k) {
        p.copy(toThree(x, y, z + 0.35 + 0.45 * k)).project(root.camera);
        const w = root.overlay.clientWidth, hgt = root.overlay.clientHeight;
        if (p.z > 1) { el.style.opacity = "0"; return; }
        el.style.transform = `translate(-50%, -50%) translate(${((p.x + 1) / 2) * w}px, ${((1 - p.y) / 2) * hgt}px) scale(${1.25 - 0.35 * Math.min(1, k * 3)})`;
        el.style.opacity = String(k < 0.6 ? 1 : 1 - (k - 0.6) / 0.4);
      },
    };
  }

  function spawn(fx, t) {
    fx.born = t;
    effects.push(fx);
    fx.tick(0, 0);
  }

  function clearEffects() {
    for (const fx of effects) removeFx(fx);
    effects.length = 0;
  }
  function removeFx(fx) {
    if (fx.obj) {
      world.remove(fx.obj);
      if (fx.obj.isPoints) fx.obj.geometry.dispose();
      fx.obj.material.dispose();
    }
    if (fx.el) fx.el.remove();
  }

  // ---------------------------------------------------------------- update
  let follow = null;
  let lastT = null;

  function onEvent(e, t) {
    const shooter = tanks[e.s];
    if (e.k === "shot" && shooter) {
      shooter.recoilT = t;
      const a = shooter.aim, r = barL + turR * 0.5 + 0.06;
      spawn(flash(shooter.x + Math.cos(a) * r, shooter.y + Math.sin(a) * r, turretZ + turH * 0.55, SIDE[e.s].light, 0.09, EFFECT.muzzle), t);
    } else if (e.k === "hit") {
      const tgt = tanks[e.tgt];
      const z = chassisZ + ch * 0.6;
      if (tgt) tgt.flashT = t;
      spawn(burst(e.x, e.y, z, { n: 26, color: PAL.spark, speed: 3.2, life: EFFECT.spark }), t);
      spawn(burst(e.x, e.y, z, { n: 14, color: SIDE[e.s]?.body ?? PAL.spark, speed: 2.2, life: EFFECT.spark * 0.9, size: 0.07 }), t);
      spawn(flash(e.x, e.y, z, 0xffffff, 0.28, EFFECT.flash), t);
      spawn(damageNumber(e.x, e.y, z, `-${Math.round(e.dmg ?? 0)}`, SIDE[e.s]?.css ?? "#fff"), t);
    } else if (e.k === "miss") {
      spawn(burst(e.x, e.y, 0.06, { n: 10, color: PAL.dust, speed: 1.1, life: EFFECT.puff, gravity: -2, size: 0.06, up: 0.9 }), t);
      spawn(flash(e.x, e.y, 0.06, SIDE[e.s]?.body ?? 0xffffff, 0.12, EFFECT.flash * 0.8), t);
    }
  }

  function updateProjectiles(list, t, jumped) {
    const prev = jumped ? [] : tracked;
    const used = new Set();
    const next = [];
    for (const p of list) {
      const { side, slot, x, y, z } = projEntry(p);
      let best = -1, bd = 1.6;
      prev.forEach((q, k) => {
        if (used.has(k) || q.side !== side) return;
        if (slot !== null) { // a slot id is the identity; proximity is only for old replays
          if (q.slot === slot) { bd = 0; best = k; }
          return;
        }
        const d = Math.hypot(q.x - x, q.y - y, q.z - z);
        if (d < bd) { bd = d; best = k; }
      });
      const hist = best >= 0 ? (used.add(best), prev[best].hist) : [];
      const last = hist[hist.length - 1];
      if (!last || last.t !== t) hist.push({ t, x, y, z });
      while (hist.length > 2 && hist[1].t < t - TRAIL_S) hist.shift();
      next.push({ side, slot, x, y, z, hist });
    }
    tracked = next;
    pool.forEach((slot, k) => {
      const p = tracked[k];
      slot.ball.visible = slot.streak.visible = !!p;
      if (!p) return;
      const side = p.side === 1 ? 1 : 0;
      slot.ball.material = projMats[side];
      slot.streak.material = streakMats[side];
      slot.ball.position.set(p.x, p.y, p.z);
      const tail = p.hist[0];
      tmpV.set(tail.x - p.x, tail.y - p.y, tail.z - p.z);
      const len = Math.min(tmpV.length(), 1.0);
      if (len < 0.02) { slot.streak.visible = false; return; }
      tmpV.normalize();
      slot.streak.position.set(p.x, p.y, p.z);
      slot.streak.quaternion.setFromUnitVectors(UP, tmpV);
      slot.streak.scale.set(1, len, 1);
    });
  }

  function updateBars(s, tk, am) {
    const b = bars[s];
    if (!b) return;
    const hp = Math.max(0, tk.hp) / hpMax, gh = Math.max(0, tk.ghost) / hpMax;
    const key = `${hp.toFixed(3)}|${gh.toFixed(3)}|${am.toFixed(3)}`;
    if (key === b.last) return;
    b.last = key;
    b.hp.style.transform = `scaleX(${hp})`;
    b.ghost.style.transform = `scaleX(${gh})`;
    b.ammo.style.transform = `scaleX(${am})`;
    b.num.textContent = String(Math.max(0, Math.ceil(tk.hp)));
    b.el.classList.toggle("tk-low", hp > 0 && hp <= 0.3);
    b.el.classList.toggle("tk-empty", am < 0.25); // under one shot (25 of 100)
    b.el.classList.toggle("tk-dead", hp <= 0);
  }

  function update(frame, events, opts) {
    if (!frame || !Array.isArray(frame.tanks)) return;
    const t = frame.t;
    const jumped = isSeek(lastT, t, opts);
    const dt = jumped ? 0 : t - lastT;
    if (jumped) clearEffects();

    frame.tanks.forEach((f, s) => {
      const tk = tanks[s];
      if (!tk) return;
      const wasAlive = tk.hp > 0;
      tk.x = f.x; tk.y = f.y; tk.aim = f.yaw + f.tur;
      tk.hp = f.hp;
      tk.g.position.set(f.x, f.y, 0);
      tk.g.rotation.z = f.yaw;
      tk.turret.rotation.z = f.tur;
      if (jumped) {
        tk.ghost = tk.hp;
        tk.recoilT = tk.flashT = tk.smokeT = -1e9;
        tk.deadT = tk.hp <= 0 ? t - 10 : null;
      } else {
        tk.ghost = Math.max(tk.hp, Math.min(tk.ghost, hpMax) - (tk.ghost > tk.hp ? Math.max(18, (tk.ghost - tk.hp) * 2.5) * dt : 0));
        if (wasAlive && tk.hp <= 0) {
          tk.deadT = t;
          spawn(burst(f.x, f.y, chassisZ + 0.1, { n: 60, color: 0xffb070, speed: 4.2, life: EFFECT.ko }), t);
          spawn(burst(f.x, f.y, chassisZ + 0.1, { n: 30, color: SIDE[s].body, speed: 3, life: EFFECT.ko, size: 0.09 }), t);
          spawn(flash(f.x, f.y, chassisZ + 0.15, 0xffe2b0, 0.75, EFFECT.flash * 2.2), t);
        }
      }
      if (tk.hp > 0) tk.deadT = null;
      const rk = Math.max(0, 1 - (t - tk.recoilT) / EFFECT.recoil);
      tk.barrel.position.x = -0.07 * rk * rk;
      const fk = Math.max(0, 1 - (t - tk.flashT) / EFFECT.hitFlash);
      const dead = tk.deadT !== null;
      tk.mats.forEach((m, k) => {
        m.emissiveIntensity = 0.9 * fk * fk;
        tmpColor.copy(tk.base[k]);
        if (dead) tmpColor.lerp(DEAD, 0.85);
        m.color.copy(tmpColor);
      });
      tk.glow.visible = !dead;
      if (dead && !jumped && t - tk.smokeT > 0.16) {
        tk.smokeT = t;
        spawn(burst(f.x + (Math.random() - 0.5) * 0.15, f.y + (Math.random() - 0.5) * 0.15, chassisZ + ch, {
          n: 5, color: PAL.smoke, speed: 0.35, life: 1.3, gravity: 0.9, size: 0.16, up: 1,
        }), t);
      }
      const c = cones[s];
      c.visible = conesOn && !dead;
      c.position.set(f.x, f.y, 0.012 + s * 0.002);
      c.rotation.z = f.yaw + f.tur;
      updateBars(s, tk, ammoFraction(f, P));
    });

    updateProjectiles(frame.proj || [], t, jumped);
    if (!jumped) for (const e of events || []) onEvent(e, t);

    for (let k = effects.length - 1; k >= 0; k--) {
      const fx = effects[k];
      const age = t - fx.born;
      if (age > fx.life || age < 0) { removeFx(fx); effects.splice(k, 1); continue; }
      fx.tick(age, age / fx.life);
    }
    lastT = t;
  }

  function dispose() {
    clearEffects();
    scene.remove(world, lights);
    for (const d of disposables) d.dispose && d.dispose();
    world.traverse((o) => { if (o.material && !disposables.includes(o.material)) o.material.dispose?.(); });
    for (const b of bars) b.el.remove();
    scene.fog = null;
  }

  return {
    update,
    setFollow(side) { follow = side === 0 || side === 1 ? side : null; },
    setCones(on) { conesOn = !!on; cones.forEach((c, s) => { c.visible = conesOn && tanks[s].deadT === null; }); },
    dispose,
    colors: SIDE.map((s) => s.css),
    view: { center: [0, 0, 0], radius: half * 1.25 },
    focus() {
      if (follow === null) return null;
      const tk = tanks[follow];
      const v = toThree(tk.x, tk.y, 0.1);
      return [v.x, v.y, v.z];
    },
  };
}

function makeDotTexture(THREE) {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, "rgba(255,255,255,1)");
  grad.addColorStop(0.35, "rgba(255,255,255,0.85)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

let styled = false;
function injectStyle() {
  if (styled) return;
  styled = true;
  const st = document.createElement("style");
  st.textContent = `
  .tk-bars { display: grid; gap: 5px; margin-top: 6px; }
  .tk-hp { position: relative; height: 14px; border-radius: 3px; overflow: hidden;
    background: rgba(255,255,255,0.07); box-shadow: inset 0 0 0 1px rgba(255,255,255,0.12); }
  .tk-hp > div { position: absolute; inset: 0; transform-origin: left center; transition: transform 60ms linear; }
  .tk-s1 .tk-hp > div { transform-origin: right center; }
  .tk-ghost { background: rgba(255,255,255,0.85); }
  .tk-hp > .tk-fill { background: linear-gradient(180deg, color-mix(in srgb, var(--side) 75%, white) 0%, var(--side) 55%, color-mix(in srgb, var(--side) 70%, black) 100%); }
  .tk-low .tk-hp > .tk-fill { animation: tk-pulse 0.6s ease-in-out infinite alternate; }
  .tk-row { display: flex; align-items: center; gap: 8px; }
  .tk-s1 .tk-row { flex-direction: row-reverse; }
  .tk-num { font-variant-numeric: tabular-nums; font-weight: 700; font-size: 15px; min-width: 2.2em; letter-spacing: 0.02em; }
  .tk-s1 .tk-num { text-align: right; }
  .tk-ammo { position: relative; flex: 1; height: 5px; border-radius: 3px; overflow: hidden; background: rgba(255,255,255,0.08); }
  .tk-ammo > .tk-fill { position: absolute; inset: 0; transform-origin: left center;
    background: linear-gradient(90deg, #ff8c42, #ffd166); }
  .tk-s1 .tk-ammo > .tk-fill { transform-origin: right center; background: linear-gradient(270deg, #ff8c42, #ffd166); }
  .tk-lbl { font-size: 10px; letter-spacing: 0.14em; opacity: 0.55; font-weight: 600; }
  .tk-empty .tk-lbl { color: #ff6b4a; opacity: 1; }
  .tk-dead .tk-num { opacity: 0.45; }
  .tk-dmg { position: absolute; left: 0; top: 0; pointer-events: none; font-weight: 800; font-size: 20px;
    letter-spacing: 0.02em; text-shadow: 0 2px 0 rgba(0,0,0,0.55), 0 0 12px rgba(0,0,0,0.4); will-change: transform; }
  @keyframes tk-pulse { from { filter: brightness(1); } to { filter: brightness(1.6); } }
  `;
  document.head.appendChild(st);
}
