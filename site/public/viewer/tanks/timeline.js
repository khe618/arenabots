// Pure playback maths for the replay player: no DOM, no three.js. Tested by viewer-tests/.
//
// Frames are the environment's per-step render states, each with a time `t` in seconds
// (non-decreasing). The player renders at the display rate by interpolating between them.

const TAU = Math.PI * 2;

/** The longest wall-clock tick the clock will honour (s): a backgrounded tab must not skip the match. */
export const MAX_TICK_S = 0.25;

/**
 * Locate time `tSeconds` among `frames`: the frame index `i` at or before it and the
 * fraction `alpha` of the way to frame i + 1. Before the first frame -> {i: 0, alpha: 0};
 * past the last -> {i: last, alpha: 0}; no frames -> {i: -1, alpha: 0}.
 */
export function sampleAt(frames, tSeconds) {
  const n = frames.length;
  if (n === 0) return { i: -1, alpha: 0 };
  if (n === 1 || !(tSeconds > frames[0].t)) return { i: 0, alpha: 0 };
  if (tSeconds >= frames[n - 1].t) return { i: n - 1, alpha: 0 };
  let lo = 0, hi = n - 1; // frames[lo].t <= t < frames[hi].t
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].t <= tSeconds) lo = mid; else hi = mid;
  }
  const span = frames[hi].t - frames[lo].t;
  return { i: lo, alpha: span > 0 ? (tSeconds - frames[lo].t) / span : 0 };
}

function lerpAngle(a, b, alpha) {
  let d = (b - a) % TAU;
  if (d > Math.PI) d -= TAU;
  else if (d < -Math.PI) d += TAU;
  let r = a + d * alpha;
  if (r > Math.PI) r -= TAU;
  else if (r <= -Math.PI) r += TAU;
  return r;
}

function idLength(spec, tuple) {
  if (typeof spec === "function") return spec(tuple);
  return typeof spec === "number" ? spec : 1;
}

function lerpValue(a, b, alpha, ctx, isAngle, idSpec) {
  if (typeof a === "number" && typeof b === "number") {
    return isAngle ? lerpAngle(a, b, alpha) : a + (b - a) * alpha;
  }
  if (Array.isArray(a)) {
    // Arrays are lists of things that come and go (projectiles, ...): interpolate only when
    // both frames have the same shape. In a list of tuples, each tuple's leading items are its
    // identity (by default the first item; `tupleIds` can say more): if any identity differs,
    // the entries are not the same things, so keep a.
    if (!Array.isArray(b) || b.length !== a.length) return structuredCopy(a);
    for (let k = 0; k < a.length; k++) {
      if (!Array.isArray(a[k])) continue;
      if (!Array.isArray(b[k]) || b[k].length !== a[k].length) return structuredCopy(a);
      const n = idLength(idSpec, a[k]);
      for (let j = 0; j < n; j++) if (a[k][j] !== b[k][j]) return structuredCopy(a);
    }
    return a.map((v, k) => lerpValue(v, b[k], alpha, ctx, false, undefined));
  }
  if (a !== null && typeof a === "object") {
    if (b === null || typeof b !== "object" || Array.isArray(b)) return structuredCopy(a);
    const out = {};
    for (const k of Object.keys(a)) {
      out[k] = k in b && k !== "ev"
        ? lerpValue(a[k], b[k], alpha, ctx, ctx.angles.has(k), ctx.tupleIds[k])
        : structuredCopy(a[k]);
    }
    return out;
  }
  return a; // strings, booleans, null: no interpolation
}

function structuredCopy(v) {
  if (Array.isArray(v)) return v.map(structuredCopy);
  if (v !== null && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v)) o[k] = structuredCopy(v[k]);
    return o;
  }
  return v;
}

/**
 * A new frame `alpha` of the way from `a` to `b`. Numbers interpolate linearly; keys named in
 * `angleKeys` (radians) interpolate the short way round; anything else is taken from `a`.
 * Arrays whose lengths differ (something appeared or vanished) are taken from `a`, and so are
 * `ev` (events belong to their frame). `opts.tupleIds` maps a key holding a list of tuples to
 * how many leading items identify a tuple (a number, or a function of the tuple; default 1).
 */
export function lerpFrame(a, b, alpha, angleKeys = [], opts = {}) {
  if (!b || alpha <= 0) return structuredCopy(a);
  const ctx = { angles: new Set(angleKeys), tupleIds: opts.tupleIds || {} };
  return lerpValue(a, b, alpha, ctx, false, undefined);
}

/** The playback time after one display tick. Holds while paused; clamps to [0, duration]. */
export function clockFromPlayback({ playing, speed, lastT, nowMs, prevNowMs, duration }) {
  let t = lastT;
  if (playing) {
    const dt = Math.min(Math.max((nowMs - prevNowMs) / 1000, 0), MAX_TICK_S);
    t += speed * dt;
  }
  return Math.min(Math.max(t, 0), Math.max(duration, 0));
}

/** All events (`frame.ev`) of the frames with t0 < t <= t1, in order; [] when t1 <= t0. */
export function eventsBetween(frames, t0, t1) {
  const out = [];
  if (!(t1 > t0)) return out;
  for (const f of frames) {
    if (f.t > t1) break;
    if (f.t > t0 && Array.isArray(f.ev)) out.push(...f.ev);
  }
  return out;
}
