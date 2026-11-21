// Environment-neutral replay player. Owns the renderer, camera, clock, scrub bar, playback
// controls, names and result banner; the environment's scene module (always ./scene.js,
// next to this page) owns everything drawn in the world. Scene contract (documented in
// full in the reference scene module), summarised here:
//   createScene(THREE, root, header, meta) -> { update(frame, events, {seeked}), setFollow(side|null),
//     setCones(bool), dispose(), colors?, view?: {center, radius, bounds?: [[x,y,z], ...]},
//     focus?() -> [x,y,z]|null }
//   optional module exports: angleKeys, tupleIds, timelineMarks(frames), summary(result)
//   root = { scene, camera, renderer, overlay (DOM layer over the canvas), sidePanels: [el, el] }
import * as THREE from "three";
import { sampleAt, lerpFrame, clockFromPlayback, eventsBetween } from "./timeline.js";
import { fitPortrait } from "./fit.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
// The scene module is always this server's scene.js. ?replay= may point elsewhere on the same
// origin only (the phase-2 site), never at another host.
const SCENE_URL = new URL("scene.js", location.href).href;
const REPLAY_URL = sameOrigin(params.get("replay")) || new URL("replay", location.href).href;

function sameOrigin(u) {
  if (!u) return null;
  try {
    const url = new URL(u, location.href);
    return url.origin === location.origin ? url.href : null;
  } catch {
    return null;
  }
}

const REASONS = {
  ko: "by knockout", time: "on time", forfeit: "by forfeit",
  double_forfeit: "both forfeited", draw: "draw",
};

function status(text, isError = false) {
  const el = $("status");
  el.hidden = !text;
  el.textContent = text || "";
  el.classList.toggle("error", isError);
}

function fmt(t) {
  const s = Math.max(0, t);
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
}

/** Display-only name: "house:heuristic" -> "heuristic", "bots/my_bot/" -> "my_bot". */
function displayName(n) {
  const s = String(n ?? "");
  if (s.startsWith("house:") && s.length > 6) return s.slice(6);
  return s.split(/[\\/]/).filter(Boolean).pop() || s;
}

