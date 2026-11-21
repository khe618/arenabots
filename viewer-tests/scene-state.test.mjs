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
