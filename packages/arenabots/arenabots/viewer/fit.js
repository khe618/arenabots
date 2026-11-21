// Pure camera framing for the player: no DOM, no three.js. Tested by viewer-tests/.

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function norm(a) { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }

/** Camera position on an orbit (y up): azimuth theta, polar angle phi from straight down. */
export function orbitPosition(center, theta, phi, r) {
  return [
    center[0] + r * Math.sin(phi) * Math.sin(theta),
    center[1] + r * Math.cos(phi),
    center[2] + r * Math.sin(phi) * Math.cos(theta),
  ];
}

/** Largest |NDC x| or |NDC y| of `points` seen from that orbit (Infinity if any is behind). */
export function screenExtent({ points, center, theta, phi, r, fovDeg, aspect }) {
  const eye = orbitPosition(center, theta, phi, r);
  const f = norm(sub(center, eye));
  const right = norm(cross(f, [0, 1, 0]));
  const up = cross(right, f);
  const ty = Math.tan((fovDeg * Math.PI) / 360), tx = ty * aspect;
  let m = 0;
  for (const p of points) {
    const d = sub(p, eye);
    const z = dot(d, f);
    if (z <= 1e-6) return Infinity;
    m = Math.max(m, Math.abs(dot(d, right) / (z * tx)), Math.abs(dot(d, up) / (z * ty)));
  }
  return m;
}

/** The smallest orbit distance at which every point lies within `margin` of the screen edge. */
export function fitDistance({ points, center, theta, phi, fovDeg, aspect, margin = 0.92 }) {
  let lo = 0.1, hi = 1;
  const ok = (r) => screenExtent({ points, center, theta, phi, r, fovDeg, aspect }) <= margin;
  while (!ok(hi) && hi < 1e4) hi *= 2;
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) hi = mid; else lo = mid;
  }
  return hi;
}

/** Screen-space bounds {minX, maxX, minY, maxY} (NDC) of `points` from an orbit. */
export function screenBox({ points, center, theta, phi, r, fovDeg, aspect }) {
  const eye = orbitPosition(center, theta, phi, r);
  const f = norm(sub(center, eye));
  const right = norm(cross(f, [0, 1, 0]));
  const up = cross(right, f);
  const ty = Math.tan((fovDeg * Math.PI) / 360), tx = ty * aspect;
  const box = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
  for (const p of points) {
    const d = sub(p, eye);
    const z = dot(d, f);
    const x = dot(d, right) / (z * tx), y = dot(d, up) / (z * ty);
    box.minX = Math.min(box.minX, x); box.maxX = Math.max(box.maxX, x);
    box.minY = Math.min(box.minY, y); box.maxY = Math.max(box.maxY, y);
  }
  return box;
}

/**
 * Portrait framing: for azimuth `theta`, try each elevation in `phis`, fit the distance so the
 * points sit just inside the frame, and keep the most tilted (most 3D) elevation whose vertical
 * fill is within `slack` of the best one. Returns { phi, r, fill } (fill = used height, 0..1).
 */
export function fitPortrait({ points, center, theta, fovDeg, aspect, margin = 0.96,
  phis = [0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7], slack = 0.92 }) {
  const tries = phis.map((phi) => {
    const r = fitDistance({ points, center, theta, phi, fovDeg, aspect, margin });
    const b = screenBox({ points, center, theta, phi, r, fovDeg, aspect });
    return { phi, r, fill: (b.maxY - b.minY) / 2 };
  });
  const best = Math.max(...tries.map((t) => t.fill));
  return tries.filter((t) => t.fill >= slack * best).pop();
}
