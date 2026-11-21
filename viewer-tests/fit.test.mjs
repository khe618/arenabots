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
