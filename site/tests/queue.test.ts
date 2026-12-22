import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { addBot, freshDb, ENV } from "./fixtures";
import { botVersions, jobs, runs } from "@/lib/db/schema";
import { claimJobs, enqueueBackground, enqueuePlacement, startRun } from "@/lib/queue";
import type { Db } from "@/lib/db";

async function runId(db: Db) {
  const r = await startRun(db);
  if (!r) throw new Error("no run slot");
  return r.runId;
}
const ageClaims = (db: Db) => db.update(jobs).set({ claimedAt: sql`now() - interval '11 minutes'` }).where(eq(jobs.state, "claimed"));

describe("queue", () => {
  it("claims placement first, then background, within maxMatches", async () => {
    const db = await freshDb();
    const a = await addBot(db, { name: "a" });
    const b = await addBot(db, { name: "b" });
    const p = await addBot(db, { name: "p", state: "queued" });
    await enqueueBackground(db, ENV, [a.version.id, b.version.id]);
    await enqueueBackground(db, ENV, [b.version.id, a.version.id]);
    await enqueuePlacement(db, p.version.id);
    const run = await runId(db);
    const got = await claimJobs(db, run, { maxMatches: 13 });
    expect(got.map((j) => j.kind)).toEqual(["placement", "background"]);
    expect(got.every((j) => j.state === "claimed" && j.runId === run && j.attempts === 1)).toBe(true);
    // Always claims at least one job even if it alone exceeds the budget.
    const more = await claimJobs(db, run, { maxMatches: 1 });
    expect(more).toHaveLength(1);
    expect(await claimJobs(db, run, { maxMatches: 100 })).toEqual([]);
  });

  it("kinds filter: placement-only claims skip background, and claim nothing when only background is queued", async () => {
    const db = await freshDb();
    const a = await addBot(db, { name: "a" });
    const b = await addBot(db, { name: "b" });
    const p = await addBot(db, { name: "p", state: "queued" });
    await enqueueBackground(db, ENV, [a.version.id, b.version.id]);
    await enqueuePlacement(db, p.version.id);
    const run = await runId(db);
    const got = await claimJobs(db, run, { maxMatches: 100, kinds: ["placement"] });
    expect(got.map((j) => j.kind)).toEqual(["placement"]);
    expect(await claimJobs(db, run, { maxMatches: 100, kinds: ["placement"] })).toEqual([]);
    const [bg] = await db.select().from(jobs).where(eq(jobs.kind, "background"));
    expect(bg.state).toBe("queued");
    expect((await claimJobs(db, run, { maxMatches: 1, kinds: ["background"] })).map((j) => j.kind)).toEqual(["background"]);
  });

  it("test_concurrent_claims_are_disjoint", async () => {
    // PGlite has one connection, so these claims serialize: this proves the SQL hands out disjoint
    // sets (no double-claim), not behaviour under real lock contention.
    const db = await freshDb();
    const a = await addBot(db, { name: "a" });
    const b = await addBot(db, { name: "b" });
    for (let i = 0; i < 10; i++) await enqueueBackground(db, ENV, [a.version.id, b.version.id]);
    const [r1, r2] = [await runId(db), await runId(db)];
    const [x, y] = await Promise.all([claimJobs(db, r1, { maxMatches: 8 }), claimJobs(db, r2, { maxMatches: 8 })]);
    expect(x).toHaveLength(4);
    expect(y).toHaveLength(4);
    const ids = new Set([...x, ...y].map((j) => j.id));
    expect(ids.size).toBe(8);
    const claimed = await db.select().from(jobs).where(eq(jobs.state, "claimed"));
    expect(claimed).toHaveLength(8);
  });

  it("test_stale_claims_are_reclaimed_then_failed", async () => {
    const db = await freshDb();
    await addBot(db, { name: "h" });
    const p = await addBot(db, { name: "p", state: "queued" });
    await enqueuePlacement(db, p.version.id);
    const run = await runId(db);
    // A fresh claim is not reclaimed.
    expect(await claimJobs(db, run, { maxMatches: 20 })).toHaveLength(1);
    expect(await claimJobs(db, run, { maxMatches: 20 })).toHaveLength(0);
    // Two stale reclaims: attempts 2 then 3.
    for (const n of [2, 3]) {
      await ageClaims(db);
      const got = await claimJobs(db, run, { maxMatches: 20 });
      expect(got).toHaveLength(1);
      expect(got[0].attempts).toBe(n);
    }
    // Third stale claim: attempts reached 3 -> failed, and the version fails.
    await ageClaims(db);
    expect(await claimJobs(db, run, { maxMatches: 20 })).toHaveLength(0);
    const [j] = await db.select().from(jobs);
    expect(j.state).toBe("failed");
    const [v] = await db.select().from(botVersions).where(eq(botVersions.id, p.version.id));
    expect(v.state).toBe("failed");
    expect(v.failReason).toBe("could not be run");
  });

  it("startRun caps at 3 running and treats runs older than 10 min as crashed", async () => {
    const db = await freshDb();
    const got = await Promise.all([startRun(db), startRun(db), startRun(db), startRun(db)]);
    expect(got.filter(Boolean)).toHaveLength(3);
    expect(await startRun(db)).toBeNull();
    const first = got.find(Boolean)!;
    await db.update(runs).set({ startedAt: sql`now() - interval '11 minutes'` }).where(eq(runs.id, first.runId));
    expect(await startRun(db)).not.toBeNull();
    const [old] = await db.select().from(runs).where(eq(runs.id, first.runId));
    expect(old.state).toBe("crashed");
    expect(await startRun(db)).toBeNull();
  });

  it("enqueuePlacement works inside a transaction", async () => {
    const db = await freshDb();
    const p = await addBot(db, { name: "p", state: "queued" });
    await db.transaction(async (tx) => enqueuePlacement(tx, p.version.id));
    const js = await db.select().from(jobs);
    expect(js[0]).toMatchObject({ kind: "placement", priority: 0, env: ENV, payload: { versionId: p.version.id } });
  });
});
