import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { makeTestDb } from "@/lib/db/test-db";
import type { Db } from "@/lib/db";
import { botVersions, budgetMonths, jobs, matches, runs, series, users, bots } from "@/lib/db/schema";
import { memoryBlobStore } from "@/lib/blob";
import { envs } from "@/lib/envs";
import { enqueuePlacement, MAX_ATTEMPTS, FAIL_REASON } from "@/lib/queue";
import { QuotaError, type Driver } from "@/lib/runner/driver";
import { runOnce, reservationMs } from "@/lib/runner/run";
import { seed } from "@/scripts/seed";

const ENV = envs()[0];

type JobItem = { id: string; kind: "check" | "series"; bot?: string; bots?: string[]; names?: string[]; seeds?: number[] };

/** A driver that answers from job.json without running anything. */
function fakeDriver(opts: { checkOk?: boolean; playSeries?: number; fail?: Error } = {}) {
  const seen: { job: { env: string; env_version: string; items: JobItem[] }; files: string[] }[] = [];
  const driver: Driver = {
    async run(files) {
      const job = JSON.parse(new TextDecoder().decode(files.get("job.json")!));
      seen.push({ job, files: [...files.keys()] });
      if (opts.fail) throw opts.fail;
      const replays = new Map<string, Uint8Array>();
      let played = 0;
      const items = (job.items as JobItem[]).map((it) => {
        if (it.kind === "check") {
          const ok = opts.checkOk ?? true;
          return { id: it.id, kind: "check", status: "done", ok, problems: ok ? [] : ["agent.py: cannot parse"], report: { bot_time_s: 0.1, budget_fraction: 0.1, timeouts: 0, forfeit: false, reason: "ko", log_tail: null } };
        }
        if (opts.playSeries !== undefined && played >= opts.playSeries) return { id: it.id, kind: "series", status: "skipped", matches: [] };
        played++;
        return {
          id: it.id,
          kind: "series",
          status: "done",
          matches: it.seeds!.map((_, i) => {
            const replay = `replays/${it.id}_${i + 1}.json.gz`;
            replays.set(replay, new Uint8Array([31, 139, i]));
            return { k: i + 1, winner: 0, reason: "ko", swapped: i % 2 === 1, stats: { x: 1 }, bot_time_s: [0.1, 0.2], timeouts: [0, 0], forfeits: [false, false], replay };
          }),
        };
      });
      return { results: { elapsed_s: 1, items }, replays, cpuMs: 1234, sandboxId: null };
    },
  };
  return { driver, seen };
}

async function setup() {
  const db = (await makeTestDb()) as unknown as Db;
  await seed(db);
  const [u] = await db.insert(users).values({ githubId: 5, login: "carol" }).returning();
  const [b] = await db.insert(bots).values({ userId: u.id, env: ENV.name, name: "c" }).returning();
  const [v] = await db.insert(botVersions).values({ botId: b.id, number: 1, blobPath: "bots/x.zip", state: "queued" }).returning();
  await enqueuePlacement(db, v.id);
  const blob = memoryBlobStore();
  await blob.put("bots/x.zip", new Uint8Array([80, 75, 5, 6]));
  return { db, blob, versionId: v.id, botId: b.id };
}

const version = async (db: Db, id: string) => (await db.select().from(botVersions).where(eq(botVersions.id, id)))[0];

