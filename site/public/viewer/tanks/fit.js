// Pure camera framing for the player: no DOM, no three.js. Tested by viewer-tests/.
//
// The default view frames a sphere of `radius` around the scene centre. Landscape uses a
// broadcast angle; portrait a big diamond (rotated 45 deg) from lower down. Both deliberately
// crop a little of the arena's corners: owner-reviewed, the bigger arena beats an uncropped one.

/** Orbit {theta, phi, r} for the default view: azimuth theta, polar angle phi (0 = straight down). */
export function fitOrbit({ radius, fovDeg, aspect }) {
  const portrait = aspect < 0.85;
  const vfov = (fovDeg * Math.PI) / 180;
  const hfov = 2 * Math.atan(Math.tan(vfov / 2) * aspect);
  const r = (radius / Math.sin(Math.min(vfov, hfov) / 2)) * (portrait ? 0.78 : 0.72);
  return portrait ? { theta: -Math.PI / 4, phi: 0.62, r } : { theta: Math.PI / 4, phi: 0.88, r };
}

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function norm(a) { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }

/** Camera position on an orbit around `center` (y up). */
export function orbitPosition(center, theta, phi, r) {
  return [
    center[0] + r * Math.sin(phi) * Math.sin(theta),
    center[1] + r * Math.cos(phi),
    center[2] + r * Math.sin(phi) * Math.cos(theta),
  ];
}

/** Normalised device coordinates [x, y] of `point` seen from that orbit, looking at `center`. */
export function projectNdc(point, { center, theta, phi, r, fovDeg, aspect }) {
  const eye = orbitPosition(center, theta, phi, r);
  const f = norm(sub(center, eye));
  const right = norm(cross(f, [0, 1, 0]));
  const up = cross(right, f);
  const ty = Math.tan((fovDeg * Math.PI) / 360), tx = ty * aspect;
  const d = sub(point, eye);
  const z = dot(d, f);
  return [dot(d, right) / (z * tx), dot(d, up) / (z * ty)];
}
