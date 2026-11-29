import { test } from "node:test";
import assert from "node:assert/strict";
import { sampleAt, lerpFrame, clockFromPlayback, eventsBetween } from "../packages/arenabots/arenabots/viewer/timeline.js";

const F = [0.05, 0.1, 0.15, 0.2].map((t, k) => ({ t, x: k, ev: [{ k: "e" + k }] }));
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("sampleAt at and before the first frame", () => {
  assert.deepEqual(sampleAt(F, 0), { i: 0, alpha: 0 });
  assert.deepEqual(sampleAt(F, 0.05), { i: 0, alpha: 0 });
});

test("sampleAt mid-frame", () => {
  const s = sampleAt(F, 0.125);
  assert.equal(s.i, 1);
  close(s.alpha, 0.5);
});

test("sampleAt past the end clamps to the last frame", () => {
  assert.deepEqual(sampleAt(F, 99), { i: 3, alpha: 0 });
});

test("sampleAt on a 1-frame and a 0-frame replay", () => {
  assert.deepEqual(sampleAt([{ t: 0.05 }], 0), { i: 0, alpha: 0 });
  assert.deepEqual(sampleAt([{ t: 0.05 }], 7), { i: 0, alpha: 0 });
  assert.deepEqual(sampleAt([], 1), { i: -1, alpha: 0 });
});

test("lerpFrame interpolates nested positions", () => {
  const a = { t: 0, tanks: [{ x: 0, y: 2, yaw: 0 }], proj: [[0, 1, 1, 1]], ev: [{ k: "shot" }] };
  const b = { t: 1, tanks: [{ x: 2, y: 4, yaw: 1 }], proj: [[0, 3, 3, 3]], ev: [] };
  const m = lerpFrame(a, b, 0.25, ["yaw"]);
  close(m.t, 0.25);
  close(m.tanks[0].x, 0.5);
  close(m.tanks[0].y, 2.5);
  close(m.tanks[0].yaw, 0.25);
  assert.deepEqual(m.proj, [[0, 1.5, 1.5, 1.5]]);
  assert.deepEqual(m.ev, [{ k: "shot" }]); // non-numbers come from a
});

test("lerpFrame yaw from 3.1 to -3.1 goes through pi, not 0", () => {
  const m = lerpFrame({ yaw: 3.1 }, { yaw: -3.1 }, 0.5, ["yaw"]);
  close(Math.abs(m.yaw), Math.PI, 1e-6);
  const q = lerpFrame({ yaw: 3.1 }, { yaw: -3.1 }, 0.25, ["yaw"]);
  assert.ok(q.yaw > 3.1 || q.yaw < -3.1, String(q.yaw));
});

test("lerpFrame keeps a's array when lengths differ or a tuple's tag differs", () => {
  const m = lerpFrame({ proj: [[0, 1, 1, 1]] }, { proj: [[0, 2, 2, 2], [1, 0, 0, 0]] }, 0.5, []);
  assert.deepEqual(m.proj, [[0, 1, 1, 1]]);
  const n = lerpFrame({ proj: [[0, 1, 1, 1]] }, { proj: [[1, 3, 3, 3]] }, 0.5, []);
  assert.deepEqual(n.proj, [[0, 1, 1, 1]]);
});

test("lerpFrame at alpha 0 returns a's values and does not mutate inputs", () => {
  const a = { t: 0, v: [1, 2] }, b = { t: 1, v: [3, 4] };
  assert.deepEqual(lerpFrame(a, b, 0, []), a);
  assert.deepEqual(a, { t: 0, v: [1, 2] });
});

test("clockFromPlayback advances by speed x dt while playing", () => {
  const t = clockFromPlayback({ playing: true, speed: 2, lastT: 1, nowMs: 1100, prevNowMs: 1000, duration: 60 });
  close(t, 1.2);
});

test("clockFromPlayback holds while paused", () => {
  assert.equal(clockFromPlayback({ playing: false, speed: 4, lastT: 3, nowMs: 5000, prevNowMs: 1000, duration: 60 }), 3);
});

test("clockFromPlayback clamps at duration and at zero", () => {
  assert.equal(clockFromPlayback({ playing: true, speed: 4, lastT: 59.9, nowMs: 1200, prevNowMs: 1000, duration: 60 }), 60);
  assert.equal(clockFromPlayback({ playing: false, speed: 1, lastT: -2, nowMs: 0, prevNowMs: 0, duration: 60 }), 0);
});

test("clockFromPlayback caps one tick so a background tab does not skip the match", () => {
  const t = clockFromPlayback({ playing: true, speed: 1, lastT: 0, nowMs: 60000, prevNowMs: 0, duration: 60 });
  assert.ok(t <= 0.25, String(t));
});

test("eventsBetween returns events of frames in (t0, t1]", () => {
  assert.deepEqual(eventsBetween(F, 0.05, 0.15).map((e) => e.k), ["e1", "e2"]);
  assert.deepEqual(eventsBetween(F, 0, 0.05).map((e) => e.k), ["e0"]);
  assert.deepEqual(eventsBetween(F, 0.15, 0.1), []);
});

test("lerpFrame interpolates a plain numeric array even when its first item changes", () => {
  assert.deepEqual(lerpFrame({ pos: [1, 2] }, { pos: [3, 4] }, 0.5, []), { pos: [2, 3] });
});

test("lerpFrame copies ev from frame a, never blending event fields", () => {
  const a = { t: 0, ev: [{ k: "hit", s: 0, x: 1 }] }, b = { t: 1, ev: [{ k: "hit", s: 1, x: 3 }] };
  assert.deepEqual(lerpFrame(a, b, 0.5, []).ev, [{ k: "hit", s: 0, x: 1 }]);
});

test("lerpFrame tupleIds: entries interpolate only when their id prefix matches", () => {
  const opts = { tupleIds: { proj: 2 } };
  const a = { proj: [[0, 0, 1, 1, 1]] };
  // same side, different slot: one shell landed and another was fired -> no glide
  assert.deepEqual(lerpFrame(a, { proj: [[0, 1, 3, 3, 3]] }, 0.5, [], opts).proj, [[0, 0, 1, 1, 1]]);
  assert.deepEqual(lerpFrame(a, { proj: [[0, 0, 3, 3, 3]] }, 0.5, [], opts).proj, [[0, 0, 2, 2, 2]]);
});

test("lerpFrame tupleIds may be a function of the tuple", () => {
  const opts = { tupleIds: { proj: (p) => (p.length >= 5 ? 2 : 1) } };
  assert.deepEqual(lerpFrame({ proj: [[0, 1, 1, 1]] }, { proj: [[0, 3, 3, 3]] }, 0.5, [], opts).proj, [[0, 2, 2, 2]]);
});
