import { test } from "node:test";
import assert from "node:assert/strict";
import { fitDistance, screenExtent } from "../packages/arenabots/arenabots/viewer/fit.js";

const e = 4.3;
const box = [];
for (const x of [-e, e]) for (const z of [-e, e]) for (const y of [0, 0.8]) box.push([x, y, z]);

for (const [label, aspect, theta, phi] of [["phone 390x650", 390 / 650, 0, 0.62], ["desktop", 1280 / 650, Math.PI / 4, 0.88]]) {
  test(`fitDistance keeps the whole arena on screen (${label})`, () => {
    const args = { points: box, center: [0, 0, 0], theta, phi, fovDeg: 42, aspect, margin: 0.92 };
    const r = fitDistance(args);
    const m = screenExtent({ ...args, r });
    assert.ok(m <= 0.92 && m > 0.9, `extent ${m} at r=${r}`);
    assert.ok(screenExtent({ ...args, r: r * 0.9 }) > 0.92); // and not needlessly far
  });
}

import { fitPortrait, screenBox } from "../packages/arenabots/arenabots/viewer/fit.js";

for (const [w, h] of [[390, 844], [390, 650]]) {
  test(`portrait diamond: corners just inside the width, arena fills the height it can (${w}x${h})`, () => {
    const aspect = w / h, theta = -Math.PI / 4;
    const f = fitPortrait({ points: box, center: [0, 0, 0], theta, fovDeg: 42, aspect, margin: 0.96 });
    const b = screenBox({ points: box, center: [0, 0, 0], theta, phi: f.phi, r: f.r, fovDeg: 42, aspect });
    assert.ok(b.minX >= -0.961 && b.maxX <= 0.961, JSON.stringify(b)); // inside the frame
    assert.ok(Math.max(-b.minX, b.maxX) > 0.95, JSON.stringify(b)); // and fitted to the width
    assert.ok(b.minY >= -0.961 && b.maxY <= 0.961, JSON.stringify(b));
    // a flat diamond can use at most ~aspect of the height; we get close to that
    assert.ok(f.fill > 0.85 * aspect, `fill ${f.fill} at phi ${f.phi}`);
    assert.ok(f.phi >= 0.3, String(f.phi)); // still a 3D view, not straight down
  });
}
