import { test } from "node:test";
import assert from "node:assert/strict";
import { fitOrbit, projectNdc } from "../packages/arenabots/arenabots/viewer/fit.js";

// The arena the default view frames: 8 m interior, walls 0.1 m, posts ~0.78 m tall; radius 5.
const R = 5, e = 4.18;
const near = [-e, 0, e], far = [e, 0, -e]; // three.js coords of side 0 / side 1 spawn corners

test("portrait framing is the owner-approved diamond (cb31520 parameters)", () => {
  const aspect = 390 / 650, fovDeg = 42;
  const o = fitOrbit({ radius: R, fovDeg, aspect });
  const hfov = 2 * Math.atan(Math.tan((21 * Math.PI) / 180) * aspect);
  assert.equal(o.theta, -Math.PI / 4);
  assert.equal(o.phi, 0.62);
  assert.ok(Math.abs(o.r - (R / Math.sin(hfov / 2)) * 0.78) < 1e-9);
});

test("landscape framing is unchanged", () => {
  const o = fitOrbit({ radius: R, fovDeg: 42, aspect: 1280 / 650 });
  assert.equal(o.theta, Math.PI / 4);
  assert.equal(o.phi, 0.88);
  assert.ok(Math.abs(o.r - (R / Math.sin((21 * Math.PI) / 180)) * 0.72) < 1e-9);
});

for (const [w, h] of [[390, 844], [390, 650]]) {
  test(`portrait ${w}x${h}: arena centre is centred, near and far corners on screen`, () => {
    const aspect = w / h, fovDeg = 42, center = [0, 0, 0];
    const o = fitOrbit({ radius: R, fovDeg, aspect });
    const view = { center, ...o, fovDeg, aspect };
    const c = projectNdc(center, view);
    assert.ok(Math.abs(c[0]) < 1e-9 && Math.abs(c[1]) < 1e-9, String(c));
    for (const p of [near, far]) {
      const [x, y] = projectNdc(p, view);
      assert.ok(Math.abs(x) < 0.05 && Math.abs(y) < 1, `${p} -> ${x}, ${y}`); // on the vertical axis, in frame
    }
  });
}
