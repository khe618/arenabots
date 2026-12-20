import { test } from "node:test";
import assert from "node:assert/strict";
import { coneGeometryParams, angleKeys, timelineMarks, summary } from "../packages/arenabots-tanks/arenabots_tanks/viewer/scene.js";

test("coneGeometryParams matches header params", () => {
  const h = { params: { cone_half_angle: 0.524, sensor_range: 12 } };
  assert.deepEqual(coneGeometryParams(h), { halfAngle: 0.524, range: 12 });
});

test("coneGeometryParams falls back to the defaults for an older header", () => {
  const p = coneGeometryParams({ params: {} });
  assert.ok(Math.abs(p.halfAngle - Math.PI / 6) < 1e-9);
  assert.equal(p.range, 12);
});

test("angle keys are the yaw and turret angles", () => {
  assert.deepEqual([...angleKeys].sort(), ["tur", "yaw"]);
});

test("timelineMarks puts a mark per hit, coloured by shooter", () => {
  const frames = [
    { t: 0.05, ev: [{ k: "shot", s: 0 }] },
    { t: 0.1, ev: [{ k: "hit", s: 0, tgt: 1, dmg: 10, x: 0, y: 0 }, { k: "miss", s: 1, x: 0, y: 0 }] },
  ];
  assert.deepEqual(timelineMarks(frames), [{ t: 0.1, side: 0 }]);
});

test("summary rows read per-side stats when present", () => {
  const rows = summary({ winner: 0, reason: "ko", stats: { health: [40, 0], sides: [
    { shots: 5, hits: 3, damage_dealt: 30 }, { shots: 4, hits: 1, damage_dealt: 10 }] } });
  assert.deepEqual(rows[0], ["Health", "40", "0"]);
  assert.ok(rows.some((r) => r[0] === "Accuracy" && r[1] === "60%" && r[2] === "25%"));
  assert.deepEqual(summary({ winner: null, reason: "double_forfeit", stats: {} }), []);
});

import { tupleIds, projEntry, isSeek } from "../packages/arenabots-tanks/arenabots_tanks/viewer/scene.js";
import { lerpFrame } from "../packages/arenabots/arenabots/viewer/timeline.js";

test("projEntry reads [side, slot, x, y, z] and old [side, x, y, z] replays", () => {
  assert.deepEqual(projEntry([1, 4, 0.5, -0.5, 0.2]), { side: 1, slot: 4, x: 0.5, y: -0.5, z: 0.2 });
  assert.deepEqual(projEntry([0, 0.5, -0.5, 0.2]), { side: 0, slot: null, x: 0.5, y: -0.5, z: 0.2 });
});

test("scene tupleIds keep slot-id shells apart and still interpolate old 4-tuples", () => {
  const o = { tupleIds };
  const a = { proj: [[0, 0, 1, 1, 0.2]] };
  assert.deepEqual(lerpFrame(a, { proj: [[0, 2, 3, 3, 0.2]] }, 0.5, [], o).proj, a.proj);
  assert.deepEqual(lerpFrame(a, { proj: [[0, 0, 3, 3, 0.2]] }, 0.5, [], o).proj, [[0, 0, 2, 2, 0.2]]);
  assert.deepEqual(lerpFrame({ proj: [[1, 1, 1, 0.2]] }, { proj: [[1, 3, 3, 0.2]] }, 0.5, [], o).proj, [[1, 2, 2, 0.2]]);
});

test("isSeek trusts the player's seeked flag over the size of the time step", () => {
  assert.equal(isSeek(10, 11, { seeked: false }), false); // a 1 s hitch at 4x is still playback
  assert.equal(isSeek(10, 10.02, { seeked: true }), true);
  assert.equal(isSeek(null, 0, { seeked: false }), true); // first update
  assert.equal(isSeek(10, 9, { seeked: false }), true); // time went backwards
  assert.equal(isSeek(10, 11, undefined), true); // no flag: infer from a big step
  assert.equal(isSeek(10, 10.1, undefined), false);
});

test("ammoFraction reads ammo (tanks/3) and converts heat (older replays)", async () => {
  const { ammoFraction } = await import("../packages/arenabots-tanks/arenabots_tanks/viewer/scene.js");
  assert.equal(ammoFraction({ ammo: 100 }, { ammo_max: 100 }), 1);
  assert.equal(ammoFraction({ ammo: 25 }, { ammo_max: 100 }), 0.25);
  assert.equal(ammoFraction({ heat: 0 }, { heat_max: 100 }), 1);
  assert.equal(ammoFraction({ heat: 75 }, { heat_max: 100 }), 0.25);
  assert.equal(ammoFraction({ heat: 120 }, {}), 0);
  assert.equal(ammoFraction({}, {}), 1);
});