describe("runner with a fake driver", () => {
  it("builds a job.json per the contract: check + 5 series of 2 seeds, house refs, names", async () => {
    const { db, blob, versionId } = await setup();
    const { driver, seen } = fakeDriver();
    const r = await runOnce(db, blob, driver, new Date());
    expect(r).toMatchObject({ ran: true, more: false });
    const { job, files } = seen[0];
    expect(job.env).toBe(ENV.name);
    expect(job.env_version).toBe(ENV.version);
    expect(files.sort()).toEqual([`bots/${versionId}.zip`, "job.json"]);
    expect(job.items.filter((i) => i.kind === "check")).toEqual([{ id: expect.any(String), kind: "check", bot: `bots/${versionId}.zip` }]);
    const ser = job.items.filter((i) => i.kind === "series");
    expect(ser).toHaveLength(5);
    for (const s of ser) {
      expect(s.bots![0]).toBe(`bots/${versionId}.zip`);
      expect(s.bots![1]).toMatch(/^house:/);
      expect(s.names).toEqual(["carol/c v1", s.bots![1]]);
      expect(s.seeds).toHaveLength(2);
      for (const x of s.seeds!) expect(Number.isInteger(x) && x >= 0 && x < 2 ** 31 - 1).toBe(true);
    }
    const ms = await db.select().from(matches);
    expect(ms.map((m) => m.seed).sort()).toEqual(ser.flatMap((s) => s.seeds!).sort());
    const v = await version(db, versionId);
    expect(v).toMatchObject({ state: "active", games: 10, wins: 10, losses: 0 });
    const [run] = await db.select().from(runs);
    expect(run).toMatchObject({ state: "done", actualCpuMs: 1234, reservedCpuMs: reservationMs(11) });
    const [month] = await db.select().from(budgetMonths);
    expect(month).toMatchObject({ cpuMs: 1234, creations: 1 });
  });

  it("requeues a placement whose series were skipped, keeps it placing, then finishes only the rest", async () => {
    const { db, blob, versionId } = await setup();
    const first = fakeDriver({ playSeries: 2 });
    const r1 = await runOnce(db, blob, first.driver, new Date());
    expect(r1).toMatchObject({ ran: true, more: true });
    expect((await version(db, versionId)).state).toBe("placing");
    expect((await version(db, versionId)).games).toBe(4);
    const [j] = await db.select().from(jobs);
    expect(j).toMatchObject({ state: "queued", attempts: 0, runId: null });

    const second = fakeDriver();
    await runOnce(db, blob, second.driver, new Date());
    const items = second.seen[0].job.items;
    expect(items.filter((i) => i.kind === "check")).toHaveLength(0); // already passed
    expect(items.filter((i) => i.kind === "series")).toHaveLength(3);
    const v = await version(db, versionId);
    expect(v).toMatchObject({ state: "active", games: 10 });
    expect(await db.select().from(series).where(eq(series.kind, "placement"))).toHaveLength(5);
    expect((await db.select().from(jobs))[0].state).toBe("done");
  });

  it("a failed check fails the version and discards its series", async () => {
    const { db, blob, versionId } = await setup();
    await runOnce(db, blob, fakeDriver({ checkOk: false }).driver, new Date());
    const v = await version(db, versionId);
    expect(v.state).toBe("failed");
    expect(v.checkReport).toMatchObject({ ok: false, problems: ["agent.py: cannot parse"] });
    expect(v.games).toBe(0);
    expect(await db.select().from(matches)).toHaveLength(0);
    expect((await db.select().from(jobs))[0].state).toBe("done");
  });

  it("a driver error crashes the run and releases the job; after MAX_ATTEMPTS the placement fails", async () => {
    const { db, blob, versionId } = await setup();
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const r = await runOnce(db, blob, fakeDriver({ fail: new Error("harness died") }).driver, new Date());
      expect(r.ran).toBe(true);
      expect(r.error).toMatch(/harness died/);
    }
    const rs = await db.select().from(runs);
    expect(rs.every((x) => x.state === "crashed")).toBe(true);
    expect(rs[0].reservedCpuMs).toBe(reservationMs(11)); // reservation kept
    const [j] = await db.select().from(jobs);
    expect(j).toMatchObject({ state: "failed", error: FAIL_REASON });
    const v = await version(db, versionId);
    expect(v).toMatchObject({ state: "failed", failReason: FAIL_REASON });
  });

  it("a quota error marks the month spent", async () => {
    const { db, blob } = await setup();
    await runOnce(db, blob, fakeDriver({ fail: new QuotaError("quota") }).driver, new Date());
    const [m] = await db.select().from(budgetMonths);
    expect(m.spentUntilReset).toBe(true);
    const r = await runOnce(db, blob, fakeDriver().driver, new Date());
    expect(r).toEqual({ ran: false, more: false });
    expect((await db.select().from(jobs))[0].state).toBe("queued");
  });

  it("an empty queue enqueues background pairs; background-only budget is respected", async () => {
    const { db, blob } = await setup();
    await runOnce(db, blob, fakeDriver().driver, new Date());
    const { driver, seen } = fakeDriver();
    const r = await runOnce(db, blob, driver, new Date());
    expect(r.ran).toBe(true);
    const ser = seen[0].job.items;
    expect(ser.length).toBeGreaterThan(0);
    expect(ser.length).toBeLessThanOrEqual(20);
    expect(ser.every((i) => i.kind === "series" && i.seeds!.length === 2)).toBe(true);
    expect((await db.select().from(series).where(eq(series.kind, "background"))).length).toBe(ser.length);

    // Background over its line, placement still under: only placement work is claimed.
    await db.update(budgetMonths).set({ cpuMs: sql`${budgetMonths.cpuMs} + 5000000` });
    const before = (await db.select().from(jobs).where(eq(jobs.kind, "background"))).filter((x) => x.state === "queued").length;
    const r2 = await runOnce(db, blob, fakeDriver().driver, new Date("2026-12-02T00:00:00Z"));
    expect(r2.ran).toBe(false);
    const after = (await db.select().from(jobs).where(eq(jobs.kind, "background"))).filter((x) => x.state === "queued").length;
    expect(after).toBe(before);
  });

  it("seed is idempotent", async () => {
    const { db } = await setup();
    const count = async () => ({
      u: (await db.select().from(users)).length,
      b: (await db.select().from(bots)).length,
      v: (await db.select().from(botVersions)).length,
    });
    const a = await count();
    await seed(db);
    expect(await count()).toEqual(a);
    const house = await db.select().from(bots).where(eq(bots.isHouse, true));
    expect(house.map((h) => h.houseRef).sort()).toEqual(ENV.house_bots.map((n) => `house:${n}`).sort());
    for (const h of house) {
      const vs = await db.select().from(botVersions).where(eq(botVersions.botId, h.id));
      expect(vs).toHaveLength(1);
      expect(vs[0]).toMatchObject({ state: "active", blobPath: null, mu: 25 });
      expect(h.activeVersionId).toBe(vs[0].id);
    }
  });
});