async function main() {
  const res = await fetch(REPLAY_URL, { cache: "no-store" });
  if (!res.ok) throw new Error(`could not load the replay (${res.status})`);
  const replay = await res.json();
  const meta = replay.meta || {};
  const frames = Array.isArray(replay.frames) ? replay.frames : [];
  const result = replay.result || {};
  const names = (meta.names || ["Side A", "Side B"]).map(String);

  let mod = null;
  try {
    mod = await import(SCENE_URL);
  } catch (e) {
    console.warn("scene module failed to load", e);
  }

  // ------------------------------------------------------------ renderer + camera
  const canvas = $("view");
  const stage = $("stage");
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  const scene3 = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, 1, 0.05, 200);

  // ------------------------------------------------------------ HUD
  const panels = [...document.querySelectorAll(".hud .side")];
  const slots = panels.map((p) => p.querySelector(".slot"));
  panels.forEach((p, s) => {
    p.querySelector(".name").textContent = displayName(names[s]);
    p.querySelector(".name").title = names[s] ?? "";
  });
  const followBtns = [...$("follow").querySelectorAll("button")];
  followBtns.slice(1).forEach((b, s) => { b.textContent = displayName(names[s]); b.title = `Follow ${names[s]}`; });
  const steps = meta.config && meta.config.steps, hz = meta.config && meta.config.control_hz;
  const duration = frames.length ? frames[frames.length - 1].t : 0;
  const matchLen = steps && hz ? steps / hz : duration;
  $("sub").textContent = [meta.env, meta.seed !== undefined ? `seed ${meta.seed}` : null].filter(Boolean).join(" · ");

  let world = null;
  if (mod && typeof mod.createScene === "function") {
    world = mod.createScene(THREE, { scene: scene3, camera, renderer, overlay: $("overlay"), sidePanels: slots }, replay.header || {}, meta);
  }
  const colors = (world && world.colors) || ["#ff6a3d", "#2fc6f0"];
  colors.forEach((c, s) => {
    document.documentElement.style.setProperty(`--c${s}`, c);
    if (panels[s]) panels[s].style.setProperty("--side", c);
  });
  if (!world) {
    scene3.background = new THREE.Color(0x0e1324);
    status(`No viewer scene is installed for “${meta.env ?? "unknown"}”. Showing the result only.`, true);
  } else {
    status("");
  }
  const angleKeys = (mod && mod.angleKeys) || [];
  const lerpOpts = { tupleIds: (mod && mod.tupleIds) || {} };

  // timeline marks
  const marks = $("marks");
  if (mod && typeof mod.timelineMarks === "function" && duration > 0) {
    for (const m of mod.timelineMarks(frames)) {
      const i = document.createElement("i");
      i.className = `m${m.side}`;
      i.style.left = `${(100 * m.t) / duration}%`;
      marks.appendChild(i);
    }
  }

  // ------------------------------------------------------------ camera controls (orbit)
  const view = (world && world.view) || { center: [0, 0, 0], radius: 5 };
  const orbit = { theta: Math.PI / 4, phi: 0.9, radius: 10, target: new THREE.Vector3(...view.center) };
  const goal = { radius: 10, target: new THREE.Vector3(...view.center) };
  let userMoved = false;
  let followSide = null;

  function fit() {
    const aspect = camera.aspect;
    const portrait = aspect < 0.85;
    // Landscape: a broadcast angle that may crop the nearest corner. Portrait: a diamond
    // (rotated 45 deg) fitted to the width with the corners just inside the edges, at the
    // elevation that lets it use the most height while staying a tilted 3D view.
    orbit.theta = portrait ? -Math.PI / 4 : Math.PI / 4;
    orbit.phi = portrait ? 0.5 : 0.88;
    const vfov = THREE.MathUtils.degToRad(camera.fov);
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * aspect);
    let r = (view.radius / Math.sin(Math.min(vfov, hfov) / 2)) * 0.72;
    if (portrait) {
      if (Array.isArray(view.bounds) && view.bounds.length) {
        const f = fitPortrait({ points: view.bounds, center: view.center, theta: orbit.theta,
          fovDeg: camera.fov, aspect, margin: 0.96 });
        orbit.phi = f.phi;
        r = f.r;
      } else {
        r = view.radius / Math.sin(Math.min(vfov, hfov) / 2);
      }
    }
    goal.radius = r;
    if (!userMoved) orbit.radius = r;
  }

  function resize() {
    const w = stage.clientWidth, h = stage.clientHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / Math.max(h, 1);
    camera.updateProjectionMatrix();
    if (!userMoved && followSide === null) fit();
  }
  new ResizeObserver(resize).observe(stage);
  resize();

  const pointers = new Map();
  let pinch = 0;
  canvas.addEventListener("pointerdown", (e) => { canvas.setPointerCapture(e.pointerId); pointers.set(e.pointerId, [e.clientX, e.clientY]); });
  const up = (e) => { pointers.delete(e.pointerId); pinch = 0; };
  canvas.addEventListener("pointerup", up);
  canvas.addEventListener("pointercancel", up);
  canvas.addEventListener("pointermove", (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    userMoved = true;
    if (pointers.size === 1) {
      orbit.theta -= (e.clientX - prev[0]) * 0.008;
      orbit.phi = THREE.MathUtils.clamp(orbit.phi - (e.clientY - prev[1]) * 0.006, 0.12, 1.42);
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (pinch) zoom(pinch / d);
      pinch = d;
    }
  });
  canvas.addEventListener("wheel", (e) => { e.preventDefault(); userMoved = true; zoom(Math.exp(e.deltaY * 0.0012)); }, { passive: false });
  canvas.addEventListener("dblclick", () => { userMoved = false; fit(); });
  function zoom(k) {
    orbit.radius = THREE.MathUtils.clamp(orbit.radius * k, 1.5, 40);
    goal.radius = orbit.radius;
  }

  function placeCamera(dtReal) {
    const f = followSide !== null && world && world.focus ? world.focus() : null;
    if (f) goal.target.set(f[0], f[1], f[2]); else goal.target.set(...view.center);
    const k = 1 - Math.exp(-dtReal * 6);
    orbit.target.lerp(goal.target, k);
    if (!userMoved) orbit.radius += (goal.radius - orbit.radius) * k;
    const { theta, phi, radius, target } = orbit;
    camera.position.set(
      target.x + radius * Math.sin(phi) * Math.sin(theta),
      target.y + radius * Math.cos(phi),
      target.z + radius * Math.sin(phi) * Math.cos(theta),
    );
    camera.lookAt(target);
  }

  // ------------------------------------------------------------ playback state + controls
  let playing = frames.length > 0;
  let speed = 1;
  let t = 0;
  let prevNow = performance.now();
  let seeked = true;
  const scrub = $("scrub");
  scrub.max = String(Math.round(duration * 1000));
  const playBtn = $("play");

  function setPlaying(p) {
    playing = p && frames.length > 0;
    if (playing && t >= duration) { t = 0; seeked = true; }
    playBtn.classList.toggle("on", playing);
    playBtn.setAttribute("aria-label", playing ? "Pause" : "Play");
    if (playing) hideBanner();
  }
  function seek(nt) {
    t = Math.min(Math.max(nt, 0), duration);
    seeked = true;
    if (t < duration) hideBanner();
  }
  playBtn.addEventListener("click", () => setPlaying(!playing));
  scrub.addEventListener("input", () => seek(Number(scrub.value) / 1000));
  $("speed").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    speed = Number(b.dataset.v);
    for (const x of $("speed").children) x.classList.toggle("on", x === b);
  });
  $("follow").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    followSide = b.dataset.v === "" ? null : Number(b.dataset.v);
    for (const x of followBtns) x.classList.toggle("on", x === b);
    if (world) world.setFollow(followSide);
    userMoved = false;
    if (followSide !== null) { goal.radius = 4.2; orbit.phi = Math.min(orbit.phi, 0.95); } else fit();
  });
  $("cones").addEventListener("click", (e) => {
    const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
    e.currentTarget.setAttribute("aria-pressed", String(on));
    if (world) world.setCones(on);
  });
  window.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLInputElement && e.key !== " ") return;
    if (e.key === " ") { e.preventDefault(); setPlaying(!playing); }
    else if (e.key === "ArrowRight") seek(t + 2);
    else if (e.key === "ArrowLeft") seek(t - 2);
  });

  // ------------------------------------------------------------ result banner
  const banner = $("banner");
  function showBanner() {
    const w = result.winner;
    const card = banner.querySelector(".card");
    if (w === 0 || w === 1) {
      card.style.setProperty("--win", colors[w]);
      $("b-head").textContent = `${displayName(names[w])} wins`;
    } else {
      card.style.removeProperty("--win");
      $("b-head").textContent = "Draw";
    }
    let reason = REASONS[result.reason] || result.reason || "";
    if (!frames.length) reason = `${reason}${reason ? " · " : ""}no frames recorded`;
    $("b-reason").textContent = reason;
    const rows = mod && typeof mod.summary === "function" ? mod.summary(result) : [];
    const table = $("b-stats");
    table.replaceChildren();
    if (rows.length) {
      const head = table.createTHead().insertRow();
      for (const [txt, cls] of [[displayName(names[0]), "v0"], ["", ""], [displayName(names[1]), "v1"]]) {
        const th = document.createElement("th");
        th.textContent = txt;
        if (cls) th.className = cls;
        head.appendChild(th);
      }
      const body = table.createTBody();
      for (const [label, a, b] of rows) {
        const tr = body.insertRow();
        const c0 = tr.insertCell(); c0.className = "v0"; c0.textContent = a;
        const th = document.createElement("th"); th.textContent = label; tr.appendChild(th);
        const c1 = tr.insertCell(); c1.className = "v1"; c1.textContent = b;
      }
    }
    $("b-again").hidden = !frames.length;
    banner.hidden = false;
  }
  function hideBanner() { banner.hidden = true; }
  $("b-again").addEventListener("click", () => { seek(0); setPlaying(true); });
  $("b-close").addEventListener("click", hideBanner);

  setPlaying(playing);
  if (!frames.length) showBanner();

  // ------------------------------------------------------------ loop
  let lastShown = "";
  function tick(now) {
    const dtReal = Math.min((now - prevNow) / 1000, 0.25);
    const prevT = t;
    t = clockFromPlayback({ playing, speed, lastT: t, nowMs: now, prevNowMs: prevNow, duration });
    prevNow = now;
    const events = playing && !seeked ? eventsBetween(frames, prevT, t) : [];
    if (playing && t >= duration) { setPlaying(false); showBanner(); }

    placeCamera(dtReal);
    if (world && frames.length) {
      const { i, alpha } = sampleAt(frames, t);
      const frame = lerpFrame(frames[i], frames[i + 1], alpha, angleKeys, lerpOpts);
      world.update(frame, events, { seeked });
    }
    seeked = false;
    renderer.render(scene3, camera);

    const shown = `${Math.round(t * 1000)}`;
    if (shown !== lastShown) {
      lastShown = shown;
      if (document.activeElement !== scrub || playing) scrub.value = shown;
      scrub.style.setProperty("--p", duration ? `${(100 * t) / duration}%` : "0%");
      $("tlabel").textContent = `${fmt(t)} / ${fmt(duration)}`;
      const left = Math.max(0, matchLen - t);
      const clock = $("clock");
      clock.textContent = String(Math.ceil(left - 1e-6));
      clock.classList.toggle("urgent", left <= 10 && left > 0);
    }
    requestAnimationFrame(tick);
  }
  $("clock").textContent = String(Math.ceil(matchLen));
  $("tlabel").textContent = `0:00 / ${fmt(duration)}`;
  requestAnimationFrame((now) => { prevNow = now; tick(now); });
}

main().catch((e) => {
  console.error(e);
  status(`Could not start the viewer: ${e.message || e}`, true);
});
